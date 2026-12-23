"""Command line helper for doubao_gw: init / status / keys / models / smoke / quota / admin-token."""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.request

from . import __version__
from .accounts import AccountPool, fmt_amount
from .config import (
    DEFAULT_CONFIG, config_path, data_dir, env_path, load_config, save_config, validate_config,
)
from .gateway import GatewayState, UpstreamFailure, failure_http
from .identity import IdentityError, identity_summary, load_identity
from .keys import KeyStore, ensure_admin_token, rotate_admin_token


def cmd_init(args) -> int:
    d = data_dir()
    cfg = load_config() if config_path().exists() and not args.force else None
    if cfg is None or args.force:
        cfg = json.loads(json.dumps(DEFAULT_CONFIG))
        if args.port:
            cfg["server"]["port"] = args.port
        save_config(validate_config(cfg))
        created = True
    else:
        created = False
    token = ensure_admin_token(d)
    keys = KeyStore(d)
    minted = None
    if not keys.list() or args.force:
        minted = keys.create("default", ["models:read", "chat:write"])
    base = f"http://{cfg['server']['host']}:{cfg['server']['port']}"
    print("")
    print("  doubao-gw 初始化完成")
    print("  ────────────────────────────────────────────────")
    print(f"  数据目录     {d}")
    print(f"  配置文件     {'已写入 ' if created else '沿用 '}{config_path()}")
    print(f"  上游         {cfg['upstream']['base_url']}{cfg['upstream']['chat_path']}  (豆包桌面端私有线协议)")
    print(f"  OpenAI 入口  {base}/v1")
    print(f"  管理页       {base}/admin?token={token}")
    print(f"  管理令牌     {token}   (保存在 {d / 'admin.json'})")
    if minted:
        print("")
        print("  默认本地 API Key（只显示这一次，请保存）：")
        print(f"    {minted['token']}")
    else:
        print("")
        print("  已有本地 API Key（列表：python -m doubao_gw.cli keys list）")
    print("")
    print("  下一步：")
    print("    python -m doubao_gw.identity --show              # 查看当前 .env 身份（Cookie 已脱敏）")
    print("    python -m doubao_gw.identity --cdp 9222 --save   # 从豆包客户端 DevTools 口读取并写回 .env")
    print("    python -m doubao_gw.cli models                   # 实时拉取模型菜单")
    print("    python -m doubao_gw.cli smoke                    # 直连上游做一次最小对话自检")
    print("    python -m doubao_gw.gateway                      # 启动回环网关")
    print("")
    return 0


def cmd_status(args) -> int:
    cfg = load_config()
    base = f"http://{cfg['server']['host']}:{cfg['server']['port']}"
    live = None
    try:
        with urllib.request.urlopen(base + "/healthz", timeout=2.5) as r:
            live = json.loads(r.read().decode("utf-8"))
    except Exception:
        live = None
    try:
        ident = identity_summary(load_identity())
    except Exception as exc:
        ident = {"ok": False, "error": str(exc)}
    keys = KeyStore()
    model_doc = {}
    try:
        mf = data_dir() / "models.json"
        if mf.exists():
            d = json.loads(mf.read_text(encoding="utf-8"))
            model_doc = {"count": len(d.get("entries") or []), "fetched_at": d.get("fetched_at"), "source": d.get("source")}
    except Exception:
        pass
    print(json.dumps({
        "version": __version__, "data_dir": str(data_dir()), "gateway": {"running": bool(live), "url": base, "version": (live or {}).get("version")},
        "upstream": {k: cfg["upstream"][k] for k in ("base_url", "chat_path", "legacy_chat_path", "fallback_mode", "impersonate", "http_version")},
        "identity": live.get("identity") if live else ident,
        "catalog": live.get("catalog") if live else model_doc,
        "accounts": live.get("accounts") if live else AccountPool(cfg).snapshot(),
        "keys": len(keys.list()),
        "routing": cfg["routing"],
    }, ensure_ascii=False, indent=2))
    return 0


