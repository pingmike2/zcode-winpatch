#!/bin/bash
# wb-activity.sh — WorkBuddy 国际版每日签到 + 活跃上报
#
# 每个号按顺序做两件事：
#   1) 每日签到领积分：GET /v2/billing/meter/checkin-activity-status 判状态，
#      未签则 POST /v2/billing/meter/daily-checkin（国际版每日 25 分，逐日连登）
#   2) 活跃上报：POST /v2/report 发一条 chat_request_send，点亮 growth 连登天数
#
# 注意：活跃上报本身不发积分，只点亮连登；积分全靠第 1 步的签到。
# 国际版路径用 /v2 前缀（国区用无前缀 /billing/meter/*），实测 /v2 可用。
#
# 每天 cron 跑一次：读 plugin-auth.json 全部 workbuddy 号，逐号处理
# 代理：providers.json 的 workbuddy-ai.accountProxies[email] 优先，
#       回退 settings.json 的 proxyCustom；都没有则直连
# 日志：/root/wb-activity.log；凭证不落日志
export PATH=/usr/local/lib/nodejs/node-v24.11.1-linux-x64/bin:$PATH

LOG=/root/wb-activity.log
echo "=== $(date -Is) ===" >> "$LOG"

node --input-type=module <<'EOF' >> "$LOG" 2>&1
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const BASE = 'https://www.workbuddy.ai';
const DOMAIN = 'www.workbuddy.ai';
const APP = '3.17.2';

// 按号代理: providers.json 里 workbuddy-ai.accountProxies[email] 优先,
// 回退 settings.json 的全局 proxyCustom; 每号各自 curl -x, 与插件同出口 IP
function readAccountProxies() {
  const out = { global: '' };
  try {
    const s = JSON.parse(fs.readFileSync('/root/.config/magpie/settings.json', 'utf8'));
    out.global = s.proxyCustom || '';
  } catch {}
  try {
    const p = JSON.parse(fs.readFileSync('/root/.config/magpie/providers.json', 'utf8'));
    const wb = (p.providers || []).find(x => x.id === 'workbuddy-ai');
    out.perAccount = wb?.accountProxies || {};
  } catch (e) {
    console.log(`providers.json unreadable, falling back to global proxy: ${String(e).slice(0, 80)}`);
    out.perAccount = {};
  }
  return out;
}
const PROXIES = readAccountProxies();
// curl 选项注入防护: 拒绝以 - 开头的配置值
function proxyFor(email) {
  const raw = PROXIES.perAccount[email] || PROXIES.global || '';
  if (typeof raw !== 'string' || !raw || raw.startsWith('-') || /[\r\n\0]/.test(raw)) return '';
  return raw;
}
function proxyHostOf(px) {
  if (!px) return '(direct)';
  try { return new URL(px).host || '(masked)'; } catch { return '(masked)'; }
}
console.log(`proxy: per-account from providers.json (fallback: global proxyCustom)`);

function readAccounts() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync('/root/.config/magpie/plugin-auth.json', 'utf8'));
  } catch (e) {
    console.log(`plugin-auth.json unreadable: ${String(e).slice(0, 80)}`);
    process.exit(1);
  }
  const strip = (s) => String(s ?? '').replace(/[\r\n\0]/g, '');
  const out = [];
  for (const [k, v] of Object.entries(raw)) {
    if (!k.startsWith('workbuddy')) continue;
    if (v.type !== 'oauth' || !v.access || !v.uid) continue;
    out.push({ id: k, email: strip(v.accountId) || k, access: strip(v.access), uid: strip(v.uid), domain: strip(v.domain) || DOMAIN });
  }
  return out;
}

function headers(a) {
  return [
    '-H', 'Content-Type: application/json',
    '-H', 'Accept: application/json',
    '-H', `User-Agent: WorkBuddy/${APP}`,
    '-H', `Authorization: Bearer ${a.access}`,
    '-H', `X-User-Id: ${a.uid}`,
    '-H', `X-Domain: ${a.domain}`,
    '-H', 'X-Product: SaaS',
    '-H', 'X-IDE-Type: WorkBuddy',
  ];
}

function chatRequestSendEvent(uid) {
  const now = Date.now();
  const cid = `wb-act-${now}`;
  return [{
    eventCode: 'chat_request_send',
    timestamp: now,
    reportDelay: 0,
    mode: 'craft',
    conversationId: cid,
    requestId: `${cid}-req`,
    inputLength: 12,
    requestModelId: 'fast-model',
    requestModelName: 'fast-model',
    isPlan: false,
    agentName: 'cli',
    agentType: 'conversation',
    userId: uid,
  }];
}

function curlJson(url, a, body) {
  const px = proxyFor(a.email);
  const args = ['-s', '--max-time', '30', ...(px ? ['-x', px] : []),
    '-X', 'POST', url, ...headers(a),
    '-d', typeof body === 'string' ? body : JSON.stringify(body)];
  const out = execFileSync('curl', args, { encoding: 'utf8', timeout: 35000 });
  try { return JSON.parse(out); } catch { return { _raw: out.slice(0, 120) }; }
}

function report(a) {
  const j = curlJson(`${BASE}/v2/report`, a, chatRequestSendEvent(a.uid));
  return { code: j.code, msg: j.msg };
}

function checkin(a) {
  const st = curlJson(`${BASE}/v2/billing/meter/checkin-activity-status`, a, {});
  const d = st?.data || {};
  if (!d.active) return { outcome: 'inactive' };
  if (d.today_checked_in) return { outcome: 'done', credit: d.today_credit };
  const got = curlJson(`${BASE}/v2/billing/meter/daily-checkin`, a, {});
  if (got.code === 0) return { outcome: 'claimed', credit: got?.data?.credit, streak: got?.data?.streak_days };
  if (got.code === 1001) return { outcome: 'done' };
  return { outcome: 'failed', msg: got.msg || got.code };
}

function balance(a) {
  const j = curlJson(`${BASE}/billing/meter/get-user-resource-summary`, a, {});
  const pkgs = j?.data?.Packages || [];
  return pkgs.map(p => `${p.CycleRemainCapacity}/${p.CycleTotalCapacity}`).join(' , ') || 'no-data';
}

const accs = readAccounts();
if (!accs.length) { console.log('no workbuddy oauth accounts'); process.exit(0); }

let ok = 0;
for (const a of accs) {
  try {
    const ck = checkin(a);
    const r = report(a);
    const bal = balance(a);
    console.log(`${a.email} checkin=${ck.outcome}${ck.credit ? '+' + ck.credit : ''}${ck.streak ? ' streak=' + ck.streak : ''}${ck.msg ? ' ' + ck.msg : ''} report=${r.code} via=${proxyHostOf(proxyFor(a.email))} balance=[${bal}]`);
    if (r.code === 0 && ck.outcome !== 'failed') ok++;
  } catch (e) {
    console.log(`${a.email} ERR ${String(e).slice(0, 120)}`);
  }
  await new Promise(r => setTimeout(r, 1200));
}
console.log(`done: ${ok}/${accs.length} reported`);
EOF
