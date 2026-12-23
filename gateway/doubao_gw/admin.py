"""Self-contained admin page for doubao_gw (no external assets)."""

ADMIN_HTML_TEMPLATE = r"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>豆包本机网关 · 管理台</title>
<style>
:root{--bg:#0f1115;--panel:#171a21;--panel2:#1d212a;--text:#e6e9ef;--muted:#8b93a7;--border:#2a3040;--accent:#4f8cff;--ok:#3fb950;--warn:#d29922;--err:#f85149;--mono:ui-monospace,SFMono-Regular,Consolas,monospace}
@media (prefers-color-scheme: light){:root{--bg:#f4f6fa;--panel:#fff;--panel2:#f0f2f7;--text:#1b2030;--muted:#5c667a;--border:#d9deea}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
header{display:flex;align-items:center;gap:14px;padding:14px 22px;border-bottom:1px solid var(--border);background:var(--panel);position:sticky;top:0;z-index:5}
h1{font-size:16px;margin:0;font-weight:650}.sp{flex:1}.muted{color:var(--muted)}.mono{font-family:var(--mono);font-size:12px}
nav{display:flex;gap:6px;padding:12px 22px 0;flex-wrap:wrap}nav button{background:transparent;border:1px solid transparent;color:var(--muted);padding:7px 14px;border-radius:8px;cursor:pointer;font-size:14px}
nav button.on{background:var(--panel);border-color:var(--border);color:var(--text);font-weight:600}
main{padding:16px 22px 60px;max-width:1320px}.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr))}
.card{background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:14px 16px}.card h3{margin:0 0 10px;font-size:13px;color:var(--muted);font-weight:600}
.stat .v{font-size:24px;font-weight:700;font-variant-numeric:tabular-nums}.stat .l{color:var(--muted);font-size:12px}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:7px 9px;border-bottom:1px solid var(--border);vertical-align:top}th{color:var(--muted);font-weight:600;font-size:12px;white-space:nowrap}
tr:last-child td{border-bottom:0}.scroll{overflow:auto;max-height:480px}
input,textarea,select{background:var(--panel2);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:7px 9px;font:inherit;width:100%}
textarea{font-family:var(--mono);font-size:12px;min-height:78px;resize:vertical}
label.f{display:block;margin:10px 0 4px;color:var(--muted);font-size:12px}
button.btn{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:8px 14px;cursor:pointer;font-weight:600}
button.btn.sec{background:var(--panel2);color:var(--text);border:1px solid var(--border);font-weight:500}
button.btn.danger{background:transparent;color:var(--err);border:1px solid var(--err);padding:4px 10px;font-weight:500}
button.btn.small{padding:4px 10px;font-size:12px}
button.btn:disabled{opacity:.5;cursor:default}
.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.pill{display:inline-block;padding:1px 8px;border-radius:99px;border:1px solid var(--border);font-size:11px;color:var(--muted);white-space:nowrap}
.pill.ok{color:var(--ok);border-color:var(--ok)}.pill.err{color:var(--err);border-color:var(--err)}.pill.warn{color:var(--warn);border-color:var(--warn)}.pill.blue{color:var(--accent);border-color:var(--accent)}
.toast{position:fixed;right:18px;bottom:18px;background:var(--panel);border:1px solid var(--border);padding:10px 14px;border-radius:10px;max-width:520px;display:none;z-index:9;box-shadow:0 8px 30px rgba(0,0,0,.3)}
.toast.err{border-color:var(--err)}.keybox{background:var(--panel2);border:1px dashed var(--accent);border-radius:10px;padding:12px;margin-top:12px;word-break:break-all;font-family:var(--mono)}
.kv{display:grid;grid-template-columns:150px 1fr;gap:6px 12px;font-size:13px}.kv .k{color:var(--muted)}
h2{font-size:15px;margin:22px 0 10px}fieldset{border:1px solid var(--border);border-radius:12px;padding:8px 16px 16px;margin:0;background:var(--panel)}legend{padding:0 6px;color:var(--muted);font-size:12px}
code{font-family:var(--mono);background:var(--panel2);padding:1px 5px;border-radius:4px;font-size:12px}
.quota-grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(230px,1fr))}
.qcard{background:var(--panel2);border:1px solid var(--border);border-radius:10px;padding:10px 12px}.qcard .big{font-size:22px;font-weight:700}
</style>
</head>
<body>
<header><h1>豆包本机 OpenAI 网关</h1><span class="pill blue" id="verPill">v__VERSION__</span><span class="pill">doubao.com /chat/completion</span><span class="sp"></span><span class="muted mono" id="baseUrl"></span></header>
<nav>
  <button class="on" data-tab="overview">概览</button>
  <button data-tab="keys">密钥</button>
  <button data-tab="models">模型与路由</button>
  <button data-tab="accounts">账号与额度</button>
  <button data-tab="usage">用量统计</button>
  <button data-tab="help">接入说明</button>
