"""Doubao wire protocol: headers, query, request bodies, SSE decoders, error classes.

Two upstream shapes are implemented:
  * main:   POST {base}/chat/completion?...        (work mode / model presets / thinking)
  * legacy: POST {base}/samantha/chat/completion?... (fallback only; loses model/mode/effort)

Main SSE event vocabulary (three-line frames `id:` / `event:` / `data:`):
  SSE_HEARTBEAT, SSE_ACK, FULL_MSG_NOTIFY, STREAM_MSG_NOTIFY, STREAM_TIMEOUT_CONTROL,
  STREAM_CHUNK (patch_op), CHUNK_DELTA (incremental text), STREAM_ERROR, SSE_REPLY_END
Legacy SSE frames are `data: {"event_type": 2001, "event_data": "...json string..."}` with
event types 2002 (ack), 2010 (intention), 2001 (message delta/finish), 2003 (end).
"""
from __future__ import annotations

import json
import os
import re
import socket
import time
import urllib.parse
import uuid
from pathlib import Path

from .config import data_dir, REQUIRED_COOKIE_NAMES
from .identity import DoubaoIdentity, parse_cookie

DEFAULT_BOT_ID = "7338286299411103781"
CHAT_AGENT_MODE = 2
TASK_AGENT_MODE = 1
TASK_RUNTIME_LOCAL_PC = 2
TASK_SANDBOX_AUTH_ALLOW_ALL = 2
DEEP_THINK_OFF = 0
DEEP_THINK_ON = 3
THINKING_BLOCK_TYPE = 10040
CREATION_BLOCK_TYPE = 2074
GEN_IMAGE_BLOCK_TYPE = 10010
RICH_MEDIA_LAYOUT_BLOCK_TYPE = 10084
BLOCK_TEXT = 10000
BLOCK_ATTACHMENT = 10052

PLACEHOLDER_THINKING_TITLE_RE = re.compile(r"^(正在思考|已思考|思考中|已完成思考|正在深度思考|已完成深度思考|思考完成)$")
CONTENT_MODERATION_RE = re.compile(r"CONTENT_BLOCKED|内容审核|审核未通过|(?:涉嫌)?违反.{0,6}(?:使用规范|社区规范|内容规范)")
_CLIENT_ENV_ID = str(uuid.uuid4())


def uid() -> str:
    return str(uuid.uuid4())


# ----------------------------- headers / query -----------------------------

def build_headers(identity: DoubaoIdentity, cfg: dict, content_type: str | None = "application/json",
                  accept: str = "*/*", extra: dict | None = None) -> list[tuple[str, str]]:
    """Header list in the desktop client's order (curl_cffi keeps list order)."""
    headers: list[tuple[str, str]] = [
        ("User-Agent", identity.ua),
        ("Referer", "chrome://doubao-chat/"),
        ("accept", accept),
        ("accept-language", "zh-CN,zh;q=0.9"),
        ("sec-ch-ua", '"Chromium";v="147", "Not.A/Brand";v="8"'),
        ("sec-ch-ua-mobile", "?0"),
        ("sec-ch-ua-platform", '"Windows"'),
        ("sec-fetch-dest", "empty"),
        ("sec-fetch-mode", "cors"),
        ("sec-fetch-site", "same-origin"),
        ("agw-js-conv", "str"),
        ("x-flow-trace", f"{uuid.uuid4().hex}-{uuid.uuid4().hex}-01"),
        ("last-event-id", "undefined"),
        ("cookie", identity.cookie),
    ]
    if content_type:
        headers.append(("content-type", content_type))
    headers.append(("accept-encoding", "identity"))
    if extra:
        for k, v in extra.items():
            headers.append((k, v))
    return headers


def fresh_query(identity: DoubaoIdentity, cfg: dict | None = None) -> str:
    """Identity query with a fresh web_tab_id per request, preserving parameter order."""
    pairs = urllib.parse.parse_qsl(identity.query or "", keep_blank_values=True)
    out = []
    replaced = False
    for k, v in pairs:
        if k == "web_tab_id":
            out.append((k, str(uuid.uuid4())))
            replaced = True
        else:
            out.append((k, v))
    if not replaced:
        out.append(("web_tab_id", str(uuid.uuid4())))
    return urllib.parse.urlencode(out)


def query_url(base: str, identity: DoubaoIdentity, cfg: dict | None = None) -> str:
    return f"{base}?{fresh_query(identity, cfg)}"


# --------------------------- messages -> prompt ----------------------------

def content_text(content) -> tuple[str, list]:
    """Return (plain text, image attachment list) from OpenAI message content."""
    if content is None:
        return "", []
    if isinstance(content, str):
        return content, []
    if not isinstance(content, list):
        return str(content), []
    texts, images = [], []
    for part in content:
        if isinstance(part, str):
            texts.append(part)
        elif isinstance(part, dict):
            ptype = part.get("type")
            if ptype in ("text", "input_text"):
                texts.append(str(part.get("text") or ""))
            elif ptype in ("image_url", "input_image"):
                iu = part.get("image_url")
                url = iu if isinstance(iu, str) else (iu.get("url") if isinstance(iu, dict) else part.get("url"))
                if url:
                    images.append(str(url))
    return "\n".join(t for t in texts if t != ""), images


