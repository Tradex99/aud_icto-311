#!/usr/bin/env node
'use strict';

const STREAM_DURATION_MS = 60000;

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createClient } = require('@supabase/supabase-js');

const asyncLocalStorage = new AsyncLocalStorage();

const DEFAULT_PROXIES = [
  'https://audius-v2.qringgreen.workers.dev',
  'https://audius-v2.qring99.workers.dev',
  'https://audius.henrygreen311.workers.dev',
  'https://audius-v2.henrygreen311.workers.dev',
  'https://audius.qring99.workers.dev',
  'https://audius.qringgreen.workers.dev',
];
const PROXY_URLS = [...new Set(
  (process.env.AUDIUS_PROXY_URLS || DEFAULT_PROXIES.join(','))
    .split(',').map(x => x.trim().replace(/\/+$/, '')).filter(Boolean)
)];
const PROXY_KEY = process.env.AUDIUS_PROXY_KEY || '';
{
  const realFetch = globalThis.fetch;
  const CONNECT_ERRS = new Set(['ETIMEDOUT', 'ENETUNREACH', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
  const RETRY_STATUS = new Set([502, 503, 504]);
  const downUntil = new Map();
  const warned = new Set();
  const ATTEMPTS = Number(process.env.PROXY_ATTEMPTS || 6);
  const STATUS_ATTEMPTS = Number(process.env.PROXY_STATUS_ATTEMPTS || 3);
  const sleepMs = ms => new Promise(r => setTimeout(r, ms));

  const pick = avoid => {
    const now = Date.now();
    const up = PROXY_URLS.filter(u => (downUntil.get(u) || 0) <= now);
    let pool = up.length ? up : PROXY_URLS;
    if (avoid && pool.length > 1) pool = pool.filter(u => u !== avoid);
    return pool[Math.floor(Math.random() * pool.length)];
  };

  if (!global.__AUDIUS_PROXY_LOGGED) {
    console.log(`[*] Route: Cloudflare proxy (${PROXY_URLS.length})`);
    global.__AUDIUS_PROXY_LOGGED = true;
  }
  globalThis.fetch = async (input, init) => {
    const isReq = typeof input === 'object' && input !== null && 'url' in input;
    let url;
    try { url = new URL(isReq ? input.url : String(input)); } catch (_) { return realFetch(input, init); }
    if (url.hostname !== 'api.audius.co') return realFetch(input, init);

    const headers = new Headers((init && init.headers) || (isReq ? input.headers : undefined));
    if (PROXY_KEY) headers.set('x-proxy-key', PROXY_KEY);
    let lastErr;
    let lastProxy = null;
    let statusTries = 0;

    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const assigned = asyncLocalStorage.getStore()?.proxy;
      const isAssignedHealthy = assigned && (downUntil.get(assigned) || 0) <= Date.now();

      const proxy = (isAssignedHealthy && assigned !== lastProxy) ? assigned : pick(lastProxy);
      lastProxy = proxy;

      const target = proxy + url.pathname + url.search;
      let res;
      try {
        res = isReq && !init
          ? await realFetch(new Request(target, input.clone()), { headers })
          : await realFetch(target, { ...init, headers });
      } catch (e) {
        const code = e && ((e.cause && e.cause.code) || e.code);
        if (!CONNECT_ERRS.has(code)) throw e;
        lastErr = e;
        downUntil.set(proxy, Date.now() + 20000);
        if (!warned.has(proxy)) { warned.add(proxy); console.log(`[!] Proxy ${new URL(proxy).host} unreachable; using another.`); }
        await sleepMs(300 * attempt);
        continue;
      }
      if (RETRY_STATUS.has(res.status) && ++statusTries < STATUS_ATTEMPTS) {
        try { if (res.body) await res.body.cancel(); } catch (_) {}
        await sleepMs(500 * statusTries);
        continue;
      }
      return res;
    }
    throw lastErr;
  };
}

const log = console.log.bind(console);
let VERBOSE = /^(1|true|yes)$/i.test(process.env.VERBOSE || '') || process.argv.includes('--verbose') || process.argv.includes('-v');
let lastBgLog = 0;
process.on('unhandledRejection', e => {
  if (Date.now() - lastBgLog < 30000) return;
  lastBgLog = Date.now();
  const c = e && e.cause && e.cause.code;
  log(`[!] Background network error${c ? ` (${c})` : ''}; continuing.`);
});
for (const level of ['log', 'info', 'debug', 'warn']) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    if (typeof args[0] === 'string' && args[0].startsWith('[audius-sdk]')) return;
    orig(...args);
  };
}

let sdkPkg;
try {
  sdkPkg = require('@audius/sdk');
} catch (e) {
  console.error('[!] Failed to require @audius/sdk:', e.message);
  process.exit(1);
}
let sdkFactory;
if (typeof sdkPkg === 'function') sdkFactory = sdkPkg;
else if (typeof sdkPkg.sdk === 'function') sdkFactory = sdkPkg.sdk;
else if (typeof sdkPkg.default === 'function') sdkFactory = sdkPkg.default;
else if (sdkPkg.default && typeof sdkPkg.default.sdk === 'function') sdkFactory = sdkPkg.default.sdk;
else sdkFactory = Object.values(sdkPkg).find(v => typeof v === 'function' && v.name.toLowerCase().includes('sdk'));
if (!sdkFactory) {
  console.error('[!] Could not find SDK factory function in @audius/sdk exports.');
  process.exit(1);
}

const ROOT_DIR = path.resolve(__dirname, '..');
const DB_FILE = path.join(ROOT_DIR, 'db.txt');
const STATE_FILE = path.join(ROOT_DIR, '.audius_stream_state.json');
const TARGET_ADDRESS = 'qringgreen@gmail.com';

// Custom runs (from tastemaker handle= + stream=) use run numbers 100..199 so they
// never collide with scheduled daily runs 1..99.
const CUSTOM_RUN_START = 100;
const CUSTOM_RUN_END = 200;

