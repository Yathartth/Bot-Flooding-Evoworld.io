import fs from 'fs';
import path from 'path';
import { createSession, createGuestSession, resumeSession, loginSession, resetGuestSlot } from './http-session.mjs';
import { AccountWorker, SERVERS } from './account-worker.mjs';
import { loadProxies, getProxy, proxyCount, proxySource, allProxies } from './proxies.mjs';
import { generateName, generateEmail, markUsed } from './names.mjs';
import { saveStore, loadStore } from './store.mjs';
import { ensureKeypair, loadKeypair } from './socket-auth.mjs';

const DEBUG_FLEET = false; // noisy per-account tracing

const CONFIG = {
    TARGET_ACCOUNTS: 400,
    REGISTER_CONCURRENCY: 3,
    RECONNECT_CONCURRENCY: 20,
    REGISTER_DELAY_MS: 400,
    DIRECT_REGISTER_DELAY_MS: 4000,
    SERVER_MODE: 'fixed',
    FIXED_SERVER: 'South Asia 1',
    USE_PROXY: true,
    REGISTER_RETRIES: 10,
    PROXY_ACC: 0,
    NO_REGISTER: false,
    STORE_NAME: 'accounts',
    USE_GUEST: false,
    GUEST_RESET_ALWAYS: false
};

const args = process.argv.slice(2);
function argVal(flag) {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

if (args.includes('--list-servers')) {
    console.log('Available servers:');
    for (const s of SERVERS) console.log(`  - ${s.name}  (${s.players}/${s.cap})  ${s.url}`);
    process.exit(0);
}

if (args.includes('--direct')) CONFIG.USE_PROXY = false;
if (args.includes('--proxy')) CONFIG.USE_PROXY = true;
if (args.includes('--no-register')) CONFIG.NO_REGISTER = true;
if (args.includes('--guest')) CONFIG.USE_GUEST = true;
if (args.includes('--guest-reset-always')) CONFIG.GUEST_RESET_ALWAYS = true;

const cliStore = argVal('--store');
if (cliStore) CONFIG.STORE_NAME = cliStore;

let hasExplicitAccounts = false;
const cliAccounts = argVal('--accounts');
if (cliAccounts) {
    CONFIG.TARGET_ACCOUNTS = parseInt(cliAccounts, 10);
    hasExplicitAccounts = true;
}

const cliProxyAcc = argVal('--proxy_acc');
if (cliProxyAcc) {
    const n = parseInt(cliProxyAcc, 10);
    if (!n || n < 1) { console.error('[FLEET] --proxy_acc must be >= 1'); process.exit(1); }
    CONFIG.PROXY_ACC = n;
    if (!CONFIG.USE_PROXY) { console.error('[FLEET] --proxy_acc requires --proxy mode'); process.exit(1); }
}

const cliConcurrency = argVal('--concurrency');
if (cliConcurrency) CONFIG.RECONNECT_CONCURRENCY = parseInt(cliConcurrency, 10);

const cliRegConcurrency = argVal('--reg-concurrency');
if (cliRegConcurrency) CONFIG.REGISTER_CONCURRENCY = Math.max(1, parseInt(cliRegConcurrency, 10));

const cliMode = argVal('--mode');
if (cliMode) CONFIG.SERVER_MODE = cliMode.toLowerCase();

const cliServer = argVal('--server');
if (cliServer) {
    const match = SERVERS.find(s => s.name.toLowerCase() === cliServer.toLowerCase());
    if (!match) { console.error(`[FLEET] unknown server "${cliServer}". Use --list-servers.`); process.exit(1); }
    CONFIG.SERVER_MODE = 'fixed';
    CONFIG.FIXED_SERVER = match.name;
}

if (CONFIG.SERVER_MODE === 'fixed') {
    const match = SERVERS.find(s => s.name.toLowerCase() === CONFIG.FIXED_SERVER.toLowerCase());
    if (!match) { console.error(`[FLEET] FIXED_SERVER "${CONFIG.FIXED_SERVER}" not in SERVERS list`); process.exit(1); }
    CONFIG.FIXED_SERVER = match.name;
}

const workers = [];
const accountsData = [];
const existingNames = new Set();

let aliveProxies = [];
let proxyCursor = 0;
const proxySlots = new Map();

const deadProxies = new Map();
const PROXY_DEAD_TTL_MS = 5 * 60 * 1000;

const PROXY_FAIL_RE = /ECONN|ETIMEDOUT|timeout|timed out|TLS|socket hang|Proxy connection|Socks5|secure TLS|read ECONNRESET|HostUnreachable|NetworkUnreachable|ENETUNREACH|EHOSTUNREACH|EPIPE|ENOTFOUND|certificate|Just a moment|Solve failed/i;

function markProxyDead(proxy, reason) {
    if (!proxy) return;
    const wasDead = deadProxies.has(proxy);
    deadProxies.set(proxy, Date.now());
    if (!wasDead) console.log(`[PROXY-DEAD] ${proxyHost(proxy)} (${String(reason).slice(0, 70)})`);
}

function isProxyDead(proxy) {
    if (!proxy) return false;
    const t = deadProxies.get(proxy);
    if (!t) return false;
    if (Date.now() - t > PROXY_DEAD_TTL_MS) {
        deadProxies.delete(proxy);
        return false;
    }
    return true;
}

function pruneDeadProxies() {
    const cutoff = Date.now() - PROXY_DEAD_TTL_MS;
    for (const [p, t] of deadProxies) if (t < cutoff) deadProxies.delete(p);
}

const proxyQueues = new Map();
function withProxyLock(proxy, fn) {
    const key = proxy || '__direct__';
    const prev = proxyQueues.get(key) || Promise.resolve();
    const next = prev.then(() => fn(), () => fn());
    proxyQueues.set(key, next.catch(() => {}));
    return next;
}

let isRegistering = false;
let replaceTimeout = null;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function chunk(arr, size) {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
}
function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}
function proxyHost(p) {
    if (!p) return 'direct';
    try { const u = new URL(p); return `${u.hostname}:${u.port}`; } catch { return p; }
}

