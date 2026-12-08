/* WBS05S v171 owner-server TLS adapters, ported from WBS13 v1311
 * (firmware/wbs13/v1311/tls_http_read.c). Addresses are pinned to WBS05S.
 *
 * The stock reader (0x0804bb60) puts an entire TLS record into its caller's
 * buffer, which is only 0x21a bytes inside the connection object, and rejects
 * records above 0x216 bytes. A server without max_fragment_length support sends
 * larger records, so raising that limit also requires a separate staging buffer
 * whose whole plaintext is handed to the stock streaming HTTP parser.
 */
#include <stdint.h>

enum { STAGING_CAP = 0x1100 };
typedef void *(*malloc_t)(uint32_t);
typedef void (*free_t)(void *);
typedef int (*tls_read_t)(void *);
typedef void (*http_parse_t)(void *, void *, const void *, uint32_t);
typedef int (*owner_https_t)(void);
typedef int (*client_init_t)(void *);

#define FW_MALLOC ((malloc_t)0x0804ccf1)
#define FW_FREE ((free_t)0x0804cd01)
#define FW_TLS_READ ((tls_read_t)0x0804bb61)
#define FW_HTTP_PARSE ((http_parse_t)0x0803ee01)
#define FW_CLIENT_INIT ((client_init_t)0x08054a99) /* factory client identity */
#define OWNER_HTTPS ((owner_https_t)OWNER_HTTPS_VA)

/* Replaces the call that installs the factory client identity. The stock root-CA
 * verifier has just been installed in the same context. With an owner HTTPS
 * server saved, drop both: the connection is then encrypted but the server is not
 * authenticated, and the factory identity is not offered to it. Otherwise the
 * stock behaviour is unchanged. */
__attribute__((section(".text.tls_init"), used, noinline))
int yow_tls_client_init(uint32_t *context) {
    if (!OWNER_HTTPS()) return FW_CLIENT_INIT(context);
    context[0x24 / 4] = 0; /* verify_certificate */
    context[0x10 / 4] = 0; /* certificate list */
    context[0x14 / 4] = 0; /* certificate count */
    context[0x20 / 4] = 0; /* sign_certificate */
    return 0;
}

__attribute__((section(".text.tls_read"), used, noinline))
int yow_tls_http_read_parse(void *const *connection_slot) {
    uint8_t *scratch = (uint8_t *)FW_MALLOC(STAGING_CAP);
    if (!scratch) return -8;
    int count = FW_TLS_READ(scratch);
    if (count >= 0) {
        /* The patched record reader rejects total records above 0x1005,
         * including the five-byte header, before reading their payload. */
        if ((uint32_t)count > STAGING_CAP || !*connection_slot) {
            count = -8;
        } else {
            uint8_t *connection = (uint8_t *)*connection_slot;
            FW_HTTP_PARSE(connection + 0x250, connection + 0x270,
                          scratch, (uint32_t)count);
        }
    }
    FW_FREE(scratch);
    return count;
}
