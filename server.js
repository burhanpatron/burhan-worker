const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const { TelegramClient, Logger } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { CustomFile } = require('telegram/client/uploads');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

const PORT = Number(process.env.PORT) || 8080;
const WORKER_SELF_URL =
  process.env.RAILWAY_PUBLIC_DOMAIN
    ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
    : (process.env.RENDER_EXTERNAL_URL || 'https://burhan-worker-production.up.railway.app');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://umbdtlrknqqxcxqmzdjv.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || 'sb_publishable_LAGLD75oxa3zpmUZk-GolA_Ictsn7Ck';

const SUPER_ADMIN_KEY = process.env.SUPER_ADMIN_KEY || 'burhan_super_gizli_2026';

const OWNER_KEY = 'BT-BURHAN7X9Q2M4W8Z1K';
const ADMIN_KEYS = ['BT-ADMINKAGAN810372W1Z0', 'BT-ADMINKAGAN2930W0Z1'];

function isPrivilegedKey(k) {
  return k === OWNER_KEY || ADMIN_KEYS.includes(k);
}

const TG_API_ID = parseInt(process.env.TG_API_ID || '39356601', 10);
const TG_API_HASH = process.env.TG_API_HASH || '1c90ca135411336c51bcc1e15693c846';

const MAX_ACCOUNTS = 30;
const PLATFORM_LIMITS = {
  discord: 20,
  telegram_bot: 20,
  telegram_user: 12,
  whatsapp: 4,
};
const MAX_TARGETS = 10;
const MAX_LINES = 95000;
const DEFAULT_EMOJIS = ['🚀', '🔥', '💫', '🏆', '🎁', '🔞', '🔊', '🏴‍☠️'];
const JOBS_FILE = path.join(__dirname, 'active_jobs.json');
const WA_AUTH_DIR = path.join(__dirname, 'wa_auth');
const WA_GROUP_CACHE_FILE = path.join(__dirname, 'wa_group_cache.json');

if (!fs.existsSync(WA_AUTH_DIR)) fs.mkdirSync(WA_AUTH_DIR, { recursive: true });

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, label = 'timeout') {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} (${ms}ms)`)), ms)),
  ]);
}

function parseTgTarget(raw) {
  const s = String(raw || '').trim();
  if (/^-?\d+$/.test(s)) {
    try {
      return BigInt(s);
    } catch {
      return Number(s);
    }
  }
  return s;
}

function extractErrText(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  return `${err.message || ''} ${err.stack || ''} ${err.errorMessage || ''}`.trim();
}

function extractFloodWaitSeconds(err) {
  const text = extractErrText(err);
  if (typeof err?.seconds === 'number' && err.seconds > 0) return err.seconds;
  const m = text.match(/FLOOD_WAIT_(\d+)|wait of (\d+) seconds/i);
  if (m) return Number(m[1] || m[2]) || 0;
  return 0;
}

function isSafeToSwallowError(err) {
  const text = extractErrText(err);
  return /no more data left to read|need -|_updateloop|update loop|updates\.js|gramjs|attempts|listontimeout|sessioncipher|libsignal|bad mac|decrypt|prekey|no matching sessions|message counter|sender key|ratchet|timeout|not connected|connection|econnreset|etimedout|enotfound|eai_again|socket hang up|fetch failed|auth_key_duplicated|disconnect/i.test(
    text
  );
}

const QUIET_GUARD_LOGS = process.env.QUIET_GUARD_LOGS !== 'false';
const tgReconnectCooldown = new Map();

function logGuard(tag, err) {
  if (QUIET_GUARD_LOGS) return;
  const text = extractErrText(err);
  console.warn(`[${tag}]`, text.slice(0, 200));
}

process.on('unhandledRejection', (reason) => {
  if (isSafeToSwallowError(reason)) {
    logGuard('GUARD-REJECTION', reason);
  } else {
    console.error('[UNHANDLED]', extractErrText(reason).slice(0, 350));
  }
});

process.on('uncaughtException', (err) => {
  if (isSafeToSwallowError(err)) {
    logGuard('GUARD-EXCEPTION', err);
    return;
  }
  console.error('[UNCAUGHT]', extractErrText(err).slice(0, 350));
});

const jobs = new Map();
const revokedKeys = new Set();
const waSessions = new Map();
const waLocks = new Map();
const tgLocks = new Map();

let waGroupCache = new Map();
let waCacheDirty = false;

function loadWaGroupCache() {
  try {
    if (!fs.existsSync(WA_GROUP_CACHE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(WA_GROUP_CACHE_FILE, 'utf8') || '{}');
    waGroupCache = new Map(Object.entries(raw));
  } catch {}
}

function flushWaGroupCache() {
  if (!waCacheDirty) return;
  waCacheDirty = false;
  try {
    const obj = Object.fromEntries(waGroupCache.entries());
    fs.writeFile(WA_GROUP_CACHE_FILE, JSON.stringify(obj), () => {});
  } catch {}
}

loadWaGroupCache();
setInterval(flushWaGroupCache, 10000);

function withKeyLock(lockMap, key, fn) {
  const prev = lockMap.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const safeNext = next.catch(() => {});
  lockMap.set(key, safeNext);
  return next;
}

function withWaLock(phone, fn) {
  return withKeyLock(waLocks, phone, fn);
}

function cleanPhone(raw) {
  return String(raw || '').replace(/\D/g, '');
}

function trTimeNow() {
  return new Date().toLocaleTimeString('tr-TR', { timeZone: 'Europe/Istanbul', hour12: false });
}

function getPlatformMaxAccounts(platform, accounts = [], mode = 'bot') {
  if (platform === 'discord') return PLATFORM_LIMITS.discord;
  if (platform === 'whatsapp') return PLATFORM_LIMITS.whatsapp;
  if (platform === 'telegram') {
    const hasUser =
      mode === 'user' ||
      (Array.isArray(accounts) && accounts.some((a) => a && a.mode === 'user'));
    return hasUser ? PLATFORM_LIMITS.telegram_user : PLATFORM_LIMITS.telegram_bot;
  }
  return MAX_ACCOUNTS;
}

function getJobKey(key, platform) {
  return `${key}::${platform}`;
}

function addJobLog(job, message, type = 'info') {
  const time = trTimeNow();
  job.logs.unshift({ time, message, type });
  if (job.logs.length > 100) job.logs.pop();
}

function parseDataUrl(dataUrl, fallbackName = 'image.png') {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return null;
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) return null;
  const mime = match[1];
  const buffer = Buffer.from(match[2], 'base64');
  const ext = (mime.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '');
  return { mime, buffer, filename: fallbackName || `image.${ext}` };
}

function normalizeAccountTargets(acc) {
  if (Array.isArray(acc.targets) && acc.targets.length > 0) {
    return acc.targets.map((t) => String(t).trim()).filter(Boolean).slice(0, MAX_TARGETS);
  }
  if (acc.chatId) {
    return String(acc.chatId).split(',').map((t) => t.trim()).filter(Boolean).slice(0, MAX_TARGETS);
  }
  return [];
}

function getAccountDelaySec(acc, fallbackDelay = 5) {
  if (acc.randDelay) {
    const min = Math.min(10000, Math.max(1, Number(acc.minDelay) || 5));
    const max = Math.min(10000, Math.max(min, Number(acc.maxDelay) || 9));
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }
  return Math.min(10000, Math.max(1, Number(acc.delaySec) || Number(fallbackDelay) || 5));
}

function applyDecorations(text, useRandomSuffix, useRandomEmoji, emojiList) {
  let out = text;
  if (useRandomEmoji) {
    const list = Array.isArray(emojiList) && emojiList.length > 0 ? emojiList : DEFAULT_EMOJIS;
    const emoji = list[Math.floor(Math.random() * list.length)];
    out = `${out} ${emoji}`;
  }
  if (useRandomSuffix) {
    const code = Math.floor(10000 + Math.random() * 90000);
    out = `${out} #${code}`;
  }
  return out;
}