</nav>
<main>
  <div id="authBox" class="card" style="display:none">
    <h3>需要管理令牌</h3>
    <p class="muted">令牌保存在本机 <code>data/admin.json</code>，也可以运行 <code>python -m doubao_gw.cli admin-token</code> 查看。</p>
    <div class="row"><input id="tokenInput" placeholder="adm_…" style="max-width:460px"><button class="btn" id="tokenGo">进入</button></div>
  </div>

  <section id="tab-overview" class="tab">
    <div class="grid" id="overviewStats"></div>
    <h2>身份 / 上游 / 传输</h2>
    <div class="card"><div class="kv" id="overviewKv"></div></div>
    <h2>端点</h2>
    <div class="card"><div class="kv" id="overviewEndpoints"></div></div>
  </section>

  <section id="tab-keys" class="tab" style="display:none">
    <div class="card">
      <h3>新建本地 API Key</h3>
      <div class="row">
        <input id="keyLabel" placeholder="用途标签，例如：vscode / chatbox" style="max-width:340px">
        <label class="row muted" style="width:auto"><input type="checkbox" id="scopeChat" checked style="width:auto"> chat:write</label>
        <label class="row muted" style="width:auto"><input type="checkbox" id="scopeModels" checked style="width:auto"> models:read</label>
        <button class="btn" id="keyCreate">生成密钥</button>
      </div>
      <div id="newKeyBox" class="keybox" style="display:none"></div>
    </div>
    <h2>已有密钥</h2>
    <div class="card scroll"><table><thead><tr><th>标签</th><th>前缀</th><th>权限</th><th>创建时间</th><th>最近使用</th><th>请求</th><th>Tokens</th><th></th></tr></thead><tbody id="keysBody"></tbody></table></div>
  </section>

  <section id="tab-models" class="tab" style="display:none">
    <fieldset><legend>路由设置（保存后立即生效，写入 data/config.json）</legend>
      <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(230px,1fr))">
        <div><label class="f">默认模型 default_model</label><input id="rDefaultModel"></div>
        <div><label class="f">未知模型回退 unknown_model_fallback</label><input id="rFallbackModel"></div>
        <div><label class="f">上游回退策略 fallback_mode</label><select id="rFallbackMode"><option value="auto">auto（仅 404 / 非 SSE / 网络 / 协议错误）</option><option value="never">never（只用主端点）</option></select></div>
        <div><label class="f">curl_cffi 指纹 impersonate</label><input id="rImpersonate"></div>
        <div><label class="f">HTTP 版本 http_version</label><input id="rHttpVersion" type="number" min="1" max="3"></div>
        <div><label class="f">模型清单 TTL（分钟）</label><input id="rTtl" type="number" min="0"></div>
        <div><label class="f">强制思考档位 reasoning_default（留空=模型默认）</label><input id="rReasoningDefault" placeholder="例如 5 / high"></div>
        <div><label class="f">OpenAI tools 模拟 tool_emulation</label><select id="rToolEmu"><option value="false">关闭</option><option value="true">开启（仅提示模拟）</option></select></div>
      </div>
      <label class="f">模型别名 aliases（JSON：对外 id → 豆包模型 id）</label><textarea id="rAliases"></textarea>
      <label class="f">禁用模型 disabled_models（每行一个网关 id）</label><textarea id="rDisabled"></textarea>
      <div class="row" style="margin-top:14px"><button class="btn" id="rSave">保存路由</button><button class="btn sec" id="rRefresh">向上游刷新模型清单</button><span class="muted" id="catSummary"></span></div>
    </fieldset>
    <h2>豆包模型预设（来自客户端菜单 / brief_list） <input id="modelFilter" placeholder="过滤 id / 名称 / 模式" style="max-width:260px;margin-left:12px;display:inline-block;width:auto"></h2>
    <div class="card scroll"><table><thead><tr><th>网关模型 id</th><th>名称</th><th>模式</th><th>menu_type</th><th>agent_mode / mode_id</th><th>默认档位</th><th>可选推理档位</th><th>倍率</th><th>上游 key 尾</th><th>状态</th></tr></thead><tbody id="modelsBody"></tbody></table></div>
  </section>

  <section id="tab-accounts" class="tab" style="display:none">
    <div class="row" style="margin-bottom:12px">
      <button class="btn" id="accSync">重新读取 .env / identity.json 并同步主账号</button>
      <button class="btn sec" id="accQuota">读取额度（只读）</button>
      <span class="muted" id="accSummary"></span>
    </div>
    <div class="card scroll"><table><thead><tr><th>账号</th><th>ID</th><th>Cookie</th><th>device_id</th><th>状态</th><th>冷却剩余</th><th>最近错误</th><th>额度</th><th></th></tr></thead><tbody id="accountsBody"></tbody></table></div>
    <h2>额度（/alice/commerce/sale/subscription/quota/summary/）</h2>
    <div class="card"><div id="quotaBox" class="muted">尚未读取。点“读取额度（只读）”。</div></div>
  </section>

  <section id="tab-usage" class="tab" style="display:none">
    <div class="grid" id="usageStats"></div>
    <h2>按模型</h2><div class="card scroll"><table><thead><tr><th>模型</th><th>请求</th><th>失败</th><th>输入</th><th>输出</th><th>合计</th><th>平均耗时</th><th>平均首字</th></tr></thead><tbody id="usageModelBody"></tbody></table></div>
    <h2>按密钥</h2><div class="card scroll"><table><thead><tr><th>密钥</th><th>请求</th><th>Tokens</th></tr></thead><tbody id="usageKeyBody"></tbody></table></div>
    <h2>按天</h2><div class="card scroll"><table><thead><tr><th>日期</th><th>请求</th><th>输入</th><th>输出</th><th>合计</th></tr></thead><tbody id="usageDayBody"></tbody></table></div>
    <h2>最近请求 <button class="btn sec small" id="usageReload" style="margin-left:8px">刷新</button></h2>
    <div class="card scroll"><table><thead><tr><th>时间</th><th>密钥</th><th>模型</th><th>流式</th><th>状态</th><th>回退</th><th>输入</th><th>输出</th><th>耗时</th><th>首字</th><th>原因</th></tr></thead><tbody id="usageRecentBody"></tbody></table></div>
  </section>

  <section id="tab-help" class="tab" style="display:none">
    <div class="card">
      <h3>OpenAI 兼容接入（零签名纯 HTTP · 豆包 /chat/completion）</h3>
      <p>Base URL：<code id="helpBase"></code>　API Key：在“密钥”页生成的 <code>sk-doubao-…</code></p>
      <pre class="mono" style="white-space:pre-wrap;background:var(--panel2);padding:12px;border-radius:8px" id="helpCurl"></pre>
      <p class="muted">提示词会经由本机网关转发到 <code>https://www.doubao.com/chat/completion</code>（豆包桌面端私有线协议，不是官方 API）。Cookie 与设备标识来自本机客户端登录态，只保存在本机 .env / data；网关只监听 127.0.0.1。</p>
    </div>
  </section>
