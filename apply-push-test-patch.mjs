// Run from the backend root: node apply-push-test-patch.mjs
// Adds the missing POST /me/push-test route, so "Send me a test notification" works (it answered "route not found" before).
import fs from 'node:fs';
const edits = [
  ['src/modules/users/user.controller.js', 'PUSH_TEST_CTL',
    "import { emailUser } from '../notifications/email.notify.js';",
    "import { emailUser } from '../notifications/email.notify.js';\nimport { pushTest } from '../notifications/notifications.service.js'; // PUSH_TEST_CTL"],
  ['src/modules/users/user.controller.js', 'PUSH_TEST_HANDLER',
    "export const getPushKey = (_req, res) => {",
    "// PUSH_TEST_HANDLER: sends one test notification to this person's phones and says what happened.\nexport const testPush = asyncHandler(async (req, res) => {\n  res.json(await pushTest(req.user._id));\n});\n\nexport const getPushKey = (_req, res) => {"],
  ['src/modules/users/user.routes.js', 'PUSH_TEST_IMPORT',
    "  getPushKey,\n",
    "  getPushKey,\n  testPush, // PUSH_TEST_IMPORT\n"],
  ['src/modules/users/user.routes.js', 'PUSH_TEST_ROUTE',
    "router.get('/push-key', getPushKey);",
    "router.get('/push-key', getPushKey);\nrouter.post('/push-test', testPush); // PUSH_TEST_ROUTE"],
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