const CFG = {
  timezone: process.env.RESET_TIMEZONE || 'America/Los_Angeles',
  resetHour: Number(process.env.RESET_HOUR ?? 12),
  dayTimezone: process.env.DAY_TIMEZONE || 'Africa/Lagos',
  dailyPerTrack: Number(process.env.DAILY_STREAMS_PER_TRACK || 10000),
  maxStreamsPerRun: Number(process.env.MAX_STREAMS_PER_RUN || process.env.MAX_STREAMS_PER_RUN_TODAY || 100),
  streamDurationMs: Number(process.env.STREAM_DURATION_MS || STREAM_DURATION_MS),
  streamDelayMs: Number(process.env.STREAM_DELAY_MS || 100),
  lockTtlMs: Number(process.env.LOCK_TTL_MINUTES || 120) * 60000,
  lockStaleMs: Number(process.env.LOCK_STALE_SECONDS || 120) * 1000,
  retries: Number(process.env.RETRY_ATTEMPTS || 3),
  retryBaseMs: Number(process.env.RETRY_BASE_MS || 2000),
  failStopAfter: Number(process.env.FAIL_STOP_AFTER || 30),
  playRetries: Number(process.env.PLAY_RETRIES || 4),
  stallMs: Number(process.env.STREAM_STALL_SECONDS || 15) * 1000,
  bufferMs: Number(process.env.STREAM_BUFFER_SECONDS || 10) * 1000,
  assumedKbps: Number(process.env.STREAM_ASSUMED_KBPS || 320),
  callTimeoutMs: Number(process.env.CALL_TIMEOUT_SECONDS || 30) * 1000,
  maxRunMs: Number(process.env.MAX_RUN_MINUTES || 0) * 60000,
  workerCount: 10,
  workerStaggerMs: Number(process.env.WORKER_STAGGER_MS || 5000),
  workerJitterMs: Number(process.env.WORKER_JITTER_MS || 2000),
  trendingLimit: Number(process.env.TRENDING_LIMIT || 100),
  trendingTopMin: Number(process.env.TRENDING_TOP_MIN || 10),
  trendingTopMax: Number(process.env.TRENDING_TOP_MAX || 20),
  targetRangeMin: Number(process.env.TARGET_RANGE_MIN || 23),
  targetRangeMax: Number(process.env.TARGET_RANGE_MAX || 27),
  // NEW: once a track hits this rank (or better), stop pushing it.
  top10MaxRank: Number(process.env.TOP10_MAX_RANK || 10),
  // Two groups (by up_tracks order): first N = group A (push to top 5-10), the rest = group B (hold at 23-27)
  groupASize: Number(process.env.GROUP_A_SIZE || 5),
  groupATopMin: Number(process.env.GROUP_A_TOP_MIN || 5),
  previousWeekPerRun: Number(process.env.PREVIOUS_WEEK_STREAMS_PER_RUN || 100),
  // Custom (tastemaker stream=) runs: streams per track per batch. A target is worked off in batches of this size.
  batchSize: Math.max(1, Number(process.env.STREAM_BATCH_SIZE || 500)),
};

const TRACK_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const statusOf = e => e && ((e.response && e.response.status) || e.status);
const errMsg = e => `${statusOf(e) ? `HTTP ${statusOf(e)} ` : ''}${(e && e.message) || e}`;

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function isRateLimit(e) {
  return statusOf(e) === 429 || /rate.?limit|too many requests|\b429\b/i.test(String((e && e.message) || e));
}

function isTransient(e) {
  const s = statusOf(e);
  if (s) return s === 408 || s >= 500;
  const msg = String((e && e.message) || e).toLowerCase();
  const code = String((e && (e.code || (e.cause && e.cause.code))) || '').toUpperCase();
  return /ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR/.test(code) ||
    /fetch failed|network|timeout|timed out|socket hang up|temporar|bad gateway|service unavailable|gateway/.test(msg);
}

function classify(e) {
  if (isRateLimit(e)) return 'rate';
  const s = statusOf(e);
  return s && s >= 400 && s < 500 && s !== 408 ? 'permanent' : 'retry';
}

async function withRetry(fn, retryIf = isTransient, tries = CFG.retries) {
  let lastErr;
  for (let i = 1; i <= tries; i++) {
    try { return await fn(); } catch (e) {
      lastErr = e;
      if (i === tries || !retryIf(e)) break;
      await sleep(CFG.retryBaseMs * 2 ** (i - 1));
    }
  }
  throw lastErr;
}

function withTimeout(promise, ms = CFG.callTimeoutMs, what = 'request') {
  let t;
  const timeout = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`timeout: ${what} took longer than ${ms / 1000}s`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function buildContext(now) {
  let parts;
  let dayParts;
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: CFG.timezone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long',
    }).formatToParts(new Date(now.getTime() - CFG.resetHour * 3600000));
    dayParts = new Intl.DateTimeFormat('en-US', {
      timeZone: CFG.dayTimezone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long',
    }).formatToParts(now);
  } catch (e) {
    throw new Error(`Invalid timezone (RESET_TIMEZONE "${CFG.timezone}", DAY_TIMEZONE "${CFG.dayTimezone}"): ${e.message}`);
  }
  const p = {};
  for (const x of parts) p[x.type] = x.value;
  const d = {};
  for (const x of dayParts) d[x.type] = x.value;
  const weekDay = `${p.year}-${p.month}-${p.day}`;
  const dayIndex = ['Friday', 'Saturday', 'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday'].indexOf(p.weekday);
  return { today: `${d.year}-${d.month}-${d.day}`, dayName: d.weekday, dayIndex, weekStart: addDays(weekDay, -dayIndex), tz: CFG.timezone };
}

class LockLostError extends Error {}

function connectSupabase() {
  if (!fs.existsSync(DB_FILE)) throw new Error(`db.txt not found at: ${DB_FILE}`);
  const dbText = fs.readFileSync(DB_FILE, 'utf8');
  const urlMatch = dbText.match(/SUPABASE_URL\s*=\s*["']([^"']+)["']/);
  const keyMatch = dbText.match(/SUPABASE_KEY\s*=\s*["']([^"']+)["']/);
  if (!urlMatch || !keyMatch) throw new Error('Could not read SUPABASE_URL / SUPABASE_KEY from db.txt');
  return createClient(urlMatch[1], keyMatch[1]);
}

async function fetchRows(sb) {
  const out = [];
  const page = 1000;
  for (let from = 0; ; from += page) {
    const data = await withRetry(async () => {
      const { data, error } = await sb.from('audius').select('address, handle, user_id, app_data, stream')
        .order('address', { ascending: true }).range(from, from + page - 1);
      if (error) {
        const e = new Error(/stream/i.test(error.message) && /column|exist|schema/i.test(error.message)
          ? 'audius.stream column is missing - run the SQL migration first.' : error.message);
        e.fatal = true;
        throw e;
      }
      return data || [];
    }, e => !e.fatal);
    out.push(...data);
    if (data.length < page) break;
  }
  if (!out.some(r => r.address === TARGET_ADDRESS)) throw new Error(`row not found in audius table: ${TARGET_ADDRESS}`);
  return out;
}

async function readUpTracks(sb) {
  const { data, error } = await sb.from('audius').select('up_tracks').eq('address', TARGET_ADDRESS).limit(1);
  if (error) throw new Error(`could not read up_tracks: ${error.message}`);
  return data && data[0] ? data[0].up_tracks : null;
}

