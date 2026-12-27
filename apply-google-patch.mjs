// Run in the backend root (the folder with package.json):  node apply-google-patch.mjs
// Safe to run twice. Works with Windows (CRLF) line endings.
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const A = 'src/modules/auth';
let missing = 0;

function edit(file, label, fn) {
  const p = path.join(root, file);
  if (!fs.existsSync(p)) { console.log(`MISSING  ${label}  (no file ${file})`); missing++; return; }
  const raw = fs.readFileSync(p, 'utf8');
  const crlf = raw.includes('\r\n');
  const src = raw.replace(/\r\n/g, '\n');
  const out = fn(src);
  if (out === 'skip') { console.log(`SKIPPED  ${label}`); return; }
  if (out === null) { console.log(`MISSING  ${label}  (anchor not found in ${file})`); missing++; return; }
  fs.writeFileSync(p, crlf ? out.replace(/\n/g, '\r\n') : out);
  console.log(`PATCHED  ${label}`);
}

// 1. schema
edit(`${A}/auth.schema.js`, 'schema: socialCompleteSchema', (s) => {
  if (s.includes('socialCompleteSchema')) return 'skip';
  return s.replace(/\n*$/, '\n') + `
export const socialCompleteSchema = z.object({
  signupToken: z.string().min(20).max(4000),
  name: z.string().trim().min(2).max(80).optional(),
  acceptTerms: z.boolean().optional(),
});
`;
});

// 2. service: link by verified email, ask for terms instead of a phone, and finish the sign-up
edit(`${A}/auth.service.js`, 'service: Google sign-in without SMS', (s) => {
  if (s.includes('export async function socialComplete')) return 'skip';
  const a1 = "  // Not linked yet: hand back a short-lived pass that is only good for adding a phone number.";
  const a2 = "return { needPhone: true, signupToken, name: who.name || '' };";
  if (!s.includes(a1) || !s.includes(a2)) return null;
  s = s.replace(a1, `  // Google has already confirmed this email address. If a FoloRide account already uses it, sign into that account.
  if (who.email) {
    const byEmail = await User.findOne({ email: who.email });
    if (byEmail) {
      if (byEmail.role === 'admin') throw new AppError(403, 'Staff sign in on the admin site', 'FORBIDDEN');
      if (byEmail.status === 'blocked') throw new AppError(403, 'Account blocked', 'BLOCKED');
      const f = idField(provider);
      if (byEmail[f] && byEmail[f] !== who.id) throw new AppError(409, 'This email is linked to a different Google account', 'SOCIAL_CONFLICT');
      byEmail[f] = who.id;
      if (!byEmail.name && who.name) byEmail.name = who.name.slice(0, 80);
      await byEmail.save();
      return { user: byEmail, ...(await issueTokens(byEmail)) };
    }
  }
  // New person: hand back a short-lived pass. They confirm they are 18+ and accept the Terms, then the account is made.
  // No phone number or SMS code is needed; a phone can be added later in the profile.`);
  s = s.replace(a2, "return { needTerms: true, signupToken, name: who.name || '' };");
  return s.replace(/\n*$/, '\n') + `
// Second step of a first-time Google sign-in: the person accepts the Terms (and gives a name if Google had none).
export async function socialComplete({ signupToken, name, acceptTerms }) {
  let claim;
  try {
    claim = jwt.verify(signupToken, env.OTP_SECRET);
  } catch {
    throw new AppError(401, 'This sign-in expired. Start again', 'SOCIAL_EXPIRED');
  }
  if (claim.purpose !== 'social-signup') throw new AppError(401, 'This sign-in expired. Start again', 'SOCIAL_EXPIRED');
  const field = idField(claim.provider);
  let user = await User.findOne({ [field]: claim.id });
  if (!user) {
    const finalName = String(claim.name || name || '').trim().slice(0, 80);
    assertNewAccountDetails({ name: finalName, acceptTerms });
    const data = {
      name: finalName,
      email: claim.email,
      role: claim.role === 'driver' ? 'driver' : 'passenger',
      [field]: claim.id,
      ...consentFields(),
    };
    try {
      user = await User.create(data);
    } catch (err) {
      // An old database index treats "no phone" as one shared value. Fix it and try once more.
      if (err.code === 11000 && err.keyPattern?.phone) {
        const { ensurePhoneIndex } = await import('../../config/db.js');
        await ensurePhoneIndex();
        user = await User.create(data);
      } else throw err;
    }
    welcomeEmail(user);
  }
  if (user.status === 'blocked') throw new AppError(403, 'Account blocked', 'BLOCKED');
  return { user, ...(await issueTokens(user)) };
}
`;
});

// 3. controller
edit(`${A}/auth.controller.js`, 'controller: socialComplete', (s) => {
  if (s.includes('socialComplete')) return 'skip';
  return s.replace(/\n*$/, '\n') + `
export const socialComplete = asyncHandler(async (req, res) => {
  res.json(await auth.socialComplete(req.body));
});
`;
});

// 4. routes
edit(`${A}/auth.routes.js`, 'routes: POST /auth/social/complete', (s) => {
  if (s.includes('socialComplete')) return 'skip';
  if (!s.includes('socialPhoneSchema } from') || !s.includes('social, socialPhone }') || !s.includes("router.post('/social/phone'")) return null;
  s = s.replace('socialPhoneSchema } from', 'socialPhoneSchema, socialCompleteSchema } from');
  s = s.replace('social, socialPhone }', 'social, socialPhone, socialComplete }');
  s = s.replace("router.post('/social/phone'", "router.post('/social/complete', otpLimiter, validate(socialCompleteSchema), socialComplete);\nrouter.post('/social/phone'");
  return s;
});

// 5. never link or sign in an admin account through Google or Facebook
edit(`${A}/auth.service.js`, 'service: admin accounts never use Google', (s) => {
  if (s.includes('ADMIN-GUARD')) return 'skip';
  const b1 = "  const user = await User.findOne({ [idField(provider)]: who.id });\n  if (user) {\n";
  const b2 = "  let user = await User.findOne({ phone });\n  if (user) {\n";
  if (!s.includes(b1) || !s.includes(b2)) return null;
  s = s.replace(b1, b1 + "    if (user.role === 'admin') throw new AppError(403, 'Staff sign in on the admin site', 'FORBIDDEN'); // ADMIN-GUARD\n");
  s = s.replace(b2, b2 + "    if (user.role === 'admin') throw new AppError(403, 'Staff accounts cannot use Google sign-in', 'FORBIDDEN'); // ADMIN-GUARD\n");
  return s;
});

console.log(missing ? `\n${missing} edit(s) MISSING. Send me the file named above.` : '\nDone. Commit, push, and let Render redeploy.');
