import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const PEAK_URL = 'https://api.peak.fo/solve';
const DEFAULT_CACHE_MS = 20 * 60 * 1000;
const EVOWORLD_SITEKEY = '0x4AAAAAAGxLpr3ppcxZ6mfZ';
const DEBUG_CF = false; // dump raw peak responses

// cData for user_data action: "bind_" + sha256_hex(socketPublicKey)
// cData for socket_auth action: the signature string from socket:challenge
// cData for register / login: none
export function computeCData(socketPublicKey) {
    if (!socketPublicKey) return null;
    const hash = crypto.createHash('sha256').update(socketPublicKey, 'utf8').digest('hex');
    return 'bind_' + hash;
}

// key pool - rotates, cools down bad keys

const keyEntries = loadKeyEntries();
let cursor = 0;

function maskKey(k) {
    const s = String(k || '');
    if (s.length <= 12) return s.slice(0, 4) + '…';
    return s.slice(0, 10) + '…' + s.slice(-4);
}

function loadKeyEntries() {
    const list = [];
    const seen = new Set();

    const add = (raw, source) => {
        const k = String(raw || '').trim();
        if (!k) return;
        if (!/^pk_[A-Za-z0-9]+$/.test(k)) {
            console.warn(`[PEAK-KEYS] ignoring malformed key from ${source}: ${maskKey(k)}`);
            return;
        }
        if (seen.has(k)) return;
        seen.add(k);
        list.push({
            key: k,
            label: maskKey(k),
            source,
            cooldownUntil: 0,
            cooldownType: null,
            successCount: 0,
            errorCount: 0
        });
    };

    if (process.env.PEAK_API_KEY) add(process.env.PEAK_API_KEY, 'env:PEAK_API_KEY');
    if (process.env.PEAK_API_KEYS) {
        for (const part of String(process.env.PEAK_API_KEYS).split(/[\s,;]+/)) {
            add(part, 'env:PEAK_API_KEYS');
        }
    }
    if (process.env.PEAK_API_KEYS_FILE) loadKeysFromFile(process.env.PEAK_API_KEYS_FILE, add);

    if (!list.length) {
        const autoPaths = [
            path.resolve('./data/peak_keys.txt'),
            path.resolve('./data/peak_keys.json')
        ];
        for (const p of autoPaths) {
            if (fs.existsSync(p)) {
                loadKeysFromFile(p, add);
                if (list.length) break;
            }
        }
    }

    if (list.length) {
        const sources = [...new Set(list.map(e => e.source))].join(', ');
        console.log(`[PEAK-KEYS] loaded ${list.length} key(s) from ${sources}: ${list.map(e => e.label).join(', ')}`);
    } else {
        console.warn('[PEAK-KEYS] no keys found. Drop them in data/peak_keys.txt (one pk_... per line) or set PEAK_API_KEYS.');
    }
    return list;
}

function loadKeysFromFile(filePath, add) {
    try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const trimmed = raw.trim();

        if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
            const parsed = JSON.parse(trimmed);
            const arr = Array.isArray(parsed) ? parsed : (parsed.keys || []);
            for (const item of arr) {
                if (typeof item === 'string') add(item, `file:${path.basename(filePath)}`);
                else if (item && typeof item.key === 'string') add(item.key, `file:${path.basename(filePath)}`);
            }
            return;
        }

        for (const line of raw.split(/\r?\n/)) {
            const t = line.trim();
            if (!t || t.startsWith('#')) continue;
            add(t, `file:${path.basename(filePath)}`);
        }
    } catch (e) {
        console.warn(`[PEAK-KEYS] could not read ${filePath}: ${e.message}`);
    }
}

function getKeyEntries() { return keyEntries; }

function pickKeyEntry(entries) {
    if (!entries.length) return null;
    const now = Date.now();
    for (let i = 0; i < entries.length; i++) {
        const idx = (cursor + i) % entries.length;
        const e = entries[idx];
        if ((e.cooldownUntil || 0) <= now) {
            cursor = (idx + 1) % entries.length;
            return e;
        }
    }
    return null;
}

function findSoonestCooldown(entries) {
    let best = null;
    const now = Date.now();
    for (const e of entries) {
        const t = e.cooldownUntil || 0;
        if (t <= now) continue;
        if (!best || t < best.cooldownUntil) best = e;
    }
    return best;
}

