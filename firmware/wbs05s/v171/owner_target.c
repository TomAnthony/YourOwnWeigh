/* WBS05S / Body+ (later revision, bootloader 8) v171 owner-settings injection
 * for the YOW v100 candidate. Adds WPP command 0x170 (absent in stock WBS05S) to
 * read and write the sync server hostname over the authenticated BLE session.
 *
 * Port of the WBS05/WBS04/WBS06 owner protocol. The stock WBS05S URL builder
 * already reads the host from DBLIB item 2 (verified at app 0x08036c28,
 * DB_GET(2,...)), so writing item 2 is sufficient to redirect the scale. The
 * transport choice (http/https) needs a small scheme hook, owner_scheme_flag()
 * below: the stock builder can emit either scheme but every call site hardcodes
 * https. Owner https is encrypted but does not authenticate the server; the
 * TLS side is in tls_http_read.c and build.py. See README.md.
 *
 * Writes (operations 1-4) require the physical setup window, exactly as on WBS05.
 * The stock dispatcher alone is not a sufficient gate: it also admits any session
 * that completed the factory-secret handshake, and that secret is sent over BLE
 * in the probe reply while the setup window is open. All calls below are pinned
 * to WBS05S v171 application addresses (image base 0x08004000).
 */
#include <stdint.h>

enum { OWNER_ITEM = 0x1f0, STAGE_ITEM = 0x1f1, HOST_ITEM = 2, HOST_MAX = 48 };
enum { OWNER_MAGIC = 0x31574f59 }; /* 'Y','O','W','1' */
enum { STAGE_MAGIC = 0x31475453 }; /* 'S','T','G','1' */
enum { REPLY_LEN_OFFSET = 0xc0, REPLY_BUF_SIZE = 0xc4 }; /* WBS05S stock reply ABI */
enum { MAX_TRANSPORT = 1, DEFAULT_TRANSPORT = 1 };

typedef int (*db_get_t)(uint16_t, void *, uint16_t);
typedef int (*db_set_t)(uint16_t, const void *, uint16_t);
typedef int (*setup_state_t)(void);
typedef void (*reply_init_t)(void *);
typedef int (*wpp_reply_t)(void *, uint16_t, void *, uint32_t);

/* WBS05S v171 stock helper addresses (Thumb; see constants.py and README.md). */
#define DB_GET ((db_get_t)0x80211f9)
#define DB_SET ((db_set_t)0x8021165)
#define SETUP_STATE ((setup_state_t)0x8010cad) /* 0 while the setup window is open */
#define REPLY_INIT ((reply_init_t)0x8059acb)
#define WPP_REPLY ((wpp_reply_t)0x80330e9)

typedef struct {
    uint32_t magic;
    uint8_t transport;
    uint8_t host_len;
    char host[64];
} owner_record_t;

typedef struct {
    uint32_t magic;
    uint8_t transfer_id;
    uint8_t transport;
    uint8_t total_len;
    uint8_t next_offset;
    char host[64];
} stage_record_t;

static __attribute__((always_inline)) inline void clear_bytes(void *dst, uint32_t len) {
    volatile uint8_t *p = (volatile uint8_t *)dst;
    for (uint32_t i = 0; i < len; i++) p[i] = 0;
}

static __attribute__((always_inline)) inline int hostname_valid(const char *p, uint32_t len) {
    if (len == 0 || len > HOST_MAX) return 0;
    uint32_t label = 0;
    for (uint32_t i = 0; i < len; i++) {
        uint8_t c = (uint8_t)p[i];
        if (c == '.') {
            if (label == 0 || p[i - 1] == '-') return 0;
            label = 0;
            continue;
        }
        if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-')) return 0;
        if (label == 0 && c == '-') return 0;
        if (++label > 63) return 0;
    }
    if (label == 0 || p[len - 1] == '-') return 0;
    if (len >= 12 && p[len - 12] == 'w' && p[len - 11] == 'i' &&
        p[len - 10] == 't' && p[len - 9] == 'h' && p[len - 8] == 'i' &&
        p[len - 7] == 'n' && p[len - 6] == 'g' && p[len - 5] == 's' &&
        p[len - 4] == '.' && p[len - 3] == 'n' && p[len - 2] == 'e' &&
        p[len - 1] == 't' && (len == 12 || p[len - 13] == '.')) return 0;
    return 1;
}

/* Load the stored owner target, cross-checking that stock DBLIB item 2 (the host
 * the URL builder reads) still agrees with our owner record. */
