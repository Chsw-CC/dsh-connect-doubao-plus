"""Translate an ACP prompt into the gateway's normalized part stream."""
from __future__ import annotations

import re
import threading
import time
from urllib.parse import unquote

from .acp import AcpError, AcpClient

DEFAULT_IDLE_MS = 30 * 60 * 1000
DEFAULT_HARD_MS = 12 * 60 * 60 * 1000
# How long a cancelled turn may take to actually stop before its session is
# detached from the shared CLI (CodeRabbit rounds 17/18).
CANCEL_GRACE_SECONDS = 5.0

WORK_DIR_HEADERS = [
    "x-magpie-work-dir", "x-magpie-cwd", "x-working-directory",
    "x-workspace-dir", "x-doubao-work-dir", "x-acp-work-dir",
]
TOOL_FENCE_RE = re.compile(r"```doubao-tool[\s\S]*?```\s*$")


def create_step_formatter():
    """Format ACP tool/plan updates into concise reasoning lines.

    Mirrors the plugin's ``createAcpStepFormatter`` (doubao-acp-chat.ts):
    reference magpie-doubao-work-auth, every upstream step is surfaced to
    the client instead of swallowed, so a long agent run shows progress and
    each line renews the idle watchdogs. Remembers each call's name across
    updates and emits one line per state change.
    """
    names: dict = {}
    last_state: dict = {}

    def format_step(update: dict) -> str | None:
        kind = update.get("sessionUpdate")
        if kind in ("tool_call", "tool_call_update"):
            call_id = str(update.get("toolCallId") or "")
            title = str(update.get("title") or "").strip()
            tool_kind = str(update.get("kind") or "").strip()
            if title:
                names[call_id] = title
            elif tool_kind and call_id not in names:
                names[call_id] = tool_kind
            name = names.get(call_id, "")
            if not name:
                return None
            # ACP updates carry only the fields that changed: an omitted
            # `status` keeps the call's last known state instead of resetting
            # a finished call to in_progress (e.g. a rawOutput patch after
            # `completed`).
            # `pending` is its own state: the call has NOT started executing
            # yet, and the real `in_progress` update that follows must show.
            raw_status = update.get("status")
            raw_status = str(raw_status) if isinstance(raw_status, str) else None
            # CodeRabbit round 27: ACP v1 lets the FIRST tool_call omit `status`
            # (default pending) — a first call with no status must still show a
            # waiting step. Only a later tool_call_update with no status means
            # "unchanged" and keeps the last known state. Mirrors the TS side
            # (doubao-acp-chat.ts createAcpStepFormatter).
            omitted_default = "pending" if kind == "tool_call" else None
            if raw_status == "failed":
                state = "failed"
            elif raw_status == "completed":
                state = "completed"
            elif raw_status == "pending":
                state = "pending"
            elif raw_status is None:
                state = last_state.get(call_id) or omitted_default
            else:
                state = "in_progress"
            if not state:
                return None
            if last_state.get(call_id) == state:
                return None
            last_state[call_id] = state
            mark = "❌" if state == "failed" else "✅" if state == "completed" else "⏳" if state == "pending" else "🔧"
            label = {"failed": "失败", "completed": "完成", "pending": "等待执行"}.get(state, "执行中")
            return f"{mark} 工具{label}：{name}\n"
        if kind == "plan":
            entries = update.get("entries") or []
            if not isinstance(entries, list) or not entries:
                return None
            lines = []
            for entry in entries[:8]:
                row = entry if isinstance(entry, dict) else {}
                content = str(row.get("content") or "")
                done = row.get("status") == "completed"
                lines.append(f"- [{'x' if done else ' '}] {content}")
            more = f"\n- …等共 {len(entries)} 项" if len(entries) > 8 else ""
            return f"📋 计划更新（{len(entries)} 项）：\n" + "\n".join(lines) + more + "\n"
        return None

    return format_step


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
        # Guards every mutation of self.sessions together with its disk write:
        # concurrent prepare/forget on different cwd|model keys hold separate
        # per-key turn locks but share this dict and file (CodeRabbit round 20).
        self._sessions_lock = threading.Lock()
        self._locks: dict[str, threading.Lock] = {}
        self._locks_guard = threading.Lock()
        # Session keys with a turn currently running on the shared CLI. One
        # session's stuck turn must not tear the whole CLI down while another
        # key is mid-turn (CodeRabbit round 18).
        self._active_keys: set[str] = set()
        # CodeRabbit round 30: keys whose cancelled turn could NOT be isolated
        # (abort_session failed because the request gate stayed busy) mapped to
        # the unisolated session id. A new turn on the same key must not revive
        # that session: prepare() retries the isolation first and refuses to
        # start while the old turn is still unisolated.
        self._quarantined: dict[str, str] = {}

    def _mark_active(self, key: str) -> None:
        with self._locks_guard:
            self._active_keys.add(key)

    def _unmark_active(self, key: str) -> None:
        with self._locks_guard:
            self._active_keys.discard(key)

    def has_other_active(self, key: str) -> bool:
        with self._locks_guard:
            return any(active != key for active in self._active_keys)

    def _key(self, cwd: str, model: str) -> str:
        return f"{cwd}|{model}"

    def _lock_for(self, key: str) -> threading.Lock:
        with self._locks_guard:
            if key not in self._locks:
                self._locks[key] = threading.Lock()
            return self._locks[key]

    def _persist(self, key: str, sid: str):
        """Persist the session mapping; serialize mutation + file write."""
        with self._sessions_lock:
            self.sessions[key] = sid
            try:
                self.client.save_session_map(self.sessions)
            except Exception as exc:
                self.logger(f"[acp] session map persist FAILED: {exc}; in-memory only")

    def prepare(self, cwd: str, model_key: str, effort: int | None = None) -> str:
        self.client.ensure_started()
        key = self._key(cwd, model_key)
        # CodeRabbit round 30: an unisolated session from a previous turn must
        # be detached BEFORE this turn starts — the gate may have freed up by
        # now. If the retry STILL cannot isolate it, fail the turn instead of
        # reviving (or abandoning while it writes) the old session.
        with self._locks_guard:
            stuck_sid = self._quarantined.get(key)
        if stuck_sid is not None:
            outcome = -1
            try:
                outcome = self.client.abort_session(stuck_sid)
            except Exception:
                outcome = -1
            if outcome < 0:
                # CodeRabbit round 31: KEEP the quarantine record AND the old
                # session mapping when the isolation retry ALSO failed —
                # clearing them here would let the NEXT request start a fresh
                # session while the old one is still unisolated (and may still
                # write files). Every later request must keep being refused
                # until the isolation succeeds.
                raise AcpError(
                    "豆包 CLI 会话隔离未完成，请稍后重试",
                    "acp_unavailable", 502,
                )
            with self._locks_guard:
                self._quarantined.pop(key, None)
            self.forget(cwd, model_key)
        with self._sessions_lock:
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
        with self._sessions_lock:
            if key not in self.sessions:
                return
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
    key = manager._key(cwd, preset.model_item_key)
    session_lock = manager.acquire(cwd, preset.model_item_key)
    with session_lock:
        manager._mark_active(key)
        try:
            yield from _run_prompt(manager, cwd=cwd, preset=preset, text=prompt_text,
                                   effort=effort, idle_ms=idle_ms, hard_ms=hard_ms,
                                   cancel_event=cancel_event, logger=logger)
        finally:
            manager._unmark_active(key)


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
            if idle_ms > 0 and time.monotonic() - last_activity[0] > idle_ms / 1000.0:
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

    # Tool/plan steps become reasoning lines: visible progress during a long
    # run, and each line renews the idle watchdog above.
    format_step = create_step_formatter()
    # Whether the last emitted text ended with a newline, so step lines start
    # on their own line (CodeRabbit full-review round 10).
    prev_ends_nl = True

    def on_update(params: dict):
        nonlocal prev_ends_nl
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
                # Content goes to the `content` channel, NOT to
                # reasoning_content — it must not move the newline state the
                # step padding reads (CodeRabbit full-review round 12).
        elif kind == "agent_thought_chunk":
            piece = str((update.get("content") or {}).get("text") or "")
            if piece:
                q.put(("reasoning", piece))
                prev_ends_nl = piece.endswith("\n")
        else:
            # Tool calls / plans: surface as step lines (the CLI executes them
            # locally, so they are never OpenAI tool_calls). Their own part
            # kind keeps them OUT of the gateway's empty-reply check — steps
            # alone are not an answer (CodeRabbit PR #33, mirrors the TS
            # round-6 fix) — padded onto their own line (round 10).
            step = format_step(update)
            if step:
                padded = step if prev_ends_nl else "\n" + step
                # CodeRabbit round 27: tool events and plan events share the
                # formatter, but only a TOOL event is a real side effect. Use a
                # distinct part kind for plans so the gateway's truncated marker
                # keys off tool activity alone — a plan-only turn that times out
                # stays safely retryable.
                part_kind = "steps" if str(kind or "").startswith("tool") else "plan_steps"
                q.put((part_kind, padded))
                prev_ends_nl = padded.endswith("\n")
            if kind and "tool" in str(kind):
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
                if hard_ms > 0 and time.monotonic() - t0 > hard_ms / 1000.0:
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
                # The turn IS finished the moment the stop reason arrives:
                # set the flag BEFORE the terminal yields, so a consumer that
                # closes the generator right after "end" (the gateway's
                # `break` on the end part) does not trip the
                # cancel-on-abnormal-exit finally (CodeRabbit PR #33
                # incremental-stream change).
                completed = True
                yield ("finish", {"reason": reason})
                yield ("end", {"end_type": 1})
                return
            yield (kind, value)
        if state["error"] is not None:
            raise state["error"]
    finally:
        off_update()
        off_activity()
        # Cancel the CLI turn on abnormal exit (consumer stopped iterating,
        # gateway error, client disconnect, RPC timeout). Keep the session
        # mapping so the next turn revives the same Doubao conversation via
        # session/load instead of starting a new one.
        if not completed:
            try:
                manager.client.cancel(sid)
            except Exception:
                pass
            # CodeRabbit round 17: session/cancel is only a NOTIFICATION — the
            # CLI may keep the old turn running and emit late updates. Wait for
            # the worker thread (blocked in client.prompt) to exit BEFORE the
            # per-session lock is released, so the next request on the same
            # cwd|model cannot start alongside or receive updates from the old
            # turn. If the CLI ignores the cancel for the grace period, stop
            # the client: AcpClient.stop() rejects all pending RPCs (the worker
            # exits) and kills the child; the next prepare() restarts a CLI
            # and reloads the persisted session mapping.
            worker.join(timeout=CANCEL_GRACE_SECONDS)
            if worker.is_alive():
                # CodeRabbit round 18: session/cancel was ignored past the
                # grace period. `client.stop()` kills the WHOLE shared CLI
                # and rejects every pending RPC, which would break an
                # unrelated concurrent session on another cwd|model lock.
                # Detach only THIS session instead: reject its pending RPCs
                # so its worker exits, drop late updates, and forget the
                # mapping so the next turn starts a fresh CLI session.
                logger(
                    "[acp] cancelled turn did not stop within %.1fs; detaching the session"
                    % CANCEL_GRACE_SECONDS
                )
                abort_failed = False
                try:
                    abort_failed = manager.client.abort_session(sid) < 0
                except Exception:
                    abort_failed = True
                worker.join(timeout=1.0)
                # CodeRabbit round 30: an abort that FAILED (-1, the request
                # gate stayed busy) left the old session UNISOLATED — its
                # fs/write_text_file requests still execute while the worker
                # lives. Quarantine the key so the next prepare() retries the
                # isolation before any new turn starts on this cwd|model, and
                # do NOT forget the mapping here: forgetting would let a fresh
                # turn start alongside the old one's writes.
                if abort_failed and worker.is_alive():
                    with manager._locks_guard:
                        manager._quarantined[manager._key(cwd, preset.model_item_key)] = sid
                    logger("[acp] abort could not isolate the session; the key is quarantined until it can")
                else:
                    try:
                        manager.forget(cwd, preset.model_item_key)
                    except Exception:
                        pass
                if worker.is_alive() and not manager.has_other_active(
                    manager._key(cwd, preset.model_item_key)
                ):
                    # No other turn to protect: last-resort process teardown.
                    logger(
                        "[acp] session abort did not release its worker; stopping the CLI"
                    )
                    try:
                        manager.client.stop()
                    except Exception:
                        pass
                    worker.join(timeout=1.0)
