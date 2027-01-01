"""Unit tests for doubao_gw.acp + acp_chat (no real CLI subprocess)."""
from __future__ import annotations

import json
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from doubao_gw.acp import AcpClient, AcpError, acp_model_id, find_cli, translate_acp_error
from doubao_gw.acp_chat import AcpChatSession, create_step_formatter, effort_to_acp, last_user_text, work_dir_of
from doubao_gw.models import DoubaoModelPreset


def make_preset(**kw):
    base = dict(id="doubao-test", name="Test", model_item_key="wk-1", menu_type="need_deep_think",
                agent_mode=1, mode_id="3", reasoning_effort=5, reasoning_options=[{"level": 3, "name": "低"}],
                deep_think=True, task_only=True)
    base.update(kw)
    return DoubaoModelPreset(**base)


class TestAcpModelId(unittest.TestCase):
    def test_idle_watchdog_keeps_inflight_prompt(self):
        """A silent in-flight session/prompt must not be rejected by idle reclaim."""
        import threading as _threading
        client = object.__new__(AcpClient)
        client.lock = _threading.RLock()
        client._idle_lock = _threading.Lock()
        client.pending = {}
        reject = MagicMock()
        client.pending[1] = {"reject": reject, "timer": None}
        client._idle_deadline = time.monotonic() - 1
        with patch.object(client, "stop") as stop:
            client._watchdog_loop()
        reject.assert_not_called()
        stop.assert_not_called()
        self.assertIn(1, client.pending)

    def test_prefix_and_slug(self):
        self.assertEqual(acp_model_id("person-glm-5-4"), "acp-glm-5-4")
        self.assertEqual(acp_model_id("person-deepseek-v4.1-flash"), "acp-deepseek-v4-1-flash")
        self.assertEqual(acp_model_id("person-kimi-k3-1-pro-highspeed"), "acp-kimi-k3-1-pro-highspeed")
        self.assertEqual(acp_model_id("9"), "acp-9")
        self.assertEqual(acp_model_id("person-kimi-k3-2-flash-261017"), "acp-kimi-k3-2-flash")

    def test_strips_date_suffix(self):
        self.assertEqual(acp_model_id("person-deepseek-v4-1-flash-261017"), "acp-deepseek-v4-1-flash")


class TestTranslateAcpError(unittest.TestCase):
    def test_auth(self):
        e = translate_acp_error({"code": -32000, "message": "Authentication required"})
        self.assertEqual(e.code, "acp_login_required")
        self.assertEqual(e.status, 401)

    def test_invalid_params(self):
        e = translate_acp_error({"code": -32602, "message": "Unknown model"})
        self.assertEqual(e.code, "acp_invalid_params")
        self.assertEqual(e.status, 400)

    def test_runtime_gone(self):
        e = translate_acp_error({"code": -32000, "message": "auth_unavailable: 运行时与共享服务断开连接"})
        self.assertEqual(e.code, "acp_runtime_gone")

    def test_generic(self):
        e = translate_acp_error({"code": -1, "message": "boom"})
        self.assertEqual(e.code, "acp_error")


class TestEffortMapping(unittest.TestCase):
    def test_mapping(self):
        self.assertEqual(effort_to_acp(3), "low")
        self.assertEqual(effort_to_acp(4), "medium")
        self.assertEqual(effort_to_acp(5), "high")
        self.assertEqual(effort_to_acp(6), "xhigh")
        self.assertEqual(effort_to_acp(7), "max")
        self.assertEqual(effort_to_acp(8), "auto")
        self.assertIsNone(effort_to_acp(None))


class TestLastUserText(unittest.TestCase):
    def test_single_string(self):
        msgs = [{"role": "user", "content": "hello"}]
        self.assertEqual(last_user_text(msgs), "hello")

    def test_multi_part(self):
        msgs = [{"role": "user", "content": [{"type": "text", "text": "a"}, {"type": "text", "text": "b"}]}]
        self.assertEqual(last_user_text(msgs), "a\nb")

    def test_takes_last_user(self):
        msgs = [{"role": "user", "content": "first"}, {"role": "assistant", "content": "mid"}, {"role": "user", "content": "second"}]
        self.assertEqual(last_user_text(msgs), "second")

    def test_empty(self):
        self.assertEqual(last_user_text([]), "")
        self.assertEqual(last_user_text([{"role": "assistant", "content": "x"}]), "")


class TestWorkDir(unittest.TestCase):
    def test_valid_header(self):
        import tempfile, os
        d = tempfile.mkdtemp()
        result = work_dir_of({"x-doubao-work-dir": d}, "/fallback")
        self.assertEqual(result, d)

    def test_invalid_falls_back(self):
        result = work_dir_of({"x-doubao-work-dir": "/nonexistent-path-xyz"}, "/fallback")
        self.assertEqual(result, "/fallback")

    def test_no_header_falls_back(self):
        result = work_dir_of({}, "/fallback")
        self.assertEqual(result, "/fallback")


class TestPathSandbox(unittest.TestCase):
    def setUp(self):
        import tempfile
        self.tmp = tempfile.mkdtemp(prefix="acp-sandbox-")
        self.client = AcpClient(workspace_root=self.tmp)

    def test_inside_allowed(self):
        p = self.client._sandbox_path(str(Path(self.tmp) / "sub" / "file.txt"))
        self.assertTrue(str(p).startswith(str(Path(self.tmp).resolve())))

    def test_outside_denied(self):
        with self.assertRaises(PermissionError):
            self.client._sandbox_path("C:\\Windows\\System32\\config")

    def test_traversal_denied(self):
        with self.assertRaises(PermissionError):
            self.client._sandbox_path(str(Path(self.tmp) / ".." / ".." / "etc" / "passwd"))


