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

const TG_API_ID = parseInt(process.env.TG_API_ID || '39356601', 10);
const TG_API_HASH = process.env.TG_API_HASH || '1c90ca135411336c51bcc1e15693c846';

const MAX_ACCOUNTS = 30;
const MAX_TARGETS = 10;
const MAX_LINES = 95000;
const DEFAULT_EMOJIS = ['🚀', '🔥', '💫', '🏆', '🎁', '🔞', '🔊', '🏴‍☠️'];
const JOBS_FILE = path.join(__dirname, 'active_jobs.json');
const WA_AUTH_DIR = path.join(__dirname, 'wa_auth');

if (!fs.existsSync(WA_AUTH_DIR)) fs.mkdirSync(WA_AUTH_DIR, { recursive: true });

const jobs = new Map();
const waSessions = new Map(); // phone -> { sock, ready, reconnecting }

function cleanPhone(raw) {
  return String(raw || '').replace(/\D/g, '');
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
    if (existing && existing.sock && existing.ready) {
      return existing;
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

  const sessionObj = { sock: null, ready: false, reconnecting: false };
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
  waSessions.set(phone, sessionObj);

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'open') {
      sessionObj.ready = true;
      sessionObj.reconnecting = false;
      console.log(`[WA] ${phone} bağlandı.`);
    } else if (connection === 'close') {
      sessionObj.ready = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      console.log(`[WA] ${phone} kapandı. Kod:`, statusCode);

      if (statusCode === DisconnectReason.loggedOut) {
        waSessions.delete(phone);
        try { fs.rmSync(authPath, { recursive: true, force: true }); } catch {}
      } else if (!sessionObj.reconnecting) {
        sessionObj.reconnecting = true;
        setTimeout(() => {
          getOrCreateWaSocket(phone, false).catch((e) => {
            console.log(`[WA] ${phone} yeniden bağlanma hatası:`, e.message);
          });
        }, 3000);
      }
    }
  });

  return sessionObj;
}

async function waitForWaOpen(sessionObj, timeoutMs = 15000) {
  if (sessionObj.ready) return true;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (sessionObj.ready) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return sessionObj.ready;
}

async function sendWhatsAppMessage(rawPhone, targetNameOrJid, text, imageData, imageName) {
  const phone = cleanPhone(rawPhone);
  const session = await getOrCreateWaSocket(phone, false);
  const isOpen = await waitForWaOpen(session, 15000);
  if (!isOpen) {
    throw new Error('WhatsApp bağlantısı açık değil. Lütfen yeniden eşleştirin.');
  }
  const sock = session.sock;

  let jid = targetNameOrJid.trim();
  if (!jid.includes('@')) {
    const groups = await sock.groupFetchAllParticipating();
    const targetLower = jid.toLowerCase();
    const found = Object.values(groups).find(
      (g) => (g.subject || '').toLowerCase() === targetLower
    ) || Object.values(groups).find(
      (g) => (g.subject || '').toLowerCase().includes(targetLower)
    );
    if (!found) {
      throw new Error(`WhatsApp grubu bulunamadı: "${jid}"`);
    }
    jid = found.id;
  }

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
}

function getJobKey(key, platform) {
  return `${key}::${platform}`;
}

function saveActiveJobs() {
  try {
    const data = {};
    for (const [k, job] of jobs.entries()) {
      if (job.isRunning && !job.shouldStop) {
        data[k] = job.config;
      }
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
        countdownLabel: '',
        alert: null,
        logs: [],
        lastKeyCheck: Date.now(),
        config,
      };
      jobs.set(jobKey, job);
      addJobLog(job, 'VPS bakım/restart sonrası iş otomatik olarak yeniden başlatıldı!', 'info');
      runJobLoop(job);
    }
  } catch {}
}

function addJobLog(job, message, type = 'info') {
  const time = new Date().toLocaleTimeString('tr-TR', { hour12: false });
  job.logs.unshift({ time, message, type });
  if (job.logs.length > 100) job.logs.pop();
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

async function verifyKeyAlive(accessKey) {
  if (!SUPABASE_URL || !SUPABASE_KEY || SUPABASE_URL.includes('your-project')) {
    return true;
  }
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

/* TOKEN HARİÇ GÜVENLİ İZLEME VERİSİ */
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
        lineCount: Array.isArray(a.messages) ? a.messages.length : 0,
        messages: Array.isArray(a.messages) ? a.messages.join('\n') : '',
      };
    }),
  };
}

