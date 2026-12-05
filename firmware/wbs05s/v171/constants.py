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

# TLS compatibility patches (container offsets -> replacement hex). They skip the
# CertificateVerify check and raise the record limits. They do NOT make HTTPS work:
# the root-CA certificate callback is unpatched and the ClientHello still offers
# Ed25519 only, so the scale syncs over plain HTTP. See README.md.
TLS_PATCHES = {
    0x39560: "00bf00bf",    # accept common signature schemes
    0x3957D: "e0",          # skip the Ed25519-only verify path
    0x395A5: "2500bf00bf",  # clear the verification error
    0x39778: "8051",        # encrypted-record limit r1: 800 -> 4096
    0x397F4: "8053",        # encrypted-record limit r3: 800 -> 4096
}


def app_offset(va):
    return APP_FILE + va - APP_VA
