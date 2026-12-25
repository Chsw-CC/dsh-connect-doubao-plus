"""Configuration, paths, .env persistence and validation for doubao_gw."""
from __future__ import annotations

import copy
import json
import os
import re
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent

REQUIRED_COOKIE_NAMES = [
    "sessionid", "sessionid_ss", "sid_tt", "sid_guard",
    "uid_tt", "uid_tt_ss", "ttwid", "passport_csrf_token",
]
OPTIONAL_COOKIE_NAMES = ["msToken", "s_v_web_id", "d_ticket", "bd_sso_hi3jfd", "odin_tt", "passport_auth_status"]

DEFAULT_CONFIG = {
    "server": {"host": "127.0.0.1", "port": 18891},
    "transport": {
        # acp | http | auto
        # acp: text chat goes through the local official `doubao acp serve` JSON-RPC CLI
        #      (lowest risk-control exposure); HTTP remains for imageGen/attachments and quota.
        # auto: prefer ACP when the CLI is installed and logged in, else HTTP.
        # http: legacy /chat/completion reverse proxy only.
        "mode": "acp",
        "cli_path": "",
        "permission": "allow_once",   # allow_once | deny
        "idle_exit_seconds": 300,
        "idle_ms": 1800000,
        "hard_ms": 43200000,
        "work_dir": "",
    },
    "upstream": {
        "base_url": "https://www.doubao.com",
        "chat_path": "/chat/completion",
        "legacy_chat_path": "/samantha/chat/completion",
        "menu_path": "/alice/slot/action_bar_v3/brief_list",
        "quota_path": "/alice/commerce/sale/subscription/quota/summary/",
        "fallback_mode": "auto",          # auto | never
        "impersonate": "chrome146",       # curl_cffi TLS/HTTP2 fingerprint target
        "http_version": 2,
        "connect_timeout_ms": 15000,
        "first_event_timeout_ms": 240000, # work mode holds the response ~60s before headers
        "idle_timeout_ms": 300000,
        "max_body_bytes": 33554432,
        "bot_id": "7338286299411103781",
        "pc_version": "2.41.12",
        "chromium_version": "147.0.7727.149",
        "runtime_version": "3.50.4",
    },
    "routing": {
        "default_model": "doubao-deepseek-v4.1-flash",
        "unknown_model_fallback": "doubao-fast",
        "aliases": {
            "gpt-4o": "doubao-deepseek-v4.1-flash",
            "gpt-4o-mini": "doubao-2.2-turbo",
            "claude-sonnet-4": "doubao-glm-5.4",
            "doubao": "doubao-auto",
        },
        "disabled_models": [],
        "reasoning_default": None,
        "tool_emulation": False,
    },
    "models": {"ttl_minutes": 30},
    "accounts": {
        "strategy": "round_robin",
        "sticky_sessions": True,
        "cooldowns": {"invalid_seconds": 43200, "verify_seconds": 1800, "rate_limit_seconds": 180},
    },
    "openai": {"include_usage_default": False},
    "usage": {"recent_limit": 200},
}


class ConfigError(ValueError):
    pass


def project_root() -> Path:
    return Path(os.environ.get("DOUBAO_GW_ROOT") or PROJECT_ROOT).resolve()


def data_dir() -> Path:
    d = Path(os.environ.get("DOUBAO_GW_DATA") or (project_root() / "data"))
    d.mkdir(parents=True, exist_ok=True)
    return d


def env_path() -> Path:
    return Path(os.environ.get("DOUBAO_GW_ENV") or (project_root() / ".env"))


def config_path() -> Path:
    return data_dir() / "config.json"


def deep_merge(base, patch):
    if isinstance(patch, list):
        return list(patch)
    if not isinstance(patch, dict):
        return copy.deepcopy(patch)
    out = copy.deepcopy(base) if isinstance(base, dict) else {}
    for k, v in patch.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = deep_merge(out[k], v)
        else:
            out[k] = copy.deepcopy(v)
    return out


def is_loopback_host(host: str) -> bool:
    h = str(host or "").strip().lower().strip("[]")
    return h in ("127.0.0.1", "::1", "localhost") or bool(re.match(r"^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$", h))


