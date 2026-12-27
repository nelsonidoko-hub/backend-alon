// Run in the backend root:  node apply-withdrawal-patch.mjs
// Users no longer see raw Paystack errors on failed withdrawals. The raw reason stays in the database and the admin page.
import fs from 'node:fs';
const file = 'src/modules/wallet/wallet.service.js';
if (!fs.existsSync(file)) { console.log('MISSING ' + file + ' (run this in the backend root)'); process.exit(1); }
let s = fs.readFileSync(file, 'utf8');
const crlf = s.includes('\r\n');
s = s.replace(/\r\n/g, '\n');
const edits = [
  {
    name: 'friendly reason helper + list',
    done: 'userFacingReason',
    from: `export const listWithdrawals = (userId) =>
  Withdrawal.find({ userId }).sort('-createdAt').limit(30).populate('bankAccountId', 'bankName accountLast4 accountName').lean();`,
    to: `// Provider errors (Paystack etc.) are for the developer. A user only sees a plain sentence; admin rejections keep their written reason.
export const userFacingReason = (status, reason) =>
  status === 'failed' ? 'We could not send this just now. Your money was returned to your wallet. Please try again later.' : reason;

export const listWithdrawals = async (userId) => {
  const rows = await Withdrawal.find({ userId }).sort('-createdAt').limit(30).populate('bankAccountId', 'bankName accountLast4 accountName').lean();
  return rows.map((w) => (w.failureReason ? { ...w, failureReason: userFacingReason(w.status, w.failureReason) } : w));
};`,
  },
  {
    name: 'failure notification text',
    done: 'userFacingReason(status, reason)}`',
    from: "body: `${naira(result.wd.amountKobo)} was returned to your wallet. ${reason}`",
    to: "body: `${naira(result.wd.amountKobo)} was returned to your wallet. ${status === 'failed' ? 'We could not send it just now. Please try again later.' : reason}`",
  },
];
for (const e of edits) {
  if (s.includes(e.done) || (e.name === 'failure notification text' && s.includes("status === 'failed' ? 'We could not send it"))) { console.log('SKIPPED ' + e.name); continue; }
  if (!s.includes(e.from)) { console.log('MISSING ' + e.name); continue; }
  s = s.replace(e.from, e.to); console.log('PATCHED ' + e.name);
}
fs.writeFileSync(file, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('Done.');