function reserveSlot(proxy) {
    if (!proxy) return;
    proxySlots.set(proxy, (proxySlots.get(proxy) || 0) + 1);
}
function releaseSlot(proxy) {
    if (!proxy) return;
    const c = proxySlots.get(proxy) || 0;
    if (c <= 1) proxySlots.delete(proxy);
    else proxySlots.set(proxy, c - 1);
}
function slotCount(proxy) {
    return proxySlots.get(proxy) || 0;
}

// resetter pool - accounts we log in/out with to free up a guest slot per proxy

let resetterPool = [];
let resetterCursor = 0;

function loadResetterPool() {
    if (resetterPool.length) return resetterPool;

    const add = (login, password, source, record = null) => {
        if (!login || !password) return;
        if (resetterPool.some(r => r.login === login)) return;
        const kp = record ? loadKeypair(record) : null;
        resetterPool.push({
            login, password, source,
            privKey: kp ? kp.privKey : null,
            socketPublicKey: kp ? kp.socketPublicKey : null
        });
    };

    const currentStore = loadStore(CONFIG.STORE_NAME) || [];
    for (const a of currentStore) {
        if (a && !a.guest && !a.banned && a.password && a.login) {
            add(a.login, a.password, `store:${CONFIG.STORE_NAME}`, a);
        }
    }

    if (CONFIG.STORE_NAME !== 'accounts') {
        const accStore = loadStore('accounts') || [];
        for (const a of accStore) {
            if (a && !a.guest && !a.banned && a.password && a.login) {
                add(a.login, a.password, 'store:accounts', a);
            }
        }
    }

    const autoFiles = [
        path.resolve('./data/resetter.txt'),
        path.resolve('./data/resetter.json')
    ];
    for (const f of autoFiles) {
        if (fs.existsSync(f)) loadResettersFromFile(f, add);
    }

    if (process.env.GUEST_RESET_LOGIN && process.env.GUEST_RESET_PASSWORD) {
        add(process.env.GUEST_RESET_LOGIN, process.env.GUEST_RESET_PASSWORD, 'env');
    }

    if (process.env.GUEST_RESET_STORE && process.env.GUEST_RESET_STORE !== CONFIG.STORE_NAME) {
        const s = loadStore(process.env.GUEST_RESET_STORE) || [];
        for (const a of s) {
            if (a && !a.guest && !a.banned && a.password && a.login) {
                add(a.login, a.password, `store:${process.env.GUEST_RESET_STORE}`, a);
            }
        }
    }

    if (resetterPool.length) {
        const bySource = {};
        for (const r of resetterPool) bySource[r.source] = (bySource[r.source] || 0) + 1;
        const summary = Object.entries(bySource).map(([s, n]) => `${s}=${n}`).join(', ');
        const withKey = resetterPool.filter(r => r.privKey && r.socketPublicKey).length;
        console.log(`[GUEST-RESET] loaded ${resetterPool.length} resetter account(s) (${summary}) — with keypair=${withKey}`);
    } else {
        console.warn('[GUEST-RESET] no resetter accounts found.');
    }
    return resetterPool;
}