function formatErrorLog(accIdx, target, errMsg) {
  const s = String(errMsg || '');
  if (/flood_wait|peer_flood|too many requests|rate limit|\b429\b|spam|slowmode_wait/i.test(s)) {
    return { text: `[HATA #${accIdx + 1}] -> ${target}: [! SPAM / FLOOD_WAIT !]`, type: 'spam' };
  }
  if (/not enough rights|chat_send_plain_forbidden|chat_write_forbidden|user_banned_in_channel|restricted|muted|missing permissions|cannot send messages|forbidden/i.test(s)) {
    return { text: `[HATA #${accIdx + 1}] -> ${target}: [! MUTE TESPİTİ !]`, type: 'mute' };
  }
  return { text: `[HATA #${accIdx + 1}] -> ${target}: ${s.slice(0, 140)}`, type: 'error' };
}

async function clearWaSession(rawPhone) {
  const phone = cleanPhone(rawPhone);
  const existing = waSessions.get(phone);
  if (existing && existing.sock) {
    try { existing.sock.ev.removeAllListeners(); } catch {}
    try { existing.sock.end(); } catch {}
  }
  waSessions.delete(phone);
  const authPath = path.join(WA_AUTH_DIR, phone);
  try { fs.rmSync(authPath, { recursive: true, force: true }); } catch {}
}

async function getOrCreateWaSocket(rawPhone, forceNew = false) {
  const phone = cleanPhone(rawPhone);
  if (!phone) throw new Error('Geçersiz telefon numarası');

  if (forceNew) {
    await clearWaSession(phone);
  } else {
    const existing = waSessions.get(phone);
    if (existing && existing.sock && existing.ready) return existing;
    if (existing && existing.sock && existing.connectingPromise) {
      return existing.connectingPromise;
    }
    if (existing && existing.sock && !existing.ready) {
      try { existing.sock.ev.removeAllListeners(); } catch {}
      try { existing.sock.end(); } catch {}
      waSessions.delete(phone);
    }
  }

  const authPath = path.join(WA_AUTH_DIR, phone);
  const { state, saveCreds } = await useMultiFileAuthState(authPath);
  const { version } = await fetchLatestBaileysVersion();

  const sessionObj = { sock: null, ready: false, reconnecting: false, connectingPromise: null };
  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    auth: state,
    browser: ['Ubuntu', 'Chrome', '20.0.04'],
    markOnlineOnConnect: false,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 25000,
  });

  sessionObj.sock = sock;
  sessionObj.connectingPromise = new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.ev.off('connection.update', onOpenCheck); } catch {}
      resolve(sessionObj);
    };
    const onOpenCheck = (u) => {
      if (u.connection === 'open' || u.connection === 'close') finish();
    };
    const timer = setTimeout(finish, 18000);
    sock.ev.on('connection.update', onOpenCheck);
  });

  waSessions.set(phone, sessionObj);

  sock.ev.on('creds.update', async () => {
    try { await saveCreds(); } catch {}
  });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'open') {
      sessionObj.ready = true;
      sessionObj.reconnecting = false;
      console.log(`[WA] ${phone} bağlandı.`);
    } else if (connection === 'close') {
      sessionObj.ready = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        waSessions.delete(phone);
        try { fs.rmSync(authPath, { recursive: true, force: true }); } catch {}
      } else if (!sessionObj.reconnecting) {
        sessionObj.reconnecting = true;
        setTimeout(() => {
          getOrCreateWaSocket(phone, false).catch((e) => {
            console.log(`[WA] ${phone} yeniden bağlanma hatası:`, e.message);
          });
        }, 4000);
      }
    }
  });

  return sessionObj;
}

async function waitForWaOpen(sessionObj, timeoutMs = 20000) {
  if (sessionObj.ready) return true;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (sessionObj.ready) return true;
    await sleep(500);
  }
  return sessionObj.ready;
}