</main>
<div class="toast" id="toast"></div>
<script>
(function(){
  var state = { token: '', tab: 'overview', models: [], routing: null, overview: null };
  var $ = function(id){ return document.getElementById(id); };
  function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]; }); }
  function toast(msg, isErr){ var t = $('toast'); t.textContent = msg; t.className = 'toast' + (isErr ? ' err' : ''); t.style.display = 'block'; clearTimeout(toast._t); toast._t = setTimeout(function(){ t.style.display = 'none'; }, 4400); }
  function fmt(n){ return Number(n || 0).toLocaleString('zh-CN'); }
  function fmtTime(v){ if (!v) return '—'; var d = new Date(typeof v === 'number' ? v : Date.parse(v)); if (isNaN(d.getTime())) return String(v); var p = function(x){ return String(x).padStart(2, '0'); }; return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()); }
  function fmtMs(ms){ if (ms == null) return '—'; return ms >= 1000 ? (ms/1000).toFixed(2) + ' s' : Math.round(ms) + ' ms'; }
  function getToken(){
    var u = new URL(location.href); var q = u.searchParams.get('token');
    if (q) { sessionStorage.setItem('gw_admin_token', q); history.replaceState(null, '', u.pathname); }
    return sessionStorage.getItem('gw_admin_token') || localStorage.getItem('gw_admin_token') || '';
  }
  function api(path, opts){
    opts = opts || {}; var headers = Object.assign({ 'Authorization': 'Bearer ' + state.token }, opts.headers || {});
    if (opts.body && typeof opts.body !== 'string') { opts.body = JSON.stringify(opts.body); headers['content-type'] = 'application/json'; }
    return fetch('/admin/api/' + path, Object.assign({}, opts, { headers: headers })).then(function(r){
      return r.text().then(function(t){ var j; try { j = JSON.parse(t); } catch(e) { j = { error: { message: t } }; } if (!r.ok) throw new Error((j.error && j.error.message) || ('HTTP ' + r.status)); return j; });
    });
  }
  function setTab(name){
    state.tab = name;
    document.querySelectorAll('nav button').forEach(function(b){ b.classList.toggle('on', b.getAttribute('data-tab') === name); });
    document.querySelectorAll('.tab').forEach(function(s){ s.style.display = 'none'; });
    $('tab-' + name).style.display = '';
    if (name === 'overview') loadOverview();
    if (name === 'keys') loadKeys();
    if (name === 'models') loadModels();
    if (name === 'accounts') loadAccounts();
    if (name === 'usage') loadUsage();
    if (name === 'help') { renderHelp(); }
  }
  function stat(label, value){ return '<div class="card stat"><div class="v">' + value + '</div><div class="l">' + esc(label) + '</div></div>'; }
  function kv(k, v){ return '<div class="k">' + esc(k) + '</div><div>' + v + '</div>'; }
  function showError(e){ toast(String(e && e.message ? e.message : e), true); if (String(e && e.message || e).indexOf('401') >= 0 || String(e && e.message || '').indexOf('令牌') >= 0) $('authBox').style.display = ''; }

  function loadOverview(){
    api('overview').then(function(d){
      state.overview = d; state.routing = d.routing;
      $('verPill').textContent = 'v' + d.version;
      $('baseUrl').textContent = d.listen;
      var id = d.identity || {}; var cat = d.catalog || {}; var u = d.usage || {}; var acc = d.accounts || {};
      $('overviewStats').innerHTML =
        stat('模型预设', fmt(cat.count) + ' <span class="muted" style="font-size:12px">(' + fmt(cat.work_count) + ' 工作 / ' + fmt(cat.chat_count) + ' 对话)</span>') +
        stat('本地密钥', fmt(d.keys)) +
        stat('账号池 / 可用', fmt((acc.accounts || []).length) + ' / ' + fmt(acc.eligible)) +
        stat('累计请求', fmt(u.requests)) +
        stat('累计 Tokens', fmt(u.total_tokens)) +
        stat('平均首字延迟', fmtMs(u.avg_first_token_ms));
      var identPill = id.ok ? '<span class="pill ok">可用</span>' : ('<span class="pill err">不可用</span> ' + esc(id.error || ''));
      var idLine = id.ok ? (identPill + ' 来源 <code>' + esc(id.source) + '</code>　设备 <code>' + esc(id.device_id) + '</code>　Cookie ' + fmt(id.cookie_count) + ' 个 (' + esc((id.cookie_names || []).join(', ')) + ')') : identPill;
      var missing = id.ok && id.required_missing && id.required_missing.length ? '<br><span class="muted">未具备的必需 Cookie（桌面 sessionid 路线可缺省部分）：' + esc(id.required_missing.join(', ')) + '</span>' : '';
      $('overviewKv').innerHTML =
        kv('登录身份', idLine + missing + '<br><span class="muted">UA: ' + esc((id.ua || '').slice(0, 120)) + '</span>') +
        kv('上游（私有协议）', '<code>' + esc(d.upstream.base_url + d.upstream.chat_path) + '</code> <span class="pill">' + esc(d.upstream.fallback_mode) + ' 回退</span><br><span class="muted">旧端点回退：' + esc(d.upstream.legacy_chat_path) + '（仅 404 / 非 SSE / 网络 / 协议错误；风控/鉴权/参数错误不回退）</span>') +
        kv('传输层', esc((d.transport || {}).backend) + ' · impersonate <code>' + esc((d.transport || {}).impersonate) + '</code> · HTTP/' + esc((d.transport || {}).http_version) + ' · 不带 a_bogus / msToken') +
        kv('模型清单', fmt(cat.count) + ' 个 · 来源 <code>' + esc(cat.source) + '</code> · 抓取于 ' + esc(fmtTime(cat.fetched_at)) + (cat.stale ? ' <span class="pill warn">已过期</span>' : '') + (cat.last_error ? '<br><span class="muted">' + esc(cat.last_error) + '</span>' : '')) +
        kv('路由', '默认 <code>' + esc((d.routing || {}).default_model) + '</code> · 未知回退 <code>' + esc((d.routing || {}).unknown_model_fallback) + '</code> · 别名 ' + fmt(Object.keys((d.routing || {}).aliases || {}).length) + ' 个') +
        kv('运行时间', fmt(Math.round(d.uptime_sec / 60)) + ' 分钟 · Python ' + esc(d.python));
      $('overviewEndpoints').innerHTML =
        kv('Chat Completions', '<code>POST ' + esc(d.listen) + '/v1/chat/completions</code> <span class="muted">（stream 与非流式；Bearer 本地 key）</span>') +
        kv('Models', '<code>GET ' + esc(d.listen) + '/v1/models</code>') +
        kv('健康检查', '<code>GET ' + esc(d.listen) + '/healthz</code>') +
        kv('管理页', '<code>GET ' + esc(d.listen) + '/admin</code>');
    }).catch(showError);
  }

  function loadKeys(){
    api('keys').then(function(d){
      var rows = (d.keys || []).map(function(k){
        var use = k.usage || {};
        return '<tr><td>' + esc(k.label) + '</td><td class="mono">' + esc(k.prefix) + '…</td><td>' + esc((k.scopes || []).join(', ')) + '</td><td>' + fmtTime(k.created_at) + '</td><td>' + fmtTime(k.last_used_at) + '</td><td>' + fmt(use.requests) + '</td><td>' + fmt(use.total_tokens) + '</td><td><button class="btn danger" data-revoke="' + esc(k.id) + '">吊销</button></td></tr>';
      }).join('') || '<tr><td colspan="8" class="muted">还没有密钥</td></tr>';
      $('keysBody').innerHTML = rows;
      $('keysBody').querySelectorAll('[data-revoke]').forEach(function(b){ b.onclick = function(){ if (!confirm('吊销后使用该密钥的本地工具会立即收到 401，继续？')) return; api('keys/' + b.getAttribute('data-revoke'), { method: 'DELETE' }).then(function(){ toast('已吊销'); loadKeys(); }).catch(showError); }; });
    }).catch(showError);
  }
  function createKey(){
    var scopes = []; if ($('scopeChat').checked) scopes.push('chat:write'); if ($('scopeModels').checked) scopes.push('models:read');
    if (!scopes.length) return toast('至少选择一个权限', true);
    api('keys', { method: 'POST', body: { label: $('keyLabel').value || 'local', scopes: scopes } }).then(function(d){
      var box = $('newKeyBox'); box.style.display = '';
      box.innerHTML = '<div>新密钥只显示这一次，请立即复制保存：</div><div style="margin-top:6px;user-select:all"><b>' + esc(d.token) + '</b></div>';
      $('keyLabel').value = ''; toast('已生成新密钥'); loadKeys();
    }).catch(showError);
  }

  function loadModels(){
    api('routing').then(function(d){
      state.routing = d.routing; state.models = d.models || [];
      $('rDefaultModel').value = d.routing.default_model || '';
      $('rFallbackModel').value = d.routing.unknown_model_fallback || '';
      $('rFallbackMode').value = d.upstream.fallback_mode || 'auto';
      $('rImpersonate').value = d.upstream.impersonate || '';
      $('rHttpVersion').value = d.upstream.http_version == null ? '' : d.upstream.http_version;
      $('rTtl').value = d.models.ttl_minutes;
      $('rReasoningDefault').value = d.routing.reasoning_default == null ? '' : d.routing.reasoning_default;
      $('rToolEmu').value = d.routing.tool_emulation ? 'true' : 'false';
      $('rAliases').value = JSON.stringify(d.routing.aliases || {}, null, 2);
      $('rDisabled').value = (d.routing.disabled_models || []).join('\n');
      var cat = d.catalog || {};
      $('catSummary').textContent = cat.count + ' 个模型 · ' + cat.work_count + ' 工作 / ' + cat.chat_count + ' 对话 · 来源 ' + cat.source + (cat.fetched_at ? ' · ' + fmtTime(cat.fetched_at) : '') + (cat.stale ? ' · 已过期' : '') + (cat.last_error ? ' · 最近错误: ' + cat.last_error : '');
      renderModels();
    }).catch(showError);
  }
  function renderModels(){
    var q = ($('modelFilter').value || '').toLowerCase();
    var rows = state.models.filter(function(m){ return !q || m.id.toLowerCase().indexOf(q) >= 0 || String(m.name || '').toLowerCase().indexOf(q) >= 0 || m.mode.indexOf(q) >= 0; }).map(function(m){
      var opts = (m.reasoning_options || []).map(function(o){ return o.level + ':' + o.name; }).join(' / ') || '—';
      var modePill = m.mode === 'work' ? '<span class="pill blue">工作</span>' : '<span class="pill">对话</span>';
      var status = m.disabled ? '<span class="pill err">已禁用</span>' : '<span class="pill ok">启用</span>';
      return '<tr><td class="mono">' + esc(m.id) + '</td><td>' + esc(m.name) + '</td><td>' + modePill + '</td><td class="mono">' + esc(m.menu_type) + '</td><td class="mono">' + esc(m.agent_mode) + ' / ' + esc(m.mode_id) + '</td><td>' + esc(m.reasoning_effort) + '</td><td class="mono">' + esc(opts) + '</td><td>' + esc(m.rate ? m.rate.text : '—') + '</td><td class="mono">…' + esc(m.key_tail || '') + '</td><td>' + status + '</td></tr>';
    }).join('');
    $('modelsBody').innerHTML = rows || '<tr><td colspan="10" class="muted">没有匹配的模型</td></tr>';
  }
  function saveRouting(){
    var aliases;
    try { aliases = JSON.parse($('rAliases').value || '{}'); } catch(e) { return toast('aliases 不是合法 JSON：' + e.message, true); }
    var disabled = $('rDisabled').value.split(/\r?\n/).map(function(s){ return s.trim(); }).filter(Boolean);
    var rd = $('rReasoningDefault').value.trim();
    var patch = {
      routing: { default_model: $('rDefaultModel').value.trim(), unknown_model_fallback: $('rFallbackModel').value.trim(), aliases: aliases, disabled_models: disabled, reasoning_default: rd === '' ? null : rd, tool_emulation: $('rToolEmu').value === 'true' },
      upstream: { fallback_mode: $('rFallbackMode').value, impersonate: $('rImpersonate').value.trim(), http_version: $('rHttpVersion').value === '' ? null : Number($('rHttpVersion').value) },
      models: { ttl_minutes: Number($('rTtl').value) }
    };
    api('routing', { method: 'PUT', body: patch }).then(function(){ toast('路由已保存到 data/config.json'); loadModels(); }).catch(showError);
  }
  function refreshModels(){
    $('catSummary').textContent = '正在向上游刷新模型清单…';
    api('models/refresh', { method: 'POST' }).then(function(d){ toast('模型清单已刷新：' + d.catalog.count + ' 个模型'); loadModels(); }).catch(function(e){ showError(e); loadModels(); });
  }

  function loadAccounts(){
    api('accounts').then(function(d){
      state.accounts = d; var accs = d.accounts || [];
      $('accSummary').textContent = '账号 ' + accs.length + ' 个 · 可用 ' + d.eligible + ' · 会话绑定 ' + d.bindings + ' 个 · 策略 ' + d.strategy + (d.sticky_sessions ? '（粘性会话）' : '');
      $('accountsBody').innerHTML = accs.map(function(a){
        var st = a.enabled ? (a.cooling ? '<span class="pill warn">冷却: ' + esc(a.cooldown_kind || '') + '</span>' : '<span class="pill ok">可用</span>') : '<span class="pill">已停用</span>';
        var q = a.quota; var qtxt = q ? (q.ok ? esc(q.remaining_display) : '<span class="muted">读取失败</span>') : '—';
        return '<tr><td>' + esc(a.label) + (a.source === 'primary' ? ' <span class="pill blue">.env 主账号</span>' : '') + '</td><td class="mono">' + esc(a.id) + '</td><td>' + esc(a.cookie) + '</td><td class="mono">' + esc(a.device_id) + '</td><td>' + st + '</td><td>' + (a.cooling ? fmt(a.cooldown_remaining_seconds) + ' s' : '—') + '</td><td class="muted">' + esc((a.last_error || '—').slice(0, 80)) + '</td><td>' + qtxt + '</td><td><button class="btn sec small" data-reset="' + esc(a.id) + '">解除冷却</button> <button class="btn danger" data-rma="' + esc(a.id) + '">移除</button></td></tr>';
      }).join('') || '<tr><td colspan="9" class="muted">账号池为空</td></tr>';
      $('accountsBody').querySelectorAll('[data-reset]').forEach(function(b){ b.onclick = function(){ api('accounts/' + b.getAttribute('data-reset') + '/reset', { method: 'POST' }).then(function(){ toast('已解除冷却'); loadAccounts(); }).catch(showError); }; });
      $('accountsBody').querySelectorAll('[data-rma]').forEach(function(b){ b.onclick = function(){ if (!confirm('从账号池移除该账号？（不会删除 .env）')) return; api('accounts/' + b.getAttribute('data-rma'), { method: 'DELETE' }).then(function(){ toast('已移除'); loadAccounts(); }).catch(showError); }; });
      renderQuota(d.quota_cache || {});
    }).catch(showError);
  }
  function renderQuota(cache){
    var keys = Object.keys(cache || {});
    if (!keys.length) { $('quotaBox').className = 'muted'; $('quotaBox').textContent = '尚未读取。点“读取额度（只读）”。'; return; }
    $('quotaBox').className = '';
    $('quotaBox').innerHTML = keys.map(function(k){
      var q = cache[k];
      if (!q || !q.ok) return '<div class="qcard" style="margin-bottom:10px"><b>' + esc(k) + '</b> <span class="pill err">读取失败</span><div class="muted">' + esc(q && q.error || '') + '</div></div>';
      var bs = (q.buckets || []).map(function(b){ return '<div style="margin-top:6px"><b>' + esc(b.title) + '</b>：总额 ' + esc(b.total_display) + ' · 已用 ' + esc(b.used_display) + ' · 剩余 ' + esc(b.remaining_display) + ' <span class="muted">(' + esc(b.used_percent) + '%)</span></div>'; }).join('');
      return '<div class="qcard" style="margin-bottom:10px"><div class="row"><b>' + esc(q.account_label || k) + '</b> <span class="pill">' + esc(q.plan || '—') + '</span><span class="sp"></span><span class="muted">可用额度</span> <span class="big">' + esc(q.remaining_display) + '</span></div>' + bs + '</div>';
    }).join('');
  }
  function loadQuota(){
    $('quotaBox').className = 'muted'; $('quotaBox').textContent = '正在读取额度…';
    api('accounts/quota', { method: 'POST', body: {} }).then(function(d){ state.quota = {}; (d.quotas || []).forEach(function(q){ state.quota[q.account_id] = q; }); renderQuota(state.quota); toast('额度已读取'); }).catch(showError);
  }
  function syncAccounts(){
    api('accounts/sync', { method: 'POST', body: {} }).then(function(d){ toast('已重新读取身份并同步账号池'); loadAccounts(); }).catch(showError);
  }

  function loadUsage(){
    api('usage').then(function(d){
      var t = d.totals || {};
      $('usageStats').innerHTML =
        stat('请求总数', fmt(t.requests)) + stat('失败', fmt(t.errors)) +
        stat('输入 Tokens', fmt(t.prompt_tokens)) + stat('输出 Tokens', fmt(t.completion_tokens)) +
        stat('推理 Tokens', fmt(t.reasoning_tokens)) + stat('缓存命中 Tokens', fmt(t.cached_tokens)) +
        stat('平均耗时', fmtMs(t.avg_duration_ms)) + stat('平均首字', fmtMs(t.avg_first_token_ms));
      $('usageModelBody').innerHTML = (d.by_model || []).map(function(m){ return '<tr><td class="mono">' + esc(m.model) + '</td><td>' + fmt(m.requests) + '</td><td>' + fmt(m.errors) + '</td><td>' + fmt(m.prompt_tokens) + '</td><td>' + fmt(m.completion_tokens) + '</td><td>' + fmt(m.total_tokens) + '</td><td>' + fmtMs(m.avg_duration_ms) + '</td><td>' + fmtMs(m.avg_first_token_ms) + '</td></tr>'; }).join('') || '<tr><td colspan="8" class="muted">暂无数据</td></tr>';
      $('usageKeyBody').innerHTML = (d.by_key || []).map(function(k){ return '<tr><td>' + esc(k.label || k.key_id) + '</td><td>' + fmt(k.requests) + '</td><td>' + fmt(k.total_tokens) + '</td></tr>'; }).join('') || '<tr><td colspan="3" class="muted">暂无数据</td></tr>';
      $('usageDayBody').innerHTML = (d.by_day || []).slice().reverse().map(function(x){ return '<tr><td>' + esc(x.day) + '</td><td>' + fmt(x.requests) + '</td><td>' + fmt(x.prompt_tokens) + '</td><td>' + fmt(x.completion_tokens) + '</td><td>' + fmt(x.total_tokens) + '</td></tr>'; }).join('') || '<tr><td colspan="5" class="muted">暂无数据</td></tr>';
      $('usageRecentBody').innerHTML = (d.recent || []).map(function(r){
        var ok = r.status === 'ok';
        return '<tr><td>' + fmtTime(r.ts) + '</td><td>' + esc(r.key_label || '—') + '</td><td class="mono">' + esc(r.model || '—') + '</td><td>' + (r.stream ? '是' : '否') + '</td><td>' + (ok ? '<span class="pill ok">成功</span>' : '<span class="pill err" title="' + esc(r.error_message || '') + '">失败 ' + esc(r.error_code || r.http_status) + '</span>') + '</td><td>' + (r.fallback ? '<span class="pill warn">' + esc(r.fallback) + '</span>' : '—') + '</td><td>' + fmt(r.prompt_tokens) + '</td><td>' + fmt(r.completion_tokens) + '</td><td>' + fmtMs(r.duration_ms) + '</td><td>' + fmtMs(r.first_token_ms) + '</td><td>' + esc(r.finish_reason || '—') + '</td></tr>';
      }).join('') || '<tr><td colspan="11" class="muted">暂无请求</td></tr>';
    }).catch(showError);
  }

  function renderHelp(){
    var base = location.origin;
    var model = (state.routing && state.routing.default_model) || 'doubao-deepseek-v4.1-flash';
    $('helpBase').textContent = base + '/v1';
    var payload = JSON.stringify({ model: model, stream: true, messages: [{ role: 'user', content: '你好，介绍一下你自己' }] });
    $('helpCurl').textContent = ['curl ' + base + '/v1/chat/completions', '  -H "Authorization: Bearer sk-doubao-…"', '  -H "Content-Type: application/json"', "  -d '" + payload + "'"].join('\n');
  }

  function boot(){
    state.token = getToken();
    document.querySelectorAll('nav button').forEach(function(b){ b.onclick = function(){ setTab(b.getAttribute('data-tab')); }; });
    $('tokenInput').addEventListener('keydown', function(e){ if (e.key === 'Enter') { $('tokenGo').click(); } });
    $('tokenGo').onclick = function(){ var v = $('tokenInput').value.trim(); if (!v) return; state.token = v; sessionStorage.setItem('gw_admin_token', v); localStorage.setItem('gw_admin_token', v); $('authBox').style.display = 'none'; api('overview').then(function(){ toast('令牌有效'); setTab('overview'); }).catch(showError); };
    $('keyCreate').onclick = createKey;
    $('rSave').onclick = saveRouting;
    $('rRefresh').onclick = refreshModels;
    $('modelFilter').addEventListener('input', renderModels);
    $('usageReload').onclick = loadUsage;
    $('accSync').onclick = syncAccounts;
    $('accQuota').onclick = loadQuota;
    var t = new URL(location.href).searchParams.get('token');
    if (t) { state.token = t; sessionStorage.setItem('gw_admin_token', t); history.replaceState(null, '', location.pathname); }
    if (!state.token) { $('authBox').style.display = ''; return; }
    api('overview').then(function(){ $('authBox').style.display = 'none'; setTab('overview'); }).catch(function(e){ $('authBox').style.display = ''; $('tokenInput').placeholder = '令牌无效：' + e.message; });
  }
  boot();
})();
</script>
</body>
</html>"""


def admin_html(version: str = "0.2.0") -> str:
    return ADMIN_HTML_TEMPLATE.replace("__VERSION__", version)