def flatten_messages(messages: list) -> tuple[str, list]:
    """Stateless flattening: every request becomes ONE Doubao user message in a fresh conversation."""
    attachments = []
    parts = []
    single_user = len(messages) == 1 and isinstance(messages[0], dict) and messages[0].get("role") == "user"
    for m in messages:
        if not isinstance(m, dict):
            continue
        role = str(m.get("role") or "user")
        text, images = content_text(m.get("content"))
        attachments.extend(images)
        if single_user and not images:
            return text, []
        if role in ("system", "developer"):
            label = "[system]"
        elif role == "assistant":
            label = "[assistant]"
        elif role in ("tool", "function"):
            label = f"[tool result: {m.get('tool_call_id') or m.get('name') or 'tool'}]"
        else:
            label = "[user]"
        parts.append(f"{label}\n{text}" if text else label)
    return "\n\n".join(parts), attachments


# ------------------------------ request bodies -----------------------------

def _skill_or_none(cfg: dict) -> str | None:
    return None


def build_task_param(local_message_id: str, prompt: str, identity: DoubaoIdentity, cfg: dict) -> dict:
    workspace = str(Path(os.environ.get("DOUBAO_WORKSPACE") or (data_dir() / "workspace")).resolve())
    agent_ws = str((data_dir() / "agent_workspace").resolve())
    try:
        Path(workspace).mkdir(parents=True, exist_ok=True)
        Path(agent_ws).mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    task_input = json.dumps({"text": prompt, "files": [], "skills": []}, ensure_ascii=False)
    return {
        "thread_local_message_id": [local_message_id],
        "client_option": {
            "shared_folder_path": [workspace, agent_ws],
            "enable_sandbox": True,
            "os": "Windows",
            "client_env_id": _CLIENT_ENV_ID,
            "sandbox_id": f"route-{uid()}",
            "workspace": workspace,
            "agent_workspace": {
                "agent_workspace": agent_ws,
                "local_skill_paths": [os.path.expanduser("~/Doubao/skills"), os.path.expanduser("~/.agents/skills")],
            },
            "sandbox_auth_type": TASK_SANDBOX_AUTH_ALLOW_ALL,
        },
        "runtime_type": TASK_RUNTIME_LOCAL_PC,
        "need_modify_conversation": False,
        "agent_task_param": {
            "runtime_type": TASK_RUNTIME_LOCAL_PC,
            "device_name": socket.gethostname(),
            "workspace": workspace,
            "local_device_id": identity.device_id,
            "local_app_id": identity.aid,
            "sandbox_auth_type": TASK_SANDBOX_AUTH_ALLOW_ALL,
        },
        "agent_task_param_change": {"runtime_changed": False, "device_changed": False, "sandbox_auth_type_changed": False},
        "task_input_json": task_input,
    }


def _need_deep_think(preset, deep_think: bool | None) -> int:
    if preset.is_work:
        if deep_think is None:
            return 10001
        return 10001 if deep_think else DEEP_THINK_OFF
    return DEEP_THINK_ON if deep_think else DEEP_THINK_OFF


def _wire_model_extra_params(preset, effort: int) -> dict:
    extra = dict(preset.model_extra_params or {})
    if preset.is_work:
        extra.setdefault("input_token_limit", "256k")
        if preset.model_item_key == "seed-lite-7b":
            rev = {3: "low", 4: "mid", 5: "high", 6: "xhigh", 7: "max"}
            extra["reasoning_effort"] = rev.get(effort, "high")
    return extra


