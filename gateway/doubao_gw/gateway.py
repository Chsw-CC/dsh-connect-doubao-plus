"""Loopback OpenAI-compatible HTTP gateway for Doubao (www.doubao.com /chat/completion)."""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import threading
import time
import traceback
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from . import __version__
from .accounts import AccountPool, AccountPoolError, Account, fmt_amount
from .admin import admin_html
from .config import (
    ConfigError, DEFAULT_CONFIG, data_dir, deep_merge, is_loopback_host, load_config, save_config, validate_config, env_path, project_root,
)
from .identity import (
    DoubaoIdentity, IdentityError, identity_revision, identity_summary, load_identity,
)
from .keys import (
    ALLOWED_SCOPES, KeyError_, KeyStore, ensure_admin_token, rotate_admin_token, verify_admin_token,
)
from .models import DoubaoModelPreset, ModelCatalog, ModelCatalogError, ModelDisabledError
from .protocol import (
    CHAT_AGENT_MODE, TASK_AGENT_MODE, LegacyStreamDecoder, MainStreamDecoder, StreamError,
    build_chat_body, build_headers, build_legacy_body, classify_http_failure, fallback_eligible,
    flatten_messages, query_url,
)
from .transport import DoubaoTransport, TransportError
from . import project as project_mod
from .acp import AcpError, AcpClient, cli_version, find_cli
from .acp_chat import AcpChatSession, build_full_prompt, stream_acp_parts, work_dir_of
from .usage import UsageLog

STARTED_AT = time.time()
STATE: "GatewayState | None" = None


def log(msg: str):
    try:
        print(msg, flush=True)
    except Exception:
        pass


def _iso(ts: float | None) -> str | None:
    if not ts:
        return None
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()


# ------------------------------- exceptions --------------------------------

class UpstreamFailure(RuntimeError):
    def __init__(self, error: StreamError, status: int | None = None, *, non_sse: bool = False,
                 protocol_error: bool = False, transport: bool = False, fallback_after: bool = False):
        super().__init__(str(error))
        self.error = error
        self.status = status
        self.non_sse = non_sse
        self.protocol_error = protocol_error
        self.transport = transport
        self.fallback_after = fallback_after


class PeekStream:
    """Part stream with a small prefix buffer so the first meaningful part can be inspected."""

    def __init__(self, gen):
        self.gen = gen
        self.buf: list[tuple] = []
        self.done = False

    def prime(self, limit: int = 400):
        while len(self.buf) < limit and not self.done:
            try:
                p = next(self.gen)
            except StopIteration:
                self.done = True
                break
            except Exception as exc:  # decoder/transport error during priming
                self.done = True
                raise exc
            self.buf.append(p)
            if p[0] in ("content", "reasoning", "error", "finish", "end"):
                break
        return self.buf

    def __iter__(self):
        for p in self.buf:
            yield p
        if not self.done:
            for p in self.gen:
                yield p

    def close(self):
        try:
            self.gen.close()
        except Exception:
            pass


class _AcpResponseStream:
    """Iterator over peeked ACP parts plus the live generator, with reliable close.

    CodeRabbit round 16: closing the response source MUST always propagate to
    stream_acp_parts(), whose finally cancels the CLI turn, unregisters its
    update/activity listeners and releases the per-session lock. A generator
    wrapper only runs its finally after the first next(); this object's
    close() closes the inner generator unconditionally, even if the response
    is abandoned before iteration starts.
    """

    def __init__(self, first_parts, acp_gen):
        self._prefix = list(first_parts)
        self._index = 0
        self._gen = acp_gen

    def __iter__(self):
        return self

    def __next__(self):
        if self._index < len(self._prefix):
            part = self._prefix[self._index]
            self._index += 1
            return part
        gen = self._gen
        if gen is None:
            raise StopIteration
        try:
            return next(gen)
        except StopIteration:
            self._gen = None
            raise

    def close(self):
        gen = self._gen
        self._gen = None
        self._prefix = []
        self._index = 0
        if gen is not None:
            try:
                gen.close()
            except Exception:
                pass


def _kind_to_http(kind: str) -> tuple[int, str]:
    return {
        "auth": (502, "upstream_auth_failed"),
        "verify": (403, "upstream_verify_required"),
        "rate_limit": (429, "upstream_rate_limited"),
        "param": (400, "upstream_invalid_param"),
        "content_blocked": (400, "content_blocked"),
        "not_found": (502, "upstream_not_found"),
        "invalid": (400, "upstream_invalid_request"),
        "protocol": (502, "upstream_protocol_error"),
        "network": (504, "upstream_unreachable"),
        "timeout": (504, "upstream_timeout"),
    }.get(kind, (502, "upstream_server_error"))


def failure_http(f: UpstreamFailure) -> tuple[int, str]:
    return _kind_to_http(f.error.kind)