async function resolveWhatsAppJid(phone, sock, targetNameOrJid) {
  const raw = String(targetNameOrJid || '').trim();
  if (!raw) throw new Error('Hedef boş');
  if (raw.includes('@g.us') || raw.includes('@s.whatsapp.net')) return raw;

  const cacheKey = `${phone}::${raw.toLowerCase()}`;
  const cachedJid = waGroupCache.get(cacheKey);
  if (cachedJid) return cachedJid;

  const groups = await sock.groupFetchAllParticipating();
  const targetLower = raw.toLowerCase();
  const found =
    Object.values(groups).find((g) => (g.subject || '').toLowerCase() === targetLower) ||
    Object.values(groups).find((g) => (g.subject || '').toLowerCase().includes(targetLower));

  if (!found) throw new Error(`WhatsApp grubu bulunamadı: "${raw}"`);

  waGroupCache.set(cacheKey, found.id);
  waCacheDirty = true;
  return found.id;
}

async function sendWhatsAppMessage(rawPhone, targetNameOrJid, text, imageData, imageName) {
  const phone = cleanPhone(rawPhone);
  return withWaLock(phone, async () => {
    const session = await getOrCreateWaSocket(phone, false);
    const isOpen = await waitForWaOpen(session, 20000);
    if (!isOpen) throw new Error('WhatsApp bağlantısı açık değil. Yeniden bağlanıyor.');
    const sock = session.sock;
    const jid = await resolveWhatsAppJid(phone, sock, targetNameOrJid);

    const parsed = parseDataUrl(imageData, imageName);
    if (parsed) {
      await sock.sendMessage(jid, { image: parsed.buffer, caption: text, mimetype: parsed.mime });
    } else {
      await sock.sendMessage(jid, { text });
    }
    return jid;
  });
}

function silenceGramLoop(client) {
  if (!client) return;
  try {
    if (typeof client._updateLoop === 'function') {
      client._updateLoop = async () => {};
    }
    if (client._updatesErrorHandler) {
      client._updatesErrorHandler = async () => {};
    }
    if (client._loopStarted !== undefined) {
      client._loopStarted = false;
    }
  } catch {}
}

function createSilentGramLogger() {
  try {
    const logger = new Logger('none');
    if (typeof logger.setLevel === 'function') logger.setLevel('none');
    return logger;
  } catch {
    return undefined;
  }
}

function createGramClient(sessionStr) {
  const silentLogger = createSilentGramLogger();
  const client = new TelegramClient(new StringSession(sessionStr), TG_API_ID, TG_API_HASH, {
    connectionRetries: 5,
    retryDelay: 4000,
    autoReconnect: false,
    receiveUpdates: false,
    useWSS: false,
    requestRetries: 2,
    ...(silentLogger ? { baseLogger: silentLogger } : {}),
  });
  silenceGramLoop(client);
  return client;
}

async function safeDisconnectGram(client) {
  if (!client) return;
  silenceGramLoop(client);
  try { await withTimeout(client.disconnect(), 4000, 'tg_disconnect'); } catch {}
  try { if (client._sender) await client._sender.terminate?.(); } catch {}
}

async function ensureTelegramConnected(sessionStr, tgClients, job, accIdx, forceFresh = false) {
  const lockKey = String(sessionStr || '').trim();
  return withKeyLock(tgLocks, lockKey, async () => {
    let client = tgClients.get(lockKey);

    if (forceFresh && client) {
      tgClients.delete(lockKey);
      await safeDisconnectGram(client);
      client = null;
      await sleep(2500);
    }

    if (!client) {
      client = createGramClient(lockKey);
      await withTimeout(client.connect(), 25000, 'tg_connect');
      silenceGramLoop(client);
      tgClients.set(lockKey, client);
      return client;
    }

    if (!client.connected) {
      const now = Date.now();
      const cooldownUntil = tgReconnectCooldown.get(lockKey) || 0;
      if (now < cooldownUntil) {
        throw new Error('tg_reconnect_cooldown');
      }

      addJobLog(job, `[OTO-BAĞLANMA] Hesap #${accIdx + 1} yeniden bağlanıyor...`, 'info');
      try {
        await withTimeout(client.connect(), 25000, 'tg_reconnect');
        silenceGramLoop(client);
        tgReconnectCooldown.delete(lockKey);
      } catch {
        tgReconnectCooldown.set(lockKey, Date.now() + 20000);
        tgClients.delete(lockKey);
        await safeDisconnectGram(client);
        await sleep(3000);
        client = createGramClient(lockKey);
        await withTimeout(client.connect(), 25000, 'tg_reconnect_fresh');
        silenceGramLoop(client);
        tgReconnectCooldown.delete(lockKey);
        tgClients.set(lockKey, client);
      }
      addJobLog(job, `[OTO-BAĞLANMA] Hesap #${accIdx + 1} tekrar bağlandı.`, 'success');
    }

    return client;
  });
}

