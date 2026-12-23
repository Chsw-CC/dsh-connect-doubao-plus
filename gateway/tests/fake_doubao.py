"""In-process fake Doubao upstream for offline tests (main /chat/completion + legacy + menu + quota)."""
from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

MENU_ITEMS = [
    {"model_item_key": "wk-alpha", "name": "测试工作 Alpha", "default_mode": "3",
     "model_extra_params": {"memory_profile": "256k", "total_window_size": "256000"},
     "reasoning_effort_config": {"default_level": 5, "option_list": [{"level": 3, "name": "低"}, {"level": 4, "name": "中"}, {"level": 5, "name": "高"}, {"level": 6, "name": "极高"}, {"level": 7, "name": "最高"}]}},
    {"model_item_key": "person-glm-5-4", "name": "GLM 5.4", "default_mode": "3",
     "tag_list": [{"text": "0.80x"}],
     "reasoning_effort_config": {"default_level": 5, "option_list": [{"level": 3, "name": "低"}, {"level": 5, "name": "高"}, {"level": 7, "name": "最高"}]}},
    {"model_item_key": "seed-lite-7b", "name": "豆包 2.1 Lite", "default_mode": "3",
     "reasoning_effort_config": {"default_level": 8, "option_list": [{"level": 8, "name": "自动"}, {"level": 3, "name": "低"}, {"level": 4, "name": "中"}, {"level": 5, "name": "高"}]}},
    {"model_item_key": "0", "name": "快速", "default_mode": "1",
     "reasoning_effort_config": {"default_level": 3, "option_list": [{"level": 3, "name": "低"}, {"level": 4, "name": "中"}, {"level": 5, "name": "高"}]}},
    {"model_item_key": "3", "name": "专家", "default_mode": "1",
     "reasoning_effort_config": {"default_level": 4, "option_list": [{"level": 3, "name": "低"}, {"level": 4, "name": "中"}, {"level": 5, "name": "高"}]}},
]


def _sse(write, event: str, data: dict, eid: int):
    write(f"id:{eid}\nevent:{event}\ndata:{json.dumps(data, ensure_ascii=False, separators=(',', ':'))}\n\n".encode("utf-8"))