class GatewayState:
    def __init__(self, override_config: dict | None = None):
        self.dir = data_dir()
        cfg = load_config()
        if override_config:
            cfg = validate_config(deep_merge(cfg, override_config))
        self.config = cfg
        self.keys = KeyStore(self.dir)
        self.usage = UsageLog(self.dir)
        self.transport = DoubaoTransport(cfg["upstream"]["impersonate"], cfg["upstream"].get("http_version"))
        tr_cfg = cfg.get("transport") or {}
        # Test fixtures point upstream at a loopback fake; the ACP CLI would bypass the
        # fixture entirely (real model, real tools), so both the client and the chat
        # transport switch are disabled whenever the upstream host is overridden.
        fixture_upstream = cfg["upstream"]["base_url"] != DEFAULT_CONFIG["upstream"]["base_url"]
        self.fixture_upstream = fixture_upstream
        ws_root = tr_cfg.get("work_dir") or os.getcwd()
        self.acp = AcpClient(
            exe=tr_cfg.get("cli_path") or None,
            idle_seconds=float(tr_cfg.get("idle_exit_seconds") or 300),
            permission=tr_cfg.get("permission") or "allow_once",
            logger=log,
            workspace_root=ws_root,
        ) if not fixture_upstream else None
        self.acp_chat = AcpChatSession(self.acp, logger=log) if self.acp is not None else None
        self.catalog = ModelCatalog(cfg, self.transport, self.current_identity, logger=log,
                                    acp_client=self.acp)
        self.pool = AccountPool(cfg, logger=log)
        self.admin_token = ensure_admin_token(self.dir)
        self.identity: DoubaoIdentity | None = None
        self.identity_rev = None
        self.identity_error: str | None = None
        self.lock = threading.RLock()
        self.actual_port = cfg["server"]["port"]
        self.reload_identity(force=True)
        self.quota_cache: dict[str, dict] = {}
        try:
            self.catalog.ensure_fresh()
        except Exception as exc:
            log(f"[gateway] initial model discovery issue: {exc}")

    def transport_summary(self) -> dict:
        tr = self.config.get("transport") or {}
        exe = find_cli(tr.get("cli_path") or None)
        mode = str(tr.get("mode") or "acp")
        return {
            "mode": mode,
            "acp_available": exe is not None and self.acp is not None,
            "cli_path": exe or "",
            "cli_version": cli_version(exe) if exe else None,
            "permission": tr.get("permission") or "allow_once",
            "agent_info": (self.acp.agent_info if self.acp is not None else None),
            "fixture_upstream": getattr(self, "fixture_upstream", False),
            "http_fallback": mode in ("acp", "auto"),
            "http_fallback_uses": "imageGen / attachments / quota / checkin / ACP unavailable",
        }

    # ------------------------------ identity ------------------------------
    def ensure_identity(self) -> DoubaoIdentity:
        with self.lock:
            rev = identity_revision()
            if self.identity is None or rev != self.identity_rev:
                self.reload_identity(force=True)
            if self.identity is None:
                raise IdentityError(self.identity_error or "no Doubao identity available")
            return self.identity

    def current_identity(self) -> DoubaoIdentity:
        return self.ensure_identity()

    def reload_identity(self, force: bool = False) -> bool:
        with self.lock:
            try:
                ident = load_identity()
                rev = identity_revision()
                changed = force or self.identity is None or rev != self.identity_rev or ident.cookie != self.identity.cookie
                self.identity = ident
                self.identity_rev = rev
                self.identity_error = None
                acc = self.pool.sync_primary_identity(ident)
                if changed:
                    log(f"[identity] loaded ({ident.source}) account={acc.label} device_id={ident.device_id or '-'} cookies={len(ident.cookies)}")
                return True
            except Exception as exc:
                self.identity_error = str(exc)
                log(f"[identity] unavailable: {exc}")
                if self.identity is None:
                    return False
                return True

    def on_config_changed(self, next_cfg: dict):
        validate_config(next_cfg)
        save_config(next_cfg)
        with self.lock:
            self.config = next_cfg
            self.catalog.config = next_cfg
            self.pool.config = next_cfg
            self.transport = DoubaoTransport(next_cfg["upstream"]["impersonate"], next_cfg["upstream"].get("http_version"))
            self.catalog.transport = self.transport
        log("[config] routing updated on disk")

    # --------------------------- upstream opening --------------------------
    def _request_timeouts(self):
        up = self.config["upstream"]
        return (up["connect_timeout_ms"] / 1000.0, up["first_event_timeout_ms"] / 1000.0)

    def open_main(self, account: Account, preset: DoubaoModelPreset, prompt: str, effort, deep_think,
                  attachments: list | None = None, skill: str | None = None,
                  project_id: str = '', project_name: str = '') -> tuple[PeekStream, MainStreamDecoder]:
        cfg = self.config
        ident = account.identity()
        url = query_url(cfg["upstream"]["base_url"].rstrip("/") + cfg["upstream"]["chat_path"], ident, cfg)
        headers = build_headers(ident, cfg, content_type="application/json")
        body_obj = build_chat_body(preset, prompt, ident, cfg, effort=effort, deep_think=deep_think,
                                   attachments=attachments, skill=skill,
                                   project_id=project_id, project_name=project_name)
        body = json.dumps(body_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        connect_t, read_t = self._request_timeouts()
        try:
            handle = self.transport.post_stream(url, headers, body, connect_timeout=connect_t, read_timeout=read_t)
        except TransportError as exc:
            kind = "timeout" if exc.kind == "timeout" else "network"
            raise UpstreamFailure(StreamError(str(exc), kind=kind), transport=True)
        if handle.status_code != 200:
            text = handle.read_all(65536).decode("utf-8", "replace")
            err = classify_http_failure(handle.status_code, text)
            if handle.status_code == 404:
                err.kind = "not_found"
            raise UpstreamFailure(err, handle.status_code)
        ct = handle.content_type.lower()
        if "text/event-stream" not in ct:
            text = handle.read_all(65536).decode("utf-8", "replace")
            handle.close()
            raise UpstreamFailure(
                StreamError(f"main endpoint returned a non-SSE response (content-type: {ct or 'none'}): {text[:180]}", kind="protocol"),
                200, non_sse=True)
        dec = MainStreamDecoder()

        def gen():
            try:
                for chunk in handle.iter_bytes(4096):
                    for p in dec.feed(chunk):
                        yield p
                    if dec.ended:
                        break
                if not dec.ended:
                    for p in dec.finish():
                        yield p
            finally:
                handle.close()

        ps = PeekStream(gen())
        try:
            buf = ps.prime()
        except TransportError as exc:
            ps.close()
            raise UpstreamFailure(StreamError(str(exc), kind="network"), transport=True)
        meaningful = next((p for p in buf if p[0] in ("content", "reasoning", "error", "finish", "end")), None)
        if meaningful is not None and meaningful[0] == "error":
            ps.close()
            raise UpstreamFailure(meaningful[1], 200)
        if meaningful is None and not dec.ended:
            # The socket yielded no frames (or frames without answer/end): protocol error.
            ps.close()
            raise UpstreamFailure(StreamError("main endpoint returned an SSE stream without answer frames", kind="protocol"), 200, protocol_error=True)
        if meaningful is None and dec.ended and dec.frames == 0:
            ps.close()
            raise UpstreamFailure(StreamError("main endpoint closed the stream without any SSE frames", kind="protocol"), 200, protocol_error=True)
        return ps, dec

    def open_legacy(self, account: Account, preset: DoubaoModelPreset | None, prompt: str, deep_think) -> tuple[PeekStream, LegacyStreamDecoder]:
        cfg = self.config
        ident = account.identity()
        url = query_url(cfg["upstream"]["base_url"].rstrip("/") + cfg["upstream"]["legacy_chat_path"], ident, cfg)
        headers = build_headers(ident, cfg, content_type="application/json")
        body = json.dumps(build_legacy_body(prompt, preset, ident, cfg, deep_think=deep_think), ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        connect_t, read_t = self._request_timeouts()
        try:
            handle = self.transport.post_stream(url, headers, body, connect_timeout=connect_t, read_timeout=read_t)
        except TransportError as exc:
            kind = "timeout" if exc.kind == "timeout" else "network"
            raise UpstreamFailure(StreamError(str(exc), kind=kind), transport=True)
        if handle.status_code != 200:
            text = handle.read_all(65536).decode("utf-8", "replace")
            err = classify_http_failure(handle.status_code, text)
            raise UpstreamFailure(err, handle.status_code)
        ct = handle.content_type.lower()
        if "text/event-stream" not in ct:
            text = handle.read_all(65536).decode("utf-8", "replace")
            handle.close()
            raise UpstreamFailure(StreamError(f"legacy endpoint returned non-SSE response: {text[:160]}", kind="protocol"), 200, non_sse=True)
        dec = LegacyStreamDecoder()

        def gen():
            try:
                for chunk in handle.iter_bytes(4096):
                    for p in dec.feed(chunk):
                        yield p
                    if dec.ended:
                        break
            finally:
                handle.close()

        ps = PeekStream(gen())
        try:
            buf = ps.prime()
        except Exception as exc:
            ps.close()
            raise UpstreamFailure(StreamError(str(exc), kind="network"), transport=True)
        meaningful = next((p for p in buf if p[0] in ("content", "error", "finish", "end")), None)
        if meaningful is None and not dec.ended:
            ps.close()
            raise UpstreamFailure(StreamError("legacy endpoint returned no message frames", kind="protocol"), 200, protocol_error=True)
        return ps, dec

    # ------------------------------ merging --------------------------------
    def start_upstream(self, account: Account, preset: DoubaoModelPreset, prompt: str, effort, deep_think,
                       attachments: list | None = None, skill: str | None = None,
                       project_id: str = '', project_name: str = ''):
        """Open main, or fall back to legacy according to the fallback discipline.

        Returns (peek_stream, decoder, used_mode, fallback_reason).
        """
        has_att = bool(attachments)
        fallback_mode = self.config["upstream"].get("fallback_mode", "auto")
        try:
            ps, dec = self.open_main(account, preset, prompt, effort, deep_think, attachments=attachments, skill=skill, project_id=project_id, project_name=project_name)
            return ps, dec, "main", None
        except UpstreamFailure as main_fail:
            eligible = fallback_eligible(
                main_fail.error, has_attachments=has_att or skill is not None, fallback_mode=fallback_mode, status=main_fail.status,
                non_sse=main_fail.non_sse, network=main_fail.transport, protocol_error=main_fail.protocol_error,
            )
            if not eligible:
                raise
            log(f"[fallback] main failed ({main_fail.error.kind}/{main_fail.status}): {main_fail.error}; trying legacy /samantha/chat/completion")
            try:
                ps, dec = self.open_legacy(account, preset, prompt, deep_think)
                return ps, dec, "legacy", str(main_fail.error)
            except UpstreamFailure as legacy_fail:
                raise UpstreamFailure(
                    StreamError(f"main failed ({main_fail.error}) and legacy fallback failed ({legacy_fail.error})",
                                kind=legacy_fail.error.kind, code=legacy_fail.error.code),
                    legacy_fail.status,
                )


# ----------------------------- request validation --------------------------

VALID_ROLES = {"system", "developer", "user", "assistant", "tool", "function"}


class RequestError(Exception):
    def __init__(self, message: str, status: int = 400, code: str = "invalid_request_error", param: str | None = None, retry_after: int | None = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.param = param
        self.retry_after = retry_after


def err_body(message: str, type_: str = "invalid_request_error", code=None, param=None, upstream=None) -> dict:
    e = {"message": message, "type": type_, "code": code or type_}
    if param:
        e["param"] = param
    if upstream:
        e["upstream"] = upstream
    return {"error": e}


def validate_chat_request(body) -> dict:
    if not isinstance(body, dict):
        raise RequestError("request body must be a JSON object")
    model = body.get("model")
    if not isinstance(model, str) or not model.strip():
        raise RequestError('"model" is required and must be a string', 400, "missing_model", "model")
    msgs = body.get("messages")
    if not isinstance(msgs, list) or not msgs:
        raise RequestError('"messages" must be a non-empty array', 400, "invalid_messages", "messages")
    for i, m in enumerate(msgs):
        if not isinstance(m, dict):
            raise RequestError(f"messages[{i}] must be an object", 400, "invalid_messages", f"messages[{i}]")
        role = m.get("role")
        if role not in VALID_ROLES:
            raise RequestError(f'messages[{i}].role "{role}" is not supported', 400, "invalid_messages", f"messages[{i}].role")
        c = m.get("content")
        if c is not None and not isinstance(c, (str, list)):
            raise RequestError(f"messages[{i}].content must be a string, array or null", 400, "invalid_messages", f"messages[{i}].content")
        if role not in ("assistant",) and c is None:
            raise RequestError(f"messages[{i}].content is required for role \"{role}\"", 400, "invalid_messages", f"messages[{i}].content")
    if body.get("stream") is not None and not isinstance(body.get("stream"), bool):
        raise RequestError('"stream" must be a boolean', 400, "invalid_stream", "stream")
    if body.get("stream_options") is not None and not isinstance(body.get("stream_options"), dict):
        raise RequestError('"stream_options" must be an object', 400, "invalid_stream_options", "stream_options")
    if body.get("n") is not None and body.get("n") != 1:
        raise RequestError('"n" other than 1 is not supported by this gateway', 400, "unsupported_parameter", "n")
    for key in ("max_tokens", "max_completion_tokens"):
        v = body.get(key)
        if v is not None and (isinstance(v, bool) or not isinstance(v, int) or v <= 0):
            raise RequestError(f'"{key}" must be a positive integer', 400, "invalid_max_tokens", key)
    re_ = body.get("reasoning_effort", body.get("reasoningEffort"))
    if re_ is not None and not isinstance(re_, (str, int, float)):
        raise RequestError('"reasoning_effort" must be a string or number', 400, "invalid_reasoning_effort", "reasoning_effort")
    return body


def reasoning_override(body: dict):
    v = body.get("reasoning_effort", body.get("reasoningEffort"))
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return int(v)
    if isinstance(v, str):
        s = v.strip()
        if s.lower() in ("none", "off", "disabled", "false"):
            return "off"
        return s or None
    return None


def session_id_of(headers, body: dict) -> str | None:
    for k in ("x-session-id", "x-conversation-id"):
        v = headers.get(k)
        if isinstance(v, str) and v.strip():
            sid = v.strip()
            if re.match(r"^[A-Za-z0-9._:\-]{1,128}$", sid):
                return sid
    v = body.get("session_id") if isinstance(body, dict) else None
    if isinstance(v, str) and re.match(r"^[A-Za-z0-9._:\-]{1,128}$", v):
        return v
    return None


def usage_numbers(usage: dict | None) -> dict:
    if not isinstance(usage, dict):
        return {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0, "reasoning_tokens": 0, "cached_tokens": 0}
    return {
        "prompt_tokens": int(usage.get("prompt_tokens") or 0),
        "completion_tokens": int(usage.get("completion_tokens") or 0),
        "total_tokens": int(usage.get("total_tokens") or 0),
        "reasoning_tokens": int((usage.get("completion_tokens_details") or {}).get("reasoning_tokens") or 0),
        "cached_tokens": int((usage.get("prompt_tokens_details") or {}).get("cached_tokens") or 0),
    }


# --------------------------------- handler ---------------------------------

class GatewayHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "doubao-gw/" + __version__

    # quiet default access log; we print our own concise lines
    def log_message(self, fmt, *args):
        return

    # ------------------------------ plumbing ------------------------------
    @property
    def state(self) -> GatewayState:
        return self.server.state  # type: ignore[attr-defined]

    def _send(self, status: int, body: bytes, content_type: str, extra: dict | None = None):
        self._response_started = True
        self._last_status = status
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        try:
            self.wfile.write(body)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    def send_json(self, status: int, obj, extra: dict | None = None):
        self._send(status, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8", extra)

    def send_html(self, status: int, html: str):
        self._send(status, html.encode("utf-8"), "text/html; charset=utf-8")

    def send_text(self, status: int, text: str):
        self._send(status, text.encode("utf-8"), "text/plain; charset=utf-8")

    def _cors(self):
        origin = self.headers.get("Origin")
        if origin and (re.match(r"^https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$", origin) or origin == "null"):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Headers", "authorization, content-type, x-api-key, x-session-id, x-conversation-id")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")

    def _read_body(self, limit: int) -> bytes:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length > limit:
            raise RequestError("request body too large", 413, "request_too_large")
        if length <= 0:
            return b""
        data = self.rfile.read(length)
        return data

    def _read_json(self, limit: int):
        raw = self._read_body(limit)
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            raise RequestError("request body is not valid JSON", 400, "invalid_json")

    def _bearer(self) -> str:
        h = self.headers.get("Authorization") or ""
        m = re.match(r"^Bearer\s+(.+)$", h.strip(), re.I)
        if m:
            return m.group(1).strip()
        return (self.headers.get("x-api-key") or "").strip()

    def _admin_token(self, query: dict) -> str:
        h = self.headers.get("Authorization") or ""
        m = re.match(r"^Bearer\s+(.+)$", h.strip(), re.I)
        if m:
            return m.group(1).strip()
        xt = self.headers.get("x-admin-token")
        if xt:
            return xt.strip()
        v = query.get("token")
        return v[0] if v else ""

    def _auth_local(self, scope: str) -> dict | None:
        token = self._bearer()
        rec = self.state.keys.verify(token) if token else None
        if not rec:
            self.send_json(401, err_body("invalid or missing local API key", "authentication_error", "invalid_api_key"), {"WWW-Authenticate": "Bearer"})
            return None
        if scope not in rec["scopes"]:
            self.send_json(403, err_body(f'this key lacks the "{scope}" scope', "permission_error", "insufficient_scope"))
            return None
        return rec

    # ------------------------------- verbs --------------------------------
    def do_OPTIONS(self):
        self._response_started = True
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def do_PUT(self):
        self._dispatch("PUT")

    def do_DELETE(self):
        self._dispatch("DELETE")

    def _dispatch(self, method: str):
        t0 = time.time()
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        query = parse_qs(parsed.query)
        try:
            if path == "/admin" and method == "GET":
                self.send_html(200, admin_html(__version__))
                return
            if path.startswith("/admin/api/"):
                self._handle_admin(method, path[len("/admin/api/"):], query)
                return
            if path == "/" and method == "GET":
                self.send_json(200, {
                    "name": "doubao-gw", "version": __version__, "loopback_only": True,
                    "endpoints": {"models": "/v1/models", "chat": "/v1/chat/completions", "health": "/healthz", "admin": "/admin"},
                })
                return
            if path == "/healthz" and method == "GET":
                self._handle_health()
                return
            if path == "/v1/models" and method == "GET":
                key = self._auth_local("models:read")
                if not key:
                    return
                self.state.catalog.ensure_fresh()
                models = self.state.catalog.public_models()
                include_keys = str((query.get("include_keys") or [""])[0]).lower() in ("1", "true", "yes")
                if include_keys:
                    for m in models:
                        if m.get("alias"):
                            continue
                        preset = self.state.catalog.by_id.get(m.get("id"))
                        if preset is not None:
                            m["doubao_model_item_key"] = preset.model_item_key
                self.send_json(200, {"object": "list", "data": models})
                return
            if path.startswith("/v1/models/") and method == "GET":
                key = self._auth_local("models:read")
                if not key:
                    return
                self.state.catalog.ensure_fresh()
                mid = path[len("/v1/models/"):]
                found = next((m for m in self.state.catalog.public_models() if m["id"] == mid), None)
                if not found:
                    self.send_json(404, err_body(f'model "{mid}" not found', "invalid_request_error", "model_not_found"))
                    return
                self.send_json(200, found)
                return
            if path == "/v1/quota" and method == "GET":
                token = self._bearer()
                rec = self.state.keys.verify(token) if token else None
                if not rec:
                    self.send_json(401, err_body("invalid or missing local API key", "authentication_error", "invalid_api_key"), {"WWW-Authenticate": "Bearer"})
                    return
                self._handle_quota()
                return
            if path == "/v1/chat/completions" and method == "POST":
                key = self._auth_local("chat:write")
                if not key:
                    return
                self._handle_chat(key)
                return
            if path.startswith("/v1/"):
                self.send_json(404, err_body(f"unsupported endpoint {method} {path} (this gateway implements /v1/models and /v1/chat/completions)", "invalid_request_error", "unsupported_endpoint"))
                return
            self.send_json(404, err_body(f"not found: {method} {path}", "invalid_request_error", "not_found"))
        except RequestError as exc:
            self._safe_error(exc.status, err_body(str(exc), "invalid_request_error", exc.code, exc.param))
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:
            log(f"[error] {method} {path}: {exc}\n{traceback.format_exc()}")
            self._safe_error(500, err_body(str(exc) or "internal error", "api_error", "internal_error"))
        finally:
            ms = int((time.time() - t0) * 1000)
            if not path.startswith("/admin/api/overview") and path not in ("/healthz",):
                log(f"[http] {method} {path} {getattr(self, '_last_status', '-')} {ms}ms")

    def _safe_error(self, status: int, obj: dict, extra: dict | None = None):
        try:
            if not getattr(self, "_response_started", False):
                self.send_json(status, obj, extra)
        except Exception:
            pass

    # ------------------------------- health -------------------------------
    def _handle_health(self):
        st = self.state
        try:
            ident = st.ensure_identity()
            isum = identity_summary(ident)
        except Exception as exc:
            isum = {"ok": False, "error": str(exc)}
        snap = st.pool.snapshot()
        body = {
            "ok": True, "service": "doubao-gw", "version": __version__,
            "uptime_sec": int(time.time() - STARTED_AT), "loopback_only": True,
            "identity": isum,
            "catalog": st.catalog.summary(),
            "accounts": {"count": len(snap["accounts"]), "eligible": snap["eligible"]},
            "transport": st.transport_summary(),
        }
        self.send_json(200, body)

    # -------------------------------- quota -------------------------------
    def _handle_quota(self):
        st = self.state
        try:
            st.ensure_identity()
            now = time.time()
            accounts = [a for a in st.pool.accounts if a.enabled and a.cooldown_until <= now] or [a for a in st.pool.accounts if a.enabled] or list(st.pool.accounts)
            if not accounts:
                self.send_json(503, err_body("no account configured in the gateway pool", "api_error", "no_account"))
                return
            ok, status, payload = st.pool.fetch_quota_raw(accounts[0], st.transport)
            if ok and isinstance(payload, dict):
                self.send_json(200, payload)
            else:
                self.send_json(502, err_body(f"quota fetch failed: {payload}", "upstream_error", "quota_fetch_failed"))
        except Exception as exc:
            self.send_json(502, err_body(f"quota fetch failed: {exc}", "upstream_error", "quota_fetch_failed"))

    # -------------------------------- chat --------------------------------
    def _handle_chat(self, key_record: dict):
        st = self.state
        t0 = time.time()
        recorded = False
        body = None
        preset = None
        account = None
        stream = False
        fallback_used = None

        transport_used = "http"

        def record(status="ok", http_status=200, error_code=None, error_message=None, usage=None,
                   finish_reason=None, first_token_ms=None, fallback=None):
            nonlocal recorded
            if recorded:
                return
            recorded = True
            nums = usage_numbers(usage)
            st.usage.record(
                key_id=key_record["id"], key_label=key_record.get("label"), account_id=(account.id if account is not None else None),
                model=preset.id if preset else None, requested_model=body.get("model") if isinstance(body, dict) else None,
                stream=stream, status=status, http_status=http_status, error_code=error_code, error_message=error_message,
                finish_reason=finish_reason, fallback=fallback, transport=transport_used,
                duration_ms=int((time.time() - t0) * 1000), first_token_ms=first_token_ms, **nums,
            )
            log(f"[chat] {status if status == 'ok' else 'ERR ' + str(error_code or http_status)} model={preset.id if preset else '?'} transport={transport_used} stream={stream} in={nums['prompt_tokens']} out={nums['completion_tokens']} total={nums['total_tokens']} ms={int((time.time() - t0) * 1000)} first={first_token_ms or '-'} key={key_record.get('label')} fallback={fallback or '-'}")

        stream_writer = None
        try:
            body = validate_chat_request(self._read_json(int(st.config["upstream"]["max_body_bytes"])))
            stream = body.get("stream") is True
            include_usage = bool((body.get("stream_options") or {}).get("include_usage", st.config["openai"].get("include_usage_default", False)))

            raw_skill = str(self.headers.get("x-doubao-skill") or "").strip()
            if raw_skill and raw_skill not in ("imageGen", "musicGen", "videoGeneration", "freeChat"):
                raise RequestError(f'unsupported x-doubao-skill "{raw_skill}"', 400, "invalid_skill", "x-doubao-skill")
            skill = None if raw_skill in ("", "freeChat") else raw_skill
            hdr_deep = str(self.headers.get("x-doubao-deep-think") or "").strip().lower()
            deep_header = True if hdr_deep in ("1", "true", "yes", "on") else (False if hdr_deep in ("0", "false", "no", "off") else None)

            prompt, attachments = flatten_messages(body["messages"])
            if not prompt.strip() and not attachments:
                raise RequestError('"messages" contains no text content', 400, "invalid_messages", "messages")
            if attachments:
                # Attachment upload (10052) is main-endpoint only; never fall back with attachments.
                raise RequestError(
                    "image/attachment input is not supported by this build (main-endpoint 10052 upload handshake not implemented). "
                    "Requests with attachments are never sent to the legacy endpoint.",
                    400, "attachments_not_supported", "messages")

            st.ensure_identity()
            st.catalog.ensure_fresh()
            try:
                preset, route = st.catalog.resolve(body["model"])
            except ModelDisabledError as exc:
                raise RequestError(str(exc), 404, "model_disabled", "model")
            except ModelCatalogError as exc:
                raise RequestError(str(exc), 404, "model_not_found", "model")
            if route.get("fallback"):
                log(f"[route] {route.get('fallback_reason')}")

            if skill == "imageGen" and not re.match(r"^\s*(生成图片|生成一张|画一张|画个|绘制)", prompt):
                prompt = "生成图片：" + prompt

            req_override = reasoning_override(body)
            deep_think = deep_header
            if req_override == "off":
                deep_think = False
                effort = None
            else:
                effort = req_override
                # chat-mode models only open a 10040 thinking block when the deep-think switch is on;
                # an explicit reasoning_effort therefore doubles as "think" for chat-mode presets.
                if deep_think is None and (not preset.is_work) and req_override is not None:
                    deep_think = True
            effort_level = preset.pick_effort(effort, st.config["routing"].get("reasoning_default"))
            session_id = session_id_of(self.headers, body)

            # ---- transport selection: ACP (local official CLI) vs HTTP reverse proxy ----
            tr_cfg = st.config.get("transport") or {}
            override = str(self.headers.get("x-doubao-transport") or "").strip().lower()
            mode = override if override in ("acp", "http") else str(tr_cfg.get("mode") or "acp")
            if getattr(st, "fixture_upstream", False):
                mode = "http"
            cli_exe = find_cli(tr_cfg.get("cli_path") or None)
            acp_eligible = (mode in ("acp", "auto") and cli_exe is not None and st.acp is not None and skill is None and not attachments)
            # CodeRabbit round 30/31: per-turn side-effect tracking, defined for
            # EVERY turn (the streaming error paths read it on the HTTP path
            # too). `done` starts True (inactive) and goes False only while an
            # ACP turn is live.
            acp_side = {"sid": "", "emitted": False, "frame": False, "done": True, "sw": None}
            off_side_effect = None
            ps = dec = None
            if acp_eligible:
                cwd = work_dir_of(self.headers, tr_cfg.get("work_dir") or os.getcwd())
                turn_text = build_full_prompt(body["messages"], self.headers.get("x-doubao-turn-text"))
                acp_idle = int(tr_cfg["idle_ms"]) if "idle_ms" in tr_cfg else 1800000
                acp_hard = int(tr_cfg["hard_ms"]) if "hard_ms" in tr_cfg else 43200000
                # CodeRabbit round 30/31: the fs-write side-effect listener is
                # registered BEFORE the prompt starts (the peeks below already
                # run it), so a write at the very start of the turn is recorded.
                # round 31: the write is attributed to THIS turn — another
                # session's write must not poison this turn's truncated marker
                # (which would block a safe retry), and an unattributed write is
                # recorded conservatively (over-marking only blocks a retry;
                # missing one would repeat the write). `sid` is filled from the
                # meta part (the CLI session id); `sw`/`frame` drive the
                # dedicated doubao_tool_activity frame for the silence-timeout
                # scenario (no error frame ever arrives); `done` + lazy
                # self-removal bound the listener's lifetime on every exit.
                acp_side["done"] = False

                def _on_acp_side_effect(sid_from_write):
                    if acp_side["done"]:
                        off_side_effect()
                        return
                    if sid_from_write is not None and acp_side["sid"] and sid_from_write != acp_side["sid"]:
                        return
                    acp_side["emitted"] = True
                    writer = acp_side["sw"]
                    if writer is not None and writer.started and not acp_side["frame"]:
                        acp_side["frame"] = True
                        writer.tool_activity()

                off_side_effect = st.acp.on_side_effect(_on_acp_side_effect)
                acp_gen = None
                first_parts: list = []
                try:
                    if stream:
                        # Consume incrementally (CodeRabbit PR #33): the whole
                        # turn used to be buffered with list() BEFORE the SSE
                        # response started, so tool/plan steps only reached the
                        # client after generation finished. Peek past the setup
                        # boundary (meta) AND the first deliverable part: an
                        # AcpError before the first delivery still falls back to
                        # HTTP under `auto` (the old list() caught it; peeking
                        # meta alone did not — CodeRabbit round 14, meta is
                        # produced BEFORE client.prompt() starts). From the
                        # first delivery on, the streaming loop delivers live;
                        # later failures surface as stream errors.
                        acp_gen = stream_acp_parts(
                            st.acp_chat, cwd=cwd, preset=preset, prompt_text=turn_text, effort=effort_level,
                            idle_ms=acp_idle, hard_ms=acp_hard,
                            logger=log,
                        )
                        first = next(acp_gen, None)
                        if first is not None:
                            first_parts = [first]
                            if first[0] == "meta":
                                nxt = next(acp_gen, None)
                                if nxt is not None:
                                    first_parts.append(nxt)
                    else:
                        first_parts = list(stream_acp_parts(
                            st.acp_chat, cwd=cwd, preset=preset, prompt_text=turn_text, effort=effort_level,
                            idle_ms=acp_idle, hard_ms=acp_hard,
                            logger=log,
                        ))
                except AcpError as exc:
                    # The turn fell back to HTTP (or failed outright): this
                    # listener's turn is over either way (round 30/31).
                    acp_side["done"] = True
                    off_side_effect()
                    if mode == "auto":
                        log(f"[transport] ACP failed ({exc.code}: {exc}); falling back to HTTP reverse proxy")
                    else:
                        code = "acp_login_required" if exc.code == "acp_login_required" else (
                            "acp_cli_missing" if exc.code == "acp_cli_missing" else "upstream_error")
                        raise RequestError(str(exc), exc.status, code)
                else:
                    if acp_gen is not None:
                        ps = _AcpResponseStream(first_parts, acp_gen)
                    else:
                        ps = iter(first_parts)
                    transport_used = "acp"
                    # The peeked parts include the meta boundary (round 14):
                    # fill the turn's session id from it so side-effect
                    # notifications can be attributed.
                    for p in first_parts:
                        if p[0] == "meta":
                            acp_side["sid"] = str((p[1] or {}).get("conversation_id") or "")
                    log(f"[transport] ACP cwd={cwd} model={preset.model_item_key} effort={effort_level} buffering={'off' if acp_gen is not None else 'full'}")

            if ps is None:
                # ---- account selection + rotation on auth/verify/rate_limit ----
                attempts = 0
                max_attempts = max(1, min(5, len([a for a in st.pool.accounts if a.enabled]) or 1))
                last_failure: UpstreamFailure | None = None
                chosen_session = session_id
                while attempts < max_attempts:
                    attempts += 1
                    try:
                        account, newly_bound = st.pool.choose(chosen_session)
                    except AccountPoolError as exc:
                        raise RequestError(str(exc), exc.status, exc.code, None, retry_after=exc.retry_after)
                    try:
                        resolved_project = project_mod.resolve_project(st.identity, st.config)
                        log(f"[project] binding new session to {resolved_project[1]} ({resolved_project[0]})" if resolved_project else "[project] no project binding")
                        ps, dec, used_mode, fb_reason = st.start_upstream(
                            account, preset, prompt, effort_level, deep_think, attachments=None, skill=skill,
                            project_id=(resolved_project[0] if resolved_project else ""),
                            project_name=(resolved_project[1] if resolved_project else ""),
                        )
                        fallback_used = used_mode if used_mode == "legacy" else None
                        break
                    except UpstreamFailure as fail:
                        last_failure = fail
                        kind = fail.error.kind
                        cooled, secs = st.pool.mark_failure(account.id, kind, str(fail.error))
                        can_rotate = (cooled and not session_id and attempts < max_attempts)
                        if can_rotate:
                            log(f"[accounts] account {account.label} cooled ({kind}, {secs}s); rotating to next eligible account")
                            continue
                        raise

            dec = dec if ps is not None else None
            # ---------------- non-streaming ----------------
            if not stream:
                text_parts, reasoning_parts = [], []
                ordered_reasoning: list = []
                conversation_id = ""
                usage = None
                first_token_ms = None
                finish_raw = ""
                ended = False
                images = []
                for part in ps:
                    kind = part[0]
                    if kind == "content":
                        if first_token_ms is None:
                            first_token_ms = int((time.time() - t0) * 1000)
                        text_parts.append(part[1])
                    elif kind == "reasoning":
                        if first_token_ms is None:
                            first_token_ms = int((time.time() - t0) * 1000)
                        reasoning_parts.append(part[1])
                        ordered_reasoning.append(part[1])
                    elif kind in ("steps", "plan_steps"):
                        # Display-only step lines (tool/plan progress): kept in
                        # the ordered display buffer but NOT counted toward the
                        # empty-reply check — steps alone are not an answer
                        # (CodeRabbit PR #33, mirrors the TS round-6 fix).
                        # CodeRabbit round 28: plan updates now arrive as their
                        # own `plan_steps` part kind — the non-stream path must
                        # consume them too, or a turn with a plan + answer would
                        # show the plan on stream but drop it non-stream.
                        ordered_reasoning.append(part[1])
                    elif kind == "usage":
                        usage = part[1]
                    elif kind == "finish":
                        finish_raw = part[1].get("reason", "")
                    elif kind == "images":
                        images.extend(part[1])
                    elif kind == "meta":
                        cid = str((part[1] or {}).get("conversation_id") or "")
                        if cid:
                            conversation_id = cid
                    elif kind == "error":
                        raise UpstreamFailure(part[1], 200)
                    elif kind == "end":
                        ended = True
                        break
                if not ended and (dec is None or not dec.ended):
                    raise UpstreamFailure(StreamError("Doubao closed the stream before the reply finished", kind="protocol"), 200)
                text = "".join(text_parts).lstrip()
                reasoning = "".join(reasoning_parts)
                reasoning_display = "".join(ordered_reasoning)
                unique_images = list(dict.fromkeys(images))
                if not text.strip() and not reasoning.strip() and not unique_images:
                    raise UpstreamFailure(StreamError("Doubao returned an empty completion", kind="server"), 200)
                finish_reason = "length" if "length" in str(finish_raw).lower() else "stop"
                message = {"role": "assistant", "content": text}
                if reasoning_display:
                    message["reasoning_content"] = reasoning_display
                if unique_images and not text.strip() and skill is None:
                    message["content"] = "\n".join(f"![image]({u})" for u in unique_images)
                resp = {
                    "id": "chatcmpl-" + os.urandom(12).hex(), "object": "chat.completion",
                    "created": int(time.time()), "model": body["model"],
                    "choices": [{"index": 0, "message": message, "finish_reason": finish_reason}],
                }
                if usage:
                    resp["usage"] = usage
                if unique_images:
                    resp["doubao_images"] = unique_images
                if conversation_id:
                    resp["doubao_conversation_id"] = conversation_id
                if account is not None:
                    st.pool.mark_success(account.id)
                record("ok", 200, usage=usage, finish_reason=finish_reason, first_token_ms=first_token_ms, fallback=fallback_used)
                # CodeRabbit round 30/31: the non-stream ACP turn is done —
                # retire the side-effect listener like the streaming finally
                # does (this branch has no finally of its own). HTTP turns
                # never registered one.
                acp_side["done"] = True
                if off_side_effect is not None:
                    off_side_effect()
                self.send_json(200, resp)
                return

            # ---------------- streaming ----------------
            sw = _SseWriter(self, "chatcmpl-" + os.urandom(12).hex(), body["model"], int(time.time()))
            stream_writer = sw
            try:
                sw.start()
            except Exception:
                # Headers never reached the client: release the ACP turn/lock
                # before the outer error path reports the failed response.
                close = getattr(ps, "close", None)
                if callable(close):
                    try:
                        close()
                    except Exception:
                        pass
                raise
            role_sent = False
            first_token_ms = None
            usage = None
            finish_raw = ""
            ended = False
            emitted_content = 0
            emitted_reasoning = 0
            emitted_images: list = []
            conversation_id = ""
            tool_chunk_guard = False  # never emit an empty tool_calls array
            # CodeRabbit round 25: a tool/plan step is a real side effect. If the
            # turn fails after one, a plugin dispatch resend would run the tool
            # again — so an error after a step is marked truncated (terminal).
            tool_step_emitted = False
            # CodeRabbit round 30/31: the fs-write listener was registered
            # BEFORE the prompt started (before the peeks); bind this section's
            # writer to it and, when a write already fired during the peek
            # window (before any frame could be sent), emit the catch-up
            # doubao_tool_activity frame now that the SSE has started — the
            # plugin's silence timeout then honors the side effect.
            if transport_used == "acp":
                acp_side["sw"] = sw
                if acp_side["emitted"] and not acp_side["frame"]:
                    acp_side["frame"] = True
                    sw.tool_activity()

            def send_delta(delta: dict):
                nonlocal role_sent
                if not role_sent:
                    delta = {"role": "assistant", **delta}
                    role_sent = True
                sw.chunk(delta)

            try:
                for part in ps:
                    kind = part[0]
                    if kind == "content":
                        if first_token_ms is None:
                            first_token_ms = int((time.time() - t0) * 1000)
                        emitted_content += len(part[1])
                        send_delta({"content": part[1]})
                    elif kind == "reasoning":
                        if first_token_ms is None:
                            first_token_ms = int((time.time() - t0) * 1000)
                        emitted_reasoning += len(part[1])
                        send_delta({"reasoning_content": part[1]})
                    elif kind == "steps":
                        # Display-only step lines: forwarded like reasoning
                        # content but NOT counted toward the empty-reply check
                        # (steps alone are not an answer — CodeRabbit PR #33,
                        # mirrors the TS round-6 fix).
                        if first_token_ms is None:
                            first_token_ms = int((time.time() - t0) * 1000)
                        tool_step_emitted = True
                        send_delta({"reasoning_content": part[1]})
                        # CodeRabbit round 27: a real TOOL side effect happened.
                        # Emit a dedicated frame so the plugin records it even
                        # when the stream later dies WITHOUT an error frame
                        # (connection reset / silence timeout) — the error-frame
                        # truncated flag alone only covers failures that carry
                        # one.
                        sw.tool_activity()
                    elif kind == "plan_steps":
                        # CodeRabbit round 27: a PLAN update is display-only
                        # progress, NOT a side effect — forwarded like steps but
                        # never setting tool_step_emitted, so a plan-only turn
                        # that fails stays safely retryable.
                        if first_token_ms is None:
                            first_token_ms = int((time.time() - t0) * 1000)
                        send_delta({"reasoning_content": part[1]})
                    elif kind == "usage":
                        usage = part[1]
                    elif kind == "finish":
                        finish_raw = part[1].get("reason", "")
                    elif kind == "images":
                        fresh = [u for u in part[1] if u and u not in emitted_images]
                        if fresh:
                            emitted_images.extend(fresh)
                            sw.images(fresh)
                    elif kind == "meta":
                        cid = str((part[1] or {}).get("conversation_id") or "")
                        if cid:
                            conversation_id = cid
                    elif kind == "error":
                        raise UpstreamFailure(part[1], 200)
                    elif kind == "end":
                        ended = True
                        break
                if not ended and (dec is None or not dec.ended):
                    raise UpstreamFailure(StreamError("Doubao closed the stream before the reply finished", kind="protocol"), 200)
                if emitted_content == 0 and emitted_reasoning == 0 and not emitted_images:
                    raise UpstreamFailure(StreamError("Doubao returned an empty stream", kind="server"), 200)
            except UpstreamFailure as fail:
                f = fail
                # The response already started; report in SSE.
                code, _ = _kind_to_http(f.error.kind)
                if account is not None:
                    st.pool.mark_failure(account.id, f.error.kind, str(f.error))
                record("error", code, error_code=_kind_to_http(f.error.kind)[1], error_message=str(f.error), usage=usage, first_token_ms=first_token_ms, fallback=fallback_used)
                # CodeRabbit round 25/26: a TOOL STEP before the failure is a
                # real side effect — a resend would re-execute it — so mark it
                # truncated. Answer CONTENT is deliberately NOT a signal here:
                # the gateway sending content does not mean the end client saw
                # it (a non-stream caller only buffers it), and content delivery
                # is judged plugin-side (track.delivered()). Marking on content
                # would wrongly block the safe recovery of an undelivered turn.
                sw.error(f.error, status=code if code != 200 else 502,
                         truncated=tool_step_emitted or acp_side["emitted"])
                return
            except Exception as exc:
                # CodeRabbit round 26: classify an AcpError (acp_idle_timeout,
                # acp_timeout, auth/param rejections from the CLI) with its own
                # code/kind instead of flattening it into a generic server error.
                # CodeRabbit round 28: a gateway-side ACP TIMEOUT means the CLI
                # turn was cancelled but the cancellation is NOT confirmed — the
                # CLI may still be running the old turn (possibly executing a
                # tool) after the generator exits. A retry reusing the session
                # could overlap it, so the error is marked truncated: the
                # plugin's dispatch honors !error.truncated and surfaces the
                # failure instead of resending. Tool steps keep their own
                # truncated signal (below) for non-timeout failures.
                acp = exc if isinstance(exc, AcpError) else None
                if acp is not None:
                    timed_out = acp.code in ("acp_timeout", "acp_idle_timeout")
                    kind = "network" if timed_out else "server"
                    sw.error(StreamError(str(acp), kind=kind, code=acp.code), status=502,
                             truncated=tool_step_emitted or acp_side["emitted"] or timed_out)
                else:
                    sw.error(StreamError(str(exc), kind="server"), status=502,
                             truncated=tool_step_emitted or acp_side["emitted"])
                record("error", 502, error_code="stream_error", error_message=str(exc), usage=usage, first_token_ms=first_token_ms, fallback=fallback_used)
                return
            finally:
                # Close the parts source so an abandoned ACP stream cancels
                # the CLI turn (the generator's own finally does the cancel);
                # no-op for exhausted or buffered iterators.
                close = getattr(ps, "close", None)
                if callable(close):
                    try:
                        close()
                    except Exception:
                        pass
                # CodeRabbit round 30: unregister the fs-write side-effect
                # listener on EVERY exit of the streaming section (success and
                # failure) — a leaked listener on the shared client would mark
                # every LATER turn's writes into a foreign turn's flag.
                acp_side["done"] = True
                if off_side_effect is not None:
                    try:
                        off_side_effect()
                    except Exception:
                        pass

            finish_reason = "length" if "length" in str(finish_raw).lower() else "stop"
            # Record BEFORE the terminal [DONE] so a client that immediately reads /admin/api/usage sees the row.
            if account is not None:
                st.pool.mark_success(account.id)
            record("ok", 200, usage=usage, finish_reason=finish_reason, first_token_ms=first_token_ms, fallback=fallback_used)
            # CodeRabbit round 28 (e2e test_04 regression): the metadata frame
            # must NOT sit between the finish chunk and the usage chunk — the
            # OpenAI streaming contract the e2e test pins keeps usage LAST. Emit
            # the conversation id before the finish chunk instead; the plugin's
            # parser only records the variable, order is irrelevant to it.
            if conversation_id:
                sw.conversation_id(conversation_id)
            sw.finish(finish_reason)
            if include_usage and usage:
                sw.usage(usage)
            sw.done()

        except RequestError as exc:
            record("error", exc.status, error_code=exc.code, error_message=str(exc))
            extra = {"Retry-After": str(exc.retry_after)} if getattr(exc, "retry_after", None) else None
            if not getattr(self, "_response_started", False):
                self.send_json(exc.status, err_body(str(exc), "invalid_request_error", exc.code, exc.param), extra)
        except UpstreamFailure as fail:
            # CodeRabbit round 31: retire the ACP side-effect listener on this
            # outer error path too (e.g. a non-stream empty-completion failure
            # raised past its own section). A no-op for the HTTP path.
            acp_side["done"] = True
            if off_side_effect is not None:
                try:
                    off_side_effect()
                except Exception:
                    pass
            status, code = failure_http(fail)
            if account is not None:
                st.pool.mark_failure(account.id, fail.error.kind, str(fail.error))
            record("error", status, error_code=code, error_message=str(fail.error), fallback=fallback_used)
            upstream = {"kind": fail.error.kind, "http_status": fail.status, "upstream_code": fail.error.code}
            extra = {}
            if fail.error.kind == "rate_limit":
                extra["Retry-After"] = str(st.config["accounts"]["cooldowns"].get("rate_limit_seconds", 180))
            if not getattr(self, "_response_started", False):
                self.send_json(status, err_body(str(fail.error), "upstream_error", code, upstream=upstream), extra)
            elif stream_writer is not None:
                stream_writer.error(fail.error, status=status)
        except IdentityError as exc:
            record("error", 503, error_code="identity_unavailable", error_message=str(exc))
            if not getattr(self, "_response_started", False):
                self.send_json(503, err_body(str(exc), "authentication_error", "identity_unavailable"))
        except (BrokenPipeError, ConnectionResetError):
            record("error", 499, error_code="client_disconnected", error_message="local client disconnected")
        except Exception as exc:
            log(f"[chat] internal error: {exc}\n{traceback.format_exc()}")
            record("error", 500, error_code="internal_error", error_message=str(exc))
            if not getattr(self, "_response_started", False):
                self.send_json(500, err_body(str(exc), "api_error", "internal_error"))

    # ------------------------------- admin --------------------------------
    def _handle_admin(self, method: str, sub: str, query: dict):
        st = self.state
        tok = self._admin_token(query)
        if not verify_admin_token(tok, st.dir):
            self.send_json(401, err_body("invalid or missing admin token", "authentication_error", "invalid_admin_token"))
            return
        sub = sub.rstrip("/")
        if sub == "overview" and method == "GET":
            self._admin_overview()
            return
        if sub == "keys" and method == "GET":
            self.send_json(200, {"keys": st.keys.list(st.usage.usage_by_key())})
            return
        if sub == "keys" and method == "POST":
            body = self._read_json(1024 * 1024)
            try:
                created = st.keys.create(body.get("label"), body.get("scopes"))
                self.send_json(201, created)
            except KeyError_ as exc:
                self.send_json(400, err_body(str(exc), "invalid_request_error", exc.code))
            return
        m = re.match(r"^keys/([0-9a-fA-F\-]+)(?:/revoke)?$", sub)
        if m and method in ("DELETE", "POST"):
            removed = st.keys.revoke(m.group(1))
            if not removed:
                self.send_json(404, err_body("key not found", "invalid_request_error", "key_not_found"))
            else:
                self.send_json(200, {"revoked": removed})
            return
        if sub == "models" and method == "GET":
            self.send_json(200, {"summary": st.catalog.summary(), "models": st.catalog.list_presets_brief(), "public": st.catalog.public_models()})
            return
        if sub == "models/refresh" and method == "POST":
            try:
                st.catalog.refresh_http()
                self.send_json(200, {"catalog": st.catalog.summary()})
            except Exception as exc:
                self.send_json(502, err_body(f"model refresh failed (kept previous snapshot): {exc}", "upstream_error", "model_refresh_failed", upstream={"detail": st.catalog.summary()}))
            return
        if sub == "routing" and method == "GET":
            self.send_json(200, {"routing": st.config["routing"], "upstream": st.config["upstream"], "models": st.config["models"], "catalog": st.catalog.summary()})
            return
        if sub == "routing" and method in ("PUT", "POST"):
            body = self._read_json(1024 * 1024)
            nxt = json.loads(json.dumps(st.config))
            if isinstance(body.get("routing"), dict):
                for k in ("default_model", "unknown_model_fallback", "aliases", "disabled_models", "reasoning_default", "tool_emulation"):
                    if k in body["routing"]:
                        nxt["routing"][k] = body["routing"][k]
            if isinstance(body.get("upstream"), dict):
                for k in ("fallback_mode", "impersonate", "http_version", "base_url"):
                    if k in body["upstream"]:
                        nxt["upstream"][k] = body["upstream"][k]
            if isinstance(body.get("models"), dict) and "ttl_minutes" in body["models"]:
                nxt["models"]["ttl_minutes"] = body["models"]["ttl_minutes"]
            try:
                st.on_config_changed(validate_config(nxt))
                self.send_json(200, {"routing": st.config["routing"], "upstream": st.config["upstream"], "models": st.config["models"], "catalog": st.catalog.summary()})
            except (ConfigError, ValueError) as exc:
                self.send_json(400, err_body(str(exc), "invalid_request_error", "invalid_config"))
            return
        if sub == "accounts" and method == "GET":
            snap = st.pool.snapshot()
            for a in snap["accounts"]:
                a["quota"] = st.quota_cache.get(a["id"])
            self.send_json(200, snap)
            return
        if sub == "transport" and method == "GET":
            self.send_json(200, {"transport": st.transport_summary()})
            return
        if sub == "transport" and method == "POST":
            body = self._read_json(1024 * 1024)
            mode = str((body or {}).get("mode") or "").strip()
            if mode not in ("acp", "http", "auto"):
                self.send_json(400, err_body("mode must be acp|http|auto", "invalid_request_error", "invalid_transport_mode"))
                return
            nxt = json.loads(json.dumps(st.config))
            nxt.setdefault("transport", {})["mode"] = mode
            st.on_config_changed(validate_config(nxt))
            self.send_json(200, {"transport": st.transport_summary()})
            return
        if sub == "accounts/sync" and method == "POST":
            ok = st.reload_identity(force=True)
            self.send_json(200 if ok else 400, {"ok": ok, "identity": self._identity_summary_safe(), "accounts": st.pool.snapshot()})
            return
        if sub == "accounts/quota" and method == "POST":
            body = self._read_json(1024 * 1024)
            ids = body.get("id")
            accounts = [a for a in st.pool.accounts if (not ids or a.id == ids)]
            if not accounts:
                self.send_json(404, err_body("account not found", "invalid_request_error", "account_not_found"))
                return
            out = []
            for a in accounts:
                q = st.pool.fetch_quota(a, st.transport)
                st.quota_cache[a.id] = q
                out.append(q)
            self.send_json(200, {"quotas": out})
            return
        m = re.match(r"^accounts/([0-9a-zA-Z_\-]+)/reset$", sub)
        if m and method == "POST":
            ok = st.pool.reset_cooldown(m.group(1))
            self.send_json(200 if ok else 404, {"ok": ok, "accounts": st.pool.snapshot()})
            return
        m = re.match(r"^accounts/([0-9a-zA-Z_\-]+)$", sub)
        if m and method == "DELETE":
            ok = st.pool.remove_account(m.group(1))
            self.send_json(200 if ok else 404, {"ok": ok, "accounts": st.pool.snapshot()})
            return
        if sub == "usage" and method == "GET":
            limit = int((query.get("limit") or [st.config["usage"].get("recent_limit") or 200])[0])
            self.send_json(200, st.usage.summary(recent_limit=limit))
            return
        if sub == "identity" and method == "GET":
            self.send_json(200, {"identity": self._identity_summary_safe(), "env": str(env_path()), "identity_file": str(st.dir / "identity.json")})
            return
        if sub == "identity/reload" and method == "POST":
            ok = st.reload_identity(force=True)
            self.send_json(200 if ok else 400, {"ok": ok, "identity": self._identity_summary_safe()})
            return
        if sub == "identity/login" and method == "POST":
            # Harvest the login state from the local Doubao desktop client's
            # CDP port and save it as the gateway identity. Clears any stale
            # .env cookie first, because load_identity() prefers .env over
            # identity.json.
            import subprocess, sys
            from .identity import env_path, identity_file, read_env_file
            body = self._read_json(1024 * 1024) or {}
            port = str(body.get("cdp") or "9343")
            ep = env_path()
            if ep.exists():
                env = read_env_file(ep)
                env.pop("DOUBAO_COOKIE", None)
                keys = [k for k in env if k.startswith("DOUBAO_")]
                if keys:
                    lines = [ln for ln in ep.read_text(encoding="utf-8").splitlines()
                             if not any(ln.strip().startswith(k + "=") for k in keys)]
                    ep.write_text("\n".join(lines).rstrip() + "\n", encoding="utf-8")
            # "launch" starts the Doubao desktop client with a loopback CDP
            # port first (the client must be signed in for the harvest to see a
            # live session); a bare port number keeps the old attach behaviour.
            launch = bool(body.get("launch"))
            cmd = [sys.executable, "-m", "doubao_gw.identity", "--save"]
            if launch:
                cmd += ["--launch", "--port", port]
                user_data = str(body.get("userDataDir") or "").strip()
                if user_data:
                    cmd += ["--user-data-dir", user_data]
            else:
                cmd += ["--cdp", port]
            proc = subprocess.run(
                cmd,
                cwd=str(Path(__file__).resolve().parent.parent),
                capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=300 if launch else 90,
            )
            ok = proc.returncode == 0
            if ok:
                fi = identity_file()
                fi.parent.joinpath("logged_out").unlink(missing_ok=True)
                ok = st.reload_identity(force=True)
            self.send_json(200 if ok else 502, {
                "ok": ok, "identity": self._identity_summary_safe(),
                "detail": ((proc.stdout or "") + (proc.stderr or "")).strip()[-600:],
            })
            return
        if sub == "identity/clear" and method == "POST":
            # Sign the gateway out without touching the CLI's own session:
            # clear both .env and identity.json (load_identity prefers .env).
            from .identity import env_path, identity_file, read_env_file
            ep = env_path()
            if ep.exists():
                env = read_env_file(ep)
                keys = [k for k in env if k.startswith("DOUBAO_")]
                if keys:
                    lines = [ln for ln in ep.read_text(encoding="utf-8").splitlines()
                             if not any(ln.strip().startswith(k + "=") for k in keys)]
                    ep.write_text("\n".join(lines).rstrip() + "\n", encoding="utf-8")
            fi = identity_file()
            if fi.exists():
                try:
                    doc = json.loads(fi.read_text(encoding="utf-8"))
                    doc["cookie"] = ""
                    fi.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                except Exception:
                    fi.write_text('{"cookie": ""}\n', encoding="utf-8")
            fi.parent.joinpath("logged_out").write_text("signed out\n", encoding="utf-8")
            st.reload_identity(force=True)
            self.send_json(200, {"ok": True, "signedIn": False, "identity": self._identity_summary_safe()})
            return
        if sub == "admin/rotate" and method == "POST":
            self.send_json(200, {"token": rotate_admin_token(st.dir)})
            return
        self.send_json(404, err_body(f"unknown admin endpoint {method} /admin/api/{sub}", "invalid_request_error", "not_found"))

    def _identity_summary_safe(self) -> dict:
        try:
            return identity_summary(self.state.ensure_identity())
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def _admin_overview(self):
        st = self.state
        summary = st.usage.summary(recent_limit=1)
        accounts = st.pool.snapshot()
        for a in accounts["accounts"]:
            a["quota"] = st.quota_cache.get(a["id"])
        self.send_json(200, {
            "version": __version__,
            "python": sys.version.split()[0],
            "listen": f"http://{st.config['server']['host']}:{st.actual_port}",
            "uptime_sec": int(time.time() - STARTED_AT),
            "transport": {**st.transport_summary(), "backend": st.transport.backend, "impersonate": st.config["upstream"]["impersonate"], "http_version": st.config["upstream"].get("http_version")},
            "upstream": {
                "base_url": st.config["upstream"]["base_url"], "chat_path": st.config["upstream"]["chat_path"],
                "legacy_chat_path": st.config["upstream"]["legacy_chat_path"], "fallback_mode": st.config["upstream"]["fallback_mode"],
            },
            "routing": st.config["routing"],
            "identity": self._identity_summary_safe(),
            "catalog": st.catalog.summary(),
            "accounts": accounts,
            "keys": len(st.keys.list()),
            "usage": summary["totals"],
            "quota_cache": st.quota_cache,
            "loopback_only": is_loopback_host(st.config["server"]["host"]),
        })


class _SseWriter:
    """OpenAI SSE over HTTP/1.1 chunked transfer encoding."""

    def __init__(self, handler: GatewayHandler, completion_id: str, model: str, created: int):
        self.h = handler
        self.id = completion_id
        self.model = model
        self.created = created
        self.started = False
        self.ended = False

    def start(self):
        if self.started:
            return
        self.started = True
        self.h._last_status = 200
        self.h._response_started = True
        self.h.send_response(200)
        self.h._cors()
        self.h.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.h.send_header("Cache-Control", "no-cache, no-transform")
        self.h.send_header("Connection", "close")
        self.h.send_header("Transfer-Encoding", "chunked")
        self.h.send_header("X-Request-Id", self.id)
        self.h.end_headers()
        self.h.close_connection = True
        self.h.wfile.flush()

    def _write(self, text: str):
        if self.ended:
            return
        data = text.encode("utf-8")
        try:
            self.h.wfile.write(f"{len(data):X}\r\n".encode("ascii") + data + b"\r\n")
            self.h.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            self.ended = True

    def frame(self, obj):
        self._write("data: " + json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n\n")

    def chunk(self, delta: dict, finish_reason=None):
        self.frame({
            "id": self.id, "object": "chat.completion.chunk", "created": self.created, "model": self.model,
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}],
        })

    def finish(self, reason: str = "stop"):
        self.chunk({}, reason)

    def usage(self, usage: dict):
        self.frame({"id": self.id, "object": "chat.completion.chunk", "created": self.created, "model": self.model, "choices": [], "usage": usage})

    def images(self, urls: list):
        self.frame({"id": self.id, "object": "chat.completion.chunk", "created": self.created, "model": self.model, "choices": [], "doubao_images": list(urls)})

    def tool_activity(self):
        """CodeRabbit round 27: tell the plugin a REAL tool side effect happened.

        Emitted right after the tool step's reasoning line. A later stream
        failure WITHOUT an error frame (connection reset, silence timeout)
        reaches the plugin as a bare transport error; this frame lets the
        plugin mark that failure truncated too, so an already-executed tool is
        never re-run by a dispatch resend.
        """
        self.frame({"id": self.id, "object": "chat.completion.chunk", "created": self.created, "model": self.model, "choices": [], "doubao_tool_activity": True})

    def conversation_id(self, cid: str):
        'Expose the server-side conversation id so the plugin can hand the session to doubao --resume.'
        self.frame({"id": self.id, "object": "chat.completion.chunk", "created": self.created, "model": self.model, "choices": [], "doubao_conversation_id": str(cid)})

    def error(self, error: StreamError, status: int = 502, truncated: bool = False):
        code, _ = _kind_to_http(error.kind)
        # CodeRabbit round 28: carry the StreamError's kind through as
        # `upstream.kind`. The producer used to send only `code`, so a
        # verify-classified 710022004 lost its kind and the plugin's numeric
        # branch classified it `throttled` (pause the account) instead of
        # `rate_limited` (send the user to the slider).
        payload = {
            "message": str(error),
            "type": "upstream_error",
            "code": error.code or error.kind,
            "upstream": {"kind": error.kind},
        }
        # CodeRabbit round 25: the turn already ran a tool (a real side effect)
        # or delivered answer content before failing. A resend by the plugin's
        # dispatch would re-execute the tool or repeat output, so mark the error
        # truncated (terminal) instead of leaving it a retryable transport
        # failure. The plugin reads this flag and sets DoubaoUpstreamError
        # .truncated, which the gateway dispatch retry honors (!error.truncated).
        if truncated:
            payload["truncated"] = True
        self.frame({"error": payload})
        self.done()

    def done(self):
        self._write("data: [DONE]\n\n")
        self._end_chunked()

    def _end_chunked(self):
        if self.ended:
            return
        self.ended = True
        try:
            self.h.wfile.write(b"0\r\n\r\n")
            self.h.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass


class QuietThreadingHTTPServer(ThreadingHTTPServer):
    """Thread-per-request server that does not print tracebacks for dropped loopback sockets."""
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionAbortedError, ConnectionResetError, BrokenPipeError, TimeoutError, OSError)):
            return
        super().handle_error(request, client_address)