def build_chat_body(preset, prompt: str, identity: DoubaoIdentity, cfg: dict,
                    effort=None, deep_think: bool | None = None,
                    attachments: list | None = None, skill: str | None = None,
                    project_id: str = "", project_name: str = "") -> dict:
    """Main endpoint body: option.model_config / conversation_init_ext / aggregate_params all carry the model."""
    level = preset.pick_effort(effort, cfg["routing"].get("reasoning_default"))
    if deep_think is None:
        deep_think = bool(preset.deep_think)
    # Skill turns (imageGen / musicGen / videoGeneration) ride the creation shape:
    # work-mode markers (agent_mode=1, mode_id="3", conversation_mode=2), no
    # general_task_param, no deep thinking, and input_token_limit=256k, matching
    # dock's buildWorkBody(requestMode:'chat', skill:'imageGen'). Carrying the
    # carrier preset's chat task (server_do_compare) or 10001 thinking makes
    # Doubao answer as a plain chat turn instead of emitting a 2074 creation block.
    skill_turn = bool(skill)
    work = preset.is_work or skill_turn
    agent_mode = 1 if skill_turn else preset.agent_mode
    mode_id = "3" if skill_turn else preset.mode_id
    local_message_id = uid()
    local_conversation_id = "local_" + uid()
    if skill_turn:
        task = None
    elif work:
        task = build_task_param(local_message_id, prompt, identity, cfg)
    else:
        task = {"server_do_compare": True}
    # Bind a new session to its Doubao project AT CREATION: the server rejects
    # post-hoc move_conversation with 712017004. Fields transcribed from the
    # plugin's verified doubao-upstream.ts buildChatBody().
    if project_id and task is not None:
        task["project_id"] = project_id
        task["project_version"] = "0"
        task["task_input_json"] = json.dumps({
            "text": prompt, "files": [], "skills": [],
            "agents_md": {"files": [], "state": 2},
            "project_context": {
                "project_id": project_id,
                "project_name": project_name,
                "projectUserRole": "owner",
                "folders": [],
            },
        }, ensure_ascii=False)
    ndt = DEEP_THINK_OFF if skill_turn else _need_deep_think(preset, deep_think)
    model_extra = _wire_model_extra_params(preset, level)
    if skill_turn:
        model_extra.setdefault("input_token_limit", "256k")
    block = {
        "block_type": BLOCK_TEXT,
        "block_id": uid(),
        "parent_id": "",
        "meta_info": [],
        "append_fields": [],
        "content": {
            "text_block": {"text": prompt, "icon_url": "", "icon_url_dark": "", "summary": ""},
            "pc_event_block": "",
        },
    }
    content_blocks = [block]
    # Attachment blocks (10052) are only valid on the main endpoint; the upload
    # handshake (prepare_upload -> ApplyImageUpload -> TOS -> CommitImageUpload ->
    # pre_handle) is not implemented here, so attachments are rejected earlier.
    ext = {
        "agent_mode": str(agent_mode),
        "use_deep_think": str(ndt),
        "sub_conv_firstmet_type": "1",
        **({"general_task_param": json.dumps(task, ensure_ascii=False)} if task is not None else {}),
        "collection_id": "",
        "is_finish": "1",
        "conversation_init_option": json.dumps({
            "need_ack_conversation": True,
            **({"project_id": project_id} if project_id else {}),
        }),
        "commerce_credit_config_enable": "0",
    }
    if skill:
        skill_type = {"imageGen": 3, "musicGen": 9, "videoGeneration": 17}.get(skill)
        if skill_type is not None:
            ext["input_skill"] = json.dumps({"skill_id": str(skill_type), "skill_type": skill_type, "variables": {}})
    return {
        "messages": [{"local_message_id": local_message_id, "message_status": 0, "content_block": content_blocks}],
        "option": {
            "send_message_scene": "",
            "create_time_ms": int(time.time() * 1000),
            "collect_id": "",
            "is_audio": False,
            "answer_with_suggest": False,
            "agent_mode": agent_mode,
            "tts_switch": False,
            "need_deep_think": ndt,
            "click_clear_context": False,
            "from_suggest": False,
            "is_regen": False,
            "is_replace": False,
            "is_from_click_option": False,
            "is_from_click_softlink": False,
            "disable_sse_cache": False,
            "select_text_action": "",
            "is_select_text": False,
            "resend_for_regen": False,
            "scene_type": 0,
            "unique_key": uid(),
            "start_seq": 0,
            "need_create_conversation": True,
            "conversation_init_option": {
                "need_ack_conversation": True,
                **({"project_id": project_id} if project_id else {}),
            },
            **({"conversation_mode": 2} if work else {}),
            "conversation_init_ext": {"model_item_key": preset.model_item_key, "reasoning_effort": str(level), "mode_id": mode_id},
            "regen_query_id": [],
            "edit_query_id": [],
            "regen_instruction": "",
            "no_replace_for_regen": False,
            "message_from": 0,
            "shared_app_name": "",
            "shared_app_id": "",
            "sse_recv_event_options": {"support_chunk_delta": True},
            "support_lazy_fetch_stream": not skill_turn,
            "is_ai_playground": False,
            "is_old_user": True,
            **({"general_task_param": task} if task is not None else {}),
            "recovery_option": {"is_recovery": False, "req_create_time_sec": int(time.time()), "append_sse_event_scene": 0},
            "message_storage_type": 0,
            "related_deleted_message_ids": {},
            "connector_info_list": [],
            "model_config": {
                "model_item_key": preset.model_item_key,
                "model_extra_params": model_extra,
                "reasoning_effort": level,
                **({"memory_profile_key": preset.memory_profile_key} if getattr(preset, "memory_profile_key", "") else {}),
            },
            "aggregate_params": {
                "mention_skill_list": "[]",
                "mention_plugin_list": "[]",
                "mention_ext": "[{}]",
                "conversation_mode": "2" if work else ("1" if deep_think else ""),
                "mode_id": mode_id,
                "model_item_key": preset.model_item_key,
                "agent_mode": str(agent_mode),
                "reasoning_effort": str(level),
                "provider_id": "",
            },
        },
        "client_meta": {
            "local_conversation_id": local_conversation_id,
            "conversation_id": "",
            "bot_id": cfg["upstream"].get("bot_id") or DEFAULT_BOT_ID,
            "last_section_id": "",
            "last_message_index": None,
            "local_permissions": [
                {"permission_name": "ACCESS_COARSE_LOCATION", "status": 1},
                {"permission_name": "ACCESS_FINE_LOCATION", "status": 1},
                {"permission_name": "ACCESS_BACKGROUND_LOCATION", "status": 1},
            ],
        },
        "user_context": [],
        "ext": ext,
    }


def build_legacy_body(prompt: str, preset, identity: DoubaoIdentity, cfg: dict, deep_think: bool | None = None) -> dict:
    """Old endpoint body: messages[{content_type:2001, content:'{"text":...}'}] + completion_option.

    The legacy wire has no model_item_key / mode_id / reasoning_effort; it only carries the
    legacy deep_think boolean, so a fallback loses model selection and thinking semantics.
    """
    if deep_think is None:
        deep_think = bool(preset.deep_think) if preset is not None else False
    return {
        "messages": [{"content_type": 2001, "content": json.dumps({"text": prompt}, ensure_ascii=False)}],
        "completion_option": {
            "is_regen": False,
            "with_suggest": False,
            "need_create_conversation": True,
            "launch_stage": 1,
            "is_replace": False,
            "is_delete": False,
            "suggest_style": 1,
            "deep_think": bool(deep_think),
        },
        "conversation_id": "0",
        "local_conversation_id": "local_" + uid(),
        "bot_id": cfg["upstream"].get("bot_id") or DEFAULT_BOT_ID,
        "stream": True,
    }


