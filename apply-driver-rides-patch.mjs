// Run in the backend root:  node apply-driver-rides-patch.mjs
// One account can ride and drive: a driver passes every rider check, cannot book their own cab,
// gets live booking updates, and a rider can switch on driver mode with POST /me/become-driver.
import fs from 'node:fs';
function patch(file, label, fn) {
  if (!fs.existsSync(file)) return console.log(`MISSING  ${label} (${file} not found)`);
  const raw = fs.readFileSync(file, 'utf8');
  const crlf = raw.includes('\r\n');
  const out = fn(raw.replace(/\r\n/g, '\n'));
  if (out === 'SKIP') return console.log(`SKIPPED  ${label}`);
  if (out === null) return console.log(`MISSING  ${label} (code differs, send me this file)`);
  fs.writeFileSync(file, crlf ? out.replace(/\n/g, '\r\n') : out);
  console.log(`PATCHED  ${label}`);
}

patch('src/middleware/auth.js', 'drivers pass rider checks', (s) => {
  if (s.includes('DRIVER_CAN_RIDE')) return 'SKIP';
  const a = "if (!req.user || !roles.includes(req.user.role)) {";
  if (!s.includes(a)) return null;
  return s.replace(a, "// DRIVER_CAN_RIDE: a driver can also use everything a rider can\n    const ok = req.user && (roles.includes(req.user.role) || (req.user.role === 'driver' && roles.includes('passenger')));\n    if (!ok) {");
});

patch('src/realtime/socket.js', 'drivers get rider booking updates', (s) => {
  if (s.includes("role === 'passenger' || role === 'driver'")) return 'SKIP';
  const a = "} else if (role === 'passenger') {";
  if (!s.includes(a)) return null;
  return s.replace(a, "}\n      if (role === 'passenger' || role === 'driver') {");
});

patch('src/modules/bookings/bookings.service.js', 'cannot book your own cab', (s) => {
  if (s.includes('OWN_CAB')) return 'SKIP';
  const re = /(  if \(!driver \|\| driver\.status !== ["']approved["']\) \{\n[\s\S]*?\n  \}\n)/;
  if (!re.test(s)) return null;
  return s.replace(re, `$1  // OWN_CAB\n  if (String(driver.userId) === String(user._id)) {\n    throw new AppError(400, "You can't book your own cab", 'OWN_CAB');\n  }\n`);
});

patch('src/modules/users/user.controller.js', 'POST /me/become-driver', (s) => {
  if (s.includes('becomeDriver')) return 'SKIP';
  return s + `
// A rider turns on driver mode. The account, wallet and phone stay the same; the driver app then asks for licence and car details.
export const becomeDriver = asyncHandler(async (req, res) => {
  if (req.user.role === 'passenger') {
    req.user.role = 'driver';
    await req.user.save();
  }
  res.json({ user: req.user, role: req.user.role });
});
`;
});

patch('src/modules/users/user.routes.js', 'route become-driver', (s) => {
  if (s.includes('become-driver')) return 'SKIP';
  const a = "router.put('/photo'";
  if (!s.includes(a)) return null;
  let o = s.replace(a, "router.post('/become-driver', becomeDriver);\n" + a);
  o = o.replace("  getMe,\n", "  getMe,\n  becomeDriver,\n");
  return o;
});
