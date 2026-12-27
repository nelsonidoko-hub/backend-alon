// Run in the backend root:  node apply-note-patch.mjs   (safe to run twice, works with CRLF)
import fs from 'node:fs';
const f = 'src/modules/taxi/taxi.routes.js';
if (!fs.existsSync(f)) { console.log('MISSING  ' + f); process.exit(1); }
const raw = fs.readFileSync(f, 'utf8');
const crlf = raw.includes('\r\n');
let s = raw.replace(/\r\n/g, '\n');
const old = "note: z.string().trim().min(3, 'Add a short note so the driver finds you').max(200)";
if (!s.includes(old)) { console.log(s.includes("note: z.string().trim().max(200).optional()") ? 'SKIPPED  pickup note already optional' : 'MISSING  note rule not found in ' + f); process.exit(0); }
s = s.replace(old, "note: z.string().trim().max(200).optional()");
fs.writeFileSync(f, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('PATCHED  pickup note is now optional');