def serve(host: str = "127.0.0.1", port: int = 18891, override_config: dict | None = None):
    if not is_loopback_host(host):
        raise SystemExit(f"refusing to listen on non-loopback host {host}")
    state = GatewayState(override_config)
    httpd = QuietThreadingHTTPServer((host, port), GatewayHandler)
    httpd.state = state  # type: ignore[attr-defined]
    state.actual_port = httpd.server_address[1]
    log(f"[gateway] listening on http://{host}:{state.actual_port} (loopback only)")
    log(f"[gateway] data dir: {state.dir}")
    log(f"[gateway] upstream : {state.config['upstream']['base_url']}{state.config['upstream']['chat_path']} (Doubao desktop wire, fallback={state.config['upstream']['fallback_mode']})")
    log(f"[gateway] transport: {state.transport.backend} impersonate={state.config['upstream']['impersonate']} http_version={state.config['upstream'].get('http_version')}")
    log(f"[gateway] base URL : http://{host}:{state.actual_port}/v1")
    log(f"[gateway] admin UI : http://{host}:{state.actual_port}/admin?token={state.admin_token}")
    try:
        httpd.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        log("\n[gateway] shutting down")
    finally:
        httpd.server_close()


def main(argv=None):
    parser = argparse.ArgumentParser(prog="python -m doubao_gw.gateway", description="豆包本机回环 OpenAI 兼容网关")
    parser.add_argument("--host", default=None)
    parser.add_argument("--port", type=int, default=None)
    args = parser.parse_args(argv)
    cfg = load_config()
    host = args.host or cfg["server"]["host"]
    port = args.port if args.port is not None else cfg["server"]["port"]
    serve(host, port)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