# --------------------------------- errors ----------------------------------

class StreamError(Exception):
    def __init__(self, message: str, code=None, kind: str = "server", decision=None, extra=None):
        super().__init__(message)
        self.code = code
        self.kind = kind          # invalid | verify | rate_limit | auth | param | content_blocked | not_found | server
        self.decision = decision
        self.extra = extra or {}


def is_content_moderation(text: str) -> bool:
    return bool(CONTENT_MODERATION_RE.search(str(text or "")))


def classify_stream_error(code, message: str, decision=None) -> StreamError:
    msg = str(message or "unknown upstream error")
    code_s = str(code) if code is not None else ""
    if is_content_moderation(msg) or str(code_s) == "710022006":
        return StreamError(msg, code, "content_blocked", decision)
    if code_s.startswith("710012") or code_s in ("401", "401000"):
        return StreamError(msg, code, "auth", decision)
    if code_s.startswith("710022"):
        is_slider = isinstance(decision, dict) and decision.get("type") == "verify" and decision.get("subtype") == "slide"
        if is_slider or re.search(r"验证|verify|captcha|滑块", msg, re.I):
            return StreamError(msg, code, "verify", decision)
        return StreamError(msg, code, "rate_limit", decision)
    if code_s.startswith("710020") or code_s in ("400", "422"):
        return StreamError(msg, code, "param", decision)
    if "rate limit" in msg.lower() or "too many requests" in msg.lower():
        return StreamError(msg, code, "rate_limit", decision)
    return StreamError(msg, code, "server", decision)


def classify_http_failure(status: int, body_text: str) -> StreamError:
    text = str(body_text or "")
    code = None
    msg = text[:400]
    try:
        obj = json.loads(text)
        if isinstance(obj, dict):
            cand = obj
            for key in ("data", "error", "extra"):
                if isinstance(cand.get(key), dict):
                    cand = cand[key]
            for k in ("code", "error_code", "status_code"):
                if cand.get(k) is not None:
                    code = cand.get(k)
                    break
            for k in ("message", "msg", "error_msg", "error"):
                v = cand.get(k)
                if isinstance(v, str) and v:
                    msg = v
                    break
    except Exception:
        pass
    code_s = str(code) if code is not None else ""
    if status == 401 or code_s.startswith("710012"):
        return StreamError(msg, code, "auth")
    if code_s.startswith("710022"):
        if re.search(r"验证|verify|captcha|滑块", msg, re.I):
            return StreamError(msg, code, "verify")
        return StreamError(msg, code, "rate_limit")
    if is_content_moderation(msg):
        return StreamError(msg, code, "content_blocked")
    if status in (400, 422) or code_s.startswith("710020"):
        return StreamError(msg, code, "param")
    if status == 404:
        return StreamError(msg, code, "not_found")
    if status == 429:
        return StreamError(msg, code, "rate_limit")
    return StreamError(msg, code, "server")


# ------------------------------ SSE frame splitter -------------------------

class SseFrameParser:
    """Line-based splitter for three-line frames (`id:` / `event:` / `data:` / blank)."""

    def __init__(self):
        self.buffer = ""
        self.event = ""
        self.event_id = ""
        self.data_lines: list[str] = []

    def _flush(self):
        if not self.data_lines and not self.event:
            return None
        frame = {"id": self.event_id or None, "event": self.event, "data": "\n".join(self.data_lines)}
        self.event = ""
        self.event_id = ""
        self.data_lines = []
        return frame

    def feed(self, text: str) -> list:
        frames = []
        self.buffer += text
        while "\n" in self.buffer:
            line, self.buffer = self.buffer.split("\n", 1)
            if line.endswith("\r"):
                line = line[:-1]
            if line == "":
                f = self._flush()
                if f:
                    frames.append(f)
                continue
            if line.startswith(":"):
                continue
            if ":" in line:
                field, value = line.split(":", 1)
                if value.startswith(" "):
                    value = value[1:]
            else:
                field, value = line, ""
            if field == "event":
                self.event = value.strip()
            elif field == "data":
                self.data_lines.append(value)
            elif field == "id":
                self.event_id = value.strip()
        return frames

    def finish(self) -> list:
        frames = []
        if self.buffer:
            tail = self.buffer
            self.buffer = ""
            for line in tail.split("\n"):
                line = line.rstrip("\r")
                if line.startswith("event:"):
                    self.event = line[6:].strip()
                elif line.startswith("data:"):
                    self.data_lines.append(line[5:].lstrip())
        f = self._flush()
        if f:
            frames.append(f)
        return frames


# --------------------------- block collector (main) ------------------------

