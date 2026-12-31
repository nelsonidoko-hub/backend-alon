// Run from the backend root: node apply-notification-prefs-patch.mjs
// 1) User model: save push, email and categories (before this, only sms and whatsapp were kept, so switches could not be turned off).
// 2) Notifications: respect "Notifications on this phone" when it is switched off.
import fs from 'node:fs';
const edits = [
  ['src/modules/users/user.model.js', 'NOTIF_PREFS_SAVED',
    "notificationPrefs: { sms: { type: Boolean, default: true }, whatsapp: { type: Boolean, default: false } },",
    "notificationPrefs: { sms: { type: Boolean, default: true }, whatsapp: { type: Boolean, default: false }, email: { type: Boolean }, push: { type: Boolean }, categories: { type: mongoose.Schema.Types.Mixed } }, // NOTIF_PREFS_SAVED"],
  ['src/modules/notifications/notifications.service.js', 'PUSH_PREF',
    "if (pushEnabled && title && user.pushSubscriptions?.length) {",
    "if (pushEnabled && title && user.notificationPrefs?.push !== false /* PUSH_PREF */ && user.pushSubscriptions?.length) {"],
  ['src/modules/notifications/notifications.service.js', 'PUSH_PREF_FCM',
    "if (fcmEnabled && title && user.fcmTokens?.length) {",
    "if (fcmEnabled && title && user.notificationPrefs?.push !== false /* PUSH_PREF_FCM */ && user.fcmTokens?.length) {"],
];
for (const [file, mark, from, to] of edits) {
  if (!fs.existsSync(file)) { console.log('MISSING', file); continue; }
  const raw = fs.readFileSync(file, 'utf8');
  const crlf = raw.includes('\r\n');
  let t = raw.replace(/\r\n/g, '\n');
  if (t.includes(mark)) { console.log('SKIPPED', file, mark); continue; }
  if (!t.includes(from)) { console.log('MISSING', file, mark); continue; }
  t = t.replace(from, to);
  fs.writeFileSync(file, crlf ? t.replace(/\n/g, '\r\n') : t);
  console.log('PATCHED', file, mark);
}