function collectTracks(upTracks) {
  const days = isObj(upTracks) && Array.isArray(upTracks.days) ? upTracks.days : [];
  const ok = days.filter(d => d && d.status === 'success' && d.track_id != null && typeof d.date === 'string' &&
    TRACK_ID_RE.test(String(d.track_id).trim()));
  if (!ok.length) return [];
  const latest = ok.reduce((m, d) => (d.date > m ? d.date : m), ok[0].date);
  const seen = new Map();
  for (const d of ok) {
    if (d.date !== latest) continue;
    const id = String(d.track_id).trim();
    if (seen.has(id)) continue;
    seen.set(id, {
      id, key: id, address: d.address || null, handle: typeof d.handle === 'string' ? d.handle : null,
      date: latest, cap: CFG.dailyPerTrack,
      maxPerRun: CFG.maxStreamsPerRun || CFG.dailyPerTrack,
    });
  }
  // up_tracks order decides the group: first groupASize = A (top 5-10), the rest = B (23-27)
  return [...seen.values()].map((t, i) => ({ ...t, group: i < CFG.groupASize ? 'A' : 'B' }));
}

function sameWeek(raw, weekStart) {
  if (!isObj(raw)) return false;
  if (raw.week_start === weekStart) return true;
  if (!Array.isArray(raw.runs) || !raw.runs.length) return false;
  const end = addDays(weekStart, 8);
  return raw.runs.every(r => r.date >= weekStart && r.date < end);
}

function normalizeStream(raw, weekStart) {
  if (sameWeek(raw, weekStart) && Array.isArray(raw.runs)) {
    const h = JSON.parse(JSON.stringify(raw));
    h.week_start = weekStart;
    return h;
  }
  const h = { week_start: weekStart, runs: [] };
  if (isObj(raw) && raw.lock) h.lock = raw.lock;
  return h;
}

let HELD_LOCK = null;

async function updateStream(sb, address, weekStart, mutate) {
  let lastErr;
  for (let attempt = 1; attempt <= 8; attempt++) {
    try {
      const { data, error } = await sb.from('audius').select('address, stream').eq('address', address).limit(1);
      if (error) throw new Error(error.message);
      if (!data || !data[0]) throw Object.assign(new Error(`account row not found: ${address}`), { fatal: true });
      const raw = data[0].stream;
      const hist = normalizeStream(raw, weekStart);
      if (address === TARGET_ADDRESS && HELD_LOCK && !(hist.lock && hist.lock.token === HELD_LOCK.token)) {
        throw new LockLostError('batch lock was taken over by another run');
      }
      if (mutate(hist) === false) return hist;
      const prevV = isObj(raw) && Number.isInteger(raw.v) ? raw.v : null;
      hist.v = (prevV || 0) + 1;
      let q = sb.from('audius').update({ stream: hist }).eq('address', address);
      q = prevV === null ? q.is('stream->>v', null) : q.eq('stream->>v', String(prevV));
      const res = await q.select('address, stream');
      if (res.error) throw new Error(res.error.message);
      if (res.data && res.data.length === 1) return normalizeStream(res.data[0].stream, weekStart);
      lastErr = new Error(`update conflict for ${address}`);
      await sleep(100 + Math.random() * 300);
    } catch (e) {
      if (e instanceof LockLostError || e.fatal) throw e;
      lastErr = e;
      await sleep(CFG.retryBaseMs * Math.min(attempt, 3));
    }
  }
  throw lastErr;
}

async function recordStream(sb, weekStart, address, f) {
  const key = String(f.track_id);
  await updateStream(sb, address, weekStart, h => {
    let run = h.runs.find(r => r.date === f.date && r.run_number === f.run_number);
    if (!run) { run = { date: f.date, day: f.day, run_number: f.run_number, tracks: [] }; h.runs.push(run); }
    const entry = run.tracks.find(t => String(t.track_id) === key && t.status === 'success');
    if (entry) {
      entry.count = (entry.count || 1) + 1;
      entry.streamed_at = f.at;
    } else {
      run.tracks.push({ track_id: key, status: 'success', count: 1, streamed_at: f.at });
    }
    return true;
  });
}

let PENDING = [];
function loadPending() {
  try { const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); return Array.isArray(j.pending) ? j.pending : []; } catch (_) { return []; }
}
function savePending() {
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ pending: PENDING }));
  fs.renameSync(tmp, STATE_FILE);
}
async function flushPending(sb, ctx) {
  if (!PENDING.length) return;
  const keep = [];
  for (const p of PENDING) {
    if (!(p.date >= ctx.weekStart && p.date < addDays(ctx.weekStart, 8))) continue;
    try { await recordStream(sb, ctx.weekStart, p.address, p); } catch (_) { keep.push(p); }
  }
  log(`[*] Recovered ${PENDING.length - keep.length}/${PENDING.length} unsaved streams.`);
  PENDING = keep;
  savePending();
}

function lockStaleReason(lock) {
  if (!(Date.parse(lock.expires_at) > Date.now())) return 'it expired';
  const beat = Date.parse(lock.beat || lock.acquired_at);
  if (!Number.isFinite(beat) || Date.now() - beat > CFG.lockStaleMs) return 'its owner stopped responding (cancelled run)';
  if (lock.pid && lock.host === os.hostname()) {
    try { process.kill(lock.pid, 0); } catch (e) { if (e.code !== 'EPERM') return 'its owner process is no longer running'; }
  }
  return null;
}

async function acquireLock(sb, ctx) {
  const token = crypto.randomUUID();
  let blocked = null;
  await updateStream(sb, TARGET_ADDRESS, ctx.weekStart, h => {
    blocked = null;
    if (h.lock && h.lock.token) {
      const why = lockStaleReason(h.lock);
      if (!why) { blocked = h.lock; return false; }
      log('[*] Took over lock from a stopped run.');
    }
    h.lock = {
      token, acquired_at: new Date().toISOString(), beat: new Date().toISOString(),
      expires_at: new Date(Date.now() + CFG.lockTtlMs).toISOString(), pid: process.pid, host: os.hostname(),
    };
    return true;
  });
  if (blocked) { log('[!] Another run is active. Exiting.'); return null; }
  return { token };
}

let LOCK_LOST = null;

function startHeartbeat(sb, ctx) {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy || LOCK_LOST) return;
    busy = true;
    try {
      await updateStream(sb, TARGET_ADDRESS, ctx.weekStart, h => {
        h.lock.beat = new Date().toISOString();
        h.lock.expires_at = new Date(Date.now() + CFG.lockTtlMs).toISOString();
        return true;
      });
    } catch (e) { if (e instanceof LockLostError) LOCK_LOST = e; } finally { busy = false; }
  }, Math.max(5000, CFG.lockStaleMs / 4));
  timer.unref();
  return () => clearInterval(timer);
}

async function releaseLock(sb, ctx, lock) {
  if (!lock) return;
  try {
    await updateStream(sb, TARGET_ADDRESS, ctx.weekStart, h => {
      if (!h.lock || h.lock.token !== lock.token) return false;
      delete h.lock;
      return true;
    });
  } catch (e) {
    console.error(`[!] Could not release lock (it expires on its own): ${e.message}`);
  }
}