class TestAcpChatSession(unittest.TestCase):
    def setUp(self):
        self.client = MagicMock(spec=AcpClient)
        self.client.load_session_map.return_value = {}
        self.client.save_session_map = MagicMock()
        self.session = AcpChatSession(self.client)

    def test_new_session(self):
        self.client.new_session.return_value = {"sessionId": "abc-123"}
        self.client.set_config_option.return_value = {}
        sid = self.session.prepare("/tmp", "wk-1", effort=5)
        self.assertEqual(sid, "abc-123")
        self.client.new_session.assert_called_once_with("/tmp")
        self.client.set_config_option.assert_any_call("abc-123", "model", "wk-1")
        self.client.set_config_option.assert_any_call("abc-123", "effort", "high")

    def test_reuse_existing_session(self):
        self.client.load_session.return_value = {"sessionId": "existing"}
        self.session.sessions = {"/tmp|wk-1": "existing"}
        sid = self.session.prepare("/tmp", "wk-1", effort=None)
        self.assertEqual(sid, "existing")
        self.client.load_session.assert_called_once()

    def test_load_failure_creates_new(self):
        self.client.load_session.side_effect = AcpError("gone", "acp_error", 502)
        self.client.new_session.return_value = {"sessionId": "fresh"}
        self.session.sessions = {"/tmp|wk-1": "old"}
        sid = self.session.prepare("/tmp", "wk-1")
        self.assertEqual(sid, "fresh")

    def test_no_session_id_raises(self):
        self.client.new_session.return_value = {}
        with self.assertRaises(AcpError):
            self.session.prepare("/tmp", "wk-1")

    def test_concurrent_persist_and_forget_serialize_map_updates(self):
        """CodeRabbit round 20: _persist and forget share one map lock."""
        self.session.sessions = {"/a|m": "A"}
        entered = threading.Event()
        release = threading.Event()
        gate = threading.Lock()
        active = 0
        overlap = False
        snapshots: list[dict] = []

        def save(mapping):
            nonlocal active, overlap
            with gate:
                active += 1
                if active > 1:
                    overlap = True
                first = len(snapshots) == 0
                if first:
                    entered.set()
                snapshots.append(dict(mapping))
            if first:
                release.wait(3)
            with gate:
                active -= 1

        self.client.save_session_map.side_effect = save
        persist_thread = threading.Thread(target=self.session._persist, args=("/b|m", "B"))
        persist_thread.start()
        self.assertTrue(entered.wait(3))
        forget_started = threading.Event()

        def run_forget():
            forget_started.set()
            self.session.forget("/b", "m")

        forget_thread = threading.Thread(target=run_forget)
        forget_thread.start()
        self.assertTrue(forget_started.wait(3))
        time.sleep(0.05)
        # The forget must wait for the in-flight save instead of racing it.
        self.assertTrue(forget_thread.is_alive())
        release.set()
        persist_thread.join(3)
        forget_thread.join(3)
        self.assertFalse(persist_thread.is_alive())
        self.assertFalse(forget_thread.is_alive())
        self.assertFalse(overlap)
        self.assertEqual(self.session.sessions, {"/a|m": "A"})
        self.assertEqual(snapshots[-1], {"/a|m": "A"})


