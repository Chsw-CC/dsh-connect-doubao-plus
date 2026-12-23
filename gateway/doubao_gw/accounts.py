"""Account pool, session binding, tiered cooldowns and read-only quota lookup."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

from .config import data_dir, REQUIRED_COOKIE_NAMES
from .identity import DoubaoIdentity, identity_summary, make_identity, order_cookie_string, parse_cookie
from .protocol import build_headers, query_url, retry_after_seconds


class AccountPoolError(RuntimeError):
    def __init__(self, message: str, status: int = 503, code: str = "account_unavailable", retry_after: int | None = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.retry_after = retry_after


def _cookie_digest(cookie: str) -> str:
    return hashlib.sha256(cookie.encode("utf-8")).hexdigest()


def _mask_cookie(cookie: str) -> str:
    names = list(parse_cookie(cookie).keys())
    return f"{len(names)} cookies ({', '.join(names)})"


@dataclass
class Account:
    id: str
    label: str
    cookie: str
    ua: str
    query: str
    device_id: str = ""
    web_id: str = ""
    pc_version: str = "2.41.12"
    account_name: str = ""
    enabled: bool = True
    cooldown_until: float = 0.0
    cooldown_kind: str | None = None
    last_error: str | None = None
    last_error_kind: str | None = None
    last_used_at: float | None = None
    added_at: float = field(default_factory=time.time)
    source: str = "primary"

    def identity(self) -> DoubaoIdentity:
        return make_identity(self.cookie, self.ua, self.query, source=self.source,
                             account_name=self.label or self.account_name,
                             extra_ids={"device_id": self.device_id, "web_id": self.web_id, "pc_version": self.pc_version})

    def public(self) -> dict:
        now = time.time()
        return {
            "id": self.id, "label": self.label, "enabled": self.enabled,
            "cookie": _mask_cookie(self.cookie), "cookie_count": len(parse_cookie(self.cookie)),
            "device_id": self.device_id, "web_id": self.web_id, "pc_version": self.pc_version,
            "account_name": self.account_name, "source": self.source,
            "cooling": self.cooldown_until > now,
            "cooldown_kind": self.cooldown_kind,
            "cooldown_remaining_seconds": max(0, int(self.cooldown_until - now)) if self.cooldown_until > now else 0,
            "last_error": self.last_error, "last_error_kind": self.last_error_kind,
            "last_used_at": self.last_used_at, "added_at": self.added_at,
        }

    def to_disk(self) -> dict:
        return {
            "id": self.id, "label": self.label, "cookie": self.cookie, "ua": self.ua, "query": self.query,
            "device_id": self.device_id, "web_id": self.web_id, "pc_version": self.pc_version,
            "account_name": self.account_name, "enabled": self.enabled, "cooldown_until": self.cooldown_until,
            "cooldown_kind": self.cooldown_kind, "last_error": self.last_error, "last_error_kind": self.last_error_kind,
            "last_used_at": self.last_used_at, "added_at": self.added_at, "source": self.source,
        }


def parse_amount(value):
    """Doubao quota amounts come as thousands-separated strings ('9,000', '1,917'). Missing -> None (never 0)."""
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return value
    s = str(value).strip().replace(",", "").replace("，", "").replace("¥", "").replace("￥", "").strip()
    if s == "" or s in ("-", "—", "--"):
        return None
    try:
        f = float(s)
        return int(f) if f.is_integer() else f
    except ValueError:
        return None


def fmt_amount(value) -> str:
    if value is None:
        return "—"
    if isinstance(value, float) and not value.is_integer():
        return f"{value:,.2f}"
    return f"{int(value):,}"


class AccountPool:
    def __init__(self, config: dict, logger=print, directory: Path | None = None):
        self.config = config
        self.logger = logger
        self.dir = Path(directory or data_dir())
        self.file = self.dir / "accounts.json"
        self.lock = threading.RLock()
        self.accounts: list[Account] = []
        self.bindings: dict[str, dict] = {}
        self.cursor = 0
        self.load()

    # ------------------------------ storage -------------------------------
    def load(self):
        try:
            doc = json.loads(self.file.read_text(encoding="utf-8")) if self.file.exists() else {}
        except Exception:
            doc = {}
        accounts = doc.get("accounts") if isinstance(doc, dict) else []
        out = []
        for a in accounts or []:
            if not isinstance(a, dict) or not a.get("cookie"):
                continue
            out.append(Account(
                id=str(a.get("id") or ""), label=str(a.get("label") or "account"), cookie=str(a["cookie"]),
                ua=str(a.get("ua") or ""), query=str(a.get("query") or ""), device_id=str(a.get("device_id") or ""),
                web_id=str(a.get("web_id") or ""), pc_version=str(a.get("pc_version") or "2.41.12"),
                account_name=str(a.get("account_name") or ""), enabled=bool(a.get("enabled", True)),
                cooldown_until=float(a.get("cooldown_until") or 0), cooldown_kind=a.get("cooldown_kind"),
                last_error=a.get("last_error"), last_error_kind=a.get("last_error_kind"),
                last_used_at=a.get("last_used_at"), added_at=float(a.get("added_at") or time.time()),
                source=str(a.get("source") or "primary"),
            ))
        self.accounts = [a for a in out if a.id]
        self.bindings = doc.get("bindings") if isinstance(doc.get("bindings"), dict) else {}

    def save(self):
        self.dir.mkdir(parents=True, exist_ok=True)
        doc = {
            "version": 1,
            "accounts": [a.to_disk() for a in self.accounts],
            "bindings": self.bindings,
        }
        tmp = self.file.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, self.file)
        try:
            os.chmod(self.file, 0o600)
        except OSError:
            pass

    # --------------------------- primary identity --------------------------
    def sync_primary_identity(self, identity: DoubaoIdentity) -> Account:
        """Register/update the identity currently stored in .env as the primary account."""
        with self.lock:
            digest = _cookie_digest(identity.cookie)
            existing = next((a for a in self.accounts if _cookie_digest(a.cookie) == digest), None)
            label = identity.account_name or "豆包主账号"
            if existing is not None:
                existing.cookie = identity.cookie
                existing.ua = identity.ua
                existing.query = identity.query
                existing.device_id = identity.device_id
                existing.web_id = identity.web_id
                existing.pc_version = identity.pc_version
                if label and existing.label in ("", "豆包主账号", "primary"):
                    existing.label = label
                existing.enabled = True
                # a fresh login clears a previous auth cooldown
                if existing.cooldown_kind == "auth" and existing.cooldown_until > 0:
                    existing.cooldown_until = 0
                    existing.cooldown_kind = None
                self.save()
                return existing
            account = Account(
                id="acc-" + digest[:12], label=label, cookie=identity.cookie, ua=identity.ua, query=identity.query,
                device_id=identity.device_id, web_id=identity.web_id, pc_version=identity.pc_version,
                account_name=identity.account_name, source="primary",
            )
            # The freshly saved .env identity becomes the first candidate.
            self.accounts.insert(0, account)
            self.save()
            return account

    def add_account(self, identity: DoubaoIdentity, label: str | None = None) -> Account:
        with self.lock:
            digest = _cookie_digest(identity.cookie)
            existing = next((a for a in self.accounts if _cookie_digest(a.cookie) == digest), None)
            if existing is not None:
                if label:
                    existing.label = label
                existing.enabled = True
                existing.cooldown_until = 0
                existing.cooldown_kind = None
                self.save()
                return existing
            account = Account(
                id="acc-" + digest[:12], label=label or identity.account_name or f"account-{len(self.accounts) + 1}",
                cookie=identity.cookie, ua=identity.ua, query=identity.query, device_id=identity.device_id,
                web_id=identity.web_id, pc_version=identity.pc_version, account_name=identity.account_name,
                source=identity.source or "manual",
            )
            self.accounts.append(account)
            self.save()
            return account

    def remove_account(self, account_id: str) -> bool:
        with self.lock:
            before = len(self.accounts)
            self.accounts = [a for a in self.accounts if a.id != account_id]
            self.bindings = {k: v for k, v in self.bindings.items() if v.get("account_id") != account_id}
            if len(self.accounts) != before:
                self.save()
                return True
            return False

    def reset_cooldown(self, account_id: str) -> bool:
        with self.lock:
            for a in self.accounts:
                if a.id == account_id:
                    a.cooldown_until = 0
                    a.cooldown_kind = None
                    a.last_error = None
                    a.last_error_kind = None
                    self.save()
                    return True
            return False

    # ------------------------------ selection ------------------------------
    def _eligible(self, now: float):
        return [a for a in self.accounts if a.enabled and a.cooldown_until <= now]

    def choose(self, session_id: str | None = None) -> tuple[Account, bool]:
        """Pick an account. Returns (account, newly_bound).

        A session ID is bound to the account that first served it; if that account is
        cooling down, switching accounts is refused with HTTP 409.
        """
        cfg = self.config["accounts"]
        now = time.time()
        with self.lock:
            if not self.accounts:
                raise AccountPoolError("no account configured", 503, "no_account")
            if session_id and cfg.get("sticky_sessions", True):
                binding = self.bindings.get(session_id)
                if isinstance(binding, dict):
                    acc = next((a for a in self.accounts if a.id == binding.get("account_id")), None)
                    if acc is None:
                        raise AccountPoolError(f"session {session_id} was bound to a removed account", 409, "session_account_conflict")
                    if acc.cooldown_until > now:
                        raise AccountPoolError(
                            f"session {session_id} is bound to account '{acc.label}', which is cooling down ({acc.cooldown_kind}); refusing to switch accounts (409)",
                            409, "session_account_conflict", retry_after=max(1, int(acc.cooldown_until - now)))
                    return acc, False
            eligible = self._eligible(now)
            if not eligible:
                soonest = min((a.cooldown_until for a in self.accounts if a.enabled), default=now)
                wait = max(1, int(soonest - now))
                raise AccountPoolError(f"all accounts are cooling down; retry in {wait}s", 429, "all_accounts_cooling", retry_after=wait)
            if cfg.get("strategy") == "first":
                pick = eligible[0]
            else:
                pick = eligible[self.cursor % len(eligible)]
                self.cursor += 1
            newly_bound = False
            if session_id and cfg.get("sticky_sessions", True):
                self.bindings[session_id] = {"account_id": pick.id, "created_at": now}
                newly_bound = True
            pick.last_used_at = now
            self.save()
            return pick, newly_bound

    def mark_success(self, account_id: str):
        with self.lock:
            for a in self.accounts:
                if a.id == account_id:
                    a.last_used_at = time.time()
                    a.last_error = None
                    a.last_error_kind = None
                    self.save()
                    return

    def mark_failure(self, account_id: str, kind: str, message: str = "") -> tuple[bool, int]:
        """Apply tiered cooldown. Returns (cooled_down, cooldown_seconds). Only invalid/verify/rate_limit cool down."""
        cooldowns = self.config["accounts"].get("cooldowns", {})
        seconds = retry_after_seconds(kind, cooldowns)
        with self.lock:
            for a in self.accounts:
                if a.id == account_id:
                    a.last_error = (message or kind)[:300]
                    a.last_error_kind = kind
                    if seconds > 0:
                        a.cooldown_until = time.time() + seconds
                        a.cooldown_kind = kind
                        self.save()
                        return True, seconds
                    self.save()
                    return False, 0
        return False, 0

    def snapshot(self) -> dict:
        now = time.time()
        with self.lock:
            return {
                "accounts": [a.public() for a in self.accounts],
                "bindings": len(self.bindings),
                "strategy": self.config["accounts"].get("strategy"),
                "sticky_sessions": self.config["accounts"].get("sticky_sessions"),
                "eligible": len(self._eligible(now)),
            }

    # -------------------------------- quota --------------------------------
    def fetch_quota_raw(self, account: Account, transport, timeout: float = 20.0) -> tuple[bool, int | None, object]:
        """POST the real upstream quota endpoint and return the untouched JSON payload.

        Used by /v1/quota so the dsh plugin's existing quota parser sees exactly the
        server shape it was written against (window_limit_section / incentive_quota_section).
        """
        cfg = self.config
        ident = account.identity()
        url = query_url(cfg["upstream"]["base_url"].rstrip("/") + cfg["upstream"]["quota_path"], ident, cfg)
        headers = build_headers(ident, cfg, content_type="application/json")
        try:
            status, data, _hdrs = transport.post_json(url, headers, b"{}", connect_timeout=cfg["upstream"]["connect_timeout_ms"] / 1000.0, read_timeout=timeout)
        except Exception as exc:
            return False, None, str(exc)
        if status != 200:
            return False, status, f"HTTP {status}: {data[:160].decode('utf-8', 'replace')}"
        try:
            return True, status, json.loads(data.decode("utf-8", "replace"))
        except Exception as exc:
            return False, status, f"quota response is not JSON: {exc}"

    def fetch_quota(self, account: Account, transport, timeout: float = 20.0) -> dict:
        cfg = self.config
        ident = account.identity()
        url = query_url(cfg["upstream"]["base_url"].rstrip("/") + cfg["upstream"]["quota_path"], ident, cfg)
        headers = build_headers(ident, cfg, content_type="application/json")
        try:
            status, data, _hdrs = transport.post_json(url, headers, b"{}", connect_timeout=cfg["upstream"]["connect_timeout_ms"] / 1000.0, read_timeout=timeout)
        except Exception as exc:
            return {"ok": False, "error": f"quota request failed: {exc}", "remaining": None, "remaining_display": "—", "buckets": []}
        if status != 200:
            return {"ok": False, "error": f"quota HTTP {status}: {data[:160].decode('utf-8', 'replace')}", "remaining": None, "remaining_display": "—", "buckets": []}
        try:
            payload = json.loads(data.decode("utf-8", "replace"))
        except Exception as exc:
            return {"ok": False, "error": f"quota response is not JSON: {exc}", "remaining": None, "remaining_display": "—", "buckets": []}
        d = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(d, dict):
            return {"ok": False, "error": "quota response has no data", "remaining": None, "remaining_display": "—", "buckets": []}
        remaining = parse_amount(d.get("quota_remaining_amount"))
        buckets = []
        for b in d.get("quota_blance_usage") or []:
            if not isinstance(b, dict):
                continue
            total = parse_amount(b.get("total_amount"))
            used = parse_amount(b.get("used_amount"))
            rem = (total - used) if (isinstance(total, (int, float)) and isinstance(used, (int, float))) else None
            buckets.append({
                "title": b.get("title") or "", "total": total, "used": used, "remaining": rem,
                "total_display": fmt_amount(total), "used_display": fmt_amount(used), "remaining_display": fmt_amount(rem),
                "used_percent": b.get("used_percent"),
            })
        disp = (d.get("current_subscription") or {}).get("display") if isinstance(d.get("current_subscription"), dict) else None
        plan = disp.get("short_name") if isinstance(disp, dict) else None
        return {
            "ok": True, "plan": plan, "remaining": remaining, "remaining_display": fmt_amount(remaining),
            "buckets": buckets, "account_id": account.id, "account_label": account.label,
            "fetched_at": int(time.time() * 1000),
        }


def cli(argv=None) -> int:
    from .config import load_config
    from .identity import load_identity
    from .transport import DoubaoTransport
    parser = argparse.ArgumentParser(prog="python -m doubao_gw.accounts", description="豆包账号池 / 额度")
    sub = parser.add_subparsers(dest="cmd")
    sub.add_parser("list")
    sub.add_parser("sync")
    add = sub.add_parser("add")
    add.add_argument("--label", default=None)
    add.add_argument("--cookie", required=True)
    add.add_argument("--ua", default="")
    add.add_argument("--query", default="")
    rm = sub.add_parser("remove"); rm.add_argument("id")
    rc = sub.add_parser("reset-cooldown"); rc.add_argument("id")
    q = sub.add_parser("quota"); q.add_argument("--id", default=None); q.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    cfg = load_config()
    pool = AccountPool(cfg)
    if args.cmd in (None, "list"):
        print(json.dumps(pool.snapshot(), ensure_ascii=False, indent=2))
        return 0
    if args.cmd == "sync":
        acc = pool.sync_primary_identity(load_identity())
        print(f"已同步主账号 {acc.label} ({acc.id})")
        return 0
    if args.cmd == "add":
        env_q = ""
        ident = make_identity(args.cookie, args.ua, args.query, source="manual")
        acc = pool.add_account(ident, args.label)
        print(f"已加入账号池 {acc.label} ({acc.id})")
        return 0
    if args.cmd == "remove":
        print("已移除" if pool.remove_account(args.id) else "未找到")
        return 0
    if args.cmd == "reset-cooldown":
        print("已重置冷却" if pool.reset_cooldown(args.id) else "未找到")
        return 0
    if args.cmd == "quota":
        accounts = pool.accounts
        if args.id:
            accounts = [a for a in accounts if a.id == args.id]
        if not accounts:
            print("账号池为空"); return 1
        transport = DoubaoTransport(cfg["upstream"]["impersonate"], cfg["upstream"].get("http_version"))
        for a in accounts:
            res = pool.fetch_quota(a, transport)
            if args.json:
                print(json.dumps(res, ensure_ascii=False, indent=2))
            else:
                if not res["ok"]:
                    print(f"{a.label} ({a.id}): 额度读取失败 — {res['error']}")
                    continue
                print(f"{a.label} ({a.id}) 套餐 {res.get('plan') or '—'}  可用额度 {res['remaining_display']}")
                for b in res["buckets"]:
                    print(f"   {b['title']}: 总额 {b['total_display']} / 已用 {b['used_display']} / 剩余 {b['remaining_display']} ({b.get('used_percent')}%)")
        return 0
    parser.print_help()
    return 1


if __name__ == "__main__":
    raise SystemExit(cli())
