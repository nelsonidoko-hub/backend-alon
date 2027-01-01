import { sendEmail } from './email.service.js';
import { emailUser } from './email.notify.js';
import webpush from 'web-push';
import { env } from '../../config/env.js';
import { logger } from '../../utils/logger.js';
import { User } from '../users/user.model.js';
import { emitToUser, isUserOnline } from '../../realtime/io.js';
import { sendSms } from './sms.service.js';
import { fcmEnabled, sendFcm } from './fcm.js';
import { Notification } from './notification.model.js';
import { whatsappNotify } from '../whatsapp/whatsapp.notify.js'; // FEATURE: WHATSAPP

// Render env values sometimes arrive with quotes, spaces or "=" padding. Clean them, and never let a bad key stop the server.
const cleanKey = (v) => String(v || '').trim().replace(/^["']|["']$/g, '').replace(/=+$/, '').replace(/\s+/g, '');
let vapidOk = false;
if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(env.VAPID_SUBJECT, cleanKey(env.VAPID_PUBLIC_KEY), cleanKey(env.VAPID_PRIVATE_KEY));
    vapidOk = true;
  } catch (err) {
    logger.error({ err: err.message }, 'VAPID keys are invalid, so phone push is OFF. Generate them with: npx web-push generate-vapid-keys, and paste each value with no quotes or spaces.');
  }
}
export const pushEnabled = vapidOk;

export const presentNotification = (n) => ({
  id: String(n._id),
  type: n.type,
  title: n.title,
  body: n.body,
  url: n.url,
  readAt: n.readAt || null,
  createdAt: n.createdAt,
});

/**
 * Sends a live event to the user's open app. When a title is given it is also saved to the
 * user's inbox, sent as a push if the app is closed, and (if sms is true) as an SMS when push is not possible.
 */
export async function notifyUser(userId, event, payload = {}, { title, body, sms = false, whatsapp = false, type, url, email, always = false } = {}) {
  try {
    emitToUser(userId, event, payload);
    // email: true sends the title and body as an email; an object gives a richer one (see email.notify.js). Sent whether or not the app is open.
    if (email) emailUser(userId, email === true ? { subject: title, heading: title, lines: [body] } : email);
    if (title) {
      const item = await Notification.create({ userId, type: type || event, title, body, url, data: payload });
      emitToUser(userId, 'notification:new', presentNotification(item));
    }
    // `always` = important ride updates: send the phone push even if the app is open or only just went to the background.
    if (!always && await isUserOnline(userId)) return;

    const user = await User.findById(userId).select('phone email notificationPrefs +pushSubscriptions +fcmTokens');
    if (!user) return;

    let pushed = false;
    if (pushEnabled && title && user.notificationPrefs?.push !== false /* PUSH_PREF */ && user.pushSubscriptions?.length) {
      for (const sub of user.pushSubscriptions) {
        try {
          await webpush.sendNotification(
            { endpoint: sub.endpoint, keys: sub.keys },
            JSON.stringify({ title, body, event, data: { ...payload, url } })
          );
          pushed = true;
        } catch (err) {
          if (err.statusCode === 404 || err.statusCode === 410) {
            await User.updateOne({ _id: userId }, { $pull: { pushSubscriptions: { endpoint: sub.endpoint } } });
          }
        }
      }
    }
    // Installed Android/iPhone app (Firebase)
    if (fcmEnabled && title && user.notificationPrefs?.push !== false /* PUSH_PREF_FCM */ && user.fcmTokens?.length) {
      try {
        const tokens = user.fcmTokens.map((t) => t.token);
        const { sent, dead } = await sendFcm(tokens, { title, body, data: { ...payload, event, url } });
        if (sent > 0) pushed = true;
        if (dead.length) await User.updateOne({ _id: userId }, { $pull: { fcmTokens: { token: { $in: dead } } } });
      } catch (err) {
        logger.warn({ err: err.message }, 'FCM send failed');
      }
    }
    if (!pushed && title) logger.info({ userId: String(userId), event, webPhones: user.pushSubscriptions?.length || 0, appPhones: user.fcmTokens?.length || 0, pushOff: user.notificationPrefs?.push === false }, 'push: not delivered to any phone'); // PUSH_LOG
    // >>> FEATURE: WHATSAPP (start). Riders who chat with FoloRide, or turn it on in Profile, get important updates here. Off with WHATSAPP_ENABLED=false
    if (!pushed && (sms || whatsapp) && body && user.notificationPrefs?.whatsapp === true) {
      if (user.phone && await whatsappNotify(user.phone, title ? `${title}\n${body}` : body)) return;
    }
    // <<< FEATURE: WHATSAPP (end)
    const smsAllowed = user.notificationPrefs?.sms !== false;
    if (!pushed && sms && smsAllowed && body) {
      if (user.phone) await sendSms(user.phone, body);
      else if (user.email && !email) await sendEmail(user.email, title || 'FoloRide', body); // email-only accounts
    }
  } catch (err) {
    logger.error({ err }, 'notifyUser failed');
  }
}

/**
 * Sends one test notification straight to this user's phones and says what happened, so a person can see
 * whether push works without waiting for a real booking.
 */
export async function pushTest(userId) {
  const user = await User.findById(userId).select('+pushSubscriptions +fcmTokens');
  const subs = user?.pushSubscriptions || [];
  const tokens = (user?.fcmTokens || []).map((t) => t.token);
  const out = { vapidOk: pushEnabled, browserPhones: subs.length, appPhones: tokens.length, delivered: 0, errors: [] };
  const payload = JSON.stringify({ title: 'FoloRide test', body: 'Notifications are working on this phone.', event: 'test', data: { url: '/' } });
  if (pushEnabled) {
    for (const sub of subs) {
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload);
        out.delivered += 1;
      } catch (err) {
        out.errors.push(`browser push failed (${err.statusCode || err.message})`);
        if (err.statusCode === 404 || err.statusCode === 410) await User.updateOne({ _id: userId }, { $pull: { pushSubscriptions: { endpoint: sub.endpoint } } });
      }
    }
  }
  if (fcmEnabled && tokens.length) {
    try {
      const r = await sendFcm(tokens, { title: 'FoloRide test', body: 'Notifications are working on this phone.', data: { url: '/' } });
      out.delivered += r.sent;
      if (r.dead.length) await User.updateOne({ _id: userId }, { $pull: { fcmTokens: { token: { $in: r.dead } } } });
    } catch (err) { out.errors.push(`app push failed (${err.message})`); }
  }
  if (!pushEnabled && !tokens.length) out.summary = 'Phone push is OFF on the server: the VAPID keys on Render are missing or invalid. Check the Render logs.';
  else if (!subs.length && !tokens.length) out.summary = 'This account has no phone registered yet. Tap "Allow notifications on this device", allow it, then test again.';
  else if (out.delivered > 0) out.summary = `Sent to ${out.delivered} phone${out.delivered > 1 ? 's' : ''}. If nothing appears, check the phone's notification settings or close the app and test again.`;
  else out.summary = `Could not deliver. ${out.errors.join('; ') || 'No error reported.'}`;
  return out;
}
