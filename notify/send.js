const fs = require('fs');

function dedupeNotifications(list) {
  const seen = new Set();
  const out = [];
  for (const n of (Array.isArray(list) ? list : [])) {
    if (!n || typeof n !== 'object') continue;
    const d = n.data && typeof n.data === 'object' ? n.data : {};
    const key = String(d.dedupKey || d.ticketId || d.jobId || `${n.title || ''}|${n.body || ''}`).trim();
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(n);
  }
  return out;
}

function buildFcmPayload(n, topic = 'bet-assist') {
  const d = n.data && typeof n.data === 'object' ? n.data : {};
  const dedupKey = String(d.dedupKey || d.ticketId || d.jobId || `${n.title || ''}|${n.body || ''}`).trim();
  const collapseKey = dedupKey.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 64) || 'bet_assist_ticket';
  const payload = {
    topic,
    notification: {
      title: String(n.title || 'BetBrain'),
      body: String(n.body || ''),
    },
    android: {
      priority: 'high',
      collapseKey,
      notification: {
        tag: dedupKey || collapseKey,
        channelId: 'bet_assist_tickets',
        clickAction: 'FLUTTER_NOTIFICATION_CLICK',
        sound: 'default',
      },
    },
  };
  if (Object.keys(d).length > 0) {
    payload.data = Object.fromEntries(
      Object.entries({ ...d, ...(dedupKey ? { dedupKey } : {}) }).map(([k, v]) => [String(k), String(v)])
    );
  }
  return payload;
}

async function sendNotifications(list, messaging) {
  const unique = dedupeNotifications(list);
  const sent = [];
  for (const n of unique) {
    const payload = buildFcmPayload(n);
    const msgId = await messaging.send(payload);
    sent.push({ title: n.title, msgId, payload });
  }
  return sent;
}

module.exports = { dedupeNotifications, buildFcmPayload, sendNotifications };

if (require.main === module) {
  const { initializeApp, cert } = require('firebase-admin/app');
  const { getMessaging } = require('firebase-admin/messaging');

  const file = 'out.json';
  if (!fs.existsSync(file)) {
    console.log('Nothing to send');
    process.exit(0);
  }
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(list) || !list.length) {
    console.log('Nothing to send');
    process.exit(0);
  }

  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) {
    console.error('The secret FIREBASE_SERVICE_ACCOUNT is missing or empty');
    process.exit(1);
  }
  let account;
  try {
    account = JSON.parse(raw);
  } catch (e) {
    console.error('The secret FIREBASE_SERVICE_ACCOUNT is not the full text of the Firebase key file');
    process.exit(1);
  }

  initializeApp({ credential: cert(account) });
  const messaging = getMessaging();

  sendNotifications(list, messaging)
    .then((sent) => {
      for (const s of sent) console.log('Sent:', s.title, s.msgId || '');
    })
    .catch((e) => {
      console.error('Send failed:', e.message);
      process.exit(1);
    });
}