class BlockCollector:
    """Collect text / thinking / image increments from Doubao content_block patches."""

    def __init__(self):
        self.thinking_ids: set[str] = set()
        self.last_texts: dict[str, str] = {}
        self.cumulative: set[str] = set()
        self.last_summaries: dict[str, str] = {}
        self.active_target: str | None = None
        self.saw_thinking = False
        self.image_keys: set[str] = set()
        self.pending_images: list[str] = []
        self.pending_image_keys: set[str] = set()

    def _collect_images(self, block_type: int, content: dict, images: list):
        urls = _image_urls_from_block(block_type, content)
        if not urls:
            return
        if block_type == GEN_IMAGE_BLOCK_TYPE:
            # 10010 carries a watermarked/downscaled preview. Hold it until the
            # stream ends; a 2074/10084 block with the original asset supersedes it.
            for url in urls:
                key = _image_asset_key(url)
                if key not in self.image_keys and key not in self.pending_image_keys:
                    self.pending_image_keys.add(key)
                    self.pending_images.append(url)
            return
        self.pending_images.clear()
        self.pending_image_keys.clear()
        for url in urls:
            key = _image_asset_key(url)
            if key not in self.image_keys:
                self.image_keys.add(key)
                images.append(url)

    def flush_pending_images(self) -> list:
        out = []
        for url in self.pending_images:
            key = _image_asset_key(url)
            if key not in self.image_keys:
                self.image_keys.add(key)
                out.append(url)
        self.pending_images.clear()
        self.pending_image_keys.clear()
        return out

    @staticmethod
    def _snapshot_delta(prev: str, new: str) -> str:
        if prev == "":
            return new
        if new == prev:
            return ""
        if new.startswith(prev):
            return new[len(prev):]
        # longest suffix of prev that is a prefix of new
        for n in range(min(len(prev), len(new), 2048), 0, -1):
            if prev.endswith(new[:n]):
                return new[n:]
        return new

    def collect(self, node, thinking: list, answer: list, images: list, depth: int = 0):
        if isinstance(node, list):
            for item in node:
                self.collect(item, thinking, answer, images, depth)
            return
        if not isinstance(node, dict):
            return
        block_type = node.get("block_type")
        if isinstance(block_type, int):
            block_id = node.get("block_id") if isinstance(node.get("block_id"), str) and node.get("block_id") else None
            parent_id = node.get("parent_id") if isinstance(node.get("parent_id"), str) else ""
            is_thinking = block_type == THINKING_BLOCK_TYPE or (parent_id != "" and parent_id in self.thinking_ids)
            if block_type == THINKING_BLOCK_TYPE and block_id:
                self.thinking_ids.add(block_id)
            content = node.get("content") if isinstance(node.get("content"), dict) else {}
            self._collect_images(block_type, content, images)
            tb = content.get("text_block") if isinstance(content.get("text_block"), dict) else None
            th = content.get("thinking_block") if isinstance(content.get("thinking_block"), dict) else None
            if is_thinking:
                if th is not None:
                    title = th.get("finish_title") or th.get("unfold_streaming_title") or th.get("streaming_title")
                    if isinstance(title, str) and title.strip() and not PLACEHOLDER_THINKING_TITLE_RE.match(title.strip()):
                        key = f"{block_id or '__thinking__'}:title"
                        if self.last_summaries.get(key) != title:
                            self.last_summaries[key] = title
                            self.saw_thinking = True
                            thinking.append(f"{title}\n\n")
                if tb is not None:
                    text = tb.get("text")
                    if isinstance(text, str) and text != "":
                        self.saw_thinking = True
                        self._emit_thinking(thinking, block_id or "__thinking_text__", text)
                    else:
                        summary = tb.get("summary")
                        if isinstance(summary, str) and summary.strip() and not PLACEHOLDER_THINKING_TITLE_RE.match(summary.strip()):
                            self.saw_thinking = True
                            key = (block_id or parent_id or "__thinking_summary__") + ":summary"
                            prev = self.last_summaries.get(key, "")
                            if summary != prev:
                                delta = self._snapshot_delta(prev, summary) if prev else summary
                                self.last_summaries[key] = summary
                                if delta:
                                    thinking.append(delta)
                if isinstance(tb, dict) and isinstance(tb.get("text"), str) and tb.get("text") != "" and node.get("is_finish") is not True:
                    self.active_target = "thinking"
                elif block_type != THINKING_BLOCK_TYPE and node.get("is_finish") is not True:
                    self.active_target = "thinking"
                elif block_type == THINKING_BLOCK_TYPE and self.active_target is None and node.get("is_finish") is not True:
                    self.active_target = "thinking"
            else:
                if tb is not None:
                    text = tb.get("text")
                    if isinstance(text, str) and text != "":
                        key = block_id or "__answer__"
                        prev = self.last_texts.get(key, "")
                        if prev and text.startswith(prev):
                            self.cumulative.add(key)
                        if key in self.cumulative:
                            delta = self._snapshot_delta(prev, text)
                            self.last_texts[key] = text
                            if delta:
                                answer.append(delta)
                        else:
                            self.last_texts[key] = prev + text if prev and not text.startswith(prev) else text
                            answer.append(text)
                    self.active_target = "answer"
        elif isinstance(node, dict) and isinstance(node.get("text"), str) and node.get("text") != "" \
                and "content_block" not in node and "message" not in node \
                and (isinstance(node.get("id"), str) or (depth == 0 and "block_type" not in node and "icon_url" not in node)):
            # CHUNK_DELTA shape {text, id?}
            text = node["text"]
            bid = node.get("id") if isinstance(node.get("id"), str) else None
            is_thinking = (bid in self.thinking_ids) if bid else self.active_target == "thinking"
            if is_thinking:
                self.saw_thinking = True
                self._emit_thinking(thinking, bid or "__thinking_delta__", text, delta_style=True)
            else:
                key = bid or "__answer__"
                prev = self.last_texts.get(key, "")
                if prev and text.startswith(prev):
                    self.cumulative.add(key)
                if key in self.cumulative:
                    delta = self._snapshot_delta(prev, text)
                    self.last_texts[key] = text
                    if delta:
                        answer.append(delta)
                else:
                    self.last_texts[key] = prev + text
                    answer.append(text)
            return
        for v in node.values():
            self.collect(v, thinking, answer, images, depth + 1)

    def _emit_thinking(self, thinking: list, key: str, text: str, delta_style: bool = False):
        prev = self.last_texts.get(key, "")
        if delta_style:
            self.last_texts[key] = prev + text
            thinking.append(text)
            return
        if prev and text.startswith(prev):
            self.cumulative.add(key)
        if key in self.cumulative:
            delta = self._snapshot_delta(prev, text)
            self.last_texts[key] = text
            if delta:
                thinking.append(delta)
        else:
            self.last_texts[key] = text
            thinking.append(text)

    def chunk_delta(self, payload: dict, thinking: list, answer: list):
        self.collect(payload, thinking, answer, [])


