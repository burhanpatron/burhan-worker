const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '25mb' }));

const SUPABASE_URL = 'https://umbdtlrknqqxcxqmzdjv.supabase.co';
const SUPABASE_KEY = 'sb_publishable_LAGLD75oxa3zpmUZk-GolA_Ictsn7Ck';

const jobs = new Map();

function jobKey(key, platform) {
  return `${key}::${platform}`;
}

function getOrCreateJob(key, platform) {
  const id = jobKey(key, platform);
  if (!jobs.has(id)) {
    jobs.set(id, {
      isRunning: false,
      shouldStop: false,
      stopReason: '',
      status: 'idle',
      statusLabel: 'Hazır',
      progressPct: 0,
      progressLabel: '0 / 0 mesaj',
      countdownLabel: '',
      alert: null,
      logs: [],
      timer: null,
      sleepResolve: null,
      lastKeyCheck: 0
    });
  }
  return jobs.get(id);
}

function addJobLog(job, text, type = 'info') {
  const time = new Date().toLocaleTimeString('tr-TR', { timeZone: 'Europe/Istanbul' });
  job.logs.push({ time, text, type });
  if (job.logs.length > 250) {
    job.logs.shift();
  }
}

async function verifyKey(key, deviceId) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/verify_and_lock_key`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'apikey': SUPABASE_KEY
    },
    body: JSON.stringify({ p_key: key, p_device_id: deviceId })
  });
  if (!res.ok) return { ok: false };
  return await res.json();
}

function appendRandomSpamTag(text) {
  const code = Math.floor(10000 + Math.random() * 90000);
  return `${text} #${code}`;
}

function splitMessageChunks(text, maxLen) {
  const capped = String(text || '').slice(0, 95000);
  if (capped.length <= maxLen) return [capped];
  const chunks = [];
  for (let i = 0; i < capped.length; i += maxLen) {
    chunks.push(capped.slice(i, i + maxLen));
  }
  return chunks;
}

function checkTelegramError(response, data) {
  if (!response.ok || !data.ok) {
    const desc = (data.description || '').toLowerCase();
    if (response.status === 429 || desc.includes('too many requests') || desc.includes('slowmode')) {
      const waitSec = data.parameters && data.parameters.retry_after ? data.parameters.retry_after : '?';
      throw new Error(`MUTE_RATE_LIMIT: Bota süre sınırı / slowmode (mute) atıldı (${waitSec} sn bekleme).`);
    }
    if (
      response.status === 403 ||
      desc.includes('no rights') ||
      desc.includes('write_forbidden') ||
      desc.includes('restricted') ||
      desc.includes('kicked') ||
      desc.includes('blocked') ||
      desc.includes('not enough rights')
    ) {
      throw new Error('MUTE_PERM: Bota bu sohbette MUTE atılmış veya mesaj gönderme izni kapatılmış!');
    }
    throw new Error(data.description || `HTTP ${response.status}`);
  }
}

function base64ToBlob(base64, mime) {
  const buf = Buffer.from(base64, 'base64');
  return new Blob([buf], { type: mime || 'image/png' });
}

async function sendTelegramMessage(token, chatId, text, imageObj = null) {
  if (imageObj && imageObj.base64) {
    const photoApi = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendPhoto`;
    const caption = text.slice(0, 1024);
    const overflow = text.slice(1024);
    const fd = new FormData();
    fd.append('chat_id', chatId);
    fd.append('photo', base64ToBlob(imageObj.base64, imageObj.mime), imageObj.name || 'image.png');
    fd.append('caption', caption);
    const photoRes = await fetch(photoApi, { method: 'POST', body: fd });
    const photoData = await photoRes.json();
    checkTelegramError(photoRes, photoData);
    if (!overflow) return photoData;
    text = overflow;
  }

  const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`;
  const chunks = splitMessageChunks(text, 4096);
  let lastData = null;
  for (const chunk of chunks) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: chunk })
    });
    const data = await response.json();
    checkTelegramError(response, data);
    lastData = data;
  }
  return lastData;
}

