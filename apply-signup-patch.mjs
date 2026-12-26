// Run from the backend root:  node apply-signup-patch.mjs
// Safe to run twice. Each edit says PATCHED, SKIPPED (already done) or MISSING (code differs: do it by hand from README).
import fs from 'node:fs';
const root = process.argv[2] || '.';
const p = (f) => `${root}/src/modules/${f}`;
const edits = [];
const patch = (file, label, find, replace, done) => edits.push({ file, label, find, replace, done });

// ---- user.model.js
patch('users/user.model.js', 'consent fields', `    phoneVerifiedAt: Date,\n`,
`    phoneVerifiedAt: Date,\n    ageConfirmedAt: Date, // when they confirmed they are 18+ at sign-up\n    termsAcceptedAt: Date,\n    termsVersion: String,\n`, 'ageConfirmedAt');

// ---- auth.schema.js
patch('auth/auth.schema.js', 'email verify schema acceptTerms',
`  code: z.string().regex(/^\\d{6}$/, 'Code must be 6 digits'),\n  name: z.string().trim().min(2).max(80).optional(),\n});\n\nexport const verifyOtpSchema`,
`  code: z.string().regex(/^\\d{6}$/, 'Code must be 6 digits'),\n  name: z.string().trim().min(2).max(80).optional(),\n  role: z.enum(['passenger', 'driver']).optional(),\n  acceptTerms: z.boolean().optional(),\n});\n\nexport const verifyOtpSchema`, 'role: z.enum([\'passenger\', \'driver\']).optional(),\n  acceptTerms: z.boolean().optional(),\n});\n\nexport const verifyOtpSchema');
patch('auth/auth.schema.js', 'phone verify schema acceptTerms',
`  name: z.string().trim().min(2).max(80).optional(),\n  role: z.enum(['passenger', 'driver']).optional(),\n});\n\nexport const refreshSchema`,
`  name: z.string().trim().min(2).max(80).optional(),\n  role: z.enum(['passenger', 'driver']).optional(),\n  acceptTerms: z.boolean().optional(),\n});\n\nexport const refreshSchema`, 'acceptTerms: z.boolean().optional(),\n});\n\nexport const refreshSchema');
patch('auth/auth.schema.js', 'social phone schema name + acceptTerms',
`  phone,\n  code: z.string().regex(/^\\d{6}$/, 'Code must be 6 digits'),\n});`,
`  phone,\n  code: z.string().regex(/^\\d{6}$/, 'Code must be 6 digits'),\n  name: z.string().trim().min(2).max(80).optional(),\n  acceptTerms: z.boolean().optional(),\n});`, "'Code must be 6 digits'),\n  name: z.string().trim().min(2).max(80).optional(),\n  acceptTerms");

// ---- auth.service.js
patch('auth/auth.service.js', 'import rules', `import { verifyProvider } from './social.js';`,
`import { verifyProvider } from './social.js';\nimport { assertNewAccountDetails, consentFields } from './signup-rules.js';`, 'signup-rules.js');
patch('auth/auth.service.js', 'email verify signature', `export async function verifyEmailOtp({ email, code, name, role }) {`,
`export async function verifyEmailOtp({ email, code, name, role, acceptTerms }) {`, 'verifyEmailOtp({ email, code, name, role, acceptTerms })');
patch('auth/auth.service.js', 'email new account', `    const data = { name, email, role: role === 'driver' ? 'driver' : 'passenger' };`,
`    assertNewAccountDetails({ name, acceptTerms });\n    const data = { name, email, role: role === 'driver' ? 'driver' : 'passenger', ...consentFields() };`, 'assertNewAccountDetails({ name, acceptTerms });\n    const data');
patch('auth/auth.service.js', 'phone verify signature', `export async function verifyOtp({ phone, code, name, role }) {`,
`export async function verifyOtp({ phone, code, name, role, acceptTerms }) {`, 'verifyOtp({ phone, code, name, role, acceptTerms })');
patch('auth/auth.service.js', 'phone new account', `    user = await User.create({\n      phone,\n      name,\n      role: channel`,
`    assertNewAccountDetails({ name, acceptTerms });\n    user = await User.create({\n      phone,\n      name,\n      ...consentFields(),\n      role: channel`, 'assertNewAccountDetails({ name, acceptTerms });\n    user = await User.create({\n      phone');
patch('auth/auth.service.js', 'google: fill name for returning linked user', `    if (user.status === 'blocked') throw new AppError(403, 'Account blocked', 'BLOCKED');\n    return { user, ...(await issueTokens(user)) };`,
`    if (user.status === 'blocked') throw new AppError(403, 'Account blocked', 'BLOCKED');\n    if (!user.name && who.name) { user.name = who.name.slice(0, 80); await user.save(); }\n    return { user, ...(await issueTokens(user)) };`, 'user.name = who.name.slice');
patch('auth/auth.service.js', 'social phone signature', `export async function socialLinkPhone({ signupToken, phone, code }) {`,
`export async function socialLinkPhone({ signupToken, phone, code, name, acceptTerms }) {`, 'socialLinkPhone({ signupToken, phone, code, name, acceptTerms })');
patch('auth/auth.service.js', 'social new account', `    user = await User.create({\n      phone,\n      name: claim.name?.slice(0, 80),`,
`    const finalName = (claim.name || name || '').slice(0, 80);\n    assertNewAccountDetails({ name: finalName, acceptTerms });\n    user = await User.create({\n      phone,\n      name: finalName,\n      ...consentFields(),`, 'const finalName');
patch('auth/auth.service.js', 'request email otp isNew', `  return mailCode(email);\n}\n\nexport async function verifyEmailOtp`,
`  return { ...(await mailCode(email)), isNew: !user };\n}\n\nexport async function verifyEmailOtp`, 'isNew: !user');

// ---- auth.controller.js
patch('auth/auth.controller.js', 'controller import', `import * as auth from './auth.service.js';`,
`import * as auth from './auth.service.js';\nimport { phoneIsNew } from './signup-rules.js';`, 'phoneIsNew');
patch('auth/auth.controller.js', 'request otp isNew', `  await auth.requestOtp(req.body.phone);\n  res.json({ message: 'Code sent' });`,
`  const isNew = await phoneIsNew(req.body.phone);\n  await auth.requestOtp(req.body.phone);\n  res.json({ message: 'Code sent', isNew });`, 'const isNew = await phoneIsNew');

// ---- social.js
patch('auth/social.js', 'google name fallback', `return { id: me.sub, name: me.name, email: me.email_verified ? me.email : undefined };`,
`return { id: me.sub, name: me.name || [me.given_name, me.family_name].filter(Boolean).join(' ') || undefined, email: me.email_verified ? me.email : undefined };`, 'me.given_name');

let bad = 0;
for (const e of edits) {
  const f = p(e.file);
  if (!fs.existsSync(f)) { console.log(`MISSING FILE ${e.file} :: ${e.label}`); bad++; continue; }
  let s = fs.readFileSync(f, 'utf8');
  if (s.includes(e.done)) { console.log(`SKIPPED  ${e.file} :: ${e.label}`); continue; }
  if (!s.includes(e.find)) { console.log(`MISSING  ${e.file} :: ${e.label}  (do this one by hand)`); bad++; continue; }
  fs.writeFileSync(f, s.replace(e.find, e.replace));
  console.log(`PATCHED  ${e.file} :: ${e.label}`);
}
console.log(bad ? `\n${bad} edit(s) need doing by hand (see README).` : '\nAll done.');