def _image_asset_key(url: str) -> str:
    """Identity of the generated asset, ignoring signed/template URL variants."""
    try:
        path = urllib.parse.urlparse(url).path or url
    except Exception:
        path = url
    return path.split("~", 1)[0]


def _first_url(value) -> str | None:
    if isinstance(value, str) and value:
        return value
    if isinstance(value, list):
        for item in value:
            if isinstance(item, str) and item:
                return item
            if isinstance(item, dict):
                for key in ("url", "uri"):
                    u = item.get(key)
                    if isinstance(u, str) and u:
                        return u
    return None


def _image_urls_from_block(block_type: int, content: dict) -> list[str]:
    if block_type == CREATION_BLOCK_TYPE:
        block = content.get("creation_block")
        raws = block.get("creations") if isinstance(block, dict) else None
    elif block_type == GEN_IMAGE_BLOCK_TYPE:
        block = content.get("gen_image_block")
        raws = block.get("images") if isinstance(block, dict) else None
    elif block_type == RICH_MEDIA_LAYOUT_BLOCK_TYPE:
        block = content.get("rich_media_layout_block")
        raws = block.get("media") if isinstance(block, dict) else None
    else:
        return []
    if not isinstance(raws, list):
        return []
    urls = []
    for raw in raws:
        if not isinstance(raw, dict):
            continue
        if block_type == GEN_IMAGE_BLOCK_TYPE:
            # 10010 gen_image_block.images[]: {uri, thumb_url, full_size_url[]}
            url = _first_url(raw.get("full_size_url")) or _first_url(raw.get("uri")) or _image_url_of(raw)
        else:
            # 2074 creation_block.creations[] and 10084 rich_media_layout_block.media[]
            # both nest the artwork under image / creation.image.
            url = _image_url_of(raw)
        if url:
            urls.append(url)
    return urls


def _image_url_of(raw) -> str | None:
    if not isinstance(raw, dict):
        return None
    image = raw.get("image")
    if not isinstance(image, dict):
        creation = raw.get("creation")
        if isinstance(creation, dict):
            image = creation.get("image")
    if not isinstance(image, dict):
        return None
    for key in ("image_ori_raw", "image_ori", "image_preview", "image_thumb"):
        node = image.get(key)
        if isinstance(node, dict) and isinstance(node.get("url"), str) and node["url"]:
            return node["url"]
    return _first_url(image.get("url")) or _first_url(image.get("uri"))


# --------------------------- usage extraction helper -----------------------

def _norm_usage(u) -> dict | None:
    if not isinstance(u, dict):
        return None
    p = u.get("prompt_tokens", u.get("input_tokens"))
    c = u.get("completion_tokens", u.get("output_tokens"))
    if not isinstance(p, (int, float)) and not isinstance(c, (int, float)):
        return None
    p = int(p or 0)
    c = int(c or 0)
    total = u.get("total_tokens")
    out = {"prompt_tokens": p, "completion_tokens": c, "total_tokens": int(total) if isinstance(total, (int, float)) else p + c}
    detail = {}
    rt = u.get("reasoning_tokens")
    if isinstance(rt, (int, float)) and rt > 0:
        detail["reasoning_tokens"] = int(rt)
    if detail:
        out["completion_tokens_details"] = detail
    cached = u.get("cache_read_input_tokens", u.get("cached_tokens"))
    if isinstance(cached, (int, float)) and cached > 0:
        out["prompt_tokens_details"] = {"cached_tokens": int(cached)}
    return out


def _find_usage(obj, depth=0):
    if depth > 5:
        return None
    if isinstance(obj, dict):
        u = _norm_usage(obj)
        if u:
            return u
        for key in ("usage", "token_usage", "stream_usage", "usage_info"):
            if isinstance(obj.get(key), dict):
                u = _norm_usage(obj[key])
                if u:
                    return u
        for v in obj.values():
            if isinstance(v, (dict, list)):
                u = _find_usage(v, depth + 1)
                if u:
                    return u
    elif isinstance(obj, list):
        for v in obj:
            if isinstance(v, (dict, list)):
                u = _find_usage(v, depth + 1)
                if u:
                    return u
    return None