function loadResettersFromFile(filePath, add) {
    try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const trimmed = raw.trim();
        const src = `file:${path.basename(filePath)}`;

        if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
            const parsed = JSON.parse(trimmed);
            const arr = Array.isArray(parsed) ? parsed : (parsed.accounts || []);
            for (const item of arr) {
                if (Array.isArray(item) && item.length >= 2) add(item[0], item[1], src);
                else if (item && item.login && item.password) add(item.login, item.password, src, item);
            }
            return;
        }

        for (const line of raw.split(/\r?\n/)) {
            const t = line.trim();
            if (!t || t.startsWith('#')) continue;
            const sep = t.includes(':') ? ':' : t.includes(',') ? ',' : null;
            if (!sep) continue;
            const idx = t.indexOf(sep);
            const login = t.slice(0, idx).trim();
            const password = t.slice(idx + 1).trim();
            if (login && password) add(login, password, src);
        }
    } catch (e) {
        console.warn(`[GUEST-RESET] could not read ${filePath}: ${e.message}`);
    }
}

function pickResetter() {
    const pool = loadResetterPool();
    if (!pool.length) return null;
    const entry = pool[resetterCursor % pool.length];
    resetterCursor++;
    return entry;
}

function pickProxyForNewWorker(exclude = new Set(), strict = false) {
    if (!CONFIG.USE_PROXY) return null;

    const cap = strict ? 1 : Math.max(1, CONFIG.PROXY_ACC);
    const candidates = aliveProxies.filter(p =>
        !exclude.has(p) && !isProxyDead(p) && slotCount(p) < cap
    );

    if (!candidates.length) return null;

    if (CONFIG.PROXY_ACC > 0) {
        const min = Math.min(...candidates.map(slotCount));
        const tier = candidates.filter(p => slotCount(p) === min);
        return tier[Math.floor(Math.random() * tier.length)];
    }

    return candidates[Math.floor(Math.random() * candidates.length)];
}

function pickReplacementProxy(deadProxy, exclude = new Set()) {
    if (!CONFIG.USE_PROXY) return null;

    if (CONFIG.PROXY_ACC > 0) {
        let best = null, bestCount = Infinity;
        for (const p of aliveProxies) {
            if (p === deadProxy || exclude.has(p) || isProxyDead(p)) continue;
            const c = slotCount(p);
            if (c < CONFIG.PROXY_ACC && c < bestCount) {
                bestCount = c;
                best = p;
                if (c === 0) break;
            }
        }
        return best;
    }

    for (let i = 0; i < aliveProxies.length; i++) {
        const p = aliveProxies[proxyCursor % aliveProxies.length];
        proxyCursor++;
        if (p !== deadProxy && !exclude.has(p) && !isProxyDead(p)) return p;
    }
    return null;
}

function resolveRegionForWorker(acc) {
    if (CONFIG.SERVER_MODE === 'fixed') return CONFIG.FIXED_SERVER;
    if (acc && acc.region) {
        const match = SERVERS.find(s => s.name.toLowerCase() === acc.region.toLowerCase());
        if (match) return match.name;
    }
    return null;
}