class FakeDoubao:
    def __init__(self, port: int = 0):
        self.port = port
        self.requests: list[dict] = []
        self.lock = threading.Lock()
        self.server = None
        self.thread = None

    def start(self):
        fake = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                return

            def _send_json(self, status, obj):
                data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_POST(self):
                parsed = urlparse(self.path)
                path = parsed.path
                query = parse_qs(parsed.query)
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b""
                try:
                    body = json.loads(raw.decode("utf-8")) if raw else {}
                except Exception:
                    body = {}
                rec = {"path": path, "query": query, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body}
                with fake.lock:
                    fake.requests.append(rec)

                ua = self.headers.get("User-Agent", "")
                cookie = self.headers.get("Cookie", "")
                if "SamanthaDoubao/" not in ua or self.headers.get("Referer") != "chrome://doubao-chat/":
                    self._send_json(403, {"code": 403, "message": "bad client fingerprint (UA/Referer)"}); return
                if "sessionid=" not in cookie:
                    self._send_json(401, {"code": 710012001, "message": "session expired"}); return
                if "good-cookie" not in cookie and path not in ("/alice/slot/action_bar_v3/brief_list",):
                    self._send_json(401, {"code": 710012001, "message": "session expired (bad cookie)"}); return

                if path == "/alice/slot/action_bar_v3/brief_list":
                    payload = {"data": {"entry_list": [{"action_bar_key": "coco_deep_thinking", "active_switch_conf": {"menu_conf_v2": {"model_list": {"item_list": MENU_ITEMS}}}}]}, "code": 0}
                    rec["response"] = "menu"
                    self._send_json(200, payload); return

                if path == "/alice/commerce/sale/subscription/quota/summary/":
                    self._send_json(200, {"code": 0, "data": {
                        "current_subscription": {"display": {"short_name": "免费体验"}},
                        "quota_remaining_amount": "1,917",
                        "quota_blance_usage": [
                            {"title": "套餐", "total_amount": "9,000", "used_amount": "8,557", "used_percent": 95},
                            {"title": "赠送", "total_amount": "7,000", "used_amount": "5,526", "used_percent": 78},
                            {"title": "未知项"},
                        ],
                    }})
                    return

                prompt = ""
                try:
                    blocks = body["messages"][0]["content_block"]
                    prompt = blocks[0]["content"]["text_block"]["text"]
                except Exception:
                    pass

                if path == "/samantha/chat/completion":
                    return self._legacy(prompt, body)

                if path != "/chat/completion":
                    self._send_json(404, {"code": 404, "message": "not found"}); return

                # main endpoint validation of the wire shape
                if body.get("option", {}).get("model_config", {}).get("model_item_key") != body.get("option", {}).get("conversation_init_ext", {}).get("model_item_key") \
                        or body.get("option", {}).get("aggregate_params", {}).get("model_item_key") != body.get("option", {}).get("model_config", {}).get("model_item_key") \
                        or body.get("client_meta", {}).get("conversation_id") != "" \
                        or not body.get("client_meta", {}).get("local_conversation_id", "").startswith("local_"):
                    self._send_json(400, {"code": 710020202, "message": "invalid param (wire shape)"}); return

                if "PARAM_400" in prompt:
                    self._send_json(400, {"code": 710020202, "msg": "common invalid param"}); return
                if "SERVER_500" in prompt:
                    self._send_json(500, {"code": 5000, "message": "upstream boom"}); return
                if "MAIN_404" in prompt or "FALLBACK_404" in prompt:
                    self._send_json(404, {"code": 404, "message": "gone"}); return
                if "NON_SSE" in prompt:
                    self._send_json(200, {"code": 0, "data": {"unexpected": "json instead of sse"}}); return
                if "NETWORK_DROP" in prompt:
                    # abrupt connection close with no HTTP response: a transport error
                    self.close_connection = True
                    try:
                        self.connection.close()
                    except Exception:
                        pass
                    return

                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                self.close_connection = True

                def write(data: bytes):
                    self.wfile.write(f"{len(data):X}\r\n".encode() + data + b"\r\n"); self.wfile.flush()

                n = 0
                def frame(ev, data):
                    nonlocal n
                    n += 1
                    _sse(write, ev, data, n)

                model_key = body.get("option", {}).get("model_config", {}).get("model_item_key")
                deep = body.get("option", {}).get("need_deep_think")
                frame("SSE_HEARTBEAT", {})
                frame("SSE_ACK", {"query_list": [{"question_id": "q1", "local_message_id": "m1"}], "ack_client_meta": {"conversation_id": "conv-1"}})
                frame("FULL_MSG_NOTIFY", {"message": {"message_id": "q1", "content": "[]"}})

                if "VERIFY_710022" in prompt:
                    frame("STREAM_ERROR", {"error_code": 710022004, "error_msg": "rate limited", "extra": {"decision": {"from": "shark_admin", "type": "verify", "subtype": "slide"}}})
                    self._finish_chunked(); return
                if "AUTH_710012" in prompt:
                    frame("STREAM_ERROR", {"error_code": 710012001, "error_msg": "session expired"})
                    self._finish_chunked(); return
                if "INBAND_QUOTA" in prompt:
                    frame("STREAM_ERROR", {"error_code": 710022004, "error_msg": "your requests have exceeded the rate limit"})
                    self._finish_chunked(); return
                if "QUOTA_ERR" in prompt:
                    frame("STREAM_ERROR", {"error_code": 4008, "error_msg": "quota exceeded"})
                    self._finish_chunked(); return
                if "EMPTY_STREAM" in prompt:
                    frame("SSE_HEARTBEAT", {})
                    self._finish_chunked(); return

                frame("STREAM_TIMEOUT_CONTROL", {"next_chunk_pending": 4201000})
                # STREAM_MSG_NOTIFY: elapsed block only; the answer starts in STREAM_CHUNK (like live work mode)
                frame("STREAM_MSG_NOTIFY", {"content": {"content_block": [{"block_type": 10091, "block_id": "el-1", "content": {"elapsed_block": {"visible": False}}, "is_finish": False}],
                                                          "content_status": 100, "ext": {"agent_mode": "1" if model_key and model_key not in ("0", "3") else "2"}}})
                # thinking shell + placeholder title + parent summary only (no real reasoning text unless deep && chat)
                frame("STREAM_CHUNK", {"patch_op": [{"patch_object": 1, "patch_type": 1, "patch_value": {"content_block": [{"block_type": 10040, "block_id": "th-1", "content": {"thinking_block": {"finish_title": "正在思考", "streaming_title": "正在思考"}}, "is_finish": False}]}}]})
                if deep in (3,):
                    frame("STREAM_CHUNK", {"patch_op": [{"patch_object": 1, "patch_type": 1, "patch_value": {"content_block": [{"block_type": 10000, "block_id": "th-text", "parent_id": "th-1", "content": {"text_block": {"text": "Thinking..."}}, "is_finish": False}]}}]})
                    frame("STREAM_CHUNK", {"patch_op": [{"patch_object": 1, "patch_type": 1, "patch_value": {"content_block": [{"block_type": 10000, "block_id": "th-text", "parent_id": "th-1", "content": {"text_block": {"text": "Thinking... more."}}, "is_finish": True}]}}]})
                else:
                    frame("STREAM_CHUNK", {"patch_op": [{"patch_object": 1, "patch_type": 1, "patch_value": {"content_block": [{"block_type": 10000, "block_id": "th-sum", "parent_id": "th-1", "content": {"text_block": {"summary": "正在思考"}}, "is_finish": False}]}}]})
                frame("STREAM_CHUNK", {"patch_op": [{"patch_object": 1, "patch_type": 1, "patch_value": {"content_block": [{"block_type": 10040, "block_id": "th-1", "content": {"thinking_block": {"finish_title": "已思考", "streaming_title": "正在思考"}}, "is_finish": True}]}}]})
                # answer text in two deltas, first on a STREAM_MSG_NOTIFY opening text like chat mode sometimes does
                if "OPENING" in prompt:
                    frame("STREAM_MSG_NOTIFY", {"content": {"content_block": [{"block_type": 10000, "block_id": "ans-1", "content": {"text_block": {"text": "PONG"}}, "is_finish": False}]}})
                    frame("STREAM_CHUNK", {"patch_op": [{"patch_object": 1, "patch_type": 1, "patch_value": {"content_block": [{"block_type": 10000, "block_id": "ans-1", "content": {"text_block": {"text": "!"}}, "is_finish": True}]}}]})
                else:
                    frame("STREAM_CHUNK", {"patch_op": [{"patch_object": 1, "patch_type": 1, "patch_value": {"content_block": [{"block_type": 10000, "block_id": "ans-1", "content": {"text_block": {"text": "PONG"}}, "is_finish": False}]}}]})
                    frame("STREAM_CHUNK", {"patch_op": [{"patch_object": 111, "patch_type": 1, "patch_value": {"tts_content": "PONG"}}]})
                    frame("STREAM_CHUNK", {"patch_op": [{"patch_object": 1, "patch_type": 1, "patch_value": {"content_block": [{"block_type": 10000, "block_id": "ans-1", "content": {"text_block": {}}, "is_finish": True}]}}]})
                frame("STREAM_CHUNK", {"patch_op": [{"patch_object": 50, "patch_type": 1, "patch_value": {"ext": {"is_finish": "1"}}}],
                                       "usage": {"prompt_tokens": 12, "completion_tokens": 3, "total_tokens": 15, "reasoning_tokens": 2}})
                frame("STREAM_CHUNK", {"patch_op": [{"patch_object": 50, "patch_type": 1, "patch_value": {"ext": {"finish_reason_chat": "succeed:completion"}}}]})
                frame("SSE_REPLY_END", {"end_type": 1, "msg_finish_attr": {"msgid": "a1", "brief": "PONG"}})
                frame("SSE_REPLY_END", {"end_type": 3})
                self._finish_chunked()

            def _finish_chunked(self):
                try:
                    self.wfile.write(b"0\r\n\r\n"); self.wfile.flush()
                except Exception:
                    pass

            def _legacy(self, prompt, body):
                if not isinstance(body.get("messages"), list) or body["messages"][0].get("content_type") != 2001 or "completion_option" not in body:
                    self._send_json(400, {"code": 400, "message": "bad legacy body"}); return
                try:
                    text = json.loads(body["messages"][0]["content"]).get("text", "")
                except Exception:
                    text = ""
                if "LEGACY_404" in text or "FALLBACK_BOTH_404" in text:
                    self._send_json(404, {"code": 404, "message": "legacy gone"}); return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True

                def data(obj):
                    self.wfile.write(("data: " + json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n\n").encode("utf-8")); self.wfile.flush()
                data({"event_type": 2002, "event_data": json.dumps({"message_id": "lm1", "conversation_id": "lc1"})})
                data({"event_type": 2010, "event_data": json.dumps({"type": "seed_intention"})})
                msg = {"content_type": 2001, "content": json.dumps({"text": "LEGACY_OK"}), "id": "lm1", "is_delta": True}
                data({"event_type": 2001, "event_data": json.dumps({"message": msg, "is_delta": True})})
                msg2 = {"content_type": 2001, "content": "{}", "id": "lm1", "is_delta": True, "is_finish": True}
                data({"event_type": 2001, "event_data": json.dumps({"message": msg2, "is_delta": True, "is_finish": True})})
                data({"event_type": 2003, "event_data": json.dumps({})})

        self.server = ThreadingHTTPServer(("127.0.0.1", self.port), Handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        return self

    def close(self):
        try:
            self.server.shutdown()
            self.server.server_close()
        except Exception:
            pass

    @property
    def url(self):
        return f"http://127.0.0.1:{self.port}"
