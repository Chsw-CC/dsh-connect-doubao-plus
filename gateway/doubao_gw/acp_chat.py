"""Translate an ACP prompt into the gateway's normalized part stream."""
from __future__ import annotations

import re
import threading
import time
from urllib.parse import unquote

from .acp import AcpError, AcpClient

DEFAULT_IDLE_MS = 180_000
DEFAULT_HARD_MS = 10 * 60 * 1000

WORK_DIR_HEADERS = [
    "x-magpie-work-dir", "x-magpie-cwd", "x-working-directory",
    "x-workspace-dir", "x-doubao-work-dir", "x-acp-work-dir",
]
TOOL_FENCE_RE = re.compile(r"```doubao-tool[\s\S]*?```\s*$")


def work_dir_of(headers: dict, fallback: str) -> str:
    for name in WORK_DIR_HEADERS:
        value = headers.get(name)
        if not value:
            continue
        raw = str(value).strip()
        try:
            decoded = unquote(raw)
        except Exception:
            decoded = raw
        if decoded and __import__("os").path.isdir(decoded):
            return decoded
    return fallback


def build_full_prompt(messages: list, header_text: str | None = None) -> str:
    """Build the full conversation prompt for ACP.

    ACP's ``session/load`` restores CLI-side history, but a *new* session has
    no context. Sending only the last user message loses the system prompt and
    prior turns. Build a single text block carrying the full transcript so the
    CLI sees everything, with role labels for multi-turn conversations.
    """
    if header_text and str(header_text).strip():
        return TOOL_FENCE_RE.sub("", str(header_text)).strip()
    if not isinstance(messages, list) or not messages:
        return ""
    if len(messages) == 1 and isinstance(messages[0], dict) and messages[0].get("role") == "user":
        content = messages[0].get("content")
        if isinstance(content, str):
            return TOOL_FENCE_RE.sub("", content).strip()
    parts = []
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = msg.get("role") or "user"
        content = msg.get("content")
        if isinstance(content, str):
            text = content
        elif isinstance(content, list):
            fragments = []
            for p in content:
                if isinstance(p, str):
                    fragments.append(p)
                elif isinstance(p, dict) and p.get("type") in ("text", "input_text"):
                    fragments.append(str(p.get("text") or ""))
            text = "\n".join(fragments)
        else:
            text = "" if content is None else str(content)
        text = TOOL_FENCE_RE.sub("", text).strip()
        if not text:
            continue
        if role in ("system", "developer"):
            parts.append(f"[system]\n{text}")
        elif role == "assistant":
            parts.append(f"[assistant]\n{text}")
        elif role == "tool":
            parts.append(f"[tool result: {msg.get('tool_call_id') or ''}]\n{text}")
        else:
            parts.append(text)
    return "\n\n".join(parts)


def last_user_text(messages: list, header_text: str | None = None) -> str:
    """Extract only the last user message (legacy, for non-ACP paths)."""
    if header_text and str(header_text).strip():
        return TOOL_FENCE_RE.sub("", str(header_text)).strip()
    if not isinstance(messages, list):
        return ""
    for msg in reversed(messages):
        if not isinstance(msg, dict) or msg.get("role") != "user":
            continue
        content = msg.get("content")
        if isinstance(content, str):
            text = content
        elif isinstance(content, list):
            parts = []
            for p in content:
                if isinstance(p, str):
                    parts.append(p)
                elif isinstance(p, dict) and p.get("type") in ("text", "input_text"):
                    parts.append(str(p.get("text") or ""))
            text = "\n".join(parts)
        else:
            text = "" if content is None else str(content)
        return TOOL_FENCE_RE.sub("", text).strip()
    return ""


def effort_to_acp(level: int | None) -> str | None:
    if level is None:
        return None
    try:
        n = int(level)
    except (TypeError, ValueError):
        return None
    if n <= 3:
        return "low"
    if n == 4:
        return "medium"
    if n == 5:
        return "high"
    if n == 6:
        return "xhigh"
    if n == 7:
        return "max"
    return "auto"