function makeWorker(session, proxy, acc) {
    const region = resolveRegionForWorker(acc);

    const worker = new AccountWorker(session, proxy, {
        region,
        direct: !CONFIG.USE_PROXY,
        lockedProxy: CONFIG.PROXY_ACC > 0,
        onSaveKey: (key) => {
            if (acc) acc.saveKey = key;
            saveStore(CONFIG.STORE_NAME, accountsData);
        },
        onProxyDead: CONFIG.PROXY_ACC > 0
            ? (oldProxy) => {
                markProxyDead(oldProxy, 'worker-dead');
                releaseSlot(oldProxy);
                const newProxy = pickReplacementProxy(oldProxy);
                if (newProxy) {
                    reserveSlot(newProxy);
                    if (acc) acc.proxy = newProxy;
                    saveStore(CONFIG.STORE_NAME, accountsData);
                    console.log(`[PROXY-REASSIGN] ${session.username} ${proxyHost(oldProxy)} -> ${proxyHost(newProxy)}`);
                    return newProxy;
                }
                console.log(`[PROXY-NO-ROOM] ${session.username} ${proxyHost(oldProxy)}`);
                return null;
            }
            : null,
        onBanned: (w) => {
            if (acc) {
                acc.banned = true;
                acc.dead = true;
                acc.deadReason = 'banned';
            }
            releaseSlot(w.proxy);
            const idx = workers.indexOf(w);
            if (idx >= 0) workers.splice(idx, 1);
            saveStore(CONFIG.STORE_NAME, accountsData);
            console.log(`[FLEET] banned removed ${session.username}, active=${workers.length}/${CONFIG.TARGET_ACCOUNTS}`);
            scheduleReplacements();
        }
    });

    if (acc && acc.saveKey && !session.saveKey) {
        session.saveKey = acc.saveKey;
        worker.saveKey = acc.saveKey;
    }
    if (acc) {
        acc.region = worker.server.name;
        acc.serverUrl = worker.server.url;
        if (session.turnstilePass) acc.turnstilePass = session.turnstilePass;
        if (session.apiToken) acc.apiToken = session.apiToken;
        acc.privKey = session.privKey || acc.privKey;
        acc.socketPublicKey = session.socketPublicKey || acc.socketPublicKey;
    }

    worker.connect();
    workers.push(worker);
    return worker;
}

function scheduleReplacements() {
    if (CONFIG.NO_REGISTER) return;
    if (replaceTimeout) return;
    replaceTimeout = setTimeout(() => {
        replaceTimeout = null;
        if (workers.length >= CONFIG.TARGET_ACCOUNTS) return;
        if (isRegistering) { scheduleReplacements(); return; }
        phaseRegister().catch(e => console.error('[FLEET] replacement register error:', e.message));
    }, 500);
}

async function tryReconnectAccount(acc, maxAttempts = 4) {
    if (acc.banned) throw new Error('account banned');

    const kp = ensureKeypair(acc);

    const triedProxies = new Set();
    let lastErr = null;
    let lastNetworkErr = null;

    const preferred = acc.proxy && aliveProxies.includes(acc.proxy) && !isProxyDead(acc.proxy) ? acc.proxy : null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let proxy = null;

        if (CONFIG.USE_PROXY) {
            if (attempt === 1 && preferred && (CONFIG.PROXY_ACC === 0 || slotCount(preferred) < CONFIG.PROXY_ACC)) {
                proxy = preferred;
            } else {
                proxy = pickProxyForNewWorker(triedProxies);
            }
            if (!proxy) {
                if (attempt < maxAttempts) {
                    await sleep(150 + Math.random() * 200);
                    proxy = pickProxyForNewWorker(triedProxies);
                }
                if (!proxy) {
                    lastErr = new Error('no proxy available');
                    break;
                }
            }
            triedProxies.add(proxy);
            reserveSlot(proxy);
        }

        try {
            if (acc.cookies && kp.privKey) {
                try {
                    const session = await resumeSession(acc.cookies, proxy, {
                        ...acc,
                        privKey: kp.privKey,
                        socketPublicKey: kp.socketPublicKey
                    });
                    return { session, proxy, mode: 'resume' };
                } catch (e) {
                    const msg = String(e.message || '');
                    if (/ban/i.test(msg)) { acc.banned = true; throw e; }
                    if (PROXY_FAIL_RE.test(msg)) {
                        lastNetworkErr = e;
                        if (proxy) markProxyDead(proxy, msg);
                        throw e;
                    }
                    if (/socket_key_changed|socket_key_missing/i.test(msg)) {
                        console.log(`[FLEET] ${acc.username || acc.login}: resume rejected (${msg}) — falling to login`);
                    }
                    if (acc.guest) throw e;
                }
            }

            if (acc.guest) throw new Error('guest has no password fallback');

            if (acc.password) {
                try {
                    const session = await loginSession(acc.login || acc.username, acc.password, proxy, {
                        ...acc,
                        privKey: kp.privKey,
                        socketPublicKey: kp.socketPublicKey
                    });
                    return { session, proxy, mode: 'login' };
                } catch (e) {
                    if (/ban/i.test(e.message)) acc.banned = true;
                    if (PROXY_FAIL_RE.test(String(e.message || ''))) {
                        lastNetworkErr = e;
                        if (proxy) markProxyDead(proxy, String(e.message || ''));
                    }
                    throw e;
                }
            }

            throw new Error('no cookies or password');
        } catch (e) {
            if (proxy) releaseSlot(proxy);
            lastErr = e;
            if (acc.banned) throw e;
        }
    }

    if (lastNetworkErr && /no proxy available/i.test(String(lastErr && lastErr.message))) throw lastNetworkErr;
    throw lastErr || new Error('all attempts failed');
}

