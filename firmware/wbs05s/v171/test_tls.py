#!/usr/bin/env python3
"""Run the patched WBS05S HTTPS client in an emulator against real servers.

The firmware's own connect, TLS 1.3 (picotls), send, receive and HTTP parsing
code runs in Unicorn; only sockets, DNS, heap, RNG, logging and the settings
database are stubbed, and sockets are bridged to a server on 127.0.0.1. Two
server TLS stacks are used: Go's crypto/tls (no max_fragment_length support, as
in Traefik and Caddy; skipped without `go`) and OpenSSL via Python (honours it).
Certificates are generated with the `openssl` command.

This does not test the radio, the real network stack, free heap on the scale or
timing, and it cannot test a successful handshake with Withings.

Usage: python test_tls.py   (WBS05S_STOCK=/path overrides the stock package)
"""
from __future__ import annotations

import http.server
import os
import shutil
import socket
import ssl
import struct
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path

import constants as C
from build import build
from unicorn import UC_ARCH_ARM, UC_HOOK_CODE, UC_MODE_MCLASS, UC_MODE_THUMB, Uc, UcError
from unicorn.arm_const import (
    UC_ARM_REG_FP, UC_ARM_REG_LR, UC_ARM_REG_PC, UC_ARM_REG_R0, UC_ARM_REG_R1,
    UC_ARM_REG_R2, UC_ARM_REG_R3, UC_ARM_REG_SP,
)

STOCK = Path(os.environ.get(
    "WBS05S_STOCK",
    Path(__file__).resolve().parents[3] / "local/firmware/wbs05s/wbs05s_171_jm1oTs.bin"))
HOST = b"scale.test"
REGS = (UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2, UC_ARM_REG_R3)
RETURN, ON_BODY, SCRATCH, STACK = 0x100, 0x200, 0x20030000, 0x2002F000
HEAP, HEAP_END = 0x20040000, 0x200F0000

# Stock entry points and the primitives replaced with Python.
HTTPS_LAYER_INIT, HTTPS_REQUEST = 0x80242F0, 0x8024358
FACTORY_IDENTITY = 0x8054A98
MALLOC, FREE, CALLOC, HEAP_ALLOC, HEAP_FREE = (
    0x804CCF0, 0x804CD00, 0x804CCE0, 0x8025C60, 0x8025D0C)
RANDOM = (0x805CB60, 0x8058416)
GETADDRINFO, FREEADDRINFO, SOCKET, CONNECT = 0x8042080, 0x805C440, 0x8042B28, 0x80428C4
SELECT, RECV, SEND, CLOSE, GETSOCKOPT = 0x8042B94, 0x805C4CE, 0x805C4E0, 0x8042868, 0x8042E4C
LOGGERS = (0x804D5D0, 0x804D604, 0x802CBF8, 0x8025688)