def validate_config(config: dict) -> dict:
    def fail(msg):
        raise ConfigError(f"invalid config: {msg}")

    if not isinstance(config, dict):
        fail("config must be an object")
    server = config.get("server") or {}
    if not isinstance(server, dict):
        fail("server missing")
    if not is_loopback_host(server.get("host")):
        fail(f'server.host must be a loopback address (127.0.0.1 / ::1 / localhost), got "{server.get("host")}"')
    port = server.get("port")
    if not isinstance(port, int) or isinstance(port, bool) or not (0 <= port <= 65535):
        fail("server.port must be an integer in 0..65535")

    up = config.get("upstream") or {}
    if not isinstance(up, dict):
        fail("upstream missing")
    base = str(up.get("base_url") or "")
    if not (base.startswith("https://") or (base.startswith("http://") and re.match(r"^http://(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(/|$)", base))):
        fail("upstream.base_url must be https (http is allowed only for loopback test fixtures)")
    for key in ("chat_path", "legacy_chat_path", "menu_path", "quota_path"):
        if not isinstance(up.get(key), str) or not str(up.get(key)).startswith("/"):
            fail(f"upstream.{key} must start with /")
    if up.get("fallback_mode") not in ("auto", "never"):
        fail("upstream.fallback_mode must be auto or never")
    for key in ("connect_timeout_ms", "first_event_timeout_ms", "idle_timeout_ms", "max_body_bytes"):
        if not isinstance(up.get(key), (int, float)) or isinstance(up.get(key), bool) or up.get(key) <= 0:
            fail(f"upstream.{key} must be a positive number")
    if up.get("http_version") not in (None, 0, 1, 2, 3):
        fail("upstream.http_version must be 1, 2, 3 or null")
    for key in ("impersonate", "bot_id", "pc_version", "chromium_version", "runtime_version"):
        if not isinstance(up.get(key), str) or not up.get(key):
            fail(f"upstream.{key} must be a non-empty string")

    tr = config.get("transport") or {}
    if not isinstance(tr, dict):
        fail("transport missing")
    if tr.get("mode") not in ("acp", "http", "auto"):
        fail("transport.mode must be acp|http|auto")
    if tr.get("permission") not in ("allow_once", "deny"):
        fail("transport.permission must be allow_once|deny")
    for key in ("idle_exit_seconds", "idle_ms", "hard_ms"):
        if not isinstance(tr.get(key), (int, float)) or isinstance(tr.get(key), bool) or tr[key] <= 0:
            fail(f"transport.{key} must be a positive number")
    for key in ("cli_path", "work_dir"):
        if tr.get(key) is not None and not isinstance(tr.get(key), str):
            fail(f"transport.{key} must be a string")

    routing = config.get("routing") or {}
    if not isinstance(routing, dict):
        fail("routing missing")
    if not isinstance(routing.get("default_model"), str) or not routing.get("default_model"):
        fail("routing.default_model must be a non-empty string")
    if not isinstance(routing.get("unknown_model_fallback"), str) or not routing.get("unknown_model_fallback"):
        fail("routing.unknown_model_fallback must be a non-empty string")
    aliases = routing.get("aliases")
    if not isinstance(aliases, dict) or any((not isinstance(k, str) or not isinstance(v, str) or not v) for k, v in aliases.items()):
        fail("routing.aliases must map strings to model ids")
    if not isinstance(routing.get("disabled_models"), list) or any(not isinstance(x, str) for x in routing["disabled_models"]):
        fail("routing.disabled_models must be a string array")
    if not isinstance(routing.get("tool_emulation"), bool):
        fail("routing.tool_emulation must be boolean")

    models = config.get("models") or {}
    if not isinstance(models, dict) or not isinstance(models.get("ttl_minutes"), (int, float)) or models["ttl_minutes"] < 0:
        fail("models.ttl_minutes must be >= 0")

    accounts = config.get("accounts") or {}
    if not isinstance(accounts, dict):
        fail("accounts missing")
    if accounts.get("strategy") not in ("round_robin", "first"):
        fail("accounts.strategy must be round_robin or first")
    cd = accounts.get("cooldowns") or {}
    for key in ("invalid_seconds", "verify_seconds", "rate_limit_seconds"):
        if not isinstance(cd.get(key), (int, float)) or cd[key] < 0:
            fail(f"accounts.cooldowns.{key} must be >= 0")
    return config


def load_config() -> dict:
    path = config_path()
    stored = {}
    if path.exists():
        try:
            stored = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:  # a corrupt config must not silently vanish
            raise ConfigError(f"cannot parse {path}: {exc}") from exc
    merged = deep_merge(DEFAULT_CONFIG, stored if isinstance(stored, dict) else {})
    return validate_config(merged)


def save_config(config: dict) -> dict:
    validate_config(config)
    path = config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return config


# ------------------------------- .env helpers -------------------------------

def _unquote(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] == '"':
        inner = value[1:-1]
        return inner.replace("\\\\", "\\").replace('\\"', '"').replace("\\n", "\n")
    if len(value) >= 2 and value[0] == value[-1] == "'":
        return value[1:-1]
    return value


def _quote(value: str) -> str:
    if re.match(r"^[A-Za-z0-9_./:@+\-]+$", value):
        return value
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n") + '"'


def read_env_file(path: Path | None = None) -> dict:
    path = path or env_path()
    out = {}
    if not path.exists():
        return out
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        out[k.strip()] = _unquote(v)
    return out


def write_env_file(values: dict, path: Path | None = None) -> Path:
    path = path or env_path()
    current = read_env_file(path)
    current.update({k: str(v) for k, v in values.items() if v is not None})
    order = [
        "DOUBAO_COOKIE", "DOUBAO_UA", "DOUBAO_QUERY", "DOUBAO_DEVICE_ID", "DOUBAO_WEB_ID",
        "DOUBAO_TEA_UUID", "DOUBAO_FP", "DOUBAO_AID", "DOUBAO_PC_VERSION", "DOUBAO_ACCOUNT",
        "DOUBAO_IDENTITY_SOURCE", "DOUBAO_IDENTITY_AT",
    ]
    keys = [k for k in order if k in current] + sorted(k for k in current if k not in order)
    lines = ["# doubao_gw local identity — contains session cookies, keep private, do not commit"]
    for k in keys:
        lines.append(f"{k}={_quote(str(current[k]))}")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return path
