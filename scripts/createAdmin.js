import { connectDb, disconnectDb } from '../src/config/db.js';
import { User } from '../src/modules/users/user.model.js';
import { hashPassword, checkNewPassword } from '../src/modules/adminauth/adminauth.service.js';
import { normalizePhone } from '../src/utils/phone.js';

// Usage:
//   npm run create-admin -- you@example.com "Your Name" 'a-strong-password1'            (new or existing account with that email)
//   npm run create-admin -- you@example.com "Your Name" 'a-strong-password1' 08012345678 (turn the account with that phone into an admin and give it the email)
const [email, name, password, phoneArg] = process.argv.slice(2);
if (!email || !email.includes('@') || !name || !password) {
  console.error('Usage: npm run create-admin -- you@example.com "Your Name" \'password\' [08012345678]');
  process.exit(1);
}
try { checkNewPassword(password); } catch (e) { console.error(e.message); process.exit(1); }
const phone = phoneArg ? normalizePhone(phoneArg) : null;
if (phoneArg && !phone) { console.error('That phone number is not valid'); process.exit(1); }

await connectDb();
const update = { role: 'admin', status: 'active', email: email.toLowerCase(), name, passwordHash: await hashPassword(password), passwordChangedAt: new Date() };
const filter = phone ? { phone } : { email: email.toLowerCase() };
if (phone) update.phoneVerifiedAt = new Date();
await User.findOneAndUpdate(filter, { $set: update }, { upsert: true, new: true });
console.log(`Admin ready: ${email}. Sign in on the admin site with your email and password.`);
await disconnectDb();
