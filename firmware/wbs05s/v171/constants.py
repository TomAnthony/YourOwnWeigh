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
REPLY_INIT = 0x8059ACA
WPP_REPLY = 0x80330E8
REPLY_LEN_OFFSET = 0xC0
REPLY_BUF_SIZE = 0xC4

# WPP dispatcher is a cmp-chain (command in r5; ctx r4, payload r6, length r7).
# Unmatched authenticated commands funnel through DISPATCH_HOOK_VA
# (two register moves that set up the generic handler's arguments), which 0x170
# reaches. We overwrite those 4 bytes with a branch to an injected trampoline
# that diverts 0x170 to owner_wpp_170 and, for every other command, does the
# same two moves itself and resumes.
DISPATCH_HOOK_VA = 0x80338E4         # 4 bytes (two register moves) replaced by a BL
DISPATCH_RESUME_OWNER_VA = 0x80338F0  # after the generic bl: r0==0 => parsed-ok epilogue
DISPATCH_RESUME_OTHER_VA = 0x80338E8  # where other commands continue to the generic handler

# WBS05S container record field offsets (little-endian u32). See inspect_wbs05s.
OFF_APP_SIZE = 0x0C
OFF_APP_CRC = 0x10
OFF_APP_VER = 0x14
OFF_BL_START = 0x1C
OFF_END_MARKER = 0x30     # 16-byte end marker's container-end field
OFF_WIFI_START = 0x40
OFF_BT_START = 0x54
OFF_HEADER_CRC = 0x64

# TLS / certificate compatibility patches (container offsets -> replacement hex),
# identical to the shipped v100 core. HTTPS encrypts but does not authenticate the
# server certificate; the scale's sync carries over this path to the YOW server.
TLS_PATCHES = {
    0x39560: "00bf00bf",    # accept common signature schemes
    0x3957D: "e0",          # skip the Ed25519-only verify path
    0x395A5: "2500bf00bf",  # clear the verification error
    0x39778: "8051",        # encrypted-record limit r1: 800 -> 4096
    0x397F4: "8053",        # encrypted-record limit r3: 800 -> 4096
}


def app_offset(va):
    return APP_FILE + va - APP_VA
