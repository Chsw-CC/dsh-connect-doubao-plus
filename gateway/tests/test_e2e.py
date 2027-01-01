"""Offline end-to-end tests for doubao_gw: fake Doubao upstream + real loopback gateway."""
from __future__ import annotations

import http.client
import io
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import MagicMock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from tests.fake_doubao import FakeDoubao  # noqa: E402
from doubao_gw.accounts import AccountPoolError, fmt_amount, parse_amount  # noqa: E402
from doubao_gw.config import DEFAULT_CONFIG, save_config, validate_config, ConfigError  # noqa: E402
from doubao_gw.gateway import GatewayHandler, GatewayState, _SseWriter  # noqa: E402
from doubao_gw.identity import build_desktop_query, default_desktop_ua, make_identity, write_env_file  # noqa: E402
from doubao_gw.protocol import StreamError, build_chat_body, flatten_messages  # noqa: E402
from doubao_gw.transport import DoubaoTransport  # noqa: E402


def http_json(method, url, headers=None, body=None, timeout=30):
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    h = dict(headers or {})
    if body is not None:
        h.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return r.status, dict(r.headers), (json.loads(raw) if raw else None), raw
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            obj = json.loads(raw)
        except Exception:
            obj = None
        return e.code, dict(e.headers), obj, raw


def http_sse(host, port, path, headers, body, timeout=30):
    conn = http.client.HTTPConnection(host, port, timeout=timeout)
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    conn.request("POST", path, body=data, headers=headers)
    resp = conn.getresponse()
    raw = resp.read().decode("utf-8", "replace")
    conn.close()
    frames = []
    for block in raw.split("\n\n"):
        for line in block.splitlines():
            if line.startswith("data:"):
                frames.append(line[5:].strip())
    chunks, done, error = [], False, None
    for f in frames:
        if f == "[DONE]":
            done = True
            continue
        try:
            obj = json.loads(f)
        except Exception:
            continue
        if "error" in obj and "choices" not in obj:
            error = obj["error"]
        else:
            chunks.append(obj)
    return resp.status, dict(resp.getheaders()), chunks, done, error


