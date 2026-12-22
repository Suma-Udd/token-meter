#!/usr/bin/env node
'use strict';
/* ============================================================
   Token Meter

   A metering proxy that sits between your AI agents and any
   OpenAI-compatible API, plus a live screen that shows what
   they are burning.

   For every agent in meter.config.json it opens a local port.
   Point that agent's base URL at the port instead of at the
   provider. The meter forwards the request untouched, including
   the caller's own Authorization header, so it never needs to
   hold your key. For streamed chat calls it merges
   stream_options.include_usage, tees the SSE stream, grows a
   live token estimate from the text deltas, then locks in the
   exact official usage chunk and reconciles the difference.

   Every request is split three ways, the way providers bill it:
   cached input, uncached input and output. Each part is priced
   separately, at the rate for the request's model and for the
   hour the request started, so a provider with peak and off peak
   hours is billed correctly even when a reply finishes after the
   band changes.

   Daily totals persist to data/usage-YYYY-MM-DD.json, so a
   restart keeps the day's running total. At midnight the day
   rolls, yesterday becomes history, and every open screen drops
   to zero together.

   Zero dependencies. Node 18 or newer.
   ============================================================ */

const http  = require('http');
const https = require('https');
const fs    = require('fs');
const path  = require('path');

const ROOT = __dirname;

/* ---------- config ---------- */

const PALETTE = ['#0a84ff', '#ff9f0a', '#30d158', '#bf5af2', '#ff375f', '#64d2ff', '#ffd60a', '#5e5ce6'];

const DEFAULTS = {
  ui: {
    port: 8125,
    host: '127.0.0.1',
    title: 'Live Tokens',
  },
  upstream: {
    url: 'https://api.deepseek.com',
  },
  // Dollars per one million tokens, the unit every provider quotes.
  // `default` applies to any model not matched in `models`. `peak` is
  // optional, and when it is set the prices above are the off peak ones.
  // These defaults are DeepSeek's list price as of November 2026. A pricing
  // block in your config replaces this one whole, it is not merged into it.
  pricing: {
    name:    'deepseek-flash',
    default: { inputMiss: 0.15, inputCached: 0.003, output: 0.60 },
    models:  { 'v4-pro': { inputMiss: 0.66, inputCached: 0.022, output: 1.98 } },
    peak:    { utcHours: [[1, 4], [6, 10]], days: [1, 2, 3, 4, 5], multiplier: 2 },
  },
  // Optional account balance tile. Set to null to hide it.
  balance: {
    path: '/user/balance',
    apiKeyEnv: 'TOKEN_METER_API_KEY',
  },
  // Optional messages to your phone. Off unless the config names an address to
  // send them to, see normalizeAlerts() for the shape.
  alerts: null,
  agents: [
    { id: 'agent-a', label: 'Agent A', short: 'A', color: '#0a84ff', port: 8123 },
    { id: 'agent-b', label: 'Agent B', short: 'B', color: '#ff9f0a', port: 8124 },
  ],
  // Extra names the meter may be opened under, on top of the local ones that
  // hostAllowed() accepts by itself. Only needed for a real domain name.
  allowHosts: [],
  // The largest request body the meter accepts, in megabytes. A body is held in
  // memory before it is forwarded, so this should not be unlimited.
  maxRequestMB: 256,
};

function deepMerge(base, over) {
  if (over === undefined) return base;
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over;
  const out = Object.assign({}, base);
  for (const k of Object.keys(over)) {
    out[k] = (base && typeof base[k] === 'object' && base[k] !== null && !Array.isArray(base[k]))
      ? deepMerge(base[k], over[k])
      : over[k];
  }
  return out;
}

function die(msg) {
  console.error('[meter] ' + msg);
  process.exit(1);
}

// The host part of an address or of a Host header, in one normal spelling, so
// "0", "0x0" and "0.0.0.0" all come out the same. Null if it is not a host.
function plainHost(h) {
  h = String(h).trim();
  const isV6 = h.indexOf(':') !== h.lastIndexOf(':') && h[0] !== '[';
  if (isV6) h = '[' + h.replace(/%.*$/, '') + ']';
  try { return new URL('http://' + h).hostname.replace(/\.$/, '') || null; } catch (e) { return null; }
}

const WILDCARDS = ['0.0.0.0', '[::]', '[::ffff:0:0]'];

function loadConfig() {
  const file = process.env.TOKEN_METER_CONFIG || path.join(ROOT, 'meter.config.json');
  let user = {};
  if (fs.existsSync(file)) {
    try {
      user = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      die(file + ' is not valid JSON: ' + e.message);
    }
  } else {
    console.log('[meter] no meter.config.json found, running on defaults.');
    console.log('[meter] copy meter.config.example.json to meter.config.json to change that.');
  }
  const cfg = deepMerge(DEFAULTS, user);
  // Prices are replaced whole. Merging would leave one provider's peak hours
  // or model table stuck onto another provider's prices.
  if (user.pricing) cfg.pricing = user.pricing;

  if (!Array.isArray(cfg.agents) || !cfg.agents.length) die('config needs at least one entry in "agents".');

  const seenId = new Set(), seenPort = new Set();
  cfg.agents = cfg.agents.map((a, i) => {
    const id = String(a.id || ('agent-' + (i + 1))).trim();
    if (!id) die('agent ' + i + ' has an empty id.');
    if (seenId.has(id)) die('duplicate agent id "' + id + '".');
    seenId.add(id);
    const port = Number(a.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) die('agent "' + id + '" needs a valid "port".');
    if (seenPort.has(port)) die('two agents both want port ' + port + '.');
    seenPort.add(port);
    // Extra addresses this agent's port also listens on, for example a VPN
    // address so a second machine can count under the same agent. Wildcards are
    // refused on purpose: a proxy port should never answer the whole network.
    const hosts = Array.isArray(a.hosts) && a.hosts.length ? a.hosts.map((h) => String(h).trim()) : ['127.0.0.1'];
    for (const h of hosts) {
      const plain = plainHost(h);
      if (!plain || plain === '*' || WILDCARDS.indexOf(plain) >= 0) {
        die('agent "' + id + '" lists "' + h + '" in hosts. Name the exact address instead.');
      }
    }
    return {
      id, port, hosts,
      label: a.label || id,
      short: a.short || id.slice(0, 2).toUpperCase(),
      color: a.color || PALETTE[i % PALETTE.length],
    };
  });
  if (seenPort.has(Number(cfg.ui.port))) die('the ui port ' + cfg.ui.port + ' is also used by an agent.');

  let u;
  try { u = new URL(cfg.upstream.url); }
  catch (e) { die('upstream.url is not a valid URL: ' + cfg.upstream.url); }
  cfg.upstream.parsed = {
    protocol: u.protocol,
    hostname: u.hostname,
    port: u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80),
    // A base URL may carry a prefix, for example http://localhost:11434/v1
    prefix: u.pathname.replace(/\/+$/, ''),
  };
  cfg.pricing = normalizePricing(cfg.pricing);
  cfg.alerts = normalizeAlerts(cfg.alerts);

  if (!Array.isArray(cfg.allowHosts)) die('"allowHosts" has to be a list of names.');
  cfg.allowHosts = new Set(cfg.allowHosts.concat(cfg.ui.host, ...cfg.agents.map((a) => a.hosts))
    .map(plainHost).filter(Boolean));
  if (!(Number(cfg.maxRequestMB) > 0)) die('"maxRequestMB" has to be a number above 0.');
  cfg.maxRequestBytes = Number(cfg.maxRequestMB) * 1024 * 1024;
  return cfg;
}