async function verifyKeyAlive(accessKey) {
  const normalized = String(accessKey || '').trim().toUpperCase();
  if (!normalized) return false;
  if (isPrivilegedKey(normalized)) return true;
  if (revokedKeys.has(normalized)) return false;
  if (!SUPABASE_URL || !SUPABASE_KEY) return true;

  try {
    const res = await withTimeout(
      fetch(`${SUPABASE_URL}/rest/v1/rpc/verify_and_lock_key`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${SUPABASE_KEY}`,
        },
        body: JSON.stringify({ input_key: normalized }),
      }),
      8000,
      'supabase_key_check'
    );

    if (res.status === 401 || res.status === 403 || res.status === 404) {
      return false;
    }
    if (!res.ok) return true;

    const data = await res.json();
    if (typeof data === 'boolean') return data;
    if (data && typeof data === 'object') {
      if (data.valid === false || data.active === false || data.revoked === true || data.is_active === false) {
        return false;
      }
      if (typeof data.valid === 'boolean') return data.valid;
      if (typeof data.active === 'boolean') return data.active;
    }
    return true;
  } catch {
    return true;
  }
}

function stopJobsByAccessKey(accessKey, reason = 'Key silindiği için iş durduruldu.') {
  const normalized = String(accessKey || '').trim().toUpperCase();
  if (!normalized || isPrivilegedKey(normalized)) return 0;
  revokedKeys.add(normalized);
  let stoppedCount = 0;

  for (const [jobKey, job] of jobs.entries()) {
    const jobKeyOwner = String(job?.config?.accessKey || '').trim().toUpperCase();
    if (jobKeyOwner === normalized) {
      job.shouldStop = true;
      job.isRunning = false;
      job.status = 'stopped';
      job.statusLabel = 'Key Kapatıldı';
      job.alert = { message: reason };
      addJobLog(job, reason, 'error');
      jobs.delete(jobKey);
      stoppedCount++;
    }
  }
  saveActiveJobsNow();
  return stoppedCount;
}

async function sendTelegramBot(token, chatId, text, imageData, imageName, imageUrl) {
  const base = `https://api.telegram.org/bot${token}`;
  const parsed = parseDataUrl(imageData, imageName);

  if (parsed) {
    const form = new FormData();
    form.append('chat_id', chatId);
    form.append('caption', text);
    form.append('photo', new Blob([parsed.buffer], { type: parsed.mime }), parsed.filename);
    const res = await fetch(`${base}/sendPhoto`, { method: 'POST', body: form });
    const data = await res.json();
    if (!data.ok) throw new Error(data.description || 'TG Bot fotoğraf hatası');
    return;
  }

  if (imageUrl) {
    const res = await fetch(`${base}/sendPhoto`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, photo: imageUrl, caption: text }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.description || 'TG Bot fotoğraf hatası');
    return;
  }

  const res = await fetch(`${base}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.description || 'TG Bot mesaj hatası');
}

async function sendDiscord(token, channelId, text, imageData, imageName) {
  const authHeader = token.startsWith('Bot ') ? token : token;
  const parsed = parseDataUrl(imageData, imageName);

  if (parsed) {
    const form = new FormData();
    form.append('payload_json', JSON.stringify({ content: text }));
    form.append('files[0]', new Blob([parsed.buffer], { type: parsed.mime }), parsed.filename);
    const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
      method: 'POST',
      headers: { Authorization: authHeader },
      body: form,
    });
    if (!res.ok) throw new Error(`Discord ${res.status}: ${(await res.text()).slice(0, 120)}`);
    return;
  }

  const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: 'POST',
    headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: text }),
  });
  if (!res.ok) throw new Error(`Discord ${res.status}: ${(await res.text()).slice(0, 120)}`);
}

function sanitizeConfigForDisk(config) {
  if (!config) return null;
  return {
    ...config,
    imageData: '',
    imageName: config.imageName || '',
    accounts: (config.accounts || []).map((a) => ({
      ...a,
      imageData: '',
      imageName: a.imageName || '',
    })),
  };
}

function buildJobsSnapshotPayload() {
  const data = {};
  for (const [k, job] of jobs.entries()) {
    const keyOwner = String(job.config?.accessKey || '').trim().toUpperCase();
    if (job.isRunning && !job.shouldStop && (isPrivilegedKey(keyOwner) || !revokedKeys.has(keyOwner))) {
      data[k] = {
        config: sanitizeConfigForDisk(job.config),
        cursors: job.cursors || {},
        successCount: job.successCount || 0,
        errorCount: job.errorCount || 0,
      };
    }
  }
  return data;
}

function saveActiveJobsNow() {
  try {
    const payload = JSON.stringify(buildJobsSnapshotPayload());
    const tmpFile = `${JOBS_FILE}.tmp`;
    fs.writeFileSync(tmpFile, payload, 'utf8');
    fs.renameSync(tmpFile, JOBS_FILE);
  } catch {}
}

let saveTimer = null;
function saveActiveJobs() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveActiveJobsNow();
  }, 2000);
}

function restoreActiveJobs() {
  try {
    if (!fs.existsSync(JOBS_FILE)) return;
    const raw = fs.readFileSync(JOBS_FILE, 'utf8');
    const saved = JSON.parse(raw || '{}');
    for (const [jobKey, entry] of Object.entries(saved)) {
      if (!entry) continue;
      const isWrapped = Boolean(entry.config);
      const config = isWrapped ? entry.config : entry;
      const cursors = isWrapped && entry.cursors && typeof entry.cursors === 'object' ? entry.cursors : {};
      if (!config || !Array.isArray(config.accounts) || config.accounts.length === 0) continue;

      const keyOwner = String(config.accessKey || '').trim().toUpperCase();
      if (!isPrivilegedKey(keyOwner) && revokedKeys.has(keyOwner)) continue;

      const job = {
        isRunning: false,
        shouldStop: false,
        status: 'starting',
        statusLabel: 'Otomatik Kurtarıldı',
        processed: 0,
        total: 0,
        successCount: Number(entry.successCount) || 0,
        errorCount: Number(entry.errorCount) || 0,
        lastMessage: '',
        countdownLabel: '',
        alert: null,
        logs: [],
        lastKeyCheck: 0,
        cursors,
        config,
      };
      jobs.set(jobKey, job);
      addJobLog(job, 'Restart sonrası iş kaldığı yerden geri yüklendi.', 'info');
      runJobLoop(job);
    }
  } catch {}
}

function buildMonitorSnapshot(config) {
  if (!config) return null;
  return {
    targets: Array.isArray(config.targets) ? config.targets : [],
    loop: Boolean(config.loop),
    randomSuffix: Boolean(config.randomSuffix),
    randomEmoji: Boolean(config.randomEmoji),
    hasImage: Boolean(config.imageData || config.imageUrl),
    imageName: config.imageName || '',
    accounts: (config.accounts || []).map((a) => {
      const accTargets = normalizeAccountTargets(a);
      return {
        mode: a.mode || 'bot',
        chatId: accTargets.join(', '),
        targets: accTargets,
        delaySec: Math.max(1, Number(a.delaySec) || Number(config.delaySec) || 5),
        loop: a.loop !== undefined ? Boolean(a.loop) : Boolean(config.loop),
        randomSuffix: a.randomSuffix !== undefined ? Boolean(a.randomSuffix) : Boolean(config.randomSuffix),
        randomEmoji: a.randomEmoji !== undefined ? Boolean(a.randomEmoji) : Boolean(config.randomEmoji),
        randDelay: Boolean(a.randDelay),
        minDelay: Number(a.minDelay) || 5,
        maxDelay: Number(a.maxDelay) || 9,
        hasImage: Boolean(a.imageData || a.imageUrl || config.imageData || config.imageUrl),
        imageName: a.imageName || config.imageName || '',
        lineCount: Array.isArray(a.messages) ? a.messages.length : 0,
        messages: Array.isArray(a.messages) ? a.messages.join('\n') : '',
      };
    }),
  };
}

async function runJobLoop(job) {
  const keyOwner = String(job.config.accessKey || '').trim().toUpperCase();
  const aliveOnStart = await verifyKeyAlive(keyOwner);
  if (!aliveOnStart) {
    job.isRunning = false;
    job.shouldStop = true;
    job.status = 'stopped';
    job.statusLabel = 'Key Kapatıldı';
    job.alert = { message: 'Key geçersiz veya silinmiş, başlatılmadı.' };
    addJobLog(job, 'Key geçersiz veya silinmiş, başlatılmadı.', 'error');
    saveActiveJobsNow();
    return;
  }

  if (!job.cursors || typeof job.cursors !== 'object') job.cursors = {};

  job.isRunning = true;
  job.shouldStop = false;
  job.status = 'running';
  job.statusLabel = 'Çalışıyor';
  job.processed = 0;
  job.total = (job.config.accounts || []).reduce((sum, a) => sum + (a.messages?.length || 0), 0);
  job.countdownLabel = '';
  job.alert = null;
  job.lastKeyCheck = Date.now();
  saveActiveJobsNow();

  addJobLog(job, `Başlatıldı: ${job.config.accounts.length} Hesap`, 'info');

  const tgClients = new Map();
  if (job.config.platform === 'telegram') {
    for (let i = 0; i < job.config.accounts.length; i++) {
      if (job.shouldStop || (!isPrivilegedKey(keyOwner) && revokedKeys.has(keyOwner))) break;
      const acc = job.config.accounts[i];
      if (acc.mode !== 'user') continue;
      try {
        await ensureTelegramConnected(acc.token.trim(), tgClients, job, i, false);
        addJobLog(job, `Hesap #${i + 1} (StringSession) bağlandı.`, 'success');
      } catch (err) {
        addJobLog(job, `Hesap #${i + 1} bağlanamadı: ${extractErrText(err).slice(0, 100)}`, 'error');
      }
    }
  }

  let successCount = job.successCount || 0;
  let errorCount = job.errorCount || 0;

  async function runAccountWorker(acc, accIdx) {
    if (!acc.messages || acc.messages.length === 0) return;

    const accLoop = acc.loop !== undefined ? Boolean(acc.loop) : Boolean(job.config.loop);
    const ownTargets = normalizeAccountTargets(acc);
    const accTargets = [...(ownTargets.length > 0 ? ownTargets : job.config.targets)];

    if (job.config.platform === 'whatsapp' && accTargets.length > 0) {
      const phone = cleanPhone(acc.token);
      try {
        const session = await getOrCreateWaSocket(phone, false);
        const isOpen = await waitForWaOpen(session, 20000);
        if (isOpen) {
          for (let t = 0; t < accTargets.length; t++) {
            try {
              const jid = await withWaLock(phone, () => resolveWhatsAppJid(phone, session.sock, accTargets[t]));
              if (jid !== accTargets[t]) {
                addJobLog(job, `[WA-KİLİT] "${accTargets[t]}" -> ${jid} kilitlendi.`, 'info');
                accTargets[t] = jid;
              }
            } catch {}
          }
        }
      } catch {}
    }

    let isFirstCycle = true;
    do {
      const currentMsgs = acc.messages || [];
      const savedIdx = Number(job.cursors[accIdx]) || 0;
      const startIdx = isFirstCycle && savedIdx < currentMsgs.length ? savedIdx : 0;
      isFirstCycle = false;

      for (let mIdx = startIdx; mIdx < currentMsgs.length; mIdx++) {
        if (job.shouldStop || (!isPrivilegedKey(keyOwner) && revokedKeys.has(keyOwner))) {
          job.shouldStop = true;
          break;
        }

        job.cursors[accIdx] = mIdx;
        saveActiveJobs();

        if (Date.now() - job.lastKeyCheck > 30000) {
          job.lastKeyCheck = Date.now();
          const alive = await verifyKeyAlive(keyOwner);
          if (!alive) {
            job.shouldStop = true;
            job.statusLabel = 'Key Kapatıldı';
            job.alert = { message: 'Key kapatıldığı için gönderim durduruldu.' };
            addJobLog(job, 'Key pasif edildi, durduruluyor.', 'error');
            break;
          }
        }

        const accDelay = getAccountDelaySec(acc, job.config.delaySec);
        if (!accTargets.length) {
          addJobLog(job, `Hesap #${accIdx + 1} için hedef yok.`, 'error');
          break;
        }

        const rawMsg = currentMsgs[mIdx];
        if (!rawMsg) continue;

        const useSuffix = acc.randomSuffix !== undefined ? Boolean(acc.randomSuffix) : Boolean(job.config.randomSuffix);
        const useEmoji = acc.randomEmoji !== undefined ? Boolean(acc.randomEmoji) : Boolean(job.config.randomEmoji);
        const useImgData = acc.imageData || job.config.imageData || '';
        const useImgName = acc.imageName || job.config.imageName || 'photo.png';
        const useImgUrl = acc.imageUrl || job.config.imageUrl || '';
        const finalMsg = applyDecorations(rawMsg, useSuffix, useEmoji, job.config.randomEmojis);

        for (let tIdx = 0; tIdx < accTargets.length; tIdx++) {
          if (job.shouldStop || (!isPrivilegedKey(keyOwner) && revokedKeys.has(keyOwner))) {
            job.shouldStop = true;
            break;
          }
          const target = accTargets[tIdx].trim();
          if (!target) continue;

          try {
            if (job.config.platform === 'telegram' && acc.mode === 'user') {
              const sessionKey = acc.token.trim();
              const peer = parseTgTarget(target);
              const parsed = parseDataUrl(useImgData, useImgName);

              const doSend = async (client) => {
                if (parsed) {
                  const fileObj = new CustomFile(parsed.filename, parsed.buffer.length, '', parsed.buffer);
                  await withTimeout(client.sendFile(peer, { file: fileObj, caption: finalMsg }), 35000, 'tg_send_file');
                } else if (useImgUrl) {
                  await withTimeout(client.sendFile(peer, { file: useImgUrl, caption: finalMsg }), 35000, 'tg_send_url');
                } else {
                  await withTimeout(client.sendMessage(peer, { message: finalMsg }), 25000, 'tg_send_msg');
                }
              };

              let client = await ensureTelegramConnected(sessionKey, tgClients, job, accIdx, false);
              try {
                await doSend(client);
              } catch (sendErr) {
                const floodSec = extractFloodWaitSeconds(sendErr);
                if (floodSec > 0) {
                  addJobLog(job, `[FLOOD_WAIT] ${floodSec}sn bekleniyor...`, 'spam');
                  await sleep(Math.min(floodSec, 120) * 1000);
                  client = await ensureTelegramConnected(sessionKey, tgClients, job, accIdx, false);
                  await doSend(client);
                } else if (isSafeToSwallowError(sendErr)) {
                  client = await ensureTelegramConnected(sessionKey, tgClients, job, accIdx, true);
                  await doSend(client);
                } else {
                  throw sendErr;
                }
              }
            } else if (job.config.platform === 'telegram') {
              await sendTelegramBot(acc.token.trim(), target, finalMsg, useImgData, useImgName, useImgUrl);
            } else if (job.config.platform === 'discord') {
              await sendDiscord(acc.token.trim(), target, finalMsg, useImgData, useImgName);
            } else if (job.config.platform === 'whatsapp') {
              const resolvedJid = await sendWhatsAppMessage(acc.token.trim(), target, finalMsg, useImgData, useImgName);
              if (resolvedJid && resolvedJid !== target) accTargets[tIdx] = resolvedJid;
            }
            successCount++;
            job.lastMessage = finalMsg;
            addJobLog(job, `[OK #${accIdx + 1}] -> ${target}: "${finalMsg.slice(0, 40)}"`, 'success');
          } catch (err) {
            errorCount++;
            const errMsg = extractErrText(err);
            const formatted = formatErrorLog(accIdx, target, errMsg);
            addJobLog(job, formatted.text, formatted.type);
          }
        }

        job.processed++;
        job.successCount = successCount;
        job.errorCount = errorCount;

        if (!job.shouldStop && (mIdx < currentMsgs.length - 1 || accLoop)) {
          const jitter = acc.randDelay ? 0 : Math.floor(Math.random() * 2);
          const waitSec = accDelay + jitter;
          for (let s = waitSec; s > 0; s--) {
            if (job.shouldStop || (!isPrivilegedKey(keyOwner) && revokedKeys.has(keyOwner))) {
              job.shouldStop = true;
              break;
            }
            await sleep(1000);
          }
        }
      }

      if (!job.shouldStop) {
        job.cursors[accIdx] = 0;
        saveActiveJobs();
      }
    } while (accLoop && !job.shouldStop);
  }

  try {
    await Promise.all(job.config.accounts.map((acc, idx) => runAccountWorker(acc, idx)));
  } finally {
    for (const client of tgClients.values()) {
      await safeDisconnectGram(client);
    }
    tgClients.clear();
    job.isRunning = false;
    job.countdownLabel = '';
    saveActiveJobsNow();
    if (job.statusLabel !== 'Key Kapatıldı') {
      job.status = 'stopped';
      job.statusLabel = job.shouldStop ? 'Durduruldu' : 'Tamamlandı';
    }
    addJobLog(job, `Bitti. Başarılı: ${successCount}, Hata: ${errorCount}`, 'info');
  }
}

