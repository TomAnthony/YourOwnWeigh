"""Pinned WBS05S / Body+ (bootloader 8) v171 addresses for the candidate v100 builder.

WBS05S uses its own 0x00600001 container (app/bl/wifi/bt section records and a
header CRC at 0x64), distinct from the legacy WBS05 layout. The application runs
at 0x08004000 and is stored at container offset 0x68, so:

    container_offset = APP_FILE + runtime_va - APP_VA

Callable C helpers in owner_target.c carry the Thumb bit; the addresses here are
plain runtime addresses. These were located at base 0x08004000 (the first 16 KiB
is the bootloader); a prior analysis used 0x08010000, which resolved no string
references — see firmware/wbs05s/v171/README.md.
"""

CDN_URL = "http://cdnfw.withings.net/wbs05s/wbs05s_171_jm1oTs.bin"
SOURCE_SHA256 = "70cba1120995f65ff2d2efb7a7b2aae397b759632fd16ec666403a1de917df2a"
SOURCE_SIZE = 983600
STOCK_VERSION = 171
YOW_VERSION = 100
BOOTLOADER = 8

APP_FILE = 0x68           # container offset of the application (its vector table)
APP_VA = 0x08004000       # application runtime base
APP_SIZE = 0x759C0        # stock application size
APP_END = APP_FILE + APP_SIZE   # 0x75A28 container offset just past the app
EXTRA = 0x1000            # single 4 KiB extension appended to the application
MAX_SIZE = 1638400
STACK_POINTER = 0x20030000

# Stock helper addresses (runtime VA). DB_GET/DB_SET are the typed key-value
# accessors (id, buf, len) -> 0 on success. REPLY_INIT zeroes a reply struct and
# sets its length word (offset 0xC0) to 5; WPP_REPLY(ctx, cmd, struct, flag) sends
# bytes [5 .. length). Confirmed by disassembly; see README.md.
DB_GET = 0x80211F8
DB_SET = 0x8021164
# Setup-state getter: returns the word at SETUP_STATE_RAM. The counterpart of
# WBS05's 0x1a1b4: the global boots as 1 (.data) and the setup-mode runner at
# 0x8022234 stores 0 on entry and 1 on exit. 0 therefore means the window is open.
SETUP_STATE = 0x8010CAC
SETUP_STATE_SET = 0x8010CB8
SETUP_STATE_RAM = 0x200005BC
SETUP_RUNNER = 0x8022234
# Stock .data load image: RAM DATA_VA.. is copied from DATA_LOAD_VA by 0x8010944.
DATA_VA = 0x20000448
DATA_LOAD_VA = 0x807930C
REPLY_INIT = 0x8059ACA
WPP_REPLY = 0x80330E8
REPLY_LEN_OFFSET = 0xC0
REPLY_BUF_SIZE = 0xC4

# WPP dispatcher is a cmp-chain (command in r5; its working ctx r4, payload r6,
# length r7). Unmatched authenticated commands funnel through DISPATCH_HOOK_VA
# (two register moves that set up the generic handler's arguments), which 0x170
# reaches. We overwrite those 4 bytes with a branch to an injected trampoline
# that diverts 0x170 to owner_wpp_170 and, for every other command, does the
# same two moves itself and resumes.
DISPATCH_HOOK_VA = 0x80338E4         # 4 bytes (two register moves) replaced by a BL
DISPATCH_RESUME_OTHER_VA = 0x80338E8  # where other commands continue to the generic handler
# After owner_wpp_170 has self-replied we rejoin the dispatcher's clean success
# exit (it clears the reply state and returns 0),
# NOT the generic parsed-ok path at 0x80338F0 (which would re-run the generic
# formatter setup we intentionally skip).
DISPATCH_RESUME_REPLIED_VA = 0x8033A98

# URL-scheme hook inside the stock URL builder (function at 0x8036D94). In a
# straight-line run at 0x8036DE8..0x8036DEE the builder loads its scheme-flag
# argument (every stock caller passes 1), stores one register into its stack
# frame, then picks "https://%s/%s" when the flag is 1 and "http://%s/%s"
# otherwise. SCHEME_HOOK_VA is that 4-byte stack store: a BL to our trampoline
# replaces it, and the trampoline redoes the store.
# No branch targets the replaced bytes (scanned). r0-r3, ip and lr are dead there.
SCHEME_HOOK_VA = 0x8036DEA
SCHEME_HOOK_ORIGINAL = bytes.fromhex("cdf80090")  # expected stock bytes (the stack store)

# The reply/transmit context that WPP_REPLY needs (its +0x300 transmit handle,
# +0x354 reply state, +0x360 response buffer) is the session base pointer. The
# dispatcher is entered with r4 = base + 0x358 (its caller at 0x8033E8E
# adds 0x358 to the base before the call), and the stock deferred reply builders are
# instead invoked with r0 = base (0x8033ECA). So owner_wpp_170 must receive
# base = r4 - DISPATCH_CTX_DELTA, not r4 itself; handing r4 straight to WPP_REPLY
# reads [base+0x658] as the transmit handle and the reply is silently dropped.
DISPATCH_CTX_DELTA = 0x358
# Stock "no deferred reply" sentinel: the dispatcher's caller skips the
# [base+0x4e8] reply-builder callback when ctx word [0] == -1 (the check is at
# 0x8033EB2). We set it after self-replying so the caller does not also fire a
# stale formatter.
DISPATCH_NO_DEFERRED_REPLY = 0xFFFFFFFF

