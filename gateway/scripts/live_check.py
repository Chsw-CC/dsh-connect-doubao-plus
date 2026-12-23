#!/usr/bin/env python
"""Live HTTP check against a running doubao-gw gateway (python -m doubao_gw.gateway).

Mints a temporary local key through the admin API, streams one real completion,
verifies the OpenAI SSE contract, reads the usage ledger summary, then revokes the key.

  python scripts/live_check.py [--model doubao-expert] [--prompt "Reply with exactly: LIVE_OK"]
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from doubao_gw.config import data_dir, load_config  # noqa: E402


def request(method, url, headers=None, body=None, timeout=300):
    data = None
    hdrs = dict(headers or {})
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="doubao-expert")
    ap.add_argument("--prompt", default="Reply with exactly: LIVE_DOUBAO")
    ap.add_argument("--reasoning-effort", default="high")
    args = ap.parse_args()
    cfg = load_config()
    base = f"http://{cfg['server']['host']}:{cfg['server']['port']}"
    admin = json.loads((data_dir() / "admin.json").read_text(encoding="utf-8"))["token"]
    ah = {"Authorization": "Bearer " + admin}

    st, _, raw = request("GET", base + "/healthz")
    health = json.loads(raw)
    print("healthz:", st, "ok=", health.get("ok"), "identity=", bool(health.get("identity", {}).get("ok")),
          "catalog=", health.get("catalog", {}).get("count"), "accounts=", health.get("accounts"))

    st, _, raw = request("POST", base + "/admin/api/keys", ah, {"label": "live-check-temp", "scopes": ["models:read", "chat:write"]})
    if st != 201:
        print("could not create temp key:", st, raw[:300]); return 1
    created = json.loads(raw)
    key, key_id = created["token"], created["record"]["id"]
    auth = {"Authorization": "Bearer " + key}
    failed = False
    try:
        st, _, raw = request("GET", base + "/v1/models", auth)
        models = json.loads(raw).get("data", [])
        ids = [m["id"] for m in models]
        print(f"models: {len(models)} entries, contains {args.model}: {args.model in ids}")
        payload = {"model": args.model, "stream": True, "stream_options": {"include_usage": True},
                   "reasoning_effort": args.reasoning_effort,
                   "messages": [{"role": "user", "content": args.prompt}]}
        req = urllib.request.Request(base + "/v1/chat/completions", data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                                     headers={**auth, "Content-Type": "application/json"}, method="POST")
        t0 = time.time()
        try:
            resp = urllib.request.urlopen(req, timeout=300)
        except urllib.error.HTTPError as e:
            print("chat failed:", e.code, e.read()[:600].decode("utf-8", "replace")); failed = True; resp = None
        if resp is not None:
            content, reasoning, tool_deltas, usage, finish = [], [], 0, None, None
            role_seen = False
            done = False
            chunk_count = 0
            first_ms = None
            for raw_line in resp:
                line = raw_line.decode("utf-8", "replace").strip()
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    done = True
                    break
                obj = json.loads(data)
                if "error" in obj:
                    print("stream error frame:", obj["error"]); failed = True; continue
                chunk_count += 1
                if obj.get("usage"):
                    usage = obj["usage"]
                ch = (obj.get("choices") or [{}])[0]
                delta = ch.get("delta") or {}
                if "role" in delta:
                    role_seen = True
                if delta.get("content"):
                    if first_ms is None: first_ms = int((time.time() - t0) * 1000)
                    content.append(delta["content"])
                if delta.get("reasoning_content"):
                    if first_ms is None: first_ms = int((time.time() - t0) * 1000)
                    reasoning.append(delta["reasoning_content"])
                if delta.get("tool_calls"):
                    tool_deltas += len(delta["tool_calls"])
                if ch.get("finish_reason"):
                    finish = ch["finish_reason"]
            st_u, _, raw_u = request("GET", base + "/admin/api/usage", ah)
            totals = json.loads(raw_u).get("totals", {}) if st_u == 200 else None
            text = "".join(content)
            print(json.dumps({
                "ok": bool(done and text and finish == "stop" and role_seen and not failed),
                "model": args.model, "chunks": chunk_count, "done": done, "role_in_first_delta": role_seen,
                "text": text, "reasoning_chars": len("".join(reasoning)), "tool_deltas": tool_deltas,
                "finish_reason": finish, "usage": usage, "first_token_ms": first_ms,
                "elapsed_ms": int((time.time() - t0) * 1000),
                "usage_totals": {k: totals.get(k) for k in ("requests", "errors", "total_tokens", "avg_first_token_ms")} if totals else None,
            }, ensure_ascii=False, indent=2))
    finally:
        st, _, raw = request("DELETE", f"{base}/admin/api/keys/{key_id}", ah)
        print("temp key revoked:", st == 200)
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