function classifyPeakError(err) {
    const m = String(err && err.message || '');
    if (err && (err.name === 'AbortError' || /aborted/i.test(m))) return 'abort';
    if (/Proxy connection failed|Proxy connection timed out|Socks5|ECONN|ETIMEDOUT|socket hang|TLS|secure TLS|timed out/i.test(m)) return 'proxy';
    if (/HTTP\s*429|rate.?limit|too many requests/i.test(m)) return 'rate-limit';
    if (/HTTP\s*401|HTTP\s*402|HTTP\s*403|invalid.?key|unauthor|forbidden|expired.?key/i.test(m)) return 'burned';
    if (/quota|insufficient|credits|balance|out of/i.test(m)) return 'quota';
    if (/HTTP\s*5\d\d|network|fetch failed/i.test(m)) return 'transient';
    return 'unknown';
}

export function getKeyStatus() {
    return keyEntries.map(e => ({
        label: e.label,
        source: e.source,
        cooling: (e.cooldownUntil || 0) > Date.now(),
        cooldownType: e.cooldownType,
        cooldownRemainingMs: Math.max(0, (e.cooldownUntil || 0) - Date.now()),
        success: e.successCount,
        errors: e.errorCount
    }));
}

// cf clearance cache per proxy

const cfCache = new Map();
function cacheKey(proxy) { return proxy || 'direct'; }

function parseCookieString(str) {
    const out = {};
    if (!str) return out;
    for (const part of String(str).split(';')) {
        const eq = part.indexOf('=');
        if (eq > 0) {
            const k = part.slice(0, eq).trim();
            const v = part.slice(eq + 1).trim();
            if (k) out[k] = v;
        }
    }
    return out;
}

function extractCookiesFromAny(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 5) return {};
    let out = {};

    if (obj.cf_clearance) out.cf_clearance = String(obj.cf_clearance);
    if (obj.cfClearance) out.cf_clearance = String(obj.cfClearance);

    if (obj.cookies) {
        if (typeof obj.cookies === 'string') Object.assign(out, parseCookieString(obj.cookies));
        else if (Array.isArray(obj.cookies)) {
            for (const c of obj.cookies) {
                if (typeof c === 'string') Object.assign(out, parseCookieString(c));
                else if (c && c.name && c.value !== undefined) out[c.name] = String(c.value);
            }
        } else if (typeof obj.cookies === 'object') {
            for (const [k, v] of Object.entries(obj.cookies)) out[k] = String(v);
        }
    }
    if (typeof obj.cookie === 'string') Object.assign(out, parseCookieString(obj.cookie));

    for (const key of ['data', 'result', 'solution', 'response']) {
        if (obj[key] && typeof obj[key] === 'object') {
            Object.assign(out, extractCookiesFromAny(obj[key], depth + 1));
        }
    }
    return out;
}

function extractUserAgent(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 5) return null;
    for (const k of ['user_agent', 'userAgent', 'ua', 'User-Agent', 'useragent']) {
        if (typeof obj[k] === 'string' && obj[k].length > 10) return obj[k];
    }
    if (obj.headers && typeof obj.headers === 'object') {
        const ua = extractUserAgent(obj.headers, depth + 1);
        if (ua) return ua;
    }
    for (const key of ['data', 'result', 'solution', 'response']) {
        if (obj[key] && typeof obj[key] === 'object') {
            const ua = extractUserAgent(obj[key], depth + 1);
            if (ua) return ua;
        }
    }
    return null;
}

function extractTokenFromAny(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 5) return null;
    const keys = [
        'token', 'turnstile_token', 'turnstileToken',
        'cf-turnstile-response', 'cfTurnstileResponse',
        'gRecaptchaResponse', 'response'
    ];
    for (const k of keys) {
        if (typeof obj[k] === 'string' && obj[k].length > 10) return obj[k];
    }
    for (const key of ['data', 'result', 'solution', 'response']) {
        if (obj[key] && typeof obj[key] === 'object') {
            const t = extractTokenFromAny(obj[key], depth + 1);
            if (t) return t;
        }
    }
    return null;
}