// Where alerts go and when. A rule set to null, false or 0 is off. The address
// is often a secret by itself, so it can come from the environment, and it is
// never logged or shown.
function normalizeAlerts(a) {
  if (!a) return null;
  if (typeof a !== 'object' || Array.isArray(a)) die('"alerts" has to be a block with a "url", or null.');
  const address = a.url || (a.urlEnv && process.env[a.urlEnv]);
  if (!address) die('"alerts" needs a "url", or a "urlEnv" naming an environment variable that is set.');
  let url = null;
  try { url = new URL(address); } catch (e) { /* reported below */ }
  if (!url || !/^https?:$/.test(url.protocol)) die('the address in "alerts" is not a valid http or https URL.');
  const rule = (name, fallback) => {
    if (a[name] === undefined) return fallback;
    if (!a[name]) return null;
    if (!(Number(a[name]) > 0)) die('"alerts.' + name + '" has to be a number above 0, or null to turn it off.');
    return Number(a[name]);
  };
  return {
    url,
    body:         a.body || null,
    daysLeft:     rule('daysLeft', 3),
    balanceBelow: rule('balanceBelow', null),
    burst:        rule('burst', 4),
    burstMin:     rule('burstMin', 0.25) || 0,
  };
}

/* ---------- pricing ---------- */

// Turns the pricing block into per token rates. Accepts the flat shape from
// version 1 ({ inputMiss, inputCached, output }) as well as the current one.
function normalizePricing(p) {
  p = p || {};
  const toRate = (r, fallback) => {
    r = r || {};
    const f = fallback || { miss: 0, hit: 0, out: 0 };
    const num = (v, d) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) / 1e6 : d);
    return { miss: num(r.inputMiss, f.miss), hit: num(r.inputCached, f.hit), out: num(r.output, f.out) };
  };
  const flat = ['inputMiss', 'inputCached', 'output'].some((k) => p[k] !== undefined);
  const def = toRate(flat ? p : p.default);

  // Longest key first, so "v4-pro-mini" wins over "v4-pro" when both are listed.
  const models = Object.keys(p.models || {})
    .sort((a, b) => b.length - a.length)
    .map((k) => ({ match: k.toLowerCase(), rate: toRate(p.models[k], def) }));

  let peak = null;
  if (p.peak && typeof p.peak === 'object') {
    const hours = Array.isArray(p.peak.utcHours) ? p.peak.utcHours.filter(
      (w) => Array.isArray(w) && w.length === 2 && w.every((n) => Number.isFinite(n))) : [];
    const days = Array.isArray(p.peak.days) ? p.peak.days.map(Number) : [1, 2, 3, 4, 5];
    const multiplier = Number.isFinite(Number(p.peak.multiplier)) ? Number(p.peak.multiplier) : 2;
    if (hours.length) peak = { hours, days, multiplier };
  }
  return { name: String(p.name || ''), def, models, peak };
}

function bandAt(when) {
  const P = CFG.pricing;
  if (!P.peak) return 'flat';
  const d = when instanceof Date ? when : new Date();
  if (P.peak.days.indexOf(d.getUTCDay()) < 0) return 'offpeak';
  const h = d.getUTCHours() + d.getUTCMinutes() / 60;
  return P.peak.hours.some((w) => h >= w[0] && h < w[1]) ? 'peak' : 'offpeak';
}

// The rate for one request: matched on its model, banded on the hour it
// started. The start time matters, a reply that finishes after the band
// changes was still requested under the old one.
function priceFor(model, when) {
  const P = CFG.pricing;
  const m = String(model || '').toLowerCase();
  let base = P.def, pricedAs = P.name;
  for (const entry of P.models) {
    if (m && m.indexOf(entry.match) >= 0) { base = entry.rate; pricedAs = entry.match; break; }
  }
  const band = bandAt(when);
  const k = band === 'peak' ? P.peak.multiplier : 1;
  return { rate: { miss: base.miss * k, hit: base.hit * k, out: base.out * k }, band, pricedAs };
}

const CFG    = loadConfig();
const AGENTS = CFG.agents;
const IDS    = AGENTS.map((a) => a.id);
const UP     = CFG.upstream.parsed;

// Live estimate factor, roughly 0.3 tokens per streamed character. The final
// number is never this estimate, it is the official usage, so the factor only
// affects the cosmetic grow and the reconcile delta shown for about a second.
const EST_PER_CHAR = 0.3;

const DATA_DIR = path.join(ROOT, 'data');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { /* already there */ }

/* ---------- state ---------- */

const MINUTE = 60 * 1000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

function isoDay(ms) { return new Date(ms).toISOString().slice(0, 10); }
function todayStr() { return isoDay(Date.now()); }

// Where the tokens and the money went: cached input, uncached input, output.
// Day files written before this existed have no breakdown. They keep their
// totals, and the screen says the breakdown covers only part of the day.
const BREAKDOWN_KEYS = ['cacheHit', 'cacheMiss', 'output',
  'cacheHitCost', 'cacheMissCost', 'outputCost', 'requests', 'tokens'];

function blankBreakdown() {
  const b = {};
  for (const k of BREAKDOWN_KEYS) b[k] = 0;
  return b;
}

