/*
 * Ant Motors — Cloudflare Pages Functions 后端（Supabase 多租户）
 * 替代原 server.js（node:sqlite）。前端 index.html 保持不变，仍走 /api/*。
 *
 * 部署：Cloudflare Pages，构建输出目录 = app，本文件提供 /api/*。
 * 环境变量（在 Cloudflare Pages → Settings → Environment variables 设置，service_role 用 Secret）：
 *   SUPABASE_SERVICE_ROLE_KEY      = <service_role key>  （仅服务端用，切勿暴露给浏览器）
 *   收款（可选）：ALIPAY_APP_ID / ALIPAY_PRIVATE_KEY(PKCS8 PEM) / ALIPAY_PUBLIC_KEY(支付宝公钥)
 *                 三者都设置后 /api/subscribe 走真实支付宝 WAP 支付，否则回退到开发态模拟支付。
 *
 * ⚠️ 项目 URL 固定在下面 SUPABASE_URL_FIXED，故意不读 env.SUPABASE_URL：
 *    历史上这里曾被一个拼错的 ref（…fkvm… 而不是 …fkvk…）指向**不存在的主机**，
 *    导致每次请求都被 Cloudflare 回 error 1016 / HTTP 530。写死 + 单一来源可杜绝复发。
 *
 * 鉴权：自包含（PBKDF2 本地哈希 + 自签发会话 token 存 tokens 表）。
 *      Supabase Auth 仅作 best-effort 增强，不可用也不影响注册/登录。
 */
import { createClient } from '@supabase/supabase-js';

// Supabase 项目 URL（公开信息，写死以避免拼写类事故）
const SUPABASE_URL_FIXED = 'https://mcjvlohnyfkvkftrvxeq.supabase.co';

// Supabase 客户端在首个请求时用 context.env 初始化（Cloudflare Workers 无 process.env）
let SUPABASE_URL = SUPABASE_URL_FIXED;
let SUPABASE_KEY = '';
let sb = null;
// Optional env fallback for hostname -> company binding (no SQL required):
//   COMPANY_HOSTS = "antmotors.autos:co_a4812811971e,valor.autos:co_xxxxxxxx"
let COMPANY_HOSTS = '';
function getSb(env) {
  COMPANY_HOSTS = env.COMPANY_HOSTS || COMPANY_HOSTS;
  if (!sb) {
    SUPABASE_URL = SUPABASE_URL_FIXED;
    SUPABASE_KEY = env.SUPABASE_SERVICE_ROLE_KEY || '';
    sb = createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false }
    });
  }
  return sb;
}

const TOP_TIERS = ['boss', 'partnerA', 'partnerB'];
// Companies whose owner accounts may act as PLATFORM SUPPORT, i.e. sign in at
// /admin.html and read/reply to the in-app support chats of every tenant. Kept as
// an allow-list so an ordinary dealership owner can never read another company's
// conversation, and so no new Cloudflare secret has to be provisioned.
const PLATFORM_ADMIN_COMPANIES = new Set(['co_a4812811971e']);
const isPlatformSupport = (emp) => !!(emp && isTop(emp) && PLATFORM_ADMIN_COMPANIES.has(emp.companyId));
const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000;
const TRIAL_DAYS = 14;
const APP_VER = 'cf-supabase-1';

// 会员宽限期（天）：宽限期内服务照常，只是不能再生成新码。
const GRACE_QR_DAYS = 30;      // 二维码：30 天
const GRACE_DOMAIN_DAYS = 60;  // 专属域名：60 天
// 试用到期后的宽限：期内已上架的车辆照常展示和销售（canSell 不变），但加新车/加人/加门店
// 一律照旧被额度拦下。宽限纯粹是「缓冲 + 明说」，不是解锁——用户明确要求过这一点，
// 别把它改成"宽限期内可以继续加车"，那会直接冲掉升级付费的动机。
const GRACE_TRIAL_DAYS = 7;

// 定价：**以人民币为基准**，美元按固定汇率 6.8 换算（保留 2 位小数，不随市价波动）。
const FX_CNY_PER_USD = 6.8;
const toUsd = (cny) => Math.round((cny / FX_CNY_PER_USD) * 100) / 100;
// 档位额度：null = 无限。features.domain = 专属域名，features.qr = 公司二维码。
const PLANS = {
  free: {
    id: 'free', name: '免费', nameEn: 'Free', rank: 0,
    monthly: { cny: 0, usd: 0 }, yearly: { cny: 0, usd: 0 },
    quotas: { cars: 7, employees: 2, showrooms: 1 },
    features: { domain: false, qr: false }
  },
  standard: {
    id: 'standard', name: '普通会员', nameEn: 'Standard', rank: 1,
    monthly: { cny: 31, usd: toUsd(31) }, yearly: { cny: 310, usd: toUsd(310) },
    quotas: { cars: 50, employees: 8, showrooms: 2 },
    features: { domain: false, qr: false }
  },
  premium: {
    id: 'premium', name: '高级会员', nameEn: 'Premium', rank: 2,
    monthly: { cny: 58, usd: toUsd(58) }, yearly: { cny: 588, usd: toUsd(588) },
    quotas: { cars: null, employees: null, showrooms: null },
    features: { domain: true, qr: true }
  }
};
// 未识别的老档位（trial / owner / monthly / yearly / 空）= 不限额、给全功能：
// 新规则上线时绝不能把已有客户卡住。
const LEGACY_QUOTAS = { cars: null, employees: null, showrooms: null };
const LEGACY_FEATURES = { domain: true, qr: true };
const quotasOf = (planId) => (PLANS[planId] ? PLANS[planId].quotas : LEGACY_QUOTAS);
const featuresOf = (planId) => (PLANS[planId] ? PLANS[planId].features : LEGACY_FEATURES);
// 某个额度是否够用（limit=null 表示无限）
async function quotaCheck(companyId, planId, kind) {
  const limit = quotasOf(planId)[kind];
  if (limit == null) return { limit: null, used: 0, ok: true };
  const table = kind === 'cars' ? 'cars' : (kind === 'employees' ? 'employees' : 'showrooms');
  let q = sb.from(table).select('id', { count: 'exact', head: true }).eq('company_id', companyId);
  if (table !== 'showrooms') q = q.eq('deleted', 0);
  const { count } = await q;
  const used = count || 0;
  return { limit, used, ok: used < limit };
}

const now = () => Date.now();
const clampTs = (t) => { const n = now(); const v = +t; return (!v || v > n) ? n : v; };
const isTop = (emp) => !!emp && TOP_TIERS.includes(emp.tier);

/* --------------------------------------------------------------------- local password auth
 * The app already issues and validates its OWN session tokens (tokens table), so Supabase Auth
 * is only used for password verification + user creation. When the Supabase Auth service is
 * unreachable (HTTP 530 from the project's edge), we fall back to a PBKDF2 hash kept in the
 * employee record (data._pw). This keeps registration/login working no matter what Auth does.
 * authDown: once an Auth call fails in a connectivity way, skip Auth for this worker instance.
 */
let authDown = false;
const te = new TextEncoder();
function b64(buf) { const b = new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s); }
function unb64(str) { const bin = atob(str); const o = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) o[i] = bin.charCodeAt(i); return o; }
async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', te.encode(String(password)), { name: 'PBKDF2' }, false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256);
  return b64(bits);
}
async function makePwRecord(password) {
  const iterations = 100000;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { alg: 'pbkdf2-sha256', it: iterations, s: b64(salt), h: await pbkdf2(password, salt, iterations) };
}
async function checkPwRecord(password, rec) {
  if (!rec || typeof rec !== 'object' || !rec.s || !rec.h) return false;
  try { return (await pbkdf2(password, unb64(rec.s), rec.it || 100000)) === rec.h; } catch (e) { return false; }
}
const isAuthUnreachable = (msg) => /53\d|unreachable|fetch failed|network|timeout/i.test(String(msg || ''));
/* strip the password record before employee data ever leaves the server */
function stripPw(d) {
  if (!d || typeof d !== 'object') return d || {};
  const out = Object.assign({}, d);
  delete out._pw;
  // `devices` holds native push tokens registered via /api/device. It is SERVER-ONLY
  // state: it must never reach a client, otherwise the client would echo it back on its
  // next push and clobber a token another device had registered (applyPush shallow-merges
  // employee data for owner-tier users). Stripping here covers both the login response
  // and pull()'s employee list in one place.
  delete out.devices;
  return out;
}

/* --------------------------------------------------------------------- response */
function send(code, obj, extra) {
  const body = JSON.stringify(obj);
  return new Response(body, {
    status: code,
    headers: Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Cache-Control': 'no-store'
    }, extra || {})
  });
}
async function readBody(req) {
  try { const t = await req.text(); return t ? JSON.parse(t) : {}; }
  catch (e) { return {}; }
}
async function readForm(req) {
  const t = await req.text();
  const out = {};
  for (const pair of t.split('&')) {
    if (!pair) continue;
    const i = pair.indexOf('=');
    out[decodeURIComponent(pair.slice(0, i))] = decodeURIComponent(pair.slice(i + 1));
  }
  return out;
}

/* --------------------------------------------------------------------- alipay
 * Real Alipay WAP payment (alipay.trade.wap.pay) with RSA2 signing via Web Crypto.
 * Secrets come from Cloudflare env vars (never hard-coded):
 *   ALIPAY_APP_ID, ALIPAY_PRIVATE_KEY (PKCS8 PEM), ALIPAY_PUBLIC_KEY (支付宝公钥, SPKI PEM),
 *   ALIPAY_GATEWAY (optional, default openapi.alipay.com), ALIPAY_RETURN_URL (optional).
 * When absent we fall back to the dev simulate flow, so local/dev never breaks.
 */