async function phaseReconnect() {
    for (const a of accountsData) {
        if (!a.banned && a.dead) {
            a.dead = false;
            a.deadReason = null;
        }
    }

    const reusable = accountsData.filter(a => !a.banned && (a.cookies || a.password));
    if (!reusable.length) {
        console.log('[FLEET] phase A: no reusable saved accounts');
        return 0;
    }

    reusable.sort((a, b) => {
        const aHasCookie = a.cookies ? 1 : 0;
        const bHasCookie = b.cookies ? 1 : 0;
        if (aHasCookie !== bHasCookie) return bHasCookie - aHasCookie;
        const aLast = a.lastResume ? new Date(a.lastResume).getTime() : 0;
        const bLast = b.lastResume ? new Date(b.lastResume).getTime() : 0;
        return aLast - bLast;
    });

    let effectiveConcurrency = CONFIG.RECONNECT_CONCURRENCY;
    if (CONFIG.USE_PROXY && CONFIG.PROXY_ACC > 0) {
        const totalSlots = aliveProxies.length * CONFIG.PROXY_ACC;
        effectiveConcurrency = Math.max(1, Math.min(effectiveConcurrency, totalSlots));
    }

    const maxAttemptAccounts = Math.min(
        reusable.length,
        Math.max(CONFIG.TARGET_ACCOUNTS * 2, effectiveConcurrency)
    );
    const pool = reusable.slice(0, maxAttemptAccounts);

    const cookiesCount = pool.filter(a => a.cookies).length;
    const loginOnlyCount = pool.filter(a => !a.cookies && a.password).length;
    const keyCount = pool.filter(a => a.privKey).length;
    console.log(`[FLEET] phase A: ${pool.length} attemptable of ${reusable.length} reusable (cookies=${cookiesCount}, login-only=${loginOnlyCount}, with-key=${keyCount})`);
    console.log(`[FLEET] phase A: target ${CONFIG.TARGET_ACCOUNTS}, concurrency ${effectiveConcurrency}`);

    let connected = 0, byResume = 0, byLogin = 0, failed = 0;
    const batches = chunk(pool, effectiveConcurrency);

    for (const batch of batches) {
        if (workers.length >= CONFIG.TARGET_ACCOUNTS) break;

        const remaining = CONFIG.TARGET_ACCOUNTS - workers.length;
        const slice = batch.slice(0, remaining);

        await Promise.all(slice.map(async (acc) => {
            if (workers.length >= CONFIG.TARGET_ACCOUNTS) return;
            try {
                const result = await tryReconnectAccount(acc);
                if (!result) return;
                const { session, proxy, mode } = result;
                session.saveKey = acc.saveKey || null;

                acc.proxy = proxy;
                acc.cookies = session.cookies;
                acc.userId = session.userId;
                acc.apiToken = session.apiToken || acc.apiToken || null;
                acc.turnstilePass = session.turnstilePass || acc.turnstilePass || null;
                acc.lastResume = new Date().toISOString();
                acc.dead = false;
                acc.privKey = session.privKey || acc.privKey;
                acc.socketPublicKey = session.socketPublicKey || acc.socketPublicKey;

                makeWorker(session, proxy, acc);
                connected++;
                if (mode === 'resume') byResume++; else byLogin++;
            } catch (e) {
                acc.dead = true;
                acc.deadReason = e.message;
                failed++;
                if (failed <= 10) console.error(`[PHASE-A-ERR] ${acc.username}: ${e.message}`);
            }
        }));

        saveStore(CONFIG.STORE_NAME, accountsData);
        console.log(`[FLEET] phase A: ${workers.length}/${CONFIG.TARGET_ACCOUNTS} active (resume=${byResume} login=${byLogin} failed=${failed})`);
    }

    return connected;
}

// guest spawn