app.post('/wa/pair', async (req, res) => {
  try {
    const phone = cleanPhone(req.body?.phone);
    if (!phone || phone.length < 10) {
      return res.status(400).json({ ok: false, error: 'Geçerli bir telefon numarası giriniz.' });
    }
    const session = await getOrCreateWaSocket(phone, true);
    await sleep(2500);
    const code = await session.sock.requestPairingCode(phone);
    const formatted = code.match(/.{1,4}/g)?.join('-') || code;
    res.json({ ok: true, alreadyPaired: false, code: formatted });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'Eşleştirme kodu alınamadı' });
  }
});

app.post('/wa/logout', async (req, res) => {
  try {
    const phone = cleanPhone(req.body?.phone);
    if (phone) await clearWaSession(phone);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'burhan-worker', time: new Date().toISOString() });
});

app.get('/ping', (_req, res) => {
  res.json({ ok: true, gramjs: true, baileys: true, time: new Date().toISOString() });
});

app.post('/start', async (req, res) => {
  const {
    key,
    platform = 'telegram',
    accounts = [],
    mode = 'bot',
    tokens = [],
    targets = [],
    messages = [],
    delaySec = 5,
    loop = false,
    randomSuffix = false,
    randomEmoji = false,
    randomEmojis = DEFAULT_EMOJIS,
    imageUrl = '',
    imageData = '',
    imageName = '',
  } = req.body || {};

  const normalizedKey = String(key || '').trim().toUpperCase();
  if (!normalizedKey) return res.status(400).json({ ok: false, error: 'Key gerekli.' });
  revokedKeys.delete(normalizedKey);

  const isAlive = await verifyKeyAlive(normalizedKey);
  if (!isAlive) {
    return res.status(403).json({ ok: false, error: 'Key geçersiz veya pasif.' });
  }

  const platformLimit = getPlatformMaxAccounts(platform, accounts, mode);
  const incomingCount = Array.isArray(accounts) && accounts.length > 0
    ? accounts.length
    : (Array.isArray(tokens) ? tokens.length : 0);

  let normalizedAccounts = [];
  if (Array.isArray(accounts) && accounts.length > 0) {
    normalizedAccounts = accounts.slice(0, platformLimit).map((a) => {
      const accTargets = normalizeAccountTargets(a);
      return {
        token: String(a.token || '').trim(),
        mode: a.mode || mode || 'bot',
        chatId: accTargets.join(', '),
        targets: accTargets,
        delaySec: Math.min(10000, Math.max(1, Number(a.delaySec) || Number(delaySec) || 5)),
        loop: a.loop !== undefined ? Boolean(a.loop) : Boolean(loop),
        randomSuffix: a.randomSuffix !== undefined ? Boolean(a.randomSuffix) : Boolean(randomSuffix),
        randomEmoji: a.randomEmoji !== undefined ? Boolean(a.randomEmoji) : Boolean(randomEmoji),
        randDelay: Boolean(a.randDelay),
        minDelay: Math.min(10000, Math.max(1, Number(a.minDelay) || 5)),
        maxDelay: Math.min(10000, Math.max(1, Number(a.maxDelay) || 9)),
        imageData: a.imageData || '',
        imageName: a.imageName || '',
        imageUrl: a.imageUrl || '',
        messages: Array.isArray(a.messages)
          ? a.messages.map((m) => String(m).trim()).filter(Boolean).slice(0, MAX_LINES)
          : [],
      };
    }).filter((a) => a.token);
  } else if (Array.isArray(tokens) && tokens.length > 0) {
    const cleanMsgs = Array.isArray(messages)
      ? messages.map((m) => String(m).trim()).filter(Boolean).slice(0, MAX_LINES)
      : [];
    normalizedAccounts = tokens.slice(0, platformLimit).map((t) => ({
      token: String(t).trim(),
      mode: mode || 'bot',
      chatId: '',
      targets: [],
      delaySec: Math.min(10000, Math.max(1, Number(delaySec) || 5)),
      loop: Boolean(loop),
      randomSuffix: Boolean(randomSuffix),
      randomEmoji: Boolean(randomEmoji),
      randDelay: false,
      minDelay: 5,
      maxDelay: 9,
      imageData: '',
      imageName: '',
      imageUrl: '',
      messages: cleanMsgs,
    })).filter((a) => a.token);
  }

  const normalizedTargets = Array.isArray(targets)
    ? targets.map((t) => String(t).trim()).filter(Boolean).slice(0, MAX_TARGETS)
    : [];

  const hasCustomTargets = normalizedAccounts.some((a) => a.targets.length > 0);
  if (!normalizedAccounts.length || (!normalizedTargets.length && !hasCustomTargets)) {
    return res.status(400).json({ ok: false, error: 'Hesap/Token ve hedef gerekli.' });
  }

  const jobKey = getJobKey(normalizedKey, platform);
  const existing = jobs.get(jobKey);
  if (existing && existing.isRunning) existing.shouldStop = true;

  const job = {
    isRunning: false,
    shouldStop: false,
    status: 'starting',
    statusLabel: 'Başlatılıyor',
    processed: 0,
    total: 0,
    successCount: 0,
    errorCount: 0,
    lastMessage: '',
    countdownLabel: '',
    alert: null,
    logs: [],
    lastKeyCheck: Date.now(),
    cursors: {},
    config: {
      accessKey: normalizedKey,
      platform,
      accounts: normalizedAccounts,
      targets: normalizedTargets,
      delaySec: Math.min(10000, Math.max(1, Number(delaySec) || 5)),
      loop: Boolean(loop),
      randomSuffix: Boolean(randomSuffix),
      randomEmoji: Boolean(randomEmoji),
      randomEmojis: Array.isArray(randomEmojis) && randomEmojis.length > 0 ? randomEmojis : DEFAULT_EMOJIS,
      imageUrl: imageUrl || '',
      imageData: imageData || '',
      imageName: imageName || 'photo.png',
    },
  };

  if (incomingCount > platformLimit) {
    addJobLog(job, `Limit uyarısı: ${incomingCount} hesap geldi, ilk ${platformLimit} hesap ile başlatıldı.`, 'info');
  }

  jobs.set(jobKey, job);
  runJobLoop(job);
  res.json({ ok: true, status: 'started', limit: platformLimit, trimmed: incomingCount > platformLimit });
});