const hasCreds = r => !!(r.user_id && r.app_data && r.app_data.api_key && r.app_data.bearer_token);

function makeSdk(acct) {
  return sdkFactory({
    apiKey: acct.app_data.api_key,
    apiSecret: acct.app_data.api_secret,
    bearerToken: acct.app_data.bearer_token,
  });
}

async function getTrackMeta(run, target, sdk) {
  if (!run.meta.has(target.key)) {
    const p = (async () => {
      const res = await withTimeout(
        sdk.tracks.getTrack({ trackId: target.id }),
        CFG.callTimeoutMs,
        'getTrack'
      );
      const d = res && res.data;
      if (!d) throw new Error('track info missing');

      const duration = Number(d.duration);
      const streamUrl = d.stream && d.stream.url;
      if (!streamUrl) throw new Error('track has no stream URL (may be gated)');

      return {
        streamUrl,
        duration: Number.isFinite(duration) && duration > 0 ? duration : 180,
      };
    })();
    run.meta.set(target.key, p);
    p.catch(() => run.meta.delete(target.key));
  }
  return run.meta.get(target.key);
}

function tracksBelowCap(rows, published, ctx) {
  const today = countTracks(rows, ctx);
  return published.filter(p => (today.get(p.key) || 0) < p.cap);
}

function allDoneMsg(n) {
  return `[*] All ${n} tracks reached their daily stream limit. Exiting.`;
}

// Scheduled runs use 1..99. Custom runs (from tastemaker) use 100..199.
function dayState(coord, today) {
  const todays = (coord.batches || []).filter(x => x.date === today && x.run_number < CUSTOM_RUN_START);
  const open = todays.find(x => !x.done);
  if (open) return { runNumber: open.run_number, batch: open };
  return { runNumber: todays.reduce((m, x) => Math.max(m, x.run_number), 0) + 1, batch: null };
}

// First free custom slot for today.
function nextCustomRunNumber(coord, today) {
  for (let n = CUSTOM_RUN_START; n < CUSTOM_RUN_END; n++) {
    const b = (coord.batches || []).find(x => x.date === today && x.run_number === n);
    if (!b || !b.done) return { runNumber: n, batch: b || null };
  }
  return null;
}

function reason(e) {
  if (isRateLimit(e)) return '429';
  const code = statusOf(e);
  if (code) return `HTTP ${code}${e.detail ? ` ${e.detail}` : ''}`;
  const m = String((e && e.message) || e);
  if (/timeout|timed out/i.test(m)) return 'timeout';
  return m.slice(0, 50);
}

async function readChunk(reader, ms) {
  let timer;
  const stall = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`stalled for ${ms / 1000}s`)), ms); });
  try {
    return await Promise.race([reader.read(), stall]);
  } finally {
    clearTimeout(timer);
  }
}

async function playStream(streamUrl, playMs, durationSec) {
  const controller = new AbortController();
  const connectTimer = setTimeout(() => controller.abort(), CFG.callTimeoutMs);
  const overallTimer = setTimeout(() => controller.abort(), playMs + CFG.callTimeoutMs * 2);
  let reader = null;
  let bytes = 0;
  const interrupted = (msg, extra) => Object.assign(new Error(`interrupted: ${msg} after ${Math.round(bytes / 1024)} KB`), { interrupted: true, bytes, ...extra });
  try {
    let res;
    try {
      res = await fetch(streamUrl, {
        headers: { Accept: '*/*' },
        redirect: 'follow',
        signal: controller.signal,
      });
    } catch (e) {
      if (controller.signal.aborted) throw new Error(`timeout: stream request took longer than ${CFG.callTimeoutMs / 1000}s`);
      throw e;
    } finally {
      clearTimeout(connectTimer);
    }

    if (!res.ok) {
      let detail = '';
      try { detail = (await res.text()).replace(/\s+/g, ' ').trim().slice(0, 80); } catch (_) {}
      throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status, detail });
    }
    if (!res.body) throw new Error('empty stream response');

    const length = Number(res.headers.get('content-length')) || 0;
    const rate = length > 0 && durationSec > 0 ? length / durationSec : CFG.assumedKbps * 125;
    const expectedBytes = length || rate * durationSec;
    reader = res.body.getReader();

    let firstAt = 0;
    let ended = false;
    for (;;) {
      const wall = firstAt ? Date.now() - firstAt : 0;
      if (firstAt && wall >= playMs) break;
      let chunk;
      try {
        chunk = await readChunk(reader, firstAt ? CFG.stallMs : CFG.callTimeoutMs);
      } catch (e) {
        const msg = controller.signal.aborted ? `timeout after ${Math.round(playMs / 1000)}s limit` : e.message;
        if (!bytes) throw new Error(`no audio received (${msg})`);
        throw interrupted(msg);
      }
      if (chunk.done) { ended = true; break; }
      if (!chunk.value || !chunk.value.length) continue;
      if (!firstAt) firstAt = Date.now();
      bytes += chunk.value.length;
      const mediaMs = (bytes / rate) * 1000;
      const now = Date.now() - firstAt;
      const ahead = mediaMs - now - CFG.bufferMs;
      if (ahead > 0) await sleep(Math.min(ahead, Math.max(0, playMs - now)));
    }

    if (!bytes) throw new Error('empty stream response');
    const wallMs = Date.now() - firstAt;
    const mediaMs = (bytes / rate) * 1000;
    if (ended) {
      if (bytes < expectedBytes * 0.9) throw interrupted(`stream ended early (${Math.round(bytes / 1024)} of ${Math.round(expectedBytes / 1024)} KB)`, { ended: true });
    } else if (bytes < rate * (playMs / 1000) * 0.9) {
      throw interrupted(`only ${Math.round(bytes / 1024)} of ${Math.round((rate * playMs) / 1000 / 1024)} KB delivered in ${Math.round(wallMs / 1000)}s`);
    }
    return { bytes, wallMs, playbackMs: Math.min(mediaMs, wallMs), ended, status: res.status, contentType: res.headers.get('content-type') || 'unknown' };
  } finally {
    clearTimeout(connectTimer);
    clearTimeout(overallTimer);
    if (reader) await reader.cancel().catch(() => {});
    controller.abort();
  }
}

