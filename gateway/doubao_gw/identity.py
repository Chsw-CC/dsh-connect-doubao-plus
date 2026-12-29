"""Credential / identity layer for doubao_gw.

Primary source: the Doubao desktop client's own DevTools (CDP) port. Chromium
holds an exclusive lock on its Cookies SQLite database and encrypts values with
App-Bound Encryption (v20), so the running client's DevTools endpoint is the
only stable way to read the live cookie jar and device identifiers.

Also supported:
  * `--from-replay` imports a previously captured desktop request identity from
    magpie's `%LOCALAPPDATA%/magpie-doubao-work/replay.json`
  * `--cookie` builds an identity from a pasted cookie string
  * `.env` / environment variables DOUBAO_COOKIE, DOUBAO_UA, DOUBAO_QUERY

CLI:
  python -m doubao_gw.identity --show
  python -m doubao_gw.identity --cdp 9222 --save
  python -m doubao_gw.identity --cdp http://127.0.0.1:9222 --save
  python -m doubao_gw.identity --launch --port 9222 --save
  python -m doubao_gw.identity --from-replay --save
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import re
import socket
import struct
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from .config import (
    DEFAULT_CONFIG, OPTIONAL_COOKIE_NAMES, REQUIRED_COOKIE_NAMES,
    data_dir, env_path, read_env_file, write_env_file, project_root,
)

DESKTOP_QUERY_ORDER = [
    "version_code", "language", "device_platform", "doubao_device_platform", "aid", "os", "real_aid",
    "pkg_type", "device_id", "pc_version", "doubao_pc_version", "web_id", "tea_uuid", "region",
    "sys_region", "samantha_web", "web_platform", "use-olympus-account", "runtime", "runtime_version",
    "client_platform", "chromium_version", "channel", "fp", "web_tab_id",
    "device_access_capabilities", "include_self", "aggregate_by_pc_uuid",
    "device_classes", "device_classes", "device_classes",
]


class IdentityError(RuntimeError):
    pass


@dataclass
class DoubaoIdentity:
    cookie: str
    ua: str
    query: str
    source: str = "unknown"
    device_id: str = ""
    web_id: str = ""
    tea_uuid: str = ""
    fp: str = ""
    aid: str = "582478"
    pc_version: str = "2.41.12"
    account_name: str = ""
    saved_at: float = 0.0
    cookies: dict = field(default_factory=dict)


# ------------------------------- helpers ----------------------------------

def parse_cookie(cookie: str) -> dict:
    out = {}
    for part in str(cookie or "").split(";"):
        if "=" not in part:
            continue
        k, v = part.split("=", 1)
        k = k.strip()
        if k:
            out[k] = v.strip()
    return out


def order_cookie_string(cookies: dict) -> str:
    parts = []
    seen = set()
    for name in REQUIRED_COOKIE_NAMES + OPTIONAL_COOKIE_NAMES:
        if name in cookies and cookies[name] != "":
            parts.append(f"{name}={cookies[name]}")
            seen.add(name)
    for name in sorted(cookies):
        if name not in seen and cookies[name] != "":
            parts.append(f"{name}={cookies[name]}")
    return "; ".join(parts)


def query_pairs(query: str) -> list[tuple[str, str]]:
    return list(urllib.parse.parse_qsl(str(query or ""), keep_blank_values=True))


def query_dict(query: str) -> dict:
    return dict(query_pairs(query))


def default_desktop_ua(pc_version: str = "2.41.12") -> str:
    return ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
            f"Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/{pc_version}")


def ensure_desktop_ua(ua: str, pc_version: str = "2.41.12") -> str:
    ua = str(ua or "").strip()
    if not ua:
        return default_desktop_ua(pc_version)
    if "SamanthaDoubao/" in ua:
        return ua
    if "Chrome/" in ua:
        return f"{ua} SamanthaDoubao/{pc_version}"
    return default_desktop_ua(pc_version)


def build_desktop_query(ids: dict, cfg: dict | None = None) -> str:
    up = (cfg or DEFAULT_CONFIG)["upstream"]
    pc_version = str(ids.get("pc_version") or up.get("pc_version") or "2.41.12")
    device_id = str(ids.get("device_id") or "")
    values = {
        "version_code": "20800",
        "language": "zh",
        "device_platform": "web",
        "doubao_device_platform": "desktop",
        "aid": str(ids.get("aid") or "582478"),
        "os": "windows",
        "real_aid": str(ids.get("aid") or "582478"),
        "pkg_type": "release_version",
        "device_id": device_id,
        "pc_version": pc_version,
        "doubao_pc_version": pc_version,
        "web_id": str(ids.get("web_id") or ""),
        "tea_uuid": str(ids.get("tea_uuid") or device_id),
        "region": "CN",
        "sys_region": "CN",
        "samantha_web": "1",
        "web_platform": "desktop",
        "use-olympus-account": "1",
        "runtime": "web",
        "runtime_version": str(ids.get("runtime_version") or up.get("runtime_version") or "3.50.4"),
        "client_platform": "pc_client",
        "chromium_version": str(ids.get("chromium_version") or up.get("chromium_version") or "147.0.7727.149"),
        "channel": "win",
        "fp": str(ids.get("fp") or (f"verify_{device_id}" if device_id else "")),
        "web_tab_id": str(ids.get("web_tab_id") or uuid.uuid4()),
    }
    pairs = []
    for key in DESKTOP_QUERY_ORDER:
        if key in values and values[key] not in ("", None):
            pairs.append((key, values[key]))
    pairs += [("device_access_capabilities", "2"), ("include_self", "true"), ("aggregate_by_pc_uuid", "true"),
              ("device_classes", "1"), ("device_classes", "2"), ("device_classes", "3")]
    return urllib.parse.urlencode(pairs)


def make_identity(cookie: str, ua: str = "", query: str = "", source: str = "manual",
                  account_name: str = "", extra_ids: dict | None = None, cfg: dict | None = None) -> DoubaoIdentity:
    cookies = parse_cookie(cookie)
    if "sessionid" not in cookies and "sessionid_ss" not in cookies:
        raise IdentityError("cookie 中缺少 sessionid / sessionid_ss，无法作为豆包登录凭据")
    q = str(query or "").strip()
    qd = query_dict(q)
    ids = dict(extra_ids or {})
    for key in ("device_id", "web_id", "tea_uuid", "fp", "aid", "pc_version"):
        if qd.get(key):
            ids.setdefault(key, qd[key])
    pc_version = str(ids.get("pc_version") or (cfg or DEFAULT_CONFIG)["upstream"].get("pc_version") or "2.41.12")
    if not q:
        if not ids.get("device_id"):
            raise IdentityError("缺少 query 参数且没有 device_id，无法构造桌面端查询串")
        q = build_desktop_query(ids, cfg)
        qd = query_dict(q)
    ua_final = ensure_desktop_ua(ua, pc_version)
    return DoubaoIdentity(
        cookie=order_cookie_string(cookies) or cookie,
        ua=ua_final,
        query=q,
        source=source,
        device_id=str(qd.get("device_id") or ids.get("device_id") or ""),
        web_id=str(qd.get("web_id") or ids.get("web_id") or ""),
        tea_uuid=str(qd.get("tea_uuid") or ids.get("tea_uuid") or qd.get("device_id") or ""),
        fp=str(qd.get("fp") or ids.get("fp") or ""),
        aid=str(qd.get("aid") or ids.get("aid") or "582478"),
        pc_version=str(qd.get("pc_version") or qd.get("doubao_pc_version") or pc_version),
        account_name=account_name or "",
        saved_at=time.time(),
        cookies=cookies,
    )


def identity_to_json(identity: DoubaoIdentity) -> dict:
    return {
        "cookie": identity.cookie, "ua": identity.ua, "query": identity.query,
        "source": identity.source, "device_id": identity.device_id, "web_id": identity.web_id,
        "tea_uuid": identity.tea_uuid, "fp": identity.fp, "aid": identity.aid,
        "pc_version": identity.pc_version, "account_name": identity.account_name,
        "saved_at": identity.saved_at,
    }


def identity_from_json(doc: dict, source: str | None = None) -> DoubaoIdentity:
    return make_identity(doc.get("cookie", ""), doc.get("ua", ""), doc.get("query", ""),
                         source or doc.get("source") or "identity.json",
                         account_name=doc.get("account_name", ""),
                         extra_ids={k: doc.get(k) for k in ("device_id", "web_id", "tea_uuid", "fp", "aid", "pc_version") if doc.get(k)})


def identity_file() -> Path:
    return data_dir() / "identity.json"


def save_identity(identity: DoubaoIdentity) -> dict:
    """Write .env (the user-facing credential file) and data/identity.json."""
    env_values = {
        "DOUBAO_COOKIE": identity.cookie,
        "DOUBAO_UA": identity.ua,
        "DOUBAO_QUERY": identity.query,
        "DOUBAO_DEVICE_ID": identity.device_id,
        "DOUBAO_WEB_ID": identity.web_id,
        "DOUBAO_TEA_UUID": identity.tea_uuid,
        "DOUBAO_FP": identity.fp,
        "DOUBAO_AID": identity.aid,
        "DOUBAO_PC_VERSION": identity.pc_version,
        "DOUBAO_IDENTITY_SOURCE": identity.source,
        "DOUBAO_IDENTITY_AT": str(int(identity.saved_at or time.time())),
    }
    if identity.account_name:
        env_values["DOUBAO_ACCOUNT"] = identity.account_name
    path = write_env_file(env_values)
    doc = identity_to_json(identity)
    doc["path"] = str(path)
    fi = identity_file()
    fi.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    try:
        os.chmod(fi, 0o600)
    except OSError:
        pass
    return {"env": str(path), "identity": str(fi)}


def replay_path() -> Path:
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~/AppData/Local")
    return Path(base) / "magpie-doubao-work" / "replay.json"


def load_replay_identity() -> DoubaoIdentity:
    path = replay_path()
    if not path.exists():
        raise IdentityError(f"未找到 magpie replay 凭据: {path}")
    doc = json.loads(path.read_text(encoding="utf-8-sig"))
    ident = make_identity(doc.get("cookie", ""), doc.get("ua", ""), doc.get("query", ""), source="magpie-replay")
    ident.account_name = str(doc.get("account_name") or "")
    return ident


def load_identity(auto_import: bool = True) -> DoubaoIdentity:
    """Load the active identity: environment/.env first, then identity.json, then local replay snapshot."""
    env = read_env_file()
    cookie = os.environ.get("DOUBAO_COOKIE") or env.get("DOUBAO_COOKIE") or ""
    ua = os.environ.get("DOUBAO_UA") or env.get("DOUBAO_UA") or ""
    query = os.environ.get("DOUBAO_QUERY") or env.get("DOUBAO_QUERY") or ""
    if cookie:
        extra = {
            "device_id": os.environ.get("DOUBAO_DEVICE_ID") or env.get("DOUBAO_DEVICE_ID") or "",
            "web_id": env.get("DOUBAO_WEB_ID", ""), "tea_uuid": env.get("DOUBAO_TEA_UUID", ""),
            "fp": env.get("DOUBAO_FP", ""), "aid": env.get("DOUBAO_AID", ""),
            "pc_version": os.environ.get("DOUBAO_PC_VERSION") or env.get("DOUBAO_PC_VERSION") or "",
        }
        if not query:
            rp = replay_path()
            if rp.exists():
                try:
                    rdoc = json.loads(rp.read_text(encoding="utf-8-sig"))
                    query = rdoc.get("query", "")
                    if not ua:
                        ua = rdoc.get("ua", "")
                except Exception:
                    pass
        ident = make_identity(cookie, ua, query, source=env.get("DOUBAO_IDENTITY_SOURCE") or "env",
                              account_name=env.get("DOUBAO_ACCOUNT", ""),
                              extra_ids={k: v for k, v in extra.items() if v})
        return ident
    fi = identity_file()
    if fi.exists():
        try:
            ident = identity_from_json(json.loads(fi.read_text(encoding="utf-8")))
        except Exception as exc:
            raise IdentityError(f"无法读取 {fi}: {exc}") from exc
        # An explicit sign-out writes a logged_out marker next to identity.json
        # and blanks its cookie; without this check load_identity() would fall
        # through to the replay snapshot and silently resurrect the session.
        if fi.parent.joinpath("logged_out").exists():
            raise IdentityError("网关身份已退出登录；请在面板点「网关登录」重新获取登录态")
        return ident
    if fi.parent.joinpath("logged_out").exists():
        raise IdentityError("网关身份已退出登录；请在面板点「网关登录」重新获取登录态")
    if auto_import and replay_path().exists():
        return load_replay_identity()
    raise IdentityError(
        "没有可用的豆包登录身份：请运行 `python -m doubao_gw.identity --cdp 9222 --save` 从豆包客户端 DevTools 口读取，"
        "或用 `--from-replay --save` 导入 magpie 的桌面端凭据快照。"
    )


def identity_revision() -> tuple:
    """Fingerprint of on-disk identity files for hot reload."""
    rev = []
    for p in (env_path(), identity_file()):
        try:
            st = p.stat()
            rev.append((str(p), st.st_mtime_ns, st.st_size))
        except OSError:
            rev.append((str(p), 0, 0))
    return tuple(rev)


def identity_summary(ident: DoubaoIdentity) -> dict:
    cookies = ident.cookies or parse_cookie(ident.cookie)
    missing = [n for n in REQUIRED_COOKIE_NAMES if not cookies.get(n)]
    return {
        "ok": True,
        "source": ident.source,
        "account_name": ident.account_name or None,
        "cookie_names": list(cookies.keys()),
        "cookie_count": len(cookies),
        "cookie_bytes": len(ident.cookie),
        "required_present": [n for n in REQUIRED_COOKIE_NAMES if cookies.get(n)],
        "required_missing": missing,
        "desktop_ua": "SamanthaDoubao/" in ident.ua,
        "ua": ident.ua,
        "device_id": ident.device_id,
        "web_id": ident.web_id,
        "tea_uuid": ident.tea_uuid,
        "fp": ident.fp,
        "aid": ident.aid,
        "pc_version": ident.pc_version,
        "query_params": len(query_pairs(ident.query)),
        "has_web_tab_id": bool(query_dict(ident.query).get("web_tab_id")),
        "saved_at": ident.saved_at,
    }


# --------------------------- minimal CDP / WebSocket ------------------------

class _WebSocket:
    """Just enough RFC 6455 for loopback DevTools: text frames, ping/pong, close, fragmentation."""

    def __init__(self, url: str, timeout: float = 15.0):
        u = urllib.parse.urlparse(url)
        host = u.hostname or "127.0.0.1"
        port = u.port or 80
        path = u.path or "/"
        if u.query:
            path += "?" + u.query
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode("ascii"))
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise IdentityError("CDP WebSocket 握手失败：连接被关闭")
            buf += chunk
        head, rest = buf.split(b"\r\n\r\n", 1)
        status_line = head.split(b"\r\n", 1)[0]
        if b" 101 " not in status_line + b" ":
            raise IdentityError(f"CDP WebSocket 握手被拒绝: {status_line.decode('utf-8', 'replace')}")
        self.buf = rest

    def _read_exact(self, n: int) -> bytes:
        while len(self.buf) < n:
            chunk = self.sock.recv(max(4096, n - len(self.buf)))
            if not chunk:
                raise IdentityError("CDP WebSocket 连接已关闭")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _send_frame(self, opcode: int, payload: bytes):
        mask = os.urandom(4)
        header = bytearray([0x80 | opcode])
        n = len(payload)
        if n < 126:
            header.append(0x80 | n)
        elif n < 65536:
            header.append(0x80 | 126)
            header += struct.pack(">H", n)
        else:
            header.append(0x80 | 127)
            header += struct.pack(">Q", n)
        header += mask
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def send_text(self, text: str):
        self._send_frame(0x1, text.encode("utf-8"))

    def recv_text(self, timeout: float | None = None) -> str:
        if timeout is not None:
            self.sock.settimeout(timeout)
        fragments = []
        while True:
            b1, b2 = self._read_exact(2)
            fin = bool(b1 & 0x80)
            opcode = b1 & 0x0F
            masked = bool(b2 & 0x80)
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack(">H", self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack(">Q", self._read_exact(8))[0]
            mask = self._read_exact(4) if masked else None
            payload = self._read_exact(length) if length else b""
            if masked and mask:
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
            if opcode == 0x9:  # ping
                self._send_frame(0xA, payload)
                continue
            if opcode == 0xA:  # pong
                continue
            if opcode == 0x8:  # close
                raise IdentityError("CDP WebSocket 被对端关闭")
            if opcode in (0x1, 0x0):
                fragments.append(payload)
                if fin:
                    return b"".join(fragments).decode("utf-8", "replace")
                continue
            # binary or unknown: ignore

    def close(self):
        try:
            self._send_frame(0x8, b"")
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass


class CdpClient:
    def __init__(self, ws_url: str, timeout: float = 20.0):
        self.ws = _WebSocket(ws_url, timeout=timeout)
        self.next_id = 0

    def call(self, method: str, params: dict | None = None, timeout: float = 20.0):
        self.next_id += 1
        rid = self.next_id
        self.ws.send_text(json.dumps({"id": rid, "method": method, "params": params or {}}))
        deadline = time.time() + timeout
        while time.time() < deadline:
            msg = json.loads(self.ws.recv_text(timeout=max(0.5, deadline - time.time())))
            if msg.get("id") == rid:
                if "error" in msg:
                    raise IdentityError(f"CDP {method} 失败: {msg['error']}")
                return msg.get("result") or {}
        raise IdentityError(f"CDP {method} 超时")

    def close(self):
        self.ws.close()


def _http_json(url: str, timeout: float = 5.0):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(url, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def cdp_base(cdp: str | None, port: int | None = None) -> str:
    raw = (cdp or os.environ.get("DOUBAO_CDP_URL") or "").strip()
    if raw.startswith("http://") or raw.startswith("https://"):
        return raw.rstrip("/")
    if raw.isdigit():
        return f"http://127.0.0.1:{raw}"
    if raw:
        return f"http://{raw}".rstrip("/")
    p = port or int(os.environ.get("DOUBAO_CDP_PORT") or 9222)
    return f"http://127.0.0.1:{p}"


def probe_cdp(base: str, timeout: float = 2.0):
    try:
        return _http_json(base + "/json/version", timeout=timeout)
    except Exception:
        return None


def find_doubao_exe() -> Path | None:
    cands = []
    env = (os.environ.get("DOUBAO_EXE_PATH") or "").strip()
    if env:
        cands.append(Path(env))
    if os.name == "nt":
        try:
            import winreg
            for root in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
                try:
                    with winreg.OpenKey(root, r"Software\Microsoft\Windows\CurrentVersion\App Paths\Doubao.exe") as key:
                        path = str(winreg.QueryValue(key, None) or "").strip().strip('"')
                    if path:
                        cands.append(Path(path))
                except OSError:
                    pass
        except ImportError:
            pass
    local = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~/AppData/Local")
    cands.append(Path(local) / "Doubao" / "Application" / "app" / "Doubao.exe")
    cands.append(Path(local) / "DoubaoWork" / "Application" / "app" / "DoubaoWork.exe")
    for c in cands:
        if c.is_file():
            return c
    return None


def launch_doubao_cdp(port: int, user_data_dir: str | None = None, wait_seconds: float = 25.0) -> str:
    """Start the official Doubao client with a loopback-only DevTools port.

    Deliberately NO --remote-allow-origins=*; the Python client sends no Origin
    header, which DevTools accepts without that flag.
    """
    exe = find_doubao_exe()
    if exe is None:
        raise IdentityError("未找到豆包客户端 Doubao.exe（可用 DOUBAO_EXE_PATH 指定 exe 路径）")
    base = f"http://127.0.0.1:{port}"
    if probe_cdp(base, timeout=1.0):
        return base
    args = [str(exe), f"--remote-debugging-port={port}", "--remote-debugging-address=127.0.0.1"]
    if user_data_dir:
        args.append(f"--user-data-dir={user_data_dir}")
    subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)
    deadline = time.time() + wait_seconds
    while time.time() < deadline:
        time.sleep(0.4)
        if probe_cdp(base, timeout=1.0):
            return base
    raise IdentityError(
        f"已尝试启动 {exe} 并开放 127.0.0.1:{port}，但端口未响应。若豆包客户端已在运行（未带调试参数），请先完全退出客户端再试 --launch；"
        "或用 --cdp 连接已经开启调试口的客户端。"
    )


def read_identity_from_cdp(cdp: str | None = None, port: int | None = None,
                           launch: bool = False, user_data_dir: str | None = None) -> DoubaoIdentity:
    base = cdp_base(cdp, port)
    ver = probe_cdp(base)
    if ver is None and launch:
        p = port or (int(urllib.parse.urlparse(base).port or 9222))
        base = launch_doubao_cdp(p, user_data_dir=user_data_dir)
        ver = probe_cdp(base)
    if ver is None:
        raise IdentityError(
            f"无法连接 CDP 调试口 {base}。请确认豆包客户端以 --remote-debugging-port 启动，或用 --launch（先退出已运行的客户端）"
        )
    try:
        targets = _http_json(base + "/json/list", timeout=5.0)
    except Exception as exc:
        raise IdentityError(f"读取 {base}/json/list 失败: {exc}") from exc
    pages = [t for t in targets if t.get("type") in ("page", "webview", "iframe") and t.get("webSocketDebuggerUrl")]

    def _rank(t):
        u = str(t.get("url") or "")
        if "doubao.com" in u:
            return 0
        if "doubao-chat" in u:
            return 1
        if u.startswith("doubao://"):
            return 2
        return 3

    pages.sort(key=_rank)
    if not pages:
        raise IdentityError("CDP 中没有可用的豆包页面目标；请确认客户端已打开并登录")
    parsed_base = urllib.parse.urlparse(base)
    js = r"""
    (() => {
      const out = { href: location.href, ua: navigator.userAgent, title: document.title, q: {}, ls: {}, ids: {} };
      try { out.q = Object.fromEntries(new URL(location.href).searchParams.entries()); } catch (e) {}
      const scan = (v) => {
        if (typeof v !== 'string' || !v) return;
        let m = v.match(/\\?"(?:deviceId|device_id|install_id|installId)\\?"\s*:\s*\\?"(\d{6,25})/);
        if (!m) m = v.match(/(?:deviceId|device_id|install_id)=(\d{6,25})/);
        if (m && !out.ids.device_id) out.ids.device_id = m[1];
        m = v.match(/\\?"(?:web_id|webId)\\?"\s*:\s*\\?"(\d{6,25})/);
        if (m && !out.ids.web_id) out.ids.web_id = m[1];
      };
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i); const v = localStorage.getItem(k) || '';
          if (/device|web_id|webid|tea_uuid|install|fp|aid|region|pc_version|samantha|tea_cache/i.test(k) && v.length < 20000) out.ls[k] = v;
          scan(v);
        }
      } catch (e) {}
      try { out.cookie = document.cookie; } catch (e) {}
      return JSON.stringify(out);
    })()
    """
    cookie_map = {}
    info = {}
    used_target_url = ""
    for target in pages[:5]:
        ws_url = target.get("webSocketDebuggerUrl")
        try:
            parsed_ws = urllib.parse.urlparse(ws_url)
            ws_url = parsed_ws._replace(netloc=f"{parsed_base.hostname}:{parsed_base.port}").geturl()
            client = CdpClient(ws_url, timeout=15.0)
        except Exception:
            continue
        try:
            try:
                client.call("Network.enable", timeout=5.0)
            except Exception:
                pass
            cookies = []
            for method in ("Network.getAllCookies", "Storage.getCookies"):
                try:
                    res = client.call(method, timeout=8.0)
                    cookies = res.get("cookies") or []
                    if cookies:
                        break
                except Exception:
                    continue
            for c in cookies:
                domain = str(c.get("domain") or "").lower()
                if "doubao.com" not in domain:
                    continue
                name = c.get("name")
                if name and name not in cookie_map:
                    cookie_map[name] = c.get("value", "")
            try:
                res = client.call("Runtime.evaluate", {"expression": js, "returnByValue": True, "awaitPromise": False}, timeout=10.0)
                val = (res.get("result") or {}).get("value")
                cand = json.loads(val) if isinstance(val, str) and val else {}
            except Exception:
                cand = {}
            if isinstance(cand, dict) and cand:
                cand_ids = cand.get("ids") if isinstance(cand.get("ids"), dict) else {}
                cand_q = cand.get("q") if isinstance(cand.get("q"), dict) else {}
                have_dev = bool(cand_ids.get("device_id") or cand_q.get("device_id"))
                prev_ids = info.get("ids") if isinstance(info.get("ids"), dict) else {}
                prev_q = info.get("q") if isinstance(info.get("q"), dict) else {}
                if (not info) or (have_dev and not (prev_ids.get("device_id") or prev_q.get("device_id"))):
                    info = cand
                    used_target_url = str(target.get("url") or "")
                if have_dev:
                    break
        finally:
            client.close()

    if not cookie_map:
        raise IdentityError("CDP 返回的 Cookie 中没有 doubao.com 域（客户端可能尚未登录）")
    if "sessionid" not in cookie_map and "sessionid_ss" not in cookie_map:
        raise IdentityError("CDP Cookie 中没有 sessionid，客户端登录态可能已失效，请先在客户端重新登录")
    allowed_cookies = set(REQUIRED_COOKIE_NAMES) | set(OPTIONAL_COOKIE_NAMES)
    kept_cookies = {k: v for k, v in cookie_map.items() if k in allowed_cookies}

    q = info.get("q") if isinstance(info.get("q"), dict) else {}
    ls = info.get("ls") if isinstance(info.get("ls"), dict) else {}
    ids_raw = info.get("ids") if isinstance(info.get("ids"), dict) else {}
    ua = str(info.get("ua") or "")
    page_url = str(info.get("href") or used_target_url or "")
    if not q:
        q = dict(urllib.parse.parse_qsl(urllib.parse.urlparse(page_url).query, keep_blank_values=True))

    device_id = str(ids_raw.get("device_id") or q.get("device_id") or "")
    if not device_id:
        blob = json.dumps(ls, ensure_ascii=False)
        m = re.search(r'device_?[Ii]d\\?"?\s*:\s*\\?"?(\d{6,25})', blob)
        if m:
            device_id = m.group(1)
    if not device_id:
        raise IdentityError("CDP 页面未暴露 device_id（当前客户端页面可能尚未进入已登录的对话页）。请在豆包客户端打开对话窗口并登录后重试。")
    web_id = str(ids_raw.get("web_id") or q.get("web_id") or "")
    if not web_id:
        try:
            w = json.loads(ls.get("samantha_web_web_id") or "{}")
            if isinstance(w, dict) and isinstance(w.get("web_id"), str):
                web_id = w["web_id"]
        except Exception:
            pass
    if not web_id:
        web_id = device_id
    m_pc = re.search(r"SamanthaDoubao/([\d.]+)", ua)
    pc_version = m_pc.group(1) if m_pc else str(DEFAULT_CONFIG["upstream"].get("pc_version") or "2.41.12")
    ids = {"device_id": device_id, "web_id": web_id, "tea_uuid": str(q.get("tea_uuid") or device_id),
           "fp": str(q.get("fp") or f"verify_{device_id}"), "aid": str(q.get("aid") or "582478"), "pc_version": pc_version}
    if q.get("device_id") and q.get("aid"):
        query = urllib.parse.urlencode([(k, str(v)) for k, v in q.items()])
    else:
        query = build_desktop_query(ids)
    ident = make_identity(order_cookie_string(kept_cookies), ua, query, source="cdp:" + base, extra_ids=ids)
    ident.account_name = str(os.environ.get("DOUBAO_ACCOUNT") or "")
    return ident


# ---------------------------------- CLI -------------------------------------

def print_summary(ident: DoubaoIdentity):
    s = identity_summary(ident)
    print("豆包身份摘要（Cookie 值已隐藏）")
    print(f"  来源            {s['source']}")
    print(f"  account         {s['account_name'] or '—'}")
    print(f"  Cookie          {len(s['cookie_names'])} 个 / {s['cookie_bytes']} 字节: {', '.join(s['cookie_names'])}")
    print(f"  必需 Cookie     已具备: {', '.join(s['required_present']) or '无'}")
    print(f"                 缺少:   {', '.join(s['required_missing']) or '无'}")
    print(f"  UA 桌面端标识    {'SamanthaDoubao (已具备)' if s['desktop_ua'] else '缺失'}  ({s['ua'][:110]}{'…' if len(s['ua']) > 110 else ''})")
    print(f"  device_id       {s['device_id']}")
    print(f"  web_id          {s['web_id'] or '—'}    tea_uuid: {s['tea_uuid'] or '—'}")
    print(f"  fp / aid        {s['fp'] or '—'} / {s['aid']}    pc_version: {s['pc_version']}")
    print(f"  query 参数       {s['query_params']} 个 (web_tab_id: {'有' if s['has_web_tab_id'] else '无'})")
    print(f"  .env            {env_path()}")
    print(f"  identity.json   {identity_file()}")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="python -m doubao_gw.identity", description="豆包客户端凭据/身份层（CDP → Cookie + 设备标识）")
    parser.add_argument("--cdp", help="CDP 端口或地址，如 9222 或 http://127.0.0.1:9222")
    parser.add_argument("--port", type=int, default=None, help="CDP 端口（默认 9222）")
    parser.add_argument("--launch", action="store_true", help="CDP 不可达时启动豆包客户端并开放仅回环调试口")
    parser.add_argument("--user-data-dir", default=None, help="配合 --launch 指定客户端用户数据目录")
    parser.add_argument("--from-replay", action="store_true", help="导入 magpie doubao-work 的 replay.json 桌面凭据")
    parser.add_argument("--cookie", default=None, help="用给定的 Cookie 串构造身份（配合已有 .env 的 UA/QUERY 或默认桌面 query）")
    parser.add_argument("--save", action="store_true", help="把得到的身份写回 .env 与 data/identity.json")
    parser.add_argument("--show", action="store_true", help="显示当前身份摘要")
    parser.add_argument("--json", action="store_true", help="输出 JSON 摘要（不含 Cookie 值）")
    args = parser.parse_args(argv)

    try:
        ident = None
        if args.from_replay:
            ident = load_replay_identity()
        elif args.cookie is not None:
            env = read_env_file()
            query = env.get("DOUBAO_QUERY") or ""
            ua = env.get("DOUBAO_UA") or ""
            if not query and replay_path().exists():
                rdoc = json.loads(replay_path().read_text(encoding="utf-8-sig"))
                query = rdoc.get("query", "")
                ua = ua or rdoc.get("ua", "")
            ident = make_identity(args.cookie, ua, query, source="manual-cookie",
                                  extra_ids={"device_id": env.get("DOUBAO_DEVICE_ID", ""), "web_id": env.get("DOUBAO_WEB_ID", "")})
        elif args.cdp or args.launch or args.port:
            ident = read_identity_from_cdp(args.cdp, args.port, args.launch, args.user_data_dir)
        elif args.show or args.save:
            ident = load_identity()

        if ident is None:
            ident = load_identity()
            if args.json:
                print(json.dumps(identity_summary(ident), ensure_ascii=False, indent=2))
            else:
                print_summary(ident)
            print("\n提示：用 `python -m doubao_gw.identity --cdp 9222 --save` 从客户端 DevTools 口刷新并写回 .env。")
            return 0

        if args.save:
            paths = save_identity(ident)
            if args.json:
                out = identity_summary(ident)
                out["saved"] = paths
                print(json.dumps(out, ensure_ascii=False, indent=2))
            else:
                print_summary(ident)
                print(f"\n已保存：{paths['env']} 与 {paths['identity']}（网关会在下一次请求前热重建上游客户端）")
        else:
            if args.json:
                print(json.dumps(identity_summary(ident), ensure_ascii=False, indent=2))
            else:
                print_summary(ident)
                print("\n未加 --save，仅显示；加 --save 写回 .env")
        return 0
    except IdentityError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