// A usable token count or cost. Anything else, such as text, a negative number
// or NaN, becomes 0 so it can never get into a total.
function amount(v) {
  const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function readBreakdown(b) {
  if (!b || typeof b !== 'object') return blankBreakdown();
  const out = blankBreakdown();
  for (const k of BREAKDOWN_KEYS) out[k] = Number.isFinite(b[k]) && b[k] >= 0 ? b[k] : 0;
  return out;
}

function blankTotals() {
  const byAgent = {};
  for (const id of IDS) byAgent[id] = { tokens: 0, cost: 0, requests: 0, breakdown: blankBreakdown() };
  return { tokens: 0, cost: 0, requests: 0, breakdown: blankBreakdown(), byAgent };
}

const state = {
  session:       blankTotals(),
  today:         blankTotals(),
  todayDate:     todayStr(),
  slots:         {},     // today in quarter hours, see addToSlot()
  slotsFrom:     null,   // set when the first part of today has no slots
  inFlight:      null,   // { agent, model, estTokens } while a turn streams
  lastReconcile: null,   // { agent, sign, delta, official, ts }
  rateWindow:    [],     // [{ t, tokens }] finalized turns, for tokens per minute
};

/* ---------- persistence ---------- */

function dayFile(d) { return path.join(DATA_DIR, 'usage-' + (d || state.todayDate) + '.json'); }

function loadToday() {
  try {
    const j = JSON.parse(fs.readFileSync(dayFile(), 'utf8'));
    if (j && j.totals && j.date === state.todayDate) {
      const t = blankTotals();
      t.tokens   = amount(j.totals.tokens);
      t.cost     = amount(j.totals.cost);
      t.requests = amount(j.totals.requests);
      t.breakdown = readBreakdown(j.totals.breakdown);
      // Only agents still named in the config are carried forward, so renaming
      // one does not resurrect a ghost series on the chart.
      for (const id of IDS) {
        const a = j.totals.byAgent && j.totals.byAgent[id];
        if (a) {
          t.byAgent[id] = {
            tokens: amount(a.tokens), cost: amount(a.cost), requests: amount(a.requests),
            breakdown: readBreakdown(a.breakdown),
          };
        }
      }
      state.today = t;
      state.slots = readSlots(j.slots);
      // Saved by a version without slots. What came before now cannot be placed.
      if (typeof j.slotsFrom === 'string') state.slotsFrom = j.slotsFrom;
      else if (!j.slots && t.tokens) state.slotsFrom = slotKey(Date.now());
    }
  } catch (e) { /* no file yet, start fresh */ }
}

function persist() {
  try {
    fs.writeFileSync(dayFile(),
      JSON.stringify({
        date: state.todayDate, totals: state.today,
        slots: state.slots, slotsFrom: state.slotsFrom || undefined, updated: Date.now(),
      }, null, 2));
  } catch (e) { console.error('[meter] persist failed: ' + e.message); }
}

function rollIfNewDay() {
  const d = todayStr();
  if (d === state.todayDate) return;
  // Midnight. Write out the day that just ended before switching files, or
  // anything counted since the last ten second save would be lost. The live
  // screen is a today screen, so both counters then go back to zero.
  persist();
  state.todayDate     = d;
  state.today         = blankTotals();
  state.session       = blankTotals();
  state.slots         = {};
  state.slotsFrom     = null;
  state.rateWindow    = [];
  state.inFlight      = null;
  state.lastReconcile = null;
  histCache = { ts: 0, days: null };
  persist();
  console.log('[meter] ' + new Date().toISOString() + ' day rolled to ' + d + ', counters zeroed');
  try { broadcast('dayroll', meterState()); } catch (e) { /* no clients yet */ }
}

/* ---------- daily history ---------- */

let histCache = { ts: 0, days: null };

function dayRow(date, t) {
  const byAgent = {};
  for (const id of IDS) {
    const a = t && t.byAgent && t.byAgent[id];
    byAgent[id] = { tokens: amount(a && a.tokens), cost: amount(a && a.cost) };
  }
  return {
    date,
    tokens:    amount(t && t.tokens),
    cost:      amount(t && t.cost),
    requests:  amount(t && t.requests),
    breakdown: (t && t.breakdown) ? readBreakdown(t.breakdown) : null,
    byAgent,
  };
}

// A scan of the day files only. Today is layered on live afterwards, so the
// cache never makes the current day look stale.
function scanHistoryFiles() {
  if (histCache.days && Date.now() - histCache.ts < 20000) return histCache.days;
  const out = [];
  let files = [];
  try { files = fs.readdirSync(DATA_DIR); } catch (e) { files = []; }
  for (const f of files) {
    const m = /^usage-(\d{4}-\d{2}-\d{2})\.json$/.exec(f);
    if (!m) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8'));
      out.push(dayRow(m[1], j && j.totals));
    } catch (e) { /* skip an unreadable or half written file */ }
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  histCache = { ts: Date.now(), days: out };
  return out;
}

function history(limitDays) {
  const days = scanHistoryFiles().slice();
  const live = dayRow(state.todayDate, state.today);
  const i = days.findIndex((d) => d.date === state.todayDate);
  if (i >= 0) days[i] = live; else days.push(live);
  days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const n = Number(limitDays);
  const windowed = (Number.isFinite(n) && n > 0) ? days.slice(-Math.floor(n)) : days;

  const sum = (arr, k) => arr.reduce((s, d) => s + d[k], 0);
  const active = windowed.filter((d) => d.tokens > 0);
  let peak = null;
  for (const d of windowed) if (!peak || d.tokens > peak.tokens) peak = d;

  const byAgent = {};
  for (const id of IDS) byAgent[id] = windowed.reduce((s, d) => s + d.byAgent[id].tokens, 0);

  const idx = days.findIndex((d) => d.date === state.todayDate);
  const yesterday = idx > 0 ? days[idx - 1] : null;

  return {
    todayDate: state.todayDate,
    days: windowed,
    totalDays: days.length,
    firstDate: days.length ? days[0].date : null,
    summary: {
      tokens:     sum(windowed, 'tokens'),
      cost:       sum(windowed, 'cost'),
      requests:   sum(windowed, 'requests'),
      byAgent,
      avgPerDay:  windowed.length ? sum(windowed, 'tokens') / windowed.length : 0,
      avgActive:  active.length ? sum(active, 'tokens') / active.length : 0,
      activeDays: active.length,
      peak,
    },
    today: dayRow(state.todayDate, state.today),
    yesterday,
  };
}

/* ---------- the day in quarter hours ---------- */

// A day total cannot say how much of it was there by noon. So each day also
// keeps what was counted in every quarter hour, under its UTC start time:
// { "09:15": { tokens, cost: { <agent id>: dollars } } }. Quiet ones are left out.
const SLOT = 15 * MINUTE;

function slotKey(ms) { return new Date(Math.floor(ms / SLOT) * SLOT).toISOString().slice(11, 16); }

function addToSlot(tag, tokens, cost) {
  const k = slotKey(Date.now());
  const s = state.slots[k] || (state.slots[k] = { tokens: 0, cost: {} });
  s.tokens += tokens;
  s.cost[tag] = (s.cost[tag] || 0) + cost;
}

function readSlots(saved) {
  const out = {};
  for (const k of Object.keys(saved || {})) {
    if (!/^\d\d:\d\d$/.test(k) || !saved[k]) continue;
    const cost = {};
    for (const id of IDS) if (saved[k].cost && amount(saved[k].cost[id])) cost[id] = amount(saved[k].cost[id]);
    out[k] = { tokens: amount(saved[k].tokens), cost };
  }
  return out;
}

// A finished day, or null if it was never saved or has no slots.
function readPastDay(date) {
  try {
    const j = JSON.parse(fs.readFileSync(dayFile(date), 'utf8'));
    if (!j.slots) return null;
    return { tokens: amount(j.totals.tokens), slots: readSlots(j.slots), from: j.slotsFrom || null };
  } catch (e) { return null; }
}

let yesterdayCache = { date: null, day: null };

// What yesterday had reached at this time of day, or null if nobody knows.
// Counted back from the full total, so a day that got its slots halfway through
// can still answer for the rest of it.
function yesterdaySoFar() {
  const date = isoDay(Date.parse(state.todayDate) - DAY);
  if (yesterdayCache.date !== date) yesterdayCache = { date, day: readPastDay(date) };
  const y = yesterdayCache.day;
  const now = Date.now(), key = slotKey(now);
  if (!y || (y.from && key <= y.from)) return null;
  let later = 0;
  for (const k of Object.keys(y.slots)) {
    if (k > key) later += y.slots[k].tokens;
    else if (k === key) later += y.slots[k].tokens * (1 - (now % SLOT) / SLOT);
  }
  return { date, tokens: Math.max(0, Math.round(y.tokens - later)) };
}

/* ---------- pace and forecast ---------- */

const PACE_DAYS = 7;

// Dollars per day over the last week including today so far, and where the
// month is heading at that pace. No pace until one earlier day exists.
function spending() {
  const now = Date.now(), midnight = Date.parse(state.todayDate);
  const past = scanHistoryFiles().filter((d) => d.date < state.todayDate);
  const costSince = (date) => past.reduce((s, d) => s + (d.date >= date ? d.cost : 0), state.today.cost);

  // A day without a file was a day without spending, so it counts as zero.
  const fullDays = past.length ? Math.min(PACE_DAYS, Math.round((midnight - Date.parse(past[0].date)) / DAY)) : 0;
  const perDay = fullDays
    ? costSince(isoDay(midnight - fullDays * DAY)) / (fullDays + (now - midnight) / DAY)
    : null;

  const month = state.todayDate.slice(0, 7);
  const cost = costSince(month + '-01');
  const monthEnd = Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 1);
  return { perDay, month: { month, cost, forecast: perDay === null ? null : cost + perDay * (monthEnd - now) / DAY } };
}

