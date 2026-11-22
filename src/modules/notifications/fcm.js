// Push to the FoloRide Android/iPhone apps through Firebase Cloud Messaging.
// Turned on by setting FIREBASE_SERVICE_ACCOUNT on Render. Without it, everything else keeps working.
import admin from 'firebase-admin';
import { env } from '../../config/env.js';
import { logger } from '../../utils/logger.js';

function readAccount(raw) {
  let t = String(raw || '').trim().replace(/^["']|["']$/g, '');
  if (!t) return null;
  if (!t.startsWith('{')) t = Buffer.from(t, 'base64').toString('utf8'); // base64 form
  const j = JSON.parse(t);
  if (j.private_key) j.private_key = String(j.private_key).replace(/\\n/g, '\n');
  return j;
}

let messaging = null;
try {
  const account = readAccount(env.FIREBASE_SERVICE_ACCOUNT);
  if (account) {
    admin.initializeApp({ credential: admin.credential.cert(account) });
    messaging = admin.messaging();
  }
} catch (err) {
  logger.error({ err: err.message }, 'FIREBASE_SERVICE_ACCOUNT is invalid, so phone-app push is OFF. Paste the whole service-account JSON on one line.');
}
export const fcmEnabled = Boolean(messaging);

// Sends to every token. Returns { sent, dead } where dead lists tokens Firebase says no longer exist.
export async function sendFcm(tokens, { title, body, data = {} }) {
  if (!messaging || !tokens?.length) return { sent: 0, dead: [] };
  const flat = {};
  for (const [k, v] of Object.entries(data)) if (v != null) flat[k] = typeof v === 'string' ? v : JSON.stringify(v);
  const res = await messaging.sendEachForMulticast({
    tokens,
    notification: { title, body },
    data: flat,
    android: { priority: 'high', notification: { channelId: 'default', sound: 'default' } },
    apns: { payload: { aps: { sound: 'default' } } },
  });
  const dead = [];
  res.responses.forEach((r, i) => {
    const c = r.error?.code;
    if (c === 'messaging/registration-token-not-registered' || c === 'messaging/invalid-registration-token') dead.push(tokens[i]);
  });
  return { sent: res.successCount, dead };
}
