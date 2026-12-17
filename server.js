const express = require('express');
const cors = require('cors');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');

const app = express();
app.use(cors());
app.use(express.json({ limit: '15mb' }));

const PORT = process.env.PORT || 3000;
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://your-project.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || 'sb_publishable_LAGLD75oxa3zpmUZk-GolA_Ictsn7Ck';

const TG_API_ID = parseInt(process.env.TG_API_ID || '39356601', 10);
const TG_API_HASH = process.env.TG_API_HASH || '1c90ca135411336c51bcc1e15693c846';

const jobs = new Map();

function getJobKey(key, platform) {
  return `${key}::${platform}`;
}

function addJobLog(job, message, type = 'info') {
  const time = new Date().toLocaleTimeString('tr-TR', { hour12: false });
  job.logs.unshift({ time, message, type });
  if (job.logs.length > 80) job.logs.pop();
}

function applyRandomSuffix(text, useRandom) {
  if (!useRandom) return text;
  const code = Math.floor(10000 + Math.random() * 90000);
  return `${text} #${code}`;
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

async function sendTelegramBot(token, chatId, text, imageUrl) {
  const base = `https://api.telegram.org/bot${token}`;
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

async function sendDiscord(token, channelId, text) {
  const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: token.startsWith('Bot ') ? token : token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ content: text }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Discord ${res.status}: ${errText.slice(0, 120)}`);
  }
}

async function runJobLoop(job) {
  const { platform, mode, tokens, targets, messages, delaySec, loop, randomSuffix, imageUrl, accessKey } = job.config;

  job.isRunning = true;
  job.shouldStop = false;
  job.status = 'running';
  job.statusLabel = 'Çalışıyor';
  job.processed = 0;
  job.total = messages.length;
  job.countdownLabel = '';
  job.alert = null;
  job.logs = [];
  job.lastKeyCheck = Date.now();

  const unitLabel = mode === 'user' ? 'Hesap' : 'Bot';
  addJobLog(job, `Başlatıldı (7/24 Sunucu): ${tokens.length} ${unitLabel}, ${targets.length} Hedef`, 'info');

  const tgClients = new Map();
  if (platform === 'telegram' && mode === 'user') {
    for (let i = 0; i < tokens.length; i++) {
      if (job.shouldStop) break;
      const sessionStr = tokens[i].trim();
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
    if (tgClients.size === 0) {
      job.isRunning = false;
      job.status = 'stopped';
      job.statusLabel = 'Bağlantı Hatası';
      job.alert = { message: 'Hiçbir StringSession hesabı bağlanamadı. Session kodunu kontrol edin.' };
      return;
    }
  }

  let successCount = 0;
  let errorCount = 0;

  try {
    do {
      for (let mIdx = 0; mIdx < messages.length; mIdx++) {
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

        const rawMsg = messages[mIdx];
        const finalMsg = applyRandomSuffix(rawMsg, randomSuffix);
        const activeToken = tokens[mIdx % tokens.length].trim();

        for (let tIdx = 0; tIdx < targets.length; tIdx++) {
          if (job.shouldStop) break;
          const target = targets[tIdx].trim();
          if (!target) continue;

          try {
            if (platform === 'telegram' && mode === 'user') {
              const client = tgClients.get(activeToken);
              if (!client) throw new Error('Bağlı oturum yok');
              if (imageUrl) {
                await client.sendFile(target, { file: imageUrl, caption: finalMsg });
              } else {
                await client.sendMessage(target, { message: finalMsg });
              }
            } else if (platform === 'telegram') {
              await sendTelegramBot(activeToken, target, finalMsg, imageUrl);
            } else {
              await sendDiscord(activeToken, target, finalMsg);
            }
            successCount++;
            addJobLog(job, `[OK] -> ${target}: "${finalMsg.slice(0, 35)}"`, 'success');
          } catch (err) {
            errorCount++;
            addJobLog(job, `[HATA] -> ${target}: ${err.message}`, 'error');
          }
        }

        job.processed = mIdx + 1;
        job.successCount = successCount;
        job.errorCount = errorCount;

        if (!job.shouldStop && (mIdx < messages.length - 1 || loop)) {
          for (let s = delaySec; s > 0; s--) {
            if (job.shouldStop) break;
            job.countdownLabel = `${s} sn bekleniyor...`;
            await new Promise((r) => setTimeout(r, 1000));
          }
          job.countdownLabel = '';
        }
      }
    } while (loop && !job.shouldStop);
  } finally {
    for (const client of tgClients.values()) {
      try {
        await client.disconnect();
      } catch {}
    }
    job.isRunning = false;
    job.countdownLabel = '';
    if (job.statusLabel !== 'Key Kapatıldı') {
      job.status = 'stopped';
      job.statusLabel = job.shouldStop ? 'Durduruldu' : 'Tamamlandı';
    }
    addJobLog(job, `Bitti. Başarılı: ${successCount}, Hata: ${errorCount}`, 'info');
  }
}

app.get('/ping', (_req, res) => {
  res.json({ ok: true, gramjs: true, time: new Date().toISOString() });
});

app.post('/start', (req, res) => {
  const { key, platform = 'telegram', mode = 'bot', tokens = [], targets = [], messages = [], delaySec = 2, loop = false, randomSuffix = false, imageUrl = '' } = req.body || {};
  if (!key) return res.status(400).json({ ok: false, error: 'Key gerekli.' });
  if (!tokens.length || !targets.length || !messages.length) {
    return res.status(400).json({ ok: false, error: 'Token/Session, hedef ve mesaj alanları boş olamaz.' });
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
    total: messages.length,
    successCount: 0,
    errorCount: 0,
    countdownLabel: '',
    alert: null,
    logs: [],
    lastKeyCheck: Date.now(),
    config: {
      accessKey: key,
      platform,
      mode,
      tokens,
      targets,
      messages,
      delaySec: Math.max(1, Number(delaySec) || 2),
      loop: Boolean(loop),
      randomSuffix: Boolean(randomSuffix),
      imageUrl: imageUrl || '',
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
    addJobLog(job, 'Kullanıcı tarafından durdurma istendi.', 'info');
  }
  res.json({ ok: true });
});

app.get('/status', (req, res) => {
  const key = req.query.key;
  const platform = req.query.platform || 'telegram';
  const job = jobs.get(getJobKey(key, platform));
  if (!job) {
    return res.json({ ok: true, isRunning: false, status: 'idle', statusLabel: 'Hazır', processed: 0, total: 0, logs: [] });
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
  });
});

app.listen(PORT, () => {
  console.log(`burhan-worker ${PORT} portunda çalışıyor.`);
});