// How long the balance lasts at that pace. Prices are in dollars, so a balance
// in another currency gets no answer rather than a wrong one.
function daysLeft(bal, perDay) {
  if (!perDay || bal.balanceUsd === null || (bal.currency && bal.currency !== 'USD')) return null;
  return Math.max(0, bal.balanceUsd) / perDay;
}

/* ---------- alerts, optional ---------- */

const ALERT_FILE = path.join(DATA_DIR, 'alerts.json');
const BURST_DAYS = 14;        // how far back "normal" looks
const BURST_MIN_HOURS = 10;   // busy hours needed before anything can be unusual

let alertLog = {};            // { <rule>: { on, at } }, saved so a restart does not repeat one
let recentCosts = [];         // [{ t, tag, cost }] of the last hour
let normalCache = { date: null, byAgent: {} };

function dollars(n) { return '$' + n.toFixed(2); }

// Plain text by default, which is what ntfy takes. With a "body" in the config,
// that is sent as JSON instead, with {message} filled in.
function sendAlert(message) {
  const A = CFG.alerts;
  const fill = (v) => {
    if (typeof v === 'string') return v.split('{message}').join(message);
    if (Array.isArray(v)) return v.map(fill);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]));
    return v;
  };
  const body = A.body ? JSON.stringify(fill(A.body)) : message;
  const headers = A.body ? { 'content-type': 'application/json' } : { 'content-type': 'text/plain; charset=utf-8', 'title': 'Token Meter' };
  headers['content-length'] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    const r = (A.url.protocol === 'https:' ? https : http).request(A.url, { method: 'POST', headers }, (resp) => {
      resp.resume();
      if (resp.statusCode >= 200 && resp.statusCode < 300) resolve();
      else reject(new Error('the service answered ' + resp.statusCode));
    });
    r.on('error', reject);
    r.setTimeout(10000, () => r.destroy(new Error('timed out')));
    r.end(body);
  });
}

// One message when a rule starts to apply, then silence until it has stopped
// applying and `gap` has passed. A failed send is tried again after 5 minutes.
async function raise(rule, applies, gap, message) {
  const a = alertLog[rule] || (alertLog[rule] = { on: false, at: 0 });
  const now = Date.now();
  if (!applies) {
    if (a.on) { a.on = false; saveAlertLog(); }
    return;
  }
  if (a.on || now - a.at < gap || now - (a.triedAt || 0) < 5 * MINUTE) return;
  a.triedAt = now;
  try {
    await sendAlert(message);
    a.on = true; a.at = now;
    saveAlertLog();
    console.log('[meter] ' + new Date().toISOString() + ' alert sent: ' + message);
  } catch (e) { console.error('[meter] alert not sent, ' + (e.code || e.message) + '. It said: ' + message); }
}

function saveAlertLog() {
  const out = {};
  for (const k of Object.keys(alertLog)) out[k] = { on: alertLog[k].on, at: alertLog[k].at };
  try { fs.writeFileSync(ALERT_FILE, JSON.stringify(out, null, 2)); }
  catch (e) { console.error('[meter] could not save alerts.json: ' + e.message); }
}

