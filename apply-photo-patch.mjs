// Run in the backend root:  node apply-photo-patch.mjs
// Adds rider profile photos: User.photoKey, PUT/DELETE /me/photo, photoUrl on /me, and lets riders presign a 'profile' upload.
import fs from 'node:fs';
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
function patch(file, label, fn) {
  const raw = read(file);
  if (raw === null) return console.log(`MISSING  ${label} (${file} not found)`);
  const crlf = raw.includes('\r\n');
  const src = raw.replace(/\r\n/g, '\n');
  const out = fn(src);
  if (out === 'SKIP') return console.log(`SKIPPED  ${label}`);
  if (out === null) return console.log(`MISSING  ${label} (code differs, send me this file)`);
  fs.writeFileSync(file, crlf ? out.replace(/\n/g, '\r\n') : out);
  console.log(`PATCHED  ${label}`);
}

patch('src/modules/users/user.model.js', 'User.photoKey', (s) => {
  if (s.includes('photoKey')) return 'SKIP';
  const a = "    blockReason: { type: String, maxlength: 200 },";
  if (!s.includes(a)) return null;
  return s.replace(a, "    photoKey: { type: String, maxlength: 200 }, // profile photo in storage, profiles/<userId>/...\n" + a);
});

patch('src/modules/uploads/upload.routes.js', 'riders may upload a profile photo', (s) => {
  if (s.includes('RIDER_PROFILE_ONLY')) return 'SKIP';
  const a = "router.use(authenticate, requireRole('driver'));";
  if (!s.includes(a)) return null;
  let o = s.replace(a, "router.use(authenticate, requireRole('driver', 'passenger'));");
  const b = "    const { purpose, contentType, size } = req.body;";
  if (!o.includes(b)) return null;
  o = o.replace(b, b + "\n    // RIDER_PROFILE_ONLY: riders can upload their own photo, nothing else\n    if (req.user.role !== 'driver' && purpose !== 'profile') throw new AppError(403, 'Not allowed', 'FORBIDDEN');");
  return o;
});

patch('src/modules/users/user.controller.js', 'getMe photoUrl + PUT/DELETE photo', (s) => {
  if (s.includes('setPhoto')) return 'SKIP';
  const a = "export const getMe = asyncHandler(async (req, res) => {\n  res.json({ user: req.user });\n});";
  if (!s.includes(a)) return null;
  let o = s.replace(a, `async function withPhoto(user) {
  const j = user.toJSON ? user.toJSON() : { ...user };
  j.photoUrl = (await fileUrl(user.photoKey).catch(() => null)) || null;
  return j;
}

export const getMe = asyncHandler(async (req, res) => {
  res.json({ user: await withPhoto(req.user) });
});

export const setPhoto = asyncHandler(async (req, res) => {
  const key = String(req.body?.key || '');
  if (!key.startsWith(\`profiles/\${req.user._id}/\`)) throw new AppError(400, 'That photo is not valid', 'BAD_PHOTO');
  const old = req.user.photoKey;
  req.user.photoKey = key;
  await req.user.save();
  if (req.user.role === 'driver') await Driver.updateOne({ userId: req.user._id }, { $set: { profilePhotoKey: key } }).catch(() => {});
  if (old && old !== key) deleteObjects([old]).catch(() => {});
  res.json({ user: await withPhoto(req.user) });
});

export const removePhoto = asyncHandler(async (req, res) => {
  const old = req.user.photoKey;
  req.user.photoKey = undefined;
  await req.user.save();
  if (old) deleteObjects([old]).catch(() => {});
  res.json({ user: await withPhoto(req.user) });
});`);
  o = o.replace("  await req.user.save();\n  res.json({ user: req.user });\n});\n\nexport const getPushKey", "  await req.user.save();\n  res.json({ user: await withPhoto(req.user) });\n});\n\nexport const getPushKey");
  o = o.replace("import { User } from './user.model.js';", "import { User } from './user.model.js';\nimport { Driver } from '../drivers/driver.model.js';\nimport { fileUrl, deleteObjects } from '../uploads/storage.service.js';");
  return o;
});

patch('src/modules/users/user.routes.js', 'routes /me/photo', (s) => {
  if (s.includes("'/photo'")) return 'SKIP';
  const a = "router.post('/phone/request'";
  if (!s.includes(a)) return null;
  let o = s.replace(a, "router.put('/photo', setPhoto);\nrouter.delete('/photo', removePhoto);\n" + a);
  o = o.replace("  getMe,\n", "  getMe,\n  setPhoto,\n  removePhoto,\n");
  return o;
});