async function streamJob(sb, ctx, run, acct, target, workerId) {
  const st = run.stats;
  const who = acct.handle ? `@${acct.handle}` : acct.address;
  const say = text => { if (VERBOSE) log(`[${workerId}] ${who} -> track ${target.id} | ${text}`); };
  let result = null;
  let outcome;
  let stage = 'trackInfo';

  try {
    let sdk = run.sdks.get(acct.address);
    if (!sdk) { sdk = makeSdk(acct); run.sdks.set(acct.address, sdk); }

    result = await withRetry(async () => {
      stage = 'trackInfo';
      const meta = await getTrackMeta(run, target, sdk);
      let playMs = CFG.streamDurationMs;
      stage = 'play';
      return playStream(meta.streamUrl, playMs, meta.duration);
    }, e => {
      if (e && e.interrupted) return false;
      const code = statusOf(e);
      if (code >= 500 || code === 408) { run.meta.delete(target.key); say(`${stage}: ${reason(e)}; retrying`); return true; }
      return false;
    }, CFG.playRetries);
    run.consecFail = 0;
    outcome = 'ok';
    st.ok++;
  } catch (e) {
    const kind = classify(e);
    const why = `${stage}: ${reason(e)}`;
    run.reasons.set(why, (run.reasons.get(why) || 0) + 1);
    if (e && e.interrupted) { outcome = 'interrupted'; st.interrupted++; say(why); }
    else if (kind === 'rate') { outcome = 'rate'; st.rate++; say(why); }
    else if (kind === 'permanent') { outcome = 'perm'; st.perm++; run.cool.add(acct.address); say(why); }
    else { outcome = 'retry'; st.retry++; say(why); }
    if (++run.consecFail >= CFG.failStopAfter && !run.stop) {
      run.stop = true;
      log('[!] Too many failures in a row; stopping. Next run resumes.');
    }
  }

  if (result) {
    const item = {
      address: acct.address, track_id: target.id, date: ctx.today, day: ctx.dayName, run_number: run.number,
      week_start: ctx.weekStart, at: new Date().toISOString(),
    };
    let saved = true;
    try { await recordStream(sb, ctx.weekStart, acct.address, item); } catch (e) {
      saved = false;
      PENDING.push(item); savePending();
      if (e instanceof LockLostError) run.abort = e;
    }
    acct.today++;
    const detail = `${(result.playbackMs / 1000).toFixed(1)}s played in ${(result.wallMs / 1000).toFixed(1)}s, ${Math.round(result.bytes / 1024)} KB${result.ended ? ', stream ended' : ''}, HTTP ${result.status} ${result.contentType}, user ${acct.user_id}`;
    if (!saved) log(`[!] ${workerId} ${who} -> track ${target.id} | completed (${detail}), DB save failed (kept locally)`);
    else say(`completed: ${detail}`);
  }

  if (CFG.streamDelayMs) await sleep(CFG.streamDelayMs);
  return outcome;
}

async function fillTrack(sb, ctx, run, target, attempts, maxOk, candidates) {
  let got = 0;
  let started = 0;
  let stopWorkers = false;

  const worker = async (id) => {
    const proxy = PROXY_URLS[(id - 1) % PROXY_URLS.length];

    return asyncLocalStorage.run({ proxy }, async () => {
      const staggerDelay = (id - 1) * CFG.workerStaggerMs + Math.floor(Math.random() * CFG.workerJitterMs);

      log(`[worker${id}] Streaming ${target.id} | target ${maxOk} (starting in ${(staggerDelay / 1000).toFixed(1)}s)`);

      if (staggerDelay > 0) {
        await sleep(staggerDelay);
      }

      while (!stopWorkers) {
        if (run.abort || LOCK_LOST || run.stop) break;
        if (CFG.maxRunMs && Date.now() - run.startedAt > CFG.maxRunMs) {
          run.stop = true;
          log(`[!] Time limit reached; stopping. Next run resumes.`);
          break;
        }
        if (got >= maxOk || started >= attempts) {
          stopWorkers = true;
          break;
        }

        let acct = candidates.shift();
        while (acct && run.cool.has(acct.address)) acct = candidates.shift();
        if (!acct) {
          stopWorkers = true;
          break;
        }

        started++;
        const outcome = await streamJob(sb, ctx, run, acct, target, `worker${id}`);
        if (outcome === 'ok') got++;
      }
    });
  };

  const promises = [];
  for (let i = 1; i <= CFG.workerCount; i++) {
    promises.push(worker(i));
  }
  await Promise.all(promises);

  return { got, started, skipped: started - got };
}

function countToday(raw, ctx) {
  let n = 0;
  if (sameWeek(raw, ctx.weekStart) && Array.isArray(raw.runs)) {
    for (const r of raw.runs) if (r.date === ctx.today) for (const t of (r.tracks || [])) if (t.status === 'success') n += t.count || 1;
  }
  return n;
}

function countTracks(rows, ctx, runNumber) {
  const counts = new Map();
  for (const r of rows) {
    const f = r.stream;
    if (!isObj(f) || !sameWeek(f, ctx.weekStart) || !Array.isArray(f.runs)) continue;
    for (const x of f.runs) {
      if (x.date !== ctx.today || (runNumber !== undefined && x.run_number !== runNumber)) continue;
      for (const t of x.tracks || []) {
        if (t.status !== 'success') continue;
        const k = String(t.track_id);
        counts.set(k, (counts.get(k) || 0) + (t.count || 1));
      }
    }
  }
  return counts;
}

// Successful custom-run (tastemaker stream=) streams per track today, across ALL custom slots.
// Includes streams that were played but could not be saved yet (PENDING), so a failed DB write
// never causes a stream to be played twice.
function countCustom(rows, ctx) {
  const inCustom = n => Number.isInteger(n) && n >= CUSTOM_RUN_START && n < CUSTOM_RUN_END;
  const counts = new Map();
  for (const r of rows) {
    const f = r.stream;
    if (!isObj(f) || !sameWeek(f, ctx.weekStart) || !Array.isArray(f.runs)) continue;
    for (const x of f.runs) {
      if (x.date !== ctx.today || !inCustom(x.run_number)) continue;
      for (const t of x.tracks || []) {
        if (t.status !== 'success') continue;
        const k = String(t.track_id);
        counts.set(k, (counts.get(k) || 0) + (t.count || 1));
      }
    }
  }
  for (const p of PENDING) {
    if (p && p.date === ctx.today && inCustom(p.run_number)) {
      const k = String(p.track_id);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  return counts;
}

async function fetchTrendingList(limit = CFG.trendingLimit) {
  const url = `https://api.audius.co/v1/tracks/trending?time=week&limit=${limit}`;
  let lastErr;
  for (let i = 1; i <= 3; i++) {
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) {
        if (res.status === 429 || res.status >= 500) {
          await sleep(1000 * i);
          continue;
        }
        log(`[!] Trending fetch returned HTTP ${res.status}`);
        return [];
      }
      const data = await res.json();
      return (data && data.data) || [];
    } catch (e) {
      lastErr = e;
      if (i < 3) await sleep(1000 * i);
    }
  }
  if (lastErr) log(`[!] Failed to fetch trending list: ${lastErr.message}`);
  return [];
}