# ------------------------------ main SSE decoder ---------------------------

class MainStreamDecoder:
    """Feed raw bytes/text; get normalized parts.

    parts: ('meta', dict) ('reasoning', str) ('content', str) ('usage', dict)
           ('finish', dict) ('error', StreamError) ('end', dict)
    """

    def __init__(self):
        self.parser = SseFrameParser()
        self.blocks = BlockCollector()
        self.events_seen: list[str] = []
        self.conversation_id = ""
        self.question_id = ""
        self.message_id = ""
        self.finish_raw = ""
        self.finish_reason_chat = ""
        self.intention_agent = ""
        self.telemetry_usage = None
        self.ended = False
        self.frames = 0

    def feed(self, chunk: bytes | str):
        text = chunk.decode("utf-8", "replace") if isinstance(chunk, (bytes, bytearray)) else str(chunk)
        frames = self.parser.feed(text)
        return self._handle_frames(frames)

    def finish(self):
        out = self._handle_frames(self.parser.finish())
        pending = self.blocks.flush_pending_images()
        if pending:
            out.append(("images", pending))
        return out

    def _handle_frames(self, frames):
        out = []
        for frame in frames:
            out.extend(self._handle_frame(frame))
        return out

    def _handle_frame(self, frame: dict):
        out = []
        name = str(frame.get("event") or "").strip()
        data = frame.get("data") or ""
        if not data:
            return out
        try:
            payload = json.loads(data)
        except Exception:
            return out
        if not isinstance(payload, dict):
            return out
        self.frames += 1
        if name:
            self.events_seen.append(name)

        u = _find_usage(payload)
        if u and not self.telemetry_usage:
            self.telemetry_usage = u
            out.append(("usage", u))

        if name == "STREAM_ERROR":
            code = payload.get("error_code")
            msg = payload.get("error_msg") or payload.get("message") or "unknown stream error"
            decision = ((payload.get("extra") or {}).get("decision")) if isinstance(payload.get("extra"), dict) else None
            out.append(("error", classify_stream_error(code, msg, decision)))
            self.ended = True
            return out

        if name == "SSE_ACK":
            ack = payload.get("ack_client_meta") if isinstance(payload.get("ack_client_meta"), dict) else {}
            self.conversation_id = str(ack.get("conversation_id") or self.conversation_id or "")
            ql = payload.get("query_list")
            if isinstance(ql, list) and ql and isinstance(ql[0], dict):
                self.question_id = str(ql[0].get("question_id") or self.question_id or "")
                self.message_id = self.question_id
            out.append(("meta", {"conversation_id": self.conversation_id, "question_id": self.question_id}))
            return out

        if name == "FULL_MSG_NOTIFY":
            return out

        if name == "STREAM_MSG_NOTIFY":
            record = payload.get("content") if isinstance(payload.get("content"), dict) else {}
            ext = record.get("ext") if isinstance(record.get("ext"), dict) else {}
            agent = ext.get("intention_agent_name")
            if isinstance(agent, str) and agent:
                self.intention_agent = agent
            thinking, answer, images = [], [], []
            self.blocks.collect(record.get("content_block"), thinking, answer, images)
            for t in thinking:
                if t:
                    out.append(("reasoning", t))
            for t in answer:
                if t:
                    out.append(("content", t))
            if images:
                out.append(("images", images))
            return out

        if name in ("STREAM_CHUNK", "CHUNK_DELTA"):
            thinking, answer, images = [], [], []
            if name == "CHUNK_DELTA":
                self.blocks.chunk_delta(payload, thinking, answer)
            else:
                ops = payload.get("patch_op")
                if isinstance(ops, list):
                    for op in ops:
                        if not isinstance(op, dict):
                            continue
                        pv = op.get("patch_value") if isinstance(op.get("patch_value"), dict) else {}
                        if "content_block" in pv:
                            self.blocks.collect(pv.get("content_block"), thinking, answer, images)
                        if isinstance(pv.get("ext"), dict):
                            self._absorb_ext(pv["ext"], out)
                elif "content_block" in payload:
                    self.blocks.collect(payload.get("content_block"), thinking, answer, images)
                if isinstance(payload.get("ext"), dict):
                    self._absorb_ext(payload["ext"], out)
                # telemetry in patch-level ext
                for op in payload.get("patch_op") or []:
                    if isinstance(op, dict) and isinstance(op.get("patch_value"), dict) and isinstance(op["patch_value"].get("ext"), dict):
                        self._absorb_ext(op["patch_value"]["ext"], out)
            for t in thinking:
                if t:
                    out.append(("reasoning", t))
            for t in answer:
                if t:
                    out.append(("content", t))
            if images:
                out.append(("images", images))
            return out

        if name == "SSE_REPLY_END":
            end_type = payload.get("end_type")
            if isinstance(end_type, int):
                if end_type in (1, 2, 3):
                    self.ended = True
                    pending = self.blocks.flush_pending_images()
                    if pending:
                        out.append(("images", pending))
                    out.append(("end", {"end_type": end_type}))
            return out

        # SSE_HEARTBEAT, STREAM_TIMEOUT_CONTROL and unknown events are ignored
        return out

    def _absorb_ext(self, ext: dict, out: list):
        u = _find_usage(ext)
        if u and not self.telemetry_usage:
            self.telemetry_usage = u
            out.append(("usage", u))
        fr = ext.get("finish_reason_chat")
        if isinstance(fr, str) and fr:
            self.finish_reason_chat = fr
        if ext.get("is_finish") in ("1", 1, True) and not self.finish_raw:
            self.finish_raw = "stop"


