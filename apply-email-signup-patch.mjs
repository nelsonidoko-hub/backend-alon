// Run from the backend root: node apply-email-signup-patch.mjs
// New people signing up with an email code were told "Please confirm you are 18 or older" even with the box ticked,
// because the email sign-in schema dropped the acceptTerms field before the server read it.
import fs from 'node:fs';
const file = 'src/modules/auth/auth.schema.js';
if (!fs.existsSync(file)) { console.log('MISSING', file); process.exit(0); }
const raw = fs.readFileSync(file, 'utf8');
const crlf = raw.includes('\r\n');
let t = raw.replace(/\r\n/g, '\n');
if (t.includes('EMAIL_TERMS')) { console.log('SKIPPED', file); process.exit(0); }
const from = "  name: z.string().trim().min(2).max(80).optional(),\n  role: z.enum(['passenger', 'driver']).optional(),\n});";
const start = t.indexOf('export const verifyEmailOtpSchema');
const at = t.indexOf(from, start);
if (start < 0 || at < 0 || at - start > 400) { console.log('MISSING', file, 'verifyEmailOtpSchema'); process.exit(0); }
t = t.slice(0, at) + "  name: z.string().trim().min(2).max(80).optional(),\n  role: z.enum(['passenger', 'driver']).optional(),\n  acceptTerms: z.boolean().optional(), // EMAIL_TERMS\n});" + t.slice(at + from.length);
fs.writeFileSync(file, crlf ? t.replace(/\n/g, '\r\n') : t);
console.log('PATCHED', file);
