"""Model discovery + DoubaoModelPreset mapping layer.

Discovery sources, newest first:
  1. HTTP: POST {base}/alice/slot/action_bar_v3/brief_list  (menu_conf_v2.model_list.item_list)
  2. Desktop client Preferences cache:
       Default/Preferences -> saman.local_storage_for_web['frontend-request-cache']
       -> *_BriefListRequestCache* -> data.modeSelectData.menuConfV2.model_list.item_list
  3. Last good snapshot in data/models.json
  4. Minimal built-in fallback

A failed refresh never clears the list: the previous snapshot stays active.
"""
from __future__ import annotations

import json
import os
import re
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

from .config import data_dir

EFFORT_WORDS = {
    "low": 3, "light": 3, "低": 3, "3": 3,
    "medium": 4, "mid": 4, "中": 4, "4": 4,
    "high": 5, "高": 5, "5": 5,
    "xhigh": 6, "extra_high": 6, "极高": 6, "6": 6,
    "max": 7, "最高": 7, "7": 7,
    "auto": 8, "自动": 8, "8": 8,
}

NAME_SLUGS = {
    "自动": "auto", "快速": "fast", "专家": "expert",
    "豆包 2.2 Turbo": "2.2-turbo", "豆包 2.1 Pro": "2.1-pro", "豆包 2.1 Lite": "2.1-lite",
    "DeepSeek V4.1 Flash": "deepseek-v4.1-flash", "DeepSeek V4 Pro": "deepseek-v4-pro",
    "Kimi K3.1 Pro 高速": "kimi-k3.1-pro-fast", "Kimi K3.1 Pro": "kimi-k3.1-pro", "Kimi K3": "kimi-k3",
    "Qwen 4 Max": "qwen-4-max", "Qwen 3.8 Max": "qwen-3.8-max", "Qwen 3.8 Flash": "qwen-3.8-flash",
    "GLM 5.4": "glm-5.4", "GLM 5.3": "glm-5.3", "GLM 5.3 Flash": "glm-5.3-flash",
    "MiniMax M4": "minimax-m4", "MiniMax M4 高速": "minimax-m4-fast",
    "MiMo V2.6 Pro": "mimo-v2.6-pro", "MiMo V2.6 Flash": "mimo-v2.6-flash",
    "Step 5": "step-5",
}

ONE_MILLION_CONTEXT = 1_000_000
# DISABLED until verified against a real client-side 1M toggle capture.
# Live client usage showed all gateway-created sessions were 256K (with
# input_token_limit=256k, no memory_profile_key) or 300K (with the guessed
# model_config.memory_profile_key="1m"), never 1M. The menu snapshot contains
# no context_length_config, so "1m" was inferred from a model-name regex and
# never confirmed on the wire. Keep the pattern table for when a real capture
# identifies the true field; flipping this to True restores the old behaviour.
ONE_MILLION_WIRE_ENABLED = False
ONE_MILLION_KEY_PATTERNS = [
    r"^person-deepseek-v4[.-]1-flash(?:-|$)",
    r"^person-deepseek-v4-pro(?:-|$)",
    r"^person-glm-5-3(?:-flash)?(?:-|$)",
    r"^person-glm-5-4(?:-|$)",
    r"^person-kimi-k3(?:-1-pro(?:-highspeed)?)?(?:-|$)",
    r"^qwen4-max(?:-|$)",
    r"^mimo-v2-6-flash(?:-|$)",
]


def is_one_million(item: dict, key: str = "") -> bool:
    opts = item.get("context_length_config")
    opts = opts.get("option_list") if isinstance(opts, dict) else None
    if isinstance(opts, list) and opts:
        return any(isinstance(o, dict) and o.get("key") == "1m" for o in opts)
    key = str(key or item.get("model_item_key") or "")
    return any(re.match(pat, key) for pat in ONE_MILLION_KEY_PATTERNS)