async function spawnGuestOnProxy(proxy, existingOnProxy) {
    const needReset = CONFIG.GUEST_RESET_ALWAYS || existingOnProxy > 0;

    if (needReset && CONFIG.USE_PROXY) {
        const resetter = pickResetter();
        if (!resetter) {
            throw new Error('no resetter account available (set GUEST_RESET_LOGIN+GUEST_RESET_PASSWORD or use a populated store)');
        }
        console.log(`[GUEST-RESET] ${proxyHost(proxy)} slot=${existingOnProxy + 1}/${CONFIG.PROXY_ACC} — login+logout via ${resetter.login} (${resetter.source})`);

        const resetKeypair = (resetter.privKey && resetter.socketPublicKey)
            ? { privKey: resetter.privKey, socketPublicKey: resetter.socketPublicKey }
            : null;

        const resetResult = await resetGuestSlot(proxy, resetter.login, resetter.password, resetKeypair);

        if (!resetKeypair && resetResult && resetResult.privKey) {
            resetter.privKey = resetResult.privKey;
            resetter.socketPublicKey = resetResult.socketPublicKey;
            const src = accountsData.find(a => (a.login || a.username) === resetter.login);
            if (src) {
                src.privKey = resetResult.privKey;
                src.socketPublicKey = resetResult.socketPublicKey;
                saveStore(CONFIG.STORE_NAME, accountsData);
                console.log(`[GUEST-RESET] persisted fresh keypair for resetter ${resetter.login}`);
            }
        }
    }

    const session = await createGuestSession(proxy);
    return session;
}

async function spawnGuest() {
    const triedProxies = new Set();
    let lastErr = null;

    for (let attempt = 1; attempt <= CONFIG.REGISTER_RETRIES; attempt++) {
        let proxy = null;
        let existingOnProxy = 0;

        if (CONFIG.USE_PROXY) {
            proxy = pickProxyForNewWorker(triedProxies, false);
            if (!proxy) {
                await sleep(200 + Math.random() * 300);
                proxy = pickProxyForNewWorker(triedProxies, false);
            }
            if (!proxy) {
                lastErr = new Error('no proxy available');
                break;
            }
            existingOnProxy = slotCount(proxy);
            triedProxies.add(proxy);
            reserveSlot(proxy);
        }

        try {
            const session = await withProxyLock(proxy, () => spawnGuestOnProxy(proxy, existingOnProxy));
            return { session, proxy, username: session.username };
        } catch (err) {
            if (proxy) releaseSlot(proxy);
            const msg = String(err.message || '');
            lastErr = err;

            if (proxy && PROXY_FAIL_RE.test(msg)) {
                markProxyDead(proxy, msg);
            } else if (/resetGuestSlot|reset login|reset failed/i.test(msg)) {
                console.error(`[GUEST-RESET-FAIL] ${proxyHost(proxy)}: ${msg.slice(0, 100)}`);
            }

            console.error(`[FLEET] guest attempt ${attempt}/${CONFIG.REGISTER_RETRIES} failed: ${msg.slice(0, 110)} (proxy=${proxyHost(proxy)})`);
            await sleep(150 + Math.random() * 300);
        }
    }

    throw lastErr;
}

async function registerOne(username, email) {
    const triedProxies = new Set();
    let lastErr = null;
    let curUsername = username;
    let curEmail = email;
    let proxy = null;

    for (let attempt = 1; attempt <= CONFIG.REGISTER_RETRIES; attempt++) {
        if (CONFIG.USE_PROXY) {
            proxy = pickProxyForNewWorker(triedProxies, true);
            if (!proxy) {
                await sleep(200 + Math.random() * 300);
                proxy = pickProxyForNewWorker(triedProxies, true);
            }
            if (!proxy) {
                lastErr = new Error('no proxy available');
                break;
            }
            triedProxies.add(proxy);
            reserveSlot(proxy);
        }

        try {
            const session = await createSession(proxy, curUsername, curEmail);
            return { session, proxy, username: session.username, email: session.email };
        } catch (err) {
            if (proxy) releaseSlot(proxy);
            const msg = String(err.message || '');
            lastErr = err;

            if (proxy && PROXY_FAIL_RE.test(msg)) markProxyDead(proxy, msg);

            if (/username_already_taken|too_long_username/i.test(msg)) {
                console.warn(`[FLEET] username rejected (${curUsername}): ${msg} — regenerating`);
                do { curUsername = generateName(); } while (existingNames.has(curUsername));
                existingNames.add(curUsername);
                curEmail = generateEmail(curUsername);
                continue;
            }

            if (/too many accounts/i.test(msg)) {
                console.warn(`[FLEET] register rate limited on ${proxyHost(proxy)}: ${msg} — rotating`);
                continue;
            }

            console.error(`[FLEET] register attempt ${attempt}/${CONFIG.REGISTER_RETRIES} failed for ${curUsername}: ${msg.slice(0, 110)} (proxy=${proxyHost(proxy)})`);
            await sleep(150 + Math.random() * 300);
        }
    }

    throw lastErr;
}

