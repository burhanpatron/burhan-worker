const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const { TelegramClient } = require('telegram');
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

const PORT = process.env.PORT || 3000;
const RENDER_URL = process.env.RENDER_EXTERNAL_URL || 'https://burhan-worker-production.up.railway.app';
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://umbdtlrknqqxcxqmzdjv.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || 'sb_publishable_LAGLD75oxa3zpmUZk-GolA_Ictsn7Ck';

const SUPER_ADMIN_KEY = process.env.SUPER_ADMIN_KEY || 'burhan_super_gizli_2026';

const TG_API_ID = parseInt(process.env.TG_API_ID || '39356601', 10);
const TG_API_HASH = process.env.TG_API_HASH || '1c90ca135411336c51bcc1e15693c846';

const MAX_ACCOUNTS = 30;
const MAX_TARGETS = 10;
const MAX_LINES = 95000;
const DEFAULT_EMOJIS = ['🚀', '🔥', '💫', '🏆', '🎁', '🔞', '🔊', '🏴‍☠️'];
const JOBS_FILE = path.join(__dirname, 'active_jobs.json');
const WA_AUTH_DIR = path.join(__dirname, 'wa_auth');
const WA_GROUP_CACHE_FILE = path.join(__dirname, 'wa_group_cache.json');

if (!fs.existsSync(WA_AUTH_DIR)) fs.mkdirSync(WA_AUTH_DIR, { recursive: true });

function isSignalOrDecryptError(msg) {
  return /sessioncipher|libsignal|bad mac|decrypt|prekey|no matching sessions|message counter|sender key|ratchet|timeout|not connected|connection/i.test(
    String(msg || '')
  );
}

process.on('unhandledRejection', (reason) => {
  const msg = String(reason?.message || reason || '');
  if (isSignalOrDecryptError(msg)) {
    console.warn('[GUARD-REJECTION] Yakalanan hata (servis devam ediyor):', msg);
  } else {
    console.error('[UNHANDLED]', msg);
  }
});

process.on('uncaughtException', (err) => {
  const msg = String(err?.message || err || '');
  if (isSignalOrDecryptError(msg)) {
    console.warn('[GUARD-EXCEPTION] Yakalanan kritik hata (servis ayakta):', msg);
    return;
  }
  console.error('[UNCAUGHT]', msg);
});

const jobs = new Map();
const waSessions = new Map();
const waLocks = new Map();

// WhatsApp Grup JID Cache: "phone::normalizedName" -> "120363...@g.us"
let waGroupCache = new Map();
function loadWaGroupCache() {
  try {
    if (!fs.existsSync(WA_GROUP_CACHE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(WA_GROUP_CACHE_FILE, 'utf8') || '{}');
    waGroupCache = new Map(Object.entries(raw));
  } catch {}
}
function saveWaGroupCache() {
  try {
    const obj = Object.fromEntries(waGroupCache.entries());
    fs.writeFileSync(WA_GROUP_CACHE_FILE, JSON.stringify(obj));
  } catch {}
}
loadWaGroupCache();

function withWaLock(phone, fn) {
  const prev = waLocks.get(phone) || Promise.resolve();
  const next = prev.then(fn, fn);
  const safeNext = next.catch(() => {});
  waLocks.set(phone, safeNext);
  return next;
}

function cleanPhone(raw) {
  return String(raw || '').replace(/\D/g, '');
}

function trTimeNow() {
  return new Date().toLocaleTimeString('tr-TR', { timeZone: 'Europe/Istanbul', hour12: false });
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
    const timer = setTimeout(() => resolve(sessionObj), 18000);
    sock.ev.on('connection.update', (u) => {
      if (u.connection === 'open') {
        clearTimeout(timer);
        resolve(sessionObj);
      }
    });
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
    await new Promise((r) => setTimeout(r, 500));
  }
  return sessionObj.ready;
}