STATIC_FALLBACK_ENTRIES = [
    {"name": "快速", "model_item_key": "0", "default_mode": "1", "reasoning_effort_config": {"default_level": 3, "option_list": [{"level": 3, "name": "低"}, {"level": 4, "name": "中"}, {"level": 5, "name": "高"}]}},
    {"name": "专家", "model_item_key": "3", "default_mode": "1", "reasoning_effort_config": {"default_level": 4, "option_list": [{"level": 3, "name": "低"}, {"level": 4, "name": "中"}, {"level": 5, "name": "高"}]}},
    {"name": "自动", "model_item_key": "9", "default_mode": "3", "reasoning_effort_config": {"default_level": 8, "option_list": [{"level": 8, "name": "自动"}, {"level": 3, "name": "低"}, {"level": 4, "name": "中"}, {"level": 5, "name": "高"}]}},
    {"name": "豆包 2.1 Lite", "model_item_key": "seed-lite-7b", "default_mode": "3", "reasoning_effort_config": {"default_level": 8, "option_list": [{"level": 8, "name": "自动"}, {"level": 3, "name": "低"}, {"level": 4, "name": "中"}, {"level": 5, "name": "高"}]}},
    {"name": "豆包 2.1 Pro", "model_item_key": "5", "default_mode": "3", "reasoning_effort_config": {"default_level": 5, "option_list": [{"level": 3, "name": "低"}, {"level": 4, "name": "中"}, {"level": 5, "name": "高"}]}},
]


class ModelCatalogError(RuntimeError):
    pass


class ModelDisabledError(ModelCatalogError):
    pass


@dataclass
class DoubaoModelPreset:
    id: str
    name: str
    model_item_key: str
    menu_type: str          # need_deep_think | use_deep_think
    agent_mode: int         # 2 聊天 / 1 工作任务
    mode_id: str            # "1" 对话 / "3" 工作任务
    reasoning_effort: int   # default_level, e.g. 3/4/5/6/7/8
    reasoning_options: list = field(default_factory=list)
    deep_think: bool = False
    model_extra_params: dict = field(default_factory=dict)
    menu_extra_params: dict = field(default_factory=dict)
    task_only: bool = False
    rate: dict | None = None
    tag_list: list = field(default_factory=list)
    conversation_mode: str = ""
    source: str = "http"
    fetched_at: float = 0.0
    raw_key: str = ""
    context_window: int = 0
    memory_profile_key: str = ""
    acp_model_id: str = ""

    @property
    def is_work(self) -> bool:
        return self.mode_id == "3"

    def option_levels(self):
        return [int(o["level"]) for o in self.reasoning_options if isinstance(o, dict) and isinstance(o.get("level"), int)]

    def pick_effort(self, requested=None, default_override=None) -> int:
        levels = self.option_levels()
        fallback = int(default_override) if isinstance(default_override, (int, float)) and int(default_override) > 0 else int(self.reasoning_effort or 5)
        if requested is None or requested == "":
            if not levels:
                return fallback
            return fallback if fallback in levels else min(levels, key=lambda x: (abs(x - fallback), -x))
        if isinstance(requested, bool):
            requested = None
        elif isinstance(requested, (int, float)):
            want = int(requested)
        else:
            s = str(requested).strip().lower()
            if s in EFFORT_WORDS:
                want = EFFORT_WORDS[s]
            elif s.isdigit():
                want = int(s)
            else:
                want = None
        if want is None:
            if not levels:
                return fallback
            return fallback if fallback in levels else min(levels, key=lambda x: (abs(x - fallback), -x))
        if not levels:
            return want
        if want in levels:
            return want
        return min(levels, key=lambda x: (abs(x - want), -x))

    def to_public(self, created: int) -> dict:
        return {
            "id": self.id,
            "object": "model",
            "created": created,
            "owned_by": "doubao",
            "name": self.name,
            "display_name": self.name,
            "mode": "work" if self.is_work else "chat",
            "mode_id": self.mode_id,
            "agent_mode": self.agent_mode,
            "menu_type": self.menu_type,
            "task_only": self.task_only,
            "reasoning": {
                "default": self.reasoning_effort,
                "options": self.reasoning_options,
                "supported": bool(self.reasoning_options),
            },
            "deep_think_default": self.deep_think,
            "model_extra_params": self.model_extra_params,
            "context_window": self.context_window or 256000,
            "one_million": self.memory_profile_key == "1m",
            **({"memory_profile_key": self.memory_profile_key} if self.memory_profile_key else {}),
            **({"acp_model_id": self.acp_model_id} if self.acp_model_id else {}),
            **({"rate": self.rate} if self.rate else {}),
        }


def slug_for(name: str, key: str = "") -> str:
    if name in NAME_SLUGS:
        return NAME_SLUGS[name]
    s = name.strip().lower()
    s = s.replace("高速", " fast").replace("豆包", "doubao").replace("专家", "expert").replace("自动", "auto").replace("快速", "fast")
    s = re.sub(r"[^a-z0-9.]+", "-", s).strip("-")
    if not s:
        s = "m" + re.sub(r"[^a-z0-9]", "", __import__("hashlib").md5(key.encode("utf-8")).hexdigest())[:6]
    return s