// processRun: scheduled runs (1..99) use trending-aware target selection.
// Custom runs (100..199) use rawTargets as-is.
async function processRun(sb, ctx, rows, rawTargets, { runNumber, batch, custom = false, excludeUser = null }) {
  const accounts = rows.map(r => ({
    address: r.address, handle: typeof r.handle === 'string' ? r.handle.trim().replace(/^@/, '') : null,
    user_id: r.user_id, app_data: r.app_data, hasCreds: hasCreds(r),
    today: countToday(r.stream, ctx),
  }));
  const reader = accounts.find(a => a.hasCreds);
  if (!reader) throw new Error('no account with complete credentials');

  const targetAddrs = new Set(rawTargets.map(p => p.address).filter(Boolean));
  const excluded = new Set(
    accounts.filter(a =>
      targetAddrs.has(a.address) ||
      (excludeUser && String(a.user_id) === String(excludeUser))
    ).map(a => a.address)
  );

  const todayDone = countTracks(rows, ctx);
  const runDone = countTracks(rows, ctx, runNumber);

  let targets;

  if (custom) {
    // Custom runs: no trending logic — use rawTargets as-is.
    targets = rawTargets;
    log(`[*] Custom stream run ${runNumber}${batch ? ' (resumed)' : ''}: ${targets.length} track(s), batch of up to ${Math.max(...targets.map(t => t.cap))} stream(s) each.`);
  } else {
    // Scheduled runs: trending-aware target selection.
    const trendingTracks = await fetchTrendingList();
    const rankMap = new Map();
    const ownerMap = new Map();
    const handleMap = new Map();

    accounts.forEach(a => {
      if (a.user_id) ownerMap.set(String(a.user_id), a);
      if (a.handle) handleMap.set(a.handle.toLowerCase(), a);
    });

    trendingTracks.forEach((t, i) => rankMap.set(t.id, i + 1));

    const targetTrackIds = new Set(rawTargets.map(t => t.key || t.id));

    // Two groups (set in collectTracks from up_tracks order):
    //   Group A -> goal: top ${groupATopMin}-${top10MaxRank}.
    //     rank <= top10MaxRank                      -> top10       : reached goal, stop
    //     rank > targetRangeMax / not trending      -> belowRange  : stream
    //     rank 11..targetRangeMax (incl. 23-27)     -> pushToTop10 : already staged, keep pushing up
    //   Group B -> goal: [targetRangeMin-targetRangeMax].
    //     rank > targetRangeMax / not trending      -> belowRange  : stream
    //     rank <= targetRangeMax                    -> inRange     : reached 23-27 (or higher), stop / hold
    const belowRange   = [];
    const inRange      = [];
    const pushToTop10  = [];
    const top10        = [];

    for (const t of rawTargets) {
      const rank = rankMap.get(t.id);
      const reachedStage = rank !== undefined && rank <= CFG.targetRangeMax;
      if (t.group === 'A') {
        if (rank !== undefined && rank <= CFG.top10MaxRank) top10.push(t);
        else if (!reachedStage) belowRange.push(t);
        else pushToTop10.push(t);
      } else {
        if (reachedStage) inRange.push(t);
        else belowRange.push(t);
      }
    }
    // Group A gets served first
    const aFirst = (x, y) => (x.group === 'A' ? 0 : 1) - (y.group === 'A' ? 0 : 1);
    belowRange.sort(aFirst);
    pushToTop10.sort(aFirst);

    // Fallback: if trending fetch returned nothing, we can't classify.
    // Warn and treat everything as belowRange so we still make progress.
    if (rawTargets.length && rankMap.size === 0) {
      log('[!] Trending list unavailable; cannot determine top-10 status. Streaming all up_tracks.');
      belowRange.push(...rawTargets);
    }

    const previousTargets = [];
    const previousSeen = new Set();
    trendingTracks.forEach((t, i) => {
      const rank = i + 1;
      if (rank < CFG.trendingTopMin || rank > CFG.trendingTopMax) return;
      if (targetTrackIds.has(t.id) || previousSeen.has(t.id)) return;
      const u = t.user || {};
      const owner = ownerMap.get(String(u.id)) || handleMap.get(String((u.handle || '').toLowerCase()));
      if (!owner) return;
      previousSeen.add(t.id);
      previousTargets.push({
        id: t.id, key: t.id,
        address: owner.address, handle: owner.handle,
        date: ctx.today, day: ctx.dayName,
        cap: CFG.dailyPerTrack, maxPerRun: CFG.previousWeekPerRun,
        source: 'previous', trendingRank: rank,
      });
    });

    if (rawTargets.length) {
      const positions = rawTargets.map(t => {
        const r = rankMap.get(t.id);
        return `${t.group || '?'}:${String(t.id).slice(0, 8)}:${r === undefined ? 'n/a' : `#${r}`}`;
      }).join(' ');
      log(`[*] Up_tracks positions: ${positions}`);
    }
    log(`[*] Trending: group A (top ${CFG.groupATopMin}-${CFG.top10MaxRank}) ${top10.length} reached (skip), ` +
        `${pushToTop10.length} staged/climbing (push); ` +
        `group B (${CFG.targetRangeMin}-${CFG.targetRangeMax}) ${inRange.length} reached (skip); ` +
        `${belowRange.length} below ${CFG.targetRangeMax}/not trending (stream)` +
        `${previousTargets.length ? `, ${previousTargets.length} previous-week [${CFG.trendingTopMin}-${CFG.trendingTopMax}] bonus` : ''}`);

    // Stream belowRange first (needs the most help), then tracks almost in top 10,
    // then the previous-week bonus pool.
    targets = [...belowRange, ...pushToTop10, ...previousTargets];

    if (!targets.length) {
      const why = rawTargets.length === 0
        ? 'No up_tracks published'
        : `All ${rawTargets.length} up_tracks are in their target zones ` +
          `(A: top ${CFG.groupATopMin}-${CFG.top10MaxRank}, B: ${CFG.targetRangeMin}-${CFG.targetRangeMax})`;
      log(`[*] ${why}. Nothing to stream.`);
      await updateStream(sb, TARGET_ADDRESS, ctx.weekStart, h => {
        if (!h.batches) h.batches = [];
        const b = h.batches.find(x => x.date === ctx.today && x.run_number === runNumber);
        if (b && b.done) return false;
        if (b) b.done = true; else h.batches.push({ date: ctx.today, run_number: runNumber, done: true });
        return true;
      });
      return { status: 'COMPLETED' };
    }
  }

  // For custom runs, attempts & maxOk are scoped to this run slot only.
  const need = new Map(targets.map(t => {
    if (custom) {
      const remaining = Math.max(0, t.cap - (runDone.get(t.key) || 0));
      return [t.key, { attempts: remaining, maxOk: remaining }];
    }
    const left = Math.max(0, t.cap - (todayDone.get(t.key) || 0));
    const attempts = Math.max(0, t.maxPerRun - (runDone.get(t.key) || 0));
    return [t.key, { attempts: left ? attempts : 0, maxOk: left }];
  }));

  let totalNeed = 0;
  let active = 0;
  for (const t of targets) {
    const n = need.get(t.key);
    if (!n.attempts) continue;
    totalNeed += Math.min(n.attempts, n.maxOk);
    active++;
  }

  if (!totalNeed) {
    if (!custom && !tracksBelowCap(rows, targets, ctx).length) {
      log(allDoneMsg(targets.length));
      return { status: 'ALREADY_COMPLETED' };
    }
    await updateStream(sb, TARGET_ADDRESS, ctx.weekStart, h => {
      if (!h.batches) h.batches = [];
      const b = h.batches.find(x => x.date === ctx.today && x.run_number === runNumber);
      if (b && b.done) return false;
      if (b) b.done = true; else h.batches.push({ date: ctx.today, run_number: runNumber, done: true });
      return true;
    });
    if (!custom) {
      // Tracks still have daily allowance, so this run's per-run quota is what ran out
      // (e.g. a cancelled run already used it). Close it and let the caller open the next run.
      const diag = targets.map(t => `${t.group || '?'}:${String(t.id).slice(0, 6)} day ${todayDone.get(t.key) || 0}/${t.cap} run ${runDone.get(t.key) || 0}/${t.maxPerRun}`).join(' | ');
      log(`[*] Run ${runNumber}: per-run quota already used (${diag}). Opening next run.`);
      return { status: 'RUN_EXHAUSTED' };
    }
    log(`[*] Run ${runNumber}: nothing left to attempt in this run.`);
    return { status: 'COMPLETED' };
  }

  const atCap = custom ? 0 : targets.filter(t => (todayDone.get(t.key) || 0) >= t.cap).length;
  log(`[*] Run ${runNumber}${batch ? ' (resumed)' : ''}: ${active} tracks to do${atCap ? ` (${atCap} already at daily limit)` : ''}, up to ${totalNeed} streams.`);

  if (!batch) {
    await updateStream(sb, TARGET_ADDRESS, ctx.weekStart, h => {
      if (!h.batches) h.batches = [];
      if (h.batches.some(b => b.date === ctx.today && b.run_number === runNumber)) return false;
      h.batches.push({ date: ctx.today, run_number: runNumber, done: false });
      return true;
    });
  }

  const run = { todayDone, started: new Map(), meta: new Map(), sdks: new Map(), startedAt: Date.now(), number: runNumber, cool: new Set(), abort: null, stop: false, consecFail: 0, reasons: new Map(), stats: { ok: 0, interrupted: 0, rate: 0, retry: 0, perm: 0 } };
  const st = run.stats;
  let incomplete = false;

  for (const t of targets) {
    const n = need.get(t.key);
    if (!n.attempts) continue;
    if (run.stop) { incomplete = true; continue; }
    const pool = accounts.filter(a => a.hasCreds && !excluded.has(a.address) && !run.cool.has(a.address));
    const order = shuffle(pool).sort((x, y) => x.today - y.today);
    const candidates = order.length ? Array.from({ length: n.attempts }, (_, i) => order[i % order.length]) : [];

    const wasVerbose = VERBOSE;
    VERBOSE = true;
    const { got, started, skipped } = await fillTrack(sb, ctx, run, t, n.attempts, n.maxOk, candidates);
    VERBOSE = wasVerbose;

    if (run.abort || LOCK_LOST) throw run.abort || LOCK_LOST;
    const day = (todayDone.get(t.key) || 0) + got;
    const inRun = (runDone.get(t.key) || 0) + got;
    const tag = t.source === 'previous' ? ` (bonus, was #${t.trendingRank})` : '';
    if (started < n.attempts && got < n.maxOk && !run.stop) {
      log(`[!] track ${t.id}${tag} | ${custom ? `${inRun}/${t.cap} this run` : `${day}/${t.cap} today`} (no more accounts available${skipped ? `, ${skipped} skipped` : ''})`);
    } else {
      log(`[*] track ${t.id}${tag} | ${custom ? `${inRun}/${t.cap} this run` : `${day}/${t.cap} today`}${custom ? '' : day >= t.cap ? ' (done)' : ''}${skipped ? ` (${skipped} skipped)` : ''}`);
    }
    if (run.stop) incomplete = true;
  }

  const left = incomplete;
  if (!left) {
    await updateStream(sb, TARGET_ADDRESS, ctx.weekStart, h => {
      const b = (h.batches || []).find(x => x.date === ctx.today && x.run_number === runNumber);
      if (!b || b.done) return false;
      b.done = true;
      return true;
    });
  }
  if (run.reasons.size) {
    const top = [...run.reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, n]) => `${k} x${n}`);
    log(`[!] Failure reasons: ${top.join(', ')}`);
  }
  const parts = [`${st.ok} completed`];
  if (st.interrupted) parts.push(`${st.interrupted} interrupted`);
  if (st.rate) parts.push(`${st.rate} rate-limited`);
  if (st.retry) parts.push(`${st.retry} errors`);
  if (st.perm) parts.push(`${st.perm} failed`);
  log(`[*] Run ${runNumber} ${left ? 'incomplete' : 'complete'}: ${parts.join(', ')}.${left ? ' Next run resumes.' : ''}`);
  return { status: left ? 'INCOMPLETE' : 'COMPLETED' };
}