function loadAlertLog() {
  try {
    const j = JSON.parse(fs.readFileSync(ALERT_FILE, 'utf8'));
    for (const k of Object.keys(j)) alertLog[k] = { on: j[k].on === true, at: amount(j[k].at) };
  } catch (e) { /* none sent yet */ }
}

// What an agent normally costs in an hour in which it works: the middle one of
// its busy hours over the last two weeks. Null while there are too few.
function normalHour(id) {
  if (normalCache.date !== state.todayDate) {
    const hours = {};
    for (const a of IDS) hours[a] = {};
    for (let i = 1; i <= BURST_DAYS; i++) {
      const date = isoDay(Date.parse(state.todayDate) - i * DAY);
      const day = readPastDay(date);
      if (!day) continue;
      for (const k of Object.keys(day.slots)) {
        for (const a of Object.keys(day.slots[k].cost)) {
          const h = date + k.slice(0, 2);
          hours[a][h] = (hours[a][h] || 0) + day.slots[k].cost[a];
        }
      }
    }
    const byAgent = {};
    for (const a of IDS) {
      const costs = Object.values(hours[a]).sort((x, y) => x - y);
      byAgent[a] = costs.length >= BURST_MIN_HOURS ? costs[Math.floor(costs.length / 2)] : null;
    }
    normalCache = { date: state.todayDate, byAgent };
  }
  return normalCache.byAgent[id];
}

function checkBursts() {
  const A = CFG.alerts;
  if (!A || !A.burst) return;
  recentCosts = recentCosts.filter((e) => e.t > Date.now() - HOUR);
  for (const a of AGENTS) {
    const normal = normalHour(a.id);
    const cost = recentCosts.reduce((s, e) => s + (e.tag === a.id ? e.cost : 0), 0);
    raise('burst:' + a.id, normal !== null && cost >= A.burstMin && cost > normal * A.burst, 6 * HOUR,
      a.label + ' spent ' + dollars(cost) + ' in the last hour. A normal busy hour is ' + dollars(normal || 0) + '.');
  }
}

async function checkBalance() {
  const A = CFG.alerts;
  if (!A || !(A.daysLeft || A.balanceBelow)) return;
  const bal = await getBalance();
  if (bal.balanceUsd === null) return;               // unknown is not low
  const perDay = spending().perDay;
  const days = daysLeft(bal, perDay);
  const low = (A.balanceBelow && bal.balanceUsd < A.balanceBelow) || (A.daysLeft && days !== null && days < A.daysLeft);
  await raise('balance', !!low, DAY, 'Your balance is down to ' + bal.balanceUsd.toFixed(2) + ' ' + (bal.currency || 'USD') + '.' +
    (days === null ? '' : ' That is ' + (days < 1 ? 'less than a day' : 'about ' + days.toFixed(1) + ' days') + ' at ' + dollars(perDay) + ' a day.'));
}

/* ---------- SSE fan out ---------- */

const clients = new Set();

function broadcast(event, data) {
  const payload = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
  for (const res of clients) { try { res.write(payload); } catch (e) { clients.delete(res); } }
}

/* ---------- token accounting ---------- */

function addUsage(tag, usage, model, when) {
  const prompt     = amount(usage.prompt_tokens);
  const completion = amount(usage.completion_tokens);
  const total      = amount(usage.total_tokens) || (prompt + completion);
  // Providers report cached prompt tokens under two different names.
  let cacheHit = usage.prompt_cache_hit_tokens;
  if (cacheHit == null && usage.prompt_tokens_details) cacheHit = usage.prompt_tokens_details.cached_tokens;
  cacheHit = Math.min(amount(cacheHit), prompt);
  const inputMiss = Math.max(0, prompt - cacheHit);
  const priced = priceFor(model, when || new Date());
  const hitCost  = cacheHit   * priced.rate.hit;
  const missCost = inputMiss  * priced.rate.miss;
  const outCost  = completion * priced.rate.out;
  const cost = hitCost + missCost + outCost;

  // A reply that finishes after midnight belongs to the new day.
  rollIfNewDay();

  function addBreakdown(bucket) {
    if (!bucket.breakdown) bucket.breakdown = blankBreakdown();
    const b = bucket.breakdown;
    b.cacheHit += cacheHit; b.cacheMiss += inputMiss; b.output += completion;
    b.cacheHitCost += hitCost; b.cacheMissCost += missCost; b.outputCost += outCost;
    b.requests += 1; b.tokens += total;
  }
  for (const bucket of [state.session, state.today]) {
    bucket.tokens += total; bucket.cost += cost; bucket.requests += 1;
    addBreakdown(bucket);
    const a = bucket.byAgent[tag];
    if (a) { a.tokens += total; a.cost += cost; a.requests += 1; addBreakdown(a); }
  }
  addToSlot(tag, total, cost);
  state.rateWindow.push({ t: Date.now(), tokens: total });
  if (CFG.alerts) { recentCosts.push({ t: Date.now(), tag, cost }); checkBursts(); }
  return { prompt, completion, total, cacheHit, cost, band: priced.band, pricedAs: priced.pricedAs };
}

function tokensPerMin() {
  const cut = Date.now() - 60000;
  state.rateWindow = state.rateWindow.filter((e) => e.t >= cut);
  return state.rateWindow.reduce((s, e) => s + e.tokens, 0);
}

/* ---------- SSE stream parsing, one data line at a time ---------- */

function parseSSELine(line, turn) {
  if (!line || line[0] === ':') return;              // comment or keepalive
  if (line.slice(0, 5) !== 'data:') return;
  const data = line.slice(5).trim();
  if (!data || data === '[DONE]') return;
  let obj;
  try { obj = JSON.parse(data); } catch (e) { return; }
  if (!obj || typeof obj !== 'object') return;

  if (obj.usage) turn.usage = obj.usage;             // the final usage chunk

  const ch = obj.choices && obj.choices[0];
  if (ch && ch.finish_reason) turn.finished = true;  // the text is complete, only usage is left
  if (ch && ch.delta) {
    const d = ch.delta;
    let add = '';
    if (typeof d.content === 'string')           add += d.content;
    if (typeof d.reasoning_content === 'string') add += d.reasoning_content;
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        if (tc && tc.function && typeof tc.function.arguments === 'string') add += tc.function.arguments;
      }
    }
    if (add) {
      turn.estChars += add.length;
      turn.estTokens = Math.round(turn.estChars * EST_PER_CHAR);
      if (state.inFlight) state.inFlight.estTokens = turn.estTokens;
      broadcast('tick', { agent: turn.tag, estTokens: turn.estTokens, model: turn.model });
    }
  }
}

