#!/usr/bin/env node
// zcode-captcha-claim3.mjs — 手动领取辅助页 v3
// 1) 多账号下拉，显示名=accountId 邮箱；2) 免验证直领先行，3007 才弹滑块；
// 3) 监听全接口（ip:端口直达），页面显示本机入口
// 路由：/ (页面) /cfg (captcha配置) /accounts (账号列表) /claim (POST 领取)
import http from 'node:http';
import fs from 'node:fs';

const ZC = 'https://zcode.z.ai';
const PORT = 12696;

// planCandidates: 用上游接口拿可领套餐, 不自己猜期数
// 1) GET /api/v1/zcode-plan/billing/preview?app_version=<VER> -> data.plans[].planId (官方探测端点)
// 2) 再扫 marketing/touch banner(seq 0..5) 的 buttons.args.plan_id
// 3) 都空才按日期兜底(每天一期, 周末版带 -wk)
// 4) ZCODE_PLAN 环境变量可强制指定, 排最前
// 注意: APP_VERSION 直接决定 feed 里有没有 deliveries。4.0.0 下 marketing/touch 恒返回空数组,
//       4.2.0(插件 packages/zcode 的最低版本) 才能看到 ZCODE WEEKEND BUILD。客户端 configs 的
//       builtin_provider_config_json 也已指到 r52, 版本低于 4.2 会被上游按旧客户端处理。
const APP_VERSION = process.env.ZCODE_APP_VERSION || '4.2.0';

// touchPlans: 从 marketing/touch 的 deliveries 里提取可领套餐
// 参照 magpie-community/plugins packages/zcode index.mjs:1163-1187
// banner.buttons[].action = {"type":"claim_zcode_plan","args":{"plan_id":…}}
// 名字在同级 banner.background.args.zcode_plan.name —— 层级不固定, 必须递归找
const CLAIM_ACTION = 'claim_zcode_plan';
function touchPlans(data) {
  if (!data || typeof data !== 'object') return [];
  const d = data.deliveries;
  if (d == null) return [];
  if (!Array.isArray(d)) return [];
  const out = [];
  for (const dv of d) {
    const ids = [], names = [];
    const walk = (v, depth) => {
      if (!v || typeof v !== 'object' || depth > 24) return;
      if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
      if (v.type === CLAIM_ACTION && v.args && typeof v.args.plan_id === 'string' && v.args.plan_id.trim()) {
        ids.push(v.args.plan_id.trim());
      }
      if (v.zcode_plan && typeof v.zcode_plan === 'object' && typeof v.zcode_plan.name === 'string') {
        names.push(v.zcode_plan.name);
      }
      for (const k of Object.keys(v)) walk(v[k], depth + 1);
    };
    walk(dv, 0);
    for (const id of ids) out.push({ plan_id: id, name: (names[0] || '').trim() || id });
  }
  const seen = new Set();
  return out.filter((p) => (seen.has(p.plan_id) ? false : (seen.add(p.plan_id), true)));
}