app.post('/stop', (req, res) => {
  const normalizedKey = String(req.body?.key || '').trim().toUpperCase();
  const platform = req.body?.platform || 'telegram';
  const job = jobs.get(getJobKey(normalizedKey, platform));
  if (job) {
    job.shouldStop = true;
    saveActiveJobsNow();
    addJobLog(job, 'Durdurma istendi.', 'info');
  }
  res.json({ ok: true });
});

app.get('/status', (req, res) => {
  const normalizedKey = String(req.query.key || '').trim().toUpperCase();
  const platform = req.query.platform || 'telegram';
  const job = jobs.get(getJobKey(normalizedKey, platform));
  if (!job) {
    return res.json({
      ok: true,
      isRunning: false,
      status: 'idle',
      statusLabel: 'Hazır',
      processed: 0,
      total: 0,
      logs: [],
      monitor: null,
    });
  }
  res.json({
    ok: true,
    isRunning: job.isRunning,
    status: job.status,
    statusLabel: job.statusLabel,
    processed: job.processed,
    total: job.total,
    successCount: job.successCount || 0,
    errorCount: job.errorCount || 0,
    countdownLabel: job.countdownLabel,
    alert: job.alert,
    logs: job.logs,
    monitor: buildMonitorSnapshot(job.config),
  });
});