def _as_int(v, default=None):
    if isinstance(v, bool):
        return default
    if isinstance(v, (int, float)):
        return int(v)
    if isinstance(v, str) and re.match(r"^-?\d+(\.\d+)?$", v.strip()):
        return int(float(v.strip()))
    return default


def Number(v, default=0):
    try:
        n = int(v)
        return n if n > 0 else default
    except (TypeError, ValueError):
        return default


def parse_menu_items(items, source: str, fetched_at: float, cfg=None) -> list:
    """Turn menu_conf_v2.model_list.item_list entries into DoubaoModelPreset objects."""
    out = []
    seen = set()
    if not isinstance(items, list):
        return out
    for item in items:
        if not isinstance(item, dict):
            continue
        key = item.get("model_item_key")
        name = item.get("name")
        if not isinstance(key, str) or not key or not isinstance(name, str) or not name.strip():
            continue
        if key in seen:
            continue
        seen.add(key)
        mode = str(item.get("default_mode") or item.get("mode") or "1")
        is_work = mode == "3"
        rc = item.get("reasoning_effort_config") if isinstance(item.get("reasoning_effort_config"), dict) else {}
        options = []
        for opt in (rc.get("option_list") or []):
            if isinstance(opt, dict) and _as_int(opt.get("level")) is not None and isinstance(opt.get("name"), str):
                lvl = _as_int(opt.get("level"))
                if not any(o["level"] == lvl for o in options):
                    options.append({"level": lvl, "name": opt["name"]})
        default_level = _as_int(rc.get("default_level")) or (5 if is_work else 3)
        tag_list = item.get("tag_list") if isinstance(item.get("tag_list"), list) else []
        rate = None
        for tag in tag_list:
            if isinstance(tag, dict) and isinstance(tag.get("text"), str) and tag["text"].strip():
                text = tag["text"].strip()
                rate = {"text": text, "kind": "ratio" if re.match(r"^[\d.]+x$", text, re.I) else "promo"}
                break
        menu_extra = item.get("model_extra_params") if isinstance(item.get("model_extra_params"), dict) else {}
        wire_extra = {}
        if is_work:
            wire_extra["input_token_limit"] = "256k"
            if key == "seed-lite-7b":
                level_id = next((o for o in ("low", "mid", "high", "xhigh", "max") if True), "high")
                rev = {3: "low", 4: "mid", 5: "high", 6: "xhigh", 7: "max"}
                wire_extra["reasoning_effort"] = rev.get(default_level, "high")
        slug = slug_for(name, key)
        one_million = is_one_million(item, key)
        ctx = item.get("context_window_tokens") if isinstance(item.get("context_window_tokens"), dict) else {}
        window = Number(ctx.get("max")) or Number(ctx.get("dev")) or 256000
        preset = DoubaoModelPreset(
            id=f"doubao-{slug}",
            name=name.strip(),
            model_item_key=key,
            menu_type="need_deep_think" if is_work else "use_deep_think",
            agent_mode=1 if is_work else 2,
            mode_id="3" if is_work else "1",
            reasoning_effort=default_level,
            reasoning_options=options,
            deep_think=is_work,
            model_extra_params=wire_extra,
            menu_extra_params=dict(menu_extra),
            task_only=is_work,
            rate=rate,
            tag_list=tag_list,
            conversation_mode="2" if is_work else "",
            source=source,
            fetched_at=fetched_at,
            raw_key=key,
            context_window=ONE_MILLION_CONTEXT if (one_million and ONE_MILLION_WIRE_ENABLED) else window,
            memory_profile_key="1m" if (one_million and ONE_MILLION_WIRE_ENABLED) else "",
        )
        out.append(preset)
    return out


def parse_brief_list_payload(payload: dict) -> list:
    data = payload.get("data") if isinstance(payload, dict) else None
    entries = data.get("entry_list") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        return []
    ordered = [e for e in entries if isinstance(e, dict) and e.get("action_bar_key") == "coco_deep_thinking"] + \
              [e for e in entries if isinstance(e, dict) and e.get("action_bar_key") != "coco_deep_thinking"]
    out, seen = [], set()
    for entry in ordered:
        conf = entry.get("active_switch_conf") if isinstance(entry.get("active_switch_conf"), dict) else {}
        items = (((conf.get("menu_conf_v2") or {}).get("model_list") or {}).get("item_list")) or ((conf.get("menu_conf") or {}).get("item_list")) or []
        for it in items or []:
            if isinstance(it, dict) and it.get("model_item_key") not in seen:
                seen.add(it.get("model_item_key"))
                out.append(it)
    return out