// planCandidates: 只用上游真实下发的套餐, 不按日期猜期号。
// 猜错会拿到 1001 目标不存在, 而且会把一次性验证码 token 白烧掉, 所以宁可不领。
// 1) marketing/touch?seq=0 的 banner (唯一可靠来源, 插件同款)
// 2) billing/preview 的 data.plans[] (上游没下发时整段为空, 加了也无害)
// 3) ZCODE_PLAN 环境变量可强制指定(人工指定, 不算猜)
async function planCandidates(a) {
  const out = [];
  const push = (id, name) => {
    if (!id || typeof id !== 'string') return;
    const v = id.trim();
    if (v && !out.some((x) => x.plan_id === v)) out.push({ plan_id: v, name: (name || '').trim() || v });
  };

  // 只查 seq=0: 连发 seq0..8 会被上游判为刷接口(magpie plugins#676), 一次足够
  try {
    const r = await fetch(`${ZC}/api/v1/marketing/touch?seq=0`,
      { headers: { Authorization: 'Bearer ' + a.jwt, ...marketingHeaders(a.device) } });
    let j = null;
    try { j = JSON.parse(await r.text()); } catch {}
    for (const p of touchPlans(j && j.data)) push(p.plan_id, p.name);
  } catch {}

  // 官方预检端点: 3.18.2 起要带 platform
  try {
    const r = await fetch(`${ZC}/api/v1/zcode-plan/billing/preview?app_version=${APP_VERSION}&platform=win32-x64`, {
      headers: { Authorization: 'Bearer ' + a.jwt, ...marketingHeaders(a.device), 'X-ZCode-App-Version': APP_VERSION },
    });
    const j = JSON.parse(await r.text());
    for (const p of ((j && j.data && j.data.plans) || [])) push(p && (p.planId || p.plan_id), p && p.name);
  } catch {}

  const forced = process.env.ZCODE_PLAN;
  if (forced) {
    const i = out.findIndex((x) => x.plan_id === forced);
    if (i > 0) out.splice(i, 1);
    if (i !== 0) out.unshift({ plan_id: forced, name: forced });
  }
  return out;
}

const AUTH_PATH = '/root/.config/magpie/plugin-auth.json';

function readAccounts() {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(AUTH_PATH, 'utf8')); } catch { return []; }
  const out = [];
  for (const [k, v] of Object.entries(raw)) {
    if (!k.startsWith('zcode')) continue;
    let jwt = '', device = '';
    try {
      const r = typeof v.refresh === 'string' ? JSON.parse(v.refresh) : v.refresh;
      if (r && typeof r === 'object') { jwt = r.jwt || ''; device = r.device || ''; }
    } catch {}
    if (!jwt) continue;
    out.push({ id: k, jwt, device, label: (v.accountId && v.accountId.includes('@')) ? v.accountId : k });
  }
  return out;
}

function marketingHeaders(device) {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ZCode/' + APP_VERSION + ' Chrome/130.0.6723.152 Electron/33.0.0 Safari/537.36';
  return {
    'X-ZCode-App-Version': APP_VERSION,
    'X-Platform': 'win32-x64',
    'X-Client-Language': 'zh-CN',
    'User-Agent': UA,
    'Accept': 'application/json',
    'Referer': 'https://zcode.z.ai/',
    'Origin': 'https://zcode.z.ai',
    ...(device ? { 'X-Device-Mid': device } : {}),
  };
}

async function doClaim(a, planId, verifyParam) {
  const headers = {
    'Content-Type': 'application/json', Accept: 'application/json',
    Authorization: 'Bearer ' + a.jwt,
    ...marketingHeaders(a.device),
  };
  if (verifyParam) {
    headers['X-Aliyun-Captcha-Verify-Param'] = verifyParam;
    headers['X-Aliyun-Captcha-Verify-Region'] = 'sgp';
  }
  const r = await fetch(`${ZC}/api/v1/zcode-plan/billing/claim`, {
    method: 'POST', headers, body: JSON.stringify({ plan_id: planId }),
  });
  const t = await r.text();
  fs.appendFileSync('/tmp/zcode-claim-captcha.log',
    `${new Date().toISOString()} ${a.id} ${planId} verify=${verifyParam ? 'yes' : 'no'} ${r.status} ${t.slice(0, 300)}\n`);
  let code = null, msg = '';
  try { const j = JSON.parse(t); code = j.code; msg = j.msg || ''; } catch {}
  // 3007 = 缺/错验证码(不是失败, 是"等你过滑块"); 1001 = 该期套餐不存在; 1003 = 今天已领过
  const verdict =
    code === 0    ? 'claimed' :
    code === 3007 ? 'captcha' :
    code === 1001 ? 'noplan'  :
    code === 1003 ? 'done'    : 'failed';
  return { http: r.status, body: t.slice(0, 600), code, msg, verdict };
}

