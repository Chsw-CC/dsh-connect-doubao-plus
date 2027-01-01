"""
ACP (Agent Client Protocol) transport for doubao-gw.

Reference: miaocell/magpie-doubao-work-auth 0.6.0-rc.2 (lib/acp.mjs, lib/acp-chat.mjs).

`doubao acp serve` is ByteDance's official local CLI agent. Speaking JSON-RPC 2.0
over its stdin/stdout means chat turns never replay web cookies, device fingerprints,
or the `/chat/completion` reverse-proxy wire — the main source of 710022004 risk
control. The CLI owns its own login (`doubao login`), its own session history, and
executes tools locally with the caller's cwd.

Line protocol (newline-delimited JSON):
  * request  : {"jsonrpc":"2.0","id":N,"method":...,"params":...}
  * response : {"jsonrpc":"2.0","id":N,"result":...} | {"error":...}
  * notify   : {"jsonrpc":"2.0","method":"session/update","params":{...}}
  * server request: {"jsonrpc":"2.0","id":M,"method":"session/request_permission"|"fs/...","params":...}
"""
from __future__ import annotations

import json
import math
import os
import subprocess
import threading
import time
from pathlib import Path
from typing import Iterator

from .config import data_dir


def _env_seconds(name: str, default: float, env=None) -> float:
    """Read a positive-float timeout from the environment, falling back to `default`.

    CodeRabbit round 24: reject values threading cannot use. `inf` / `1e100`
    pass a naive positivity check but make `Lock.acquire(timeout=...)` raise
    OverflowError (the hard bound is `threading.TIMEOUT_MAX`); non-finite or
    over-bound values fall back to the default instead of crashing request().
    CodeRabbit round 29: reads from an injectable mapping so tests exercise the
    budget resolution WITHOUT reloading the module — a reload would recreate
    AcpError and break every isinstance() binding held by acp_chat.py.
    """
    source = os.environ if env is None else env
    raw = str(source.get(name) or "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    if not math.isfinite(value) or value <= 0 or value > threading.TIMEOUT_MAX:
        return default
    return value


def resolve_acp_budgets(env=None, send_default: float = 15.0,
                        gate_default: float = 30.0) -> tuple:
    """Resolve the send and request-gate budgets as a PURE function.

    CodeRabbit round 28: the gate budget must exceed the send budget, so a gate
    timeout can only happen after a send has already released the gate and the
    abort cleanup never races a live writer.
    CodeRabbit round 29: the SEND budget reserves the one-second gate margin
    BEFORE being accepted — `SEND = threading.TIMEOUT_MAX` would push GATE to
    TIMEOUT_MAX + 1 and make every `Lock.acquire(timeout=...)` raise
    OverflowError. When the two bounds cannot both be satisfied, the send
    budget falls back to its default.
    """
    send = _env_seconds("DOUBAO_ACP_SEND_TIMEOUT_SECONDS", send_default, env)
    gate = _env_seconds("DOUBAO_ACP_GATE_TIMEOUT_SECONDS", gate_default, env)
    if send + 1.0 > threading.TIMEOUT_MAX:
        send = send_default
    gate = max(gate, send + 1.0)
    gate = min(gate, threading.TIMEOUT_MAX)
    return send, gate


# CodeRabbit round 23: a hung CLI (not reading stdin) fills the pipe and blocks
# the stdin write. Bound both the write and the request-gate wait so
# abort_session() and other sessions can still proceed instead of stalling
# forever. The gate is held for at most the send bound, which keeps the
# abort-check -> registration -> send ordering atomic w.r.t. abort_session().
# CodeRabbit round 28: ENFORCE the invariant instead of documenting it — the
# gate is always held LONGER than any send (see resolve_acp_budgets).
ACP_SEND_TIMEOUT_SECONDS, ACP_GATE_TIMEOUT_SECONDS = resolve_acp_budgets()


class AcpError(RuntimeError):
    def __init__(self, message: str, code: str = "acp_error", status: int = 502):
        super().__init__(message)
        self.code = code
        self.status = status


def find_cli(explicit: str | None = None) -> str | None:
    cands = []
    if explicit:
        cands.append(explicit)
    env = (os.environ.get("DOUBAO_CLI_PATH") or "").strip()
    if env:
        cands.append(env)
    if os.name == "nt":
        local = os.environ.get("LOCALAPPDATA") or ""
        if local:
            cands.append(str(Path(local) / "doubao_cli" / "app" / "current" / "doubao.exe"))
    elif sys_platform() == "darwin":
        cands.append(str(Path(os.environ.get("HOME") or "") / "Library/Application Support/doubao_cli/app/current/doubao"))
    else:
        data = os.environ.get("XDG_DATA_HOME") or str(Path(os.environ.get("HOME") or "") / ".local/share")
        cands.append(str(Path(data) / "doubao_cli/app/current/doubao"))
    for c in cands:
        if c and Path(c).is_file():
            return c
    return None


def sys_platform() -> str:
    return os.environ.get("OS") if os.name == "nt" else __import__("sys").platform


def cli_version(exe: str | None = None) -> str | None:
    path = find_cli(exe)
    if not path:
        return None
    try:
        out = subprocess.run([path, "--version"], capture_output=True, text=True, timeout=10, encoding="utf-8", errors="replace")
        text = (out.stdout or out.stderr or "").strip()
        return text.splitlines()[0] if text else None
    except Exception:
        return None


def translate_acp_error(error: dict | None) -> AcpError:
    err = error or {}
    message = str(err.get("message") or "unknown ACP error")
    code = err.get("code")
    low = message.lower()
    if "authentication required" in low or "not logged in" in low or "登录" in message:
        return AcpError("豆包 CLI 尚未登录；请在终端执行 `doubao login` 扫码后重试（ACP 与网页 Cookie 是两套登录）。", "acp_login_required", 401)
    if code == -32602:
        return AcpError(f"豆包 CLI 拒绝参数：{message}", "acp_invalid_params", 400)
    if "auth_unavailable" in low or "共享服务断开" in message or "运行时与共享服务" in message:
        return AcpError(f"豆包 CLI 共享运行时断开：{message}", "acp_runtime_gone", 502)
    return AcpError(f"豆包 CLI 报错：{message}（{code}）", "acp_error", 502)


def acp_model_id(raw_id: str) -> str:
    """Stable prefixed id mirroring miaocell's acpModelId()."""
    import re
    base = re.sub(r"^person-", "", str(raw_id or ""))
    base = re.sub(r"-(261017|261111|260813|261010|\d{6})$", "", base)
    slug = re.sub(r"[^a-z0-9]+", "-", base.lower()).strip("-")
    return f"acp-{slug}"


class AcpClient:
    """One `doubao acp serve` subprocess, lazily started and idle-reclaimed."""

    def __init__(self, exe: str | None = None, idle_seconds: float = 1800.0,
                 permission: str = "allow_once", logger=None, workspace_root: str | None = None):
        self.exe = exe or find_cli()
        self.args = ["acp", "serve"]
        self.workspace_root = workspace_root
        self.idle_seconds = idle_seconds
        self.permission = permission
        self.logger = logger or (lambda msg: None)
        self.child: subprocess.Popen | None = None
        self.lock = threading.RLock()
        # Serializes request check -> pending registration -> stdin send with
        # abort_session(). Kept separate from self.lock: the stdin write can
        # block on a full pipe, and the reader thread needs self.lock to pop
        # pending responses and keep draining it (CodeRabbit round 21).
        self._request_gate = threading.Lock()
        self.next_id = 1
        self.pending: dict[int, dict] = {}
        self.update_listeners: set = set()
        self.activity_listeners: set = set()
        # CodeRabbit round 30: listeners for client-executed side effects
        # (fs/write_text_file) — see _side_effect.
        self._side_effect_listeners: set = set()
        # CodeRabbit round 31: held for the whole fs/write_text_file execution;
        # abort_session waits for it (bounded) before reporting the session
        # isolated, so an in-flight write always finishes before a new turn can
        # start on the same workdir.
        self._side_effect_barrier = threading.Lock()
        self.open_sessions: set[str] = set()
        # Sessions whose turn was abandoned after ignoring session/cancel.
        # Their pending RPC was rejected so one worker could exit WITHOUT
        # killing the shared CLI (and unrelated concurrent sessions). Late
        # updates from an aborted session are dropped.
        self._aborted_sessions: set[str] = set()
        self.initialized = False
        self.agent_info: dict | None = None
        self.starting: threading.Event | None = None
        self._idle_lock = threading.Lock()
        self._idle_deadline: float | None = None
        self._watchdog: threading.Thread | None = None
        self.stopping = False
        self.last_stderr = ""
        self.buffer = ""
        self.reader_thread: threading.Thread | None = None
        self._sessions_file = data_dir() / "acp-sessions.json"

    # ----------------------------- process lifecycle -----------------------
    def _read_loop(self, child: subprocess.Popen):
        assert child.stdout is not None
        for raw in child.stdout:
            line = raw.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
            if not isinstance(msg, dict):
                continue
            self._dispatch(msg)
        self._on_gone(child, f"code {child.poll()}")

    def _on_gone(self, child: subprocess.Popen, reason: str):
        with self.lock:
            was_current = self.child is child
            if was_current:
                self.child = None
                self.initialized = False
                self.open_sessions.clear()
                self._aborted_sessions.clear()
                pending = list(self.pending.values())
                self.pending.clear()
            else:
                pending = []
        for entry in pending:
            try:
                entry["reject"](AcpError(f"豆包 CLI 进程退出（{reason}）{(': ' + self.last_stderr) if self.last_stderr else ''}", "acp_exit", 502))
            except Exception:
                pass

    def _drain_stderr(self, child: subprocess.Popen):
        """Continuously consume stderr so the CLI's pipe never fills and blocks."""
        try:
            for line in child.stderr:
                text = line.strip()
                if text and "正在拉取" not in text:
                    self.last_stderr = text[:500]
        except Exception:
            pass

    def _dispatch(self, msg: dict):
        method = msg.get("method")
        rid = msg.get("id")
        if method and rid is not None:
            params = msg.get("params") or {}
            sid = params.get("sessionId")
            if isinstance(sid, str) and sid in self._aborted_sessions:
                # A detached session's server->client requests (permission,
                # fs read/write) must not execute either. Notifications are
                # dropped below; requests get an explicit cancellation error
                # instead of reaching _serve_request (CodeRabbit round 20).
                self._send({"jsonrpc": "2.0", "id": rid,
                            "error": {"code": -32000, "message": "session aborted"}})
                return
            self._activity(sid)
            try:
                result = self._serve_request(method, params)
            except Exception as exc:
                self._send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": str(exc)}})
                return
            if result is _UNHANDLED:
                self._send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": f"unsupported method: {method}"}})
            else:
                self._send({"jsonrpc": "2.0", "id": rid, "result": result if result is not None else None})
            return
        if method:
            params = msg.get("params") or {}
            sid = params.get("sessionId")
            if isinstance(sid, str) and sid in self._aborted_sessions:
                # A turn that ignored session/cancel was detached from its
                # session; late updates from it must not leak into any
                # listener (another session runs concurrently on this CLI).
                return
            self._activity(sid)
            for listener in list(self.update_listeners):
                try:
                    listener(params)
                except Exception:
                    pass
            return
        with self.lock:
            entry = self.pending.pop(rid, None)
        if entry is None:
            return
        self._activity()
        if entry["timer"] is not None:
            entry["timer"].cancel()
        if "error" in msg and msg["error"] is not None:
            entry["reject"](translate_acp_error(msg["error"]))
        else:
            entry["resolve"](msg.get("result") or {})

    def _sandbox_path(self, raw: str) -> Path:
        """Resolve and confine a CLI-requested path inside the workspace root.

        Uses ``Path.is_relative_to`` (component-boundary check) rather than a
        string prefix, so ``/workspace-evil/`` cannot bypass ``/workspace/``.
        """
        root = Path(self.workspace_root or Path.cwd()).resolve()
        resolved = Path(raw).resolve()
        if not resolved.is_relative_to(root):
            raise PermissionError(f"path {raw} is outside the workspace root {root}")
        return resolved

    def _serve_request(self, method: str, params: dict):
        if method == "session/request_permission":
            if self.permission == "deny":
                return {"outcome": {"outcome": "cancelled"}}
            return {"outcome": {"outcome": "selected", "optionId": "allow_once"}}
        if method == "fs/read_text_file":
            raw = str(params.get("path") or "")
            if not raw:
                raise ValueError("fs/read_text_file missing path")
            path = self._sandbox_path(raw)
            text = path.read_text(encoding="utf-8", errors="replace")
            line = params.get("line")
            limit = params.get("limit")
            has_line = isinstance(line, int) and line > 1
            has_limit = isinstance(limit, int) and limit > 0
            if has_line or has_limit:
                lines = text.split("\n")
                start = max(0, line - 1) if has_line else 0
                end = start + limit if has_limit else None
                text = "\n".join(lines[start:end])
            return {"content": text}
        if method == "fs/write_text_file":
            raw = str(params.get("path") or "")
            if not raw:
                raise ValueError("fs/write_text_file missing path")
            target = self._sandbox_path(raw)
            target.parent.mkdir(parents=True, exist_ok=True)
            # CodeRabbit round 31: the write and the session abort share ONE
            # lifecycle — the barrier is held for the whole write, and
            # abort_session waits for it before reporting isolation, so a new
            # turn can never start while an old write is still in flight.
            with self._side_effect_barrier:
                target.write_text(str(params.get("content") or ""), encoding="utf-8")
                # CodeRabbit round 30: this write MUTATES the workspace at the
                # agent's request and carries no `sessionUpdate` tool event, so
                # the gateway's side-effect tracking must learn about it through
                # this channel — an acp_exit error frame after the write would
                # otherwise stay retryable and a dispatch resend would append a
                # second time.
                self._side_effect(str(params.get("sessionId")) if params.get("sessionId") else None)
            return None
        return _UNHANDLED

    def on_side_effect(self, listener):
        """Register a listener for client-executed side effects (round 30).
        Listeners receive the originating sessionId, or None when the fs
        request does not carry one."""
        self._side_effect_listeners.add(listener)
        return lambda: self._side_effect_listeners.discard(listener)

    def _side_effect(self, session_id):
        for listener in list(self._side_effect_listeners):
            try:
                listener(session_id)
            except Exception:
                pass

    def _send(self, obj: dict):
        child = self.child
        if child is None or child.stdin is None or child.stdin.closed:
            return False
        try:
            child.stdin.write(json.dumps(obj, ensure_ascii=False) + "\n")
            child.stdin.flush()
            return True
        except Exception:
            return False

    def _send_bounded(self, obj: dict, timeout: float) -> bool:
        """Run {@link _send} with a BOUNDED wait.

        A hung CLI (not reading stdin) fills the pipe and blocks the write.
        Doing the write in a daemon thread and joining with a timeout keeps a
        stalled pipe from holding the request gate forever: on timeout the
        caller reports failure and releases the gate, while the abandoned
        write thread finishes (or dies with the process) without blocking
        anyone else. The fast path (CLI reading normally) joins immediately.
        A late write, if the CLI ever recovers, lands on a request whose
        pending entry is already gone, so its response is simply dropped.
        """
        result = {"sent": False}

        def do_write() -> None:
            try:
                result["sent"] = self._send(obj)
            except Exception:
                result["sent"] = False

        worker = threading.Thread(target=do_write, daemon=True)
        worker.start()
        worker.join(timeout)
        if worker.is_alive():
            # Timed out: the CLI is not reading. The write is still in flight
            # in the daemon thread, which does NOT hold the request gate.
            return False
        return result["sent"]

    def _activity(self, session_id: str | None = None):
        self.touch()
        for listener in list(self.activity_listeners):
            try:
                listener(session_id)
            except TypeError:
                # Listener predates the session_id argument — still fire it.
                try:
                    listener()
                except Exception:
                    pass
            except Exception:
                pass

    def touch(self):
        """Reset the idle deadline; a single watchdog thread checks it, no per-chunk Timer leak."""
        with self._idle_lock:
            self._idle_deadline = time.monotonic() + self.idle_seconds
        if self._watchdog is None or not self._watchdog.is_alive():
            self._watchdog = threading.Thread(target=self._watchdog_loop, daemon=True)
            self._watchdog.start()

    def _watchdog_loop(self):
        while True:
            with self._idle_lock:
                deadline = self._idle_deadline
            if deadline is None:
                return
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                # An in-flight RPC owns its own timeout and per-turn idle watchdog.
                # The client's idle window exists to reclaim an UNUSED subprocess,
                # not to abort a long generation or a silent tool execution.
                if self.pending:
                    return
                self.stop()
                return
            time.sleep(min(remaining, 5.0))

    def _on_idle_timeout(self):
        """Called by the watchdog when idle; cancel pending prompts instead of killing."""
        with self.lock:
            entries = list(self.pending.values())
            self.pending.clear()
            self._idle_deadline = None
        for entry in entries:
            if entry.get("timer"):
                entry["timer"].cancel()
            try:
                entry["reject"](AcpError("豆包 CLI 空闲超时，已中断本轮。", "acp_idle_timeout", 504))
            except Exception:
                pass

    def ensure_started(self):
        with self.lock:
            if self.child is not None and self.initialized:
                self.touch()
                return self
            if self.starting is not None:
                event = self.starting
                starter = False
            else:
                event = threading.Event()
                self.starting = event
                starter = True
        if not starter:
            event.wait(30)
            if not self.initialized:
                raise AcpError("豆包 CLI 启动失败", "acp_unavailable", 502)
            return self
        try:
            self._start()
        finally:
            with self.lock:
                self.starting = None
                event.set()
        return self

    def _start(self):
        if not self.exe:
            raise AcpError("未找到豆包 CLI（@bytedance/doubao-cli）。执行 `doubao login` 或设置 DOUBAO_CLI_PATH。", "acp_cli_missing", 503)
        self.stopping = False
        self.last_stderr = ""
        child = subprocess.Popen(
            [self.exe, *self.args],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace", bufsize=1,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        self.child = child
        self.reader_thread = threading.Thread(target=self._read_loop, args=(child,), daemon=True)
        self.reader_thread.start()
        self._stderr_thread = threading.Thread(target=self._drain_stderr, args=(child,), daemon=True)
        self._stderr_thread.start()
        try:
            res = self.request("initialize", {
                "protocolVersion": 1,
                "clientInfo": {"name": "doubao-gw", "version": "0.2.0"},
                "clientCapabilities": {"fs": {"readTextFile": True, "writeTextFile": True}, "terminal": False},
            }, timeout=30)
        except Exception:
            self.stop()
            raise
        with self.lock:
            self.initialized = True
            self.agent_info = res.get("agentInfo") or {}
        self.logger(f"[acp] initialized {self.agent_info}")
        self.touch()
        return self

    def request(self, method: str, params: dict | None = None, timeout: float = 120.0) -> dict:
        params = params or {}
        session_id = params.get("sessionId") if isinstance(params, dict) else None
        if not isinstance(session_id, str) or not session_id:
            session_id = None
        # CodeRabbit round 21: abort_session() must not slip in between the
        # abort check and the RPC registration/send. Hold a dedicated gate
        # across check -> registration -> send so the sequence is atomic with
        # abort_session() WITHOUT holding self.lock across the potentially
        # blocking stdin write: the reader thread still takes self.lock to
        # resolve pending responses and drain the pipe.
        #
        # CodeRabbit round 23: the gate acquisition AND the stdin write are
        # both BOUNDED. A hung CLI fills the pipe and the write would block
        # forever, holding the gate so abort_session() and other sessions
        # stall. _send_bounded() writes in a daemon thread and joins with a
        # timeout; on timeout the gate is released and the request fails
        # cleanly. The ordering guarantee holds because the gate is held for
        # at most the send bound (ACP_GATE_TIMEOUT > ACP_SEND_TIMEOUT).
        gate = getattr(self, "_request_gate", None)
        gated = False
        if gate is not None:
            gated = gate.acquire(timeout=ACP_GATE_TIMEOUT_SECONDS)
            if not gated:
                raise AcpError("豆包 CLI 请求门控等待超时", "acp_unavailable", 502)
        try:
            with self.lock:
                if session_id is not None and session_id in self._aborted_sessions:
                    raise AcpError("豆包 CLI 会话已中止", "acp_cancelled", 499)
                if self.child is None or self.child.stdin is None or self.child.stdin.closed:
                    raise AcpError("豆包 CLI 进程不可用", "acp_unavailable", 502)
                rid = self.next_id
                self.next_id += 1
                event = threading.Event()
                box: dict = {}
                timer = None
                if timeout > 0:
                    timer = threading.Timer(timeout, lambda: (box.update({"timeout": True}), event.set()))
                    timer.daemon = True
                entry = {
                    "resolve": lambda r: (box.update({"result": r}), event.set()),
                    "reject": lambda e: (box.update({"error": e}), event.set()),
                    "timer": timer,
                    "session_id": session_id,
                }
                self.pending[rid] = entry
            if timer is not None:
                timer.start()
            sent = self._send_bounded(
                {"jsonrpc": "2.0", "id": rid, "method": method, "params": params},
                ACP_SEND_TIMEOUT_SECONDS,
            )
            if not sent:
                with self.lock:
                    self.pending.pop(rid, None)
                if timer is not None:
                    timer.cancel()
                # CodeRabbit round 24: the write timed out because the CLI is
                # not reading stdin — a process-level failure. The abandoned
                # writer thread would still deliver this stale request when the
                # CLI recovers, running its tools AFTER the caller saw a
                # failure (deleting `pending` only drops the response). Terminate
                # the shared CLI so the stale write dies with it; the next
                # prepare() restarts a fresh process and a stale persisted
                # session falls back to a new one. Every session on this CLI is
                # equally stuck on the hung process, so this is not collateral
                # damage. The error carries status 502 (not 504), so the ACP
                # dispatch retry never resubmits the turn either.
                self.stop()
                raise AcpError("豆包 CLI 进程不可用", "acp_unavailable", 502)
        finally:
            if gated:
                gate.release()
        self.touch()
        event.wait(None if timeout <= 0 else timeout + 2)
        if timer is not None:
            timer.cancel()
        if box.get("error") is not None:
            raise box["error"]
        if box.get("timeout"):
            with self.lock:
                self.pending.pop(rid, None)
            raise AcpError(f"豆包 CLI 在 {timeout:.0f} 秒内未完成 {method}", "acp_timeout", 504)
        self._activity()
        return box.get("result") or {}

    def notify(self, method: str, params: dict | None = None):
        self._send({"jsonrpc": "2.0", "method": method, "params": params or {}})

    def on_update(self, listener):
        self.update_listeners.add(listener)
        return lambda: self.update_listeners.discard(listener)

    def on_activity(self, listener):
        """Register a listener; it receives the originating sessionId (or None)."""
        self.activity_listeners.add(listener)
        return lambda: self.activity_listeners.discard(listener)

    # ------------------------------- sessions ------------------------------
    def new_session(self, cwd: str) -> dict:
        self.ensure_started()
        res = self.request("session/new", {"cwd": cwd or os.getcwd(), "mcpServers": []}, timeout=60)
        sid = res.get("sessionId")
        if isinstance(sid, str) and sid:
            self._aborted_sessions.discard(sid)
            self.open_sessions.add(sid)
        return res

    def load_session(self, session_id: str, cwd: str) -> dict:
        self.ensure_started()
        if session_id in self._aborted_sessions:
            raise AcpError("豆包 CLI 会话已中止", "acp_cancelled", 499)
        if session_id in self.open_sessions:
            self.touch()
            return {"sessionId": session_id, "alreadyOpen": True}
        res = self.request("session/load", {"sessionId": session_id, "cwd": cwd or os.getcwd(), "mcpServers": []}, timeout=60)
        self._aborted_sessions.discard(session_id)
        self.open_sessions.add(session_id)
        return res

    def set_config_option(self, session_id: str, config_id: str, value: str) -> dict:
        return self.request("session/set_config_option", {"sessionId": session_id, "configId": config_id, "value": value})

    def set_mode(self, session_id: str, mode_id: str) -> dict:
        return self.request("session/set_mode", {"sessionId": session_id, "modeId": mode_id})

    def prompt(self, session_id: str, text: str, timeout: float = 43200.0) -> dict:
        return self.request("session/prompt", {"sessionId": session_id, "prompt": [{"type": "text", "text": text}]}, timeout=timeout)

    def cancel(self, session_id: str):
        self.notify("session/cancel", {"sessionId": session_id})

    def abort_session(self, session_id: str, reason: str = "豆包 CLI 会话已中止") -> int:
        """Detach ONE stuck session without killing the shared CLI process.

        `session/cancel` is only a notification and a CLI may ignore it. The
        round-17 fallback called `stop()`, which rejects EVERY pending RPC and
        kills the child — breaking unrelated sessions running concurrently on
        different cwd|model locks (CodeRabbit round 18). Reject only this
        session's pending RPCs (the blocked prompt worker exits), mark the
        session aborted so late updates are dropped, and let the caller forget
        its persisted mapping. Other sessions keep their process and RPCs.
        """
        # CodeRabbit round 31: an IN-FLIGHT fs/write_text_file is not stopped by
        # the pending-RPC rejection below — it executes on the reader thread.
        # Wait for it (bounded) BEFORE the cleanup, so a successful abort really
        # means "no old write can touch the files a new turn uses". A timed-out
        # wait reports failure (-1) so the caller quarantines the key instead of
        # declaring the session isolated.
        barrier = getattr(self, "_side_effect_barrier", None)
        barrier_held = False
        if barrier is not None:
            barrier_held = barrier.acquire(timeout=5.0)
            if not barrier_held:
                self.logger(
                    f"[acp] abort_session: an in-flight file write did not finish; abort NOT confirmed for {session_id}"
                )
                return -1
        # CodeRabbit round 29: the cleanup MUST happen while HOLDING the gate.
        # GATE > SEND bounds ONE send, but several queued requests can occupy
        # the gate serially for longer than a single wait, and an ungated
        # cleanup would mark the session aborted while its send is still in
        # flight — the stale prompt would still reach the CLI (and could run
        # tools) after the caller was told acp_cancelled. Retry the acquisition
        # so the abort wins the gate as soon as a holder releases it; if it
        # still cannot be acquired, report failure (-1) WITHOUT any cleanup —
        # never an ungated, success-looking abort.
        guard = getattr(self, "_request_gate", None)
        gated = False
        if guard is not None:
            for _ in range(6):
                if guard.acquire(timeout=ACP_GATE_TIMEOUT_SECONDS):
                    gated = True
                    break
            if not gated:
                self.logger(
                    f"[acp] abort_session: request gate stayed busy; abort NOT performed for {session_id}"
                )
                if barrier_held:
                    barrier.release()
                return -1
        try:
            with self.lock:
                self._aborted_sessions.add(session_id)
                self.open_sessions.discard(session_id)
                entries = []
                for rid, entry in list(self.pending.items()):
                    if entry.get("session_id") == session_id:
                        self.pending.pop(rid, None)
                        entries.append(entry)
            for entry in entries:
                if entry.get("timer") is not None:
                    entry["timer"].cancel()
                try:
                    entry["reject"](AcpError(reason, "acp_cancelled", 499))
                except Exception:
                    pass
        finally:
            if gated:
                guard.release()
            if barrier_held:
                barrier.release()
        return len(entries)

    def stop(self):
        with self._idle_lock:
            self._idle_deadline = None
        child = self.child
        self.child = None
        self.initialized = False
        self.open_sessions.clear()
        self._aborted_sessions.clear()
        with self.lock:
            entries = list(self.pending.values())
            self.pending.clear()
        for entry in entries:
            if entry["timer"] is not None:
                entry["timer"].cancel()
            try:
                entry["reject"](AcpError("豆包 CLI 已停止", "acp_stopped", 502))
            except Exception:
                pass
        if child is not None:
            # CodeRabbit round 25: kill BEFORE closing stdin. A writer thread
            # blocked in stdin.write() holds the pipe's write lock, and
            # close() on a buffered pipe flushes and waits for that lock
            # (CPython _io/textio) — closing first would block THIS caller too,
            # re-creating the very hang stop() exists to break. Killing the
            # process closes the pipe's read end, the blocked write raises, and
            # the subsequent close() is then safe.
            try:
                child.kill()
            except Exception:
                pass
            try:
                child.stdin.close()
            except Exception:
                pass

    # ------------------------------ persistence ----------------------------
    def load_session_map(self) -> dict:
        try:
            if self._sessions_file.exists():
                doc = json.loads(self._sessions_file.read_text(encoding="utf-8"))
                if isinstance(doc, dict):
                    return doc
        except Exception:
            pass
        return {}

    def save_session_map(self, mapping: dict):
        try:
            tmp = self._sessions_file.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(mapping, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            os.replace(tmp, self._sessions_file)
        except Exception as exc:
            self.logger(f"[acp] session map save failed: {exc}")

    # ------------------------------ catalog --------------------------------
    def list_models(self) -> list[dict]:
        """availableModels lives in session/new's result; reuse one probe session."""
        self.ensure_started()
        res = self.new_session(os.getcwd())
        models = (res.get("models") or {}).get("availableModels") or []
        for opt in res.get("configOptions") or []:
            if opt.get("id") == "model" and isinstance(opt.get("options"), list) and opt["options"]:
                models = opt["options"]
                break
        out = []
        for m in models:
            if not isinstance(m, dict):
                continue
            mid = m.get("modelId") or m.get("value")
            if mid:
                out.append({"modelId": str(mid), "name": str(m.get("name") or mid)})
        return out


_UNHANDLED = object()
