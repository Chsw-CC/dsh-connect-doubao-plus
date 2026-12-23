"""Usage ledger (data/usage.jsonl) and in-process aggregation."""
from __future__ import annotations

import json
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

from .config import data_dir


def _local_day(ts_ms: float) -> str:
    return datetime.fromtimestamp(ts_ms / 1000.0).strftime("%Y-%m-%d")


def _bucket() -> dict:
    return {
        "requests": 0, "errors": 0, "streamed": 0, "fallbacks": 0,
        "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0,
        "reasoning_tokens": 0, "cached_tokens": 0,
        "duration_ms_sum": 0, "first_token_ms_sum": 0, "first_token_samples": 0,
    }


def _add(b: dict, r: dict):
    b["requests"] += 1
    if r.get("status") != "ok":
        b["errors"] += 1
    if r.get("stream"):
        b["streamed"] += 1
    if r.get("fallback"):
        b["fallbacks"] += 1
    for k in ("prompt_tokens", "completion_tokens", "total_tokens", "reasoning_tokens", "cached_tokens"):
        b[k] += int(r.get(k) or 0)
    b["duration_ms_sum"] += int(r.get("duration_ms") or 0)
    ft = r.get("first_token_ms")
    if isinstance(ft, (int, float)) and ft > 0:
        b["first_token_ms_sum"] += int(ft)
        b["first_token_samples"] += 1


def _finish(b: dict) -> dict:
    return {
        "requests": b["requests"], "errors": b["errors"], "streamed": b["streamed"], "fallbacks": b["fallbacks"],
        "prompt_tokens": b["prompt_tokens"], "completion_tokens": b["completion_tokens"], "total_tokens": b["total_tokens"],
        "reasoning_tokens": b["reasoning_tokens"], "cached_tokens": b["cached_tokens"],
        "avg_duration_ms": round(b["duration_ms_sum"] / b["requests"]) if b["requests"] else 0,
        "avg_first_token_ms": round(b["first_token_ms_sum"] / b["first_token_samples"]) if b["first_token_samples"] else None,
    }


class UsageLog:
    def __init__(self, directory: Path | None = None):
        self.dir = Path(directory or data_dir())
        self.file = self.dir / "usage.jsonl"
        self.lock = threading.RLock()
        self.rows: list[dict] = []
        try:
            if self.file.exists():
                for line in self.file.read_text(encoding="utf-8").splitlines():
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line)
                        if isinstance(obj, dict):
                            self.rows.append(obj)
                    except Exception:
                        continue
        except Exception:
            pass

    def record(self, **kw) -> dict:
        row = {
            "ts": int(time.time() * 1000),
            "key_id": kw.get("key_id"), "key_label": kw.get("key_label"),
            "account_id": kw.get("account_id"),
            "model": kw.get("model"), "requested_model": kw.get("requested_model") or kw.get("model"),
            "stream": bool(kw.get("stream")), "status": "ok" if kw.get("status") == "ok" else "error",
            "http_status": int(kw.get("http_status") or (200 if kw.get("status") == "ok" else 500)),
            "error_code": kw.get("error_code"), "error_message": (str(kw.get("error_message"))[:300] if kw.get("error_message") else None),
            "finish_reason": kw.get("finish_reason"), "fallback": kw.get("fallback") or None,
            "transport": kw.get("transport") or "http",
            "prompt_tokens": int(kw.get("prompt_tokens") or 0), "completion_tokens": int(kw.get("completion_tokens") or 0),
            "total_tokens": int(kw.get("total_tokens") or 0), "reasoning_tokens": int(kw.get("reasoning_tokens") or 0),
            "cached_tokens": int(kw.get("cached_tokens") or 0),
            "duration_ms": int(kw.get("duration_ms") or 0),
            "first_token_ms": int(kw["first_token_ms"]) if isinstance(kw.get("first_token_ms"), (int, float)) and kw.get("first_token_ms") > 0 else None,
        }
        with self.lock:
            self.rows.append(row)
            try:
                self.dir.mkdir(parents=True, exist_ok=True)
                with open(self.file, "a", encoding="utf-8") as fh:
                    fh.write(json.dumps(row, ensure_ascii=False) + "\n")
            except Exception:
                pass
        return row

    def usage_by_key(self) -> dict:
        out: dict[str, dict] = {}
        for r in self.rows:
            kid = r.get("key_id")
            if not kid:
                continue
            b = out.setdefault(kid, {"requests": 0, "errors": 0, "total_tokens": 0, "last_used_at": 0})
            b["requests"] += 1
            if r.get("status") != "ok":
                b["errors"] += 1
            b["total_tokens"] += int(r.get("total_tokens") or 0)
            if int(r.get("ts") or 0) > b["last_used_at"]:
                b["last_used_at"] = int(r["ts"])
        return out

    def summary(self, recent_limit: int = 200) -> dict:
        totals = _bucket()
        by_model: dict[str, dict] = {}
        by_key: dict[str, dict] = {}
        by_day: dict[str, dict] = {}
        first = last = None
        for r in self.rows:
            _add(totals, r)
            m = str(r.get("model") or "—")
            _add(by_model.setdefault(m, _bucket()), r)
            kid = str(r.get("key_id") or "(none)")
            kb = by_key.setdefault(kid, {"_label": r.get("key_label") or "", **_bucket()})
            _add(kb, r)
            if r.get("key_label"):
                kb["_label"] = r.get("key_label")
            day = _local_day(float(r.get("ts") or 0))
            _add(by_day.setdefault(day, _bucket()), r)
            ts = int(r.get("ts") or 0)
            first = ts if first is None or ts < first else first
            last = ts if last is None or ts > last else last
        out_totals = _finish(totals)
        out_totals["first_request_at"] = datetime.fromtimestamp(first / 1000.0, tz=timezone.utc).isoformat() if first else None
        out_totals["last_request_at"] = datetime.fromtimestamp(last / 1000.0, tz=timezone.utc).isoformat() if last else None
        recent = list(reversed(self.rows[-max(1, min(2000, int(recent_limit or 200))):]))
        return {
            "totals": out_totals,
            "by_model": sorted([{"model": k, **_finish(v)} for k, v in by_model.items()], key=lambda x: -x["requests"]),
            "by_key": sorted([{"key_id": k, "label": v["_label"], **_finish(v)} for k, v in by_key.items()], key=lambda x: -x["requests"]),
            "by_day": sorted([{"day": k, **_finish(v)} for k, v in by_day.items()], key=lambda x: x["day"]),
            "recent": recent,
            "ledger_rows": len(self.rows),
        }
