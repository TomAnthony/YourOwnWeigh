/* WS-50 (wbs02) v1721-only owner HTTP patch, linked at 0x79558.
 *
 * The owner hostname lives in current-bank DBLIB item 2, as on the WS-30.
 * Hooks replace the WPP fallback call at 0x1e746, the setup DNS item-2
 * getter at 0x1eeec, the HTTP URL host copy at 0x26cd8 and the string copy
 * at 0x27c6c that closes the weight group of a measurement upload.
 * Reply helpers and database entry points below apply only to stock v1721.
 */
#include <stdint.h>

typedef struct {
    uint16_t item;
    uint16_t capacity;
    int32_t cursor;
    uint16_t value_length;
    uint16_t found;
} db_query_t;
typedef int (*db_query_open_t)(db_query_t *, uint16_t, uint16_t);
typedef int (*db_query_read_t)(db_query_t *, void *);
typedef int (*db_query_close_t)(db_query_t *);
typedef int (*db_set_t)(uint16_t, const void *, uint16_t);

typedef int (*frag_send_t)(void *, const void *, uint32_t);
typedef void (*reset_tx_t)(void *);
typedef int (*fallback_t)(void *, uint16_t, const uint8_t *, uint32_t);

/* Query reads use the current-bank pointer at 0x1fff1988; the stock
 * item getter at 0x2a929 reads the default-bank context instead. */
#define DB_QUERY_OPEN ((db_query_open_t)0x2a1a1)
#define DB_QUERY_READ ((db_query_read_t)0x2a235)
#define DB_QUERY_CLOSE ((db_query_close_t)0x2a20d)
#define DB_SET ((db_set_t)0x2a509)
#define FRAG_SEND ((frag_send_t)0x55b47)
#define RESET_TX ((reset_tx_t)0x1e121)
#define STOCK_FALLBACK ((fallback_t)0x1efa5)

/* Stored weigh-in, 42 bytes. Floats here and below are kept as raw bits: the
 * patch links no soft-float library and calls the stock helpers instead. */
typedef struct __attribute__((packed)) {
    uint32_t id;
    uint32_t candidate_count;
    uint32_t candidates[3];
    uint8_t attribution;
    uint32_t time;
    uint32_t weight_kg;
    int32_t impedance_ohm;
    uint32_t heart_rate_id;
    uint8_t heart_rate;
    uint32_t skip_reidentification;
} weigh_in_t;
_Static_assert(sizeof(weigh_in_t) == 42, "stored weigh-in layout");

/* One of the eight roster entries. */
typedef struct {
    uint32_t user_id;
    char short_name[8];
    int16_t sex;
    uint16_t mode;
    uint32_t height_m;
    uint32_t age_years;
    uint8_t rest[48];
} person_t;
_Static_assert(sizeof(person_t) == 72, "roster entry layout");

typedef int (*body_fat_t)(int, int, int, int, uint32_t, uint32_t, uint32_t,
                          uint32_t *, uint32_t *, uint32_t);
typedef uint32_t (*float2_t)(uint32_t, uint32_t);
typedef uint32_t (*float1_t)(uint32_t);
typedef int (*float_to_int_t)(uint32_t);
typedef int (*sprintf_t)(char *, const char *, ...);
typedef char *(*strcpy_t)(char *, const char *);

/* The routine behind the scale's own fat screen. It returns non-zero when the
 * person's mode has no fat calculation. */
#define BODY_FAT ((body_fat_t)0x2bc59)
#define FADD ((float2_t)0x50261)
#define FSUB ((float2_t)0x5025d)
#define FMUL ((float2_t)0x50471)
#define FDIV ((float2_t)0x505d9)
#define FROUND ((float1_t)0x4eab9)
#define FTOI ((float_to_int_t)0x507fd)
#define SPRINTF ((sprintf_t)0x5224d)
#define STRCPY ((strcpy_t)0x631e7)
#define MEASURE_FORMAT ((const char *)0x6fe02) /* value, type; unit -3 */
#define F_HALF 0x3f000000
#define F_100 0x42c80000
#define F_1000 0x447a0000

static __attribute__((always_inline)) inline int valid_host(const uint8_t *s, uint32_t n) {
    if (n < 1 || n > 59) return 0;
    for (uint32_t i = 0; i < n; ++i) {
        uint8_t c = s[i];
        int ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                 (c >= '0' && c <= '9') || c == '-' || c == '.';
        if (!ok) return 0;
    }
    return 1;
}

static __attribute__((always_inline)) inline uint8_t load_host(char *dst) {
    for (uint32_t i = 0; i < 64; ++i) dst[i] = 0;
    db_query_t query;
    if (DB_QUERY_OPEN(&query, 2, 64) != 0) return 0;
    int result = DB_QUERY_READ(&query, dst);
    int close_result = DB_QUERY_CLOSE(&query);
    if (result != 0 || close_result != 0) { dst[0] = 0; return 0; }
    uint8_t n = 0;
    while (n < 60 && dst[n]) ++n;
    if (!valid_host((const uint8_t *)dst, n) || dst[n] != 0) {
        dst[0] = 0;
        return 0;
    }
    return n;
}

__attribute__((section(".text.owner"), used, noinline))
int owner_target_read(uint16_t item, char *dst, uint16_t capacity) {
    if (item != 2 || capacity != 64) return 1;
    return load_host(dst) ? 0 : 1;
}

__attribute__((section(".text.owner"), used, noinline))
char *owner_url_target_copy(char *dst, const char *unused_source) {
    (void)unused_source;
    load_host(dst);
    return dst;
}