function formatProxyForPeak(proxy) {
    if (!proxy) return undefined;
    let s = String(proxy).trim();
    if (!s) return undefined;
    if (!/^[a-z0-9]+:\/\//i.test(s)) s = `socks5://${s}`;
    return s;
}

// peak api call

async function callPeakSolve(apiKey, proxy, action, targetUrl, cdata, signal) {
    if (signal && signal.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
    }

    const sitekey = process.env.PEAK_SITEKEY || EVOWORLD_SITEKEY;
    const p = formatProxyForPeak(proxy);

    const payload = {
        task_type: process.env.PEAK_TASK_TYPE || 'turnstiletask',
        url: targetUrl,
        sitekey
    };
    if (action) payload.action = action;
    if (p) payload.proxy = p;
    if (cdata) payload.cdata = cdata;

    console.log(`[PEAK] turnstile action=${action} sitekey=${sitekey} url=${targetUrl} proxy=${p || 'direct'} key=${maskKey(apiKey)} cdata=${cdata ? cdata.slice(0, 20) + '…' : 'none'}`);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('Peak timeout')), 120000);
    const onAbort = () => controller.abort(new Error('Aborted'));
    if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
    }

    let res;
    try {
        res = await fetch(PEAK_URL, {
            method: 'POST',
            signal: controller.signal,
            headers: {
                'X-API-Key': apiKey,
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            },
            body: JSON.stringify(payload)
        });
    } catch (e) {
        clearTimeout(timeout);
        if (signal) signal.removeEventListener('abort', onAbort);
        if (signal && signal.aborted) {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            throw err;
        }
        throw new Error(`Peak request failed: ${e.message}`);
    }
    clearTimeout(timeout);
    if (signal) signal.removeEventListener('abort', onAbort);

    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}

    if (!res.ok || !data) {
        throw new Error(`Peak HTTP ${res.status}: ${text.slice(0, 300)}`);
    }

    const errMsg = data.error || data.message || (data.success === false ? 'success=false' : null);
    if (errMsg) {
        throw new Error(`Peak solve error: ${errMsg} raw=${text.slice(0, 300)}`);
    }

    const token = extractTokenFromAny(data);
    if (!token) throw new Error(`Peak returned no turnstile token raw=${text.slice(0, 300)}`);

    console.log(`[PEAK] turnstile token len=${token.length} key=${maskKey(apiKey)}`);
    return token;
}

// rotating solve - cycles keys, retries on soft failures

const KEY_WAIT_BUDGET_MS = 60 * 1000;

export async function solveTurnstileToken(proxy, action = 'user_data', targetUrl = 'https://evoworld.io/', cdata = null, signal = null) {
    const entries = getKeyEntries();
    if (!entries.length) {
        throw new Error('no PEAK API keys configured (drop them in data/peak_keys.txt or set PEAK_API_KEYS)');
    }

    const startTime = Date.now();
    let lastErr = null;
    let transients = 0;

    while (true) {
        if (signal && signal.aborted) {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            throw err;
        }

        const entry = pickKeyEntry(entries);

        if (!entry) {
            const soonest = findSoonestCooldown(entries);
            if (!soonest || soonest.cooldownType === 'burned') {
                throw lastErr || new Error('all PEAK keys burned or exhausted');
            }
            const waitMs = soonest.cooldownUntil - Date.now();
            if (waitMs <= 0) continue;
            const budgetLeft = KEY_WAIT_BUDGET_MS - (Date.now() - startTime);
            if (budgetLeft <= 0) {
                throw lastErr || new Error(`all PEAK keys cooling (waited ${Math.round(KEY_WAIT_BUDGET_MS/1000)}s)`);
            }
            const sleepMs = Math.min(waitMs + 100, budgetLeft, 15000);
            console.log(`[PEAK-KEY] all keys cooling (${soonest.cooldownType}), waiting ${Math.ceil(sleepMs/1000)}s for ${soonest.label}`);
            await new Promise(r => setTimeout(r, sleepMs));
            continue;
        }

        try {
            const token = await callPeakSolve(entry.key, proxy, action, targetUrl, cdata, signal);
            entry.successCount++;
            if (entry.errorCount > 0) {
                console.log(`[PEAK-KEY] ${entry.label} recovered (success=${entry.successCount}, errors=${entry.errorCount})`);
            }
            return token;
        } catch (e) {
            const verdict = classifyPeakError(e);

            if (verdict === 'abort') {
                throw e;
            }

            lastErr = e;
            entry.errorCount++;

            if (verdict === 'proxy') throw e;

            if (verdict === 'burned' || verdict === 'rate-limit' || verdict === 'quota') {
                const cdMs = verdict === 'burned'   ? 24 * 3600 * 1000
                           : verdict === 'rate-limit' ? 60 * 1000
                           : /* quota */              5 * 60 * 1000;
                entry.cooldownUntil = Date.now() + cdMs;
                entry.cooldownType = verdict;
                console.log(`[PEAK-KEY] ${entry.label} ${verdict} (cooldown ${Math.round(cdMs/1000)}s): ${String(e.message).slice(0, 90)}`);
                continue;
            }

            transients++;
            if (transients >= 2) throw e;
            console.log(`[PEAK-KEY] ${entry.label} ${verdict} error, trying next key: ${String(e.message).slice(0, 90)}`);
            continue;
        }
    }
}