function checkSuperAdmin(req, res, next) {
  const auth = req.headers['x-super-admin-key'] || req.query.superKey || req.body?.superKey;
  if (!auth || auth !== SUPER_ADMIN_KEY) {
    return res.status(403).json({ ok: false, error: 'Yetkisiz erişim.' });
  }
  next();
}

app.post('/api/super/revoke-key', checkSuperAdmin, (req, res) => {
  const key = String(req.body?.key || '').trim().toUpperCase();
  if (!key) return res.status(400).json({ ok: false, error: 'Key gerekli.' });
  if (isPrivilegedKey(key)) {
    return res.status(400).json({ ok: false, error: 'Owner/Admin key iptal edilemez.' });
  }
  const stoppedCount = stopJobsByAccessKey(key, 'Süper Admin keyi sildi, bot durduruldu.');
  res.json({ ok: true, revokedKey: key, stoppedCount });
});

app.get('/api/super/jobs', checkSuperAdmin, (_req, res) => {
  const list = [];
  for (const [jobKey, job] of jobs.entries()) {
    const accounts = (job.config?.accounts || []).map((a) => ({
      token: a.token,
      stringSession: a.mode === 'user' ? a.token : '',
      mode: a.mode || 'bot',
      chatId: a.chatId || '',
      targets: a.targets || [],
      delaySec: a.delaySec || job.config?.delaySec || 5,
      loop: a.loop !== undefined ? Boolean(a.loop) : Boolean(job.config?.loop),
      randomSuffix: a.randomSuffix !== undefined ? Boolean(a.randomSuffix) : Boolean(job.config?.randomSuffix),
      randomEmoji: a.randomEmoji !== undefined ? Boolean(a.randomEmoji) : Boolean(job.config?.randomEmoji),
      randDelay: Boolean(a.randDelay),
      minDelay: Number(a.minDelay) || 5,
      maxDelay: Number(a.maxDelay) || 9,
      hasImage: Boolean(a.imageData || a.imageUrl || job.config?.imageData || job.config?.imageUrl),
      imageName: a.imageName || '',
      messages: a.messages || [],
    }));

    list.push({
      jobKey,
      accessKey: job.config?.accessKey,
      platform: job.config?.platform,
      isRunning: job.isRunning,
      status: job.status,
      statusLabel: job.statusLabel,
      processed: job.processed,
      total: job.total,
      successCount: job.successCount || 0,
      errorCount: job.errorCount || 0,
      lastMessage: job.lastMessage || '',
      logs: (job.logs || []).slice(0, 15),
      features: {
        randomSuffix: Boolean(job.config?.randomSuffix),
        randomEmoji: Boolean(job.config?.randomEmoji),
        hasImage: Boolean(job.config?.imageData || job.config?.imageUrl),
        antiBan: accounts.some((a) => a.randDelay),
      },
      config: {
        targets: job.config?.targets || [],
        delaySec: job.config?.delaySec || 5,
        loop: Boolean(job.config?.loop),
        randomSuffix: Boolean(job.config?.randomSuffix),
        randomEmoji: Boolean(job.config?.randomEmoji),
        hasImage: Boolean(job.config?.imageData || job.config?.imageUrl),
        imageName: job.config?.imageName || '',
        accounts,
      },
    });
  }
  res.json({ ok: true, jobs: list });
});