# WBS05S container record field offsets (little-endian u32). See inspect_wbs05s.
OFF_APP_SIZE = 0x0C
OFF_APP_CRC = 0x10
OFF_APP_VER = 0x14
OFF_BL_START = 0x1C
OFF_END_MARKER = 0x30     # 16-byte end marker's container-end field
OFF_WIFI_START = 0x40
OFF_BT_START = 0x54
OFF_HEADER_CRC = 0x64

# Startup "Hello" bitmap, same 148-byte / 37x26 / page-addressed layout and
# descriptor format as WBS06/WBS05 (byte-identical stock bitmap, confirmed by
# hash). Found by scanning the app for the exact stock bitmap bytes and for
# the (37, 26, 0, 0) descriptor whose trailing pointer word resolves to it.
FACE_BITMAP_VA = 0x8077803
FACE_DESCRIPTOR_VA = 0x8062840
FACE_SIZE = 148
HELLO_SHA256 = "58e2390d0f826fd2dbe96887e2583b5083c425bb280ba958f0d25bf82716c059"
SMILEY_SHA256 = "dbdadf39ed8c6ad8f0b5abe8dfcb8ff79626dda8925091f20cee603e4e2b23a8"

# Owner HTTPS, ported from WBS13 v1311 (see README.md). Runtime address ->
# (stock bytes, replacement). These apply to every TLS connection.
TLS_STATIC_PATCHES = {
    # Accept a declined (0) as well as an accepted (1) max_fragment_length
    # response: the not-equal branch becomes an unsigned-greater branch.
    0x803D0F4: ("7ff417ae", "3ff617ae"),
    # Encrypted-record limit, set in two places: 0x320 -> 0x2000. The
    # unencrypted 512-byte limit next to it is unchanged. A real CA chain (leaf +
    # intermediate, e.g. Let's Encrypt) puts the Certificate message's own TLS
    # record at 4-4.5 KB by itself -- confirmed against a live Traefik server's
    # actual chain, both by packet capture (hardware: a 2304-byte flight already
    # triggered this reader's record_overflow alert before the Certificate
    # record was even half received) and by replaying an equivalent-sized
    # synthetic chain in the emulator, which fails the same way above 4096 and
    # passes with this patch. 4096 was never enough for a real chain; 8192
    # keeps margin above the observed ~4.4 KB without being unbounded. The
    # backing buffer already grows by doubling (the grow helper at 0x805b28e), so this is a
    # policy limit, not a fixed-size allocation -- raising it cannot overflow
    # anything; it can only let a bigger malloc() be attempted.
    0x803D70E: ("4ff44871", "4ff40051"),
    0x803D78A: ("4ff44873", "4ff40053"),
    # HTTP record reader limit, header included: 0x216 -> 0x1005.
    # Only safe together with the staging hook below.
    0x804BB88: ("40f21629", "41f20509"),
    # Disable the server-triggered Wi-Fi firmware download/flash entirely, as on
    # WBS04/WBS05/WBS06 (unconditional there and here; not gated on an owner
    # record, unlike WBS13). It has exactly one caller (checked by scanning every
    # BL target and every literal pool for this address) and no other reference,
    # so both patches are reachable only together. Bluetooth OTA is unrelated
    # code and unaffected. See README.md.
    0x802D658: ("fff7b4fc", "00bf00bf"),  # call to the Wi-Fi firmware flasher -> two NOPs
    0x802CFC4: ("7fb5", "7047"),          # flasher entry: return immediately
}

# Call sites replaced by a BL into the extension: (address, stock bytes).
HOOK_CLIENT_INIT = (0x804B71E, "09f0bbf9")   # call that sets the factory client identity
HOOK_HTTP_READ = (0x8024136, "28683630")     # stock read-buffer setup before the read call
HOOK_CV_SCHEME = (0x803D4F8, "7ff415ac")     # bne.w: CertificateVerify != Ed25519
HTTP_READ_ERROR_VA = 0x802413E    # stock classification of a negative count
HTTP_READ_PARSED_VA = 0x802419A   # stock continuation after the parser call
CV_SCHEME_ERROR_VA = 0x803CD26    # stock illegal_parameter exit

# The stock ClientHello writer offers only ed25519 (0x0807). Its 22 bytes are
# replaced with a call that appends SIGNATURE_SCHEMES instead.
WRITER_VA = 0x803BB02
WRITER_EXPECTED = "4ff4e16302220aa92046d4f80890adf828301ff0e7fb"
WRITER_APPEND_VA = 0x805B2E6
SIGNATURE_SCHEMES = bytes.fromhex(
    "0403 0503 0603 0804 0805 0806 0809 080a 080b 0401 0501 0601 0807"
)


def app_offset(va):
    return APP_FILE + va - APP_VA
