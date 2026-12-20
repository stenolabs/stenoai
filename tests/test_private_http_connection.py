"""Plain-HTTP ASR connections only ever reach checked private addresses (#584)."""
import http.server
import socket
import threading
import unittest
import unittest.mock
import urllib.error
import urllib.request
from unittest.mock import patch

from src.transcriber import _PrivateNetworkHTTPConnection, _PrivateNetworkHTTPHandler


def _info(address, port=80):
    family = socket.AF_INET6 if ":" in address else socket.AF_INET
    sockaddr = (address, port, 0, 0) if family == socket.AF_INET6 else (address, port)
    return (family, socket.SOCK_STREAM, 6, "", sockaddr)


class _Ok(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *args):
        pass


class PrivateNetworkConnectionTests(unittest.TestCase):
    def _connect(self, infos):
        conn = _PrivateNetworkHTTPConnection("whisper.local", 9000, timeout=5)
        with patch("socket.getaddrinfo", return_value=infos), \
             patch("socket.socket") as socket_cls:
            try:
                conn.connect()
                error = None
            except OSError as e:
                error = e
        return socket_cls, error

    def test_public_address_is_refused_before_connecting(self):
        socket_cls, error = self._connect([_info("8.8.8.8", 9000)])
        self.assertIsNotNone(error)
        self.assertIn("8.8.8.8", str(error))
        socket_cls.assert_not_called()

    def test_any_public_address_among_private_ones_is_refused(self):
        socket_cls, error = self._connect([_info("192.168.1.5", 9000), _info("1.1.1.1", 9000)])
        self.assertIsNotNone(error)
        socket_cls.assert_not_called()

    def test_link_local_and_scoped_addresses_are_refused(self):
        for address in ("169.254.169.254", "fe80::1%eth0", "::ffff:10.0.0.1"):
            with self.subTest(address=address):
                socket_cls, error = self._connect([_info(address, 9000)])
                self.assertIsNotNone(error)
                socket_cls.assert_not_called()

    def test_connects_to_the_checked_address(self):
        socket_cls, error = self._connect([_info("192.168.1.5", 9000)])
        self.assertIsNone(error)
        socket_cls.return_value.connect.assert_called_once_with(("192.168.1.5", 9000))

    def test_an_address_family_that_cannot_open_falls_through_to_the_next(self):
        good = unittest.mock.MagicMock()

        def make_socket(family, *_args):
            if family == socket.AF_INET6:
                raise OSError(97, "Address family not supported by protocol")
            return good

        conn = _PrivateNetworkHTTPConnection("whisper.local", 9000, timeout=5)
        with patch("socket.getaddrinfo", return_value=[_info("fd00::5", 9000), _info("10.0.0.5", 9000)]), \
             patch("socket.socket", side_effect=make_socket):
            conn.connect()
        good.connect.assert_called_once_with(("10.0.0.5", 9000))

    def test_source_address_is_bound_before_connecting(self):
        conn = _PrivateNetworkHTTPConnection("whisper.local", 9000, source_address=("10.0.0.9", 0))
        with patch("socket.getaddrinfo", return_value=[_info("10.0.0.5", 9000)]), \
             patch("socket.socket") as socket_cls:
            conn.connect()
        socket_cls.return_value.bind.assert_called_once_with(("10.0.0.9", 0))

    def test_name_is_resolved_again_for_every_connection(self):
        # DNS rebinding: the second lookup returns a public address.
        answers = iter([[_info("10.0.0.2", 9000)], [_info("8.8.4.4", 9000)]])
        with patch("socket.getaddrinfo", side_effect=lambda *a, **k: next(answers)), \
             patch("socket.socket"):
            _PrivateNetworkHTTPConnection("whisper.local", 9000).connect()
            with self.assertRaises(OSError):
                _PrivateNetworkHTTPConnection("whisper.local", 9000).connect()


class _Redirect(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/start":
            self.send_response(302)
            self.send_header("Location", "/next")
            self.end_headers()
        else:
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok")

    def log_message(self, *args):
        pass


class PrivateNetworkHandlerTests(unittest.TestCase):
    def setUp(self):
        self.server = http.server.HTTPServer(("127.0.0.1", 0), _Ok)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.url = f"http://localhost:{self.server.server_port}/"
        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), _PrivateNetworkHTTPHandler,
        )

    def test_reaches_a_loopback_server(self):
        real = socket.getaddrinfo

        def ipv4_only(host, port, *args, **kwargs):
            return [i for i in real(host, port, *args, **kwargs) if i[0] == socket.AF_INET]

        with patch("socket.getaddrinfo", side_effect=ipv4_only):
            with self.opener.open(self.url, timeout=5) as response:
                self.assertEqual(response.read(), b"ok")

    def test_refuses_a_name_that_resolves_publicly(self):
        with patch("socket.getaddrinfo", return_value=[_info("93.184.216.34", self.server.server_port)]):
            with self.assertRaises(urllib.error.URLError):
                self.opener.open(self.url, timeout=5)


    def test_a_same_origin_redirect_is_resolved_and_checked_again(self):
        # DNS rebinding between the first request and the redirected one:
        # the second connection resolves publicly and is refused.
        server = http.server.HTTPServer(("127.0.0.1", 0), _Redirect)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        port = server.server_port
        answers = iter([[_info("127.0.0.1", port)], [_info("203.0.113.7", port)]])
        with patch("socket.getaddrinfo", side_effect=lambda *a, **k: next(answers)):
            with self.assertRaises(urllib.error.URLError) as caught:
                self.opener.open(f"http://whisper.local:{port}/start", timeout=5)
        self.assertIn("203.0.113.7", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