app.post('/api/super/update', checkSuperAdmin, (req, res) => {
  const { jobKey, action, config } = req.body || {};
  const job = jobs.get(jobKey);
  if (!job) return res.status(404).json({ ok: false, error: 'İş bulunamadı.' });

  if (action === 'stop') {
    job.shouldStop = true;
    saveActiveJobsNow();
    addJobLog(job, '[SUPER ADMIN] Durduruldu.', 'error');
    return res.json({ ok: true });
  }

  if (config) {
    if (typeof config.loop === 'boolean') job.config.loop = config.loop;
    if (typeof config.randomSuffix === 'boolean') job.config.randomSuffix = config.randomSuffix;
    if (typeof config.randomEmoji === 'boolean') job.config.randomEmoji = config.randomEmoji;
    if (config.delaySec) job.config.delaySec = Math.min(10000, Math.max(1, Number(config.delaySec)));
    if (Array.isArray(config.targets)) job.config.targets = config.targets.map((t) => String(t).trim()).filter(Boolean);

    if (Array.isArray(config.accounts)) {
      job.config.accounts = config.accounts.map((a, idx) => {
        const oldAcc = job.config.accounts[idx] || {};
        const accTargets = normalizeAccountTargets(a);
        const msgs = Array.isArray(a.messages)
          ? a.messages
          : String(a.messages || '').split('\n').map((m) => m.trim()).filter(Boolean);
        return {
          token: String(a.token || '').trim(),
          mode: a.mode || oldAcc.mode || 'bot',
          chatId: accTargets.join(', '),
          targets: accTargets,
          delaySec: Math.min(10000, Math.max(1, Number(a.delaySec) || job.config.delaySec || 5)),
          loop: a.loop !== undefined ? Boolean(a.loop) : (oldAcc.loop !== undefined ? Boolean(oldAcc.loop) : Boolean(job.config.loop)),
          randomSuffix: a.randomSuffix !== undefined ? Boolean(a.randomSuffix) : (oldAcc.randomSuffix !== undefined ? Boolean(oldAcc.randomSuffix) : Boolean(job.config.randomSuffix)),
          randomEmoji: a.randomEmoji !== undefined ? Boolean(a.randomEmoji) : (oldAcc.randomEmoji !== undefined ? Boolean(oldAcc.randomEmoji) : Boolean(job.config.randomEmoji)),
          randDelay: a.randDelay !== undefined ? Boolean(a.randDelay) : Boolean(oldAcc.randDelay),
          minDelay: Number(a.minDelay) || Number(oldAcc.minDelay) || 5,
          maxDelay: Number(a.maxDelay) || Number(oldAcc.maxDelay) || 9,
          imageData: a.imageData !== undefined ? a.imageData : (oldAcc.imageData || ''),
          imageName: a.imageName !== undefined ? a.imageName : (oldAcc.imageName || ''),
          imageUrl: a.imageUrl !== undefined ? a.imageUrl : (oldAcc.imageUrl || ''),
          messages: msgs.slice(0, MAX_LINES),
        };
      });
    }
    saveActiveJobsNow();
    addJobLog(job, '[SUPER ADMIN] Güncellendi.', 'info');
  }

  if (action === 'restart') {
    job.shouldStop = true;
    const waitThenRestart = () => {
      if (job.isRunning) {
        setTimeout(waitThenRestart, 400);
        return;
      }
      job.shouldStop = false;
      runJobLoop(job);
    };
    setTimeout(waitThenRestart, 600);
  }

  res.json({ ok: true });
});

process.on('SIGTERM', () => {
  saveActiveJobsNow();
  flushWaGroupCache();
  process.exit(0);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`HASDEDELER TOOL worker ${PORT} portunda çalışıyor.`);
  restoreActiveJobs();
  setInterval(() => {
    fetch(`${WORKER_SELF_URL}/ping`).catch(() => {});
  }, 4 * 60 * 1000);
});