// Scheduled entry point.
async function runStream({ now = new Date() } = {}) {
  const ctx = buildContext(now);
  const sb = connectSupabase();
  PENDING = loadPending();

  const published = collectTracks(await readUpTracks(sb));
  if (!published.length) {
    log('[!] No successfully published tracks found in up_tracks. Exiting.');
    return { status: 'NO_TARGETS' };
  }
  log(`[*] Targeting the last published batch (${published[0].date}): ${published.length} track(s).`);

  let rows = await fetchRows(sb);
  const coordRaw = rows.find(r => r.address === TARGET_ADDRESS).stream;
  if (isObj(coordRaw) && coordRaw.week_start && !sameWeek(coordRaw, ctx.weekStart)) {
    log('[*] New week: history reset.');
  }
  if (!tracksBelowCap(rows, published, ctx).length) {
    log(allDoneMsg(published.length));
    return { status: 'ALREADY_COMPLETED' };
  }

  const lock = await acquireLock(sb, ctx);
  if (!lock) return { status: 'LOCKED' };
  HELD_LOCK = lock;
  LOCK_LOST = null;
  const stopHeartbeat = startHeartbeat(sb, ctx);

  try {
    await flushPending(sb, ctx);
    rows = await fetchRows(sb);
    const coord = normalizeStream(rows.find(r => r.address === TARGET_ADDRESS).stream, ctx.weekStart);
    if (!tracksBelowCap(rows, published, ctx).length) {
      log(allDoneMsg(published.length));
      return { status: 'ALREADY_COMPLETED' };
    }
    let result;
    let cur = coord;
    for (let i = 0; i < 5; i++) {
      result = await processRun(sb, ctx, rows, published, dayState(cur, ctx.today));
      if (result.status !== 'RUN_EXHAUSTED') break;
      rows = await fetchRows(sb);
      cur = normalizeStream(rows.find(r => r.address === TARGET_ADDRESS).stream, ctx.weekStart);
    }
    return result.status === 'RUN_EXHAUSTED' ? { status: 'COMPLETED' } : result;
  } finally {
    stopHeartbeat();
    HELD_LOCK = null;
    await releaseLock(sb, ctx, lock);
  }
}