static __attribute__((always_inline)) inline int load_owner(char *host, uint8_t *mode,
                                                              uint8_t *length) {
    owner_record_t record;
    char current[64];
    clear_bytes(&record, sizeof(record));
    clear_bytes(current, sizeof(current));
    if (DB_GET(OWNER_ITEM, &record, sizeof(record)) != 0 ||
        DB_GET(HOST_ITEM, current, sizeof(current)) != 0 ||
        record.magic != OWNER_MAGIC || record.transport > MAX_TRANSPORT ||
        !hostname_valid(record.host, record.host_len) ||
        record.host[record.host_len] != 0) return 0;
    for (uint32_t i = 0; i < record.host_len; i++) {
        if (current[i] != record.host[i]) return 0;
    }
    if (current[record.host_len] != 0) return 0;
    for (uint32_t i = 0; i < record.host_len; i++) host[i] = record.host[i];
    host[record.host_len] = 0;
    *mode = record.transport;
    *length = record.host_len;
    return 1;
}

/* Persist a new owner target: the host string into stock DBLIB item 2 (so the
 * stock URL builder uses it) plus our validated owner record in item 0x1f0. */
static __attribute__((always_inline)) inline int commit_owner(const char *source,
                                                    uint8_t requested_mode,
                                                    uint8_t requested_length,
                                                    char *readback,
                                                    uint8_t *mode,
                                                    uint8_t *host_length) {
    if (requested_mode > MAX_TRANSPORT || !hostname_valid(source, requested_length)) return 1;
    owner_record_t record;
    clear_bytes(&record, sizeof(record));
    record.magic = OWNER_MAGIC;
    record.transport = requested_mode;
    record.host_len = requested_length;
    for (uint32_t i = 0; i < requested_length; i++) record.host[i] = source[i];
    if (DB_SET(HOST_ITEM, record.host, requested_length + 1) != 0 ||
        DB_SET(OWNER_ITEM, &record, sizeof(record)) != 0) return 3;
    return load_owner(readback, mode, host_length) ? 0 : 3;
}

/* True only when a YOW owner record selects this transport (0 http, 1 https) AND
 * stock DBLIB item 2 -- the host the URL builder actually reads -- still equals
 * the record's host. Shared by the two hooks below so they cannot disagree. */
__attribute__((section(".text.owner"), noinline))
static int owner_selects(uint8_t transport) {
    owner_record_t record;
    char current[64];
    clear_bytes(&record, sizeof(record));
    clear_bytes(current, sizeof(current));
    if (DB_GET(OWNER_ITEM, &record, sizeof(record)) != 0 ||
        DB_GET(HOST_ITEM, current, sizeof(current)) != 0 ||
        record.magic != OWNER_MAGIC || record.transport != transport ||
        record.host_len == 0 || record.host_len > HOST_MAX ||
        record.host[record.host_len] != 0) return 0;
    for (uint32_t i = 0; i < record.host_len; i++) {
        if (current[i] != record.host[i]) return 0;
    }
    return current[record.host_len] == 0;
}

/* URL-scheme hook. The stock URL builder (0x08036d94) takes a scheme flag and
 * formats "https://%s/%s" when it is 1, "http://%s/%s" otherwise; every stock
 * call site passes 1. The URL parser (0x080241dc) then derives the connection's
 * TLS flag and default port (443/80) from that scheme, and the connection layer
 * (0x0804b6d4/0x0804b7d0) already has a complete plaintext TCP path.
 *
 * Returns 0 (=> plain HTTP) only for a consistent http record. Any absent, https
 * or inconsistent record returns the stock flag (https) unchanged, so a stale
 * record can never force plaintext. */
__attribute__((section(".text.owner"), used, noinline))
uint32_t owner_scheme_flag(uint32_t flag) {
    return owner_selects(0) ? 0 : flag;
}

/* TLS predicate (see tls_http_read.c): true only for a consistent https record.
 * Server authentication is relaxed in that case and no other. */
__attribute__((section(".text.owner"), used, noinline))
int owner_https_enabled(void) {
    return owner_selects(1);
}

/* WPP command 0x170 handler. ctx is the WPP session/reply base the trampoline
 * passes in r0: the dispatcher's own r4 points 0x358 past it, so the trampoline
 * subtracts that (WBS05 instead fetched the base via a WPP_CONTEXT helper).
 * Handing r4 straight to WPP_REPLY would read a garbage transmit handle and the
 * reply would never leave the scale. payload/length are the TLV body (r6/r7). */