class TestStreamingParts(unittest.TestCase):
    def _make_manager(self, updates: list[dict], result: dict | None = None, error: Exception | None = None):
        client = MagicMock(spec=AcpClient)
        client.load_session_map.return_value = {}
        client.new_session.return_value = {"sessionId": "sess-1"}
        client.set_config_option.return_value = {}
        client.prompt.return_value = result or {"stopReason": "end_turn"}
        if error:
            client.prompt.side_effect = error
        captured_listeners = {"update": [], "activity": []}
        client.on_update.side_effect = lambda fn: (captured_listeners["update"].append(fn), lambda: None)[1]
        client.on_activity.side_effect = lambda fn: (captured_listeners["activity"].append(fn), lambda: None)[1]
        client._captured = captured_listeners
        manager = AcpChatSession(client)
        return manager, client

    def test_text_and_finish(self):
        manager, client = self._make_manager(
            updates=[
                {"sessionId": "sess-1", "update": {"sessionUpdate": "agent_thought_chunk", "content": {"text": "thinking "}}},
                {"sessionId": "sess-1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "Hello "}}},
                {"sessionId": "sess-1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "world"}}},
            ],
            result={"stopReason": "end_turn"},
        )
        # Feed updates synchronously before calling prompt (the real CLI sends them async)
        import threading
        def feed():
            for fn in client._captured["update"]:
                for u in [
                    {"sessionId": "sess-1", "update": {"sessionUpdate": "agent_thought_chunk", "content": {"text": "thinking "}}},
                    {"sessionId": "sess-1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "Hello "}}},
                    {"sessionId": "sess-1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "world"}}},
                ]:
                    fn(u)
        # Pre-feed the listeners: prompt is called in the worker thread after the generator starts;
        # in this synchronous test, we call the listeners before prompt.
        preset = make_preset()
        parts = list(stream_sync(manager, preset, "hello"))
        types = [p[0] for p in parts]
        self.assertIn("meta", types)
        self.assertIn("reasoning", types)
        self.assertIn("content", types)
        self.assertIn("finish", types)
        self.assertIn("end", types)
        content = "".join(p[1] for p in parts if p[0] == "content")
        reasoning = "".join(p[1] for p in parts if p[0] == "reasoning")
        self.assertEqual(content, "Hello world")
        self.assertEqual(reasoning, "thinking ")

    def test_error_propagates(self):
        manager, client = self._make_manager(updates=[], error=AcpError("CLI died", "acp_error", 502))
        with self.assertRaises(AcpError):
            list(stream_sync(manager, make_preset(), "hello"))

    def test_empty_prompt_raises(self):
        manager, _ = self._make_manager(updates=[], result={})
        with self.assertRaises(AcpError):
            list(stream_sync(manager, make_preset(), "  "))

    def test_stream_acp_parts_is_lazy_and_close_is_safe(self):
        """The gateway streams ACP turns incrementally (CodeRabbit PR #33):
        the FIRST part is the session-setup boundary (meta), and closing the
        generator before the turn finished must not raise — nothing is
        registered at that point, so there is nothing to clean up."""
        import doubao_gw.acp_chat as mod
        manager, _ = self._make_manager(updates=[], result={"stopReason": "end_turn"})
        gen = mod.stream_acp_parts(manager, cwd="/tmp", preset=make_preset(),
                                   prompt_text="hello", effort=5, idle_ms=60000)
        first = next(gen)
        self.assertEqual(first[0], "meta")
        gen.close()

    def test_closing_response_stream_cancels_cli_unregisters_and_releases_lock(self):
        """CodeRabbit round 16: with the first step delivered and client.prompt
        still blocked, closing the gateway response source must propagate into
        _run_prompt: cancel the CLI turn, unsubscribe listeners and release the
        per-session lock for the next request."""
        import threading
        import doubao_gw.acp_chat as acp_chat_mod
        import doubao_gw.acp_chat as acp_chat_mod
        from doubao_gw.gateway import _AcpResponseStream

        client = MagicMock(spec=AcpClient)
        client.load_session_map.return_value = {}
        client.new_session.return_value = {"sessionId": "sess-1"}
        client.set_config_option.return_value = {}
        release = threading.Event()
        updates: list = []
        unsubscribed: list = []

        def prompt(sid, text, timeout=None):
            for fn in list(updates):
                fn({"sessionId": sid, "update": {
                    "sessionUpdate": "tool_call", "toolCallId": "c1",
                    "title": "Bash", "status": "in_progress",
                }})
            release.wait(5)
            return {"stopReason": "cancelled"}

        def cancel(sid):
            release.set()

        client.prompt.side_effect = prompt
        client.cancel.side_effect = cancel
        client.on_update.side_effect = lambda fn: (
            updates.append(fn), lambda: unsubscribed.append("update"))[1]
        client.on_activity.side_effect = lambda fn: (
            lambda: unsubscribed.append("activity"))

        manager = AcpChatSession(client)
        gen = acp_chat_mod.stream_acp_parts(
            manager, cwd="/tmp", preset=make_preset(), prompt_text="run",
            effort=5, idle_ms=60000,
        )
        meta = next(gen)
        step = next(gen)
        self.assertEqual(meta[0], "meta")
        self.assertEqual(step[0], "steps")
        ps = _AcpResponseStream([meta, step], gen)
        self.assertEqual(next(ps)[0], "meta")
        self.assertEqual(next(ps)[0], "steps")
        ps.close()

        client.cancel.assert_called_with("sess-1")
        self.assertEqual(sorted(unsubscribed), ["activity", "update"])
        lock = manager.acquire("/tmp", "wk-1")
        self.assertTrue(lock.acquire(blocking=False))
        lock.release()

    def test_closing_unstarted_response_stream_still_releases_lock(self):
        """close() before the first next() must still close the inner ACP
        generator (a generator wrapper would skip its finally block)."""
        import doubao_gw.acp_chat as acp_chat_mod
        from doubao_gw.gateway import _AcpResponseStream

        client = MagicMock(spec=AcpClient)
        client.load_session_map.return_value = {}
        client.new_session.return_value = {"sessionId": "sess-1"}
        client.set_config_option.return_value = {}
        release = __import__("threading").Event()
        updates: list = []
        unsubscribed: list = []

        def prompt(sid, text, timeout=None):
            for fn in list(updates):
                fn({"sessionId": sid, "update": {
                    "sessionUpdate": "tool_call", "toolCallId": "c1",
                    "title": "Bash", "status": "in_progress",
                }})
            release.wait(5)
            return {"stopReason": "cancelled"}

        client.prompt.side_effect = prompt
        client.cancel.side_effect = lambda sid: release.set()
        client.on_update.side_effect = lambda fn: (
            updates.append(fn), lambda: unsubscribed.append("update"))[1]
        client.on_activity.side_effect = lambda fn: (
            lambda: unsubscribed.append("activity"))

        manager = AcpChatSession(client)
        gen = acp_chat_mod.stream_acp_parts(
            manager, cwd="/tmp", preset=make_preset(), prompt_text="run",
            effort=5, idle_ms=60000,
        )
        meta = next(gen)
        step = next(gen)
        ps = _AcpResponseStream([meta, step], gen)
        ps.close()

        client.cancel.assert_called_with("sess-1")
        self.assertEqual(sorted(unsubscribed), ["activity", "update"])
        lock = manager.acquire("/tmp", "wk-1")
        self.assertTrue(lock.acquire(blocking=False))
        lock.release()

    def test_next_request_waits_for_cancelled_turn_and_ignores_late_updates(self):
        """CodeRabbit round 17: session/cancel is only a notification. Closing
        the response stream must wait until the old worker (client.prompt) has
        actually exited BEFORE the session lock is released, so the next
        request on the same cwd|model cannot overlap the old turn or receive
        its late updates."""
        import doubao_gw.acp_chat as acp_chat_mod
        from doubao_gw.gateway import _AcpResponseStream

        client = MagicMock(spec=AcpClient)
        client.load_session_map.return_value = {}
        client.new_session.return_value = {"sessionId": "sess-1"}
        client.set_config_option.return_value = {}
        listeners: list = []
        cancelled_old = threading.Event()
        old_finished = threading.Event()
        calls: list = []
        second_saw_old_finished: list = []

        def prompt(sid, text, timeout=None):
            call_no = len(calls) + 1
            calls.append(call_no)
            if call_no == 1:
                for fn in list(listeners):
                    fn({"sessionId": sid, "update": {
                        "sessionUpdate": "tool_call", "toolCallId": "c1",
                        "title": "Bash", "status": "in_progress",
                    }})
                cancelled_old.wait(5)
                time.sleep(0.15)
                # Delayed update from the OLD turn while the next request is
                # blocked on the session lock.
                for fn in list(listeners):
                    fn({"sessionId": sid, "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"text": "OLD-LATE "},
                    }})
                old_finished.set()
                return {"stopReason": "cancelled"}
            second_saw_old_finished.append(old_finished.is_set())
            for fn in list(listeners):
                fn({"sessionId": sid, "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"text": "FRESH"},
                }})
            return {"stopReason": "end_turn"}

        def on_update(fn):
            listeners.append(fn)
            return lambda: listeners.remove(fn) if fn in listeners else None

        client.prompt.side_effect = prompt
        client.cancel.side_effect = lambda sid: cancelled_old.set()
        client.on_update.side_effect = on_update
        client.on_activity.side_effect = lambda fn: (lambda: None)

        manager = AcpChatSession(client)
        preset = make_preset()
        gen1 = acp_chat_mod.stream_acp_parts(
            manager, cwd="/tmp", preset=preset, prompt_text="first",
            effort=5, idle_ms=60000,
        )
        meta1 = next(gen1)
        step1 = next(gen1)
        self.assertEqual(step1[0], "steps")
        ps = _AcpResponseStream([meta1, step1], gen1)
        self.assertEqual(next(ps)[0], "meta")
        self.assertEqual(next(ps)[0], "steps")
        ps.close()

        # close() waited for the old worker to exit before returning.
        self.assertTrue(old_finished.is_set())
        client.cancel.assert_called_with("sess-1")
        # Next same-session request starts only after the old worker exited.
        parts2 = list(acp_chat_mod.stream_acp_parts(
            manager, cwd="/tmp", preset=preset, prompt_text="second",
            effort=5, idle_ms=60000,
        ))
        self.assertEqual(second_saw_old_finished, [True])
        delivered = "".join(p[1] for p in parts2 if p[0] == "content")
        self.assertEqual(delivered, "FRESH")
        self.assertNotIn("OLD-LATE", delivered)

    def test_cancelled_turn_ignoring_cancel_is_stopped_before_lock_release(self):
        """CodeRabbit round 17: if the CLI ignores session/cancel, the old
        worker is still blocked in client.prompt. After the grace period the
        client is stopped (rejecting pending RPCs and killing the child), and
        the lock is released only once the worker has exited."""
        import doubao_gw.acp_chat as acp_chat_mod
        from doubao_gw.gateway import _AcpResponseStream

        client = MagicMock(spec=AcpClient)
        client.load_session_map.return_value = {}
        client.new_session.return_value = {"sessionId": "sess-1"}
        client.set_config_option.return_value = {}
        listeners: list = []
        cancelled = threading.Event()
        stop_called = threading.Event()
        prompt_exited = threading.Event()

        def prompt(sid, text, timeout=None):
            for fn in list(listeners):
                fn({"sessionId": sid, "update": {
                    "sessionUpdate": "tool_call", "toolCallId": "c1",
                    "title": "Bash", "status": "in_progress",
                }})
            # Ignores cancel; only stop()/process teardown rejects the RPC.
            stop_called.wait(5)
            prompt_exited.set()
            return {"stopReason": "cancelled"}

        client.prompt.side_effect = prompt
        client.cancel.side_effect = lambda sid: cancelled.set()
        client.stop.side_effect = lambda: stop_called.set()
        client.on_update.side_effect = lambda fn: (
            listeners.append(fn), lambda: listeners.remove(fn) if fn in listeners else None)[1]
        client.on_activity.side_effect = lambda fn: (lambda: None)

        manager = AcpChatSession(client)
        gen = acp_chat_mod.stream_acp_parts(
            manager, cwd="/tmp", preset=make_preset(), prompt_text="run",
            effort=5, idle_ms=60000,
        )
        meta = next(gen)
        step = next(gen)
        ps = _AcpResponseStream([meta, step], gen)
        next(ps)
        next(ps)
        with patch.object(acp_chat_mod, "CANCEL_GRACE_SECONDS", 0.05):
            ps.close()

        self.assertTrue(cancelled.is_set())
        self.assertTrue(stop_called.is_set())
        client.stop.assert_called_once()
        self.assertTrue(prompt_exited.is_set())
        lock = manager.acquire("/tmp", "wk-1")
        self.assertTrue(lock.acquire(blocking=False))
        lock.release()

    def test_cancelled_turn_ignoring_cancel_detaches_only_its_session(self):
        """CodeRabbit round 18: session A ignoring cancel past the grace
        period must not stop the shared CLI while session B is mid-turn on a
        different cwd|model lock — B must complete normally."""
        import doubao_gw.acp_chat as acp_chat_mod
        from doubao_gw.gateway import _AcpResponseStream

        client = MagicMock(spec=AcpClient)
        client.load_session_map.return_value = {}
        client.new_session.side_effect = lambda cwd: {"sessionId": "sess-B" if cwd.endswith("b") else "sess-A"}
        client.set_config_option.return_value = {}
        listeners: list = []
        a_aborted = threading.Event()
        b_started = threading.Event()
        b_release = threading.Event()

        def prompt(sid, text, timeout=None):
            for fn in list(listeners):
                fn({"sessionId": sid, "update": {
                    "sessionUpdate": "tool_call", "toolCallId": f"c-{sid}",
                    "title": "Bash", "status": "in_progress",
                }})
            if sid == "sess-A":
                # Ignores session/cancel; only abort_session rejects its RPC.
                a_aborted.wait(5)
                raise AcpError("detached", "acp_cancelled", 499)
            b_started.set()
            b_release.wait(5)
            for fn in list(listeners):
                fn({"sessionId": sid, "update": {
                    "sessionUpdate": "agent_message_chunk", "content": {"text": "B-OK"},
                }})
            return {"stopReason": "end_turn"}

        def on_update(fn):
            listeners.append(fn)
            return lambda: listeners.remove(fn) if fn in listeners else None

        def abort_session(sid):
            if sid == "sess-A":
                a_aborted.set()
            return 1

        client.prompt.side_effect = prompt
        client.cancel.side_effect = lambda sid: None
        client.abort_session.side_effect = abort_session
        client.on_update.side_effect = on_update
        client.on_activity.side_effect = lambda fn: (lambda: None)

        manager = AcpChatSession(client)
        preset = make_preset()
        b_parts: list = []
        b_errors: list = []

        def run_b():
            try:
                b_parts.extend(acp_chat_mod.stream_acp_parts(
                    manager, cwd="/tmp/b", preset=preset, prompt_text="second",
                    effort=5, idle_ms=60000,
                ))
            except Exception as exc:
                b_errors.append(exc)

        thread_b = threading.Thread(target=run_b)
        thread_b.start()
        self.assertTrue(b_started.wait(3))

        gen_a = acp_chat_mod.stream_acp_parts(
            manager, cwd="/tmp/a", preset=preset, prompt_text="first",
            effort=5, idle_ms=60000,
        )
        meta_a = next(gen_a)
        step_a = next(gen_a)
        self.assertEqual(meta_a[1]["conversation_id"], "sess-A")
        self.assertEqual(step_a[0], "steps")
        ps = _AcpResponseStream([meta_a, step_a], gen_a)
        next(ps)
        next(ps)
        with patch.object(acp_chat_mod, "CANCEL_GRACE_SECONDS", 0.05):
            ps.close()

        client.abort_session.assert_called_with("sess-A")
        client.stop.assert_not_called()
        self.assertNotIn("/tmp/a|wk-1", manager.sessions)
        b_release.set()
        thread_b.join(5)
        self.assertFalse(thread_b.is_alive())
        self.assertEqual(b_errors, [])
        delivered = "".join(p[1] for p in b_parts if p[0] == "content")
        self.assertEqual(delivered, "B-OK")
        lock = manager.acquire("/tmp/a", "wk-1")
        self.assertTrue(lock.acquire(blocking=False))
        lock.release()


class TestAcpClientAbortSession(unittest.TestCase):
    def test_abort_session_rejects_only_that_sessions_pending_rpc(self):
        """AcpClient.abort_session pops only the target session's pending
        request (so its worker exits), marks it aborted for late updates and
        keeps other sessions' pending RPCs and open sessions intact."""
        client = object.__new__(AcpClient)
        client.lock = threading.RLock()
        client._aborted_sessions = set()
        client.open_sessions = {"sess-A", "sess-B"}
        rejected: list = []
        ev_a = threading.Event()
        ev_b = threading.Event()
        client.pending = {
            1: {"session_id": "sess-A", "timer": None,
                "reject": lambda e: (rejected.append(("A", e)), ev_a.set())},
            2: {"session_id": "sess-B", "timer": None,
                "reject": lambda e: (rejected.append(("B", e)), ev_b.set())},
        }
        count = client.abort_session("sess-A")
        self.assertEqual(count, 1)
        self.assertTrue(ev_a.is_set())
        self.assertFalse(ev_b.is_set())
        self.assertEqual([r[0] for r in rejected], ["A"])
        self.assertEqual(rejected[0][1].code, "acp_cancelled")
        self.assertEqual(client.pending.keys(), {2})
        self.assertIn("sess-A", client._aborted_sessions)
        self.assertNotIn("sess-A", client.open_sessions)
        self.assertIn("sess-B", client.open_sessions)
        # Late updates from the detached session are dropped, not broadcast.
        seen: list = []
        client.update_listeners = {lambda params: seen.append(params)}
        client._activity = lambda sid=None: None
        client._dispatch({"jsonrpc": "2.0", "method": "session/update",
                          "params": {"sessionId": "sess-A", "update": {}}})
        client._dispatch({"jsonrpc": "2.0", "method": "session/update",
                          "params": {"sessionId": "sess-B", "update": {}}})
        self.assertEqual([p["sessionId"] for p in seen], ["sess-B"])

    def test_aborted_session_server_requests_are_rejected(self):
        """CodeRabbit round 20: permission / fs requests from an aborted
        session must not reach _serve_request; other sessions continue."""
        client = object.__new__(AcpClient)
        client.lock = threading.RLock()
        client._aborted_sessions = {"sess-A"}
        client.open_sessions = {"sess-B"}
        sent: list[dict] = []
        client._send = sent.append
        served: list[tuple] = []
        client._serve_request = lambda method, params: (served.append((method, params)), {"ok": True})[1]
        client._activity = lambda sid=None: None
        for rid, method, params in [
            (1, "session/request_permission", {"sessionId": "sess-A"}),
            (2, "fs/write_text_file", {"sessionId": "sess-A", "path": "x", "content": "y"}),
        ]:
            client._dispatch({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        self.assertEqual(served, [])
        self.assertEqual(len(sent), 2)
        for message in sent:
            self.assertIn("error", message)
            self.assertEqual(message["error"]["code"], -32000)
        client._dispatch({"jsonrpc": "2.0", "id": 3, "method": "session/request_permission",
                          "params": {"sessionId": "sess-B"}})
        self.assertEqual(served, [("session/request_permission", {"sessionId": "sess-B"})])
        self.assertEqual(sent[-1]["id"], 3)
        self.assertEqual(sent[-1]["result"], {"ok": True})

    def test_abort_waits_for_request_gate_and_never_misses_registration(self):
        """CodeRabbit round 21: abort_session() must not slip between the
        request's abort check/pending registration and the stdin send. A
        paused Timer inside the gate keeps the request between registration
        and send while abort tries to run; abort must wait for the gate, then
        reject the registered request instead of marking an orphaned one."""
        client = object.__new__(AcpClient)
        client.lock = threading.RLock()
        client._request_gate = threading.Lock()
        client._aborted_sessions = set()
        client.open_sessions = {"sess-A"}
        client.pending = {}
        client.next_id = 1
        client.child = MagicMock()
        client.child.stdin.closed = False
        client.touch = lambda: None
        client._activity = lambda sid=None: None
        sent: list[dict] = []
        client._send = lambda obj: (sent.append(obj), True)[1]
        timer_started = threading.Event()
        timer_release = threading.Event()

        class PausedTimer:
            def __init__(self, timeout, fn):
                self.daemon = False
                self.cancelled = False

            def start(self):
                timer_started.set()
                timer_release.wait(5)

            def cancel(self):
                self.cancelled = True

        request_errors: list[Exception] = []

        def run_request():
            try:
                client.request("session/prompt", {"sessionId": "sess-A"}, timeout=30)
            except Exception as exc:  # noqa: BLE001 - recorded for assertion
                request_errors.append(exc)

        abort_done = threading.Event()

        def run_abort():
            client.abort_session("sess-A")
            abort_done.set()

        with patch("doubao_gw.acp.threading.Timer", PausedTimer):
            req_thread = threading.Thread(target=run_request)
            req_thread.start()
            self.assertTrue(timer_started.wait(5))
            abort_thread = threading.Thread(target=run_abort)
            abort_thread.start()
            time.sleep(0.05)
            # The gate is still held between registration and send, so abort
            # cannot complete and miss this request.
            self.assertFalse(abort_done.is_set())
            timer_release.set()
            req_thread.join(5)
            abort_thread.join(5)
        self.assertFalse(req_thread.is_alive())
        self.assertFalse(abort_thread.is_alive())
        self.assertTrue(abort_done.is_set())
        self.assertEqual(len(sent), 1)
        self.assertEqual(len(request_errors), 1)
        self.assertIsInstance(request_errors[0], AcpError)
        self.assertEqual(request_errors[0].code, "acp_cancelled")

    def test_abort_skips_cleanup_when_gate_stays_busy(self):
        """CodeRabbit round 29: GATE > SEND bounds ONE send, but several queued
        requests can occupy the gate serially longer than a single wait. An
        ungated cleanup would mark the session aborted while its send is still
        in flight — the stale prompt would still reach the CLI after the caller
        was told acp_cancelled. When the gate cannot be acquired, abort_session
        must report failure (-1) WITHOUT any cleanup: no pending rejection, no
        aborted marking, no session unregistration."""
        client = object.__new__(AcpClient)
        client.lock = threading.RLock()
        client._aborted_sessions = set()
        client.open_sessions = {"sess-A"}
        client.pending = {}
        client.next_id = 1
        client.logger = lambda msg: None
        # Hold the gate for the whole abort attempt; patch the abort budget
        # short so the six acquire attempts finish fast.
        held = threading.Lock()
        held.acquire()
        client._request_gate = held
        import doubao_gw.acp as acp_mod
        try:
            with patch.object(acp_mod, "ACP_GATE_TIMEOUT_SECONDS", 0.05):
                outcome = client.abort_session("sess-A")
        finally:
            held.release()
        self.assertEqual(outcome, -1)
        self.assertEqual(client._aborted_sessions, set())
        self.assertEqual(client.open_sessions, {"sess-A"})
        self.assertEqual(client.pending, {})

    def test_bounded_send_releases_gate_when_cli_stops_reading(self):
        """CodeRabbit round 23: a hung CLI (stdin write blocks forever) must not
        hold the request gate indefinitely. The bounded send times out, request()
        fails cleanly with acp_unavailable, and the gate is released so
        abort_session() and other sessions can still proceed."""
        client = object.__new__(AcpClient)
        client.lock = threading.RLock()
        client._request_gate = threading.Lock()
        client._aborted_sessions = set()
        client.open_sessions = set()
        client.pending = {}
        client.next_id = 1
        client.logger = lambda msg: None
        client.touch = lambda: None
        client._activity = lambda sid=None: None
        # stdin whose write blocks until released — the CLI stopped reading.
        block = threading.Event()
        stdin = MagicMock()
        stdin.closed = False
        stdin.write.side_effect = lambda _data: block.wait(10)
        stdin.flush.side_effect = lambda: None
        client.child = MagicMock()
        client.child.stdin = stdin
        # CodeRabbit round 24: a send timeout terminates the hung CLI so the
        # abandoned writer thread cannot deliver the stale request after the
        # CLI recovers. Mock stop() and assert it ran.
        client.stop = MagicMock()
        # Short send bound so the test does not wait the 15s default.
        with patch("doubao_gw.acp.ACP_SEND_TIMEOUT_SECONDS", 0.2):
            started = time.monotonic()
            with self.assertRaises(AcpError) as ctx:
                client.request("session/prompt", {"sessionId": "sess-A"}, timeout=30)
            elapsed = time.monotonic() - started
        self.assertEqual(ctx.exception.code, "acp_unavailable")
        # Bounded: failed near the send bound, not the 30s RPC timeout.
        self.assertLess(elapsed, 5.0)
        client.stop.assert_called_once()
        # The pending entry was cleaned up and the gate released.
        self.assertEqual(client.pending, {})
        block.set()  # let the abandoned writer thread finish
        self.assertTrue(client._request_gate.acquire(timeout=1.0))
        client._request_gate.release()
        # abort_session() can now run and rejects nothing (no pending) cleanly.
        self.assertEqual(client.abort_session("sess-A"), 0)


class TestEnvSecondsBounds(unittest.TestCase):
    def test_rejects_non_finite_and_over_bound_values(self):
        """CodeRabbit round 24: `inf` / `1e100` / nan / negative / garbage env
        values fall back to the default instead of reaching Lock.acquire, which
        raises OverflowError above threading.TIMEOUT_MAX."""
        from doubao_gw.acp import _env_seconds
        for raw in ("inf", "1e100", "nan", "-5", "abc", "", "0"):
            self.assertEqual(_env_seconds("DOUBAO_ACP_SEND_TIMEOUT_SECONDS", 15.0,
                                          {"DOUBAO_ACP_SEND_TIMEOUT_SECONDS": raw}), 15.0, raw)
        self.assertEqual(_env_seconds("DOUBAO_ACP_SEND_TIMEOUT_SECONDS", 15.0,
                                      {"DOUBAO_ACP_SEND_TIMEOUT_SECONDS": "7.5"}), 7.5)
        self.assertEqual(_env_seconds("DOUBAO_ACP_SEND_TIMEOUT_SECONDS", 15.0,
                                      {"DOUBAO_ACP_SEND_TIMEOUT_SECONDS": str(threading.TIMEOUT_MAX * 2)}), 15.0)

    def test_resolve_budgets_clamps_gate_above_send(self):
        """CodeRabbit round 28: an operator-set GATE budget BELOW the SEND
        budget is clamped up. With GATE=0.1 and SEND=3, abort_session()'s
        bounded gate acquisition would time out while a request's send is still
        in flight and its lock-only cleanup would report acp_cancelled even
        though the blocked send later delivers the stale prompt — breaking the
        atomic-abort guarantee. CodeRabbit round 29: the pure resolver is
        tested directly — a module reload would recreate AcpError and break
        every isinstance() binding held by acp_chat.py."""
        from doubao_gw.acp import resolve_acp_budgets
        send, gate = resolve_acp_budgets({
            "DOUBAO_ACP_SEND_TIMEOUT_SECONDS": "3.0",
            "DOUBAO_ACP_GATE_TIMEOUT_SECONDS": "0.1",
        })
        self.assertAlmostEqual(send, 3.0)
        self.assertGreaterEqual(gate, send + 1.0)

    def test_resolve_budgets_reserves_gate_margin_below_timeout_max(self):
        """CodeRabbit round 29: SEND at threading.TIMEOUT_MAX would push GATE to
        TIMEOUT_MAX + 1 and make every Lock.acquire raise OverflowError. The
        send budget falls back to its default when the two bounds cannot both
        be satisfied, and GATE stays within Lock.acquire's hard bound."""
        from doubao_gw.acp import resolve_acp_budgets
        send, gate = resolve_acp_budgets({
            "DOUBAO_ACP_SEND_TIMEOUT_SECONDS": str(threading.TIMEOUT_MAX),
        })
        self.assertAlmostEqual(send, 15.0)
        self.assertGreaterEqual(gate, send + 1.0)
        self.assertLessEqual(gate, threading.TIMEOUT_MAX)


def stream_sync(manager, preset, text, effort=5, updates=None):
    """Synchronous helper: fire the update listeners before prompt returns."""
    import doubao_gw.acp_chat as mod
    default_updates = [
        {"sessionId": "sess-1", "update": {"sessionUpdate": "agent_thought_chunk", "content": {"text": "thinking "}}},
        {"sessionId": "sess-1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "Hello "}}},
        {"sessionId": "sess-1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "world"}}},
    ]
    original_prompt = manager.client.prompt
    def prompt_with_updates(sid, txt, timeout=None):
        for fn in manager.client._captured["update"]:
            for u in (default_updates if updates is None else updates):
                fn(u)
        return original_prompt(sid, txt, timeout=timeout)
    manager.client.prompt = prompt_with_updates
    return mod.stream_acp_parts(manager, cwd="/tmp", preset=preset, prompt_text=text, effort=effort, idle_ms=60000)


class TestStepDelivery(unittest.TestCase):
    """Tool/plan step lines are their own lines: padded onto a fresh line
    after a thought chunk that does not end with a newline, and delivered as
    a distinct "steps" part kind so the gateway keeps them out of the
    empty-reply accounting (CodeRabbit full-review round 10 + PR #33)."""

    def _make_manager(self):
        client = MagicMock(spec=AcpClient)
        client.load_session_map.return_value = {}
        client.new_session.return_value = {"sessionId": "sess-1"}
        client.set_config_option.return_value = {}
        client.prompt.return_value = {"stopReason": "end_turn"}
        captured_listeners = {"update": [], "activity": []}
        client.on_update.side_effect = lambda fn: (captured_listeners["update"].append(fn), lambda: None)[1]
        client.on_activity.side_effect = lambda fn: (captured_listeners["activity"].append(fn), lambda: None)[1]
        client._captured = captured_listeners
        return AcpChatSession(client), client

    def test_step_padded_after_thought_without_trailing_newline(self):
        manager, _ = self._make_manager()
        updates = [
            {"sessionId": "sess-1", "update": {"sessionUpdate": "agent_thought_chunk", "content": {"text": "先检查配置。"}}},
            {"sessionId": "sess-1", "update": {"sessionUpdate": "tool_call", "toolCallId": "c1", "title": "Bash", "status": "in_progress"}},
        ]
        parts = list(stream_sync(manager, make_preset(), "hello", updates=updates))
        steps = [p[1] for p in parts if p[0] == "steps"]
        self.assertEqual(steps, ["\n🔧 工具执行中：Bash\n"])
        # Steps must NOT leak into the thought/reasoning accounting.
        self.assertEqual("".join(p[1] for p in parts if p[0] == "reasoning"), "先检查配置。")

    def test_plan_updates_use_a_distinct_part_kind(self):
        """CodeRabbit round 27: a PLAN update is display-only progress, NOT a
        tool side effect. It is forwarded with its own `plan_steps` part kind so
        the gateway's truncated marker (which keys off tool `steps` alone) does
        not treat a plan-only turn as one whose tool already ran — that turn
        must stay safely retryable after a failure."""
        manager, _ = self._make_manager()
        updates = [
            {"sessionId": "sess-1", "update": {"sessionUpdate": "plan", "entries": [{"content": "第一步", "status": "completed"}]}},
            {"sessionId": "sess-1", "update": {"sessionUpdate": "tool_call", "toolCallId": "c1", "title": "Bash", "status": "in_progress"}},
        ]
        parts = list(stream_sync(manager, make_preset(), "hello", updates=updates))
        plan_steps = [p[1] for p in parts if p[0] == "plan_steps"]
        steps = [p[1] for p in parts if p[0] == "steps"]
        self.assertEqual(len(plan_steps), 1)
        self.assertIn("📋 计划更新", plan_steps[0])
        self.assertEqual(len(steps), 1)
        self.assertIn("🔧", steps[0])

    def test_step_not_double_padded_after_newline_terminated_thought(self):
        manager, _ = self._make_manager()
        updates = [
            {"sessionId": "sess-1", "update": {"sessionUpdate": "agent_thought_chunk", "content": {"text": "先检查配置。\n"}}},
            {"sessionId": "sess-1", "update": {"sessionUpdate": "tool_call", "toolCallId": "c1", "title": "Bash", "status": "in_progress"}},
        ]
        parts = list(stream_sync(manager, make_preset(), "hello", updates=updates))
        steps = [p[1] for p in parts if p[0] == "steps"]
        self.assertEqual(steps, ["🔧 工具执行中：Bash\n"])

    def test_content_chunk_does_not_move_the_step_newline_state(self):
        """Content belongs to the `content` channel, never to
        reasoning_content: an answer chunk ending with a newline between a
        thought and a step must NOT suppress the step's padding — the
        reasoning channel would otherwise join "思考" and "🔧 ..." onto one
        line (CodeRabbit full-review round 12)."""
        manager, _ = self._make_manager()
        updates = [
            {"sessionId": "sess-1", "update": {"sessionUpdate": "agent_thought_chunk", "content": {"text": "思考"}}},
            {"sessionId": "sess-1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "答复\n"}}},
            {"sessionId": "sess-1", "update": {"sessionUpdate": "tool_call", "toolCallId": "c1", "title": "Bash", "status": "in_progress"}},
        ]
        parts = list(stream_sync(manager, make_preset(), "hello", updates=updates))
        steps = [p[1] for p in parts if p[0] == "steps"]
        self.assertEqual(steps, ["\n🔧 工具执行中：Bash\n"])
        content = "".join(p[1] for p in parts if p[0] == "content")
        self.assertEqual(content, "答复\n")


class TestStepFormatter(unittest.TestCase):
    """Tool/plan updates become reasoning lines (mirrors the plugin's
    createAcpStepFormatter): visible progress during a long agent run, and
    each line renews the idle watchdog."""

    def test_tool_states_remember_name_and_dedupe(self):
        fmt = create_step_formatter()
        self.assertEqual(
            fmt({"sessionUpdate": "tool_call", "toolCallId": "c1", "title": "Bash", "status": "in_progress"}),
            "🔧 工具执行中：Bash\n",
        )
        # Status-only update still knows the name from the first update.
        self.assertEqual(
            fmt({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed"}),
            "✅ 工具完成：Bash\n",
        )
        self.assertEqual(
            fmt({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "failed"}),
            "❌ 工具失败：Bash\n",
        )
        # Repeated state emits nothing.
        self.assertIsNone(fmt({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "failed"}))

    def test_omitted_status_keeps_last_state(self):
        fmt = create_step_formatter()
        self.assertEqual(
            fmt({"sessionUpdate": "tool_call", "toolCallId": "c1", "title": "Bash", "status": "in_progress"}),
            "🔧 工具执行中：Bash\n",
        )
        self.assertEqual(
            fmt({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed"}),
            "✅ 工具完成：Bash\n",
        )
        # A rawOutput patch without status must NOT resurrect in_progress.
        self.assertIsNone(fmt({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "rawOutput": "done"}))
        # CodeRabbit round 27: ACP v1 lets the FIRST tool_call omit `status`
        # (default pending), so a first call with no status shows a waiting step.
        self.assertEqual(
            fmt({"sessionUpdate": "tool_call", "toolCallId": "c2", "title": "Read"}),
            "⏳ 工具等待执行：Read\n",
        )
        # A tool_call_update with no prior state has nothing to keep — the
        # pending default applies to the FIRST tool_call only.
        self.assertIsNone(fmt({"sessionUpdate": "tool_call_update", "toolCallId": "c3", "title": "Write"}))

    def test_pending_is_distinct_from_in_progress(self):
        fmt = create_step_formatter()
        # ACP v1 `pending` means the call has not started executing yet.
        self.assertEqual(
            fmt({"sessionUpdate": "tool_call", "toolCallId": "c1", "title": "Bash", "status": "pending"}),
            "⏳ 工具等待执行：Bash\n",
        )
        self.assertEqual(
            fmt({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "in_progress"}),
            "🔧 工具执行中：Bash\n",
        )
        self.assertIsNone(fmt({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "in_progress"}))

    def test_kind_fallback_and_unknown_calls(self):
        fmt = create_step_formatter()
        self.assertEqual(
            fmt({"sessionUpdate": "tool_call", "toolCallId": "c2", "kind": "execute", "status": "in_progress"}),
            "🔧 工具执行中：execute\n",
        )
        self.assertIsNone(fmt({"sessionUpdate": "tool_call_update", "toolCallId": "ghost", "status": "completed"}))
        self.assertIsNone(fmt({"sessionUpdate": "agent_message_chunk"}))
        self.assertIsNone(fmt({}))

    def test_plan_entries_capped(self):
        fmt = create_step_formatter()
        plan = fmt({"sessionUpdate": "plan", "entries": [
            {"content": "第一步", "status": "completed"},
            {"content": "第二步", "status": "in_progress"},
        ]})
        self.assertIsNotNone(plan)
        self.assertIn("📋 计划更新（2 项）", plan)
        self.assertIn("- [x] 第一步", plan)
        self.assertIn("- [ ] 第二步", plan)
        many = fmt({"sessionUpdate": "plan", "entries": [
            {"content": f"项{i}", "status": "pending"} for i in range(10)
        ]})
        self.assertIn("…等共 10 项", many)
        # Exactly the first eight entries render: removing entries[:8] must
        # fail this test, not slip through the total-count hint alone.
        checkbox_lines = [line for line in many.split("\n") if line.startswith("- [")]
        self.assertEqual(len(checkbox_lines), 8)
        self.assertIn("项7", many)
        self.assertNotIn("项8", many)
        self.assertNotIn("项9", many)
        self.assertIsNone(fmt({"sessionUpdate": "plan", "entries": []}))


if __name__ == "__main__":
    unittest.main()