def preferences_candidates() -> list[Path]:
    local = Path(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~/AppData/Local"))
    cands = []
    if os.environ.get("DOUBAO_PREFERENCES"):
        cands.append(Path(os.environ["DOUBAO_PREFERENCES"]))
    cands += [
        local / "Doubao" / "User Data" / "Default" / "Preferences",
        local / "DoubaoWork" / "User Data" / "Default" / "Preferences",
        local / "TRAE SOLO CN" / "User" / "Preferences",
    ]
    return cands


def read_preferences_entries() -> list:
    for path in preferences_candidates():
        try:
            raw = path.read_text(encoding="utf-8", errors="replace")
            prefs = json.loads(raw)
            bucket = (((prefs.get("saman") or {}).get("local_storage_for_web") or {}).get("frontend-request-cache"))
            if not isinstance(bucket, str):
                continue
            cache = json.loads(bucket)
            if not isinstance(cache, dict):
                continue
            out, seen = [], set()
            for k in [k for k in cache.keys() if "BriefListRequestCache" in k]:
                node = cache.get(k) or {}
                msd = ((node.get("data") or {}).get("modeSelectData")) or {}
                items = (((msd.get("menuConfV2") or {}).get("model_list") or {}).get("item_list")) or ((msd.get("menuConf") or {}).get("item_list")) or []
                for it in items:
                    if isinstance(it, dict) and it.get("model_item_key") not in seen:
                        seen.add(it.get("model_item_key"))
                        out.append(it)
            if out:
                return out
        except Exception:
            continue
    return []


class ModelCatalog:
    def __init__(self, config: dict, transport, identity_loader, logger=print, acp_client=None):
        self.config = config
        self.transport = transport
        self.identity_loader = identity_loader
        self.logger = logger
        self.acp_client = acp_client
        self.cache_file = data_dir() / "models.json"
        self.presets: list[DoubaoModelPreset] = []
        self.by_id: dict[str, DoubaoModelPreset] = {}
        self.raw_entries: list = []
        self.fetched_at = 0.0
        self.source = "none"
        self.last_error: str | None = None
        self._lock = __import__("threading").RLock()
        self.load_cache()

    # ------------------------------ cache ---------------------------------
    def load_cache(self):
        try:
            if not self.cache_file.exists():
                return
            doc = json.loads(self.cache_file.read_text(encoding="utf-8"))
            entries = doc.get("entries") if isinstance(doc, dict) else None
            if isinstance(entries, list) and entries:
                presets = parse_menu_items(entries, doc.get("source") or "cache", float(doc.get("fetched_at") or 0))
                if presets:
                    self._apply(entries, presets, float(doc.get("fetched_at") or 0), doc.get("source") or "cache")
        except Exception as exc:
            self.last_error = f"models cache unreadable: {exc}"

    def _apply(self, entries: list, presets: list, fetched_at: float, source: str):
        self.raw_entries = entries
        self.presets = presets
        self.by_id = {p.id: p for p in presets}
        self.fetched_at = fetched_at or time.time()
        self.source = source

    def _save_cache(self):
        try:
            doc = {"fetched_at": self.fetched_at, "source": self.source, "entries": self.raw_entries}
            tmp = self.cache_file.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp, self.cache_file)
        except Exception as exc:
            self.logger(f"[models] cache write failed: {exc}")

    def _apply_entries(self, entries: list, source: str, fetched_at: float | None = None):
        ts = fetched_at or time.time()
        presets = parse_menu_items(entries, source, ts, self.config)
        if not presets:
            raise ModelCatalogError("model menu contained no usable presets")
        with self._lock:
            self._apply(entries, presets, ts, source)
            self.last_error = None
        self._save_cache()
        return presets

    # --------------------------- discovery --------------------------------
    def refresh_http(self, timeout: float = 20.0) -> list:
        from . import protocol  # local import avoids a module cycle
        cfg = self.config
        ident = self.identity_loader()
        url = protocol.query_url(cfg["upstream"]["base_url"].rstrip("/") + cfg["upstream"]["menu_path"], ident, cfg)
        headers = protocol.build_headers(ident, cfg, content_type="application/json")
        body = json.dumps({"language_code": "zh", "bot_id": cfg["upstream"].get("bot_id") or "7338286299411103781"}).encode("utf-8")
        status, data, _hdrs = self.transport.post_json(url, headers, body, connect_timeout=cfg["upstream"]["connect_timeout_ms"] / 1000.0, read_timeout=timeout)
        if status != 200:
            raise ModelCatalogError(f"menu refresh HTTP {status}: {data[:200]!r}")
        payload = json.loads(data.decode("utf-8", "replace"))
        entries = parse_brief_list_payload(payload)
        if not entries:
            raise ModelCatalogError("brief_list returned no modeSelect menu items")
        presets = self._apply_entries(entries, "http")
        self.logger(f"[models] refreshed from Doubao menu: {len(presets)} models ({sum(1 for p in presets if p.is_work)} work / {sum(1 for p in presets if not p.is_work)} chat)")
        return presets

    def refresh_preferences(self) -> list:
        entries = read_preferences_entries()
        if not entries:
            raise ModelCatalogError("desktop Preferences cache has no model menu")
        presets = self._apply_entries(entries, "preferences")
        self.logger(f"[models] loaded {len(presets)} models from desktop Preferences cache")
        return presets

    def _apply_static_fallback(self):
        with self._lock:
            self._apply(STATIC_FALLBACK_ENTRIES, parse_menu_items(STATIC_FALLBACK_ENTRIES, "static-fallback", time.time(), self.config), time.time(), "static-fallback")
        self.logger(f"[models] using static fallback catalog ({len(self.presets)} models)")

    def is_stale(self) -> bool:
        ttl = float(self.config["models"].get("ttl_minutes") or 0) * 60.0
        return (not self.fetched_at) or (time.time() - self.fetched_at > ttl)

    def refresh_acp(self) -> list:
        """Discover the model menu from the local ACP CLI (no web cookie HTTP request)."""
        from .acp import AcpError, acp_model_id
        if self.acp_client is None:
            raise ModelCatalogError("ACP client unavailable")
        models = self.acp_client.list_models()
        if not models:
            raise ModelCatalogError("ACP CLI returned no models")
        by_key = {p.model_item_key: p for p in self.presets}
        presets = []
        for m in models:
            key = str(m.get("modelId") or "")
            if not key:
                continue
            existing = by_key.get(key)
            name = str(m.get("name") or (existing.name if existing else key))
            one_million = is_one_million({}, key)
            if existing is not None:
                # keep the richer web menu metadata (rate, reasoning, 1M config) when present
                preset = existing
                preset.name = name if name and name != key else preset.name
                preset.source = "acp"
                preset.fetched_at = time.time()
                preset.acp_model_id = acp_model_id(key)
            else:
                slug = slug_for(name, key)
                is_work = key not in ("0", "3")
                window = ONE_MILLION_CONTEXT if (one_million and ONE_MILLION_WIRE_ENABLED) else 256000
                preset = DoubaoModelPreset(
                    id=f"doubao-{slug}", name=name, model_item_key=key,
                    menu_type="need_deep_think" if is_work else "use_deep_think",
                    agent_mode=1 if is_work else 2, mode_id="3" if is_work else "1",
                    reasoning_effort=5, reasoning_options=[], deep_think=is_work,
                    model_extra_params={"input_token_limit": "256k"} if is_work else {},
                    task_only=is_work, source="acp", fetched_at=time.time(), raw_key=key,
                    context_window=window, memory_profile_key="1m" if (one_million and ONE_MILLION_WIRE_ENABLED) else "",
                    acp_model_id=acp_model_id(key),
                )
            presets.append(preset)
        with self._lock:
            self.presets = presets
            self.by_id = {p.id: p for p in presets}
            self.fetched_at = time.time()
            self.source = "acp"
            self.last_error = None
        self.logger(f"[models] discovered {len(presets)} models via ACP CLI")
        return presets

    def ensure_fresh(self, force: bool = False) -> list:
        if not force and self.presets and not self.is_stale():
            return self.presets
        mode = (self.config.get("transport") or {}).get("mode", "acp")
        if self.acp_client is not None and mode in ("acp", "auto"):
            try:
                return self.refresh_acp()
            except Exception as exc:
                self.last_error = str(exc)
                self.logger(f"[models] ACP discovery failed ({exc}); trying HTTP menu")
        try:
            return self.refresh_http()
        except Exception as exc:
            self.last_error = str(exc)
            self.logger(f"[models] HTTP refresh failed ({exc}); keeping the previous {len(self.presets)}-model snapshot")
        if not self.presets:
            try:
                return self.refresh_preferences()
            except Exception as exc:
                self.last_error = str(exc)
        if not self.presets:
            self._apply_static_fallback()
        return self.presets

    # ----------------------------- resolution -----------------------------
    def _match(self, name: str) -> DoubaoModelPreset | None:
        token = str(name or "").strip()
        if not token:
            return None
        low = token.lower()
        if token in self.by_id:
            return self.by_id[token]
        for p in self.presets:
            if p.model_item_key == token:
                return p
        # case-insensitive id / id without the doubao- prefix
        for p in self.presets:
            if p.id.lower() == low or p.id.lower() == "doubao-" + low:
                return p
        # exact / loose display-name match
        norm = lambda s: re.sub(r"[\s_\-]+", "", str(s)).lower()
        nlow = norm(token)
        for p in self.presets:
            if norm(p.name) == nlow:
                return p
        return None

    def resolve(self, model: str | None) -> tuple[DoubaoModelPreset, dict]:
        """Resolve a requested model. Unknown names fall back to routing.unknown_model_fallback."""
        routing = self.config["routing"]
        disabled = set(routing.get("disabled_models") or [])
        requested = str(model or "").strip()
        if not requested:
            requested = routing["default_model"]
        target = (routing.get("aliases") or {}).get(requested)
        if target is None:
            low = requested.lower()
            for a, t in (routing.get("aliases") or {}).items():
                if a.lower() == low:
                    target = t
                    break
        token = target or requested
        preset = self._match(token)
        via_alias = target is not None
        if preset is not None:
            if preset.id in disabled:
                raise ModelDisabledError(f'model "{preset.id}" is disabled in this gateway routing config')
            return preset, {"requested": requested, "via_alias": via_alias, "fallback": False}
        # Unknown model -> configured fallback (doubao-fast)
        fb_name = routing.get("unknown_model_fallback") or "doubao-fast"
        fb = self._match(fb_name) or self._match("doubao-fast") or next((p for p in self.presets if not p.is_work), None) or (self.presets[0] if self.presets else None)
        if fb is None:
            raise ModelCatalogError("no models available in catalog")
        return fb, {"requested": requested, "via_alias": via_alias, "fallback": True, "fallback_reason": f'unknown model "{requested}" -> {fb.id}'}

    def public_models(self) -> list:
        created = int(self.fetched_at) if self.fetched_at else int(time.time())
        disabled = set(self.config["routing"].get("disabled_models") or [])
        out = []
        for p in self.presets:
            if p.id in disabled:
                continue
            out.append(p.to_public(created))
        seen = {m["id"] for m in out}
        for alias, target in (self.config["routing"].get("aliases") or {}).items():
            if alias in seen or alias in disabled:
                continue
            tp = self._match(target)
            if tp is None or tp.id in disabled:
                continue
            entry = tp.to_public(created)
            entry["id"] = alias
            entry["root"] = tp.id
            entry["alias"] = True
            entry["display_name"] = f"alias -> {tp.name}"
            out.append(entry)
            seen.add(alias)
        out.sort(key=lambda m: m["id"])
        return out

    def summary(self) -> dict:
        work = sum(1 for p in self.presets if p.is_work)
        return {
            "count": len(self.presets),
            "work_count": work,
            "chat_count": len(self.presets) - work,
            "fetched_at": datetime.fromtimestamp(self.fetched_at, tz=timezone.utc).isoformat() if self.fetched_at else None,
            "age_seconds": int(time.time() - self.fetched_at) if self.fetched_at else None,
            "stale": self.is_stale(),
            "source": self.source,
            "last_error": self.last_error,
            "ttl_minutes": self.config["models"].get("ttl_minutes"),
        }

    def list_presets_brief(self) -> list:
        disabled = set(self.config["routing"].get("disabled_models") or [])
        return [{
            "id": p.id, "name": p.name, "mode": "work" if p.is_work else "chat", "mode_id": p.mode_id,
            "agent_mode": p.agent_mode, "menu_type": p.menu_type, "reasoning_effort": p.reasoning_effort,
            "reasoning_options": p.reasoning_options, "task_only": p.task_only,
            "key_tail": p.model_item_key[-6:] if p.model_item_key else "", "key_len": len(p.model_item_key),
            "rate": p.rate, "disabled": p.id in disabled, "source": p.source,
        } for p in self.presets]