// cf solve via same key pool

export async function solveCloudflare(proxy, targetUrl = 'https://evoworld.io/') {
    const entries = getKeyEntries();
    if (!entries.length) throw new Error('no PEAK API keys configured');

    const startTime = Date.now();
    let lastErr = null;
    const taskType = process.env.PEAK_TASK_TYPE || (proxy ? 'turnstiletask' : 'turnstiletaskproxyless');

    while (true) {
        const entry = pickKeyEntry(entries);
        if (!entry) {
            const soonest = findSoonestCooldown(entries);
            if (!soonest || soonest.cooldownType === 'burned') {
                throw lastErr || new Error('all PEAK keys burned or exhausted');
            }
            const waitMs = soonest.cooldownUntil - Date.now();
            const budgetLeft = KEY_WAIT_BUDGET_MS - (Date.now() - startTime);
            if (waitMs <= 0) continue;
            if (budgetLeft <= 0) throw lastErr || new Error('all PEAK keys cooling');
            await new Promise(r => setTimeout(r, Math.min(waitMs + 100, budgetLeft, 15000)));
            continue;
        }

        const payload = { task_type: taskType, url: targetUrl };
        if (/turnstile/i.test(taskType)) payload.sitekey = process.env.PEAK_SITEKEY || EVOWORLD_SITEKEY;
        const p = formatProxyForPeak(proxy);
        if (p) payload.proxy = p;

        console.log(`[PEAK] solving task_type=${taskType} url=${targetUrl} proxy=${p || 'direct'} key=${entry.label}`);

        try {
            const res = await fetch(PEAK_URL, {
                method: 'POST',
                headers: {
                    'X-API-Key': entry.key,
                    'Content-Type': 'application/json',
                    'Accept': 'application/json'
                },
                body: JSON.stringify(payload)
            });

            const text = await res.text();
            let data = null;
            try { data = JSON.parse(text); } catch {}

            if (!res.ok || !data) throw new Error(`Peak HTTP ${res.status}: ${text.slice(0, 300)}`);

            const errMsg = data.error || data.message;
            if (errMsg && /no_challenge|No WAF challenge/i.test(String(errMsg))) {
                entry.successCount++;
                return { cookieHeader: '', cookies: {}, userAgent: null, token: extractTokenFromAny(data), noChallenge: true, expiresAt: Date.now() + 5000, raw: data };
            }
            if (errMsg) throw new Error(`Peak solve error: ${errMsg} raw=${text.slice(0, 300)}`);

            const cookies = extractCookiesFromAny(data);
            const userAgent = extractUserAgent(data);
            const token = extractTokenFromAny(data);
            const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');

            entry.successCount++;

            if (cookies.cf_clearance) {
                const ttl = parseInt(process.env.PEAK_CACHE_MS || String(DEFAULT_CACHE_MS), 10);
                return { cookieHeader, cookies, userAgent, token, raw: data, expiresAt: Date.now() + ttl };
            }
            if (token) return { cookieHeader, cookies, userAgent, token, raw: data, expiresAt: Date.now() + 30000 };

            throw new Error(`Peak returned no cf_clearance and no token raw=${text.slice(0, 300)}`);
        } catch (e) {
            lastErr = e;
            entry.errorCount++;
            const verdict = classifyPeakError(e);
            if (verdict === 'proxy') throw e;
            if (verdict === 'burned' || verdict === 'rate-limit' || verdict === 'quota') {
                const cdMs = verdict === 'burned' ? 24 * 3600 * 1000 : verdict === 'rate-limit' ? 60 * 1000 : 5 * 60 * 1000;
                entry.cooldownUntil = Date.now() + cdMs;
                entry.cooldownType = verdict;
                continue;
            }
            throw e;
        }
    }
}

export async function getCfContext(proxy, targetUrl = 'https://evoworld.io/') {
    const key = cacheKey(proxy);
    const cached = cfCache.get(key);
    if (cached && cached.expiresAt > Date.now() && cached.cookies && cached.cookies.cf_clearance) return cached;
    const fresh = await solveCloudflare(proxy, targetUrl);
    if (fresh.cookies && fresh.cookies.cf_clearance) cfCache.set(key, fresh);
    return fresh;
}

export function invalidateCfContext(proxy) {
    cfCache.delete(cacheKey(proxy));
}

export function mergeCookieStrings(...headers) {
    const merged = {};
    for (const h of headers) {
        if (!h) continue;
        Object.assign(merged, parseCookieString(h));
    }
    return Object.entries(merged).map(([k, v]) => `${k}=${v}`).join('; ');
}