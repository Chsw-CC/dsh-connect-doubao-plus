"""Unit tests for doubao_gw protocol / model mapping / quota parsing (no network)."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from doubao_gw.accounts import fmt_amount, parse_amount  # noqa: E402
from doubao_gw.config import DEFAULT_CONFIG  # noqa: E402
from doubao_gw.identity import build_desktop_query, default_desktop_ua, make_identity, parse_cookie, order_cookie_string  # noqa: E402
from doubao_gw.models import (  # noqa: E402
    STATIC_FALLBACK_ENTRIES, DoubaoModelPreset, ModelCatalog, ModelDisabledError, parse_brief_list_payload, parse_menu_items, slug_for,
)
from doubao_gw.protocol import (  # noqa: E402
    BlockCollector, LegacyStreamDecoder, MainStreamDecoder, StreamError, build_chat_body, build_headers, build_legacy_body,
    classify_http_failure, classify_stream_error, fallback_eligible, flatten_messages, fresh_query,
)
from doubao_gw.transport import DoubaoTransport  # noqa: E402


def make_ident():
    q = build_desktop_query({"device_id": "318234001179468", "web_id": "7717672054145353231", "tea_uuid": "318234001179468"})
    return make_identity("sessionid=abc; ttwid=tw; s_v_web_id=verify_x", default_desktop_ua("2.41.12"), q, source="test")


class TestIdentityAndHeaders(unittest.TestCase):
    def test_cookie_parse_and_order(self):
        c = parse_cookie(" ttvid=1; sessionid=abc; ttwid=tw; uid_tt=u ")
        self.assertEqual(c["sessionid"], "abc")
        s = order_cookie_string(c)
        self.assertTrue(s.startswith("sessionid=abc; uid_tt=u; ttwid=tw; ttvid=1"))

    def test_query_and_headers(self):
        ident = make_ident()
        q1 = fresh_query(ident)
        q2 = fresh_query(ident)
        self.assertIn("device_id=318234001179468", q1)
        self.assertIn("samantha_web=1", q1)
        self.assertIn("web_platform=desktop", q1)
        self.assertIn("web_tab_id=", q1)
        self.assertNotEqual(q1.split("web_tab_id=")[1], q2.split("web_tab_id=")[1], "web_tab_id must be fresh per request")
        headers = build_headers(ident, DEFAULT_CONFIG)
        names = [k for k, _ in headers]
        self.assertEqual(names[0], "User-Agent")
        self.assertIn("SamanthaDoubao/2.41.12", dict(headers)["User-Agent"])
        self.assertEqual(dict(headers)["Referer"], "chrome://doubao-chat/")
        self.assertEqual(dict(headers)["cookie"], ident.cookie)
        self.assertEqual(dict(headers)["accept"], "*/*")
        self.assertIn("sec-ch-ua", dict(headers))
        self.assertEqual(names.index("cookie") < names.index("content-type"), True)
        self.assertNotIn("a_bogus", " ".join(names).lower())

    def test_identity_requires_session_cookie(self):
        with self.assertRaises(Exception):
            make_identity("ttwid=only", default_desktop_ua(), build_desktop_query({"device_id": "1"}))


class TestFlattenAndBodies(unittest.TestCase):
    def setUp(self):
        self.cfg = DEFAULT_CONFIG
        self.ident = make_ident()

    def preset(self, **kw):
        base = dict(id="doubao-test", name="Test", model_item_key="wk-1", menu_type="need_deep_think", agent_mode=1, mode_id="3",
                    reasoning_effort=5, reasoning_options=[{"level": 3, "name": "低"}, {"level": 4, "name": "中"}, {"level": 5, "name": "高"}, {"level": 6, "name": "极高"}, {"level": 7, "name": "最高"}],
                    deep_think=True, model_extra_params={"input_token_limit": "256k"}, task_only=True)
        base.update(kw)
        return DoubaoModelPreset(**base)

    def test_flatten_single_and_multi(self):
        self.assertEqual(flatten_messages([{"role": "user", "content": "hi"}]), ("hi", []))
        text, atts = flatten_messages([
            {"role": "system", "content": "sys"},
            {"role": "user", "content": "u1"},
            {"role": "assistant", "content": "a1"},
            {"role": "tool", "tool_call_id": "c1", "content": "result"},
            {"role": "user", "content": [{"type": "text", "text": "u2"}, {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA"}}]},
        ])
        self.assertIn("[system]\nsys", text); self.assertIn("[assistant]\na1", text); self.assertIn("[tool result: c1]\nresult", text); self.assertIn("u2", text)
        self.assertEqual(atts, ["data:image/png;base64,AA"])

    def test_pick_effort(self):
        p = self.preset()
        self.assertEqual(p.pick_effort(None), 5)
        self.assertEqual(p.pick_effort("low"), 3)
        self.assertEqual(p.pick_effort("medium"), 4)
        self.assertEqual(p.pick_effort("high"), 5)
        self.assertEqual(p.pick_effort("xhigh"), 6)
        self.assertEqual(p.pick_effort("max"), 7)
        self.assertEqual(p.pick_effort("4"), 4)
        self.assertEqual(p.pick_effort(3), 3)
        glm = self.preset(reasoning_options=[{"level": 3, "name": "低"}, {"level": 5, "name": "高"}, {"level": 7, "name": "最高"}])
        self.assertEqual(glm.pick_effort("medium"), 5, "nearest level, tie goes higher")
        self.assertEqual(glm.pick_effort(6), 7)
        self.assertEqual(self.preset(reasoning_options=[]).pick_effort("high"), 5)

    def test_work_body_fields(self):
        body = build_chat_body(self.preset(), "hello", self.ident, self.cfg, effort="high")
        opt = body["option"]
        self.assertEqual(opt["agent_mode"], 1)
        self.assertEqual(opt["need_deep_think"], 10001)
        self.assertEqual(opt["conversation_mode"], 2)
        self.assertEqual(opt["conversation_init_ext"], {"model_item_key": "wk-1", "reasoning_effort": "5", "mode_id": "3"})
        self.assertEqual(opt["model_config"], {"model_item_key": "wk-1", "model_extra_params": {"input_token_limit": "256k"}, "reasoning_effort": 5})
        self.assertEqual(opt["aggregate_params"]["mode_id"], "3")
        self.assertEqual(opt["aggregate_params"]["agent_mode"], "1")
        self.assertEqual(opt["aggregate_params"]["conversation_mode"], "2")
        self.assertEqual(opt["aggregate_params"]["model_item_key"], "wk-1")
        self.assertEqual(opt["aggregate_params"]["reasoning_effort"], "5")
        self.assertEqual(body["ext"]["agent_mode"], "1")
        self.assertEqual(body["ext"]["use_deep_think"], "10001")
        task = body["option"]["general_task_param"]
        self.assertEqual(task["runtime_type"], 2)
        self.assertEqual(body["ext"]["general_task_param"], __import__("json").dumps(task, ensure_ascii=False))
        self.assertEqual(body["client_meta"]["conversation_id"], "")
        self.assertEqual(body["client_meta"]["bot_id"], "7338286299411103781")
        self.assertEqual(body["messages"][0]["content_block"][0]["block_type"], 10000)
        self.assertEqual(body["messages"][0]["content_block"][0]["content"]["text_block"]["text"], "hello")

    def test_chat_body_fields_and_deep_off(self):
        p = self.preset(id="doubao-fast", model_item_key="0", menu_type="use_deep_think", agent_mode=2, mode_id="1", deep_think=False, task_only=False, model_extra_params={}, reasoning_effort=3,
                        reasoning_options=[{"level": 3, "name": "低"}, {"level": 4, "name": "中"}, {"level": 5, "name": "高"}])
        b = build_chat_body(p, "hi", self.ident, self.cfg)
        self.assertEqual(b["option"]["agent_mode"], 2)
        self.assertEqual(b["option"]["need_deep_think"], 0)
        self.assertNotIn("conversation_mode", b["option"])
        self.assertEqual(b["option"]["conversation_init_ext"]["mode_id"], "1")
        self.assertEqual(b["option"]["conversation_init_ext"]["reasoning_effort"], "3")
        self.assertEqual(b["option"]["general_task_param"], {"server_do_compare": True})
        self.assertEqual(b["ext"]["agent_mode"], "2"); self.assertEqual(b["ext"]["use_deep_think"], "0")
        self.assertEqual(b["option"]["model_config"]["model_extra_params"], {})
        b2 = build_chat_body(p, "hi", self.ident, self.cfg, effort="high", deep_think=True)
        self.assertEqual(b2["option"]["need_deep_think"], 3)
        self.assertEqual(b2["ext"]["use_deep_think"], "3")
        self.assertEqual(b2["option"]["model_config"]["reasoning_effort"], 5)
        self.assertEqual(b2["option"]["aggregate_params"]["conversation_mode"], "1")

    def test_skill_turn_body_shape(self):
        p = self.preset(id="doubao-fast", model_item_key="0", menu_type="use_deep_think", agent_mode=2, mode_id="1", deep_think=False, task_only=False, model_extra_params={}, reasoning_effort=3,
                        reasoning_options=[{"level": 3, "name": "低"}, {"level": 4, "name": "中"}, {"level": 5, "name": "高"}])
        b = build_chat_body(p, "生成图片：一只橘猫", self.ident, self.cfg, skill="imageGen", project_id="proj-1", project_name="P")
        opt = b["option"]
        self.assertEqual(opt["agent_mode"], 1)
        self.assertEqual(opt["need_deep_think"], 0)
        self.assertEqual(opt["conversation_mode"], 2)
        self.assertEqual(opt["conversation_init_ext"]["mode_id"], "3")
        self.assertEqual(opt["model_config"]["model_extra_params"].get("input_token_limit"), "256k")
        self.assertFalse(opt["support_lazy_fetch_stream"])
        self.assertNotIn("general_task_param", opt)
        self.assertNotIn("project_id", opt["conversation_init_option"])
        self.assertNotIn("general_task_param", b["ext"])
        self.assertEqual(b["ext"]["agent_mode"], "1")
        self.assertEqual(b["ext"]["use_deep_think"], "0")
        self.assertEqual(__import__("json").loads(b["ext"]["input_skill"]), {"skill_id": "3", "skill_type": 3, "variables": {}})

    def test_seed_lite_extra_params(self):
        p = self.preset(id="doubao-2.1-lite", model_item_key="seed-lite-7b", reasoning_effort=8,
                        reasoning_options=[{"level": 8, "name": "自动"}, {"level": 3, "name": "低"}, {"level": 5, "name": "高"}])
        b = build_chat_body(p, "hi", self.ident, self.cfg, effort="high")
        self.assertEqual(b["option"]["model_config"]["model_extra_params"], {"input_token_limit": "256k", "reasoning_effort": "high"})
        self.assertEqual(b["option"]["model_config"]["reasoning_effort"], 5)

    def test_legacy_body(self):
        p = self.preset()
        b = build_legacy_body("hello", p, self.ident, self.cfg)
        self.assertEqual(b["messages"], [{"content_type": 2001, "content": '{"text": "hello"}'}])
        self.assertIsInstance(b["completion_option"], dict)
        self.assertTrue(b["completion_option"]["deep_think"])
        self.assertEqual(b["conversation_id"], "0")
        self.assertNotIn("model_config", b); self.assertNotIn("model_item_key", __import__("json").dumps(b))
        self.assertTrue(b["local_conversation_id"].startswith("local_"))
        self.assertEqual(b["stream"], True)


class TestStreamDecoders(unittest.TestCase):
    def test_main_decoder_work_frames(self):
        dec = MainStreamDecoder()
        raw = (
            "id:1\nevent:SSE_HEARTBEAT\ndata:{}\n\n"
            "id:2\nevent:SSE_ACK\ndata:{\"query_list\":[{\"question_id\":\"q1\"}],\"ack_client_meta\":{\"conversation_id\":\"conv-1\"}}\n\n"
            "id:3\nevent:FULL_MSG_NOTIFY\ndata:{\"message\":{\"content\":\"[x]\"}}\n\n"
            "id:4\nevent:STREAM_CHUNK\ndata:{\"patch_op\":[{\"patch_object\":1,\"patch_value\":{\"content_block\":[{\"block_type\":10040,\"block_id\":\"th\",\"content\":{\"thinking_block\":{\"finish_title\":\"正在思考\"}},\"is_finish\":false}]}}]}\n\n"
            "id:5\nevent:STREAM_CHUNK\ndata:{\"patch_op\":[{\"patch_object\":1,\"patch_value\":{\"content_block\":[{\"block_type\":10000,\"block_id\":\"ts\",\"parent_id\":\"th\",\"content\":{\"text_block\":{\"summary\":\"正在思考\"}},\"is_finish\":false}]}}]}\n\n"
            "id:6\nevent:STREAM_CHUNK\ndata:{\"patch_op\":[{\"patch_object\":1,\"patch_value\":{\"content_block\":[{\"block_type\":10000,\"block_id\":\"a1\",\"content\":{\"text_block\":{\"text\":\"PO\"}},\"is_finish\":false}]}}],\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":3,\"total_tokens\":15,\"reasoning_tokens\":2}}\n\n"
            "id:7\nevent:STREAM_CHUNK\ndata:{\"patch_op\":[{\"patch_object\":1,\"patch_value\":{\"content_block\":[{\"block_type\":10000,\"block_id\":\"a1\",\"content\":{\"text_block\":{\"text\":\"NG\"}},\"is_finish\":true}]}}]}\n\n"
            "id:8\nevent:SSE_REPLY_END\ndata:{\"end_type\":1}\n\n"
        )
        parts = []
        for i in range(0, len(raw), 7):  # feed in tiny chunks to test the splitter
            parts.extend(dec.feed(raw[i:i + 7].encode()))
        self.assertTrue(dec.ended)
        self.assertEqual(dec.conversation_id, "conv-1"); self.assertEqual(dec.question_id, "q1")
        self.assertEqual("".join(p[1] for p in parts if p[0] == "content"), "PONG")
        self.assertEqual([p[1] for p in parts if p[0] == "reasoning"], [], "placeholder 正在思考 is not reasoning")
        usage = [p[1] for p in parts if p[0] == "usage"]
        self.assertEqual(usage[0]["total_tokens"], 15)
        self.assertEqual(usage[0]["completion_tokens_details"]["reasoning_tokens"], 2)
        self.assertIn("SSE_ACK", dec.events_seen)

    def test_main_decoder_thinking_cumulative_and_dedupe(self):
        dec = MainStreamDecoder()
        frames = [
            ("STREAM_CHUNK", {"patch_op": [{"patch_value": {"content_block": [{"block_type": 10040, "block_id": "t0", "is_finish": False}]}}]}),
            ("STREAM_CHUNK", {"patch_op": [{"patch_value": {"content_block": [{"block_type": 10000, "block_id": "t1", "parent_id": "t0", "content": {"text_block": {"text": "Step 1. "}}, "is_finish": False}]}}]}),
            ("STREAM_CHUNK", {"patch_op": [{"patch_value": {"content_block": [{"block_type": 10000, "block_id": "t1", "parent_id": "t0", "content": {"text_block": {"text": "Step 1. Step 2."}}, "is_finish": False}]}}]}),
            ("STREAM_MSG_NOTIFY", {"content": {"content_block": [{"block_type": 10000, "block_id": "ans", "content": {"text_block": {"text": "Hello "}}, "is_finish": False}]}}),
            ("STREAM_CHUNK", {"patch_op": [{"patch_value": {"content_block": [{"block_type": 10000, "block_id": "ans", "content": {"text_block": {"text": "world"}}, "is_finish": True}]}}]}),
            ("CHUNK_DELTA", {"text": "!", "id": "ans"}),
            ("SSE_REPLY_END", {"end_type": 1}),
        ]
        parts = []
        for ev, data in frames:
            import json as _j
            parts.extend(dec.feed(f"event:{ev}\ndata:{_j.dumps(data)}\n\n".encode()))
        self.assertEqual("".join(p[1] for p in parts if p[0] == "reasoning"), "Step 1. Step 2.")
        self.assertEqual("".join(p[1] for p in parts if p[0] == "content"), "Hello world!")
        self.assertTrue(dec.ended)

    def test_main_decoder_image_blocks(self):
        import json as _j
        dec = MainStreamDecoder()
        frames = [
            ("STREAM_CHUNK", {"patch_op": [{"patch_value": {"content_block": [{"block_type": 10010, "block_id": "g1", "is_finish": False, "content": {"gen_image_block": {"summary": "正在生成图片"}}}]}}]}),
            ("STREAM_CHUNK", {"patch_op": [{"patch_value": {"content_block": [{"block_type": 10010, "block_id": "g1", "is_finish": True, "content": {"gen_image_block": {"images": [{"uri": "https://cdn.example/a.png~tplv-downsize", "full_size_url": ["https://cdn.example/a.png~tplv-downsize"]}]}}}]}}]}),
            ("STREAM_CHUNK", {"patch_op": [{"patch_value": {"content_block": [{"block_type": 10084, "block_id": "r1", "is_finish": True, "content": {"rich_media_layout_block": {"media": [{"type": 6, "creation": {"type": 1, "image": {"image_ori_raw": {"url": "https://cdn.example/a.png~tplv-raw"}, "image_ori": {"url": "https://cdn.example/a.png~tplv-ori"}, "image_thumb": {"url": "https://cdn.example/a.png~tplv-thumb"}}}}]}}}]}}]}),
            ("SSE_REPLY_END", {"end_type": 1}),
        ]
        parts = []
        for ev, data in frames:
            parts.extend(dec.feed(f"event:{ev}\ndata:{_j.dumps(data)}\n\n".encode()))
        images = [u for p in parts if p[0] == "images" for u in p[1]]
        self.assertEqual(images, ["https://cdn.example/a.png~tplv-raw"])
        self.assertTrue(dec.ended)

    def test_main_decoder_gen_image_only_flushes_at_end(self):
        import json as _j
        dec = MainStreamDecoder()
        frames = [
            ("STREAM_CHUNK", {"patch_op": [{"patch_value": {"content_block": [{"block_type": 10010, "block_id": "g1", "is_finish": True, "content": {"gen_image_block": {"images": [{"uri": "https://cdn.example/b.png~tplv-downsize"}]}}}]}}]}),
            ("SSE_REPLY_END", {"end_type": 1}),
        ]
        parts = []
        for ev, data in frames:
            parts.extend(dec.feed(f"event:{ev}\ndata:{_j.dumps(data)}\n\n".encode()))
        images = [u for p in parts if p[0] == "images" for u in p[1]]
        self.assertEqual(images, ["https://cdn.example/b.png~tplv-downsize"])

    def test_main_decoder_stream_error_classification(self):
        dec = MainStreamDecoder()
        parts = dec.feed('event:STREAM_ERROR\ndata:{"error_code":710022004,"error_msg":"rate limited","extra":{"decision":{"type":"verify","subtype":"slide"}}}\n\n'.encode())
        err = parts[0][1]
        self.assertEqual(err.kind, "verify")
        self.assertEqual(err.code, 710022004)
        self.assertEqual(classify_stream_error(710022004, "too many requests").kind, "rate_limit")
        self.assertEqual(classify_stream_error(710012001, "session expired").kind, "auth")
        self.assertEqual(classify_stream_error(710020202, "invalid param").kind, "param")
        self.assertEqual(classify_stream_error(900000, "涉嫌违反豆包使用规范").kind, "content_blocked")
        self.assertEqual(classify_http_failure(401, '{"code":710012001,"message":"session expired"}').kind, "auth")
        self.assertEqual(classify_http_failure(400, '{"code":710020202,"msg":"bad"}').kind, "param")
        self.assertEqual(classify_http_failure(404, "nope").kind, "not_found")

    def test_legacy_decoder(self):
        dec = LegacyStreamDecoder()
        lines = [
            {"event_type": 2002, "event_data": '{"message_id":"m","conversation_id":"c"}'},
            {"event_type": 2001, "event_data": '{"message":{"content_type":2001,"content":"{\\"text\\":\\"LEG\\"}","is_delta":true}}'},
            {"event_type": 2001, "event_data": '{"message":{"content_type":2001,"content":"{\\"text\\":\\"ACY\\"}","is_delta":true}}'},
            {"event_type": 2001, "event_data": '{"message":{"content_type":2001,"content":"{}","is_delta":true,"is_finish":true}}'},
            {"event_type": 2003, "event_data": "{}"},
        ]
        import json as _j
        raw = "".join("data: " + _j.dumps(x) + "\n\n" for x in lines)
        parts = dec.feed(raw.encode())
        self.assertTrue(dec.ended)
        self.assertEqual("".join(p[1] for p in parts if p[0] == "content"), "LEGACY")
        self.assertEqual([p[1]["reason"] for p in parts if p[0] == "finish"], ["stop"])
        self.assertEqual(dec.conversation_id, "c")


class TestFallbackDiscipline(unittest.TestCase):
    def test_matrix(self):
        nf = StreamError("gone", kind="not_found")
        self.assertTrue(fallback_eligible(nf, status=404, fallback_mode="auto"))
        self.assertTrue(fallback_eligible(StreamError("non-sse", kind="protocol"), non_sse=True, fallback_mode="auto"))
        self.assertTrue(fallback_eligible(StreamError("net", kind="network"), network=True, fallback_mode="auto"))
        self.assertTrue(fallback_eligible(StreamError("proto", kind="protocol"), protocol_error=True, fallback_mode="auto"))
        for kind in ("verify", "rate_limit", "auth", "param", "content_blocked"):
            self.assertFalse(fallback_eligible(StreamError("x", kind=kind), status=400, fallback_mode="auto"), kind)
            self.assertFalse(fallback_eligible(StreamError("x", kind=kind), network=True, fallback_mode="auto"), kind)
        self.assertFalse(fallback_eligible(nf, status=404, fallback_mode="never"))
        self.assertFalse(fallback_eligible(nf, status=404, fallback_mode="auto", has_attachments=True))
        self.assertFalse(fallback_eligible(StreamError("verify", code=710022004, kind="server"), fallback_mode="auto"))
        self.assertFalse(fallback_eligible(StreamError("auth", code=710012001, kind="server"), fallback_mode="auto"))


class TestModelsAndQuota(unittest.TestCase):
    def test_slugs_and_parse_menu(self):
        self.assertEqual(slug_for("GLM 5.4"), "glm-5.4")
        self.assertEqual(slug_for("DeepSeek V4.1 Flash"), "deepseek-v4.1-flash")
        self.assertEqual(slug_for("快速"), "fast")
        self.assertEqual(slug_for("Kimi K3.1 Pro 高速"), "kimi-k3.1-pro-fast")
        import json as _j
        payload = _j.loads('''
        {"data": {"entry_list": [{"action_bar_key": "coco_deep_thinking", "active_switch_conf": {"menu_conf_v2": {"model_list": {"item_list": [
            {"model_item_key": "person-glm-5-4", "name": "GLM 5.4", "default_mode": "3", "tag_list": [{"text": "0.80x"}],
             "reasoning_effort_config": {"default_level": 5, "option_list": [{"level": 3, "name": "低"}, {"level": 5, "name": "高"}, {"level": 7, "name": "最高"}]}},
            {"model_item_key": "0", "name": "快速", "default_mode": "1",
             "reasoning_effort_config": {"default_level": 3, "option_list": [{"level": 3, "name": "低"}]}}
        ]}}}}]}}
        ''')
        entries = parse_brief_list_payload(payload)
        self.assertEqual(len(entries), 2)
        presets = parse_menu_items(entries, "http", 123.0, DEFAULT_CONFIG)
        glm, fast = presets
        self.assertEqual(glm.id, "doubao-glm-5.4"); self.assertTrue(glm.is_work)
        self.assertEqual(glm.agent_mode, 1); self.assertEqual(glm.mode_id, "3"); self.assertEqual(glm.menu_type, "need_deep_think")
        self.assertEqual(glm.deep_think, True); self.assertEqual(glm.model_extra_params, {"input_token_limit": "256k"})
        self.assertEqual(glm.rate, {"text": "0.80x", "kind": "ratio"})
        self.assertEqual([o["level"] for o in glm.reasoning_options], [3, 5, 7]); self.assertEqual(glm.reasoning_effort, 5)
        self.assertEqual(fast.id, "doubao-fast"); self.assertFalse(fast.is_work); self.assertEqual(fast.agent_mode, 2); self.assertEqual(fast.mode_id, "1")
        self.assertEqual(fast.menu_type, "use_deep_think"); self.assertEqual(fast.deep_think, False)

    def test_static_fallback_and_unknown_resolution(self):
        class NoTransport:
            def post_json(self, *a, **k):
                raise RuntimeError("offline")
            def post_stream(self, *a, **k):
                raise RuntimeError("offline")
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            import os
            os.environ["DOUBAO_GW_DATA"] = d
            cfg = DEFAULT_CONFIG
            cat = ModelCatalog(cfg, NoTransport(), lambda: None, logger=lambda *_: None)
            cat.presets = parse_menu_items(STATIC_FALLBACK_ENTRIES, "static", 1.0, cfg)
            cat.by_id = {p.id: p for p in cat.presets}
            cat.fetched_at = 1.0
            p, info = cat.resolve("unknown-model-xyz")
            self.assertEqual(p.id, "doubao-fast"); self.assertTrue(info["fallback"])
            p2, info2 = cat.resolve("fast")
            self.assertEqual(p2.id, "doubao-fast")
            p3, info3 = cat.resolve("自动")
            self.assertEqual(p3.id, "doubao-auto")
            cat.by_id["doubao-auto"].id = "doubao-auto"
            # disabled models raise
            cfg2 = __import__("copy").deepcopy(cfg); cfg2["routing"]["disabled_models"] = ["doubao-fast"]; cat.config = cfg2
            with self.assertRaises(ModelDisabledError):
                cat.resolve("doubao-fast")

    def test_amounts(self):
        self.assertEqual(parse_amount("9,000"), 9000)
        self.assertEqual(parse_amount("1,917"), 1917)
        self.assertIsNone(parse_amount(None)); self.assertIsNone(parse_amount(""))
        self.assertEqual(fmt_amount(None), "—")
        self.assertEqual(fmt_amount(0), "0")
        self.assertEqual(fmt_amount(1917), "1,917")


class TestTransportBackend(unittest.TestCase):
    def test_backend_is_curl(self):
        t = DoubaoTransport("chrome146", 2)
        self.assertEqual(t.backend, "curl")


if __name__ == "__main__":
    unittest.main(verbosity=2)
