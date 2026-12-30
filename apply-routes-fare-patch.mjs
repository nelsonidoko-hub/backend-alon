// Adds `fromFare` (the cheapest fare on each route) to GET /routes, for the "Popular routes" chips.
// Run in the backend root:  node apply-routes-fare-patch.mjs
import fs from 'node:fs';
const f = 'src/modules/routes/routes.service.js';
if (!fs.existsSync(f)) { console.log('MISSING', f); process.exit(0); }
let s = fs.readFileSync(f, 'utf8'); const crlf = s.includes('\r\n'); s = s.replace(/\r\n/g, '\n');
if (s.includes('fromFare')) { console.log('SKIPPED already patched'); process.exit(0); }
const old = `  return routes
    .filter((r) => canSeeRoute(r, viewer))
    .map((r) => ({ id: String(r._id), name: r.name, stopCount: r.stops.length, private: Boolean(r.orgId) }));`;
const next = `  const mins = await Fare.aggregate([{ $group: { _id: '$routeId', min: { $min: '$amount' } } }]).catch(() => []);
  const fromFare = new Map(mins.map((m) => [String(m._id), m.min]));
  return routes
    .filter((r) => canSeeRoute(r, viewer))
    .map((r) => ({ id: String(r._id), name: r.name, stopCount: r.stops.length, private: Boolean(r.orgId), fromFare: fromFare.get(String(r._id)) ?? null }));`;
if (!s.includes(old)) { console.log('MISSING listRoutes block (file differs)'); process.exit(0); }
s = s.replace(old, next); if (crlf) s = s.replace(/\n/g, '\r\n');
fs.writeFileSync(f, s); console.log('PATCHED', f);