async function phaseRegister() {
    if (isRegistering) return;
    if (CONFIG.NO_REGISTER) {
        console.log('[FLEET] phase B: skipped (--no-register)');
        return;
    }

    const need = CONFIG.TARGET_ACCOUNTS - workers.length;
    if (need <= 0) {
        console.log(`[FLEET] phase B: already at ${workers.length}/${CONFIG.TARGET_ACCOUNTS}`);
        return;
    }

    isRegistering = true;
    try {
        console.log(`[FLEET] phase B: spawning up to ${need} ${CONFIG.USE_GUEST ? 'guest' : 'registered'} accounts (concurrency ${CONFIG.REGISTER_CONCURRENCY})...`);
        const delayMs = CONFIG.USE_PROXY ? CONFIG.REGISTER_DELAY_MS : CONFIG.DIRECT_REGISTER_DELAY_MS;
        let spawned = 0;

        for (let i = 0; i < need; i += CONFIG.REGISTER_CONCURRENCY) {
            const stillNeed = CONFIG.TARGET_ACCOUNTS - workers.length;
            if (stillNeed <= 0) break;

            const batch = [];

            for (let j = 0; j < CONFIG.REGISTER_CONCURRENCY && j < stillNeed; j++) {
                if (CONFIG.USE_GUEST) {
                    batch.push(
                        spawnGuest()
                            .then(res => {
                                if (!res) return null;
                                const acc = {
                                    userId: res.session.userId,
                                    login: res.session.login,
                                    username: res.session.username,
                                    email: res.session.email || '',
                                    password: res.session.password || '',
                                    cookies: res.session.cookies,
                                    apiToken: res.session.apiToken || null,
                                    saveKey: null,
                                    turnstilePass: res.session.turnstilePass || null,
                                    type: 'guest',
                                    guest: true,
                                    region: CONFIG.FIXED_SERVER,
                                    serverUrl: null,
                                    proxy: res.proxy || null,
                                    createdAt: new Date().toISOString(),
                                    privKey: res.session.privKey,
                                    socketPublicKey: res.session.socketPublicKey
                                };
                                accountsData.push(acc);
                                existingNames.add(res.session.username);
                                makeWorker(res.session, res.proxy, acc);
                                spawned++;
                                saveStore(CONFIG.STORE_NAME, accountsData);
                                console.log(`[FLEET] phase B: ${workers.length}/${CONFIG.TARGET_ACCOUNTS} active (dead proxies: ${deadProxies.size})`);
                                return res;
                            })
                            .catch(err => {
                                console.error(`[FLEET] guest failed final: ${err.message.slice(0, 110)}`);
                                return null;
                            })
                    );
                } else {
                    let username;
                    do { username = generateName(); } while (existingNames.has(username));
                    existingNames.add(username);
                    const email = generateEmail(username);

                    batch.push(
                        registerOne(username, email)
                            .then(res => {
                                if (!res) return null;
                                const acc = {
                                    userId: res.session.userId,
                                    login: res.session.login,
                                    username: res.session.username,
                                    email: res.session.email || '',
                                    password: res.session.password || '',
                                    cookies: res.session.cookies,
                                    apiToken: res.session.apiToken || null,
                                    saveKey: null,
                                    turnstilePass: res.session.turnstilePass || null,
                                    type: 'gem-alt',
                                    guest: false,
                                    region: CONFIG.FIXED_SERVER,
                                    serverUrl: null,
                                    proxy: res.proxy || null,
                                    createdAt: new Date().toISOString(),
                                    privKey: res.session.privKey,
                                    socketPublicKey: res.session.socketPublicKey
                                };
                                accountsData.push(acc);
                                existingNames.add(res.session.username);
                                makeWorker(res.session, res.proxy, acc);
                                spawned++;
                                saveStore(CONFIG.STORE_NAME, accountsData);
                                console.log(`[FLEET] phase B: ${workers.length}/${CONFIG.TARGET_ACCOUNTS} active (dead proxies: ${deadProxies.size})`);
                                return res;
                            })
                            .catch(err => {
                                console.error(`[FLEET] register failed final: ${err.message.slice(0, 110)}`);
                                return null;
                            })
                    );
                }
            }

            if (!batch.length) break;
            await Promise.all(batch);
            await sleep(delayMs);
        }

        console.log(`[FLEET] phase B done. new=${spawned}`);
    } finally {
        isRegistering = false;
    }
}

