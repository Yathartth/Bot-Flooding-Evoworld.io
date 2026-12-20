import fs from 'fs';
import path from 'path';

const API_URL =
    'https://api.proxyscrape.com/v4/free-proxy-list/get' +
    '?request=display_proxies' +
    '&proxy_format=protocolipport' +
    '&format=text' +
    '&protocol=socks4%2Csocks5' +
    '&anonymity=elite%2Canonymous';

const DATA_DIR = path.resolve('./data');
const ALIVE_FILE = path.join(DATA_DIR, 'proxies_alive.txt');
const INTERVAL_MS = 5 * 60 * 1000;

function ensureDir() {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function normalizeLine(line) {
    let s = String(line || '').trim();
    if (!s || s.startsWith('#')) return null;

    s = s.replace(/\/\/user:pass@/i, '//');

    if (!/^socks[45]:\/\//i.test(s)) {
        if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(s)) s = `socks5://${s}`;
        else return null;
    }

    const m = /^(socks[45]):\/\/(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/i.exec(s);
    if (!m) return null;

    const [, schemeRaw, ip, portStr] = m;
    const port = parseInt(portStr, 10);
    if (port < 1 || port > 65535) return null;

    const scheme = schemeRaw.toLowerCase() === 'socks4' ? 'socks4' : 'socks5';
    return `${scheme}://${ip}:${port}`;
}

function readExisting() {
    if (!fs.existsSync(ALIVE_FILE)) return { lines: [], known: new Set() };

    const raw = fs.readFileSync(ALIVE_FILE, 'utf8');
    const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

    const known = new Set();
    for (const line of lines) {
        const n = normalizeLine(line);
        if (n) known.add(n);
    }

    return { lines, known };
}

async function fetchNewProxies() {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 30000);

    try {
        const res = await fetch(API_URL, {
            signal: controller.signal,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36',
                'Accept': 'text/plain,*/*'
            }
        });

        if (!res.ok) throw new Error(`http ${res.status}`);

        const text = await res.text();
        const raw = text.split(/\r?\n/);

        const out = [];
        const seen = new Set();
        for (const line of raw) {
            const n = normalizeLine(line);
            if (!n) continue;
            if (seen.has(n)) continue;
            seen.add(n);
            out.push(n);
        }
        return out;
    } finally {
        clearTimeout(t);
    }
}

async function fetchOnce() {
    console.log(`[FETCH] GET ${API_URL}`);

    let fetched;
    try {
        fetched = await fetchNewProxies();
    } catch (e) {
        console.error(`[FETCH] failed: ${e.message} — keeping existing file untouched`);
        return;
    }

    if (!fetched.length) {
        console.warn('[FETCH] got 0 valid proxies — keeping existing file untouched');
        return;
    }

    const { lines: existingLines, known } = readExisting();

    const additions = [];
    for (const p of fetched) {
        if (known.has(p)) continue;
        known.add(p);
        additions.push(p);
    }

    if (!additions.length) {
        console.log(`[FETCH] fetched ${fetched.length}, all already in proxies_alive.txt — nothing to add`);
        return;
    }

    ensureDir();
    const all = [...existingLines, ...additions];
    const tmp = ALIVE_FILE + '.tmp';
    fs.writeFileSync(tmp, all.join('\n') + '\n');
    fs.renameSync(tmp, ALIVE_FILE);

    console.log(`[FETCH] +${additions.length} new (fetched ${fetched.length}, had ${existingLines.length}, now ${all.length}) → ${ALIVE_FILE}`);
}

async function main() {
    const once = process.argv.includes('--once');

    if (once) {
        await fetchOnce();
        return;
    }

    await fetchOnce();

    console.log(`[FETCH] schedule: every ${INTERVAL_MS / 60000} minutes. Appends new entries to proxies_alive.txt. Ctrl+C to stop.`);
    setInterval(() => {
        fetchOnce();
    }, INTERVAL_MS);
}

main().catch(err => {
    console.error('[FETCH] fatal:', err);
    process.exit(1);
});