async function sendDiscordMessage(tokenOrWebhook, channelId, text, imageObj = null, mode = 'bot') {
  const isWebhook = tokenOrWebhook.startsWith('https://discord.com/api/webhooks/') || tokenOrWebhook.startsWith('https://discordapp.com/api/webhooks/');
  const chunks = splitMessageChunks(text, 2000);
  const targetUrl = isWebhook
    ? tokenOrWebhook
    : `https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages`;

  const authHeader = mode === 'user' ? tokenOrWebhook : `Bot ${tokenOrWebhook}`;

  for (let idx = 0; idx < chunks.length; idx++) {
    const chunk = chunks[idx];
    const withImage = idx === 0 && imageObj && imageObj.base64;
    let fetchOpts;

    if (withImage) {
      const fd = new FormData();
      fd.append('payload_json', JSON.stringify({ content: chunk }));
      fd.append('files[0]', base64ToBlob(imageObj.base64, imageObj.mime), imageObj.name || 'image.png');
      fetchOpts = {
        method: 'POST',
        headers: isWebhook ? {} : { 'Authorization': authHeader },
        body: fd
      };
    } else {
      fetchOpts = {
        method: 'POST',
        headers: isWebhook
          ? { 'Content-Type': 'application/json' }
          : { 'Content-Type': 'application/json', 'Authorization': authHeader },
        body: JSON.stringify({ content: chunk })
      };
    }

    const res = await fetch(targetUrl, fetchOpts);
    if (!res.ok) {
      if (isWebhook) throw new Error(`Webhook HTTP ${res.status}`);
      let errMsg = `HTTP ${res.status}`;
      try {
        const data = await res.json();
        if (data && data.message) errMsg = data.message;
      } catch (_) {}
      const lower = errMsg.toLowerCase();
      if (res.status === 429 || lower.includes('rate limit')) {
        throw new Error('MUTE_RATE_LIMIT: Discord hesabına hız sınırı / slowmode (mute) uygulandı!');
      }
      if (res.status === 403 || lower.includes('missing permissions') || lower.includes('cannot send messages') || lower.includes('timed out') || lower.includes('disabled')) {
        throw new Error('MUTE_PERM: Discord hesabına MUTE (timeout) atılmış veya kanala yazma yetkisi yok!');
      }
      throw new Error(errMsg);
    }
  }
}

function waitJobCountdown(job, seconds) {
  return new Promise((resolve) => {
    job.sleepResolve = resolve;
    let remaining = seconds;
    job.countdownLabel = `Sonraki mesaj: ${remaining} sn`;
    clearInterval(job.timer);
    job.timer = setInterval(() => {
      if (job.shouldStop) {
        clearInterval(job.timer);
        job.timer = null;
        job.countdownLabel = '';
        resolve();
        return;
      }
      remaining -= 1;
      if (remaining <= 0) {
        clearInterval(job.timer);
        job.timer = null;
        job.countdownLabel = '';
        resolve();
      } else {
        job.countdownLabel = `Sonraki mesaj: ${remaining} sn`;
      }
    }, 1000);
  });
}

async function checkKillSwitch(job, key, deviceId) {
  const now = Date.now();
  if (now - job.lastKeyCheck < 5000) return true;
  job.lastKeyCheck = now;
  try {
    const auth = await verifyKey(key, deviceId);
    if (!auth || !auth.ok) {
      job.shouldStop = true;
      job.stopReason = 'revoked';
      return false;
    }
  } catch (_) {}
  return true;
}