class DoubaoGatewayE2E(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="doubao-gw-test-")
        os.environ["DOUBAO_GW_DATA"] = cls.tmp
        os.environ["DOUBAO_GW_ENV"] = os.path.join(cls.tmp, ".env")
        cls.fake = FakeDoubao().start()
        dev_id = "318234001179468"
        query = build_desktop_query({"device_id": dev_id, "web_id": "7717672054145353231", "tea_uuid": dev_id})
        cls.ua = default_desktop_ua("2.41.12")
        write_env_file({
            "DOUBAO_COOKIE": "sessionid=good-cookie-1; ttwid=tw-1",
            "DOUBAO_UA": cls.ua,
            "DOUBAO_QUERY": query,
            "DOUBAO_DEVICE_ID": dev_id,
            "DOUBAO_WEB_ID": "7717672054145353231",
            "DOUBAO_TEA_UUID": dev_id,
            "DOUBAO_IDENTITY_SOURCE": "test-env",
        })
        cfg = json.loads(json.dumps(DEFAULT_CONFIG))
        cfg["server"]["port"] = 0
        cfg["upstream"].update({"base_url": cls.fake.url, "http_version": 1, "impersonate": "chrome146", "fallback_mode": "auto"})
        save_config(cfg)
        cls.state = GatewayState()
        from http.server import ThreadingHTTPServer
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), GatewayHandler)
        cls.httpd.daemon_threads = True
        cls.httpd.state = cls.state
        cls.port = cls.httpd.server_address[1]
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        cls.thread.start()
        cls.full = cls.state.keys.create("e2e", ["models:read", "chat:write"])
        cls.readonly = cls.state.keys.create("e2e-ro", ["models:read"])
        cls.auth = {"Authorization": "Bearer " + cls.full["token"]}
        cls.admin = {"Authorization": "Bearer " + cls.state.admin_token}

    @classmethod
    def tearDownClass(cls):
        try:
            cls.httpd.shutdown()
            cls.httpd.server_close()
        except Exception:
            pass
        cls.fake.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        # no cooldowns / clean bindings leak across tests
        for a in self.state.pool.accounts:
            a.cooldown_until = 0
            a.cooldown_kind = None
            a.last_error = None
        self.state.pool.bindings = {}
        self.state.pool.cursor = 0

    def chat(self, body, session=None, key=None):
        headers = {"Content-Type": "application/json", "Authorization": "Bearer " + (key or self.full["token"])}
        if session:
            headers["x-session-id"] = session
        return http_json("POST", self.base + "/v1/chat/completions", headers, body)

    def last_main(self, marker):
        with self.fake.lock:
            for rec in reversed(self.fake.requests):
                if rec["path"] == "/chat/completion" and marker in json.dumps(rec["body"], ensure_ascii=False):
                    return rec
        self.fail(f"no main request containing {marker}")

    def legacy_requests(self, marker=""):
        with self.fake.lock:
            return [r for r in self.fake.requests if r["path"] == "/samantha/chat/completion" and marker in json.dumps(r["body"], ensure_ascii=False)]

    # ------------------------------------------------------------------ tests
    def test_01_health_and_models(self):
        st, _, obj, _ = http_json("GET", self.base + "/healthz")
        self.assertEqual(st, 200)
        self.assertTrue(obj["ok"]); self.assertTrue(obj["loopback_only"]); self.assertTrue(obj["identity"]["ok"])
        self.assertEqual(obj["catalog"]["count"], 5); self.assertEqual(obj["catalog"]["work_count"], 3)
        st, _, obj, _ = http_json("GET", self.base + "/v1/models")
        self.assertEqual(st, 401); self.assertEqual(obj["error"]["code"], "invalid_api_key")
        st, _, obj, _ = http_json("GET", self.base + "/v1/models", {"Authorization": "Bearer " + self.readonly["token"]})
        self.assertEqual(st, 200)
        ids = [m["id"] for m in obj["data"]]
        for expected in ("doubao-alpha", "doubao-glm-5.4", "doubao-2.1-lite", "doubao-fast", "doubao-expert", "claude-sonnet-4"):
            self.assertIn(expected, ids)
        alpha = next(m for m in obj["data"] if m["id"] == "doubao-alpha")
        self.assertEqual(alpha["mode"], "work"); self.assertEqual(alpha["mode_id"], "3"); self.assertEqual(alpha["agent_mode"], 1)
        self.assertEqual(alpha["menu_type"], "need_deep_think")
        fast = next(m for m in obj["data"] if m["id"] == "doubao-fast")
        self.assertEqual(fast["mode"], "chat"); self.assertEqual(fast["mode_id"], "1"); self.assertEqual(fast["menu_type"], "use_deep_think")
        self.assertEqual(fast["reasoning"]["default"], 3)

    def test_02_scope_and_validation(self):
        st, _, obj, _ = self.chat({"model": "doubao-alpha", "messages": [{"role": "user", "content": "x"}]}, key=self.readonly["token"])
        self.assertEqual(st, 403); self.assertEqual(obj["error"]["code"], "insufficient_scope")
        st, _, obj, _ = self.chat({"model": "doubao-alpha", "messages": []})
        self.assertEqual(st, 400); self.assertEqual(obj["error"]["type"], "invalid_request_error")
        st, _, obj, _ = self.chat({"messages": [{"role": "user", "content": "x"}]})
        self.assertEqual(st, 400)
        st, _, obj, _ = self.chat({"model": "doubao-alpha", "n": 2, "messages": [{"role": "user", "content": "x"}]})
        self.assertEqual(st, 400)
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request("POST", "/v1/chat/completions", body=b"{oops", headers={"Content-Type": "application/json", **self.auth})
        r = conn.getresponse(); body = json.loads(r.read()); conn.close()
        self.assertEqual(r.status, 400); self.assertEqual(body["error"]["code"], "invalid_json")

    def test_03_work_mode_nonstream_and_wire_body(self):
        st, _, obj, raw = self.chat({"model": "doubao-alpha", "messages": [{"role": "user", "content": "hello-wire"}]})
        self.assertEqual(st, 200, raw)
        self.assertEqual(obj["object"], "chat.completion"); self.assertEqual(obj["model"], "doubao-alpha")
        msg = obj["choices"][0]["message"]
        self.assertEqual(msg["role"], "assistant"); self.assertEqual(msg["content"], "PONG")
        self.assertNotIn("reasoning_content", msg)  # placeholders (正在思考) are not reasoning output
        self.assertEqual(obj["choices"][0]["finish_reason"], "stop")
        self.assertEqual(obj["usage"]["total_tokens"], 15)
        self.assertEqual(obj["usage"]["completion_tokens_details"]["reasoning_tokens"], 2)
        rec = self.last_main("hello-wire")
        b = rec["body"]
        self.assertEqual(rec["headers"]["user-agent"], self.ua)
        self.assertIn("SamanthaDoubao/", rec["headers"]["user-agent"])
        self.assertEqual(rec["headers"]["referer"], "chrome://doubao-chat/")
        self.assertEqual(rec["headers"]["cookie"], "sessionid=good-cookie-1; ttwid=tw-1")
        self.assertIn("sec-ch-ua", rec["headers"])
        self.assertEqual(rec["query"]["device_id"], ["318234001179468"])
        self.assertEqual(rec["query"]["web_platform"], ["desktop"])
        self.assertTrue(rec["query"].get("web_tab_id"))
        self.assertEqual(b["option"]["agent_mode"], 1)
        self.assertEqual(b["option"]["need_deep_think"], 10001)
        self.assertEqual(b["option"]["conversation_mode"], 2)
        self.assertEqual(b["option"]["conversation_init_ext"], {"model_item_key": "wk-alpha", "reasoning_effort": "5", "mode_id": "3"})
        self.assertEqual(b["option"]["model_config"]["model_item_key"], "wk-alpha")
        self.assertEqual(b["option"]["model_config"]["reasoning_effort"], 5)
        self.assertEqual(b["option"]["model_config"]["model_extra_params"], {"input_token_limit": "256k"})
        self.assertEqual(b["option"]["aggregate_params"]["model_item_key"], "wk-alpha")
        self.assertEqual(b["option"]["aggregate_params"]["mode_id"], "3")
        self.assertEqual(b["option"]["aggregate_params"]["agent_mode"], "1")
        self.assertEqual(b["option"]["aggregate_params"]["reasoning_effort"], "5")
        self.assertEqual(b["option"]["aggregate_params"]["conversation_mode"], "2")
        self.assertEqual(b["ext"]["agent_mode"], "1"); self.assertEqual(b["ext"]["use_deep_think"], "10001")
        task = json.loads(b["ext"]["general_task_param"])
        self.assertEqual(task["runtime_type"], 2)
        self.assertEqual(b["option"]["general_task_param"], task)
        self.assertEqual(json.loads(task["task_input_json"])["text"], "hello-wire")
        self.assertEqual(b["client_meta"]["conversation_id"], "")
        self.assertTrue(b["client_meta"]["local_conversation_id"].startswith("local_"))
        self.assertEqual(b["client_meta"]["bot_id"], "7338286299411103781")
        blk = b["messages"][0]["content_block"][0]
        self.assertEqual(blk["block_type"], 10000); self.assertEqual(blk["content"]["text_block"]["text"], "hello-wire")
        self.assertNotIn("model_item_key", json.dumps(b.get("ext", {})))

    def test_04_stream_contract(self):
        headers = {"Content-Type": "application/json", **self.auth}
        st, hdrs, chunks, done, err = http_sse("127.0.0.1", self.port, "/v1/chat/completions", headers,
            {"model": "doubao-alpha", "stream": True, "stream_options": {"include_usage": True}, "messages": [{"role": "user", "content": "OPENING-marker"}]})
        self.assertEqual(st, 200); self.assertIn("text/event-stream", hdrs.get("Content-Type", ""))
        self.assertTrue(done); self.assertIsNone(err)
        self.assertTrue(all(c["object"] == "chat.completion.chunk" for c in chunks))
        first = chunks[0]
        self.assertEqual(first["choices"][0]["delta"].get("role"), "assistant")
        self.assertEqual(first["choices"][0]["delta"].get("content"), "PONG")
        content = "".join((c["choices"][0]["delta"].get("content") or "") for c in chunks if c.get("choices"))
        self.assertEqual(content, "PONG!")
        roles = [c for c in chunks if c.get("choices") and "role" in c["choices"][0]["delta"]]
        self.assertEqual(len(roles), 1, "role must appear only on the first content-bearing chunk")
        finishes = [c for c in chunks if c.get("choices") and c["choices"][0].get("finish_reason")]
        self.assertEqual(len(finishes), 1)
        fin = finishes[0]
        self.assertEqual(fin["choices"][0]["finish_reason"], "stop")
        self.assertEqual(fin["choices"][0]["delta"], {})
        usage_chunks = [c for c in chunks if c.get("usage")]
        self.assertEqual(len(usage_chunks), 1)
        self.assertEqual(usage_chunks[0]["choices"], [])
        self.assertEqual(usage_chunks[0]["usage"]["total_tokens"], 15)
        self.assertEqual(chunks.index(usage_chunks[0]), chunks.index(fin) + 1, "usage chunk must come right after the ending chunk")
        self.assertFalse(any("tool_calls" in json.dumps(c) for c in chunks), "must not emit empty tool_calls")
        self.assertFalse(any("reasoning_content" in json.dumps(c) for c in chunks), "placeholder 正在思考 must not become reasoning_content")

    def test_05_stream_without_usage_option(self):
        headers = {"Content-Type": "application/json", **self.auth}
        st, _, chunks, done, err = http_sse("127.0.0.1", self.port, "/v1/chat/completions", headers,
            {"model": "doubao-expert", "stream": True, "messages": [{"role": "user", "content": "no usage please"}]})
        self.assertEqual(st, 200); self.assertTrue(done)
        self.assertFalse(any(c.get("usage") for c in chunks))
        # CodeRabbit round 28: metadata frames (doubao_conversation_id) carry
        # `choices: []` — guard the comprehension before indexing choices[0].
        self.assertEqual(
            [c["choices"][0]["finish_reason"] for c in chunks
             if c.get("choices") and c["choices"][0].get("finish_reason")],
            ["stop"])

    def test_06_chat_mode_reasoning_stream_and_effort(self):
        headers = {"Content-Type": "application/json", **self.auth}
        st, _, chunks, done, err = http_sse("127.0.0.1", self.port, "/v1/chat/completions", headers,
            {"model": "doubao-expert", "stream": True, "reasoning_effort": "high", "messages": [{"role": "user", "content": "think-hard"}]})
        self.assertEqual(st, 200); self.assertTrue(done); self.assertIsNone(err)
        reasoning = "".join((c["choices"][0]["delta"].get("reasoning_content") or "") for c in chunks if c.get("choices"))
        self.assertEqual(reasoning, "Thinking... more.")
        content = "".join((c["choices"][0]["delta"].get("content") or "") for c in chunks if c.get("choices"))
        self.assertEqual(content, "PONG")
        b = self.last_main("think-hard")["body"]
        self.assertEqual(b["option"]["agent_mode"], 2)
        self.assertEqual(b["option"]["conversation_init_ext"]["mode_id"], "1")
        self.assertEqual(b["option"]["need_deep_think"], 3)
        self.assertEqual(b["ext"]["use_deep_think"], "3")
        self.assertEqual(b["option"]["model_config"]["reasoning_effort"], 5)
        self.assertEqual(b["option"]["aggregate_params"]["reasoning_effort"], "5")
        self.assertEqual(b["ext"]["general_task_param"], json.dumps({"server_do_compare": True}))
        self.assertNotIn("conversation_mode", b["option"])  # chat mode option has no conversation_mode
        # without reasoning_effort, chat preset keeps deep think off
        st, _, obj, _ = self.chat({"model": "doubao-expert", "messages": [{"role": "user", "content": "plain-chat"}]})
        self.assertEqual(st, 200)
        self.assertEqual(self.last_main("plain-chat")["body"]["option"]["need_deep_think"], 0)

    def test_07_reasoning_effort_mapping_and_override(self):
        cases = [("low", 3), ("medium", 4), ("high", 5), ("xhigh", 6), ("max", 7), ("4", 4), (3, 3)]
        for requested, expected in cases:
            marker = f"effort-{requested}"
            st, _, obj, raw = self.chat({"model": "doubao-glm-5.4", "reasoning_effort": requested, "messages": [{"role": "user", "content": marker}]})
            self.assertEqual(st, 200, raw)
            b = self.last_main(marker)["body"]
            # GLM 5.4 options in fake menu: 3 / 5 / 7 -> nearest (tie goes higher)
            want = expected
            if want == 4:
                want = 5
            if want == 6:
                want = 7
            self.assertEqual(b["option"]["model_config"]["reasoning_effort"], want, f"requested {requested}")
            self.assertEqual(b["option"]["conversation_init_ext"]["reasoning_effort"], str(want))
            self.assertEqual(b["option"]["aggregate_params"]["reasoning_effort"], str(want))

    def test_08_unknown_model_falls_back_to_doubao_fast(self):
        st, _, obj, raw = self.chat({"model": "totally-unknown-model-xyz", "messages": [{"role": "user", "content": "unknown-model"}]})
        self.assertEqual(st, 200, raw)
        self.assertEqual(obj["model"], "totally-unknown-model-xyz")
        b = self.last_main("unknown-model")["body"]
        self.assertEqual(b["option"]["model_config"]["model_item_key"], "0")
        self.assertEqual(b["option"]["agent_mode"], 2)
        self.assertEqual(b["option"]["conversation_init_ext"]["mode_id"], "1")

    def test_09_stateless_flatten_of_multi_turn_messages(self):
        messages = [
            {"role": "system", "content": "You are terse."},
            {"role": "user", "content": "第一问"},
            {"role": "assistant", "content": "第一答"},
            {"role": "user", "content": [{"type": "text", "text": "第二问"}]},
        ]
        st, _, obj, raw = self.chat({"model": "doubao-alpha", "messages": messages})
        self.assertEqual(st, 200, raw)
        rec = self.last_main("第二问")
        b = rec["body"]
        prompt = b["messages"][0]["content_block"][0]["content"]["text_block"]["text"]
        self.assertEqual(prompt, "[system]\nYou are terse.\n\n[user]\n第一问\n\n[assistant]\n第一答\n\n[user]\n第二问")
        self.assertEqual(len(b["messages"]), 1, "flattened into exactly one Doubao user message")
        self.assertEqual(b["client_meta"]["conversation_id"], "")

    def test_10_fallback_404_to_legacy(self):
        st, _, obj, raw = self.chat({"model": "doubao-alpha", "messages": [{"role": "user", "content": "FALLBACK_404 now"}]})
        self.assertEqual(st, 200, raw)
        self.assertEqual(obj["choices"][0]["message"]["content"], "LEGACY_OK")
        self.assertEqual(obj["choices"][0]["finish_reason"], "stop")
        legs = self.legacy_requests("FALLBACK_404 now")
        self.assertEqual(len(legs), 1)
        lb = legs[0]["body"]
        self.assertEqual(lb["messages"][0]["content_type"], 2001)
        self.assertIn("FALLBACK_404 now", json.loads(lb["messages"][0]["content"])["text"])
        self.assertIn("completion_option", lb)
        self.assertIsInstance(lb["completion_option"]["deep_think"], bool)
        self.assertEqual(lb["conversation_id"], "0")

    def test_11_fallback_non_sse_to_legacy(self):
        st, _, obj, raw = self.chat({"model": "doubao-alpha", "messages": [{"role": "user", "content": "NON_SSE now"}]})
        self.assertEqual(st, 200, raw)
        self.assertEqual(obj["choices"][0]["message"]["content"], "LEGACY_OK")
        self.assertEqual(len(self.legacy_requests("NON_SSE now")), 1)

    def test_11b_fallback_empty_stream_protocol_error(self):
        st, _, obj, raw = self.chat({"model": "doubao-alpha", "messages": [{"role": "user", "content": "EMPTY_STREAM now"}]})
        self.assertEqual(st, 200, raw)
        self.assertEqual(obj["choices"][0]["message"]["content"], "LEGACY_OK")
        self.assertEqual(len(self.legacy_requests("EMPTY_STREAM now")), 1)

    def test_11c_fallback_network_drop_to_legacy(self):
        st, _, obj, raw = self.chat({"model": "doubao-alpha", "messages": [{"role": "user", "content": "NETWORK_DROP now"}]})
        self.assertEqual(st, 200, raw)
        self.assertEqual(obj["choices"][0]["message"]["content"], "LEGACY_OK")
        self.assertEqual(len(self.legacy_requests("NETWORK_DROP now")), 1)

    def test_12_no_fallback_on_param_error(self):
        before = len(self.legacy_requests())
        st, _, obj, raw = self.chat({"model": "doubao-alpha", "messages": [{"role": "user", "content": "PARAM_400 now"}]})
        self.assertEqual(st, 400, raw)
        self.assertEqual(obj["error"]["code"], "upstream_invalid_param")
        self.assertEqual(len(self.legacy_requests()), before)

    def test_13_no_fallback_on_verify_and_tiered_cooldown(self):
        before = len(self.legacy_requests())
        st, _, obj, raw = self.chat({"model": "doubao-alpha", "messages": [{"role": "user", "content": "VERIFY_710022 now"}]})
        self.assertEqual(st, 403, raw)
        self.assertEqual(obj["error"]["code"], "upstream_verify_required")
        self.assertEqual(len(self.legacy_requests()), before)
        acc = self.state.pool.accounts[0]
        self.assertEqual(acc.cooldown_kind, "verify")
        self.assertGreater(acc.cooldown_until - time.time(), 1700)
        # all accounts cooling -> 429 with Retry-After
        st2, hdrs, obj2, _ = self.chat({"model": "doubao-alpha", "messages": [{"role": "user", "content": "after verify"}]})
        self.assertEqual(st2, 429)
        self.assertEqual(obj2["error"]["code"], "all_accounts_cooling")
        self.assertIn("Retry-After", hdrs)

    def test_14_no_fallback_on_auth_and_invalid_cooldown(self):
        before = len(self.legacy_requests())
        st, _, obj, raw = self.chat({"model": "doubao-alpha", "messages": [{"role": "user", "content": "AUTH_710012 now"}]})
        self.assertEqual(st, 502, raw)
        self.assertEqual(obj["error"]["code"], "upstream_auth_failed")
        self.assertEqual(len(self.legacy_requests()), before)
        acc = self.state.pool.accounts[0]
        self.assertEqual(acc.cooldown_kind, "auth")
        self.assertGreater(acc.cooldown_until - time.time(), 43000)

    def test_15_rate_limit_cooldown_3min_and_no_fallback(self):
        before = len(self.legacy_requests())
        st, _, obj, raw = self.chat({"model": "doubao-alpha", "messages": [{"role": "user", "content": "INBAND_QUOTA now"}]})
        self.assertEqual(st, 429, raw)
        self.assertEqual(obj["error"]["code"], "upstream_rate_limited")
        self.assertEqual(len(self.legacy_requests()), before)
        acc = self.state.pool.accounts[0]
        self.assertEqual(acc.cooldown_kind, "rate_limit")
        self.assertTrue(150 < acc.cooldown_until - time.time() <= 181)

    def test_16_attachments_rejected_and_never_fallback(self):
        before_main = len([r for r in self.fake.requests if r["path"] == "/chat/completion"])
        before_leg = len(self.legacy_requests())
        st, _, obj, raw = self.chat({"model": "doubao-alpha", "messages": [{"role": "user", "content": [
            {"type": "text", "text": "look"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}]}]})
        self.assertEqual(st, 400, raw)
        self.assertEqual(obj["error"]["code"], "attachments_not_supported")
        self.assertEqual(len([r for r in self.fake.requests if r["path"] == "/chat/completion"]), before_main)
        self.assertEqual(len(self.legacy_requests()), before_leg)

    def test_17_http_500_maps_502_and_no_fallback(self):
        before = len(self.legacy_requests())
        st, _, obj, raw = self.chat({"model": "doubao-alpha", "messages": [{"role": "user", "content": "SERVER_500 now"}]})
        self.assertEqual(st, 502, raw)
        self.assertEqual(obj["error"]["code"], "upstream_server_error")
        self.assertEqual(len(self.legacy_requests()), before)

    def test_18_session_binding_conflict_and_rotation(self):
        pool = self.state.pool
        good1 = pool.accounts[0]
        # add a second good account with a distinct cookie that the fake accepts
        ident2 = make_identity("sessionid=good-cookie-2; ttwid=tw-2", self.ua, good1.query, source="test")
        acc2 = pool.add_account(ident2, "second-good")
        # session binding: first choice binds, cooling the bound account makes the same session 409
        acc, newly = pool.choose("sess-abc")
        self.assertTrue(newly)
        pool.mark_failure(acc.id, "auth", "test")
        with self.assertRaises(AccountPoolError) as cm:
            pool.choose("sess-abc")
        self.assertEqual(cm.exception.status, 409)
        self.assertEqual(cm.exception.code, "session_account_conflict")
        # a request with a previously bound session whose account is cooling returns HTTP 409
        st, _, obj, _ = self.chat({"model": "doubao-fast", "messages": [{"role": "user", "content": "x"}]}, session="sess-abc")
        self.assertEqual(st, 409); self.assertEqual(obj["error"]["code"], "session_account_conflict")

        # rotation without session: a bad-cookie account first rotates to an eligible good one
        for a in pool.accounts:
            a.cooldown_until = 0; a.cooldown_kind = None
        pool.bindings = {}
        bad_ident = make_identity("sessionid=expired-cookie", self.ua, good1.query, source="test")
        bad = pool.add_account(bad_ident, "expired-one")
        pool.accounts = [bad, good1, acc2]
        pool.cursor = 0
        st, _, obj, raw = self.chat({"model": "doubao-alpha", "messages": [{"role": "user", "content": "rotate-account"}]})
        self.assertEqual(st, 200, raw)
        self.assertEqual(obj["choices"][0]["message"]["content"], "PONG")
        self.assertEqual(bad.cooldown_kind, "auth")
        # cleanup: remove the extra accounts for later tests
        pool.remove_account(bad.id)
        pool.remove_account(acc2.id)

    def test_19_network_error_no_rotation_and_not_a_silent_success(self):
        # stop nothing: simulate via a bogus base_url on a temporary standalone state
        tmp_state = self.state
        old = tmp_state.config["upstream"]["base_url"]
        tmp_state.config["upstream"]["base_url"] = "http://127.0.0.1:9"  # closed port -> network error, fallback to legacy also fails
        tmp_state.transport = DoubaoTransport("chrome146", 1)
        try:
            for a in tmp_state.pool.accounts:
                a.cooldown_until = 0
            tmp_state.pool.cursor = 0
            st, _, obj, raw = self.chat({"model": "doubao-alpha", "messages": [{"role": "user", "content": "net-fail"}]})
            self.assertIn(st, (502, 504), raw)
            self.assertIn(obj["error"]["code"], ("upstream_unreachable", "upstream_timeout"))
            # network errors do not cool the account down
            self.assertTrue(all(a.cooldown_until == 0 for a in self.state.pool.accounts))
        finally:
            tmp_state.config["upstream"]["base_url"] = old
            tmp_state.transport = DoubaoTransport("chrome146", 1)

    def test_20_quota_parsing_and_endpoint(self):
        self.assertEqual(parse_amount("9,000"), 9000)
        self.assertEqual(parse_amount("1,917"), 1917)
        self.assertIsNone(parse_amount(None)); self.assertIsNone(parse_amount(""))
        self.assertEqual(fmt_amount(None), "—"); self.assertEqual(fmt_amount(9000), "9,000")
        pool = self.state.pool
        acc = pool.accounts[0]
        q = pool.fetch_quota(acc, self.state.transport)
        self.assertTrue(q["ok"], q)
        self.assertEqual(q["remaining"], 1917)
        self.assertEqual(q["remaining_display"], "1,917")
        b0 = q["buckets"][0]
        self.assertEqual(b0["total"], 9000); self.assertEqual(b0["used"], 8557); self.assertEqual(b0["remaining"], 443)
        self.assertEqual(b0["total_display"], "9,000")
        b2 = q["buckets"][2]
        self.assertIsNone(b2["total"]); self.assertEqual(b2["total_display"], "—")
        self.assertIsNone(b2["remaining"]); self.assertEqual(b2["remaining_display"], "—")
        self.assertNotEqual(b2["total_display"], "0")

    def test_21_admin_api_and_persistence(self):
        st, _, obj, _ = http_json("GET", self.base + "/admin/api/overview")
        self.assertEqual(st, 401)
        html = urllib.request.urlopen(self.base + "/admin", timeout=5).read().decode("utf-8")
        self.assertIn("豆包本机 OpenAI 网关", html); self.assertIn("/v1/chat/completions", html)
        st, _, obj, _ = http_json("GET", self.base + "/admin/api/overview", self.admin)
        self.assertEqual(st, 200)
        self.assertTrue(obj["loopback_only"]); self.assertTrue(obj["identity"]["ok"])
        self.assertEqual(obj["catalog"]["count"], 5)
        self.assertNotIn("good-cookie-1", json.dumps(obj), "cookie value leaked in overview")
        # key lifecycle
        st, _, created, _ = http_json("POST", self.base + "/admin/api/keys", self.admin, {"label": "admin-made", "scopes": ["models:read"]})
        self.assertEqual(st, 201); self.assertTrue(created["token"].startswith("sk-doubao-"))
        st, _, listed, _ = http_json("GET", self.base + "/admin/api/keys", self.admin)
        self.assertNotIn(created["token"], json.dumps(listed), "plaintext key must never be listed")
        self.assertEqual(http_json("GET", self.base + "/v1/models", {"Authorization": "Bearer " + created["token"]})[0], 200)
        st, _, _, _ = http_json("DELETE", self.base + "/admin/api/keys/" + created["record"]["id"], self.admin)
        self.assertEqual(st, 200)
        self.assertEqual(http_json("GET", self.base + "/v1/models", {"Authorization": "Bearer " + created["token"]})[0], 401)
        st, _, obj, _ = http_json("POST", self.base + "/admin/api/keys", self.admin, {"label": "bad", "scopes": ["root:all"]})
        self.assertEqual(st, 400)
        # routing update: disable a model and add alias, then restore
        st, _, obj, raw = http_json("PUT", self.base + "/admin/api/routing", self.admin, {"routing": {"disabled_models": ["doubao-alpha"], "aliases": {"gpt-4o": "doubao-alpha"}}})
        self.assertEqual(st, 200, raw)
        st, _, models, _ = http_json("GET", self.base + "/v1/models", self.auth)
        ids = [m["id"] for m in models["data"]]
        self.assertNotIn("doubao-alpha", ids); self.assertNotIn("gpt-4o", ids)
        st, _, obj, _ = self.chat({"model": "doubao-alpha", "messages": [{"role": "user", "content": "x"}]})
        self.assertEqual(st, 404); self.assertEqual(obj["error"]["code"], "model_disabled")
        st, _, obj, _ = http_json("PUT", self.base + "/admin/api/routing", self.admin, {"routing": {"disabled_models": [], "aliases": {"gpt-4o": "doubao-alpha"}}})
        self.assertEqual(st, 200)
        self.assertEqual(self.chat({"model": "gpt-4o", "messages": [{"role": "user", "content": "alias-hit"}]})[0], 200)
        self.assertEqual(self.last_main("alias-hit")["body"]["option"]["model_config"]["model_item_key"], "wk-alpha")
        # invalid config rejected without wiping the stored one
        st, _, obj, _ = http_json("PUT", self.base + "/admin/api/routing", self.admin, {"upstream": {"base_url": "http://evil.example.com"}})
        self.assertEqual(st, 400); self.assertEqual(obj["error"]["code"], "invalid_config")
        # models refresh
        st, _, obj, _ = http_json("POST", self.base + "/admin/api/models/refresh", self.admin)
        self.assertEqual(st, 200); self.assertEqual(obj["catalog"]["count"], 5)
        # accounts + quota via admin API
        st, _, obj, _ = http_json("GET", self.base + "/admin/api/accounts", self.admin)
        self.assertEqual(st, 200); self.assertGreaterEqual(len(obj["accounts"]), 1)
        st, _, obj, _ = http_json("POST", self.base + "/admin/api/accounts/quota", self.admin, {})
        self.assertEqual(st, 200); self.assertEqual(obj["quotas"][0]["remaining_display"], "1,917")
        # usage summary
        st, _, obj, _ = http_json("GET", self.base + "/admin/api/usage", self.admin)
        self.assertEqual(st, 200)
        self.assertGreaterEqual(obj["totals"]["requests"], 10)
        self.assertTrue(any(r.get("fallback") == "legacy" for r in obj["recent"]))
        self.assertTrue(any(r.get("error_code") == "upstream_verify_required" for r in obj["recent"]))
        # on-disk artefacts
        for name in ("config.json", "keys.json", "admin.json", "models.json", "usage.jsonl", "accounts.json", ".env"):
            self.assertTrue((Path(self.tmp) / name).exists(), f"missing {name}")
        keys_doc = json.loads((Path(self.tmp) / "keys.json").read_text(encoding="utf-8"))
        self.assertNotIn(self.full["token"], json.dumps(keys_doc))
        self.assertTrue(all(len(k["digest"]) == 64 for k in keys_doc["keys"]))
        # corrupting nothing: config stays on disk after invalid PUT
        stored = json.loads((Path(self.tmp) / "config.json").read_text(encoding="utf-8"))
        self.assertEqual(stored["upstream"]["base_url"], self.fake.url)

    def test_22_loopback_enforced_by_config(self):
        bad = json.loads(json.dumps(DEFAULT_CONFIG)); bad["server"]["host"] = "0.0.0.0"
        with self.assertRaises(ConfigError):
            validate_config(bad)
        bad2 = json.loads(json.dumps(DEFAULT_CONFIG)); bad2["upstream"]["base_url"] = "http://evil.example.com"
        with self.assertRaises(ConfigError):
            validate_config(bad2)