def cmd_admin_token(args) -> int:
    cfg = load_config()
    token = rotate_admin_token() if args.rotate else ensure_admin_token()
    print(f"管理页: http://{cfg['server']['host']}:{cfg['server']['port']}/admin?token={token}")
    print(f"令牌:   {token}")
    return 0


def cmd_keys(args) -> int:
    load_config()
    keys = KeyStore()
    if args.keys_cmd in (None, "list"):
        from .usage import UsageLog
        print(json.dumps(keys.list(UsageLog().usage_by_key()), ensure_ascii=False, indent=2))
        return 0
    if args.keys_cmd == "create":
        scopes = [s.strip() for s in args.scopes.split(",") if s.strip()] if args.scopes else None
        created = keys.create(args.label or "cli", scopes)
        print("新密钥（只显示这一次）：")
        print(created["token"])
        print(json.dumps(created["record"], ensure_ascii=False, indent=2))
        return 0
    if args.keys_cmd == "revoke":
        removed = keys.revoke(args.id)
        if not removed:
            print("未找到该密钥", file=sys.stderr)
            return 1
        print(f"已吊销 {removed['label']} ({removed['prefix']}…)")
        return 0
    return 1


def cmd_models(args) -> int:
    state = GatewayState()
    if args.refresh:
        try:
            state.catalog.refresh_http()
        except Exception as exc:
            print(f"刷新失败（保留上一份 {len(state.catalog.presets)} 个模型）: {exc}", file=sys.stderr)
            return 2
    else:
        state.catalog.ensure_fresh()
    if args.json:
        print(json.dumps({"summary": state.catalog.summary(), "models": state.catalog.list_presets_brief()}, ensure_ascii=False, indent=2))
        return 0
    s = state.catalog.summary()
    print(f"模型清单：{s['count']} 个（工作 {s['work_count']} / 对话 {s['chat_count']}） · 来源 {s['source']} · 抓取于 {s['fetched_at'] or '—'}{' · 已过期' if s['stale'] else ''}{' · 最近错误: ' + s['last_error'] if s.get('last_error') else ''}")
    print(f"{'网关 id':40} {'名称':22} {'模式':6} {'menu_type':17} {'agent/mode':10} {'默认档位':8} 可选档位")
    for p in state.catalog.presets:
        opts = "/".join(f"{o['level']}:{o['name']}" for o in p.reasoning_options) or "—"
        print(f"{p.id:40} {p.name:22} {'工作' if p.is_work else '对话':6} {p.menu_type:17} {str(p.agent_mode) + '/' + p.mode_id:10} {str(p.reasoning_effort):8} {opts}")
    return 0


def cmd_smoke(args) -> int:
    state = GatewayState()
    model = args.model or state.config["routing"]["default_model"]
    prompt = args.prompt or "Reply with exactly: PONG"
    state.ensure_identity()
    state.catalog.ensure_fresh()
    preset, route = state.catalog.resolve(model)
    account, _ = state.pool.choose(None)
    effort = preset.pick_effort(args.reasoning_effort, state.config["routing"].get("reasoning_default"))
    deep = None if preset.is_work else (True if args.reasoning_effort else None)
    print(f"[smoke] model={preset.id} ({preset.name}) work={preset.is_work} agent_mode={preset.agent_mode} mode_id={preset.mode_id} menu_type={preset.menu_type} effort={effort} account={account.label} source={state.identity.source if state.identity else '?'}", file=sys.stderr)
    t0 = time.time()
    try:
        ps, dec, used, fb = state.start_upstream(account, preset, prompt, effort, deep)
    except UpstreamFailure as fail:
        print(f"[smoke] upstream failure: kind={fail.error.kind} status={fail.status} code={fail.error.code} msg={fail.error}", file=sys.stderr)
        return 2
    content, reasoning, usage = [], [], None
    first_token_ms = None
    ended = False
    for part in ps:
        k = part[0]
        if k == "content":
            if first_token_ms is None:
                first_token_ms = int((time.time() - t0) * 1000)
            content.append(part[1])
        elif k == "reasoning":
            if first_token_ms is None:
                first_token_ms = int((time.time() - t0) * 1000)
            reasoning.append(part[1])
        elif k == "usage":
            usage = part[1]
        elif k == "error":
            print(f"[smoke] in-band error: {part[1]}", file=sys.stderr)
            return 3
        elif k == "end":
            ended = True
            break
    text = "".join(content).lstrip()
    print(json.dumps({
        "ok": bool(text or reasoning), "ms": int((time.time() - t0) * 1000), "first_token_ms": first_token_ms,
        "model": preset.id, "upstream_model_key_tail": preset.model_item_key[-6:], "function": "work" if preset.is_work else "chat",
        "endpoint": "legacy" if used == "legacy" else "main", "fallback": fb, "ended": ended or dec.ended,
        "text": text, "reasoning_chars": len("".join(reasoning)), "reasoning": "".join(reasoning)[:400] or None,
        "usage": usage, "events": dec.events_seen[:20] if hasattr(dec, "events_seen") else None,
    }, ensure_ascii=False, indent=2))
    return 0