async function runJob(job, payload) {
  const { key, deviceId, platform, mode = 'bot', tokens, chatIds, delaySec, messages, loopMode, randomTag, imageObj } = payload;
  job.isRunning = true;
  job.shouldStop = false;
  job.stopReason = '';
  job.status = 'running';
  job.statusLabel = platform === 'discord' ? 'Discord Gönderiyor...' : 'Gönderiliyor...';
  job.progressPct = 0;
  job.progressLabel = `0 / ${messages.length} mesaj işlendi`;
  job.countdownLabel = '';
  job.alert = null;
  job.logs = [];
  job.lastKeyCheck = Date.now();

  const unitLabel = mode === 'user' ? 'Hesap' : 'Bot';

  if (platform === 'telegram' && mode === 'user') {
    job.isRunning = false;
    job.status = 'stopped';
    job.statusLabel = 'Desteklenmiyor';
    job.alert = { message: 'Telegram Kullanıcı Hesabı (StringSession) modu için sunucuda GramJS kütüphanesi henüz aktif değil. Lütfen TG Bot sekmesini kullanın.', type: 'error' };
    addJobLog(job, 'Telegram Kullanıcı Hesabı modu henüz sunucuya eklenmedi.', 'warn');
    return;
  }

  addJobLog(
    job,
    `Başlatıldı (7/24 Sunucu): ${tokens.length} ${unitLabel.toLowerCase()}, ${messages.length} mesaj, ${delaySec} sn aralıkla${loopMode ? ' (döngü açık)' : ''}${imageObj ? ' (görselli)' : ''} gönderilecek.`,
    'info'
  );

  let successCount = 0;
  let round = 1;

  while (!job.shouldStop) {
    for (let i = 0; i < messages.length; i++) {
      if (job.shouldStop) break;
      const baseMsg = messages[i];

      for (let t = 0; t < tokens.length; t++) {
        if (job.shouldStop) break;
        const tok = tokens[t];
        const isWebhook = platform === 'discord' && tok.startsWith('https://');
        const targetChats = platform === 'discord' && isWebhook ? ['webhook'] : chatIds;

        for (let c = 0; c < targetChats.length; c++) {
          if (job.shouldStop) break;

          // 7/24 Kill-Switch: Key iptal edildiyse anında durdur
          const alive = await checkKillSwitch(job, key, deviceId);
          if (!alive) break;

          const finalMsg = randomTag ? appendRandomSpamTag(baseMsg) : baseMsg;
          const preview = finalMsg.length > 45 ? `${finalMsg.slice(0, 45)}...` : finalMsg;
          try {
            if (platform === 'discord') {
              await sendDiscordMessage(tok, targetChats[c], finalMsg, imageObj, mode);
              successCount += 1;
              addJobLog(job, `[Tur ${round} • ${unitLabel} ${t + 1}${isWebhook ? '' : ` → Kanal ${c + 1}`} • ${i + 1}/${messages.length}] Gönderildi: "${preview}"`, 'success');
            } else {
              await sendTelegramMessage(tok, targetChats[c], finalMsg, imageObj);
              successCount += 1;
              addJobLog(job, `[Tur ${round} • ${unitLabel} ${t + 1} → Chat ${c + 1} • ${i + 1}/${messages.length}] Gönderildi: "${preview}"`, 'success');
            }
          } catch (err) {
            if (err.message.startsWith('MUTE_')) {
              const cleanMsg = err.message.replace(/^MUTE_[A-Z_]+:\s*/, '');
              job.status = 'stopped';
              job.statusLabel = 'MUTE / Yetki Yok';
              const targetLabel = platform === 'discord' ? `${unitLabel} ${t + 1}` : `${unitLabel} ${t + 1} (Chat ${c + 1})`;
              job.alert = { message: `⚠️ ${targetLabel}: ${cleanMsg}`, type: 'error' };
              addJobLog(job, `[MUTE TESPİTİ • ${targetLabel}] ${cleanMsg}`, 'warn');
            } else {
              const targetLabel = platform === 'discord' ? `${unitLabel} ${t + 1}` : `${unitLabel} ${t + 1} → Chat ${c + 1}`;
              addJobLog(job, `[Tur ${round} • ${targetLabel}] Hata: ${err.message}`, 'error');
            }
          }
        }
      }

      job.progressPct = Math.round(((i + 1) / messages.length) * 100);
      job.progressLabel = `Tur ${round}: ${i + 1} / ${messages.length} mesaj (Toplam ${successCount} başarılı)`;

      if ((i < messages.length - 1 || loopMode) && !job.shouldStop) {
        await waitJobCountdown(job, delaySec);
      }
    }

    if (!loopMode || job.shouldStop) break;
    round += 1;
    addJobLog(job, `Tur ${round - 1} bitti, başa dönülüyor (Tur ${round})...`, 'info');
  }

  job.isRunning = false;
  job.countdownLabel = '';

  if (job.stopReason === 'revoked') {
    job.status = 'stopped';
    job.statusLabel = 'Key İptal Edildi';
    addJobLog(job, 'Erişim anahtarı yönetici tarafından kapatıldığı için gönderim anında durduruldu (Kill-Switch).', 'warn');
    job.alert = { message: 'Erişim anahtarı iptal edildi. İşlem sunucu tarafından durduruldu.', type: 'error' };
  } else if (job.shouldStop) {
    job.status = 'stopped';
    job.statusLabel = 'Durduruldu';
    addJobLog(job, 'Gönderim kullanıcı tarafından durduruldu.', 'warn');
    job.alert = { message: `İşlem durduruldu. Toplam ${successCount} mesaj gönderildi.`, type: 'info' };
  } else {
    job.status = 'done';
    job.statusLabel = 'Tamamlandı';
    addJobLog(job, `Tamamlandı: Toplam ${successCount} gönderim başarıyla tamamlandı.`, 'success');
    job.alert = { message: `Tüm işlem tamamlandı! Toplam ${successCount} gönderim yapıldı.`, type: 'success' };
  }
}