async function resolveWhatsAppJid(phone, sock, targetNameOrJid) {
  const raw = String(targetNameOrJid || '').trim();
  if (!raw) throw new Error('Hedef boş');

  // Zaten JID ise direkt kilitli döndür
  if (raw.includes('@g.us') || raw.includes('@s.whatsapp.net')) {
    return raw;
  }

  const cacheKey = `${phone}::${raw.toLowerCase()}`;
  const cachedJid = waGroupCache.get(cacheKey);
  if (cachedJid) {
    return cachedJid;
  }

  // İlk kez isimle aranırsa grubu bul ve JID'i kalıcı olarak kilitle
  const groups = await sock.groupFetchAllParticipating();
  const targetLower = raw.toLowerCase();
  const found =
    Object.values(groups).find((g) => (g.subject || '').toLowerCase() === targetLower) ||
    Object.values(groups).find((g) => (g.subject || '').toLowerCase().includes(targetLower));

  if (!found) {
    throw new Error(`WhatsApp grubu bulunamadı: "${raw}"`);
  }

  waGroupCache.set(cacheKey, found.id);
  saveWaGroupCache();
  return found.id;
}

async function sendWhatsAppMessage(rawPhone, targetNameOrJid, text, imageData, imageName) {
  const phone = cleanPhone(rawPhone);
  return withWaLock(phone, async () => {
    const session = await getOrCreateWaSocket(phone, false);
    const isOpen = await waitForWaOpen(session, 20000);
    if (!isOpen) {
      throw new Error('WhatsApp bağlantısı açık değil. Yeniden bağlanıyor.');
    }
    const sock = session.sock;
    const jid = await resolveWhatsAppJid(phone, sock, targetNameOrJid);

    const parsed = parseDataUrl(imageData, imageName);
    if (parsed) {
      await sock.sendMessage(jid, {
        image: parsed.buffer,
        caption: text,
        mimetype: parsed.mime,
      });
    } else {
      await sock.sendMessage(jid, { text });
    }
    return jid;
  });
}

async function ensureTelegramConnected(sessionStr, tgClients, job, accIdx) {
  let client = tgClients.get(sessionStr);
  if (!client) {
    client = new TelegramClient(new StringSession(sessionStr), TG_API_ID, TG_API_HASH, {
      connectionRetries: 10,
      autoReconnect: true,
      retryDelay: 2000,
    });
    await client.connect();
    tgClients.set(sessionStr, client);
    return client;
  }
  if (!client.connected) {
    addJobLog(job, `[OTO-BAĞLANMA] Hesap #${accIdx + 1} bağlantısı koptu, yeniden bağlanılıyor...`, 'info');
    try {
      await client.connect();
    } catch {
      try { await client.disconnect(); } catch {}
      client = new TelegramClient(new StringSession(sessionStr), TG_API_ID, TG_API_HASH, {
        connectionRetries: 10,
        autoReconnect: true,
        retryDelay: 2000,
      });
      await client.connect();
      tgClients.set(sessionStr, client);
    }
    addJobLog(job, `[OTO-BAĞLANMA] Hesap #${accIdx + 1} tekrar bağlandı.`, 'success');
  }
  return client;
}

function getJobKey(key, platform) {
  return `${key}::${platform}`;
}

function saveActiveJobs() {
  try {
    const data = {};
    for (const [k, job] of jobs.entries()) {
      if (job.isRunning && !job.shouldStop) data[k] = job.config;
    }
    fs.writeFileSync(JOBS_FILE, JSON.stringify(data));
  } catch {}
}

function restoreActiveJobs() {
  try {
    if (!fs.existsSync(JOBS_FILE)) return;
    const raw = fs.readFileSync(JOBS_FILE, 'utf8');
    const saved = JSON.parse(raw || '{}');
    for (const [jobKey, config] of Object.entries(saved)) {
      if (!config || !Array.isArray(config.accounts) || config.accounts.length === 0) continue;
      const job = {
        isRunning: false,
        shouldStop: false,
        status: 'starting',
        statusLabel: 'Otomatik Kurtarıldı',
        processed: 0,
        total: 0,
        successCount: 0,
        errorCount: 0,
        lastMessage: '',
        countdownLabel: '',
        alert: null,
        logs: [],
        lastKeyCheck: Date.now(),
        config,
      };
      jobs.set(jobKey, job);
      addJobLog(job, 'Sunucu restart sonrası iş otomatik olarak yeniden başlatıldı!', 'info');
      runJobLoop(job);
    }
  } catch {}
}