class AcpChatSession:
    """Manage ACP session reuse + serialization for one (cwd, model) key.

    A single ``threading.Lock`` per session key serialises concurrent prompts
    so two requests to the same ``cwd|model`` never interleave CLI output.
    """

    def __init__(self, client: AcpClient, logger=None):
        self.client = client
        self.logger = logger or (lambda m: None)
        self.sessions = client.load_session_map()
        self._locks: dict[str, threading.Lock] = {}
        self._locks_guard = threading.Lock()

    def _key(self, cwd: str, model: str) -> str:
        return f"{cwd}|{model}"

    def _lock_for(self, key: str) -> threading.Lock:
        with self._locks_guard:
            if key not in self._locks:
                self._locks[key] = threading.Lock()
            return self._locks[key]

    def _persist(self, key: str, sid: str):
        """Persist the session mapping; raise on failure to avoid silent loss."""
        self.sessions[key] = sid
        try:
            self.client.save_session_map(self.sessions)
        except Exception as exc:
            self.logger(f"[acp] session map persist FAILED: {exc}; in-memory only")

    def prepare(self, cwd: str, model_key: str, effort: int | None = None) -> str:
        self.client.ensure_started()
        key = self._key(cwd, model_key)
        sid = self.sessions.get(key)
        if isinstance(sid, str) and sid:
            try:
                result = self.client.load_session(sid, cwd)
                if result.get("alreadyOpen") or result.get("sessionId"):
                    sid = result.get("sessionId") or sid
                self._apply_options(sid, model_key, effort)
                return sid
            except Exception as exc:
                self.logger(f"[acp] session/load failed ({exc}), creating a fresh session")
        created = self.client.new_session(cwd)
        sid = created.get("sessionId")
        if not isinstance(sid, str) or not sid:
            raise AcpError("豆包 CLI 没有返回 sessionId", "acp_no_session", 502)
        self._persist(key, sid)
        self._apply_options(sid, model_key, effort)
        return sid

    def _apply_options(self, sid: str, model_key: str, effort: int | None):
        try:
            self.client.set_config_option(sid, "model", model_key)
        except Exception as exc:
            # CodeRabbit: don't silently continue with a wrong model.
            raise AcpError(
                f"豆包 CLI 拒绝了模型 {model_key}: {exc}", "acp_model_rejected", 400,
            ) from exc
        effort_name = effort_to_acp(effort)
        if effort_name:
            try:
                self.client.set_config_option(sid, "effort", effort_name)
            except Exception as exc:
                self.logger(f"[acp] effort set_config_option({effort_name}) failed (non-fatal): {exc}")

    def forget(self, cwd: str, model_key: str):
        key = self._key(cwd, model_key)
        if key in self.sessions:
            self.sessions.pop(key, None)
            try:
                self.client.save_session_map(self.sessions)
            except Exception:
                pass

    def acquire(self, cwd: str, model_key: str):
        """Acquire the per-session serialisation lock. Returns the lock (use as CM)."""
        return self._lock_for(self._key(cwd, model_key))


def stream_acp_parts(manager: AcpChatSession, *, cwd: str, preset, prompt_text: str, effort: int | None,
                     idle_ms: int = DEFAULT_IDLE_MS, hard_ms: int = DEFAULT_HARD_MS,
                     cancel_event=None, logger=None):
    """Run one ACP prompt and yield normalized parts as they arrive (streaming).

    The per-session lock guarantees that concurrent requests to the same
    ``cwd|model`` are serialised: the second caller waits for the first to
    finish before its prompt is sent, so updates never interleave.
    Cancel-on-exit: if the consumer stops iterating (gateway error, client
    disconnect), the ``finally`` block cancels the CLI turn.
    """
    import queue as _queue
    logger = logger or (lambda m: None)
    if not prompt_text.strip():
        raise AcpError("ACP 模式需要至少一条非空用户消息", "acp_empty_prompt", 400)
    session_lock = manager.acquire(cwd, preset.model_item_key)
    with session_lock:
        yield from _run_prompt(manager, cwd=cwd, preset=preset, text=prompt_text,
                               effort=effort, idle_ms=idle_ms, hard_ms=hard_ms,
                               cancel_event=cancel_event, logger=logger)