app.get('/', (req, res) => res.json({ ok: true, status: 'BURHAN TOOL Worker Aktif' }));
app.get('/ping', (req, res) => res.json({ ok: true, time: Date.now() }));

app.post('/api/start', async (req, res) => {
  try {
    const { key, deviceId, platform, mode = 'bot', tokens, chatIds, delaySec, messages, loopMode, randomTag, imageObj } = req.body || {};
    if (!key || !deviceId || !platform) {
      return res.status(400).json({ ok: false, error: 'Eksik bilgi.' });
    }
    const auth = await verifyKey(key, deviceId);
    if (!auth || !auth.ok) {
      return res.status(403).json({ ok: false, error: 'Key geçersiz veya başka cihaza kilitli.' });
    }
    const job = getOrCreateJob(key, platform);
    if (job.isRunning) {
      return res.json({ ok: true, alreadyRunning: true });
    }
    const cleanTokens = Array.isArray(tokens) ? tokens.slice(0, 30) : [];
    const cleanChats = Array.isArray(chatIds) ? chatIds.slice(0, 10) : [];
    const cleanMsgs = Array.isArray(messages) ? messages.slice(0, 95000) : [];
    const safeDelay = Math.min(1000, Math.max(1, parseInt(delaySec, 10) || 1));

    runJob(job, {
      key,
      deviceId,
      platform,
      mode: mode === 'user' ? 'user' : 'bot',
      tokens: cleanTokens,
      chatIds: cleanChats,
      delaySec: safeDelay,
      messages: cleanMsgs,
      loopMode: !!loopMode,
      randomTag: !!randomTag,
      imageObj: imageObj || null
    });

    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/stop', async (req, res) => {
  const { key, deviceId, platform } = req.body || {};
  if (!key || !platform) return res.status(400).json({ ok: false });

  const job = getOrCreateJob(key, platform);
  if (job.isRunning) {
    job.shouldStop = true;
    const auth = await verifyKey(key, deviceId || '');
    if (!auth || !auth.ok) {
      job.stopReason = 'revoked';
    }
    if (job.timer) {
      clearInterval(job.timer);
      job.timer = null;
    }
    if (job.sleepResolve) {
      job.sleepResolve();
      job.sleepResolve = null;
    }
  }
  return res.json({ ok: true });
});

app.get('/api/status', async (req, res) => {
  const { key, platform } = req.query;
  if (!key || !platform) return res.status(400).json({ ok: false });
  const job = getOrCreateJob(String(key), String(platform));
  return res.json({
    ok: true,
    isRunning: job.isRunning,
    status: job.status,
    statusLabel: job.statusLabel,
    progressPct: job.progressPct,
    progressLabel: job.progressLabel,
    countdownLabel: job.countdownLabel,
    alert: job.alert,
    logs: job.logs
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`BURHAN TOOL Worker running on ${PORT}`));
