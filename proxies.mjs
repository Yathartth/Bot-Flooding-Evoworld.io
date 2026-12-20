import fs from 'fs';
import path from 'path';

let proxyList = [];
let currentIndex = 0;
let loadedFrom = null;

const DATA_DIR = path.resolve('./data');

function readListFile(file) {
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return null;

    if (file.endsWith('.json')) {
        try {
            const arr = JSON.parse(raw);
            return Array.isArray(arr) ? arr : null;
        } catch {
            return null;
        }
    }

    const lines = raw.split(/\r?\n/)
        .map(l => l.trim())
        .filter(l => l && !l.startsWith('#'));
    return lines.length ? lines : null;
}

export function loadProxies(preferAlive = true, silent = false) {
    const candidates = preferAlive
        ? ['proxies_alive.txt', 'proxies_alive.json']
        : ['proxies.txt', 'proxies.json'];

    for (const name of candidates) {
        const file = path.join(DATA_DIR, name);
        const raw = readListFile(file);
        if (!raw) continue;

        const seen = new Set();
        const clean = [];
        for (const item of raw) {
            const n = normalizeProxy(item);
            if (!n) continue;
            if (seen.has(n)) continue;
            seen.add(n);
            clean.push(n);
        }
        if (!clean.length) continue;

        proxyList = clean;
        currentIndex = 0;
        loadedFrom = name;
        if (!silent) {
            console.log(`[PROXIES] loaded ${proxyList.length} unique entries from data/${name} (raw ${raw.length})`);
        }
        return proxyList;
    }

    if (!silent) console.warn('[PROXIES] no proxy file found (data/proxies_alive.txt for fleet, data/proxies.txt for ping)');
    proxyList = [];
    loadedFrom = null;
    return [];
}

export function writeProxyLines(name, list) {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const file = path.join(DATA_DIR, name);
    const body = (list || []).join('\n') + ((list && list.length) ? '\n' : '');
    fs.writeFileSync(file, body);
}

// normalizes all the common input shapes: full scheme, user:pass@ip:port, ip:port:user:pass, bare ip:port
export function normalizeProxy(p) {
    if (typeof p !== 'string') return null;
    let s = p.trim();
    if (!s) return null;

    // scraped lists sometimes include the literal "user:pass@" placeholder
    s = s.replace(/\/\/user:pass@/i, '//');

    if (/^[a-z0-9]+:\/\//i.test(s)) {
        if (/^https:\/\//i.test(s)) {
            s = 'http://' + s.slice('https://'.length);
        }
        return s;
    }

    if (s.includes('@')) {
        return `socks5://${s}`;
    }

    const parts = s.split(':');

    // ip:port:user:pass
    if (parts.length === 4) {
        const [ip, port, user, pass] = parts;
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && /^\d{1,5}$/.test(port) && user && pass) {
            return `socks5://${user}:${pass}@${ip}:${port}`;
        }
        return null;
    }

    // ip:port
    if (parts.length === 2) {
        const [ip, port] = parts;
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && /^\d{1,5}$/.test(port)) {
            return `socks5://${ip}:${port}`;
        }
        return null;
    }

    return null;
}

export function getProxy() {
    if (!proxyList.length) return null;
    const p = proxyList[currentIndex];
    currentIndex = (currentIndex + 1) % proxyList.length;
    return p;
}

export function getProxyAt(index) {
    if (!proxyList.length) return null;
    return proxyList[index % proxyList.length];
}

export function proxyCount() { return proxyList.length; }
export function allProxies() { return [...proxyList]; }
export function proxySource() { return loadedFrom; }