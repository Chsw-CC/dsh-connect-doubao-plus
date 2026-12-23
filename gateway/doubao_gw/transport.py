"""Transport layer for doubao_gw.

Primary: curl_cffi with a browser impersonation profile, so the TLS / HTTP2
fingerprint, header order and query order match a Chromium-family client. No
a_bogus / msToken signature is generated or required by the main route.

Fallback: stdlib http.client (HTTP/1.1, same headers) when curl_cffi is absent.
"""
from __future__ import annotations

import http.client
import ssl
import threading
import urllib.parse
from dataclasses import dataclass

try:  # installed per project: pip install curl_cffi
    from curl_cffi import requests as _curl_requests
    HAVE_CURL_CFFI = True
except Exception:  # pragma: no cover - exercised only on machines without the wheel
    _curl_requests = None
    HAVE_CURL_CFFI = False


class TransportError(RuntimeError):
    def __init__(self, message: str, kind: str = "network"):
        super().__init__(message)
        self.kind = kind  # network | timeout | tls


@dataclass
class StreamHandle:
    status_code: int
    headers: dict
    url: str
    backend: str
    _resp: object = None
    _conn: object = None

    def header(self, name: str, default: str = "") -> str:
        lname = name.lower()
        for k, v in self.headers.items():
            if str(k).lower() == lname:
                return str(v)
        return default

    @property
    def content_type(self) -> str:
        return self.header("content-type")

    def iter_bytes(self, chunk_size: int = 4096):
        if self.backend == "curl":
            try:
                for chunk in self._resp.iter_content(chunk_size=chunk_size):
                    if chunk:
                        yield chunk
            finally:
                self.close()
            return
        # stdlib backend
        try:
            while True:
                data = self._resp.read1(chunk_size)
                if not data:
                    break
                yield data
        finally:
            self.close()

    def read_all(self, limit: int = 4 * 1024 * 1024) -> bytes:
        buf = bytearray()
        try:
            for chunk in self.iter_bytes(8192):
                buf.extend(chunk)
                if len(buf) >= limit:
                    break
        finally:
            self.close()
        return bytes(buf)

    def close(self):
        try:
            if self.backend == "curl":
                self._resp.close()
            else:
                self._resp.close()
                self._conn.close()
        except Exception:
            pass


class DoubaoTransport:
    def __init__(self, impersonate: str = "chrome146", http_version: int | None = 2):
        self.impersonate = impersonate
        self.http_version = http_version
        self._local = threading.local()
        self.backend = "curl" if HAVE_CURL_CFFI else "stdlib"

    def _session(self):
        sess = getattr(self._local, "session", None)
        if sess is None or getattr(self._local, "key", None) != (self.impersonate, self.http_version):
            kwargs = {"impersonate": self.impersonate}
            if self.http_version:
                kwargs["http_version"] = self.http_version
            try:
                sess = _curl_requests.Session(**kwargs)
            except Exception:
                # Unknown impersonate target or unsupported http_version value: let curl_cffi pick its default.
                sess = _curl_requests.Session(impersonate="chrome")
            self._local.session = sess
            self._local.key = (self.impersonate, self.http_version)
        return sess

    def post_stream(self, url: str, headers: list[tuple[str, str]], body: bytes,
                    connect_timeout: float = 15.0, read_timeout: float = 240.0) -> StreamHandle:
        if HAVE_CURL_CFFI:
            try:
                sess = self._session()
                resp = sess.post(
                    url, headers=headers, data=body, stream=True,
                    timeout=(connect_timeout, read_timeout), allow_redirects=False,
                    discard_cookies=True,
                )
                return StreamHandle(
                    status_code=int(resp.status_code),
                    headers=dict(resp.headers.items()),
                    url=url, backend="curl", _resp=resp,
                )
            except Exception as exc:  # curl_cffi raises its own RequestsError/CurlError hierarchy
                name = type(exc).__name__
                msg = str(exc)
                kind = "timeout" if ("timeout" in name.lower() or "timed out" in msg.lower() or "28" in msg[:4]) else "network"
                raise TransportError(f"curl_cffi transport error ({name}): {msg}", kind=kind) from exc
        return self._post_stream_stdlib(url, headers, body, connect_timeout, read_timeout)

    def _post_stream_stdlib(self, url: str, headers: list[tuple[str, str]], body: bytes,
                            connect_timeout: float, read_timeout: float) -> StreamHandle:
        u = urllib.parse.urlparse(url)
        host = u.hostname or ""
        port = u.port or (443 if u.scheme == "https" else 80)
        path = u.path or "/"
        if u.query:
            path += "?" + u.query
        try:
            if u.scheme == "https":
                conn = http.client.HTTPSConnection(host, port, timeout=connect_timeout, context=ssl.create_default_context())
            else:
                conn = http.client.HTTPConnection(host, port, timeout=connect_timeout)
            conn.connect()
            conn.sock.settimeout(read_timeout)
            conn.putrequest("POST", path, skip_host=False, skip_accept_encoding=True)
            has_cl = any(k.lower() == "content-length" for k, _ in headers)
            for k, v in headers:
                if k.lower() in ("host", "content-length", "connection"):
                    continue
                conn.putheader(k, v)
            conn.putheader("Connection", "close")
            if not has_cl:
                conn.putheader("Content-Length", str(len(body)))
            conn.endheaders()
            conn.send(body)
            resp = conn.getresponse()
            hdrs = {k: v for k, v in resp.getheaders()}
            return StreamHandle(status_code=int(resp.status), headers=hdrs, url=url, backend="stdlib", _resp=resp, _conn=conn)
        except Exception as exc:
            try:
                conn.close()  # type: ignore[possibly-undefined]
            except Exception:
                pass
            raise TransportError(f"stdlib transport error ({type(exc).__name__}): {exc}", kind="network") from exc

    def post_json(self, url: str, headers: list[tuple[str, str]], body: bytes,
                  connect_timeout: float = 15.0, read_timeout: float = 30.0) -> tuple[int, bytes, dict]:
        handle = self.post_stream(url, headers, body, connect_timeout=connect_timeout, read_timeout=read_timeout)
        try:
            data = handle.read_all(limit=8 * 1024 * 1024)
            return handle.status_code, data, handle.headers
        finally:
            handle.close()