__attribute__((section(".text.owner"), used, noinline))
void owner_wpp_170(void *ctx, const uint8_t *payload, uint32_t length) {
    char host[64];
    uint8_t mode = DEFAULT_TRANSPORT, host_length = 0, response_count = 0, slice_offset = 0;
    uint8_t operation = 0, status = 1;
    clear_bytes(host, sizeof(host));

    if (length >= 6 && payload[0] == 1 && payload[1] == 0x70 &&
        payload[2] == 0 && (uint32_t)payload[3] + 4 == length &&
        payload[4] == 1) {
        operation = payload[5];
        if (operation == 0 && length == 6) {
            status = load_owner(host, &mode, &host_length) ? 0 : 2;
            if (status == 0) response_count = host_length;
        } else if (operation == 1 && length >= 8 && SETUP_STATE() == 0) {
            uint8_t requested_mode = payload[6];
            uint8_t requested_length = payload[7];
            if (requested_mode <= MAX_TRANSPORT && requested_length <= HOST_MAX &&
                length == (uint32_t)requested_length + 8)
                status = commit_owner((const char *)&payload[8], requested_mode,
                                      requested_length, host, &mode, &host_length);
            if (status == 0) response_count = host_length;
        } else if (operation >= 1 && operation <= 4 && SETUP_STATE() != 0) {
            status = 4;
        } else if (operation == 2 && length == 9) {
            stage_record_t stage;
            clear_bytes(&stage, sizeof(stage));
            stage.magic = STAGE_MAGIC;
            stage.transfer_id = payload[6];
            stage.transport = payload[7];
            stage.total_len = payload[8];
            if (stage.transport <= MAX_TRANSPORT && stage.total_len > 0 &&
                stage.total_len <= HOST_MAX) {
                status = DB_SET(STAGE_ITEM, &stage, sizeof(stage)) == 0 ? 0 : 3;
                if (status == 0) mode = stage.transport;
            }
        } else if (operation == 3 && length >= 10) {
            stage_record_t stage;
            clear_bytes(&stage, sizeof(stage));
            uint8_t chunk_len = payload[8];
            if (chunk_len > 0 && chunk_len <= 6 &&
                length == (uint32_t)chunk_len + 9 &&
                DB_GET(STAGE_ITEM, &stage, sizeof(stage)) == 0 &&
                stage.magic == STAGE_MAGIC &&
                stage.transfer_id == payload[6] &&
                stage.total_len > 0 && stage.total_len <= HOST_MAX &&
                stage.transport <= MAX_TRANSPORT && stage.next_offset == payload[7] &&
                (uint32_t)stage.next_offset + chunk_len <= stage.total_len) {
                for (uint32_t i = 0; i < chunk_len; i++)
                    stage.host[stage.next_offset + i] = (char)payload[9 + i];
                stage.next_offset += chunk_len;
                status = DB_SET(STAGE_ITEM, &stage, sizeof(stage)) == 0 ? 0 : 3;
                if (status == 0) mode = stage.transport;
            }
        } else if (operation == 4 && length == 7) {
            stage_record_t stage;
            clear_bytes(&stage, sizeof(stage));
            if (DB_GET(STAGE_ITEM, &stage, sizeof(stage)) == 0 &&
                stage.magic == STAGE_MAGIC &&
                stage.transfer_id == payload[6] && stage.transport <= MAX_TRANSPORT &&
                stage.total_len > 0 && stage.total_len <= HOST_MAX &&
                stage.next_offset == stage.total_len) {
                status = commit_owner(stage.host, stage.transport, stage.total_len,
                                      host, &mode, &host_length);
                if (status == 0) host_length = 0;
            }
        } else if (operation == 5 && length == 7) {
            slice_offset = payload[6];
            status = load_owner(host, &mode, &host_length) ? 0 : 2;
            if (status == 0) {
                if (slice_offset >= host_length) status = 1;
                else {
                    response_count = host_length - slice_offset;
                    if (response_count > 6) response_count = 6;
                }
            }
        }
    }

    uint8_t reply[REPLY_BUF_SIZE] __attribute__((aligned(4)));
    REPLY_INIT(reply);
    reply[5] = 1; reply[6] = 0x70; /* TLV type 0x170, big endian */
    reply[7] = 0; reply[8] = 5 + response_count;
    reply[9] = 1; reply[10] = operation; reply[11] = status;
    reply[12] = mode; reply[13] = host_length;
    for (uint32_t i = 0; i < response_count; i++)
        reply[14 + i] = (uint8_t)host[slice_offset + i];
    *(uint16_t *)(reply + REPLY_LEN_OFFSET) = (uint16_t)(14 + response_count);
    WPP_REPLY(ctx, 0x170, reply, 0);
}