def payload(size):
    return (b"0123456789abcdef" * (size // 16 + 1))[:size]


class Scale:
    """One emulated scale. `image` is a whole firmware container."""

    def __init__(self, image):
        app_size = struct.unpack_from("<I", image, C.OFF_APP_SIZE)[0]
        uc = self.uc = Uc(UC_ARCH_ARM, UC_MODE_THUMB | UC_MODE_MCLASS)
        uc.mem_map(0, 0x10000)
        uc.mem_map(0x08000000, 0x100000)
        uc.mem_map(0x20000000, 0x100000)
        uc.mem_map(0x58000000, 0x10000)  # clock registers, plain memory here
        uc.mem_write(C.APP_VA, bytes(image[C.APP_FILE:C.APP_FILE + app_size]))
        data_load = C.app_offset(C.DATA_LOAD_VA)
        uc.mem_write(C.DATA_VA, bytes(image[data_load:C.APP_END]))
        self.heap, self.blocks = HEAP, {}
        self.db: dict[int, bytes] = {}
        self.port, self.socket = 0, None
        self.wire, self.body, self.logs = bytearray(), bytearray(), []
        self.identity_calls = 0
        self.chunk = None  # cap each socket read, to split TLS records and headers
        self.error = None
        stubs = {
            MALLOC: lambda: self._return(self._alloc(self._arg(0))),
            HEAP_ALLOC: lambda: self._return(self._alloc(self._arg(0))),
            CALLOC: self._calloc,
            FREE: self._free, HEAP_FREE: self._free,
            C.DB_GET: self._db_get, C.DB_SET: self._db_set,
            GETADDRINFO: self._getaddrinfo, FREEADDRINFO: self._return,
            SOCKET: lambda: self._return(3), CONNECT: self._connect,
            SELECT: lambda: self._return(1), RECV: self._recv, SEND: self._send,
            CLOSE: self._close, GETSOCKOPT: self._getsockopt,
            ON_BODY: self._on_body,
            **{address: self._random for address in RANDOM},
            **{address: self._log for address in LOGGERS},
        }
        for address, stub in stubs.items():
            uc.hook_add(UC_HOOK_CODE, self._guard(stub), begin=address, end=address)

        def identity(*_):
            self.identity_calls += 1  # observe only; the stock code still runs

        uc.hook_add(UC_HOOK_CODE, identity, begin=FACTORY_IDENTITY, end=FACTORY_IDENTITY)
        uc.hook_add(UC_HOOK_CODE, lambda u, *_: u.emu_stop(), begin=RETURN, end=RETURN)

    # -- stubs -----------------------------------------------------------
    def _guard(self, stub):
        def hook(*_):
            try:
                stub()
            except BaseException as error:  # surface it after emu_start returns
                self.error = error
                self.uc.emu_stop()
        return hook

    def _arg(self, index):
        return self.uc.reg_read(REGS[index])

    def _return(self, value=0):
        self.uc.reg_write(UC_ARM_REG_R0, value & 0xFFFFFFFF)
        self.uc.reg_write(UC_ARM_REG_PC, self.uc.reg_read(UC_ARM_REG_LR) | 1)

    def _alloc(self, size):
        pointer = self.heap
        self.heap = (pointer + size + 15) & ~7
        assert self.heap < HEAP_END, "emulator heap exhausted"
        self.blocks[pointer] = size
        self.uc.mem_write(pointer, b"\xa5" * size)
        return pointer

    def _calloc(self):
        size = self._arg(0) * self._arg(1)
        pointer = self._alloc(size)
        self.uc.mem_write(pointer, bytes(size))
        self._return(pointer)

    def _free(self):
        pointer = self._arg(0)
        if pointer:
            # Poison, so a use after free changes the data.
            self.uc.mem_write(pointer, b"\xdd" * self.blocks.pop(pointer))
        self._return()

    def allocated(self):
        return sum(self.blocks.values())

    def _db_get(self):
        item = self._arg(0) & 0xFFFF
        if item not in self.db:
            return self._return(2)
        self.uc.mem_write(self._arg(1), self.db[item][:self._arg(2) & 0xFFFF])
        self._return()

    def _db_set(self):
        item, length = self._arg(0) & 0xFFFF, self._arg(2) & 0xFFFF
        self.db[item] = bytes(self.uc.mem_read(self._arg(1), length))
        self._return()

    def _random(self):
        if self._arg(1):
            self.uc.mem_write(self._arg(0), os.urandom(self._arg(1)))
        self._return()

    def _text(self, address):
        out = bytearray()
        while (byte := self.uc.mem_read(address + len(out), 1)[0]) and len(out) < 100:
            out.append(byte)
        return out.decode(errors="replace")

    def _log(self):
        values = [self._arg(0), self._arg(1)]
        self.logs.append(" ".join(self._text(v) for v in values
                                  if C.APP_VA <= v < C.APP_VA + C.APP_SIZE))
        self._return()

    def _getaddrinfo(self):
        info = self._alloc(0x40)
        self.uc.mem_write(info, bytes(0x40))
        self.uc.mem_write(self._arg(3), struct.pack("<I", info))
        self._return()

    def _connect(self):
        self.socket = socket.create_connection(("127.0.0.1", self.port), timeout=10)
        self._return()

    def _recv(self):
        data = self.socket.recv(min(self._arg(2), self.chunk or 0x10000))
        self.wire.extend(data)
        if data:
            self.uc.mem_write(self._arg(1), data)
        self._return(len(data))

    def _send(self):
        length = self._arg(2)
        self.socket.sendall(bytes(self.uc.mem_read(self._arg(1), length)))
        self._return(length)

    def _close(self):
        if self.socket:
            self.socket.close()
            self.socket = None
        self._return()

    def _getsockopt(self):
        self.uc.mem_write(self._arg(3), bytes(4))  # no pending socket error
        self._return()

    def _on_body(self):
        self.body.extend(self.uc.mem_read(self._arg(0), self._arg(1)))
        self._return()

    # -- driving the firmware --------------------------------------------
    def call(self, address, *args, stack=(0, 0)):
        self.uc.mem_write(STACK, b"".join(struct.pack("<I", v) for v in stack))
        self.uc.reg_write(UC_ARM_REG_SP, STACK)
        self.uc.reg_write(UC_ARM_REG_LR, RETURN | 1)
        for register, value in zip(REGS, args):
            self.uc.reg_write(register, value)
        self.uc.emu_start(address | 1, 0, timeout=60_000_000)
        if self.error:
            raise self.error
        if self.uc.reg_read(UC_ARM_REG_PC) & ~1 != RETURN:
            raise AssertionError(f"firmware did not return: pc {self.uc.reg_read(UC_ARM_REG_PC):#x}")
        result = self.uc.reg_read(UC_ARM_REG_R0)
        return result - (1 << 32) if result & 0x80000000 else result

    def save_server(self, meta, mode, host=HOST):
        """Store the owner server through the injected 0x170 handler (setup open)."""
        stubs = []
        for address, stub in ((C.REPLY_INIT, self._return), (C.WPP_REPLY, self._return)):
            stubs.append(self.uc.hook_add(UC_HOOK_CODE, self._guard(stub),
                                          begin=address, end=address))
        value = bytes([1, 1, mode, len(host)]) + host
        request = bytes([1, 0x70, 0, len(value)]) + value
        self.uc.mem_write(SCRATCH, request)
        self.uc.mem_write(C.SETUP_STATE_RAM, struct.pack("<I", 0))
        self.call(meta["handler_va"], SCRATCH + 0x1000, SCRATCH, len(request))
        self.uc.mem_write(C.SETUP_STATE_RAM, struct.pack("<I", 1))
        for stub in stubs:
            self.uc.hook_del(stub)
        assert self.db[2] == host + b"\0", "owner write failed"

    def start(self):
        self.call(HTTPS_LAYER_INIT)

    def request(self, port, size, scheme=b"https"):
        """Run the stock request function; returns its result code."""
        self.port = port
        self.body.clear()
        self.wire.clear()
        url = scheme + b"://" + HOST + b"/size/%d\0" % size
        self.uc.mem_write(SCRATCH + 0x2000, url)
        return self.call(HTTPS_REQUEST, SCRATCH + 0x2000, 0, ON_BODY | 1, 0)

    def record_lengths(self):
        lengths, position = [], 0
        while position + 5 <= len(self.wire):
            length = int.from_bytes(self.wire[position + 3:position + 5], "big")
            lengths.append(length)
            position += 5 + length
        return lengths

    def dispose(self):
        if self.socket:
            self.socket.close()


# -- servers --------------------------------------------------------------
class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self):
        while self.rfile.readline() not in (b"0\r\n", b""):
            pass
        self.rfile.readline()
        # The firmware appends "?" to the path.
        body = payload(int(self.path.split("?")[0].rsplit("/", 1)[1]))
        head = f"HTTP/1.1 200 OK\r\nContent-Length: {len(body)}\r\n\r\n".encode()
        self.wfile.write(head + body)

    def log_message(self, *_):
        pass


class PythonServer:
    def __init__(self, certificate=None):
        class Server(http.server.ThreadingHTTPServer):
            daemon_threads = True

            def handle_error(self, *_):
                pass  # rejected handshakes are expected in some tests

        self.server = Server(("127.0.0.1", 0), Handler)
        if certificate:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(*certificate)
            self.server.socket = context.wrap_socket(
                self.server.socket, server_side=True, do_handshake_on_connect=False)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


GO_SERVER = r'''package main

import ("crypto/tls"; "fmt"; "io"; "log"; "net"; "net/http"; "os"; "strconv"; "strings")

func main() {
	pair, err := tls.LoadX509KeyPair(os.Args[1], os.Args[2])
	if err != nil { log.Fatal(err) }
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil { log.Fatal(err) }
	server := &http.Server{ErrorLog: log.New(io.Discard, "", 0), Handler: http.HandlerFunc(
		func(w http.ResponseWriter, r *http.Request) {
			io.Copy(io.Discard, r.Body)
			size, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/size/"))
			w.Header().Set("Content-Length", strconv.Itoa(size))
			io.WriteString(w, strings.Repeat("0123456789abcdef", size/16+1)[:size])
		})}
	fmt.Println(listener.Addr().(*net.TCPAddr).Port)
	log.Fatal(server.Serve(tls.NewListener(listener, &tls.Config{Certificates: []tls.Certificate{pair}})))
}
'''

KEYS = {
    "ecdsa": ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"],
    "rsa": ["-newkey", "rsa:2048"],
    "ed25519": ["-newkey", "ed25519"],
}


@unittest.skipUnless(STOCK.exists(), "set WBS05S_STOCK to the pinned stock package")
@unittest.skipUnless(shutil.which("openssl"), "needs the openssl command")
class TLSTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.stock = STOCK.read_bytes()
        cls.image, cls.meta = build(cls.stock)
        cls.directory = tempfile.TemporaryDirectory(prefix="yow-wbs05s-tls-")
        root = Path(cls.directory.name)
        cls.certificates = {}
        for kind, arguments in KEYS.items():
            files = (root / f"{kind}.pem", root / f"{kind}.key")
            subprocess.run(
                ["openssl", "req", "-x509", *arguments, "-nodes", "-days", "2",
                 "-subj", "/CN=scale.test", "-addext", "subjectAltName=DNS:scale.test",
                 "-out", str(files[0]), "-keyout", str(files[1])],
                check=True, capture_output=True)
            cls.certificates[kind] = tuple(map(str, files))
        cls.go_binary = None
        if shutil.which("go"):
            (root / "server.go").write_text(GO_SERVER)
            cls.go_binary = str(root / "server")
            subprocess.run(["go", "build", "-o", cls.go_binary, str(root / "server.go")],
                           check=True, capture_output=True, cwd=root)

    @classmethod
    def tearDownClass(cls):
        cls.directory.cleanup()

    def go_server(self, kind):
        if not self.go_binary:
            self.skipTest("needs go")
        process = subprocess.Popen([self.go_binary, *self.certificates[kind]],
                                   stdout=subprocess.PIPE, text=True)

        def stop():
            process.kill()
            process.wait()
            process.stdout.close()

        self.addCleanup(stop)
        return int(process.stdout.readline())

    def python_server(self, kind=None):
        server = PythonServer(self.certificates[kind] if kind else None)
        self.addCleanup(server.close)
        return server.port

    def chain_server(self, extra_sans=0):
        """A CA-issued leaf+intermediate+root chain, the shape (not just the
        size) of what a real ACME-issued certificate presents. `extra_sans`
        pads the leaf to approximate a specific wire size (see constants.py's
        comment for the real Certificate message size this reproduces)."""
        if not self.go_binary:
            self.skipTest("needs go")
        root = Path(self.directory.name)
        root_key, root_pem = root / "chain_root.key", root / "chain_root.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
                         "-subj", "/CN=Test Root", "-out", str(root_pem), "-keyout", str(root_key)],
                        check=True, capture_output=True)
        inter_key, inter_pem = root / "chain_inter.key", root / "chain_inter.pem"
        inter_csr = root / "chain_inter.csr"
        subprocess.run(["openssl", "req", "-newkey", "rsa:2048", "-nodes",
                         "-subj", "/CN=Test Intermediate",
                         "-out", str(inter_csr), "-keyout", str(inter_key)],
                        check=True, capture_output=True)
        subprocess.run(["openssl", "x509", "-req", "-in", str(inter_csr),
                         "-CA", str(root_pem), "-CAkey", str(root_key),
                         "-CAcreateserial", "-days", "2", "-set_serial", "2",
                         "-extfile", "-", "-out", str(inter_pem)],
                        input=b"basicConstraints=CA:TRUE", check=True, capture_output=True)
        leaf_key, leaf_pem = root / "chain_leaf.key", root / "chain_leaf.pem"
        leaf_csr = root / "chain_leaf.csr"
        sans = ",".join(["DNS:scale.test"] + [f"DNS:pad{i}.scale.test" for i in range(extra_sans)])
        subprocess.run(["openssl", "req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=scale.test",
                         "-addext", f"subjectAltName={sans}",
                         "-out", str(leaf_csr), "-keyout", str(leaf_key)],
                        check=True, capture_output=True)
        subprocess.run(["openssl", "x509", "-req", "-in", str(leaf_csr),
                         "-CA", str(inter_pem), "-CAkey", str(inter_key),
                         "-CAcreateserial", "-days", "2", "-set_serial", "3",
                         "-copy_extensions", "copy", "-out", str(leaf_pem)],
                        check=True, capture_output=True)
        chain_pem = root / "chain_full.pem"
        chain_pem.write_bytes(leaf_pem.read_bytes() + inter_pem.read_bytes() + root_pem.read_bytes())
        process = subprocess.Popen([self.go_binary, str(chain_pem), str(leaf_key)],
                                   stdout=subprocess.PIPE, text=True)
        self.addCleanup(lambda: (process.kill(), process.wait()))
        return int(process.stdout.readline())

    def scale(self, mode=None, image=None):
        scale = Scale(image or self.image)
        self.addCleanup(scale.dispose)
        if mode is not None:
            scale.save_server(self.meta, mode)
        scale.start()
        return scale

    def assert_handshake_rejected(self, scale, result):
        self.assertLess(result, 0)
        self.assertEqual(len(scale.body), 0)
        self.assertTrue(any("Handshake error:" in line for line in scale.logs), scale.logs[-6:])
        self.assertFalse(any("Handshake success" in line for line in scale.logs))

    def assert_body(self, scale, result, size):
        self.assertEqual((result, len(scale.body)), (0, size), scale.logs[-6:])
        self.assertEqual(bytes(scale.body), payload(size))

    def test_server_without_fragment_support_all_key_types(self):
        for kind in KEYS:
            with self.subTest(certificate=kind):
                port = self.go_server(kind)
                scale = self.scale(mode=1)
                self.assert_body(scale, scale.request(port, 3000), 3000)
                self.assertIn("[HTTPS_CLIENT] %s\n Handshake success", scale.logs)
                self.assertGreater(max(scale.record_lengths()), 534)  # staging was needed
                self.assertEqual(scale.identity_calls, 0)  # factory identity withheld

    def test_server_honouring_512_byte_fragments(self):
        port = self.python_server("ecdsa")
        scale = self.scale(mode=1)
        self.assert_body(scale, scale.request(port, 3000), 3000)
        self.assertLessEqual(max(scale.record_lengths()), 534)

    def test_split_reads_including_split_record_headers(self):
        port = self.go_server("rsa")
        for chunk in (1, 3, 73, 533):
            with self.subTest(chunk=chunk):
                scale = self.scale(mode=1)
                scale.chunk = chunk
                self.assert_body(scale, scale.request(port, 3000), 3000)

    def test_reused_connection_does_not_leak(self):
        port = self.go_server("ecdsa")
        scale = self.scale(mode=1)
        held = []
        for size in (100, 100, 3000, 3000, 3900, 100):
            self.assert_body(scale, scale.request(port, size), size)
            held.append(scale.allocated())
        self.assertEqual(len(set(held[1:])), 1, held)
        self.assertEqual(sum("Handshake success" in line for line in scale.logs), 1)

    def test_oversized_record_fails_without_overflow(self):
        port = self.go_server("ecdsa")
        scale = self.scale(mode=1)
        self.assertLess(scale.request(port, 20000), 0)
        self.assertIn("[HTTPS_CLIENT] %s\n Record too big !", scale.logs)
        self.assertLess(len(scale.body), 20000)
        self.assertEqual(bytes(scale.body), payload(20000)[:len(scale.body)])

    def test_real_ca_chain_certificate_is_accepted(self):
        # A real ACME chain (leaf + intermediate, as Traefik/Let's Encrypt send)
        # puts the Certificate message's own record well past a single
        # self-signed certificate -- the live chain behind this test's padding
        # was pulled from a real Traefik deployment and measured at 4,347 bytes
        # of Certificate content alone. This failed on hardware before the
        # encrypted-record limit in constants.py was raised; see its comment.
        port = self.chain_server(extra_sans=115)
        scale = self.scale(mode=1)
        self.assert_body(scale, scale.request(port, 100), 100)
        self.assertGreater(max(scale.record_lengths()), 4096)

    def test_real_ca_chain_certificate_fails_at_the_old_limit(self):
        # Control: reverting just the two bytes this fix changed (back to the
        # limit every emulator test before this one happened to stay under)
        # reproduces the exact hardware failure -- a clean handshake rejection,
        # not a crash, confirming the growable buffer was never the problem.
        port = self.chain_server(extra_sans=115)
        mutated = bytearray(self.image)
        for va, old in ((0x803D70E, "4ff48051"), (0x803D78A, "4ff48053")):
            offset = C.app_offset(va)
            mutated[offset:offset + 4] = bytes.fromhex(old)
        scale = self.scale(mode=1, image=bytes(mutated))
        self.assert_handshake_rejected(scale, scale.request(port, 100))

    def test_plain_http_goes_through_the_staging_hook(self):
        port = self.python_server()
        scale = self.scale(mode=0)
        for size in (0, 100, 534, 3000, 20000):
            with self.subTest(size=size):
                self.assert_body(scale, scale.request(port, size, b"http"), size)

    def test_server_stays_verified_without_a_saved_https_server(self):
        for kind in ("ed25519", "ecdsa"):
            for label, mode, stale in (("none", None, False), ("http", 0, False),
                                       ("stale https", 1, True)):
                with self.subTest(certificate=kind, saved=label):
                    port = self.go_server(kind)
                    scale = Scale(self.image)
                    self.addCleanup(scale.dispose)
                    if mode is not None:
                        scale.save_server(self.meta, mode)
                    if stale:
                        scale.db[2] = b"other.test\0"
                    scale.start()
                    self.assert_handshake_rejected(scale, scale.request(port, 100))
                    self.assertGreater(scale.identity_calls, 0)

    def test_wifi_flasher_call_site_is_two_nops(self):
        # The stock call site is a single 4-byte BL; run exactly that many
        # instructions and check execution falls straight through rather than
        # branching into the flasher.
        scale = self.scale()
        call_site = 0x0802D658
        scale.uc.emu_start(call_site | 1, 0, count=2)
        self.assertEqual(scale.uc.reg_read(UC_ARM_REG_PC), call_site + 4)

    def test_wifi_flasher_entry_returns_immediately(self):
        # The flasher's own entry point, reached only through that one call
        # site, now returns before its original push{..,lr}/body runs at all.
        scale = self.scale()
        sentinel = 0x300
        scale.uc.reg_write(UC_ARM_REG_LR, sentinel | 1)
        scale.uc.emu_start(0x0802CFC4 | 1, 0, count=1)
        self.assertEqual(scale.uc.reg_read(UC_ARM_REG_PC), sentinel)

    def test_stock_firmware_cannot_connect(self):
        # Control: the same server and certificate fail without the patches.
        port = self.go_server("ecdsa")
        scale = self.scale(image=self.stock)
        self.assert_handshake_rejected(scale, scale.request(port, 100))

    def test_certificateverify_scheme_restriction(self):
        for verifying in (True, False):
            for scheme in (0x0807, 0x0403, 0x0804):
                with self.subTest(verifying=verifying, scheme=scheme):
                    scale = Scale(self.image)
                    uc, tls, context = scale.uc, SCRATCH, SCRATCH + 0x100
                    uc.mem_write(tls, struct.pack("<I", context))
                    uc.mem_write(context + 0x24,
                                 struct.pack("<I", 0x20003E2C if verifying else 0))
                    uc.reg_write(UC_ARM_REG_FP, tls)
                    uc.reg_write(UC_ARM_REG_R2, scheme)
                    uc.reg_write(UC_ARM_REG_SP, STACK)
                    arrived = []
                    accepted, rejected = 0x803D4FC, C.CV_SCHEME_ERROR_VA

                    def stop(u, address, *_):
                        arrived.append(address)
                        u.emu_stop()

                    for address in (accepted, rejected):
                        uc.hook_add(UC_HOOK_CODE, stop, begin=address, end=address)
                    uc.emu_start(0x803D4F2 | 1, 0, count=100)  # loads the Ed25519 id and compares
                    expect = accepted if scheme == 0x0807 or not verifying else rejected
                    self.assertEqual(arrived, [expect])

    def test_startup_face_bitmap_is_replaced(self):
        import hashlib
        face_off = C.app_offset(C.FACE_BITMAP_VA)
        stock_face = self.stock[face_off : face_off + C.FACE_SIZE]
        built_face = self.image[face_off : face_off + C.FACE_SIZE]
        self.assertEqual(hashlib.sha256(stock_face).hexdigest(), C.HELLO_SHA256)
        self.assertEqual(hashlib.sha256(built_face).hexdigest(), C.SMILEY_SHA256)
        descriptor_off = C.app_offset(C.FACE_DESCRIPTOR_VA)
        self.assertEqual(
            self.image[descriptor_off : descriptor_off + 8],
            struct.pack("<BBBBI", 37, 26, 0, 0, C.FACE_BITMAP_VA),
        )

    def test_only_declared_stock_bytes_change(self):
        allowed = set()
        sites = [(va, len(bytes.fromhex(old))) for va, (old, _) in C.TLS_STATIC_PATCHES.items()]
        sites += [(va, len(bytes.fromhex(old))) for va, old in
                  (C.HOOK_CLIENT_INIT, C.HOOK_HTTP_READ, C.HOOK_CV_SCHEME,
                   (C.WRITER_VA, C.WRITER_EXPECTED))]
        sites += [(C.DISPATCH_HOOK_VA, 4), (C.SCHEME_HOOK_VA, 4), (APP_TAIL_VA, 4),
                  (C.FACE_BITMAP_VA, C.FACE_SIZE)]
        for va, length in sites:
            allowed.update(range(C.app_offset(va), C.app_offset(va) + length))
        changed = {i for i in range(C.APP_FILE, C.APP_END) if self.stock[i] != self.image[i]}
        self.assertLessEqual(changed, allowed, [hex(i) for i in sorted(changed - allowed)[:8]])


APP_TAIL_VA = C.APP_VA + C.APP_SIZE - 4  # version word


if __name__ == "__main__":
    unittest.main()