function addJobLog(job, message, type = 'info') {
  const time = trTimeNow();
  job.logs.unshift({ time, message, type });
  if (job.logs.length > 100) job.logs.pop();
}

function formatErrorLog(accIdx, target, errMsg) {
  const s = String(errMsg || '');
  if (/flood_wait|peer_flood|too many requests|rate limit|\b429\b|spam|slowmode_wait/i.test(s)) {
    return {
      text: `[HATA #${accIdx + 1}] -> ${target}: [! SPAM TESPİTİ !]`,
      type: 'spam',
    };
  }
  if (/not enough rights|chat_send_plain_forbidden|chat_write_forbidden|user_banned_in_channel|restricted|muted|missing permissions|cannot send messages|forbidden/i.test(s)) {
    return {
      text: `[HATA #${accIdx + 1}] -> ${target}: [! MUTE TESPİTİ !]`,
      type: 'mute',
    };
  }
  return {
    text: `[HATA #${accIdx + 1}] -> ${target}: ${s}`,
    type: 'error',
  };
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

function getAccountDelaySec(acc, fallbackDelay = 2) {
  if (acc.randDelay) {
    const min = Math.max(1, Number(acc.minDelay) || 3);
    const max = Math.max(min, Number(acc.maxDelay) || 8);
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }
  return Math.max(1, Number(acc.delaySec) || Number(fallbackDelay) || 2);
}

async function verifyKeyAlive(accessKey) {
  if (!SUPABASE_URL || !SUPABASE_KEY || SUPABASE_URL.includes('your-project')) return true;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/verify_and_lock_key`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
      },
      body: JSON.stringify({ input_key: accessKey }),
    });
    if (!res.ok) return true;
    const data = await res.json();
    if (typeof data === 'boolean') return data;
    if (data && typeof data.valid === 'boolean') return data.valid;
    return true;
  } catch {
    return true;
  }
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
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Discord ${res.status}: ${errText.slice(0, 120)}`);
    }
    return;
  }

  const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ content: text }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Discord ${res.status}: ${errText.slice(0, 120)}`);
  }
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
        delaySec: Math.max(1, Number(a.delaySec) || Number(config.delaySec) || 2),
        loop: a.loop !== undefined ? Boolean(a.loop) : Boolean(config.loop),
        randomSuffix: a.randomSuffix !== undefined ? Boolean(a.randomSuffix) : Boolean(config.randomSuffix),
        randomEmoji: a.randomEmoji !== undefined ? Boolean(a.randomEmoji) : Boolean(config.randomEmoji),
        randDelay: Boolean(a.randDelay),
        minDelay: Number(a.minDelay) || 3,
        maxDelay: Number(a.maxDelay) || 8,
        hasImage: Boolean(a.imageData || a.imageUrl || config.imageData || config.imageUrl),
        imageName: a.imageName || config.imageName || '',
        lineCount: Array.isArray(a.messages) ? a.messages.length : 0,
        messages: Array.isArray(a.messages) ? a.messages.join('\n') : '',
      };
    }),
  };
}

async function runJobLoop(job) {
  job.isRunning = true;
  job.shouldStop = false;
  job.status = 'running';
  job.statusLabel = 'Çalışıyor';
  job.processed = 0;
  job.total = (job.config.accounts || []).reduce((sum, a) => sum + (a.messages?.length || 0), 0);
  job.countdownLabel = '';
  job.alert = null;
  job.lastKeyCheck = Date.now();
  saveActiveJobs();

  addJobLog(job, `Başlatıldı: ${job.config.accounts.length} Hesap`, 'info');

  const tgClients = new Map();
  if (job.config.platform === 'telegram') {
    for (let i = 0; i < job.config.accounts.length; i++) {
      if (job.shouldStop) break;
      const acc = job.config.accounts[i];
      if (acc.mode !== 'user') continue;
      const sessionStr = acc.token.trim();
      try {
        await ensureTelegramConnected(sessionStr, tgClients, job, i);
        addJobLog(job, `Hesap #${i + 1} (StringSession) bağlandı.`, 'success');
      } catch (err) {
        addJobLog(job, `Hesap #${i + 1} bağlanamadı: ${err.message}`, 'error');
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

    // WhatsApp için hedef isimlerini ilk başta JID'e kilitle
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
                addJobLog(job, `[WA-KİLİT] "${accTargets[t]}" -> ${jid} kilitlendi (isim değişse de devam).`, 'info');
                accTargets[t] = jid;
              }
            } catch {}
          }
        }
      } catch {}
    }

    addJobLog(
      job,
      `Hesap #${accIdx + 1} başlatıldı (${acc.randDelay ? `${acc.minDelay}-${acc.maxDelay} sn rastgele` : `${Math.max(1, Number(acc.delaySec) || 2)} sn`}, ${acc.messages.length} mesaj)`,
      'info'
    );

    do {
      const currentMsgs = acc.messages || [];
      for (let mIdx = 0; mIdx < currentMsgs.length; mIdx++) {
        if (job.shouldStop) break;

        if (Date.now() - job.lastKeyCheck > 20000) {
          job.lastKeyCheck = Date.now();
          const alive = await verifyKeyAlive(job.config.accessKey);
          if (!alive) {
            job.shouldStop = true;
            job.statusLabel = 'Key Kapatıldı';
            job.alert = { message: 'Erişim anahtarınız yönetici tarafından kapatıldığı için gönderim durduruldu.' };
            addJobLog(job, '7/24 Kill-Switch: Key pasif edildi, durduruluyor.', 'error');
            break;
          }
        }

        const accDelay = getAccountDelaySec(acc, job.config.delaySec);

        if (!accTargets || accTargets.length === 0) {
          addJobLog(job, `Hesap #${accIdx + 1} için hedef / özel Chat ID yok, atlandı.`, 'error');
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
          if (job.shouldStop) break;
          const target = accTargets[tIdx].trim();
          if (!target) continue;

          try {
            if (job.config.platform === 'telegram' && acc.mode === 'user') {
              const client = await ensureTelegramConnected(acc.token.trim(), tgClients, job, accIdx);
              const parsed = parseDataUrl(useImgData, useImgName);
              if (parsed) {
                const fileObj = new CustomFile(parsed.filename, parsed.buffer.length, '', parsed.buffer);
                await client.sendFile(target, { file: fileObj, caption: finalMsg });
              } else if (useImgUrl) {
                await client.sendFile(target, { file: useImgUrl, caption: finalMsg });
              } else {
                await client.sendMessage(target, { message: finalMsg });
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
            const errMsg = String(err?.message || err || '');
            const formatted = formatErrorLog(accIdx, target, errMsg);
            addJobLog(job, formatted.text, formatted.type);

            if (job.config.platform === 'telegram' && acc.mode === 'user' && (errMsg.includes('TIMEOUT') || errMsg.includes('Not connected'))) {
              try {
                const oldClient = tgClients.get(acc.token.trim());
                if (oldClient) await oldClient.disconnect();
              } catch {}
              tgClients.delete(acc.token.trim());
            }
          }
        }

        job.processed++;
        job.successCount = successCount;
        job.errorCount = errorCount;

        if (!job.shouldStop && (mIdx < currentMsgs.length - 1 || accLoop)) {
          for (let s = accDelay; s > 0; s--) {
            if (job.shouldStop) break;
            await new Promise((r) => setTimeout(r, 1000));
          }
        }
      }
    } while ((acc.loop !== undefined ? Boolean(acc.loop) : Boolean(job.config.loop)) && !job.shouldStop);
  }

  try {
    await Promise.all(job.config.accounts.map((acc, idx) => runAccountWorker(acc, idx)));
  } finally {
    for (const client of tgClients.values()) {
      try { await client.disconnect(); } catch {}
    }
    job.isRunning = false;
    job.countdownLabel = '';
    saveActiveJobs();
    if (job.statusLabel !== 'Key Kapatıldı') {
      job.status = 'stopped';
      job.statusLabel = job.shouldStop ? 'Durduruldu' : 'Tamamlandı';
    }
    addJobLog(job, `Bitti. Başarılı: ${successCount}, Hata: ${errorCount}`, 'info');
  }
}