static __attribute__((always_inline)) inline void owner_send_reply(
    void *context, uint8_t op, uint8_t requested_status) {
    char host[64];
    uint8_t host_len = requested_status == 0 ? load_host(host) : 0;
    uint8_t status = requested_status;
    if (status == 0 && host_len == 0) status = op == 0 ? 2 : 3;
    uint8_t frame[80];
    uint32_t value_len = 4 + (status == 0 ? host_len : 0);
    uint32_t payload_len = value_len + 4;
    frame[0] = 1;
    frame[1] = 1; frame[2] = 0x70;
    frame[3] = 0; frame[4] = (uint8_t)payload_len;
    frame[5] = 1; frame[6] = 0x70;
    frame[7] = 0; frame[8] = (uint8_t)value_len;
    frame[9] = 1; frame[10] = op; frame[11] = status;
    frame[12] = status == 0 ? host_len : 0;
    for (uint32_t i = 0; i < host_len && status == 0; ++i)
        frame[13 + i] = (uint8_t)host[i];
    RESET_TX(context);
    FRAG_SEND((uint8_t *)context + 0x200, frame, 13 + (status == 0 ? host_len : 0));
}

__attribute__((section(".text.owner"), used, noinline))
void owner_reply_read(void *context) { owner_send_reply(context, 0, 0); }

__attribute__((section(".text.owner"), used, noinline))
void owner_reply_write(void *context) { owner_send_reply(context, 1, 0); }

__attribute__((section(".text.owner"), used, noinline))
void owner_reply_write_failed(void *context) { owner_send_reply(context, 1, 3); }

__attribute__((section(".text.owner"), used, noinline))
int owner_wpp_dispatch(void *context, uint16_t command,
                       const uint8_t *arg, uint32_t length) {
    if (command != 0x170) return STOCK_FALLBACK(context, command, arg, length);
    if (!arg || length < 7 || arg[0] != 1 || arg[1] != 0x70 ||
        arg[2] != 0 || (uint32_t)arg[3] + 4 != length || arg[4] != 1)
        return -1;
    uint32_t callback;
    if (arg[5] == 0 && length == 7 && arg[6] == 0) {
        __asm__ volatile ("ldr %0, =0xA1B2C3D4" : "=r"(callback));
    } else if (arg[5] == 1 && length >= 8 &&
               (uint32_t)arg[6] + 7 == length &&
               valid_host(arg + 7, arg[6])) {
        char host[64];
        uint8_t requested = arg[6];
        for (uint32_t i = 0; i < requested; ++i) host[i] = (char)arg[7 + i];
        host[requested] = 0;
        int saved = DB_SET(2, host, (uint16_t)(requested + 1)) == 0;
        if (saved) {
            uint8_t read_len = load_host(host);
            saved = read_len == requested;
            for (uint32_t i = 0; saved && i < requested; ++i)
                if ((uint8_t)host[i] != arg[7 + i]) saved = 0;
        }
        if (saved)
            __asm__ volatile ("ldr %0, =0xA1B2C3D5" : "=r"(callback));
        else
            __asm__ volatile ("ldr %0, =0xA1B2C3D6" : "=r"(callback));
    } else {
        return -1;
    }
    *(volatile uint32_t *)((uint8_t *)context + 0x198) = callback;
    return 0;
}

/* Same rounding as the stock weight item. */
static __attribute__((always_inline)) inline int grams(uint32_t kg) {
    return FTOI(FADD(FMUL(kg, F_1000), F_HALF));
}

static __attribute__((always_inline)) inline char *append_measure(
    char *at, int value, int type) {
    *at++ = ',';
    SPRINTF(at, MEASURE_FORMAT, value, type);
    while (*at) ++at;
    return at;
}

/* Adds body fat (type 6), fat mass (8) and fat-free mass (5) before the end of
 * the weight group. The stored weigh-in has no free bytes for the value shown
 * on the display, so the stock routine runs again on the stored weight and
 * impedance and on the roster the caller has just loaded above its 220-byte
 * output buffer. The percentage is rounded to 0.1 as on the display; the two
 * masses add up to the uploaded weight.
 *
 * The caller URL-encodes the buffer in place and cuts it at 216 bytes; three
 * measures with six-digit values and the closing brackets take 204. */
__attribute__((section(".text.owner"), used, noinline))
static char *owner_close_weight_group(char *dst, const char *closing,
                                      const weigh_in_t *weigh_in) {
    const person_t *person = (const person_t *)(dst + 220);
    char *at = dst;
    if (weigh_in->candidate_count == 1 && weigh_in->impedance_ohm) {
        for (int i = 0; i < 8; ++i, ++person) {
            if (person->user_id != weigh_in->candidates[0]) continue;
            uint32_t weight = weigh_in->weight_kg, fat_free, fat_percent;
            if (BODY_FAT(person->sex, 0, 0, weigh_in->impedance_ohm, weight,
                         person->height_m, person->age_years,
                         &fat_free, &fat_percent, person->mode & 0x7f) == 0) {
                /* The display derives its percentage from the fat mass. */
                uint32_t fat = FDIV(FMUL(FSUB(weight, fat_free), F_100), F_100);
                int tenths = FTOI(FROUND(FDIV(FMUL(fat, F_1000), weight)));
                int fat_free_g = grams(fat_free);
                at = append_measure(at, tenths * 100, 6);
                at = append_measure(at, grams(weight) - fat_free_g, 8);
                at = append_measure(at, fat_free_g, 5);
            }
            break;
        }
    }
    STRCPY(at, closing);
    return dst;
}

/* The caller keeps the stored weigh-in in r5. */
__attribute__((section(".text.owner"), used, naked))
void owner_measure_close(void) {
    __asm__ volatile ("mov r2, r5\n\tb owner_close_weight_group");
}
