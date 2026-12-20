import fs from 'fs';
import path from 'path';

const DATA_DIR = path.resolve('./data');

function argVal(flag) {
    const i = process.argv.indexOf(flag);
    return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

const fromName = argVal('--from') || 'accounts';
const intoRaw = argVal('--into');
if (!intoRaw) {
    console.error('Usage: node split-accounts.mjs --from accounts --into acc_sa1_1,acc_sa1_2,acc_sa1_3,acc_sa2_1,acc_sa2_2');
    process.exit(1);
}

const intoNames = intoRaw.split(',').map(s => s.trim()).filter(Boolean);
if (!intoNames.length) { console.error('no target stores'); process.exit(1); }

const fromFile = path.join(DATA_DIR, `${fromName}.json`);
if (!fs.existsSync(fromFile)) { console.error(`source store missing: ${fromFile}`); process.exit(1); }

const all = JSON.parse(fs.readFileSync(fromFile, 'utf8'));
if (!Array.isArray(all)) { console.error('source store is not an array'); process.exit(1); }

const cliLimit = argVal('--limit');
const pool = cliLimit ? all.slice(0, parseInt(cliLimit, 10)) : all;

const withCookies = pool.filter(a => a && a.cookies);
const loginOnly   = pool.filter(a => a && !a.cookies && a.password);
const unusable    = pool.filter(a => a && !a.cookies && !a.password);

console.log(`source: ${pool.length} accounts (cookies=${withCookies.length}, login-only=${loginOnly.length}, unusable=${unusable.length})`);
if (unusable.length) console.log(`note: ${unusable.length} unusable (no cookies, no password) skipped`);

// round-robin - cookies first since they resume cleaner
const buckets = intoNames.map(() => []);
let idx = 0;
for (const acc of withCookies) { buckets[idx % intoNames.length].push(acc); idx++; }
for (const acc of loginOnly)   { buckets[idx % intoNames.length].push(acc); idx++; }

for (let i = 0; i < intoNames.length; i++) {
    const name = intoNames[i];
    const file = path.join(DATA_DIR, `${name}.json`);
    fs.writeFileSync(file, JSON.stringify(buckets[i], null, 2));
    console.log(`wrote ${buckets[i].length} accounts -> data/${name}.json`);
}

console.log(`done. distributed ${buckets.reduce((s, b) => s + b.length, 0)} accounts across ${intoNames.length} stores`);