class TestSseWriterErrorPayload(unittest.TestCase):
    """CodeRabbit round 28: the producer's actual SSE error frame carries
    `upstream.kind` (so the plugin's numeric branch can tell a verify 710022004
    from a plain rate limit) and the `truncated` marker when asked."""

    def _writer(self):
        buf = io.BytesIO()
        handler = MagicMock()
        handler.wfile = buf
        return _SseWriter(handler, "cmpl-1", "test-model", 1), buf

    @staticmethod
    def _error_payloads(buf):
        frames = []
        for line in buf.getvalue().decode("utf-8").splitlines():
            if not line.startswith("data: "):
                continue
            data = line[6:].strip()
            if data == "" or data == "[DONE]":
                continue
            frames.append(json.loads(data))
        return [f["error"] for f in frames if "error" in f]

    def test_error_frame_carries_upstream_kind(self):
        writer, buf = self._writer()
        writer.error(StreamError("too many", code=710022004, kind="rate_limit"))
        errors = self._error_payloads(buf)
        self.assertEqual(len(errors), 1)
        self.assertEqual(errors[0]["code"], 710022004)
        self.assertEqual(errors[0]["upstream"]["kind"], "rate_limit")
        self.assertNotIn("truncated", errors[0])

    def test_error_frame_carries_truncated_marker(self):
        writer, buf = self._writer()
        writer.error(StreamError("timeout", code="acp_timeout", kind="network"), truncated=True)
        errors = self._error_payloads(buf)
        self.assertEqual(len(errors), 1)
        self.assertEqual(errors[0]["upstream"]["kind"], "network")
        self.assertTrue(errors[0]["truncated"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