def cmd_quota(args) -> int:
    cfg = load_config()
    state = GatewayState()
    accounts = state.pool.accounts
    if args.id:
        accounts = [a for a in accounts if a.id == args.id]
    for a in accounts:
        res = state.pool.fetch_quota(a, state.transport)
        state.quota_cache[a.id] = res
        if args.json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
        elif not res["ok"]:
            print(f"{a.label} ({a.id}): 额度读取失败 — {res['error']}")
        else:
            print(f"{a.label} ({a.id})  套餐 {res.get('plan') or '—'}  可用额度 {res['remaining_display']}")
            for b in res["buckets"]:
                print(f"   {b['title']}: 总额 {b['total_display']} / 已用 {b['used_display']} / 剩余 {b['remaining_display']} ({b.get('used_percent')}%)")
    return 0


def cmd_check(args) -> int:
    state = GatewayState()
    print("身份:", json.dumps(identity_summary(state.ensure_identity()), ensure_ascii=False, indent=2))
    print("模型清单:", json.dumps(state.catalog.summary(), ensure_ascii=False, indent=2))
    print("账号池:", json.dumps(state.pool.snapshot(), ensure_ascii=False, indent=2))
    return 0


def build_parser():
    parser = argparse.ArgumentParser(prog="python -m doubao_gw.cli", description="doubao-gw 命令行")
    sub = parser.add_subparsers(dest="cmd")
    p = sub.add_parser("init"); p.add_argument("--port", type=int, default=None); p.add_argument("--force", action="store_true"); p.set_defaults(func=cmd_init)
    p = sub.add_parser("status"); p.set_defaults(func=cmd_status)
    p = sub.add_parser("admin-token"); p.add_argument("--rotate", action="store_true"); p.set_defaults(func=cmd_admin_token)
    p = sub.add_parser("keys"); p.add_argument("keys_cmd", nargs="?", choices=["list", "create", "revoke"]); p.add_argument("label", nargs="?"); p.add_argument("id", nargs="?"); p.add_argument("--scopes", default=None); p.set_defaults(func=cmd_keys)
    p = sub.add_parser("models"); p.add_argument("--refresh", action="store_true"); p.add_argument("--json", action="store_true"); p.set_defaults(func=cmd_models)
    p = sub.add_parser("smoke"); p.add_argument("--model", default=None); p.add_argument("--prompt", default=None); p.add_argument("--reasoning-effort", default=None); p.set_defaults(func=cmd_smoke)
    p = sub.add_parser("quota"); p.add_argument("--id", default=None); p.add_argument("--json", action="store_true"); p.set_defaults(func=cmd_quota)
    p = sub.add_parser("check"); p.set_defaults(func=cmd_check)
    return parser


def main(argv=None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if not getattr(args, "func", None):
        parser.print_help()
        return 1
    try:
        return args.func(args)
    except IdentityError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