async function runJobLoop(job) {
  const {
    platform,
    accounts,
    targets,
    delaySec,
    loop,
    randomSuffix,
    randomEmoji,
    randomEmojis,
    imageUrl,
    imageData,
    imageName,
    accessKey,
  } = job.config;

  job.isRunning = true;
  job.shouldStop = false;
  job.status = 'running';
  job.statusLabel = 'Çalışıyor';
  job.processed = 0;
  job.total = accounts.reduce((sum, a) => sum + (a.messages?.length || 0), 0);
  job.countdownLabel = '';
  job.alert = null;
  job.lastKeyCheck = Date.now();
  saveActiveJobs();

  addJobLog(job, `Başlatıldı (Her Token Kendi Chat IDsine): ${accounts.length} Hesap`, 'info');

  const tgClients = new Map();
  if (platform === 'telegram') {
    for (let i = 0; i < accounts.length; i++) {
      if (job.shouldStop) break;
      const acc = accounts[i];
      if (acc.mode !== 'user') continue;
      const sessionStr = acc.token.trim();
      try {
        const client = new TelegramClient(new StringSession(sessionStr), TG_API_ID, TG_API_HASH, {
          connectionRetries: 5,
        });
        await client.connect();
        tgClients.set(sessionStr, client);
        addJobLog(job, `Hesap #${i + 1} (StringSession) bağlandı.`, 'success');
      } catch (err) {
        addJobLog(job, `Hesap #${i + 1} bağlanamadı: ${err.message}`, 'error');
      }
    }
  }

  let successCount = 0;
  let errorCount = 0;

  async function runAccountWorker(acc, accIdx) {
    if (!acc.messages || acc.messages.length === 0) return;
    const accDelay = Math.max(1, Number(acc.delaySec) || Number(delaySec) || 2);
    const ownTargets = normalizeAccountTargets(acc);
    const accTargets = ownTargets.length > 0 ? ownTargets : targets;

    if (!accTargets || accTargets.length === 0) {
      addJobLog(job, `Hesap #${accIdx + 1} için hedef / özel Chat ID yok, atlandı.`, 'error');
      return;
    }

    addJobLog(
      job,
      `Hesap #${accIdx + 1} başlatıldı (${accDelay} sn, ${acc.messages.length} mesaj, hedef: ${accTargets.join(', ')})`,
      'info'
    );

    do {
      for (let mIdx = 0; mIdx < acc.messages.length; mIdx++) {
        if (job.shouldStop) break;

        if (Date.now() - job.lastKeyCheck > 20000) {
          job.lastKeyCheck = Date.now();
          const alive = await verifyKeyAlive(accessKey);
          if (!alive) {
            job.shouldStop = true;
            job.statusLabel = 'Key Kapatıldı';
            job.alert = { message: 'Erişim anahtarınız yönetici tarafından kapatıldığı için gönderim durduruldu.' };
            addJobLog(job, '7/24 Kill-Switch: Key pasif edildi, durduruluyor.', 'error');
            break;
          }
        }

        const rawMsg = acc.messages[mIdx];
        const finalMsg = applyDecorations(rawMsg, randomSuffix, randomEmoji, randomEmojis);

        for (let tIdx = 0; tIdx < accTargets.length; tIdx++) {
          if (job.shouldStop) break;
          const target = accTargets[tIdx].trim();
          if (!target) continue;

          try {
            if (platform === 'telegram' && acc.mode === 'user') {
              const client = tgClients.get(acc.token.trim());
              if (!client) throw new Error('Bağlı StringSession oturumu yok');
              const parsed = parseDataUrl(imageData, imageName);
              if (parsed) {
                const fileObj = new CustomFile(parsed.filename, parsed.buffer.length, '', parsed.buffer);
                await client.sendFile(target, { file: fileObj, caption: finalMsg });
              } else if (imageUrl) {
                await client.sendFile(target, { file: imageUrl, caption: finalMsg });
              } else {
                await client.sendMessage(target, { message: finalMsg });
              }
            } else if (platform === 'telegram') {
              await sendTelegramBot(acc.token.trim(), target, finalMsg, imageData, imageName, imageUrl);
            } else if (platform === 'discord') {
              await sendDiscord(acc.token.trim(), target, finalMsg, imageData, imageName);
            } else if (platform === 'whatsapp') {
              await sendWhatsAppMessage(acc.token.trim(), target, finalMsg, imageData, imageName);
            }
            successCount++;
            addJobLog(job, `[OK #${accIdx + 1}] -> ${target}: "${finalMsg.slice(0, 40)}"`, 'success');
          } catch (err) {
            errorCount++;
            addJobLog(job, `[HATA #${accIdx + 1}] -> ${target}: ${err.message}`, 'error');
          }
        }

        job.processed++;
        job.successCount = successCount;
        job.errorCount = errorCount;

        if (!job.shouldStop && (mIdx < acc.messages.length - 1 || loop)) {
          for (let s = accDelay; s > 0; s--) {
            if (job.shouldStop) break;
            await new Promise((r) => setTimeout(r, 1000));
          }
        }
      }
    } while (loop && !job.shouldStop);
  }

  try {
    await Promise.all(accounts.map((acc, idx) => runAccountWorker(acc, idx)));
  } finally {
    for (const client of tgClients.values()) {
      try {
        await client.disconnect();
      } catch {}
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

    await new Promise((r) => setTimeout(r, 2000));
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
  if (existing && existing.isRunning) {
    existing.shouldStop = true;
  }

  const job = {
    isRunning: false,
    shouldStop: false,
    status: 'starting',
    statusLabel: 'Başlatılıyor',
    processed: 0,
    total: 0,
    successCount: 0,
    errorCount: 0,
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

app.listen(PORT, () => {
  console.log(`HASDEDELER TOOL worker ${PORT} portunda çalışıyor.`);
  restoreActiveJobs();
  setInterval(() => {
    fetch(`${RENDER_URL}/ping`).catch(() => {});
  }, 10 * 60 * 1000);
});
