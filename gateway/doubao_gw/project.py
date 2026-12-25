"""Resolve the Doubao 'project' that gateway-created sessions are born into.

Sessions must be bound to a project AT CREATION: the IM protocol's
option.conversation_init_option.project_id is the only supported hook; moving
an existing conversation afterwards is rejected by the server (712017004).
This module resolves the project id by name (creating it when missing) using
the same IM command protocol as the plugin's doubao-upstream.ts.

No cookie value leaves this module; only the numeric project id and name.
"""
from __future__ import annotations

import json
import os
import threading
import uuid

from . import protocol, transport

DEFAULT_PROJECT_NAME = "dsh-connect-doubao-plus"
LIST_PATH = "/im/project/list"
CREATE_PATH = "/im/project/create"
LIST_CMD = 4605
CREATE_CMD = 4600

_lock = threading.Lock()
_cache: tuple[str, str, str] | None = None  # (cookie_hash, name, project_id)


def _im_cmd(ident, cfg, path: str, cmd: int, uplink_key: str, uplink_body: dict, timeout: float = 15.0) -> dict:
    tr = transport.DoubaoTransport(cfg["upstream"].get("impersonate"), cfg["upstream"].get("http_version"))
    url = protocol.query_url("https://www.doubao.com" + path, ident, cfg)
    headers = dict(protocol.build_headers(ident, cfg, content_type="application/json; encoding=utf-8"))
    headers.pop("last-event-id", None)
    body = json.dumps({
        "cmd": cmd,
        "uplink_body": {uplink_key: uplink_body},
        "sequence_id": str(uuid.uuid4()),
        "channel": 2,
        "version": "1",
    }).encode("utf-8")
    status, data, _ = tr.post_json(url, headers, body, connect_timeout=10, read_timeout=timeout)
    if status != 200:
        raise RuntimeError(f"project IM command HTTP {status}")
    parsed = json.loads(data.decode("utf-8", "replace"))
    if parsed.get("status_code") != 0:
        raise RuntimeError(f"project IM command refused: {parsed.get('status_code')} {parsed.get('status_desc')}")
    return parsed.get("downlink_body") or {}


def list_projects(ident, cfg) -> list[dict]:
    """List all projects, following the server's cursor pagination.

    Cross-optimised from dsh-doubao-dock's project.ts/client.ts: a single
    `limit: 50` page silently misses the target project on accounts with many
    projects, which made `resolve_project` return None and placed new sessions
    outside `dsh-connect-doubao-plus`.
    """
    out: list[dict] = []
    seen_cursors: set[str] = set()
    cursor = None
    for _ in range(20):
        uplink = {
            "limit": 50,
            "include_invisible_projects": True,
            "sort_type": 1,
            "group_conversation_filter_param": {"exclude_archive": True},
        }
        if cursor is not None:
            uplink["cursor"] = cursor
        res = _im_cmd(ident, cfg, LIST_PATH, LIST_CMD, "list_projects_uplink_body", uplink)
        downlink = res.get("list_projects_downlink_body") or {}
        rows = downlink.get("projects") or []
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("project_id"), str):
                continue
            if row.get("status") is not None and int(row["status"]) != 1:
                continue  # skip tombstones
            out.append(row)
        has_more = downlink.get("has_more")
        more = has_more is True or has_more == 1 or has_more == "1"
        if not more:
            return out
        nxt = downlink.get("next_cursor")
        if nxt is None or nxt == "" or isinstance(nxt, (dict, list, bool)):
            return out
        key = str(nxt)
        if key in seen_cursors:
            return out  # guard against a paginating loop
        seen_cursors.add(key)
        cursor = nxt
    return out


def resolve_project(ident, cfg) -> tuple[str, str] | None:
    """Return (project_id, project_name) for gateway-created sessions, or None.

    Priority: DSH_DOUBAO_PROJECT_ID (explicit id) > cfg['project']['id'] >
    DSH_DOUBAO_PROJECT_NAME / cfg['project']['name'] / DEFAULT_PROJECT_NAME.
    When only a name is given, look it up and create it if missing.
    """
    explicit_id = (os.environ.get("DSH_DOUBAO_PROJECT_ID")
                   or (cfg.get("project") or {}).get("id") or "").strip()
    name = (os.environ.get("DSH_DOUBAO_PROJECT_NAME")
            or (cfg.get("project") or {}).get("name")
            or DEFAULT_PROJECT_NAME).strip()
    if explicit_id:
        return explicit_id, name
    if not name:
        return None
    cookie_key = str(abs(hash(ident.cookie)))
    global _cache
    with _lock:
        if _cache is not None and _cache[0] == cookie_key and _cache[1] == name:
            return _cache[2], name
        try:
            rows = list_projects(ident, cfg)
            match = next((r for r in rows if r.get("name") == name), None)
            if match is not None:
                pid = str(match["project_id"])
            else:
                res = _im_cmd(ident, cfg, CREATE_PATH, CREATE_CMD, "create_project_uplink_body", {"name": name})
                proj = (res.get("create_project_downlink_body") or {}).get("project") or {}
                pid = str(proj.get("project_id") or "")
                if not pid:
                    return None
            _cache = (cookie_key, name, pid)
            return pid, name
        except Exception:
            return None