// runStreams (tastemaker integration): custom run numbers 100..199.
//   runStreams({ tracks: [{ id, title }], target: 5000 })
//   runStreams({ tracks: [...], target: 5000, excludeUser: 'user-id-to-exclude' })
//
// The target is worked off in BATCHES of CFG.batchSize (default 500) streams per track. Each batch is one
// custom run slot. Progress is always derived from the successful streams actually recorded, so:
//   - completed streams are never repeated (a rerun resumes from the recorded total),
//   - failed attempts simply stay in "remaining" and are retried by the next batch,
//   - the loop continues automatically until every track reaches `target` (or no progress can be made).
//
// Returns { status, tracks: { [id]: { count, target, done } } }.
//   status: COMPLETED (all tracks reached target) | ALREADY_COMPLETED (nothing was left to do) |
//           INCOMPLETE (stopped early; a later run resumes) | LOCKED
async function runStreams({ tracks, target, excludeUser = null, now = new Date() } = {}) {
  if (!Number.isInteger(target) || target <= 0) {
    throw new Error(`runStreams: target must be a positive integer (got ${target})`);
  }
  if (!Array.isArray(tracks) || !tracks.length) {
    throw new Error('runStreams: tracks array is required');
  }

  const ctx = buildContext(now);
  const sb = connectSupabase();
  PENDING = loadPending();

  const meta = new Map();
  for (const t of tracks) if (!meta.has(String(t.id))) meta.set(String(t.id), t);
  const ids = [...meta.keys()];
  const batchSize = CFG.batchSize;
  const maxBatches = Math.ceil(target / batchSize) * 3 + 5;   // safety net against endless loops

  log(`[*] runStreams: ${ids.length} track(s), target ${target} stream(s) per track (total ${ids.length * target}), batches of ${batchSize}.`);

  const lock = await acquireLock(sb, ctx);
  if (!lock) return { status: 'LOCKED' };
  HELD_LOCK = lock;
  LOCK_LOST = null;
  const stopHeartbeat = startHeartbeat(sb, ctx);

  const summarize = done => ({
    tracks: Object.fromEntries(ids.map(id => {
      const count = done.get(id) || 0;
      return [id, { count, target, done: count >= target }];
    })),
  });

  try {
    let batches = 0;
    let stalls = 0;
    let lastTotal = null;

    for (;;) {
      await flushPending(sb, ctx);
      const rows = await fetchRows(sb);
      const done = countCustom(rows, ctx);
      const total = ids.reduce((n, id) => n + Math.min(target, done.get(id) || 0), 0);
      const open = ids.filter(id => (done.get(id) || 0) < target);

      if (!open.length) {
        log(`[*] runStreams: all ${ids.length} track(s) reached ${target} streams${batches ? ` after ${batches} batch(es)` : ' (nothing left to do)'}.`);
        return { status: batches ? 'COMPLETED' : 'ALREADY_COMPLETED', ...summarize(done) };
      }

      if (lastTotal !== null) {
        stalls = total > lastTotal ? 0 : stalls + 1;
        if (stalls >= 2) {
          log(`[!] runStreams: no progress in ${stalls} batch(es) in a row; stopping. A later run resumes the remaining streams.`);
          return { status: 'INCOMPLETE', ...summarize(done) };
        }
      }
      lastTotal = total;

      if (batches >= maxBatches) {
        log(`[!] runStreams: batch limit (${maxBatches}) reached; stopping. A later run resumes.`);
        return { status: 'INCOMPLETE', ...summarize(done) };
      }

      const coord = normalizeStream(rows.find(r => r.address === TARGET_ADDRESS).stream, ctx.weekStart);
      const slot = nextCustomRunNumber(coord, ctx.today);
      if (!slot) {
        log('[!] runStreams: no free custom run slot today (100..199 all used).');
        return { status: 'INCOMPLETE', ...summarize(done) };
      }

      // This batch's per-track allowance: at most batchSize in this slot, never more than what is still missing.
      const slotDone = countTracks(rows, ctx, slot.runNumber);
      const targets = [];
      for (const id of open) {
        const inSlot = slotDone.get(id) || 0;
        const cap = Math.min(batchSize, inSlot + (target - (done.get(id) || 0)));
        if (cap <= inSlot) continue;                       // this slot is already full for the track
        const t = meta.get(id);
        targets.push({
          id, key: id, address: t.address || null, handle: t.handle || null,
          date: ctx.today, day: ctx.dayName, cap, maxPerRun: cap, source: 'custom',
        });
      }

      batches++;

      if (!targets.length) {
        // Every open track already has a full batch in this (unclosed) slot: close it and move to the next slot.
        await updateStream(sb, TARGET_ADDRESS, ctx.weekStart, h => {
          if (!h.batches) h.batches = [];
          const b = h.batches.find(x => x.date === ctx.today && x.run_number === slot.runNumber);
          if (b && b.done) return false;
          if (b) b.done = true; else h.batches.push({ date: ctx.today, run_number: slot.runNumber, done: true });
          return true;
        });
        lastTotal = null;                                  // closing a slot is not a stalled batch
        continue;
      }

      log(`[*] runStreams batch ${batches}: slot ${slot.runNumber}, ${targets.length}/${ids.length} track(s) still open, up to ${batchSize} each. ` +
          ids.map(id => `${id.slice(0, 6)} ${Math.min(target, done.get(id) || 0)}/${target}`).join(' | '));

      const res = await processRun(sb, ctx, rows, targets, {
        runNumber: slot.runNumber,
        batch: slot.batch,
        custom: true,
        excludeUser,
      });

      if (res.status !== 'COMPLETED') {
        // Stopped early (too many failures / time limit): the slot stays open and the next run resumes it.
        await flushPending(sb, ctx);
        const after = countCustom(await fetchRows(sb), ctx);
        return { status: 'INCOMPLETE', ...summarize(after) };
      }
      // Slot closed: loop to re-read the recorded totals. Failed attempts are not counted, so
      // only the streams still missing are attempted in the next batch.
    }
  } finally {
    stopHeartbeat();
    HELD_LOCK = null;
    await releaseLock(sb, ctx, lock);
  }
}

if (require.main === module) {
  runStream().catch(err => {
    console.error('[!] Fatal error:', err.message || err);
    process.exit(1);
  });
}

module.exports = {
  runStream,
  runStreams,
  collectTracks,
  buildContext,
  CFG,
};
