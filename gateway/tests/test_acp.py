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
        # An update before any status arrives has nothing to show yet.
        self.assertIsNone(fmt({"sessionUpdate": "tool_call", "toolCallId": "c2", "title": "Read"}))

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