function finalizeStream(turn) {
  if (turn.done) return;
  turn.done = true;
  state.inFlight = null;
  if (turn.usage) {
    const u = addUsage(turn.tag, turn.usage, turn.model, turn.startedAt);
    const diff = u.completion - turn.estTokens;
    const sign = diff > 0 ? '+' : (diff < 0 ? '-' : '0');
    state.lastReconcile = { agent: turn.tag, sign, delta: Math.abs(diff), official: u, ts: Date.now() };
    broadcast('reconcile', {
      agent: turn.tag, sign, delta: Math.abs(diff), official: u,
      session: state.session, today: state.today, tokensPerMin: tokensPerMin(),
    });
    persist();
    log(turn.tag, turn.model, u, diff);
  } else {
    // The stream finished without a usage chunk, so include_usage was absent or
    // the provider stripped it. Clear the live estimate rather than leaving it
    // stuck on the screen. The same goes for a reply the client stopped: the
    // provider never says what it used, and an estimate is not stored as fact.
    broadcast('reconcile', {
      agent: turn.tag, sign: '0', delta: 0, official: null,
      session: state.session, today: state.today, tokensPerMin: tokensPerMin(),
    });
  }
}

function finalizeNonStream(tag, model, bodyBuf, startedAt) {
  let usage = null;
  try { usage = JSON.parse(bodyBuf.toString('utf8')).usage; } catch (e) { /* not JSON */ }
  if (!usage) return;
  const u = addUsage(tag, usage, model, startedAt);
  state.lastReconcile = { agent: tag, sign: '+', delta: u.completion, official: u, ts: Date.now() };
  broadcast('reconcile', {
    agent: tag, sign: '+', delta: u.completion, official: u, synthetic: true,
    session: state.session, today: state.today, tokensPerMin: tokensPerMin(),
  });
  persist();
  log(tag, model, u, null);
}

function logStopped(turn) {
  console.log('[meter] ' + new Date().toISOString() + ' ' + turn.tag + ' ' + (turn.model || '?') +
    ' stopped by the client, not counted' + (turn.estTokens ? ', about ' + turn.estTokens + ' output tokens had arrived' : ''));
}

function log(tag, model, u, diff) {
  const d = diff == null ? '' : ' diff=' + (diff >= 0 ? '+' : '') + diff;
  console.log('[meter] ' + new Date().toISOString() + ' ' + tag + ' ' + (model || '?') +
    ' prompt=' + u.prompt + ' completion=' + u.completion + ' total=' + u.total +
    ' cacheHit=' + u.cacheHit + ' rate=' + (u.pricedAs || 'default') + '/' + (u.band || 'flat') +
    ' $' + u.cost.toFixed(6) + d);
}

/* ---------- who may ask ---------- */

// There is no password, so the browser is the way in for an outsider: a page
// the user happens to open can send requests to this machine. Two checks close
// that door. Programs such as curl or an agent send no Origin and are not
// affected by the second one.

// Names an outsider cannot register and point at this machine.
const LOCAL_NAME = /^[^.]+$|\.(localhost|local|lan|internal|home\.arpa|ts\.net)$/;

// Is this the name of a local machine? A public name means a website has
// pointed its own domain at this machine to get around the browser's rules.
function hostAllowed(host) {
  const h = plainHost(host);
  if (!h) return false;
  return h[0] === '[' || /^[\d.]+$/.test(h) || LOCAL_NAME.test(h) || CFG.allowHosts.has(h);
}

// Did a page from somewhere else send this? A browser names the page it came
// from in Origin, "null" if it will not say.
function fromOtherSite(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return false;
  try { return new URL(origin).host !== new URL('http://' + req.headers.host).host; } catch (e) { return true; }
}

function refuse(res, why) {
  json(res, 403, { error: { message: 'token meter refused this: ' + why } });
}

// Answers the request and returns true if it must not go any further.
function blocked(req, res) {
  const host = req.headers.host;
  if (host && !hostAllowed(host)) {
    refuse(res, 'it does not answer to the name "' + host + '". If that name is yours, add it to allowHosts in meter.config.json.');
    return true;
  }
  return false;
}

// A public website may only reach the provider through here the way the
// provider allows: with a key, or as JSON, which makes the browser ask first.
function blindPost(req) {
  if (req.method !== 'POST' || !fromOtherSite(req) || req.headers.authorization) return false;
  if (/^application\/json\b/i.test(req.headers['content-type'] || '')) return false;
  try { return !hostAllowed(new URL(req.headers.origin).host); } catch (e) { return true; }
}

/* ---------- proxy ---------- */

// The upstream URL may carry a prefix, for example /v1. Some clients append
// that prefix themselves and some do not, so accept both rather than sending
// /v1/v1/chat/completions upstream.
function upstreamPath(reqUrl) {
  if (!UP.prefix) return reqUrl;
  if (reqUrl === UP.prefix || reqUrl.indexOf(UP.prefix + '/') === 0) return reqUrl;
  return UP.prefix + reqUrl;
}

function handleProxy(tag, req, res) {
  if (blindPost(req)) return refuse(res, 'a website sent it.');
  let chunks = [], size = 0;
  req.on('data', (c) => {
    if (!chunks) return;                             // already refused, drop the rest
    size += c.length;
    if (size <= CFG.maxRequestBytes) { chunks.push(c); return; }
    chunks = null;
    res.setHeader('connection', 'close');
    json(res, 413, { error: { message: 'token meter: the request is larger than maxRequestMB (' + CFG.maxRequestMB + ')' } });
  });
  req.on('end', () => { if (chunks) forward(tag, req, res, Buffer.concat(chunks)); });
  req.on('error', () => { try { res.destroy(); } catch (e) {} });
}