async function spawnFleet() {
    if (CONFIG.USE_PROXY) {
        loadProxies(true);
        aliveProxies = shuffle(allProxies());
        console.log(`[FLEET] using ${proxyCount()} proxies from ${proxySource()}`);

        setInterval(() => {
            try {
                loadProxies(true, true);
                const fresh = allProxies();
                if (fresh.length !== aliveProxies.length) {
                    const old = aliveProxies.length;
                    aliveProxies = shuffle(fresh);
                    proxyCursor = 0;
                    const freshSet = new Set(aliveProxies);
                    for (const p of [...proxySlots.keys()]) if (!freshSet.has(p)) proxySlots.delete(p);
                    for (const p of [...deadProxies.keys()]) if (!freshSet.has(p)) deadProxies.delete(p);
                    console.log(`[FLEET] proxies reloaded: ${old} -> ${aliveProxies.length}`);
                }
                pruneDeadProxies();
            } catch {}
        }, 60000);
    } else {
        console.log('[FLEET] direct mode: no proxies');
    }

    if (CONFIG.PROXY_ACC > 0) {
        if (!aliveProxies.length) {
            console.error('[FLEET] --proxy_acc needs alive proxies.');
            process.exit(1);
        }
        const maxByProxy = aliveProxies.length * CONFIG.PROXY_ACC;
        const target = hasExplicitAccounts ? Math.min(CONFIG.TARGET_ACCOUNTS, maxByProxy) : maxByProxy;
        CONFIG.TARGET_ACCOUNTS = target;

        console.log(`[FLEET] --proxy_acc ${CONFIG.PROXY_ACC}: ${aliveProxies.length} proxies × ${CONFIG.PROXY_ACC} = up to ${maxByProxy}, target ${target}`);
    }

    console.log(`[FLEET] mode=${CONFIG.USE_GUEST ? 'GUEST' : 'REGISTERED'}` + (CONFIG.USE_GUEST && CONFIG.PROXY_ACC > 1 ? ` (reset per guest after #1 on each proxy${CONFIG.GUEST_RESET_ALWAYS ? ', always' : ''})` : ''));
    console.log(`[FLEET] server mode=${CONFIG.SERVER_MODE}` + (CONFIG.SERVER_MODE === 'fixed' ? ` -> ${CONFIG.FIXED_SERVER}` : ''));
    console.log(`[FLEET] store=${CONFIG.STORE_NAME} target=${CONFIG.TARGET_ACCOUNTS} accounts` + (CONFIG.NO_REGISTER ? ' (no-register)' : ''));

    const loaded = loadStore(CONFIG.STORE_NAME) || [];
    accountsData.push(...loaded);
    for (const a of loaded) {
        const n = a.username || a.login;
        if (n) { markUsed(n); existingNames.add(n); }
    }
    console.log(`[FLEET] loaded ${loaded.length} saved accounts from store ${CONFIG.STORE_NAME}`);

    if (CONFIG.USE_GUEST && CONFIG.USE_PROXY && (CONFIG.PROXY_ACC > 1 || CONFIG.GUEST_RESET_ALWAYS)) {
        const pool = loadResetterPool();
        if (!pool.length) {
            console.error('[FLEET] guest mode with --proxy_acc > 1 requires a resetter account.');
            process.exit(1);
        }
    }

    await phaseReconnect();
    await phaseRegister();

    console.log(`[FLEET] total active this session: ${workers.length}. Ctrl+C to stop.`);

    process.on('SIGINT', () => {
        console.log('\n[FLEET] shutting down...');
        for (const w of workers) w.dispose();
        saveStore(CONFIG.STORE_NAME, accountsData);
        process.exit(0);
    });
}

spawnFleet().catch(err => {
    console.error('[FLEET] fatal:', err);
    process.exit(1);
});