# ----------------------------- legacy SSE decoder --------------------------

class LegacyStreamDecoder:
    """Old /samantha/chat/completion wire: `data: {event_type, event_data}` frames."""

    def __init__(self):
        self.buffer = ""
        self.frames = 0
        self.full_text = ""
        self.emitted_len = 0
        self.ended = False
        self.message_id = ""
        self.conversation_id = ""
        self.done_event = False

    def feed(self, chunk: bytes | str):
        text = chunk.decode("utf-8", "replace") if isinstance(chunk, (bytes, bytearray)) else str(chunk)
        self.buffer += text
        out = []
        while "\n" in self.buffer:
            line, self.buffer = self.buffer.split("\n", 1)
            line = line.rstrip("\r")
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if data == "[DONE]":
                self.done_event = True
                self.ended = True
                out.append(("end", {"end_type": 0}))
                continue
            try:
                frame = json.loads(data)
            except Exception:
                continue
            out.extend(self._handle(frame))
        return out

    def finish(self):
        return []

    def _handle(self, frame: dict):
        out = []
        if not isinstance(frame, dict):
            return out
        et = frame.get("event_type")
        raw = frame.get("event_data")
        ed = raw
        if isinstance(raw, str):
            try:
                ed = json.loads(raw)
            except Exception:
                ed = raw
        if not isinstance(ed, dict):
            return out
        self.frames += 1
        if et == 2002:
            self.message_id = str(ed.get("message_id") or "")
            self.conversation_id = str(ed.get("conversation_id") or "")
            out.append(("meta", {"conversation_id": self.conversation_id, "question_id": self.message_id}))
            return out
        if et == 2003:
            self.ended = True
            out.append(("end", {"end_type": 1}))
            return out
        if et == 2001:
            msg = ed.get("message")
            if isinstance(msg, str):
                try:
                    msg = json.loads(msg)
                except Exception:
                    msg = {}
            if not isinstance(msg, dict):
                msg = {}
            content_raw = msg.get("content")
            content = content_raw
            if isinstance(content_raw, str):
                try:
                    content = json.loads(content_raw)
                except Exception:
                    content = {"text": content_raw}
            if not isinstance(content, dict):
                content = {}
            text = content.get("text")
            reasoning = content.get("reasoning_content") or content.get("thinking")
            if isinstance(reasoning, str) and reasoning:
                out.append(("reasoning", reasoning))
            is_delta = msg.get("is_delta", ed.get("is_delta", True))
            is_finish = bool(msg.get("is_finish") or ed.get("is_finish"))
            if isinstance(text, str) and text:
                if is_delta:
                    # A legacy delta stream may still restate the opening text; de-dup cumulative prefixes.
                    if self.emitted_len and text.startswith(self.full_text[:self.emitted_len]) and len(text) > self.emitted_len:
                        delta = text[self.emitted_len:]
                    else:
                        delta = text
                    self.full_text += delta
                    self.emitted_len = len(self.full_text)
                    if delta:
                        out.append(("content", delta))
                else:
                    new_full = text
                    if new_full.startswith(self.full_text):
                        delta = new_full[len(self.full_text):]
                    elif self.full_text and new_full == self.full_text:
                        delta = ""
                    else:
                        delta = new_full[self.emitted_len:] if new_full.startswith(self.full_text[:self.emitted_len]) else new_full
                    self.full_text = new_full if new_full.startswith(self.full_text) or not self.full_text else self.full_text + new_full
                    self.emitted_len = len(self.full_text)
                    if delta:
                        out.append(("content", delta))
            if is_finish:
                out.append(("finish", {"reason": "stop"}))
            return out
        return out


# --------------------------- fallback decision -----------------------------

def fallback_eligible(error: StreamError | None, *, has_attachments: bool = False,
                      fallback_mode: str = "auto", status: int | None = None,
                      non_sse: bool = False, network: bool = False, protocol_error: bool = False) -> bool:
    """Fallback discipline (auto): only 404 / non-SSE / network / protocol errors; never for
    risk (710022xxx), auth (401/710012xxx), param (400/422); never for attachments."""
    if fallback_mode != "auto":
        return False
    if has_attachments:
        return False
    if error is not None:
        if error.kind in ("verify", "rate_limit", "auth", "param", "content_blocked", "invalid"):
            return False
        if status == 404 or error.kind == "not_found":
            return True
        code = str(error.code or "")
        if code.startswith("710022") or code.startswith("710012"):
            return False
    if status == 404:
        return True
    if non_sse or network or protocol_error:
        return True
    return False


def retry_after_seconds(kind: str, cooldowns: dict) -> int:
    if kind == "auth":
        return int(cooldowns.get("invalid_seconds", 43200))
    if kind == "verify":
        return int(cooldowns.get("verify_seconds", 1800))
    if kind == "rate_limit":
        return int(cooldowns.get("rate_limit_seconds", 180))
    return 0