function forward(tag, req, res, body) {
  rollIfNewDay();
  const reqStart = new Date();   // the price band is set by when it was asked, not when it was answered
  const pathOnly = req.url.split('?')[0];
  const isChat = req.method === 'POST' && /\/chat\/completions\/?$/.test(pathOnly);
  let streaming = false, model = null;

  if (isChat && body.length) {
    try {
      const j = JSON.parse(body.toString('utf8'));
      // It ends up in the log and on the screen, so no line breaks or control codes.
      if (typeof j.model === 'string') model = j.model.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '?').slice(0, 120) || null;
      streaming = j.stream === true;
      if (streaming) {
        j.stream_options = Object.assign({}, j.stream_options, { include_usage: true });
        body = Buffer.from(JSON.stringify(j));
      }
    } catch (e) { /* unparseable, forward it untouched */ }
  }

  const headers = Object.assign({}, req.headers);
  delete headers['content-length'];
  headers['host'] = UP.hostname + (UP.port === 443 || UP.port === 80 ? '' : ':' + UP.port);
  if (isChat) headers['accept-encoding'] = 'identity';   // keep SSE and JSON parseable
  if (body.length) headers['content-length'] = Buffer.byteLength(body);

  const turn = { tag, model, startedAt: reqStart, estChars: 0, estTokens: 0, done: false, finished: false, stopped: false };

  const driver = UP.protocol === 'https:' ? https : http;
  const ureq = driver.request({
    hostname: UP.hostname,
    port:     UP.port,
    path:     upstreamPath(req.url),
    method:   req.method,
    headers,
  }, (ures) => {
    const outHeaders = Object.assign({}, ures.headers);
    delete outHeaders['content-length'];
    delete outHeaders['transfer-encoding'];
    delete outHeaders['connection'];
    res.writeHead(ures.statusCode || 502, outHeaders);

    const ct = ures.headers['content-type'] || '';
    if (isChat && streaming && /event-stream/.test(ct)) {
      state.inFlight = { agent: tag, model, estTokens: 0 };
      let buf = '';
      ures.on('data', (chunk) => {
        res.write(chunk);
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          parseSSELine(buf.slice(0, idx).trim(), turn);
          buf = buf.slice(idx + 1);
        }
      });
      ures.on('end',   () => { if (buf) parseSSELine(buf.trim(), turn); res.end(); finalizeStream(turn); });
      ures.on('error', () => { try { res.end(); } catch (e) {} finalizeStream(turn); });
    } else if (isChat) {
      const out = [];
      ures.on('data',  (c) => { res.write(c); out.push(c); });
      ures.on('end',   () => { res.end(); finalizeNonStream(tag, model, Buffer.concat(out), reqStart); });
      ures.on('error', () => { try { res.end(); } catch (e) {} });
    } else {
      ures.on('error', () => res.destroy());
      ures.pipe(res);
    }
  });

  ureq.on('error', (e) => {
    if (turn.stopped) return;                        // we hung up ourselves, see below
    console.error('[meter] upstream error: ' + e.message);
    try { res.writeHead(502, { 'content-type': 'application/json' }); } catch (_) {}
    try { res.end(JSON.stringify({ error: { message: 'token meter upstream error: ' + e.message } })); } catch (_) {}
  });

  // The client hung up, for example because the user pressed stop. Hang up on
  // the provider too, or it keeps writing a reply nobody reads and bills for it.
  // If the text was already complete, wait a moment for the usage that follows.
  res.on('close', () => {
    if (res.writableFinished) return;
    const hangUp = () => {
      turn.stopped = true;
      if (isChat && !turn.done && !turn.usage) logStopped(turn);
      ureq.destroy();
    };
    if (turn.finished && !turn.done) setTimeout(() => { if (!turn.done) hangUp(); }, 5000).unref();
    else hangUp();
  });

  if (body.length) ureq.write(body);
  ureq.end();
}

/* ---------- account balance, optional ---------- */

let balCache = { ts: 0, data: null };

function upstreamGet(reqPath, key) {
  return new Promise((resolve, reject) => {
    const driver = UP.protocol === 'https:' ? https : http;
    const r = driver.request({
      hostname: UP.hostname, port: UP.port, path: upstreamPath(reqPath), method: 'GET',
      headers: { 'authorization': 'Bearer ' + key, 'accept': 'application/json' },
    }, (resp) => {
      let b = '';
      resp.on('data', (c) => { b += c; });
      resp.on('end', () => resolve(b));
    });
    r.on('error', reject);
    r.setTimeout(6000, () => r.destroy(new Error('balance request timed out')));
    r.end();
  });
}

async function getBalance() {
  if (!CFG.balance || !CFG.balance.path) return { balanceUsd: null };
  if (balCache.data && Date.now() - balCache.ts < 60000) return balCache.data;
  const key = process.env[CFG.balance.apiKeyEnv || 'TOKEN_METER_API_KEY'];
  if (!key) return { balanceUsd: null, reason: 'no api key in the environment' };

  let parsed = null;
  try { parsed = JSON.parse(await upstreamGet(CFG.balance.path, key)); }
  catch (e) { return { balanceUsd: null, reason: e.message }; }

  // Providers do not agree on a balance shape, so try the common ones.
  let balanceUsd = null, currency = null;
  if (parsed && Array.isArray(parsed.balance_infos)) {
    const usd = parsed.balance_infos.find((x) => x.currency === 'USD') || parsed.balance_infos[0];
    if (usd) { balanceUsd = parseFloat(usd.total_balance); currency = usd.currency; }
  } else if (parsed && typeof parsed.total_balance !== 'undefined') {
    balanceUsd = parseFloat(parsed.total_balance);
  } else if (parsed && typeof parsed.balance !== 'undefined') {
    balanceUsd = parseFloat(parsed.balance);
  } else if (parsed && parsed.data && typeof parsed.data.total_credits !== 'undefined') {
    // OpenRouter: credits bought minus credits used
    balanceUsd = parseFloat(parsed.data.total_credits) - parseFloat(parsed.data.total_usage || 0);
  }
  if (!Number.isFinite(balanceUsd)) balanceUsd = null;

  const data = { balanceUsd, currency };
  balCache = { ts: Date.now(), data };
  return data;
}

/* ---------- meter endpoints ---------- */

function meterState() {
  // The rate in force right now, in dollars per single token, so anyone
  // looking at the screen can check a cost by hand.
  const now = priceFor('', new Date());
  const { perDay, month } = spending();
  return {
    session:       state.session,
    today:         state.today,
    todayDate:     state.todayDate,
    yesterdaySoFar: yesterdaySoFar(),
    perDay,
    month,
    inFlight:      state.inFlight,
    lastReconcile: state.lastReconcile,
    tokensPerMin:  tokensPerMin(),
    pricing:       { name: CFG.pricing.name, band: now.band, hit: now.rate.hit, miss: now.rate.miss, out: now.rate.out },
  };
}

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function handleReset(req, res) {
  if (fromOtherSite(req)) return refuse(res, 'a reset has to come from the meter\'s own screen.');
  doReset();
  return json(res, 200, { ok: true, state: meterState() });
}