def _run_prompt(manager: AcpChatSession, *, cwd: str, preset, text: str, effort: int | None,
                idle_ms: int, hard_ms: int, cancel_event, logger):
    import queue as _queue
    sid = manager.prepare(cwd, preset.model_item_key, effort)
    yield ("meta", {"conversation_id": sid, "question_id": "acp"})
    q: _queue.Queue = _queue.Queue()
    done_event = threading.Event()
    state = {"error": None}
    last_activity = [time.monotonic()]

    def arm_idle():
        last_activity[0] = time.monotonic()

    def idle_watchdog():
        while not done_event.is_set():
            if time.monotonic() - last_activity[0] > idle_ms / 1000.0:
                state["error"] = AcpError(
                    f"豆包 CLI 已有 {idle_ms // 1000} 秒没有输出，已中断本轮生成。",
                    "acp_idle_timeout", 504)
                try:
                    manager.client.cancel(sid)
                except Exception:
                    pass
                done_event.set()
                return
            done_event.wait(2.0)

    def on_update(params: dict):
        # CodeRabbit: only process updates for OUR session, not every CLI session.
        if params.get("sessionId") and params["sessionId"] != sid:
            return
        arm_idle()
        update = params.get("update") or {}
        kind = update.get("sessionUpdate")
        if kind == "agent_message_chunk":
            piece = str((update.get("content") or {}).get("text") or "")
            if piece:
                q.put(("content", piece))
        elif kind == "agent_thought_chunk":
            piece = str((update.get("content") or {}).get("text") or "")
            if piece:
                q.put(("reasoning", piece))
        elif kind and "tool" in str(kind):
            logger(f"[acp] tool event: {kind}")

    off_update = manager.client.on_update(on_update)
    # CodeRabbit round 2: on_activity now carries the originating sessionId —
    # only arm idle for OUR session, so concurrent session B never refreshes
    # session A's idle clock.
    def on_activity(session_id=None):
        if session_id is None or session_id == sid:
            arm_idle()
    off_activity = manager.client.on_activity(on_activity)

    def call():
        try:
            result = manager.client.prompt(sid, text, timeout=hard_ms / 1000.0)
            q.put(("__result__", result))
        except Exception as exc:
            q.put(("__error__", exc))
        finally:
            done_event.set()

    watchdog = threading.Thread(target=idle_watchdog, daemon=True)
    watchdog.start()
    worker = threading.Thread(target=call, daemon=True)
    worker.start()

    t0 = time.monotonic()
    completed = False
    try:
        while True:
            try:
                kind, value = q.get(timeout=0.3)
            except _queue.Empty:
                if done_event.is_set():
                    break
                if cancel_event is not None and cancel_event.is_set():
                    state["error"] = AcpError("请求已被客户端取消", "acp_cancelled", 499)
                    break
                if time.monotonic() - t0 > hard_ms / 1000.0:
                    state["error"] = AcpError("豆包 CLI 生成本轮超时", "acp_timeout", 504)
                    try:
                        manager.client.cancel(sid)
                    except Exception:
                        pass
                    break
                continue
            if kind == "__error__":
                if isinstance(value, AcpError):
                    state["error"] = value
                else:
                    state["error"] = AcpError(str(value), "acp_error", 502)
                break
            if kind == "__result__":
                stop = value.get("stopReason")
                reason = "length" if stop == "max_tokens" else "stop"
                yield ("finish", {"reason": reason})
                yield ("end", {"end_type": 1})
                completed = True
                return
            yield (kind, value)
        if state["error"] is not None:
            raise state["error"]
    finally:
        off_update()
        off_activity()
        # CodeRabbit: cancel the CLI turn on abnormal exit (consumer stopped
        # iterating, gateway error, client disconnect, RPC timeout). Without
        # this the CLI keeps generating for nobody — and a half-finished turn
        # must NOT be reused as a completed session, so the mapping is dropped
        # and the next turn gets a fresh session.
        if not completed:
            try:
                manager.client.cancel(sid)
            except Exception:
                pass
            try:
                manager.forget(cwd, preset.model_item_key)
            except Exception:
                pass