const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ZCode Captcha Claim</title>
<style>body{font:15px/1.6 system-ui;margin:20px;max-width:820px;background:#111;color:#ddd}
button{padding:10px 18px;font-size:15px;border-radius:8px;border:1px solid #555;background:#1f6feb;color:#fff}
pre{background:#000;color:#0f0;padding:10px;border-radius:6px;min-height:50px;white-space:pre-wrap;word-break:break-all}
select{padding:8px;font-size:15px}#cap{margin:12px 0}small{color:#888}code{color:#7ee787}</style>
</head><body>
<h3>ZCode 手动过验证码领取</h3>
<div><small>本机入口: <code id="localEntry"></code>（隧道地址易逝，重启后换新隧道，仍用此 ip:port）</small></div>
<div>账号: <select id="acc"></select> <small>(先免验证直领，被风控拦才弹滑块)</small></div>
<div id="cap"></div>
<p><button id="go">点此领取</button></p>
<pre id="log">ready</pre>
<script>
const log = s => { document.getElementById('log').textContent += '\\n' + s; };
let CFG = null, SDKLoaded = false;
async function init(){
  document.getElementById('localEntry').textContent = location.hostname + ':' + (location.port||'');
  const accs = await (await fetch('/accounts')).json();
  const sel = document.getElementById('acc');
  for (const a of accs) { const o=document.createElement('option'); o.value=a.id; o.textContent=a.label; sel.appendChild(o); }
  sel.value = new URLSearchParams(location.search).get('acc') || accs[0]?.id;
  const r = await fetch('/cfg?acc='+encodeURIComponent(sel.value));
  CFG = await r.json();
  log('cfg ' + JSON.stringify(CFG));
}
function loadSdk(cfg) {
  if (SDKLoaded) return Promise.resolve();
  return new Promise((res, rej) => {
    window.AliyunCaptchaConfig = { region: cfg.region, prefix: cfg.prefix };
    const s = document.createElement('script');
    s.src = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js';
    s.onload = () => { SDKLoaded = true; res(); }; s.onerror = () => rej(new Error('sdk load failed'));
    document.head.appendChild(s);
  });
}
let PLAN_ID = '';   // 本次锁定的期号, 从直领 3007 那一刻起固定, 滑块后沿用同一个
async function claimWith(verifyParam) {
  const q = new URLSearchParams(location.search);
  const r = await fetch('/claim', { method:'POST', headers:{'content-type':'application/json'},
    body: JSON.stringify({ acc: document.getElementById('acc').value,
      plan_id: PLAN_ID || q.get('plan') || '', captchaVerifyParam: verifyParam })});
  return r.json();
}
document.getElementById('go').onclick = async () => {
  if(!CFG||CFG.error){ log('no cfg'); return; }
  log('try no-captcha direct claim...');
  const direct = await claimWith(null);
  if (direct.noplan_available) {
    log('⚠️ 当前没有可领套餐: 上游 feed 未下发任何 banner。不猜期号, 不浪费你的滑块。');
    log('   (marketing/touch deliveries 为空 / billing/preview 无 plans)');
    return;
  }
  if (direct.need_captcha) {
    PLAN_ID = direct.pid || '';   // 锁定: 滑块成功后提交的还是这一期
    log('上游要求人机验证 (3007) — 锁定期号 ' + (PLAN_ID||'?') + ', 弹滑块...');
    await loadSdk(CFG);
    window.initAliyunCaptcha({
      SceneId: CFG.sceneId, prefix: CFG.prefix, mode: 'popup', element: '#cap', button: '#go',
      region: CFG.region, language: 'cn',
      success: async (captchaVerifyParam) => {
        log('captcha ok, claiming...');
        const r = await claimWith(captchaVerifyParam);
        log('claim -> ' + JSON.stringify(r));
        if (r.ok) log('✅ 领取成功: ' + (r.pid||''));
        else if (r.verdict === 'captcha') log('❌ 验证码未被接受(3007), 滑块可能已过期, 重试一次');
        else if (r.verdict === 'done') log('ℹ️ 今天已领过这个套餐 (1003)');
        else if (r.verdict === 'noplan') log('ℹ️ 该期套餐不存在 (1001), 明天活动期换了再试');
        else log('❌ 失败 code=' + r.code + ' ' + (r.msg||''));
      },
      fail: e => log('captcha fail ' + JSON.stringify(e)),
    });
  } else {
    log('claim -> ' + JSON.stringify(direct));
    if (direct.ok && direct.verdict === 'claimed') log('✅ 领取成功: ' + (direct.pid||''));
    else if (direct.verdict === 'done')   log('ℹ️ 今天已领过 (1003)');
    else if (direct.verdict === 'noplan') log('ℹ️ 该期套餐不存在 (1001), 上游已换期, 刷新页面重新取号');
    else if (direct.verdict === 'failed') log('❌ 失败 code=' + direct.code + ' ' + (direct.msg||''));
  }
};
init().catch(e=>log('init err '+e));
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const json = (o) => { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify(o)); };
  if (u.pathname === '/') { res.writeHead(200, {'content-type':'text/html; charset=utf-8'}); return res.end(page); }
  if (u.pathname === '/accounts') return json(readAccounts().map(a => ({ id: a.id, label: a.label })));
  if (u.pathname === '/cfg') {
    const accs = readAccounts();
    const acc = accs.find(a => a.id === (u.searchParams.get('acc') || '')) || accs[0];
    try {
      const h = { ...marketingHeaders(acc?.device), ...(acc?.jwt ? { Authorization: 'Bearer ' + acc.jwt } : {}) };
      const r = await fetch(`${ZC}/api/v1/client/configs`, { headers: h });
      const j = await r.json();
      const c = j?.data?.configs?.captcha;
      return json(c && typeof c === 'object'
        ? { region: c.region, prefix: c.prefix, sceneId: c.sceneId }
        : { error: 'no captcha cfg' });
    } catch (e) { return json({ error: String(e) }); }
  }
  if (u.pathname === '/claim' && req.method === 'POST') {
    let body=''; req.on('data',c=>body+=c);
    req.on('end', async () => {
      try {
        const { acc, plan_id, captchaVerifyParam } = JSON.parse(body||'{}');
        const accs = readAccounts();
        if (!accs.length) return json({ ok: false, error: 'NO_ACCOUNT' });
        if (acc && !accs.some(x => x.id === acc)) return json({ ok: false, error: 'ACC_NOT_FOUND', acc });
        const a = accs.find(x => x.id === acc) || accs[0];
        // plan_id 未显式指定时动态解析(套餐 ID 随活动期数变化, 写死会过期)
        // 带验证码时: 只发一次请求. 验证码是一次性的, 多试会把 token 烧在 1001 上.
        let list;
        if (plan_id) list = [plan_id];
        else {
          const all = (await planCandidates(a)).map(x => x.plan_id).filter(Boolean);
          if (!all.length) {
            // 上游此刻没有任何活动 banner: 不猜期号, 直接告知, 不消耗验证码
            console.log('no plan available for ' + a.id + ' (feed empty)');
            return json({ ok: false, error: 'NO_PLAN_AVAILABLE', noplan_available: true });
          }
          list = all;
        }
        let out = null, pid = list[0] || '';
        const want = captchaVerifyParam ? list.slice(0, 1) : list;   // 验证码一次性: 只发第一个
        for (const cand of want) {
          pid = cand;
          out = await doClaim(a, pid, captchaVerifyParam);
          if (out.code === 0 || out.code === 1003) break;   // 成功/已领过就停
          if (out.code === 3007) break;                     // 要验证码: 交给前端弹滑块
        }
        if (!out) return json({ ok: false, error: 'NO_PLAN', pid });
        if (!captchaVerifyParam && out.code === 3007) return json({ need_captcha: true, code: out.code, pid, verdict: out.verdict });
        return json({ ok: out.code === 0, pid, code: out.code, verdict: out.verdict, msg: out.msg });
      } catch (e) { return json({ ok: false, error: String(e) }); }
    });
    return;
  }
  res.writeHead(404); res.end('no');
});
server.listen(PORT, () => console.log('listening ' + PORT + ' on all interfaces'));