function doReset() {
  // Zero everything but keep today's date, so it does not trigger a day roll.
  state.session       = blankTotals();
  state.today         = blankTotals();
  state.slots         = {};
  state.slotsFrom     = null;
  state.rateWindow    = [];
  state.inFlight      = null;
  state.lastReconcile = null;
  persist();
  histCache = { ts: 0, days: null };     // today's row in history changed too
  broadcast('reset', meterState());      // every connected screen eases to zero together
  console.log('[meter] ' + new Date().toISOString() + ' counters reset to 0');
}

function daysParam(url) {
  const q = url.indexOf('?') >= 0 ? url.slice(url.indexOf('?') + 1) : '';
  const m = /(?:^|&)days=([^&]*)/.exec(q);
  if (m && m[1] !== 'all') return m[1];
  return null;
}

function openStream(req, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-store',
    'connection': 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('event: hello\ndata: ' + JSON.stringify(meterState()) + '\n\n');
  clients.add(res);
  req.on('close', () => clients.delete(res));
}

function meterRouter(req, res) {
  const url = req.url.split('?')[0];
  if (url === '/meter/state')   return json(res, 200, meterState());
  if (url === '/meter/history') { rollIfNewDay(); return json(res, 200, history(daysParam(req.url))); }
  if (url === '/meter/stream')  return openStream(req, res);
  if (url === '/meter/reset' && req.method === 'POST') return handleReset(req, res);
  return json(res, 404, { error: 'not a meter endpoint' });
}

/* ---------- the screen ---------- */

const UI_FILE = path.join(ROOT, 'ui', 'index.html');

function publicConfig() {
  return {
    title: CFG.ui.title,
    pricingName: CFG.pricing.name,
    hasBalance: !!(CFG.balance && CFG.balance.path),
    agents: AGENTS.map((a) => ({ id: a.id, label: a.label, short: a.short, color: a.color })),
  };
}

async function uiRouter(req, res) {
  if (blocked(req, res)) return;
  const url = req.url.split('?')[0];

  if (url === '/' || url === '/index.html') {
    let html;
    try { html = fs.readFileSync(UI_FILE); }
    catch (e) { return json(res, 500, { error: 'ui/index.html is missing' }); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(html);
  }

  if (url === '/api/config') return json(res, 200, publicConfig());

  if (url === '/api/tokens' && req.method === 'GET') {
    rollIfNewDay();
    let bal = { balanceUsd: null };
    try { bal = await getBalance(); } catch (e) { /* the balance is optional */ }
    const s = meterState();
    return json(res, 200, Object.assign(s, { balanceUsd: bal.balanceUsd, daysLeft: daysLeft(bal, s.perDay) }));
  }

  if (url === '/api/tokens/history' && req.method === 'GET') {
    rollIfNewDay();
    return json(res, 200, history(daysParam(req.url)));
  }

  if (url === '/api/tokens/stream' && req.method === 'GET') return openStream(req, res);

  if (url === '/api/tokens/reset' && req.method === 'POST') return handleReset(req, res);

  if (url.indexOf('/meter/') === 0) return meterRouter(req, res);

  return json(res, 404, { error: 'not found' });
}

/* ---------- boot ---------- */

function makeAgentHandler(tag) {
  return (req, res) => {
    if (blocked(req, res)) return;
    if (req.url.split('?')[0].indexOf('/meter/') === 0) return meterRouter(req, res);
    return handleProxy(tag, req, res);
  };
}

function listen(server, port, host, name) {
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.error('[meter] port ' + port + ' is already in use, so ' + name + ' could not start.');
      console.error('[meter] change the port in meter.config.json, or stop whatever is holding it.');
      process.exit(1);
    }
    console.error('[meter] ' + name + ' failed: ' + e.message);
    process.exit(1);
  });
  server.listen(port, host, () => console.log('[meter] ' + name + ' on http://' + host + ':' + port));
}

// An extra address, such as a VPN one, may not exist yet when the meter starts
// at boot. That must not take the whole meter down, so it retries quietly.
function listenExtra(handler, port, host, name) {
  const server = http.createServer(handler);
  server.on('error', (e) => {
    console.error('[meter] ' + name + ' on ' + host + ':' + port + ' not up yet (' + e.code + '), retrying in 30s');
    setTimeout(() => listenExtra(handler, port, host, name), 30000);
  });
  server.listen(port, host, () => console.log('[meter] ' + name + ' on http://' + host + ':' + port));
}

// node meter.js --test-alert sends one message and stops, without opening a port.
if (process.argv.includes('--test-alert')) {
  if (!CFG.alerts) die('there is no "alerts" block in the config.');
  sendAlert('Test from Token Meter. Alerts reach you here.').then(
    () => { console.log('[meter] test alert sent, check your phone.'); process.exit(0); },
    (e) => die('test alert not sent: ' + (e.code || e.message)));
  return;
}

loadToday();
loadAlertLog();

for (const a of AGENTS) {
  for (const host of a.hosts) {
    const name = a.label + ' proxy';
    if (host === '127.0.0.1' || host === 'localhost') listen(http.createServer(makeAgentHandler(a.id)), a.port, host, name);
    else listenExtra(makeAgentHandler(a.id), a.port, host, name);
  }
}
listen(http.createServer((req, res) => {
  uiRouter(req, res).catch((e) => { try { json(res, 500, { error: e.message }); } catch (_) {} });
}), Number(CFG.ui.port), CFG.ui.host, 'screen');

console.log('[meter] upstream is ' + CFG.upstream.url);
if (CFG.ui.host !== '127.0.0.1' && CFG.ui.host !== 'localhost') {
  console.log('[meter] the screen is reachable from other machines and has no password on it.');
  console.log('[meter] keep it on a network you trust.');
}

setInterval(() => { rollIfNewDay(); persist(); }, 10000);
setInterval(() => broadcast('heartbeat',
  { t: Date.now(), tokensPerMin: tokensPerMin(), inFlight: state.inFlight }), 15000);

if (CFG.alerts) {
  console.log('[meter] alerts go to ' + CFG.alerts.url.hostname);
  const check = () => { checkBursts(); checkBalance().catch((e) => console.error('[meter] balance check failed: ' + e.message)); };
  check();
  setInterval(check, 5 * MINUTE);
}

process.on('uncaughtException', (e) => console.error('[meter] uncaught: ' + (e && e.stack ? e.stack : e)));