/* ==================== WHATSAPP EŞLEŞTİRME ENDPOINT ==================== */
app.post('/wa/pair', async (req, res) => {
  try {
    const phone = cleanPhone(req.body?.phone);
    if (!phone || phone.length < 10) {
      return res.status(400).json({ ok: false, error: 'Geçerli bir telefon numarası giriniz (Örn: 905551234567)' });
    }
    const session = await getOrCreateWaSocket(phone, true);
    await new Promise((r) => setTimeout(r, 2500));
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

app.get('/ping', (_req, res) => {
  res.json({ ok: true, gramjs: true, baileys: true, time: new Date().toISOString() });
});

app.post('/start', (req, res) => {
  const {
    key,
    platform = 'telegram',
    accounts = [],
    mode = 'bot',
    tokens = [],
    targets = [],
    messages = [],
    delaySec = 2,
    loop = false,
    randomSuffix = false,
    randomEmoji = false,
    randomEmojis = DEFAULT_EMOJIS,
    imageUrl = '',
    imageData = '',
    imageName = '',
  } = req.body || {};

  if (!key) return res.status(400).json({ ok: false, error: 'Key gerekli.' });

  let normalizedAccounts = [];
  if (Array.isArray(accounts) && accounts.length > 0) {
    normalizedAccounts = accounts.slice(0, MAX_ACCOUNTS).map((a) => {
      const accTargets = normalizeAccountTargets(a);
      return {
        token: String(a.token || '').trim(),
        mode: a.mode || mode || 'bot',
        chatId: accTargets.join(', '),
        targets: accTargets,
        delaySec: Math.max(1, Number(a.delaySec) || Number(delaySec) || 2),
        loop: a.loop !== undefined ? Boolean(a.loop) : Boolean(loop),
        randomSuffix: a.randomSuffix !== undefined ? Boolean(a.randomSuffix) : Boolean(randomSuffix),
        randomEmoji: a.randomEmoji !== undefined ? Boolean(a.randomEmoji) : Boolean(randomEmoji),
        randDelay: Boolean(a.randDelay),
        minDelay: Math.max(1, Number(a.minDelay) || 3),
        maxDelay: Math.max(1, Number(a.maxDelay) || 8),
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
    normalizedAccounts = tokens.slice(0, MAX_ACCOUNTS).map((t) => ({
      token: String(t).trim(),
      mode: mode || 'bot',
      chatId: '',
      targets: [],
      delaySec: Math.max(1, Number(delaySec) || 2),
      loop: Boolean(loop),
      randomSuffix: Boolean(randomSuffix),
      randomEmoji: Boolean(randomEmoji),
      randDelay: false,
      minDelay: 3,
      maxDelay: 8,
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
    return res.status(400).json({ ok: false, error: 'Hesap/Token ve en az 1 hedef veya özel Chat ID gerekli.' });
  }

  const jobKey = getJobKey(key, platform);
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
    config: {
      accessKey: key,
      platform,
      accounts: normalizedAccounts,
      targets: normalizedTargets,
      delaySec: Math.max(1, Number(delaySec) || 2),
      loop: Boolean(loop),
      randomSuffix: Boolean(randomSuffix),
      randomEmoji: Boolean(randomEmoji),
      randomEmojis: Array.isArray(randomEmojis) && randomEmojis.length > 0 ? randomEmojis : DEFAULT_EMOJIS,
      imageUrl: imageUrl || '',
      imageData: imageData || '',
      imageName: imageName || 'photo.png',
    },
  };

  jobs.set(jobKey, job);
  runJobLoop(job);
  res.json({ ok: true, status: 'started' });
});

app.post('/stop', (req, res) => {
  const { key, platform = 'telegram' } = req.body || {};
  const job = jobs.get(getJobKey(key, platform));
  if (job) {
    job.shouldStop = true;
    saveActiveJobs();
    addJobLog(job, 'Kullanıcı tarafından durdurma istendi.', 'info');
  }
  res.json({ ok: true });
});

app.get('/status', (req, res) => {
  const key = req.query.key;
  const platform = req.query.platform || 'telegram';
  const job = jobs.get(getJobKey(key, platform));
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

/* ==================== SÜPER ADMİN API ==================== */
function checkSuperAdmin(req, res, next) {
  const auth = req.headers['x-super-admin-key'] || req.query.superKey || req.body?.superKey;
  if (!auth || auth !== SUPER_ADMIN_KEY) {
    return res.status(403).json({ ok: false, error: 'Yetkisiz erişim.' });
  }
  next();
}

app.get('/api/super/jobs', checkSuperAdmin, (_req, res) => {
  const list = [];
  for (const [jobKey, job] of jobs.entries()) {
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
      config: {
        targets: job.config?.targets || [],
        delaySec: job.config?.delaySec || 2,
        loop: Boolean(job.config?.loop),
        randomSuffix: Boolean(job.config?.randomSuffix),
        randomEmoji: Boolean(job.config?.randomEmoji),
        hasImage: Boolean(job.config?.imageData || job.config?.imageUrl),
        imageName: job.config?.imageName || '',
        accounts: (job.config?.accounts || []).map((a) => ({
          token: a.token,
          mode: a.mode || 'bot',
          chatId: a.chatId || '',
          targets: a.targets || [],
          delaySec: a.delaySec || job.config?.delaySec || 2,
          loop: a.loop !== undefined ? Boolean(a.loop) : Boolean(job.config?.loop),
          randomSuffix: a.randomSuffix !== undefined ? Boolean(a.randomSuffix) : Boolean(job.config?.randomSuffix),
          randomEmoji: a.randomEmoji !== undefined ? Boolean(a.randomEmoji) : Boolean(job.config?.randomEmoji),
          randDelay: Boolean(a.randDelay),
          minDelay: Number(a.minDelay) || 3,
          maxDelay: Number(a.maxDelay) || 8,
          hasImage: Boolean(a.imageData || a.imageUrl || job.config?.imageData || job.config?.imageUrl),
          imageName: a.imageName || '',
          messages: a.messages || [],
        })),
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
    saveActiveJobs();
    addJobLog(job, '[SUPER ADMIN] Gönderim durduruldu.', 'error');
    return res.json({ ok: true });
  }

  if (config) {
    if (typeof config.loop === 'boolean') job.config.loop = config.loop;
    if (typeof config.randomSuffix === 'boolean') job.config.randomSuffix = config.randomSuffix;
    if (typeof config.randomEmoji === 'boolean') job.config.randomEmoji = config.randomEmoji;
    if (config.delaySec) job.config.delaySec = Math.max(1, Number(config.delaySec));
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
          delaySec: Math.max(1, Number(a.delaySec) || job.config.delaySec || 2),
          loop: a.loop !== undefined ? Boolean(a.loop) : (oldAcc.loop !== undefined ? Boolean(oldAcc.loop) : Boolean(job.config.loop)),
          randomSuffix: a.randomSuffix !== undefined ? Boolean(a.randomSuffix) : (oldAcc.randomSuffix !== undefined ? Boolean(oldAcc.randomSuffix) : Boolean(job.config.randomSuffix)),
          randomEmoji: a.randomEmoji !== undefined ? Boolean(a.randomEmoji) : (oldAcc.randomEmoji !== undefined ? Boolean(a.randomEmoji) : Boolean(job.config.randomEmoji)),
          randDelay: a.randDelay !== undefined ? Boolean(a.randDelay) : Boolean(oldAcc.randDelay),
          minDelay: Number(a.minDelay) || Number(oldAcc.minDelay) || 3,
          maxDelay: Number(a.maxDelay) || Number(oldAcc.maxDelay) || 8,
          imageData: a.imageData !== undefined ? a.imageData : (oldAcc.imageData || ''),
          imageName: a.imageName !== undefined ? a.imageName : (oldAcc.imageName || ''),
          imageUrl: a.imageUrl !== undefined ? a.imageUrl : (oldAcc.imageUrl || ''),
          messages: msgs.slice(0, MAX_LINES),
        };
      });
    }
    saveActiveJobs();
    addJobLog(job, '[SUPER ADMIN] Ayarlar / TXT canlı olarak güncellendi.', 'info');
  }

  if (action === 'restart') {
    job.shouldStop = true;
    setTimeout(() => runJobLoop(job), 1000);
  }

  res.json({ ok: true });
});

/* ==================== SÜPER ADMİN WEB PANELİ ==================== */
app.get('/superadmin', (_req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Süper Admin Paneli</title>
<style>
  body { background:#0f1117; color:#e5e7eb; font-family:system-ui,sans-serif; margin:0; padding:16px; }
  .card { background:#181b25; border:1px solid #2c3142; border-radius:12px; padding:14px; margin-bottom:16px; }
  input, textarea, select { width:100%; box-sizing:border-box; background:#0f1117; color:#fff; border:1px solid #374151; border-radius:8px; padding:8px; margin-top:4px; margin-bottom:10px; font-family:monospace; font-size:12px; }
  button { background:#7c3aed; color:#fff; border:none; border-radius:8px; padding:9px 14px; cursor:pointer; font-weight:600; margin-right:6px; margin-top:4px; }
  button.stop { background:#dc2626; }
  button.restart { background:#16a34a; }
  .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin-bottom:8px; }
  .badge { padding:3px 8px; border-radius:6px; font-size:11px; font-weight:700; }
  .on { background:#14532d; color:#86efac; }
  .off { background:#7f1d1d; color:#fca5a5; }
  label { font-size:12px; color:#9ca3af; display:block; }
  .chk { display:inline-flex; align-items:center; gap:5px; margin-right:12px; color:#e5e7eb; font-size:12px; }
  .chk input { width:auto; margin:0; }
  .log { background:#090b10; padding:8px; border-radius:6px; font-family:monospace; font-size:11px; max-height:140px; overflow:auto; }
  .log-mute { color:#ff4d4d; font-weight:700; }
  .log-spam { color:#38bdf8; font-weight:700; }
  .log-ok { color:#86efac; }
</style>
</head>
<body>
<h2>Süper Admin Kontrol Paneli</h2>
<div class="card">
  <label>Süper Admin Şifresi</label>
  <input id="sk" type="password" placeholder="SUPER_ADMIN_KEY giriniz...">
  <button onclick="loadJobs()">Giriş / Yenile</button>
</div>
<div id="list"></div>
<script>
async function api(url, opts={}) {
  const sk = document.getElementById('sk').value.trim();
  opts.headers = Object.assign({'Content-Type':'application/json', 'x-super-admin-key': sk}, opts.headers||{});
  const r = await fetch(url, opts);
  return r.json();
}
function logCls(t) {
  if (t === 'mute' || t === 'error') return 'log-mute';
  if (t === 'spam') return 'log-spam';
  if (t === 'success') return 'log-ok';
  return '';
}
async function loadJobs() {
  const data = await api('/api/super/jobs');
  const box = document.getElementById('list');
  if (!data.ok) { box.innerHTML = '<div class="card" style="color:#f87171">Hata: '+data.error+'</div>'; return; }
  if (!data.jobs.length) { box.innerHTML = '<div class="card">Aktif veya kayıtlı iş yok.</div>'; return; }
  box.innerHTML = data.jobs.map((j, idx) => \`
    <div class="card">
      <div class="row">
        <strong>\${j.accessKey} (\${j.platform.toUpperCase()})</strong>
        <span class="badge \${j.isRunning?'on':'off'}">\${j.isRunning?'ÇALIŞIYOR':'DURDU'} - \${j.statusLabel}</span>
        <span style="font-size:12px">OK: \${j.successCount} | Hata: \${j.errorCount}</span>
      </div>
      <div style="font-size:12px;color:#a78bfa;margin-bottom:8px;">Son Giden Mesaj: \${j.lastMessage || '-'}</div>
      <div id="accs_\${idx}">
        \${j.config.accounts.map((a, aIdx) => \`
          <div style="border:1px solid #374151;padding:10px;border-radius:8px;margin-bottom:8px;">
            <label>Hesap #\${aIdx+1} Token / String Session (\${a.mode})</label>
            <input id="tok_\${idx}_\${aIdx}" value="\${a.token}">
            <label>Chat ID / Hedefler</label>
            <input id="cid_\${idx}_\${aIdx}" value="\${(a.targets||[]).join(', ')}">
            <label>Gecikme (sn)</label>
            <input id="adel_\${idx}_\${aIdx}" type="number" value="\${a.delaySec}">
            <div class="row">
              <label class="chk"><input type="checkbox" id="aloop_\${idx}_\${aIdx}" \${a.loop?'checked':''}> Döngü</label>
              <label class="chk"><input type="checkbox" id="asuf_\${idx}_\${aIdx}" \${a.randomSuffix?'checked':''}> #Etiket</label>
              <label class="chk"><input type="checkbox" id="aemo_\${idx}_\${aIdx}" \${a.randomEmoji?'checked':''}> Emoji</label>
              <span style="font-size:11px;color:#9ca3af;">Görsel: \${a.hasImage ? (a.imageName || 'VAR') : 'YOK'}</span>
            </div>
            <label>TXT Mesajlar (Her satır 1 mesaj)</label>
            <textarea id="msg_\${idx}_\${aIdx}" rows="4">\${(a.messages||[]).join('\\n')}</textarea>
          </div>
        \`).join('')}
      </div>
      <button onclick="saveJob('\${j.jobKey}', \${idx}, \${j.config.accounts.length}, 'save')">Kaydet (Canlı Güncelle)</button>
      <button class="restart" onclick="saveJob('\${j.jobKey}', \${idx}, \${j.config.accounts.length}, 'restart')">Kaydet & Yeniden Başlat</button>
      <button class="stop" onclick="stopJob('\${j.jobKey}')">Durdur</button>
      <div class="log" style="margin-top:10px;">\${(j.logs||[]).map(l => '<div class="'+logCls(l.type)+'">['+l.time+'] '+l.message+'</div>').join('')}</div>
    </div>
  \`).join('');
}
async function stopJob(jobKey) {
  await api('/api/super/update', { method:'POST', body: JSON.stringify({ jobKey, action:'stop' }) });
  setTimeout(loadJobs, 500);
}
async function saveJob(jobKey, idx, accCount, action) {
  const accounts = [];
  for (let a=0; a<accCount; a++) {
    accounts.push({
      token: document.getElementById('tok_'+idx+'_'+a).value.trim(),
      chatId: document.getElementById('cid_'+idx+'_'+a).value.trim(),
      delaySec: Number(document.getElementById('adel_'+idx+'_'+a).value) || 2,
      loop: document.getElementById('aloop_'+idx+'_'+a).checked,
      randomSuffix: document.getElementById('asuf_'+idx+'_'+a).checked,
      randomEmoji: document.getElementById('aemo_'+idx+'_'+a).checked,
      messages: document.getElementById('msg_'+idx+'_'+a).value.split('\\n').map(x=>x.trim()).filter(Boolean)
    });
  }
  await api('/api/super/update', { method:'POST', body: JSON.stringify({ jobKey, action, config: { accounts } }) });
  alert('Güncellendi!');
  setTimeout(loadJobs, 500);
}
</script>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log(`HASDEDELER TOOL worker ${PORT} portunda çalışıyor.`);
  restoreActiveJobs();
  setInterval(() => {
    fetch(`${RENDER_URL}/ping`).catch(() => {});
  }, 10 * 60 * 1000);
});