function alipayConfig(env) {
  const appId = (env.ALIPAY_APP_ID || '').trim();
  const privateKey = (env.ALIPAY_PRIVATE_KEY || '').trim();
  const publicKey = (env.ALIPAY_PUBLIC_KEY || '').trim();
  if (!appId || !privateKey || !publicKey) return null;
  return { appId, privateKey, publicKey, gateway: (env.ALIPAY_GATEWAY || 'https://openapi.alipay.com/gateway.do').trim() };
}
function pemToDer(pem) {
  const b64 = String(pem).replace(/-----(BEGIN|END)[^-]+-----/g, '').replace(/\s+/g, '');
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}
function b64ToBytes(b64) {
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
function alipayTs(d) {
  const bj = new Date(d.getTime() + 8 * 3600 * 1000); // Beijing time
  const p = (n) => String(n).padStart(2, '0');
  return `${bj.getUTCFullYear()}-${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())} ${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}:${p(bj.getUTCSeconds())}`;
}
async function rsaSign(content, pem) {
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(pem), { name: 'RSASSA-PKCS1-v1_5', hash: { name: 'SHA-256' } }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5', hash: { name: 'SHA-256' } }, key, new TextEncoder().encode(content));
  let bin = ''; const u = new Uint8Array(sig);
  for (let i = 0; i < u.length; i++) bin += String.fromCharCode(u[i]);
  return btoa(bin);
}
async function rsaVerify(content, sigB64, pem) {
  const key = await crypto.subtle.importKey('spki', pemToDer(pem), { name: 'RSASSA-PKCS1-v1_5', hash: { name: 'SHA-256' } }, false, ['verify']);
  return crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5', hash: { name: 'SHA-256' } }, key, b64ToBytes(sigB64), new TextEncoder().encode(content));
}
function alipaySignContent(params, includeSignType) {
  // 网关请求签名：sign_type 参与签名（仅排除 sign）；异步通知验签：sign 与 sign_type 都排除。
  return Object.keys(params)
    .filter((k) => k !== 'sign' && (includeSignType || k !== 'sign_type') && params[k] !== '' && params[k] != null)
    .sort().map((k) => `${k}=${params[k]}`).join('&');
}
async function alipayPayUrl(cfg, biz, opts) {
  const params = {
    app_id: cfg.appId, method: 'alipay.trade.wap.pay', format: 'JSON', charset: 'utf-8',
    sign_type: 'RSA2', timestamp: alipayTs(new Date()), version: '1.0',
    notify_url: opts.notifyUrl, return_url: opts.returnUrl, biz_content: JSON.stringify(biz),
  };
  params.sign = await rsaSign(alipaySignContent(params, true), cfg.privateKey);
  return cfg.gateway + '?' + Object.keys(params).map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`).join('&');
}
async function alipayAppOrder(cfg, biz, opts) {
  // 支付宝 APP 支付（alipay.trade.app.pay）：返回已签名的 orderStr 字符串，由原生 SDK 调起支付宝 App 付款。
  const params = {
    app_id: cfg.appId, method: 'alipay.trade.app.pay', format: 'JSON', charset: 'utf-8',
    sign_type: 'RSA2', timestamp: alipayTs(new Date()), version: '1.0',
    notify_url: opts.notifyUrl, biz_content: JSON.stringify(biz),
  };
  params.sign = await rsaSign(alipaySignContent(params, true), cfg.privateKey);
  return Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
}
async function alipayVerify(form, cfg) {
  if (!form || !form.sign) return false;
  return rsaVerify(alipaySignContent(form), form.sign, cfg.publicKey);
}
function sendText(code, text, extra) {
  return new Response(text, { status: code, headers: Object.assign({
    'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store',
  }, extra || {}) });
}

/* --------------------------------------------------------------------- companies */
async function companyById(id) {
  const { data } = await sb.from('companies').select('*').eq('id', id).maybeSingle();
  return data;
}
function publicCompany(row) {
  // `contact` belongs here too: the app reads the company-wide contact from /api/company
  // as the fallback for a salesperson who shared a link but left no number of their own.
  // Without it that fallback silently never populated and customers saw "no contact".
  return { id: row.id, name: row.name, logo: row.logo || null, bio: row.bio || '', code: row.code, plan: row.plan, status: row.status, permanent: !!row.permanent, contact: contactOf(row) };
}
// Company-level public contact (name / phone / WhatsApp). Shown on a tenant's own
// domain (e.g. antmotors.autos) for customers who browse directly (no sales share
// link). Null when nothing is set, so the client can fall back to the agent.
function contactOf(row) {
  if (!row) return null;
  const name = row.contact_name || null;
  const phone = row.contact_phone || null;
  const wa = row.contact_wa || null;
  if (!name && !phone && !wa) return null;
  return { name, phone, wa };
}
// Compact company descriptor sent to customer views (homepage list + single car),
// including the public contact so the bottom bar can show the company contact.
function companyInfoOf(co) {
  if (!co) return null;
  // Accept EITHER a raw companies row (contact_name/…) or a publicCompany() shape
  // that already flattened it into `contact`. The single-car public route used to
  // call companyInfoOf(publicCompany(co)) — the second contactOf() found no
  // contact_* columns on the already-mapped object and returned null, so every car
  // page the customer opens from a share link lost the dealer's contact details.
  const contact = co.contact || contactOf(co) || null;
  return { id: co.id, name: co.name, logo: co.logo || null, contact: contact };
}
// Public contact of the salesperson a share link points at (?ref=).
// WHOEVER SHARES THE LINK MUST BE THE PERSON THE CUSTOMER REACHES.
// The single-car route always returned this `agent`, but the showroom (homepage)
// route did not: a customer opening /share?ref=<sales> had no employee record on
// their device, so the client fell back to the COMPANY contact — the owner's name
// and number — and every salesperson's homepage share looked like the boss's.
// Same sanitising as the original inline helper: stripPw removes the password hash
// and push-device state, then every private/auth field is removed before publishing.
async function publicAgent(cid, eid) {
  if (!cid || !eid) return null;
  const { data } = await sb.from('employees').select('data')
    .eq('id', eid).eq('company_id', cid).eq('deleted', 0).maybeSingle();
  if (!data || !data.data) return null;
  const pub = stripPw(data.data);
  delete pub.token; delete pub.tokenMode; delete pub._id; delete pub.session; delete pub.authProvider;
  pub.id = eid;   // the employee data blob has no id column — client keys its roster by it
  return pub;
}
// The tenant's own (custom) domain, if they bound one. Decides whether a share
// link goes out on the dealer's own domain (premium) or on the platform domain.
// Missing table / no binding => null (never throws).
async function ownDomainOf(cid) {
  if (!cid) return null;
  try {
    const { data } = await sb.from('company_domains').select('host')
      .eq('company_id', cid).eq('kind', 'custom')
      .order('created_at', { ascending: true }).limit(1);
    if (data && data.length && data[0].host) return String(data[0].host).trim().toLowerCase();
  } catch (e) { /* company_domains not created yet — treat as unbound */ }
  return null;
}
async function publicCompanyWithDomain(row) {
  if (!row) return null;
  return Object.assign(publicCompany(row), { domain: await ownDomainOf(row.id) });
}
function membershipView(row) {
  const t = now();
  const isPermanent = !!row.permanent;
  const raw = row.plan || '';
  // 试用窗口：新注册公司在前 14 天按「普通会员」额度用，之后回落到「免费」。
  const trialEnd = (+row.trial_ends_at) || ((+row.created_at || t) + TRIAL_DAYS * 864e5);
  let effective;                 // free | standard | premium | null(=老档位，不限额)
  let periodEnd = +row.current_period_end || 0;
  let active = true;
  if (isPermanent) { effective = 'premium'; active = true; }
  else if (PLANS[raw]) {
    if (raw === 'free') { effective = (t < trialEnd) ? 'standard' : 'free'; periodEnd = trialEnd; active = true; }
    else { effective = raw; active = (row.status === 'active') && t < periodEnd; }
  } else { effective = null; active = true; }   // 老档位：不限额、不锁功能（绝不卡住老客户）
  const onTrial = (raw === 'free') && (t < trialEnd);
  // 试用已过（免费档回落到 free 额度）。注意：此时 active 仍为 true —— 免费档刻意永不过期，
  // 已上架的车要照常卖。但这正是前端那句「已过期，请续费」横幅一直不出现的原因（它判的是
  // expired），所以这里单独给出 trialExpired / inGrace / daysLeft 供前端预警，
  // 而不是去动 active —— 一改就会把正在做生意的车行的前台整个掐掉。
  // A lifetime member keeps `plan='free'` in the row, so without this guard they would
  // be told their trial expired — and, worse, could have been styled as "over limit".
  const trialExpired = !isPermanent && (raw === 'free') && (t >= trialEnd);
  const graceEndsAt = trialExpired ? trialEnd + GRACE_TRIAL_DAYS * 864e5 : 0;
  const inGrace = trialExpired && t < graceEndsAt;
  const m = PLANS[effective] || { name: '会员', nameEn: 'Member' };
  return {
    plan: effective, rawPlan: raw, planName: m.name, planNameEn: m.nameEn,
    status: row.status, active, expired: !active, periodEnd,
    canSell: active, isPermanent, onTrial, trialExpired, inGrace,
    graceEndsAt, graceDaysLeft: inGrace ? Math.max(0, Math.ceil((graceEndsAt - t) / 864e5)) : 0,
    daysLeft: (onTrial && !isPermanent) ? Math.max(0, Math.ceil((trialEnd - t) / 864e5)) : 0,
    freeQuota: quotasOf('free').cars,      // 试用到期后会掉到这个上限，前端预警要用
    quotas: quotasOf(effective), features: featuresOf(effective),
    graceDays: { qr: GRACE_QR_DAYS, domain: GRACE_DOMAIN_DAYS }
  };
}
// planKey 形如 "standard_yearly" / "premium_monthly"（orders.plan_id 里同时编码档位与周期）。
async function activatePlan(companyId, planKey, tradeNo) {
  const raw = String(planKey || '');
  const us = raw.lastIndexOf('_');
  const tier = us > 0 ? raw.slice(0, us) : raw;
  const cycle = ((us > 0 ? raw.slice(us + 1) : 'monthly') === 'yearly') ? 'yearly' : 'monthly';
  const p = PLANS[tier]; if (!p) return;
  const days = (cycle === 'yearly') ? 365 : 30;
  const { data: co } = await sb.from('companies').select('current_period_end,plan').eq('id', companyId).maybeSingle();
  const curEnd = +((co && co.current_period_end) || 0);
  const sameTier = !!(co && co.plan === tier);
  const start = now();
  // 续费（同档位）：从原到期时间往后接，不吞掉客户已付的天数；升级/换档：从现在算起。
  const base = (sameTier && curEnd > start) ? curEnd : start;
  const end = base + days * 864e5;
  await sb.from('companies').update({ plan: tier, status: 'active', plan_started_at: start, current_period_end: end, alipay_trade_no: tradeNo || '', subscription_id: tradeNo || '', last_paid_at: start }).eq('id', companyId);
}
async function genCompanyCode() {
  const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  for (;;) {
    code = 'ANT-' + Array.from({ length: 6 }, () => a[Math.floor(Math.random() * a.length)]).join('');
    const { data } = await sb.from('companies').select('id').eq('code', code).maybeSingle();
    if (!data) return code;
  }
}

/* Password policy, enforced server-side. The client has its own checks but they are a
   suggestion, not a control — anyone can POST straight to /api/register. Kept
   deliberately simple for a dealership in the field: long enough, mixed letters AND
   digits, and not one of the handful of passwords that get guessed first.
   Applies only when SETTING a password — existing accounts can still sign in with
   whatever they already have. */
const PW_WEAK_LIST = ['password', '12345678', '123456789', 'qwerty123', 'admin123',
  '11111111', 'abc12345', 'password1', 'letmein1', 'welcome1', 'iloveyou1'];
function pwStrengthIssue(pw) {
  const s = String(pw == null ? '' : pw);
  if (s.length < 8) return { code: 'too_short', detail: 'Password must be at least 8 characters.' };
  if (s.length > 128) return { code: 'too_long', detail: 'Password must be under 128 characters.' };
  if (/^\d+$/.test(s)) return { code: 'digits_only', detail: 'Password cannot be all digits.' };
  // Checked before the "must mix letters and numbers" rule so that "password" is
  // told it is a known guess rather than merely missing a digit — "add a number"
  // invites exactly the fix that lands you one step from "password1". Matched as a
  // substring, because "password12" is on the same list as "password": an exact
  // match only guards the spelling, and the suffixes are the ones people reach for.
  const low = s.toLowerCase();
  if (PW_WEAK_LIST.some(w => w.length >= 4 && low.includes(w))) return { code: 'weak_common', detail: 'That password is too common — pick something less guessable.' };
  if (!/[a-zA-Z]/.test(s) || !/\d/.test(s)) return { code: 'needs_mixed', detail: 'Password must mix letters and numbers.' };
  // "aaaaaaa1" clears every rule above: long enough, has a letter and a digit, not on
  // the common list. It is still one letter and a digit. Four different characters is
  // the floor — low enough not to reject real passwords, high enough to catch the
  // one-keyboard-key-repeated shape.
  if (new Set(s.toLowerCase()).size < 4) return { code: 'too_similar', detail: 'That password repeats too few different characters — mix in more variety.' };
  return null;
}

/* --------------------------------------------------------------------- rate limit
   First line of defence against credential stuffing.

   Measured on 2026-10-04 against the live Cloudflare Pages build: an account failed
   sign-in nine times in a row and answered 401 every single time. Three designs,
   all of them passing their own unit tests and all of them letting that through.

   FIRST ATTEMPT: an in-memory Map. Pages may run each request on a different
   isolate, so the counters were never shared — nine failed tries in a row online
   answered 401 nine times and the lock never fired.
   SECOND ATTEMPT: a row in `auth_throttle`, bumped with upsert. The counter stuck at
   1 — every attempt inserted, none ever updated — so the eighth failure still did
   not lock, even though a self-check proved that insert+upsert on the same key works.
   THIRD, the one shipped: count the failed attempts already written to the audit
   log. Every failure is inserted there anyway, so counting those rows costs nothing
   extra and uses the only two operations proven reliable here (insert, plain select).

   The window slides, so stale attempts scroll out on their own — no sweep job, no
   "unlock at" column to get wrong. Fails OPEN: if the audit insert is unavailable
   the count stays low; the attempts are still recorded, so nothing is invisible. */
const AUTH_FAIL_LIMIT = 8;                 // failures inside the window before a lock
const AUTH_LOCK_MS = 15 * 60 * 1000;       // lock duration

async function authLocked(key) {
  try {
    const { data, error } = await sb.from('auth_events')
      .select('at').eq('account', key).eq('event', 'signin').eq('ok', 0)
      .gte('at', now() - AUTH_LOCK_MS).limit(32);
    if (error) return null;
    const n = (data && data.length) || 0;
    return n >= AUTH_FAIL_LIMIT ? { n, until: now() + AUTH_LOCK_MS } : null;
  } catch (e) { return null; }   // audit unavailable -> count stays low -> fail open
}

// A successful sign-in clears that account's failures inside the window. Without it,
// someone who fumbled their password seven times and then got it right would already
// be one mistake from a lock — a real person punished for a near miss. The cleared
// rows are the only thing dropped from the audit log; the successful attempt itself
// is still recorded, and older failures stay.
async function authPass(key) {
  try {
    await sb.from('auth_events').delete()
      .eq('account', key).eq('event', 'signin').eq('ok', 0)
      .gte('at', now() - AUTH_LOCK_MS);
  } catch (e) {}
}

/* --------------------------------------------------------------------- auth audit
   Every sign-in outcome, good or bad. Writes are fire-and-forget: an audit outage
   must never stop people from working. Requires supabase-schema-auth-audit.sql;
   until that is run the insert simply fails and is swallowed. */
async function logAuthEvent(req, ev) {
  try {
    await sb.from('auth_events').insert({
      at: now(),
      // Lower-cased, because the rate limit counts these rows and counts by `account`.
      // Storing "Marina" alongside "marina" would have made the two of them two
      // separate counters, and an attacker need only vary the casing to stay under.
      account: String(ev.account || '').trim().toLowerCase().slice(0, 80) || null,
      company_id: ev.companyId || null,
      ip: (req.headers.get('cf-connecting-ip') || 'unknown').slice(0, 64),
      ua: String(req.headers.get('user-agent') || '').slice(0, 160) || null,
      event: ev.event || 'signin',
      ok: ev.ok ? 1 : 0,
      code: ev.code || null,
    });
  } catch (e) { /* never block auth on audit failure */ }
}

/* --------------------------------------------------------------------- auth */
/* Resolve a sign-in identifier to an employee.
   Three correctness rules, all learned the hard way:
   1) NEVER use maybeSingle() here. It returns null (not an error the caller can see) as soon
      as two rows match, which surfaced to the user as "no such account" — the exact
      opposite of the truth. We now read up to 3 rows and report ambiguity explicitly.
   2) `ilike` treats `_` as a single-char wildcard, so looking up "Sunny_" also matched
      "SunnyA"/"SunnyX" and could blow up rule 1. Try the literal id and its case variants
      first and only fall back to a pattern match as a last resort.
   3) E-mail is globally unique, so it can still use an exact match. */
/* The staff id IS the login account, and sign-in lookup is global (it does not filter
   by company) and case-insensitive — so `boss` and `Boss` are the SAME account. The id
   therefore has to be unique across ALL companies. The database enforces this too, via
   supabase-schema-employee-unique-id.sql; this layer exists to return a clear message
   instead of a raw unique-violation, and to cover rows that predate the index. */
async function findIdConflict(id) {
  const raw = String(id == null ? '' : id).trim();
  if (!raw) return null;
  const head = raw.charAt(0), tail = raw.slice(1);
  const variants = [...new Set([raw, raw.toLowerCase(), raw.toUpperCase(),
    head.toUpperCase() + tail.toLowerCase(), head.toLowerCase() + tail.toUpperCase()])];
  const { data } = await sb.from('employees').select('id,company_id').in('id', variants).eq('deleted', 0).limit(1);
  if (data && data.length) return data[0];
  try {
    const safe = raw.replace(/([\\%_])/g, '\\$1');
    const { data: pat } = await sb.from('employees').select('id,company_id').ilike('id', safe).eq('deleted', 0).limit(1);
    if (pat && pat.length) return pat[0];
  } catch (e) { /* ignore */ }
  return null;
}
// Cheap edit distance for "did you mean" hints on sign-in. Bounded so it stays free
// even with a few hundred staff rows.
function editDistance(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}
async function nearestAccountIds(input, max) {
  const a = String(input || '').toLowerCase();
  if (!a) return [];
  try {
    const { data } = await sb.from('employees').select('id').eq('deleted', 0).limit(500);
    return (data || [])
      .map((r) => ({ id: r.id, d: editDistance(a, String(r.id).toLowerCase()) }))
      .filter((x) => x.d <= Math.max(2, Math.floor(a.length / 3)))
      .sort((x, y) => x.d - y.d)
      .slice(0, max || 3)
      .map((x) => x.id);
  } catch (e) { return []; }
}
async function resolveEmployee(account) {
  const a = String(account || '').trim();
  if (!a) return null;
  const q = () => sb.from('employees').select('*').eq('deleted', 0);

  if (a.includes('@')) {
    const { data } = await q().eq('email', a.toLowerCase()).limit(1);
    return (data && data[0]) || null;
  }

  const { data: exact } = await q().eq('id', a).limit(1);
  if (exact && exact.length) return exact[0];

  // Case variants cover "sunny_" / "SUNNY_" / "Sunny_" without relying on LIKE escaping.
  const head = a.charAt(0), tail = a.slice(1);
  const variants = [...new Set([a.toLowerCase(), a.toUpperCase(), head.toUpperCase() + tail.toLowerCase(), head.toLowerCase() + tail.toUpperCase()])];
  const { data: ci } = await q().in('id', variants).limit(3);
  if (ci && ci.length === 1) return ci[0];
  if (ci && ci.length > 1) return { __ambiguous: true, count: ci.length };

  // Last resort: pattern match with LIKE wildcards escaped.
  try {
    const safe = a.replace(/([\\%_])/g, '\\$1');
    const { data: pat } = await q().ilike('id', safe).limit(3);
    if (pat && pat.length === 1) return pat[0];
    if (pat && pat.length > 1) return { __ambiguous: true, count: pat.length };
  } catch (e) { /* fall through */ }
  return null;
}
/* verify password via Supabase Auth using the employee's e-mail (best-effort, never fatal) */
async function verifyViaSupabase(email, password) {
  if (!email || authDown) return null;
  try {
    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    if (error) { if (isAuthUnreachable(error.message)) authDown = true; return null; }
    if (!data || !data.user) return null;
    return data.user; // {id, email}
  } catch (e) {
    if (isAuthUnreachable(e && e.message)) authDown = true;
    return null;
  }
}
/* --------------------------------------------------------------------- tokens
   PHASE 1 (stateless). A session token normally lives in the `tokens` table and every
   request looks it up. That made the table a SINGLE POINT OF FAILURE: when it was
   emptied by accident every employee of every company was signed out at once
   (this really happened). A signed token removes the dependency entirely — the
   server verifies a signature instead of consulting a database, so nothing in the
   database can invalidate a login.

   token = base64url(payload) "." base64url(HMAC-SHA256(payload, TOKEN_SECRET))
   payload = { e: employeeId, c: companyId, x: expiresAtMs }

   Rollback / safety: if TOKEN_SECRET is not configured, everything falls back to
   the previous table-backed behaviour. Turning the secret off is a complete
   rollback, and a half-deployed state can never lock everyone out. */
function tokenSecret(env) { return String((env && env.TOKEN_SECRET) || '').trim(); }

function b64urlFromBytes(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlToBytes(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const bin = atob(String(str).replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function hmacB64url(secret, msg) {
  const key = await crypto.subtle.importKey('raw', te.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, te.encode(msg));
  return b64urlFromBytes(new Uint8Array(sig));
}
// Constant-time compare — a plain === leaks the signature through timing.
function safeEqual(a, b) {
  const x = String(a || ''), y = String(b || '');
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

async function issueToken(empId, companyId, env) {
  const secret = tokenSecret(env);
  if (secret) {
    const payload = { e: empId, c: companyId, x: now() + TOKEN_TTL_MS };
    const p = b64urlFromBytes(te.encode(JSON.stringify(payload)));
    return p + '.' + await hmacB64url(secret, p);
  }
  // Fallback: table-backed token (legacy behaviour).
  const token = crypto.randomUUID() + crypto.randomUUID().replace(/-/g, '');
  // The insert result used to be ignored: if the write failed (RLS, missing grants, a
  // full table, …) the client still received a token that the server had never heard
  // of, so the very next request 401'd and the user was "signed out seconds after
  // signing in" with no clue why. Fail the sign-in loudly instead.
  const { error } = await sb.from('tokens').insert({ token, emp_id: empId, company_id: companyId, created_at: now(), expires_at: now() + TOKEN_TTL_MS });
  if (error) throw new Error('token_issue_failed: ' + (error.message || error));
  return token;
}

async function authOf(req, env) {
  const h = req.headers.get('authorization') || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const presented = String(m[1] || '');
  const secret = tokenSecret(env);

  let empId = null, companyId = null;
  if (secret && presented.includes('.')) {
    // Stateless path: verify the signature, then honour the embedded expiry.
    const dot = presented.lastIndexOf('.');
    const p = presented.slice(0, dot), sig = presented.slice(dot + 1);
    let expect;
    try { expect = await hmacB64url(secret, p); } catch (e) { return null; }
    if (!safeEqual(sig, expect)) return null;
    let data;
    try { data = JSON.parse(new TextDecoder().decode(b64urlToBytes(p))); } catch (e) { return null; }
    if (!data || !data.e || !data.c) return null;
    if (data.x && now() >= data.x) return null;
    empId = data.e; companyId = data.c;
  } else {
    // Fallback path: table-backed lookup (also serves tokens issued before the secret existed).
    const { data: tk } = await sb.from('tokens').select('emp_id,company_id,expires_at').eq('token', presented).maybeSingle();
    if (!tk) return null;
    if (tk.expires_at && tk.expires_at < now()) { await sb.from('tokens').delete().eq('token', presented); return null; }
    empId = tk.emp_id; companyId = tk.company_id;
  }

  const { data: e } = await sb.from('employees').select('*').eq('id', empId).eq('company_id', companyId).eq('deleted', 0).maybeSingle();
  if (!e) return null;
  const emp = stripPw(e.data || {});
  emp.id = e.id; emp.companyId = e.company_id; emp.email = e.email || '';
  return emp;
}
/* after Supabase Auth success, make sure an employees row exists for this user */
async function ensureEmployeeForUser(authUser, companyId, role) {
  const { data: existing } = await sb.from('employees').select('*').eq('user_id', authUser.id).eq('company_id', companyId).maybeSingle();
  if (existing) return existing;
  const { data: byEmail } = await sb.from('employees').select('*').eq('email', (authUser.email || '').toLowerCase()).eq('company_id', companyId).maybeSingle();
  if (byEmail) {
    await sb.from('employees').update({ user_id: authUser.id }).eq('id', byEmail.id).eq('company_id', companyId);
    byEmail.user_id = authUser.id; return byEmail;
  }
  const id = (authUser.email || crypto.randomUUID()).split('@')[0].replace(/[^A-Za-z0-9_]/g, '').slice(0, 20) || ('u_' + authUser.id.slice(0, 8));
  const data = { name: (authUser.email || id).split('@')[0], av: '?', tier: role || 'boss', role: 'Boss / Owner', roleZh: '老板 / 所有者' };
  await sb.from('employees').insert({ id, company_id: companyId, user_id: authUser.id, data, email: authUser.email || null, updated_at: now(), deleted: 0 });
  return { id, company_id: companyId, user_id: authUser.id, data };
}

/* --------------------------------------------------------------------- photos/videos */
// B-plan: photos/videos are stored as Supabase Storage URLs (NOT base64 in the DB).
// Uploads go through /api/upload (service_role) so the client never touches a key.
// Legacy clients still send base64 in their push payload — writePhotos/writeVideos
// auto-upload those to Storage and converge on URL-only storage.
let _bucketReady = false;
async function ensureBucket(sb) {
  if (_bucketReady) return;
  try { await sb.storage.createBucket('car-photos', { public: true }); } catch (e) { /* exists / noop */ }
  _bucketReady = true;
}
async function uploadToStorage(dataUrl, cid, carId, kind) {
  const m = /^data:([^;]+);base64,(.*)$/.exec(dataUrl || '');
  if (!m) throw new Error('bad_dataurl');
  const contentType = m[1] || 'application/octet-stream';
  const ext = (contentType.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '');
  const bin = atob(m[2]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const path = `${cid}/${carId || 'unknown'}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  await ensureBucket(sb);
  const { data, error } = await sb.storage.from('car-photos').upload(path, bytes, { contentType, upsert: true });
  if (error) throw new Error('storage_upload_failed: ' + (error.message || error));
  return `${SUPABASE_URL_FIXED}/storage/v1/object/public/car-photos/${path}`;
}
// Storage path ("cid/carId/name.ext") behind a public photo URL.
function storagePathOf(url) {
  const m = /\/storage\/v1\/object\/public\/car-photos\/(.+)$/.exec(url || '');
  return m ? m[1] : null;
}
// Thumbnail convention: a photo's small version lives NEXT TO it, named <name>_t<ext>
// (e.g. 1791238043353-oyvsov.jpeg → 1791238043353-oyvsov_t.jpeg). The client derives the
// thumb URL from the original by string rule — no data-model change, no sync impact — and
// falls back to the original when the thumb is missing (404 → onerror).
function thumbPathOf(path) {
  return String(path || '').replace(/(\.[a-z0-9]+)$/i, '_t$1');
}
async function uploadDataUrlToPath(dataUrl, path) {
  const m = /^data:([^;]+);base64,(.*)$/.exec(dataUrl || '');
  if (!m) throw new Error('bad_dataurl');
  const bin = atob(m[2]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  await ensureBucket(sb);
  const { error } = await sb.storage.from('car-photos').upload(path, bytes, { contentType: m[1] || 'image/jpeg', upsert: true });
  if (error) throw new Error('storage_upload_failed: ' + (error.message || error));
  return `${SUPABASE_URL_FIXED}/storage/v1/object/public/car-photos/${path}`;
}
// Immediately persist an uploaded photo into the `photos` table. The old flow only wrote photos
// during /api/push (writePhotos), so an upload that was NOT followed by a successful car sync left
// the file orphaned in Storage and invisible after the next full pull. Persisting here makes the
// photo durable the moment it is uploaded; writePhotos later de-dupes by value so no row is doubled.
async function persistPhoto(cid, carId, url) {
  if (!carId || carId === 'unknown') return;   // can't attach without a real car id
  // The batch uploader fires ~3 of these at once, so two of them can read the same nextIdx.
  // Bump past the collision instead of letting the row (and its photo) go missing; the push
  // path reconciles by value anyway, so a stray row would only ever be a duplicate.
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const { data: existing } = await sb.from('photos').select('idx').eq('car_id', carId).eq('company_id', cid);
      const nextIdx = (existing || []).reduce((m, r) => Math.max(m, (r.idx || 0) + 1), 0);
      const { error } = await sb.from('photos').insert({ car_id: carId, company_id: cid, idx: nextIdx, data: url });
      if (!error) return;
      if (!/duplicate|unique|23505/i.test(error.message || '')) {
        console.error('persistPhoto insert failed (non-fatal):', error.message || error);
        return;
      }
    } catch (e) { /* non-fatal: the push path still reconciles later */ return; }
  }
}
// Remove a car's media both from the DB (photos/videos rows) and from Storage (the physical
// files). Used on car deletion and on orphan cleanup so files never linger as orphans in the bucket.
async function purgeCarMedia(cid, carId) {
  let removed = 0;
  for (const table of ['photos', 'videos']) {
    const { data: rows } = await sb.from(table).select('data,url').eq('company_id', cid).eq('car_id', carId);
    const urls = (rows || []).map(r => r.url || r.data).filter(Boolean);
    const paths = urls
      .map(u => u.replace(`${SUPABASE_URL_FIXED}/storage/v1/object/public/car-photos/`, ''))
      .filter(p => p && p.length && !p.includes('SUPABASE_URL_FIXED'));
    if (paths.length) {
      const { error } = await sb.storage.from('car-photos').remove(paths);
      if (error) console.error('purgeCarMedia storage remove failed:', error.message || error);
    }
    const { error: delErr } = await sb.from(table).delete().eq('company_id', cid).eq('car_id', carId);
    if (!delErr) removed += urls.length;
  }
  return removed;
}
// Returns the car's photos WITH their stable row ids (`idx`). The id lets a client delete a
// specific photo unambiguously instead of the fragile "match by URL value" approach, which
// broke whenever a value drifted (base64 vs URL, re-upload path, …).
async function photosWithIds(id, cid) {
  const { data } = await sb.from('photos').select('*').eq('car_id', id).eq('company_id', cid).order('idx', { ascending: true });
  const rows = (data || []).filter(r => (r.url || r.data));
  return { urls: rows.map(r => r.url || r.data), ids: rows.map(r => r.idx) };
}
async function photosOf(id, cid) {
  return (await photosWithIds(id, cid)).urls;
}
// Lightweight single-cover lookup for the public car list — returns just the first
// photo URL so the browse grid can paint covers in one request (no full photo blob).
// Returns null (never base64) so the list never balloons before the URL migration runs.
// Lightweight single-cover lookup for the public car list. We store the Storage URL
// directly in the `data` column (no separate `url` column required), so this just
// returns `data` when it is already a URL and null while it is still legacy base64.
// Selecting only `data` keeps it safe even before any migration has run.
async function coverOf(id, cid) {
  const { data } = await sb.from('photos').select('data').eq('car_id', id).eq('company_id', cid).order('idx', { ascending: true }).limit(1);
  if (!data || !data.length) return null;
  const v = data[0].data;
  return (typeof v === 'string' && /^https?:\/\//.test(v)) ? v : null;
}
// Persisting a tombstone is what makes a deletion STICK. The bytes are one request, but
// without this line another device that still holds a pre-deletion photo list would push
// it back and the "deleted" photo would silently reappear.
async function persistPhotoTombs(id, cid, idxs) {
  try {
    const { data: rc } = await sb.from('cars').select('photos_deleted').eq('id', id).eq('company_id', cid).maybeSingle();
    const prev = (rc && Array.isArray(rc.photos_deleted)) ? rc.photos_deleted : [];
    const merged = Array.from(new Set(prev.concat(idxs)))
      .filter(v => typeof v === 'number' && isFinite(v)).sort((a, b) => a - b).slice(-200);
    await sb.from('cars').update({ photos_deleted: merged }).eq('id', id).eq('company_id', cid);
  } catch (e) {
    // `photos_deleted` only exists once the tiny ALTER TABLE has run. Without it the
    // deletion STILL lands (the row is removed in this request) — it just can't survive
    // a later push from a device that hadn't seen the deletion yet.
    console.error('photo_tomb_persist_skipped:', (e && e.message) || e);
  }
}
// Photos are MERGED, not replaced. Two staff adding a photo to the same car used to wipe
// each other's: a row that simply wasn't named in the incoming list was treated as a
// deletion. Now the only deletion signal is an explicit tombstone (`photoTombs`).
// Legacy clients (plain URL strings, no ids) keep the old "replace by value" behaviour.
async function writePhotos(id, arr, cid, tombs) {
  // Returns { dropped, tombs }. `tombs` are the tombstone ids THIS request actually
  // deleted a row for — the client clears a tombstone only once the server confirms
  // the row is gone. Forgetting that ACK used to drop tombstones for rows the delete
  // never reached, and the photo came back on the next push ("deleted 3 times before
  // it finally stayed gone").
  if (!Array.isArray(arr)) return { dropped: 0, tombs: [] };
  const { data: existing, error: selErr } = await sb.from('photos').select('*').eq('car_id', id).eq('company_id', cid);
  if (selErr) throw new Error('photos_select_failed: ' + (selErr.message || selErr));
  // Normalise the incoming list. A modern client sends [{id, url}] where `id` is the stable row
  // idx; an older client (or one whose id bookkeeping drifted) still sends plain URL strings.
  // Both are accepted, so this protocol upgrade can never hard-break photo syncing.
  const items = [];
  for (const d of arr) {
    if (typeof d === 'string') { if (d) items.push({ id: null, url: d }); }
    else if (d && typeof d.url === 'string' && d.url) items.push({ id: (typeof d.id === 'number' ? d.id : null), url: d.url });
  }
  const existingRows = existing || [];
  const tombSet = new Set();          // stable row idx (persisted in photos_deleted)
  const tombVals = new Set();         // photo URL, for a device that never got the id map
  for (const t of (Array.isArray(tombs) ? tombs : [])) {
    if (typeof t === 'number' && isFinite(t)) tombSet.add(t);
    else if (typeof t === 'string' && t) tombVals.add(t);
  }
  if (!tombSet.size) {
    // Also honour tombstones this car already carries — a teammate deleted that photo an
    // hour ago; a device still holding a pre-deletion list must not push it back.
    try {
      const { data: rc } = await sb.from('cars').select('photos_deleted').eq('id', id).eq('company_id', cid).maybeSingle();
      const prev = rc && Array.isArray(rc.photos_deleted) ? rc.photos_deleted : null;
      if (prev) for (const v of prev) if (typeof v === 'number' && isFinite(v)) tombSet.add(v);
    } catch (e) { /* column not migrated yet — nothing to honour */ }
  }
  const idAware = items.some(it => it.id !== null);
  let keep = [], toRemove = [];
  if (idAware || tombSet.size) {
    // Stable-id path (and/or tombstones): MERGE. Keep every row the client didn't
    // tombstone, even if it never mentions it — that row may well belong to a teammate,
    // and "absent from my list" only ever meant "unknown to me".
    if (tombSet.size) await persistPhotoTombs(id, cid, Array.from(tombSet));
    // Both tombstone kinds delete a row: an idx is the durable identity, a URL covers the
    // device whose map was empty (2026-10-05 — that device's deletions never left its own
    // phone, so the shared link kept showing photos the user had deleted).
    keep = existingRows.filter(r => !tombSet.has(r.idx) && !tombVals.has(r.url || r.data));
    toRemove = existingRows.filter(r => tombSet.has(r.idx) || tombVals.has(r.url || r.data));
  } else {
    // Legacy value path: keep the rows whose value the client still wants, and collapse any
    // duplicate-value rows (two rows sharing a value can never be value-matched for deletion).
    const want = new Set(items.map(it => it.url));
    const seen = new Set();
    for (const r of existingRows) {
      const v = r.url || r.data;
      if (!want.has(v) || seen.has(v)) toRemove.push(r); else { seen.add(v); keep.push(r); }
    }
  }
  // Which tombstones really killed a row — the client only forgets these. A tombstone
  // that matched nothing (the row never existed here, or the delete failed) survives
  // the ACK, so the next push retries it instead of silently losing the deletion.
  const tombAck = toRemove.map(r => (tombSet.has(r.idx) ? r.idx : (r.url || r.data)));
  if (toRemove.length) {
    const idxs = toRemove.map(r => r.idx).filter(v => typeof v === 'number');
    if (idxs.length) {
      // Delete by composite-PK idx (unambiguous for every row, incl. legacy migrated rows).
      const { error: delErr } = await sb.from('photos').delete().eq('car_id', id).eq('company_id', cid).in('idx', idxs);
      // Surface failures instead of swallowing them — a silent delete error is exactly how
      // rows accumulate and "deleted" photos keep resurrecting.
      if (delErr) throw new Error('photos_delete_failed: ' + (delErr.message || delErr));
    }
  }
  const haveById = new Map(keep.map(r => [r.idx, r.url || r.data]));
  const haveVals = new Set(keep.map(r => r.url || r.data));
  let nextIdx = existingRows.reduce((m, r) => Math.max(m, (r.idx || 0) + 1), 0);
  // A tombstone marks "a row that no longer exists". Reusing that index for a brand-new
  // photo would be harmless — EXCEPT that the tomb check below used to skip the write, so
  // every fresh upload landing on a dead index silently vanished. Skip dead indices up front
  // instead; this is what makes "delete a photo, then add a new one" keep working.
  while (tombSet.has(nextIdx)) nextIdx++;
  const rows = [];
  const seenVals = new Set();
  let dropped = 0;
  for (const it of items) {
    // Already a Storage URL → store as-is; otherwise upload the base64 blob and store the
    // resulting CDN URL in `data` (no separate `url` column needed). A blob that cannot be
    // uploaded is counted and reported back — silently dropping it is how "I uploaded 10
    // photos, the server kept 1" looked like a sync bug from the outside.
    const value = /^https?:\/\//.test(it.url) ? it.url
      : (await uploadToStorage(it.url, cid, id, 'photo').catch((e) => { console.error('photo_upload_failed:', cid, id, (e && e.message) || e); return null; }));
    if (!value) { dropped++; continue; }   // counted once, here — the catch above must not double it
    if (seenVals.has(value)) continue;
    seenVals.add(value);
    // NOTE: a tombstoned index deliberately does NOT block a write any more. Resurrections
    // are already handled above — the row is dropped from `keep`/`toRemove` and the client is
    // told to stop pushing that value. Blocking by index instead only destroyed fresh uploads.
    if (it.id !== null && haveById.has(it.id)) {
      // Row kept by id — refresh its stored value if the client's URL for it changed.
      if (haveById.get(it.id) !== value) {
        const { error: ue } = await sb.from('photos').update({ data: value }).eq('car_id', id).eq('company_id', cid).eq('idx', it.id);
        if (ue) throw new Error('photos_update_failed: ' + (ue.message || ue));
      }
      continue;
    }
    if (haveVals.has(value)) continue;   // this exact value is already stored on the server
    rows.push({ car_id: id, company_id: cid, idx: nextIdx, data: value });
    nextIdx++;
    if (rows.length >= 30) break;
  }
  if (!rows.length) return { dropped: dropped, tombs: tombAck };
  const { error } = await sb.from('photos').insert(rows);
  if (error) throw new Error('photos_insert_failed: ' + (error.message || error));
  return { dropped: dropped, tombs: tombAck };
}
async function videosOf(id, cid) {
  const { data } = await sb.from('videos').select('*').eq('car_id', id).eq('company_id', cid).order('idx', { ascending: true });
  return (data || []).map(r => r.url || r.data).filter(Boolean);
}
// Videos follow the same merge rule as photos, with one simplification: a video file is
// unique, so tombstones identify the deleted row by VALUE instead of by stable id. A
// client that sends tombstones at all gets merge semantics; one that sends none keeps the
// original "replace by value" behaviour (legacy app versions must not regress).
async function writeVideos(id, arr, cid, tombs) {
  if (!Array.isArray(arr)) return;
  const { data: existing, error: selErr } = await sb.from('videos').select('*').eq('car_id', id).eq('company_id', cid);
  if (selErr) throw new Error('videos_select_failed: ' + (selErr.message || selErr));
  const want = new Set(arr.filter(d => typeof d === 'string'));
  // The MERGE trigger is the field being present, not being non-empty: a new client always
  // sends `videoTombs` (even as []) while a legacy one omits it entirely, and that is the
  // only way to tell "nothing was deleted" apart from "I'm an old build that replaces".
  const guarded = Array.isArray(tombs) ? new Set(tombs.filter(v => typeof v === 'string')) : null;
  const existingRows = existing || [];
  const have = new Set();
  const toRemove = [];
  if (guarded) {
    // Merge: keep every video the client did NOT tombstone, even one it never mentions —
    // that one may belong to a teammate who uploaded it after this client last pulled.
    for (const r of existingRows) {
      const v = r.url || r.data;
      if (guarded.has(v)) toRemove.push(r); else have.add(v);
    }
  } else {
    // Legacy: drop rows the client no longer wants, plus any duplicate-value rows beyond
    // the first (two rows sharing a value can never be value-matched for deletion).
    for (const r of existingRows) {
      const v = r.url || r.data;
      if (!want.has(v) || have.has(v)) toRemove.push(r); else have.add(v);
    }
  }
  if (toRemove.length) {
    const idxs = toRemove.map(r => r.idx).filter(v => typeof v === 'number');
    if (idxs.length) {
      const { error: delErr } = await sb.from('videos').delete().eq('car_id', id).eq('company_id', cid).in('idx', idxs);
      if (delErr) throw new Error('videos_delete_failed: ' + (delErr.message || delErr));
    }
  }
  let nextIdx = (existing || []).reduce((m, r) => Math.max(m, (r.idx || 0) + 1), 0);
  const seen = new Set();
  const rows = [];
  for (const d of arr) {
    if (typeof d !== 'string') continue;
    const value = /^https?:\/\//.test(d)
      ? d
      : (await uploadToStorage(d, cid, id, 'video').catch(() => null));
    if (!value) continue;
    if (guarded && guarded.has(value)) continue;   // tombstoned value must never come back
    if (have.has(value) || seen.has(value)) continue;
    seen.add(value);
    rows.push({ car_id: id, company_id: cid, idx: nextIdx, data: value });
    nextIdx++;
    if (rows.length >= 8) break;
  }
  if (!rows.length) return;
  const { error } = await sb.from('videos').insert(rows);
  if (error) throw new Error('videos_insert_failed: ' + (error.message || error));
}

/* --------------------------------------------------------------------- sync */
function publicCar(row) {
  const c = row.data || {};
  const quote = c.price && typeof c.price.quote === 'number' ? c.price.quote : null;
  const out = Object.assign({}, c, { id: row.id, listedAt: row.listed_at });
  out.price = { quote };
  return out;
}
/* ---- hostname -> company ------------------------------------------------
   A tenant can be reached through its own domain (antmotors.autos) or through a
   platform subdomain (ant.antmotors.autos). Resolution order:
     1) company_domains table   — explicit mapping, supports ANY custom domain
     2) companies.slug          — covers <slug>.<any host> automatically
     3) COMPANY_HOSTS env       — "host:company_id,host2:company_id2" (no SQL needed)
   Each step is optional: if the table / column / env var is missing we simply skip
   it, so this never breaks on a database that has not been migrated yet. */
// Hosts that belong to the PLATFORM itself (staff sign in here), never to a tenant.
// antoto.app is the platform domain; antmotors.pages.dev is the legacy Pages host.
// This is an EXACT list (plus the Cloudflare dev suffixes) on purpose: any other
// host — including an unknown *.antoto.app subdomain — is eligible to be resolved
// to a tenant via companies.slug, which is how <slug>.antoto.app showrooms work.
// It must stay in sync with PLATFORM_HOST_RE on the client, otherwise one side
// treats a host as the platform and the other resolves it to a company, leaving
// the login entry and the tenant scope disagreeing with each other.
const PLATFORM_HOSTS = new Set(['antoto.app', 'www.antoto.app', 'app.antoto.app', 'api.antoto.app', 'go.antoto.app', 'localhost', '127.0.0.1']);
function isPlatformHost(h) {
  if (!h) return true;
  if (PLATFORM_HOSTS.has(h)) return true;
  return /\.pages\.dev$/.test(h) || /\.workers\.dev$/.test(h);
}
async function companyByHost(host) {
  if (!host) return null;
  const h = String(host).toLowerCase().split(':')[0].replace(/\.$/, '');
  if (!h || isPlatformHost(h)) return null;
  try {
    const { data } = await sb.from('company_domains').select('company_id').eq('host', h).maybeSingle();
    if (data && data.company_id) return data.company_id;
  } catch (e) { /* table not created yet — fall through */ }
  const m = /^([a-z0-9-]{2,30})\..+$/.exec(h);
  if (m) {
    try {
      const { data } = await sb.from('companies').select('id').eq('slug', m[1]).maybeSingle();
      if (data && data.id) return data.id;
    } catch (e) { /* slug column not added yet — fall through */ }
  }
  for (const pair of String(COMPANY_HOSTS || '').split(',')) {
    const bits = pair.split(':');
    if (bits.length >= 2 && bits[0].trim().toLowerCase() === h) return bits.slice(1).join(':').trim() || null;
  }
  return null;
}
async function resolveCompanyId(u, emp) {
  const ref = u.searchParams.get('ref');
  if (ref) { const { data: e } = await sb.from('employees').select('company_id').eq('id', ref).eq('deleted', 0).maybeSingle(); if (e) return e.company_id; }
  const cp = u.searchParams.get('company');
  if (cp) { const { data: c } = await sb.from('companies').select('id').eq('id', cp).maybeSingle(); if (c) return c.id; }
  // Fall back to the domain the visitor is on: this is how a dealership's own
  // domain (or its platform subdomain) shows only that dealership's inventory.
  const hc = await companyByHost(u.hostname);
  if (hc) return hc;
  return emp ? emp.companyId : null;
}
const SEED_CAR_IDS = new Set();   // 演示车 id（无种子文件时为空，由运营清样例处理）
const DEMO_EMP_IDS = new Set();
const DEMO_SHOWROOM_NAMES = ['Accra Branch', 'Tema Branch', 'Kumasi Branch'];

/* ---- three-way (field-level) merge ----------------------------------------
   A car is ONE row whose content is a single JSONB blob, so the old push did a
   whole-blob overwrite: two teammates editing different fields of the same car
   silently destroyed each other's edit depending on who pushed second.

   The client now ships `baseData` — the version it based its edit on. Compare
   three snapshots field by field:

     incoming === base   → this device never touched the field → keep the server's
     incoming !== base,
     server   === base   → only this device changed it          → take the incoming
     both changed        → genuine conflict → keep the server's copy; it is what the
                           earlier writer already pushed, and the client reconciles
                           on its next pull (deterministic, always converges).

   No `baseData` (older client, or a car this device just created) → plain overwrite,
   exactly as before. */
function eqJSON(a, b) {
  const x = a === undefined ? null : a, y = b === undefined ? null : b;
  try { return JSON.stringify(x) === JSON.stringify(y); } catch (e) { return x === y; }
}
function mergeCarData(base, incoming, server, conflicts, carId) {
  try {
    const out = JSON.parse(JSON.stringify(server || {}));
    const b = base || {}, i = incoming || {};
    for (const k of Object.keys(i)) {
      if (eqJSON(i[k], b[k])) continue;               // untouched here → server wins
      if (eqJSON(out[k], b[k])) { out[k] = i[k]; continue; }  // untouched there → take it
      /* both sides moved this field: keep the server's version and report it, so the
         value snapping back on the other device's screen isn't a mystery. Capped so one
         pathological payload can't inflate the push response. */
      if (conflicts && conflicts.length < 6) conflicts.push({ id: carId || null, field: k });
    }
    return out;
  } catch (e) {
    return null;                                       // never let a merge break a sync
  }
}

async function applyPush(emp, payload) {
  const applied = [], rejected = [], conflicts = [];   // conflicts = fields both devices edited
  // Tombstones the server actually deleted a row for, per car. Handed back so a client
  // forgets only the deletions the server confirmed — that is what makes a photo deletion
  // permanent instead of "gone until the next device pushes its stale list".
  const tombAck = {};
  const top = isTop(emp);
  const cid = emp.companyId;
  // 额度（**服务端强制**）：一次取出公司档位与当前用量，循环内复用。
  // 老档位（未识别 plan）→ quotas 为 null → 不限额，绝不卡住已有客户。
  const coRow = await companyById(cid);
  const mv = coRow ? membershipView(coRow) : null;
  const carLimit = mv ? mv.quotas.cars : null;
  let carUsed = 0;
  if (carLimit != null) {
    const { count } = await sb.from('cars').select('id', { count: 'exact', head: true }).eq('company_id', cid).eq('deleted', 0);
    carUsed = count || 0;
  }
  const showroomLimit = mv ? mv.quotas.showrooms : null;
  let showroomUsed = 0;
  if (showroomLimit != null) {
    const { count } = await sb.from('showrooms').select('id', { count: 'exact', head: true }).eq('company_id', cid);
    showroomUsed = count || 0;
  }
  for (const c of (payload.cars || [])) {
    if (!c || !c.id) continue;
    const { data: cur } = await sb.from('cars').select('*').eq('id', c.id).eq('company_id', cid).maybeSingle();
    if (cur && cur.deleted && SEED_CAR_IDS.has(c.id)) { rejected.push({ id: c.id, reason: 'sample_cleared' }); continue; }
    // 新建车辆（或把已删除的车恢复）会占用额度；超限直接拒绝——改前端也绕不过。
    const occupies = (!cur) || (!!cur.deleted && !c.deleted);
    if (occupies && carLimit != null && carUsed >= carLimit) {
      rejected.push({ id: c.id, reason: 'quota_cars', quota: carLimit, used: carUsed });
      continue;
    }
    // IMPORTANT: stamp the row with the SERVER's receive time, not the client-supplied
    // updatedAt. Client device clocks (phones with auto-time off) often run behind the
    // server, which made updated_at land in the past and the teammate's pull cursor
    // (server now) skip it forever — so other people's cars never synced. Using server
    // time for both updated_at and the pull cursor keeps incremental sync reliable.
    const ts = now();
    // With server-stamped ts, a row can't legitimately be "in the future", so the stale
    // guard below is effectively a no-op (it only rejects updated_at strictly > server now).
    if (cur && cur.updated_at > ts + 1000) { rejected.push({ id: c.id, reason: 'stale' }); continue; }
    const incoming = c.data || {};
    // Merge instead of clobber whenever the client tells us what it edited FROM.
    // A car with no server row yet (new car, or a soft-deleted row being restored)
    // has nothing to merge against → written as-is.
    let dataToWrite = incoming;
    // An empty object base carries no comparison point at all — treat it exactly like
    // "no base" (whole-blob overwrite) rather than "every field is mine".
    const base = (c.baseData && typeof c.baseData === 'object' && !Array.isArray(c.baseData) && Object.keys(c.baseData).length) ? c.baseData : null;
    if (base && cur && !cur.deleted && !c.deleted) {
      const merged = mergeCarData(base, incoming, cur.data || {}, conflicts, c.id);
      if (merged) dataToWrite = merged;
    }
    if (!top) {
      const oldPrice = cur ? (cur.data || {}).price : null;
      const newPrice = dataToWrite.price || null;
      if (JSON.stringify(oldPrice) !== JSON.stringify(newPrice)) {
        if (cur) { dataToWrite = Object.assign({}, dataToWrite); dataToWrite.price = oldPrice; rejected.push({ id: c.id, reason: 'price_forbidden' }); }
        else { rejected.push({ id: c.id, reason: 'price_forbidden' }); continue; }
      }
    }
    const { error: carErr } = await sb.from('cars').upsert({ id: c.id, company_id: cid, data: dataToWrite, listed_at: c.listedAt || null, updated_at: ts, updated_by: emp.id, deleted: c.deleted ? 1 : 0 }, { onConflict: 'id,company_id' });
    if (carErr) { rejected.push({ id: c.id, reason: carErr.message || 'upsert_failed' }); continue; }
    if (occupies) carUsed++;
    if (c.deleted) {
      // A car deletion must also wipe its photos/videos from Storage, otherwise the files linger
      // as orphans in the bucket forever (and re-creating the same brand+model car would instantly
      // resurrect the "old photos"). purgeCarMedia removes both the DB rows and the Storage files.
      await purgeCarMedia(cid, c.id);
      // Clear its tombstones too, so re-listing the same car isn't blocked by indices
      // that no longer own a photo. Best-effort — the column may not exist yet.
      try { await sb.from('cars').update({ photos_deleted: [] }).eq('id', c.id).eq('company_id', cid); } catch (e) {}
      applied.push(c.id);
      continue;
    }
    // Use Array.isArray (not truthy) so an empty array [] — i.e. "user deleted ALL
    // photos" — still reaches writePhotos and actually clears the rows on the server.
    if (Array.isArray(c.photos)) { try {
      const _w = await writePhotos(c.id, c.photos, cid, Array.isArray(c.photoTombs) ? c.photoTombs : null);
      if (_w && _w.dropped) rejected.push({ id: c.id, reason: 'photos_dropped', dropped: _w.dropped });
      // Only the deletions that really removed a row are acknowledged here.
      if (_w && Array.isArray(_w.tombs) && _w.tombs.length) tombAck[c.id] = _w.tombs;
    } catch (e) { rejected.push({ id: c.id, reason: 'photos_' + ((e && e.message) || e) }); } }
    if (Array.isArray(c.videos)) { try { await writeVideos(c.id, c.videos, cid, Array.isArray(c.videoTombs) ? c.videoTombs : null); } catch (e) { rejected.push({ id: c.id, reason: 'videos_' + ((e && e.message) || e) }); } }
    applied.push(c.id);
  }
  for (const e of (payload.employees || [])) {
    if (!e || !e.id) continue;
    const { data: cur } = await sb.from('employees').select('*').eq('id', e.id).eq('company_id', cid).maybeSingle();
    const ts = now();
    if (!cur) { rejected.push({ id: e.id, reason: 'unknown_employee' }); continue; }
    if (cur.deleted && DEMO_EMP_IDS.has(e.id)) { rejected.push({ id: e.id, reason: 'sample_cleared' }); continue; }
    if (cur.updated_at > ts + 1000) { rejected.push({ id: e.id, reason: 'stale' }); continue; }
    const old = cur.data || {};
    const inc = Object.assign({}, e.data || {});
    delete inc._pw; // never accept a password hash from a client
    let next;
    if (top) next = Object.assign({}, old, inc);
    else if (e.id === emp.id) next = Object.assign({}, old, { wa: inc.wa != null ? String(inc.wa) : old.wa, phone: inc.phone != null ? String(inc.phone) : old.phone });
    else { rejected.push({ id: e.id, reason: 'not_your_account' }); continue; }
    await sb.from('employees').update({ data: next, updated_at: ts }).eq('id', e.id).eq('company_id', cid);
    applied.push(e.id);
  }
  /* ---- showrooms ---------------------------------------------------------
     Showrooms used to live ONLY in the browser's localStorage: /api/push never
     carried them, so a branch (and its photos) was invisible to every other
     device and to customers browsing the company domain. A dealership has a
     handful of branches at most, so the client always sends the FULL list and we
     upsert by name, then delete whatever the client no longer has. Photos ride
     along in `data.photos` and go through the same Storage pipeline as car
     photos, so nothing base64 ever lands in the database. */
  if (Array.isArray(payload.showrooms)) {
    const { data: exRows } = await sb.from('showrooms').select('id,data').eq('company_id', cid);
    const byName = new Map();
    for (const r of (exRows || [])) {
      const n = r.data && r.data.name;
      if (n) byName.set(String(n), r);
    }
    const keep = new Set();
    for (const s of payload.showrooms) {
      if (!s) continue;
      const data = Object.assign({}, s.data || {});
      const nm = String(data.name || '').trim().slice(0, 60);
      if (!nm) continue;
      keep.add(nm);
      if (Array.isArray(s.photos)) {
        const urls = [];
        for (const p of s.photos) {
          const v = (p && typeof p === 'object') ? p.url : p;
          if (typeof v !== 'string' || !v) continue;
          if (/^https?:\/\//.test(v)) { urls.push(v); continue; }        // already in Storage
          if (/^data:/.test(v)) {                                        // legacy base64 -> upload
            try { urls.push(await uploadToStorage(v, cid, 'sh-' + nm.replace(/[^a-z0-9-]/gi, '_').slice(0, 24))); }
            catch (e) { /* skip an unreadable image rather than failing the whole sync */ }
          }
        }
        data.photos = urls;
      }
      const cur = byName.get(nm);
      const ts = now();
      if (cur) {
        await sb.from('showrooms').update({ data, updated_at: ts }).eq('id', cur.id).eq('company_id', cid);
      } else {
        if (showroomLimit != null && showroomUsed >= showroomLimit) {
          rejected.push({ id: nm, reason: 'quota_showrooms', quota: showroomLimit, used: showroomUsed });
          continue;
        }
        showroomUsed++;
        await sb.from('showrooms').insert({ id: 'sh_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), company_id: cid, data, updated_at: ts });
      }
      applied.push(nm);
    }
    // Branches the user deleted on this device disappear from the server too.
    for (const r of (exRows || [])) {
      const n = r.data && r.data.name ? String(r.data.name) : null;
      if (n && !keep.has(n)) await sb.from('showrooms').delete().eq('id', r.id).eq('company_id', cid);
    }
  }
  return { applied, rejected, conflicts, tombAck };
}
async function pull(since, withPhotos, companyId) {
  const s = +since || 0;
  const { data: cars } = await sb.from('cars').select('*').eq('company_id', companyId).gt('updated_at', s).order('updated_at', { ascending: true });
  const rows = cars || [];
  // 🔴 Batch the media lookups. The old version ran photosWithIds() + videosOf() PER CAR
  // (2×N concurrent Supabase queries). A full login pull (since=0) on a ~28-car company
  // fired 56 queries at once; on the free-tier connection pool they queued behind each
  // other and the function blew past Cloudflare's 100s limit → HTTP 524, leaving the
  // homepage blank for minutes after sign-in. One query per table, grouped in memory;
  // idx-ascending order (and therefore photo order / stable ids) is preserved.
  const photoBy = {}, videoBy = {};
  if (withPhotos && rows.length) {
    const wanted = new Set(rows.map(r => r.id));
    const [ph, vd] = await Promise.all([
      sb.from('photos').select('*').eq('company_id', companyId).order('idx', { ascending: true }),
      sb.from('videos').select('*').eq('company_id', companyId).order('idx', { ascending: true })
    ]);
    for (const r of (ph.data || [])) {
      const v = r.url || r.data;
      if (!wanted.has(r.car_id) || !v) continue;
      const g = photoBy[r.car_id] || (photoBy[r.car_id] = { urls: [], ids: [] });
      g.urls.push(v); g.ids.push(r.idx);
    }
    for (const r of (vd.data || [])) {
      const v = r.url || r.data;
      if (!wanted.has(r.car_id) || !v) continue;
      (videoBy[r.car_id] || (videoBy[r.car_id] = [])).push(v);
    }
  }
  const carList = rows.map(r => {
    // A car with no photos must still report `photos: []` / `photoIds: []` (not undefined):
    // field presence IS the merge signal — undefined would make a client keep its stale local
    // photos. `withPhotos=false` keeps them undefined exactly as before.
    const pw = withPhotos ? (photoBy[r.id] || { urls: [], ids: [] }) : null;
    return {
      id: r.id, companyId: r.company_id, data: r.data, listedAt: r.listed_at,
      updatedAt: r.updated_at, updatedBy: r.updated_by, deleted: !!r.deleted,
      photos: pw ? pw.urls : undefined,
      photoIds: pw ? pw.ids : undefined,
      // Tombstones the SERVER accepted for this car. A device holding a photo the
      // server already deleted must drop it (and its own tombstone) on pull, instead
      // of resurrecting it on its next push. The column may not exist yet on a fresh
      // database → [] (nothing to self-clean).
      photosDeleted: Array.isArray(r.photos_deleted) ? r.photos_deleted : [],
      videos: withPhotos ? (videoBy[r.id] || []) : undefined
    };
  });
  const { data: emps } = await sb.from('employees').select('*').eq('company_id', companyId).gt('updated_at', s).order('updated_at', { ascending: true });
  const empList = (emps || []).map(r => ({ id: r.id, companyId: r.company_id, data: stripPw(r.data), updatedAt: r.updated_at, deleted: !!r.deleted }));
  // Showrooms are always returned in FULL (a dealership has a handful) rather than by
  // `since`: they are hard-deleted on the server, so an incremental cursor could never
  // tell a client that a branch it still had locally was removed.
  const { data: shs } = await sb.from('showrooms').select('*').eq('company_id', companyId).order('updated_at', { ascending: true });
  const showroomList = (shs || []).map(r => ({ id: r.id, companyId: r.company_id, data: r.data, updatedAt: r.updated_at }));
  return { now: now(), cars: carList, employees: empList, showrooms: showroomList };
}

/* --------------------------------------------------------------------- router */
export async function onRequest(context) {
  const { request } = context;
  const env = context.env || {};
  // The Supabase project URL is public and fixed (see SUPABASE_URL_FIXED). The service_role
  // key is required and must come from Cloudflare Dashboard → Settings → Environment variables
  // (Type: Secret), added to BOTH Production and Preview environments, then redeploy.
  if (!env.SUPABASE_SERVICE_ROLE_KEY) {
    return send(500, { error: 'config_missing', detail: 'SUPABASE_SERVICE_ROLE_KEY 未设置。请到 Cloudflare 项目 → Settings → Environment variables → + Add：Name 填 SUPABASE_SERVICE_ROLE_KEY，Type 选 Secret，值填 Supabase 后台 Settings→API 里的 service_role 密钥。务必同时加到 Production 和 Preview 两个环境，保存后 Redeploy。' });
  }
  let sb;
  try {
    sb = getSb(env);
  } catch (e) {
    return send(500, { error: 'sb_init_failed', detail: String(e && e.message || e) });
  }
  const req = request;
  const u = new URL(req.url);
  const p = u.pathname;
  const method = req.method;

  if (method === 'OPTIONS') return send(204, {});
  if (!p.startsWith('/api/')) return send(404, { error: 'no_route' });

  try {
    /* health — honestly reports Supabase DB + Auth + key sanity. `build` identifies the deploy.
     * NOTE: use body-carrying GETs (not head:true) and a real error extractor — a HEAD request
     * has no response body, so err.message came back empty and `|| null` masked real failures. */
    if (p === '/api/health') {
      const errText = (r) => {
        if (!r || !r.error) return null;
        const e = r.error;
        return e.message || e.hint || e.code || e.details || JSON.stringify(e);
      };
      let dbErr = null, authErr = null, cars = 0, companies = 0, keyWarn = null;
      try {
        const c = await sb.from('cars').select('id', { count: 'exact' }).eq('deleted', 0).limit(1);
        dbErr = errText(c); cars = c.count || 0;
      } catch (e) { dbErr = String((e && e.message) || e); }
      if (!dbErr) {
        try {
          const c2 = await sb.from('companies').select('id', { count: 'exact' }).limit(1);
          dbErr = errText(c2); companies = c2.count || 0;
        } catch (e) { dbErr = String((e && e.message) || e); }
      }
      try {
        const a = await sb.auth.admin.listUsers({ page: 1, perPage: 1 });
        authErr = errText(a);
      } catch (e) { authErr = String((e && e.message) || e); }
      // key sanity: is the configured key really a service_role key?
      try {
        const k = SUPABASE_KEY || '';
        if (!k) keyWarn = 'key_missing';
        else if (!k.startsWith('sb_secret_')) {
          const seg = k.split('.');
          if (seg.length !== 3) keyWarn = 'key_not_jwt_unrecognised_format';
          else {
            let pad = seg[1].replace(/-/g, '+').replace(/_/g, '/');
            pad += '='.repeat((4 - (pad.length % 4)) % 4);
            const role = (JSON.parse(atob(pad)) || {}).role;
            if (role !== 'service_role') keyWarn = 'configured_key_role_is_' + role;
          }
        }
      } catch (e) { keyWarn = 'key_decode_failed'; }
      // The `build` field is how we answer "did my push actually reach production?".
// It used to be a hardcoded 'app-1.2.46' that never changed, so it cheerfully
// reported a stale version for days after a successful deploy. Read the REAL
// version out of the served index.html (60s module-level cache so a health probe
// loop doesn't hammer the static asset), and expose the Pages commit sha too.
let _verCache = { at: 0, val: '', why: '' };
async function liveAppVersion(origin) {
  const t = Date.now();
  if (_verCache.val && t - _verCache.at < 60000) return _verCache.val;
  // Report WHY it failed instead of a bare "unknown" — a silent fallback cost us a
  // whole round of "is it deployed yet?" guessing. The cache-busting query string is
  // enough to bypass the edge cache, so no special fetch options are used (workers
  // runtimes differ on cache/signal support and a rejected option throws outright).
  try {
    let r = null;
    try { r = await fetch(origin + '/index.html?cv=' + t); }
    catch (e) { _verCache.why = 'fetch:' + String((e && e.message) || e); }
    if (r && r.ok) {
      const txt = await r.text();
      const m = /APP_VER\s*=\s*['"]([^'"]+)['"]/.exec(txt);
      if (m && m[1]) { _verCache = { at: t, val: 'app-' + m[1], why: '' }; return _verCache.val; }
      _verCache.why = 'no_match(len=' + txt.length + ')';
    } else if (r) {
      _verCache.why = 'http_' + r.status;
    }
  } catch (e) { _verCache.why = 'outer:' + String((e && e.message) || e); }
  return _verCache.val || ('unknown(' + _verCache.why + ')');
}
      const base = {
        // Which session strategy is ACTUALLY in force. Without this you cannot tell
        // "stateless is working" from "silently fell back to the table" — a missing
        // secret has no other symptom, it just quietly changes nothing.
        tokenMode: tokenSecret(env) ? 'stateless' : 'table-fallback',
        build: await liveAppVersion(u.origin),
        commit: (env.CF_PAGES_COMMIT_SHA || '').slice(0, 7) || null,
        now: now(), version: 2, backend: APP_VER,
      };
      if (dbErr || authErr || keyWarn) {
        return send(503, Object.assign({
          ok: false, dbError: dbErr, authError: authErr, keyWarn,
          hint: dbErr && /permission denied/i.test(dbErr)
            ? 'Table privileges missing (42501). Run supabase-grants.sql in the Supabase SQL Editor.'
            : (keyWarn ? 'The Cloudflare secret SUPABASE_SERVICE_ROLE_KEY does not look like a service_role key. Re-copy it from Supabase → Settings → API.'
              : (authErr && /53\d|1016|unreachable|fetch failed|network/i.test(authErr)
                ? 'Supabase endpoint unreachable from Cloudflare (DNS/origin error). Check the project URL/ref.'
                : 'supabase_unreachable'))
        }, base));
      }
      // TEMP diagnostic: when ?diag=1, list each company with its car/employee counts.
      // Lets us confirm whether the 2nd company is a stray empty row or holds teammates' cars.
      // Also exposes plan / permanent / the EFFECTIVE tier + its car quota — without
      // these you cannot tell "premium but the trial lapsed" apart from "never set",
      // which is exactly what made a 14-car company look blocked for no visible reason.
      let companiesDetail = null;
      if (u.searchParams.get('diag')) {
        try {
          // Deliberately does NOT select contact_* : if those columns were never
          // created, PostgREST rejects the WHOLE query and this diagnostic endpoint
          // dies — taking the car counts, plan, quota and supportTable with it.
          // They are probed separately, below, in their own try/catch.
          const { data: cos } = await sb.from('companies')
            .select('id,name,code,status,created_at,owner_id,plan,permanent,trial_ends_at,current_period_end');
          if (cos && cos.length) {
            companiesDetail = await Promise.all(cos.map(async (co) => {
              const cars = await sb.from('cars').select('id', { count: 'exact', head: true }).eq('company_id', co.id).eq('deleted', 0);
              const emps = await sb.from('employees').select('id', { count: 'exact', head: true }).eq('company_id', co.id).eq('deleted', 0);
              const mv = membershipView(co);
              return {
                id: co.id, name: co.name, code: co.code, status: co.status, created_at: co.created_at,
                plan: co.plan, permanent: co.permanent,
                trialEndsAt: co.trial_ends_at || null,
                periodEnd: co.current_period_end || null,
                effectivePlan: mv ? mv.plan : null,     // what the limits below actually use
                carQuota: mv ? mv.quotas.cars : null,   // null = unlimited
                expired: mv ? !!mv.expired : null,
                cars: cars.count || 0, employees: emps.count || 0,
              };
            }));
          }
        } catch (e) { companiesDetail = { error: String((e && e.message) || e) }; }
      }
      // Does the in-app support chat have its table yet? Answering this from the
      // server removes the most common dead-end (the feature "does nothing" and the
      // only symptom used to be a toast that vanished before it could be read).
      let supportTable = null;
      try {
        const probe = await sb.from('support_messages').select('id', { count: 'exact', head: true }).limit(1);
        supportTable = probe.error
          ? { exists: false, code: probe.error.code || '', message: probe.error.message || String(probe.error) }
          : { exists: true, rows: probe.count || 0 };
      } catch (e) { supportTable = { exists: false, error: String((e && e.message) || e) }; }
      // Do the P1 auth tables actually exist? Without this the only way to find out
      // was to open the audit endpoint and get "forbidden" — which says nothing at
      // all about the schema. Same lesson as tokenMode: surface the state that is
      // actually in force, not the state we intended to have. A missing table here
      // means the audit log records nothing and the sign-in lock never fires.
      let authTables = null;
      try {
        // Plain selects, no count/head. The earlier version used
        // { count: 'exact', head: true } and reported exists:true while the very next
        // query in the same response failed with PGRST205 — a diagnostic that says
        // "fine" and "no such table" at once is worse than none. One shape of query,
        // one verdict. Row counts are not reported: they can only be had through the
        // count option that proved unreliable here.
        const ae = await sb.from('auth_events').select('id').limit(1);
        const at = await sb.from('auth_throttle').select('k').limit(1);
        const codeOf = (r) => (r && r.error && (r.error.code || '')) || null;
        const evErr = codeOf(ae), thErr = codeOf(at);
        authTables = {
          events: evErr ? { exists: false, code: evErr } : { exists: true, readable: true },
          // auth_throttle is no longer used for counting — see the rate limit block.
          // It is reported only so the table is not silently left behind.
          throttle: thErr ? { exists: false, code: thErr } : { exists: true, unused: true },
        };
      } catch (e) { authTables = { events: { exists: false, error: String((e && e.message) || e) }, throttle: { exists: false } }; }
      // Self-check: can the server actually WRITE to the audit log? Reading a table
      // proves nothing about inserting into it, and a failed insert is swallowed by
      // logAuthEvent() — by design, so an audit outage never blocks a sign-in. That
      // same swallow is why "the audit log is empty" was un-explainable: it looked
      // identical to "nobody failed to sign in". Only runs on ?diag=1 so a routine
      // health probe cannot pollute the log; the probe row is deleted again.
      // Does upsert REALLY update an existing row? The lock depends on it: with a
      // counter that only ever inserts, n stays at 1 forever and the eighth failure
      // never trips the lock. Cheaper to find out here than to watch sign-ins stay open.
      // End-to-end check of the lock: write eight failed sign-in rows the way a real
      // attempt does, then ask the SHIPPED authLocked() whether that account is now
      // locked. An earlier probe here exercised upsert against the throttle table and
      // reported "ok" while the real lock still never fired — a check that can pass
      // independently of the code it is meant to cover is worse than no check. Probe
      // rows are deleted afterwards.
      let throttleFlow = null;
      if (u.searchParams.get('diag')) {
        const A = '__diag_flow__@t';
        try {
          try { await sb.from('auth_events').delete().eq('account', A); } catch (e0) {}
          for (let i = 0; i < AUTH_FAIL_LIMIT; i++) {
            await sb.from('auth_events').insert({ at: now() - i * 1000, account: A, event: 'signin', ok: 0, code: 'diag_flow' });
          }
          const lk = await authLocked(A);
          throttleFlow = { written: AUTH_FAIL_LIMIT, locked: !!lk, counted: lk ? lk.n : 0, limit: AUTH_FAIL_LIMIT };
          try { await sb.from('auth_events').delete().eq('account', A); } catch (e2) {}
        } catch (e) { throttleFlow = { error: String((e && e.message) || e) }; }
      }
      let throttleProbe = null;
      if (u.searchParams.get('diag')) {
        try {
          // Who is failing right now, and how often — exactly the set authLocked() counts.
          const tp = await sb.from('auth_events')
            .select('account').eq('event', 'signin').eq('ok', 0)
            .gte('at', now() - AUTH_LOCK_MS).limit(60);
          const tally = {};
          for (const r of (tp.data || [])) { const a = String(r.account || '(none)'); tally[a] = (tally[a] || 0) + 1; }
          throttleProbe = {
            clientIp: String(req.headers.get('cf-connecting-ip') || 'unknown'),
            windowMs: AUTH_LOCK_MS,
            table: tp.error ? { ok: false, code: tp.error.code || '' } : { ok: true },
            topFailingAccounts: Object.entries(tally).sort((a, b) => b[1] - a[1]).slice(0, 5)
              .map(([a, n]) => ({ account: a.slice(0, 40), fails: n, locked: n >= AUTH_FAIL_LIMIT })),
          };
        } catch (e) { throttleProbe = { error: String((e && e.message) || e) }; }
      }
      let auditWrite = null;
      if (u.searchParams.get('diag')) {
        try {
          // A table the role cannot write to is invisible to PostgREST, which answers
          // "Could not find the table … in the schema cache" (PGRST205) for BOTH read
          // and write — so reporting read+write separately is what tells "table missing"
          // apart from "table exists but this role has no grant".
          const sel = await sb.from('auth_events').select('id').limit(1);
          const ins = await sb.from('auth_events')
            .insert({ at: now(), account: '__health_probe__', event: 'probe', ok: 0, code: 'health_check' });
          auditWrite = {
            read: sel.error ? { ok: false, code: sel.error.code || '' } : { ok: true },
            write: ins.error ? { ok: false, code: ins.error.code || '', message: String(ins.error.message || ins.error) } : { ok: true },
          };
          try { await sb.from('auth_events').delete().eq('account', '__health_probe__').eq('event', 'probe'); } catch (e2) {}
        } catch (e) { auditWrite = { ok: false, message: String((e && e.message) || e) }; }
      }
      // Did the public-contact columns ever get created? They live in
      // supabase-schema-membership-domains.sql, which is easy to forget; when it is
      // missing, customers hit "no contact" no matter what the company typed in.
      // NOTE: probe the columns directly instead of trusting a variable from the diag
      // block — that one is block-scoped, and referencing it here threw
      // "cosErr is not defined", which turned this whole endpoint into a 500.
      let contactCols = null;
      let contactColsError = null;
      try {
        const probeCols = await sb.from('companies')
          .select('id,contact_name,contact_phone,contact_wa').limit(50);
        if (probeCols.error) contactColsError = String(probeCols.error.message || probeCols.error);
        else {
          contactCols = {};
          for (const c of (probeCols.data || [])) {
            contactCols[c.id] = { name: c.contact_name || null, phone: c.contact_phone || null, wa: c.contact_wa || null };
          }
        }
      } catch (e) { contactColsError = String((e && e.message) || e); }
      // Which employees actually have a wa/phone ON THE SERVER? Reported as booleans
      // only — the numbers themselves are never echoed back. A salesperson who typed
      // their number into an app that is signed out never uploads it, and the symptom
      // ("customer sees no contact") points at the browser, not at the missing sync.
      let empContacts = null;
      let empContactsError = null;
      try {
        const { data: emps, error: empErr } = await sb.from('employees')
          .select('id,company_id,email,data').eq('deleted', 0).limit(200);
        if (empErr) empContactsError = String(empErr.message || empErr);
        else {
          empContacts = {};
          for (const e of (emps || [])) {
            const d = e.data || {};
            const cid = e.company_id;
            if (!empContacts[cid]) empContacts[cid] = [];
            empContacts[cid].push({
              id: e.id,
              name: d.name || e.id,
              tier: d.tier || '',
              hasWa: !!String(d.wa || '').trim(),
              hasPhone: !!String(d.phone || '').trim(),
              // Login readiness. An account with neither a Supabase email nor a local
              // _pw hash cannot authenticate at all: /api/login needs one of the two.
              // Presence only — never echo the email or the hash itself.
              hasEmail: !!String(e.email || '').trim(),
              // Masked so sign-in can be self-served when "my phone number is rejected":
              // shows the shape (length / leading +) without disclosing the address.
              emailShape: e.email ? (String(e.email).length + 'ch' + (String(e.email)[0] === '+' ? ',+' : '') +
                ':' + String(e.email).slice(0, 2) + '…' + String(e.email).slice(-2)) : null,
              hasLocalPw: !!String(d._pw || '').trim(),
            });
          }
        }
      } catch (e) { empContactsError = String((e && e.message) || e); }
      // Token health. A duplicated token row makes authOf()'s maybeSingle() bail out and
      // return 401 for EVERY request — the app then "logs the user out" seconds after a
      // successful sign-in with no visible cause. Report duplicates and leftovers so
      // this can be settled without guessing.
      let tokenHealth = null;
      try {
        const { data: tks, error: tkErr } = await sb.from('tokens')
          .select('token,emp_id,company_id,expires_at').limit(1000);
        if (tkErr) tokenHealth = { error: String(tkErr.message || tkErr) };
        else {
          const seen = new Map();
          for (const t of (tks || [])) seen.set(t.token, (seen.get(t.token) || 0) + 1);
          const dup = [...seen.entries()].filter(([, n]) => n > 1).map(([tok, n]) => ({ dupCount: n, tail: String(tok).slice(-6) }));
          const t = Date.now();
          tokenHealth = {
            total: (tks || []).length,
            distinct: seen.size,
            duplicates: dup.length,
            duplicateDetail: dup.slice(0, 5),
            expired: (tks || []).filter(x => x.expires_at && x.expires_at < t).length,
          };
        }
      } catch (e) { tokenHealth = { error: String((e && e.message) || e) }; }
      return send(200, Object.assign({ ok: true, cars, companies, companiesDetail, supportTable, authTables, throttleProbe, throttleFlow, auditWrite, publicContacts: contactCols, publicContactsError: contactColsError, empContacts, empContactsError, tokenHealth }, base));
    }

    /* login (Supabase Auth) */
    if (p === '/api/login' && method === 'POST') {
      const b = await readBody(req);
      const account = String(b.account || b.id || '').trim();
      const password = String(b.password != null ? b.password : (b.pin || ''));
      // The lock counts failures per account inside a sliding window; the attempts
      // themselves are recorded by logAuthEvent() below, and those rows are the count.
      const failKey = String(account || '').trim().toLowerCase().slice(0, 80);
      const lockedRec = await authLocked(failKey);
      if (lockedRec) {
        await logAuthEvent(req, { account, event: 'signin', ok: false, code: 'locked' });
        return send(429, { error: 'too_many_attempts', retryAfter: Math.max(1, Math.ceil((lockedRec.until - now()) / 1000)),
          detail: 'Too many failed sign-in attempts. Try again in ' + Math.max(1, Math.ceil((lockedRec.until - now()) / 60000)) + ' minute(s).' });
      }
      let email = '';
      let emp = null;
      if (account.includes('@')) email = account.toLowerCase();
      else { emp = await resolveEmployee(account); if (emp) email = (emp.email || (emp.data && emp.data.email) || '').toLowerCase(); }
      // resolve by e-mail too, so the local-hash fallback below can find the record
      if (!emp && email) emp = await resolveEmployee(email);
      // The same employee id can exist under more than one company (ids are only unique
      // per company). Say so explicitly — otherwise it falls through to "wrong password",
      // which is both wrong and unactionable.
      if (emp && emp.__ambiguous) {
        return send(409, { error: 'ambiguous_account', detail: 'That employee id exists in ' + emp.count + ' different companies. Sign in with your e-mail address instead so we know which company you mean.' });
      }
      const localOk = emp ? await checkPwRecord(password, (emp.data || {})._pw) : false;
      const authUser = email ? await verifyViaSupabase(email, password) : null;
      if (!authUser && !localOk) {
        // Distinguish "wrong password" from "this account has no way to sign in".
        // Both used to answer a bare bad_credentials, which sends people hunting for a
        // typo when the real problem is that no credential path is configured at all.
        const hasLocalPw = !!(emp && (emp.data || {})._pw);
        if (emp && !hasLocalPw && !String(email || '').trim()) {
          await logAuthEvent(req, { account, event: 'signin', ok: false, code: 'no_login_method' });
          return send(401, { error: 'no_login_method', detail: 'This account has no password on file and no e-mail to verify against. Ask the company owner to reset the password from the Staff page.' });
        }
        if (emp && !hasLocalPw) {
          await logAuthEvent(req, { account, event: 'signin', ok: false, code: 'no_local_password' });
          return send(401, { error: 'no_local_password', detail: 'No local password is set for this account. Sign in with the e-mail address instead, or ask the owner to reset the password.' });
        }
        // Say "no such account" separately. Employee ids differ only in case and
        // trailing characters (Sunny_ vs Sunny), so a merged "wrong account or password"
        // sends people hunting for a typo that isn't one. This is an internal dealership
        // tool, not a public signup, so the enumeration risk is acceptable here.
        if (!emp) {
          await logAuthEvent(req, { account, event: 'signin', ok: false, code: 'no_such_account' });
          // "No such account" with no hint is a dead end. Offer the closest ids so a
          // near-miss (Sunny vs Sunny_ vs SunnyA) is self-serveable.
          // NOTE: the local here is `account` — this used to read a stray `a` (copied from
          // resolveEmployee) and threw "a is not defined", turning every unknown-account
          // sign-in attempt into a 500 instead of a helpful message.
          const suggestion = await nearestAccountIds(account, 3);
          return send(401, {
            error: 'no_such_account',
            detail: 'No active account matches that id or e-mail. Staff sign-in uses the exact employee id shown in the Staff page (capitalisation is ignored, but an underscore is not).',
            didYouMean: suggestion,
          });
        }
        await logAuthEvent(req, { account, event: 'signin', ok: false, code: 'bad_credentials' });
        return send(401, { error: 'bad_credentials' });
      }
      if (!email && !emp) { await logAuthEvent(req, { account, event: 'signin', ok: false, code: 'no_account' }); return send(401, { error: 'no_such_account' }); }
      // find company: from employee's company, or from company_members of this auth user
      let companyId = emp ? emp.company_id : null;
      if (!companyId && authUser) {
        const { data: cm } = await sb.from('company_members').select('company_id').eq('user_id', authUser.id).limit(1).maybeSingle();
        companyId = cm ? cm.company_id : null;
      }
      if (!companyId) return send(401, { error: 'no_company' });
      const fullEmp = authUser
        ? await ensureEmployeeForUser(authUser, companyId, 'boss')
        : { id: emp.id, company_id: companyId, email: emp.email, data: emp.data };
      let token;
      try { token = await issueToken(fullEmp.id, companyId, env); }
      catch (e) {
        return send(500, { error: 'token_issue_failed', detail: 'Signed-in identity is fine, but the server could not store your session token, so the app would sign you straight back out. Check the tokens table: ' + String((e && e.message) || e) });
      }
      const co = await companyById(companyId);
      const eObj = stripPw(fullEmp.data || {}); eObj.id = fullEmp.id; eObj.companyId = companyId; eObj.email = fullEmp.email || email;
      await authPass(failKey);   // clear this account's failures before logging the win
      await logAuthEvent(req, { account, companyId, event: 'signin', ok: true, code: 'ok' });
      return send(200, { token, tokenMode: tokenSecret(env) ? 'stateless' : 'table-fallback', employee: eObj, company: await publicCompanyWithDomain(co), mustChangePassword: false });
    }

    /* register (creates Supabase Auth user + employee + company) */
    if (p === '/api/register' && method === 'POST') {
      const b = await readBody(req);
      const id = String(b.id || '').trim();
      const pw = String(b.password != null ? b.password : (b.pin || ''));
      const email = String(b.email || '').trim().toLowerCase().slice(0, 120);
      if (!/^[A-Za-z0-9_]{2,20}$/.test(id)) return send(400, { error: 'bad_id', detail: 'id: 2-20 letters/numbers/_' });
      const pwIssue = pwStrengthIssue(pw);
      if (pwIssue) return send(400, { error: 'weak_password', reason: pwIssue.code, detail: pwIssue.detail });
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) return send(400, { error: 'bad_email' });
      const { data: existing } = await sb.from('employees').select('id').ilike('id', id).eq('deleted', 0).maybeSingle();
      if (existing) return send(409, { error: 'exists', detail: 'account id already used' });
      if (email) { const { data: ex2 } = await sb.from('employees').select('id').eq('email', email).eq('deleted', 0).maybeSingle(); if (ex2) return send(409, { error: 'email_exists' }); }

      const name = (String(b.name || id).trim().slice(0, 60)) || id;
      const wa = String(b.wa || '').replace(/[^0-9]/g, '').slice(0, 20);
      const phone = String(b.phone || '').slice(0, 40);

      // Supabase Auth user creation is BEST-EFFORT. The app has its own session tokens (tokens
      // table) and now also stores a local PBKDF2 hash, so registration must never fail just
      // because the Supabase Auth service is unreachable.
      let authUserId = null;
      let authWarn = null;
      if (email && !authDown) {
        let authUser = null, authErr = null;
        try {
          const created = await sb.auth.admin.createUser({
            email, password: pw, email_confirm: true, user_metadata: { emp_id: id }
          });
          authUser = created.data; authErr = created.error;
        } catch (e) { authErr = { message: String((e && e.message) || e) }; }
        // If the Auth user already exists (e.g. a prior attempt created it but registration
        // didn't finish), reuse it instead of hard-failing — verify the password matches.
        if (authErr && /already|registered|exists/i.test(authErr.message || '')) {
          const sign = await sb.auth.signInWithPassword({ email, password: pw });
          if (sign.data && sign.data.user) { authUser = sign.data.user; authErr = null; }
        }
        if (authErr) {
          authWarn = authErr.message || String(authErr);
          if (isAuthUnreachable(authWarn)) authDown = true;
        } else if (authUser) { authUserId = authUser.id; }
      }

      let companyId, company, tier, role, roleZh, joinBranch = '';
      if (b.companyName && String(b.companyName).trim()) {
        companyId = 'co_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
        const code = await genCompanyCode();
        let logo = null;
        if (b.companyLogo && typeof b.companyLogo === 'string' && b.companyLogo.startsWith('data:image') && b.companyLogo.length < 2_000_000) logo = b.companyLogo;
        const { data: co, error: coErr } = await sb.from('companies').insert({ id: companyId, name: String(b.companyName).trim().slice(0, 80), logo, owner_id: authUserId, code, plan: 'free', status: 'active', permanent: 0, trial_ends_at: now() + TRIAL_DAYS * 864e5, created_at: now() }).select().single();
        if (coErr) return send(500, { error: 'company_create_failed', detail: coErr.message });
        if (authUserId) await sb.from('company_members').insert({ user_id: authUserId, company_id: companyId, role: 'owner', created_at: now() });
        company = co; tier = 'boss'; role = 'Boss / Owner'; roleZh = '老板 / 所有者';
      } else if (b.companyCode && String(b.companyCode).trim()) {
        const { data: co } = await sb.from('companies').select('*').eq('code', String(b.companyCode).trim().toUpperCase()).eq('status', 'active').maybeSingle();
        if (!co) return send(400, { error: 'bad_code', detail: 'invitation code does not match' });
        companyId = co.id; company = co; joinBranch = String(b.branch || '').trim().slice(0, 60);
        tier = 'salesA'; role = 'Senior Sales'; roleZh = '高级销售';
        if (authUserId) await sb.from('company_members').insert({ user_id: authUserId, company_id: companyId, role: 'member', created_at: now() });
      } else {
        return send(400, { error: 'need_company', detail: 'provide companyName to create, or companyCode to join' });
      }

      const data = { name, av: name.charAt(0).toUpperCase(), tier, role, roleZh, wa, phone, branch: joinBranch, _pw: await makePwRecord(pw) };
      // Staff id = login account, so it must be free across every company. Check before
      // writing, otherwise `upsert` silently overwrites the other company's row and two
      // tenants end up sharing one account.
      const regClash = await findIdConflict(id);
      if (regClash) {
        return send(409, { error: 'id_taken', detail: 'That staff id is already used by another company (' + regClash.company_id + '). Choose a different one — the id is the login name and must be unique.' });
      }
      const { error: empErr } = await sb.from('employees').upsert({ id, company_id: companyId, user_id: authUserId, data, email: email || null, updated_at: now(), deleted: 0 }, { onConflict: 'id,company_id' });
      if (empErr) return send(500, { error: 'employee_create_failed', detail: empErr.message });
      let token;
      try { token = await issueToken(id, companyId, env); }
      catch (e) {
        return send(500, { error: 'token_issue_failed', detail: 'Account created, but the server could not store your session token, so the app would sign you straight back out. Check the tokens table: ' + String((e && e.message) || e) });
      }
      return send(200, { token, tokenMode: tokenSecret(env) ? 'stateless' : 'table-fallback', employee: Object.assign({ id, companyId, email }, stripPw(data)), company: await publicCompanyWithDomain(company), authWarn });
    }

    /* public (no auth, company-scoped) */
    if (p === '/api/public/cars') {
      const cid = await resolveCompanyId(u, null);
      if (!cid) return send(200, { company: null, cars: [] });
      const { data } = await sb.from('cars').select('*').eq('company_id', cid).eq('deleted', 0).order('updated_at', { ascending: false });
      const rows = (data || []).filter(r => !((r.data || {}).sold));
      // Return the FULL gallery, not just the cover — otherwise a customer browsing
      // the showroom and tapping a car only ever sees one photo (the deep-linked
      // ?c= path was fine because /api/public/car/:id already returns all photos).
      const cars = await Promise.all(rows.map(async (r) => {
        const c = publicCar(r);
        const phw = await photosWithIds(r.id, cid);
        c.cover = phw.urls[0] || null;
        c.photos = phw.urls;
        return c;
      }));
      // Expose the dealer's own identity so a customer-facing page can show the
      // TENANT name instead of falling back to the platform name (Antoto).
      const co = await companyById(cid);
      // `agent` = the salesperson named by ?ref=. Homepage shares (/share?ref=…)
      // have no car id, so this is the ONLY route that can tell the customer who
      // shared the showroom. Without it the client shows the company contact instead.
      return send(200, { company: cid, companyInfo: companyInfoOf(co), cars, agent: await publicAgent(cid, u.searchParams.get('ref')) });
    }
    if (p === '/api/showrooms') {
      const cid = await resolveCompanyId(u, null);
      if (!cid) return send(200, { company: null, showrooms: [] });
      const { data } = await sb.from('showrooms').select('data').eq('company_id', cid);
      // Tiny second carrier for the same agent: the client always fires this request
      // alongside the list, so the attribution survives even if the list call fails.
      return send(200, { company: cid, showrooms: (data || []).map(r => r.data), agent: await publicAgent(cid, u.searchParams.get('ref')) });
    }
    // Lightweight agent lookup — used as a self-healing fallback when a share link
    // is opened on a device that skipped the public load (e.g. a signed-in staff
    // member opening a colleague's link). Never returns private fields.
    if (p === '/api/public/agent') {
      const cid = await resolveCompanyId(u, null);
      return send(200, { agent: await publicAgent(cid, u.searchParams.get('ref')) });
    }
    if (p.startsWith('/api/public/car/') && !p.endsWith('/photos')) {
      const id = decodeURIComponent(p.slice('/api/public/car/'.length));
      const { data: row } = await sb.from('cars').select('*').eq('id', id).maybeSingle();
      if (!row) return send(404, { error: 'not_found' });
      const cid = row.company_id;
      const co = await companyById(cid);
      const pubCo = co ? publicCompany(co) : null;
      const companyInfo = pubCo ? companyInfoOf(pubCo) : { id: cid, name: null, logo: null, contact: null };
      const cd = row.data || {};
      const gone = !!row.deleted || !!cd.sold;
      if (gone) return send(200, { gone: true, reason: row.deleted ? 'deleted' : 'sold', company: companyInfo, carName: cd.name || '' });
      const ref = u.searchParams.get('ref');
      // The agent object is published to UNAUTHENTICATED visitors (anyone with a share
      // link). publicAgent() stripPws the employee blob and removes every private/auth
      // field — the record also carries the signed-in session token, which used to ride
      // along and hand a customer a valid session for the salesperson's account.
      let agent = await publicAgent(cid, ref);
      if (!agent && cd.sales) agent = await publicAgent(cid, cd.sales);
      const phw = await photosWithIds(id, cid);
      return send(200, { car: publicCar(row), photos: phw.urls, photoIds: phw.ids, videos: await videosOf(id, cid), agent, company: companyInfo });
    }
    if (p.startsWith('/api/public/car/') && p.endsWith('/photos')) {
      const id = decodeURIComponent(p.slice('/api/public/car/'.length, -'/photos'.length));
      const { data: row } = await sb.from('cars').select('id,company_id,deleted').eq('id', id).maybeSingle();
      if (!row || row.deleted) return send(404, { error: 'not_found' });
      const phw = await photosWithIds(id, row.company_id);
      return send(200, { id, photos: phw.urls, photoIds: phw.ids, videos: await videosOf(id, row.company_id) });
    }

    /* plans */
    if (p === '/api/plans' && method === 'GET') {
      // 三档权益：价格以人民币为基准，美元按固定汇率换算（保留 2 位小数）。
      const plans = Object.values(PLANS).map(p => ({
        id: p.id, name: p.name, nameEn: p.nameEn, rank: p.rank,
        monthly: p.monthly, yearly: p.yearly, currency: 'CNY', fx: FX_CNY_PER_USD,
        quotas: p.quotas, features: p.features
      }));
      const alipayOn = !!(env.ALIPAY_APP_ID && env.ALIPAY_PRIVATE_KEY && env.ALIPAY_PUBLIC_KEY);
      return send(200, {
        plans, trialDays: TRIAL_DAYS,
        graceDays: { qr: GRACE_QR_DAYS, domain: GRACE_DOMAIN_DAYS },
        simulate: !alipayOn, live: alipayOn,
        channels: alipayOn ? ['alipay'] : [],
        gateway: alipayOn ? 'alipay' : null
      });
    }

    /* ---- public, secret-protected one-shot admin ---- */
    if (p === '/api/migrate-photos' && method === 'POST') {
      const secret = u.searchParams.get('secret') || ((await readBody(req)).secret);
      const EXP = env.MIGRATE_SECRET || 'am-migrate-2026';
      if (secret !== EXP) return send(403, { error: 'forbidden' });
      let migrated = 0, errors = 0, skipped = 0; let lastError = null;
      // Photos & videos both live in `data`; convert any legacy base64 blob into a
      // Storage URL written back into `data`. Rows that are already URLs are skipped
      // (idempotent — safe to re-run). We paginate in small batches because the
      // base64 `data` column is huge; one unfiltered select would blow the response
      // size / Worker memory limit.
      async function migrateTable(table, kind) {
        let start = 0;
        while (true) {
          // photos/videos have a composite PK (car_id, idx, company_id) — no `id`
          // column. Select the real columns and update by the composite key.
          const { data: rows, error } = await sb.from(table)
            .select('car_id,company_id,idx,data')
            .order('company_id').order('car_id').order('idx')
            .range(start, start + 4);
          if (error) { lastError = (lastError ? lastError + ' | ' : '') + table + ': ' + (error.message || error); errors++; break; }
          if (!rows || !rows.length) break;
          for (const r of rows) {
            if (!r.data || /^https?:\/\//.test(r.data)) { skipped++; continue; }
            try {
              const url = await uploadToStorage(r.data, r.company_id, r.car_id, kind);
              const { error: ue } = await sb.from(table)
                .update({ data: url })
                .eq('car_id', r.car_id).eq('company_id', r.company_id).eq('idx', r.idx);
              if (ue) throw new Error(ue.message || ue);
              migrated++;
            }
            catch (e) { errors++; }
          }
          if (rows.length < 5) break;
          start += 5;
        }
      }
      await migrateTable('photos', 'photo');
      await migrateTable('videos', 'video');
      return send(200, { ok: true, migrated, errors, skipped, lastError });
    }

    /* ---- secret-protected maintenance: drop photo/video rows whose car no longer exists --- */
    if (p === '/api/photos-gc' && method === 'POST') {
      const secret = u.searchParams.get('secret') || ((await readBody(req)).secret);
      const EXP = env.MIGRATE_SECRET || 'am-migrate-2026';
      if (secret !== EXP) return send(403, { error: 'forbidden' });
      // A car that exists in ANY state (incl. soft-deleted) still owns its photos, so it counts
      // as "known". Only rows pointing at a car that is completely gone are orphans. Idempotent.
      const { data: cars, error: ce } = await sb.from('cars').select('id,company_id');
      if (ce) return send(500, { error: 'cars_select_failed', detail: ce.message || String(ce) });
      const known = new Set((cars || []).map(r => r.company_id + '/' + r.id));
      const removed = { photos: 0, videos: 0 };
      for (const table of ['photos', 'videos']) {
        const orphans = [];
        let from = 0;
        while (true) {
          const { data: rows, error } = await sb.from(table).select('car_id,company_id,idx')
            .order('company_id').order('car_id').order('idx').range(from, from + 199);
          if (error) return send(500, { error: table + '_select_failed', detail: error.message || String(error) });
          if (!rows || !rows.length) break;
          for (const r of rows) if (!known.has(r.company_id + '/' + r.car_id)) orphans.push(r);
          if (rows.length < 200) break;
          from += 200;
        }
        for (const r of orphans) {
          const { error: de } = await sb.from(table).delete()
            .eq('company_id', r.company_id).eq('car_id', r.car_id).eq('idx', r.idx);
          if (!de) removed[table]++;
        }
      }
      return send(200, { ok: true, removedPhotos: removed.photos, removedVideos: removed.videos });
    }

    /* ---- 免登录排障：用 Cloudflare 里的真实私钥试签一次，判定密钥是否可用（不需要登录） ---- */
    if (p === '/api/alipay/check' && method === 'GET') {
      const cfg = alipayConfig(env);
      if (!cfg) return send(200, { ok: false, reason: 'missing_env', detail: 'ALIPAY_APP_ID / ALIPAY_PRIVATE_KEY / ALIPAY_PUBLIC_KEY 至少有一个未配置' });
      try {
        const testSign = await rsaSign('antoto-alipay-check', cfg.privateKey);
        return send(200, { ok: true, appId: cfg.appId, signed: !!testSign, hasPublicKey: !!cfg.publicKey });
      } catch (e) {
        return send(200, { ok: false, reason: 'sign_failed', detail: String(e && e.message ? e.message : e) });
      }
    }

    /* ---- authenticated below ---- */
    const emp = await authOf(req, env);
    if (!emp) return send(401, { error: 'unauthorized' });

    /* ---- owner-only: reset a staff member's password -----------------------
       Password recovery depends on a working e-mail round-trip through Supabase
       Auth, which many staff accounts were never provisioned for — so "I forgot my
       password" becomes a dead end. Owners can set a new password directly. */
    if (p === '/api/auth-events' && method === 'GET') {
      if (!isPlatformSupport(emp)) return send(403, { error: 'forbidden' });
      const since = +u.searchParams.get('since') || 0;
      const limit = Math.min(500, Math.max(1, +u.searchParams.get('limit') || 100));
      const { data, error } = await sb.from('auth_events')
        .select('at,account,company_id,ip,ua,event,ok,code')
        .gt('at', since).order('at', { ascending: false }).limit(limit);
      if (error) {
        // 42P01 = table missing → the audit SQL has not been run yet. Say so plainly
        // instead of returning a bare 500 the operator cannot act on.
        if (/42P01|does not exist/i.test(String(error.code + ' ' + error.message))) {
          return send(503, { error: 'audit_not_migrated', detail: 'Run supabase-schema-auth-audit.sql in the Supabase SQL Editor.' });
        }
        return send(500, { error: 'query_failed', detail: String(error.message || error) });
      }
      const rows = data || [];
      return send(200, {
        events: rows,
        summary: {
          total: rows.length,
          failed: rows.filter(r => !r.ok).length,
          locked: rows.filter(r => r.code === 'locked').length,
          topFailedIps: Object.entries(rows.filter(r => !r.ok && r.ip).reduce((m, r) => (m[r.ip] = (m[r.ip] || 0) + 1, m), {}))
            .sort((a, b) => b[1] - a[1]).slice(0, 5).map(([ip, n]) => ({ ip, failures: n })),
        },
        now: now(),
      });
    }

    if (p === '/api/employee/reset-password' && method === 'POST') {
      if (!isTop(emp)) return send(403, { error: 'forbidden' });
      const b = await readBody(req);
      const targetId = String(b.id || '').trim();
      const npw = String(b.password == null ? '' : b.password);
      if (!targetId) return send(400, { error: 'bad_request', detail: 'id is required' });
      // Mirror the server-side rule used when creating staff (pwIssue/pwIssueText live
      // in the client bundle only — they are not available here).
      const npwIssue = pwStrengthIssue(npw);
      if (npwIssue) return send(400, { error: 'weak_password', reason: npwIssue.code, detail: npwIssue.detail });
      const { data: target } = await sb.from('employees').select('*')
        .eq('id', targetId).eq('company_id', emp.companyId).eq('deleted', 0).maybeSingle();
      if (!target) return send(404, { error: 'not_found', detail: 'No such staff id in your company' });
      const next = Object.assign({}, target.data || {}, { _pw: await makePwRecord(npw) });
      const { error: upErr } = await sb.from('employees')
        .update({ data: next, updated_at: now() })
        .eq('id', targetId).eq('company_id', emp.companyId);
      if (upErr) return send(500, { error: 'reset_failed', detail: String(upErr.message || upErr) });
      // If they also have an Auth account, keep the two in step so the e-mail route keeps working.
      let authNote = 'password set (sign in with your staff id)';
      const em = String(target.email || '').trim();
      if (em && !authDown) {
        try { await sb.auth.admin.updateUserById(target.user_id || em, { password: npw }); authNote = 'password set for both id and e-mail sign-in'; }
        catch (e) { authNote += ' — e-mail sign-in not updated (' + String((e && e.message) || e) + ')'; }
      }
      return send(200, { ok: true, detail: authNote });
    }

    if (p === '/api/me') {
      const co = await companyById(emp.companyId);
      return send(200, { employee: emp, canEditPrices: isTop(emp), company: await publicCompanyWithDomain(co), membership: co ? membershipView(co) : null, mustChangePassword: false });
    }
    /* ---- in-app support chat (App ↔ platform) -----------------------------
       Lets dealership staff reach the platform without leaving the app (no
       WhatsApp install required). Messages are scoped per company; only
       PLATFORM_ADMIN_COMPANIES owners get the cross-tenant read/reply. Requires
       supabase-schema-support.sql to have been run once. */
    if (p === '/api/support' || p.startsWith('/api/support/')) {
      const noTable = (e) => /42P01|does not exist|not found/i.test(String((e && (e.code + ' ' + e.message)) || e));
      {
        // --- tenant side: send / read own thread ---
        // NOTE: deliberately NOT gated on isPlatformSupport. The platform owner is also
        // an ordinary staff member of their own company and uses the same in-app chat;
        // gating this used to send their own messages straight to `404 no_route`, which
        // looked exactly like "the chat is broken" even though the write path was fine.
        if (p === '/api/support' && method === 'POST') {
          const b = await readBody(req);
          const body = String(b.body == null ? '' : b.body).trim().slice(0, 2000);
          let photo = null;
          const raw = b.photo;
          if (typeof raw === 'string' && raw) {
            if (/^https?:\/\//.test(raw)) photo = raw;
            else if (/^data:/.test(raw)) { try { photo = await uploadToStorage(raw, emp.companyId, 'support'); } catch (e) { /* keep text-only */ } }
          }
          if (!body && !photo) return send(400, { error: 'empty_message' });
          const ts = now();
          const { data, error } = await sb.from('support_messages').insert({
            company_id: emp.companyId, user_id: emp.id,
            user_name: (emp.data && emp.data.name) || emp.id,
            side: 'user', body, photo, read: 0, created_at: ts,
          }).select('*').maybeSingle();
          if (error) {
            if (noTable(error)) return send(503, { error: 'support_not_migrated', detail: 'Please run supabase-schema-support.sql in the Supabase SQL Editor.' });
            return send(500, { error: 'insert_failed', detail: String(error.message || error) });
          }
          return send(200, { message: data, now: ts });
        }
        if (p === '/api/support' && method === 'GET') {
          const since = +u.searchParams.get('since') || 0;
          const { data, error } = await sb.from('support_messages').select('*')
            .eq('company_id', emp.companyId).gt('created_at', since)
            .order('created_at', { ascending: true }).limit(200);
          if (error) {
            if (noTable(error)) return send(503, { error: 'support_not_migrated', detail: 'Please run supabase-schema-support.sql in the Supabase SQL Editor.' });
            return send(500, { error: 'query_failed', detail: String(error.message || error) });
          }
          return send(200, { messages: data || [], now: now() });
        }
      }
      // --- platform support side: every tenant's threads (admin-only) ---
      if (!isPlatformSupport(emp)) return send(403, { error: 'forbidden' });
      if (p === '/api/support/admin' && method === 'GET') {
        const since = +u.searchParams.get('since') || 0;
        const { data, error } = await sb.from('support_messages').select('*')
          .gt('created_at', since).order('created_at', { ascending: true }).limit(300);
        if (error) {
          if (noTable(error)) return send(503, { error: 'support_not_migrated', detail: 'Please run supabase-schema-support.sql in the Supabase SQL Editor.' });
          return send(500, { error: 'query_failed', detail: String(error.message || error) });
        }
        const ids = [...new Set((data || []).map(m => m.company_id))];
        const { data: cos } = ids.length
          ? await sb.from('companies').select('id,name,plan,permanent,status,contact_name,contact_phone,contact_wa,created_at').in('id', ids)
          : { data: [] };
        return send(200, { messages: data || [], companies: cos || [], now: now() });
      }
      if (p === '/api/support/admin/selftest' && method === 'POST') {
        // Actually try the write path (insert then delete) instead of only checking
        // that the table can be read. A SELECT can succeed while INSERT is blocked by
        // RLS/grants, and that is exactly the class of failure that makes the chat
        // "do nothing" with no visible reason. Never leaves data behind.
        const stamp = now();
        try {
          const { data: probeRow, error: insErr } = await sb.from('support_messages').insert({
            company_id: emp.companyId, user_id: emp.id, user_name: 'selftest',
            side: 'support', body: '__selftest__', photo: null, read: 1, created_at: stamp,
          }).select('id').maybeSingle();
          if (insErr) {
            // 42501 here is almost never a missing GRANT in this project — it is RLS.
            // Every other table (cars/photos/employees) is deliberately RLS-free, and
            // support_messages once had it enabled, which blocked the only legitimate
            // writer. Point at the real cause instead of a misleading grants.sql hint.
            const hint = insErr.code === '42501'
              ? 'Row-level security is blocking the write. Every other table here is RLS-free by design — re-run supabase-schema-support.sql (it now disables RLS on support_messages), or add an explicit "for all to service_role" policy.'
              : (insErr.code === '42P01' ? 'Table missing — run supabase-schema-support.sql' : '');
            return send(200, { ok: false, stage: 'insert', code: insErr.code || '', message: insErr.message || String(insErr), hint });
          }
          if (probeRow && probeRow.id != null) await sb.from('support_messages').delete().eq('id', probeRow.id);
          return send(200, { ok: true, stage: 'insert+delete', message: 'write path works' });
        } catch (e) {
          return send(200, { ok: false, stage: 'insert', error: String((e && e.message) || e) });
        }
      }
      if (p === '/api/support/admin/reply' && method === 'POST') {
        const b = await readBody(req);
        const companyId = String(b.companyId || '');
        const body = String(b.body == null ? '' : b.body).trim().slice(0, 2000);
        let photo = null;
        const raw = b.photo;
        if (typeof raw === 'string' && raw) {
          if (/^https?:\/\//.test(raw)) photo = raw;
          else if (/^data:/.test(raw)) { try { photo = await uploadToStorage(raw, emp.companyId, 'support'); } catch (e) { /* keep text-only */ } }
        }
        if (!companyId || (!body && !photo)) return send(400, { error: 'bad_request' });
        const ts = now();
        const { error } = await sb.from('support_messages').insert({
          company_id: companyId, user_id: emp.id,
          user_name: (emp.data && emp.data.name) || 'Platform support',
          side: 'support', body, photo, read: 1, created_at: ts,
        });
        if (error) {
          if (noTable(error)) return send(503, { error: 'support_not_migrated', detail: 'Please run supabase-schema-support.sql in the Supabase SQL Editor.' });
          return send(500, { error: 'insert_failed', detail: String(error.message || error) });
        }
        // everything from that company is now handled
        await sb.from('support_messages').update({ read: 1 }).eq('company_id', companyId).eq('side', 'user').eq('read', 0);
        return send(200, { ok: true, now: ts });
      }
      return send(404, { error: 'no_route' });
    }

    if (p === '/api/company' && method === 'GET') {
      if (!isTop(emp)) return send(403, { error: 'forbidden' });
      const co = await companyById(emp.companyId);
      return send(200, { company: await publicCompanyWithDomain(co), membership: co ? membershipView(co) : null });
    }
    if (p === '/api/company' && method === 'PUT') {
      if (!isTop(emp)) return send(403, { error: 'forbidden' });
      const b = await readBody(req);
      const co = await companyById(emp.companyId);
      if (!co) return send(404, { error: 'not_found' });
      if (b.name !== undefined) co.name = String(b.name).trim().slice(0, 80);
      if (b.logo !== undefined) { if (b.logo && typeof b.logo === 'string' && b.logo.startsWith('data:image') && b.logo.length < 2_000_000) co.logo = b.logo; else if (b.logo === null || b.logo === '') co.logo = null; }
      if (b.bio !== undefined) co.bio = String(b.bio || '').slice(0, 500);
      if (b.contact && typeof b.contact === 'object') {
        const c = b.contact;
        if (c.name !== undefined) co.contact_name = c.name ? String(c.name).trim().slice(0, 60) : null;
        if (c.phone !== undefined) co.contact_phone = c.phone ? String(c.phone).trim().slice(0, 40) : null;
        if (c.wa !== undefined) co.contact_wa = c.wa ? String(c.wa).trim().slice(0, 40) : null;
      }
      await sb.from('companies').update({ name: co.name, logo: co.logo, bio: co.bio, contact_name: co.contact_name, contact_phone: co.contact_phone, contact_wa: co.contact_wa }).eq('id', emp.companyId);
      return send(200, { company: await publicCompanyWithDomain(co) });
    }
    if (p === '/api/company/code' && method === 'GET') {
      if (!isTop(emp)) return send(403, { error: 'forbidden' });
      const co = await companyById(emp.companyId);
      return send(200, { code: co ? co.code : null });
    }
    if (p === '/api/company/code' && method === 'POST') {
      if (!isTop(emp)) return send(403, { error: 'forbidden' });
      const code = await genCompanyCode();
      await sb.from('companies').update({ code }).eq('id', emp.companyId);
      return send(200, { code });
    }
    if (p === '/api/company/bind' && method === 'POST') {
      const b = await readBody(req);
      const want = String(b.code || '').trim().toUpperCase();
      const co = await companyById(emp.companyId);
      const real = (co && co.code || '').toUpperCase();
      if (!real || want !== real) return send(400, { error: 'bad_code' });
      const BIND_TIERS = ['partnerA', 'manager', 'salesA', 'salesB'];
      const tier = String(b.tier || '');
      if (!BIND_TIERS.includes(tier)) return send(400, { error: 'bad_tier' });
      const branch = String(b.branch || '').trim().slice(0, 60);
      const wa = String(b.wa || '').replace(/[^0-9]/g, '').slice(0, 20);
      const phone = String(b.phone || '').slice(0, 40);
      const { data: row } = await sb.from('employees').select('*').eq('id', emp.id).eq('company_id', emp.companyId).maybeSingle();
      if (!row) return send(404, { error: 'not_found' });
      const d = row.data || {};
      const ROLE = { partnerA: 'Co-owner (Partner)', manager: 'Manager', salesA: 'Senior Sales', salesB: 'Sales' };
      const ROLE_ZH = { partnerA: '合伙人', manager: '经理', salesA: '高级销售', salesB: '销售' };
      d.tier = tier; d.branch = branch; if (wa) d.wa = wa; if (phone) d.phone = phone;
      d.role = ROLE[tier] + (branch ? ' · ' + branch : '');
      d.roleZh = ROLE_ZH[tier] + (branch ? ' · ' + branch : '');
      await sb.from('employees').update({ data: d, updated_at: now() }).eq('id', emp.id).eq('company_id', emp.companyId);
      return send(200, { employee: Object.assign({ id: emp.id, companyId: emp.companyId }, stripPw(d)) });
    }
    if (p === '/api/membership' && method === 'GET') {
      const co = await companyById(emp.companyId);
      return send(200, { membership: co ? membershipView(co) : null });
    }
    if (p === '/api/subscribe' && method === 'POST') {
      if (!isTop(emp)) return send(403, { error: 'forbidden', detail: '只有公司 owner（boss/partner）账号可以订阅会员，请用 owner 账号登录后再试。' });
      const b = await readBody(req);
      let tier = String(b.planId || '');
      let cycle = (String(b.cycle || 'monthly') === 'yearly') ? 'yearly' : 'monthly';
      // 兼容旧调用：planId='monthly'|'yearly' → 普通会员对应的周期
      if (tier === 'monthly' || tier === 'yearly') { cycle = (tier === 'yearly') ? 'yearly' : 'monthly'; tier = 'standard'; }
      const plan = PLANS[tier];
      const priceRow = plan ? plan[cycle] : null;
      if (!plan || !priceRow || priceRow.cny <= 0) return send(400, { error: 'bad_plan', detail: 'planId=' + tier + ' cycle=' + cycle });
      const co = await companyById(emp.companyId);
      if (co && co.permanent) return send(409, { error: 'permanent', detail: 'lifetime membership — no subscription needed', simulate: true });
      const outTradeNo = 'AM' + now().toString(36).toUpperCase() + crypto.randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase();
      const { error: insErr } = await sb.from('orders').insert({ out_trade_no: outTradeNo, company_id: emp.companyId, plan_id: tier + '_' + cycle, amount: priceRow.cny, status: 'pending', created_at: now() });
      if (insErr) return send(500, { error: 'order_insert_failed', detail: String(insErr.message || insErr) });
      const cfg = alipayConfig(env);
      if (cfg) {
        let payUrl;
        try {
          payUrl = await alipayPayUrl(cfg, {
            out_trade_no: outTradeNo,
            total_amount: priceRow.cny.toFixed(2),
            subject: plan.name + (cycle === 'yearly' ? ' (年付)' : ' (月付)'),
            product_code: 'QUICK_WAP_WAY',
          }, { notifyUrl: u.origin + '/api/alipay/notify', returnUrl: (env.ALIPAY_RETURN_URL || (u.origin + '/?alipay=return')) });
        } catch (e) {
          // 绝大多数情况是 ALIPAY_PRIVATE_KEY 在 Cloudflare 里被粘错/粘串行（与支付宝公钥混淆、丢了头尾、多了空格等）。
          return send(500, { error: 'alipay_sign_failed', detail: '支付宝私钥签名失败：' + String(e && e.message ? e.message : e) + '。请检查 Cloudflare 的 ALIPAY_PRIVATE_KEY 是否完整、且是 PKCS8 应用私钥（以 -----BEGIN PRIVATE KEY----- 开头），不要误填成支付宝公钥。' });
        }
        let orderStr = null;
        try {
          orderStr = await alipayAppOrder(cfg, {
            out_trade_no: outTradeNo,
            total_amount: priceRow.cny.toFixed(2),
            subject: plan.name + (cycle === 'yearly' ? ' (年付)' : ' (月付)'),
          }, { notifyUrl: u.origin + '/api/alipay/notify' });
        } catch (e2) { orderStr = null; }
        return send(200, { ok: true, outTradeNo, payUrl, orderStr, simulate: false, live: true, channel: 'alipay', amount: priceRow.cny, amountUsd: priceRow.usd, currency: 'CNY', cycle, planId: tier, planName: plan.name });
      }
      const payUrl = `/api/alipay/simulate?out_trade_no=${outTradeNo}`;
      return send(200, { ok: true, outTradeNo, payUrl, simulate: true, amount: priceRow.cny, amountUsd: priceRow.usd, currency: 'CNY', cycle, planId: tier, planName: plan.name });
    }
    if (p === '/api/alipay/simulate' && method === 'POST') {
      const b = await readBody(req);
      const { data: order } = await sb.from('orders').select('*').eq('out_trade_no', b.outTradeNo).maybeSingle();
      if (!order) return send(404, { error: 'no_order' });
      if (order.status !== 'paid') { await sb.from('orders').update({ status: 'paid', paid_at: now() }).eq('out_trade_no', b.outTradeNo); await activatePlan(order.company_id, order.plan_id, 'SIM_' + b.outTradeNo); }
      return send(200, { ok: true });
    }
    /* Alipay async payment notification (webhook). Verifies the RSA2 signature, then
     * activates the plan. Alipay expects the literal body "success"/"failure". */
    if (p === '/api/alipay/notify' && (method === 'POST' || method === 'GET')) {
      const cfg = alipayConfig(env);
      if (!cfg) return sendText(500, 'failure');
      const form = (method === 'POST') ? await readForm(req) : Object.fromEntries(u.searchParams.entries());
      if (!(await alipayVerify(form, cfg))) return sendText(200, 'failure');
      if (form.trade_status === 'TRADE_SUCCESS' || form.trade_status === 'TRADE_FINISHED') {
        const { data: order } = await sb.from('orders').select('*').eq('out_trade_no', form.out_trade_no).maybeSingle();
        if (order && order.status !== 'paid') {
          await sb.from('orders').update({ status: 'paid', paid_at: now() }).eq('out_trade_no', form.out_trade_no);
          await activatePlan(order.company_id, order.plan_id, form.trade_no || form.out_trade_no);
        }
      }
      return sendText(200, 'success');
    }
    if (p === '/api/employees' && method === 'POST') {
      if (!isTop(emp)) return send(403, { error: 'forbidden' });
      const co = await companyById(emp.companyId);
      if (co && membershipView(co).expired) return send(402, { error: 'payment_required' });
      // 额度：员工数上限（**服务端强制**）。超限返回 402 + 明确上限，前端据此提示升级。
      {
        const q = await quotaCheck(emp.companyId, co ? membershipView(co).plan : null, 'employees');
        if (!q.ok) return send(402, { error: 'quota_employees', limit: q.limit, used: q.used });
      }
      const b = await readBody(req);
      const id = String(b.id || '').trim();
      const tier = String(b.tier || '');
      const TIERS = ['boss', 'partnerA', 'partnerB', 'manager', 'salesA', 'salesB'];
      if (!/^[A-Za-z0-9_]{2,20}$/.test(id)) return send(400, { error: 'bad_id' });
      if (!TIERS.includes(tier)) return send(400, { error: 'bad_tier' });
      const staffPw = String(b.password != null ? b.password : (b.pin || ''));
      const staffPwIssue = pwStrengthIssue(staffPw);
      if (staffPwIssue) return send(400, { error: 'weak_password', reason: staffPwIssue.code, detail: staffPwIssue.detail });
      const staffEmail = String(b.email || '').trim().toLowerCase().slice(0, 120);
      if (staffEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(staffEmail)) return send(400, { error: 'bad_email' });
      const { data: existing } = await sb.from('employees').select('id').ilike('id', id).eq('company_id', emp.companyId).eq('deleted', 0).maybeSingle();
      if (existing) return send(409, { error: 'exists' });
      const name = String(b.name || id).trim().slice(0, 60);
      const branch = String(b.branch || '').trim().slice(0, 60);
      const wa = String(b.wa || '').replace(/[^0-9]/g, '').slice(0, 20);
      const phone = String(b.phone || '').slice(0, 40);
      const ROLE = { boss: 'Boss / Owner', partnerA: 'Co-owner', partnerB: 'Co-owner', manager: 'Manager', salesA: 'Senior Sales', salesB: 'Sales' };
      const ROLE_ZH = { boss: '老板 / 所有者', partnerA: '合伙人', partnerB: '合伙人', manager: '经理', salesA: '高级销售', salesB: '销售' };
      const data = { name, av: (name || id).charAt(0).toUpperCase(), tier, role: ROLE[tier] + (branch ? ' · ' + branch : ''), roleZh: ROLE_ZH[tier] + (branch ? ' · ' + branch : ''), wa, phone, branch, _pw: await makePwRecord(staffPw) };
      const clash = await findIdConflict(id);
      if (clash) return send(409, { error: 'id_taken', detail: 'That staff id is already used (id ' + clash.id + '). Ids are login names and must be unique across all companies.' });
      const { error } = await sb.from('employees').insert({ id, company_id: emp.companyId, data, email: staffEmail || null, updated_at: now(), deleted: 0 });
      if (error) return send(400, { error: error.message });
      // best-effort: also provision a Supabase Auth account (ignored when Auth is unreachable)
      if (staffEmail && !authDown) {
        try {
          const r = await sb.auth.admin.createUser({ email: staffEmail, password: staffPw, email_confirm: true, user_metadata: { emp_id: id } });
          if (r && r.error && isAuthUnreachable(r.error.message)) authDown = true;
        } catch (e) { /* ignore — local hash already stored */ }
      }
      return send(200, { ok: true, id, name: data.name });
    }
    if (p === '/api/employees' && method === 'DELETE') {
      if (!isTop(emp)) return send(403, { error: 'forbidden' });
      const b = await readBody(req).catch(() => ({}));
      const id = String((b && b.id) || '').trim();
      if (!id) return send(400, { error: 'bad_id' });
      if (id === emp.id) return send(400, { error: 'self_delete' });
      const { data: row } = await sb.from('employees').select('*').eq('id', id).eq('company_id', emp.companyId).eq('deleted', 0).maybeSingle();
      if (!row) return send(404, { error: 'not_found' });
      const td = row.data || {};
      if (td.tier === 'boss') { const { count } = await sb.from('employees').select('*', { count: 'exact', head: true }).eq('company_id', emp.companyId).eq('deleted', 0).eq('data->>tier', 'boss'); if (count <= 1) return send(400, { error: 'last_owner' }); }
      await sb.from('employees').update({ deleted: 1, updated_at: now() }).eq('id', id).eq('company_id', emp.companyId);
      return send(200, { ok: true, id });
    }
    if (p === '/api/password/change' && method === 'POST') {
      const b = await readBody(req);
      const npw = String(b.password != null ? b.password : (b.pin || ''));
      const npwIssue2 = pwStrengthIssue(npw);
      if (npwIssue2) return send(400, { error: 'weak_password', reason: npwIssue2.code, detail: npwIssue2.detail });
      const { data: row } = await sb.from('employees').select('*').eq('id', emp.id).eq('company_id', emp.companyId).eq('deleted', 0).maybeSingle();
      if (!row) return send(404, { error: 'not_found' });
      const d = row.data || {};
      d._pw = await makePwRecord(npw);
      const { error: upErr } = await sb.from('employees').update({ data: d, updated_at: now() }).eq('id', emp.id).eq('company_id', emp.companyId);
      if (upErr) return send(500, { error: 'update_failed', detail: upErr.message });
      // best-effort sync with Supabase Auth (ignored when Auth is unreachable)
      try {
        const email = row.email || d.email;
        if (email && !authDown) {
          if (row.user_id) await sb.auth.admin.updateUserById(row.user_id, { password: npw });
          else {
            const list = await sb.auth.admin.listUsers({ page: 1, perPage: 200 });
            const u = ((list.data && list.data.users) || []).find(x => (x.email || '').toLowerCase() === String(email).toLowerCase());
            if (u) await sb.auth.admin.updateUserById(u.id, { password: npw });
          }
        }
      } catch (e) { /* ignore — the local hash is already updated */ }
      return send(200, { ok: true });
    }
    if (p === '/api/account/email' && method === 'POST') {
      const b = await readBody(req);
      const email = String(b.email || '').trim().toLowerCase().slice(0, 120);
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) return send(400, { error: 'bad_email' });
      await sb.from('employees').update({ email: email || null, updated_at: now() }).eq('id', emp.id).eq('company_id', emp.companyId);
      return send(200, { ok: true, email });
    }
    if (p.startsWith('/api/car/') && p.endsWith('/photos')) {
      const cid = decodeURIComponent(p.slice('/api/car/'.length, -'/photos'.length));
      const { data: row } = await sb.from('cars').select('id').eq('id', cid).eq('company_id', emp.companyId).eq('deleted', 0).maybeSingle();
      if (!row) return send(404, { error: 'not_found' });
      const phw = await photosWithIds(cid, emp.companyId);
      return send(200, { id: cid, photos: phw.urls, photoIds: phw.ids, videos: await videosOf(cid, emp.companyId) });
    }
    if (p === '/api/upload' && method === 'POST') {
      const b = await readBody(req);
      const dataUrl = b && b.dataUrl;
      const carId = b && b.carId;
      // Backfill mode: store a small thumbnail for an EXISTING photo as <orig>_t<ext>.
      // Used by the one-off client backfill for photos uploaded before thumbs existed.
      // Strictly scoped: the target file must live inside the caller's company folder.
      if (dataUrl && typeof dataUrl === 'string' && /^data:/.test(dataUrl) && b.asThumbFor && typeof b.asThumbFor === 'string') {
        try {
          const orig = storagePathOf(b.asThumbFor);
          if (!orig || !orig.startsWith(emp.companyId + '/')) return send(400, { error: 'bad_thumb_target' });
          if (/_t\.[a-z0-9]+$/i.test(orig)) return send(400, { error: 'already_a_thumb' });
          const thumbUrl = await uploadDataUrlToPath(dataUrl, thumbPathOf(orig));
          return send(200, { ok: true, thumbUrl });
        } catch (e) { return send(500, { error: 'upload_failed', detail: String((e && e.message) || e) }); }
      }
      if (!dataUrl || typeof dataUrl !== 'string' || !/^data:/.test(dataUrl)) return send(400, { error: 'bad_dataurl' });
      // The single most repeated photo bug: the client's global `curCar` defaults to 'lc', so a
      // photo picked before its car is saved was uploaded into the 'lc' folder AND written as a
      // `photos` row with car_id='lc' — invisible to everyone, only fixable by a manual recovery
      // run. Reject the placeholders at the door. A real-looking id is persisted immediately
      // even if the car row hasn't synced yet (photos has no FK; submitNewCar uploads BEFORE the
      // car is pushed), so the row simply becomes visible as soon as the car arrives.
      const reqCar = carId ? String(carId) : '';
      if (!reqCar || reqCar === 'lc' || reqCar === 'unknown') {
        return send(400, { error: 'car_not_saved', detail: 'Save the car before adding photos (no real car id was sent).' });
      }
      try {
        const url = await uploadToStorage(dataUrl, emp.companyId, reqCar, 'photo');
        // Optional 480px thumbnail uploaded alongside, named after the main file. A thumb
        // failure must NEVER fail the photo itself — the client just falls back to the original.
        let thumbUrl = null;
        if (b.thumbDataUrl && typeof b.thumbDataUrl === 'string' && /^data:/.test(b.thumbDataUrl)) {
          try { thumbUrl = await uploadDataUrlToPath(b.thumbDataUrl, thumbPathOf(storagePathOf(url))); }
          catch (te) { console.error('thumb_upload_failed (non-fatal):', (te && te.message) || te); }
        }
        // A: persist immediately so a later failed sync can't drop it. reqCar is guaranteed
        // not to be a placeholder here, so this can never create the 'lc' orphan again.
        await persistPhoto(emp.companyId, reqCar, url);
        return send(200, { ok: true, url, thumbUrl });
      } catch (e) { return send(500, { error: 'upload_failed', detail: String((e && e.message) || e) }); }
    }
    // B-plan recovery: re-attach orphaned Storage files (uploaded but never pushed) back to their
    // cars' `photos` rows. Scoped strictly to the caller's company — never touches other tenants.
    // B-plan recovery (v1.2.137, rewritten for speed): re-attach orphaned photos back to
    // their car. The OLD version walked the ENTIRE Storage bucket recursively and did a DB
    // query per file — with a few hundred photos that blew past the Cloudflare function
    // time limit, so the button just said "Recovery failed". Every upload already writes a
    // `photos` row immediately (carId='lc' when the new car had no id yet), so the orphan is
    // in the DB already: read rows once, re-home by timestamp, done. No bucket crawl.
    if (p === '/api/recover-photos' && method === 'POST') {
      try {
        const cid = emp.companyId;
        const { data: cars } = await sb.from('cars').select('id,listed_at,data').eq('company_id', cid).eq('deleted', 0);
        const carRows = cars || [];
        const validCars = new Set(carRows.map(c => c.id));
        const { data: allPhotos } = await sb.from('photos').select('car_id,idx,data').eq('company_id', cid);
        const photoRows = allPhotos || [];
        const urlOf = (r) => r.data;
        let autoHomed = 0, attached = 0, skipped = 0, recovered = 0;
        const autoHomedIds = [];

        // Rows whose car_id is no longer a real car (default 'lc', 'unknown', a deleted car,
        // or an id from a partially-failed push). These are the orphans to re-home.
        const orphanRows = photoRows.filter(r => r.car_id && !validCars.has(r.car_id) && urlOf(r));
        // car_id -> existing URL set, for de-dupe when re-homing
        const byCar = {};
        for (const r of photoRows) {
          if (!r.car_id) continue;
          (byCar[r.car_id] || (byCar[r.car_id] = new Set())).add(urlOf(r));
        }
        const photoTimeOf = (url) => {
          const name = String(url || '').split('/').pop().split('?')[0] || '';
          const m = /^(\d{13})-/.exec(name);
          return m ? parseInt(m[1], 10) : NaN;
        };
        const DAY = 86400000;

        // Candidate cars: have a listed_at within ±3 days of the photo's upload time AND
        // currently have ZERO photos. Only re-home when exactly one candidate matches, so
        // we never attach a photo to the wrong car.
        const empties = [];
        for (const c of carRows) {
          if (!c.listed_at || c.id === 'recovered_' + cid) continue;
          const t = Date.parse(String(c.listed_at).slice(0, 10) + 'T00:00:00Z');
          if (!Number.isFinite(t)) continue;
          const existing = (byCar[c.id] || new Set()).size;
          if (existing > 0) continue;
          empties.push({ id: c.id, t });
        }

        const leftover = [];
        for (const r of orphanRows) {
          const url = urlOf(r);
          const pt = photoTimeOf(url);
          let hit = null;
          if (Number.isFinite(pt)) {
            const near = empties.filter(c => Math.abs(c.t - pt) <= 3 * DAY);
            if (near.length === 1) hit = near[0].id;
          }
          if (hit) {
            // car_id is part of the PRIMARY KEY (car_id,idx,company_id) — there is no `id`
            // column. Move the row by DELETE + INSERT with the next free idx on the target,
            // so we never collide with the target car's existing idx values. De-dupe by URL.
            const targetSet = byCar[hit] || (byCar[hit] = new Set());
            if (!targetSet.has(url)) {
              const nextIdx = targetSet.size;
              const { error: delErr } = await sb.from('photos').delete()
                .eq('car_id', r.car_id).eq('idx', r.idx).eq('company_id', cid);
              if (!delErr) {
                const { error: insErr } = await sb.from('photos').insert({ car_id: hit, company_id: cid, idx: nextIdx, data: url });
                if (!insErr) {
                  targetSet.add(url);
                  autoHomed++; attached++; autoHomedIds.push(hit);
                  continue;
                }
                // insert failed — put the row back so we don't lose it
                await sb.from('photos').insert({ car_id: r.car_id, company_id: cid, idx: r.idx, data: url });
              }
            } else {
              // already present on target (e.g. re-run) — just drop the duplicate orphan
              await sb.from('photos').delete().eq('car_id', r.car_id).eq('idx', r.idx).eq('company_id', cid);
              autoHomed++; attached++; continue;
            }
          }
          leftover.push(r);
        }

        // Anything we could not confidently re-home → company-scoped "Recovered Photos" car
        // for manual review. Re-home by UPDATE (not INSERT) so re-running is idempotent.
        if (leftover.length) {
          const recId = 'recovered_' + cid;
          await sb.from('cars').upsert({
            id: recId, company_id: cid,
            data: { name: '找回的照片 / Recovered Photos', sub: '自动找回的孤儿照片 · 请核对后重新归位', cond: 'USED', body: 'Other', brand: 'Recovered', model: 'Photos', year: '2026',
                    grad: 'g3', loc: { name: 'Main Branch' }, sold: false, featured: false,
                    inStockDays: null, specs: [['Note', 'Storage 中的孤儿照片已找回，请打开此车核对并重新分配到正确车辆']], hl: [],
                    price: { cost: 0, floorA: 0, floorB: 0, quote: 0 } },
            listed_at: new Date().toISOString().slice(0, 10), updated_at: now(), updated_by: emp.id, deleted: 0
          }, { onConflict: 'id,company_id' });
          const recSet = byCar[recId] || (byCar[recId] = new Set());
          for (const r of leftover) {
            const url = urlOf(r);
            if (recSet.has(url)) { skipped++; continue; }
            const nextIdx = recSet.size;
            const { error: delErr } = await sb.from('photos').delete()
              .eq('car_id', r.car_id).eq('idx', r.idx).eq('company_id', cid);
            if (!delErr) {
              const { error: insErr } = await sb.from('photos').insert({ car_id: recId, company_id: cid, idx: nextIdx, data: url });
              if (!insErr) { recSet.add(url); recovered++; }
              else { await sb.from('photos').insert({ car_id: r.car_id, company_id: cid, idx: r.idx, data: url }); skipped++; }
            } else skipped++;
          }
        }
        return send(200, { ok: true, attached, scanned: photoRows.length, skipped, recovered, autoHomed, autoHomedIds, total: photoRows.length,
          note: leftover.length ? 'recovered_to_recovered_car' : (autoHomed ? 'auto_rehomed' : 'nothing_to_recover') });
      } catch (e) { return send(500, { error: 'recover_failed', detail: String((e && e.message) || e) }); }
    }
    // Permanently wipe the company-scoped "Recovered Photos" car: its photos DB rows, its Storage
    // files, and the car record itself. Use after the user has reviewed those orphans and decided
    // they are junk (e.g. photos of already-deleted cars).
    if (p === '/api/cleanup-recovered' && method === 'POST') {
      try {
        const cid = emp.companyId;
        const recId = 'recovered_' + cid;
        const { data: row } = await sb.from('cars').select('id').eq('company_id', cid).eq('id', recId).maybeSingle();
        if (!row) return send(200, { ok: true, removed: 0, note: 'no_recovered_car' });
        const n = await purgeCarMedia(cid, recId);
        await sb.from('cars').delete().eq('company_id', cid).eq('id', recId);
        return send(200, { ok: true, removed: n });
      } catch (e) { return send(500, { error: 'cleanup_failed', detail: String((e && e.message) || e) }); }
    }
    if (p === '/api/pull') {
      const out = await pull(u.searchParams.get('since'), u.searchParams.get('photos') === '1', emp.companyId);
      return send(200, out);
    }
    if (p === '/api/push' && method === 'POST') {
      const co = await companyById(emp.companyId);
      if (co && membershipView(co).expired) return send(402, { error: 'payment_required', simulate: true });
      const b = await readBody(req);
      const r = await applyPush(emp, b);
      return send(200, Object.assign({ now: now() }, r));
    }
    /* ---- native push: device token registration --------------------------------
       The Capacitor shell registers for APNs (@capacitor/push-notifications) and
       POSTs the resulting token here on every sign-in. Kept in
       employees.data.devices — no new table, no DDL. stripPw() removes it from every
       outbound payload, so a client can never echo it back and clobber a token another
       device registered. `updated_at` is deliberately NOT bumped: this is server-only
       bookkeeping and must stay invisible to the sync cursor. */
    if (p === '/api/device' && method === 'POST') {
      const b = await readBody(req);
      const token = String((b && b.token) || '').slice(0, 512);
      const platform = String((b && b.platform) || 'ios').slice(0, 16);
      if (!token) return send(400, { error: 'missing_token' });
      const { data: row, error: selErr } = await sb.from('employees').select('data').eq('id', emp.id).eq('company_id', emp.companyId).maybeSingle();
      if (selErr) return send(500, { error: 'device_read_failed', detail: String(selErr.message || selErr) });
      const d = (row && row.data) || {};
      const devices = Array.isArray(d.devices) ? d.devices.slice() : [];
      const rec = { token, platform, updated_at: now() };
      const i = devices.findIndex(x => x && x.token === token);
      if (i >= 0) devices[i] = rec; else devices.push(rec);
      // A phone gets replaced, not accumulated — keep only the most recent tokens.
      while (devices.length > 10) devices.shift();
      const { error: upErr } = await sb.from('employees').update({ data: Object.assign({}, d, { devices }) }).eq('id', emp.id).eq('company_id', emp.companyId);
      if (upErr) return send(500, { error: 'device_write_failed', detail: String(upErr.message || upErr) });
      return send(200, { ok: true, devices: devices.length });
    }
    if (p === '/api/clear-sample' && method === 'POST') {
      const allIds = [...SEED_CAR_IDS];
      if (allIds.length) {
        const { data: existing } = await sb.from('cars').select('id').eq('company_id', emp.companyId).in('id', allIds).eq('deleted', 0);
        if (existing && existing.length) {
          const ids = existing.map(r => r.id);
          await sb.from('photos').delete().eq('company_id', emp.companyId).in('car_id', ids);
          await sb.from('videos').delete().eq('company_id', emp.companyId).in('car_id', ids);
          await sb.from('cars').update({ deleted: 1, updated_at: now() }).eq('company_id', emp.companyId).in('id', ids);
        }
      }
      if (DEMO_SHOWROOM_NAMES.length) await sb.from('showrooms').delete().eq('company_id', emp.companyId).in('id', DEMO_SHOWROOM_NAMES);
      return send(200, { ok: true, carsCleared: 0, clearedIds: [] });
    }
    if (p === '/api/clear-sample-employees' && method === 'POST') {
      const allIds = [...DEMO_EMP_IDS].filter(id => id !== 'boss' && id !== emp.id);
      if (allIds.length) await sb.from('employees').update({ deleted: 1, updated_at: now() }).eq('company_id', emp.companyId).in('id', allIds).eq('deleted', 0);
      return send(200, { ok: true, employeesCleared: allIds.length, clearedIds: allIds });
    }
    if (p === '/api/audit' && isTop(emp)) {
      const { data } = await sb.from('audit').select('*').eq('company_id', emp.companyId).order('id', { ascending: false }).limit(200);
      return send(200, { rows: data || [] });
    }

    return send(404, { error: 'no_route' });
  } catch (e) {
    console.error('[err]', e && e.message, e && e.stack);
    return send(500, { error: 'server_error', detail: String(e && e.message ? e.message : e) });
  }
}
