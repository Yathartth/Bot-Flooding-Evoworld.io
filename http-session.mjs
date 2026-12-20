import axios from 'axios';
import { buildAgent } from './agents.mjs';
import { getBrowserHeaders } from './dom-shim.mjs';
import { solvePoW } from './pow-solver.mjs';
import { generateName, generateEmail } from './names.mjs';
import { solveTurnstileToken, computeCData } from './cf-solver.mjs';
import { generateKeypair } from './socket-auth.mjs';

const BASE = 'https://evoworld.io';
const FALLBACK_API_TOKEN = '2298bf056b317ff9c23b37d0366f7482e30d6dadc81f9f60ea42066a2925449f9';
const HTTP_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS || 8000);

function makeClient(proxy, uaOverride = null) {
    const agent = buildAgent(proxy);
    return axios.create({
        baseURL: BASE,
        headers: getBrowserHeaders({}, uaOverride),
        httpAgent: agent,
        httpsAgent: agent,
        timeout: HTTP_TIMEOUT_MS,
        validateStatus: () => true,
        maxRedirects: 0
    });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function isAbortError(e) {
    return !!(e && (e.name === 'AbortError' || e.code === 'ERR_CANCELED' || /aborted|canceled/i.test(String(e.message || ''))));
}

function absorbCookies(jar, res) {
    const sc = res.headers['set-cookie'];
    if (!sc) return;
    const lines = Array.isArray(sc) ? sc : [sc];
    for (const line of lines) {
        const first = String(line).split(';')[0];
        const eq = first.indexOf('=');
        if (eq > 0) {
            const k = first.slice(0, eq).trim();
            const v = first.slice(eq + 1).trim();
            if (k) jar[k] = v;
        }
    }
}

function absorbCookieHeader(jar, cookieHeader) {
    if (!cookieHeader) return;
    for (const part of String(cookieHeader).split(';')) {
        const eq = part.indexOf('=');
        if (eq > 0) {
            const k = part.slice(0, eq).trim();
            const v = part.slice(eq + 1).trim();
            if (k) jar[k] = v;
        }
    }
}

function cookieHeader(jar) {
    return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}

function parseJson(res) {
    if (res.data && typeof res.data === 'object') return res.data;
    if (typeof res.data === 'string') {
        try { return JSON.parse(res.data); } catch { return null; }
    }
    return null;
}

function snippet(data) {
    const s = typeof data === 'string' ? data : JSON.stringify(data);
    return String(s || '').replace(/\s+/g, ' ').slice(0, 260);
}

function extractApiToken(text) {
    if (!text) return null;
    const patterns = [
        /apiToken\s*[:=]\s*["']([a-f0-9]{32,128})["']/i,
        /["']apiToken["']\s*:\s*["']([a-f0-9]{32,128})["']/i,
        /apiToken=([a-f0-9]{32,128})/i
    ];
    for (const re of patterns) {
        const m = re.exec(text);
        if (m) return m[1];
    }
    return null;
}

function randomPassword(len = 10) {
    const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let out = '';
    for (let i = 0; i < len; i++) out += chars[Math.floor(Math.random() * chars.length)];
    return out;
}

async function postForm(proxy, jar, path, params, signal = null) {
    const form = new URLSearchParams(params).toString();
    const client = makeClient(proxy, null);
    const headers = {
        ...getBrowserHeaders({}, null),
        'Accept': 'application/json, text/javascript, */*; q=0.01',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        'Origin': BASE,
        'Referer': BASE + '/',
        'Cache-Control': 'no-cache',
        'Pragma': 'no-cache',
        'Cookie': cookieHeader(jar)
    };

    const res = await client.post(path, form, { headers, signal });
    absorbCookies(jar, res);
    const data = parseJson(res);

    console.log(`[POST] ${path} keys=${Object.keys(params).join(',')} status=${res.status} ct=${res.headers['content-type'] || ''} body=${snippet(res.data)} cookieNames=[${Object.keys(jar).join(',')}]`);

    return { res, data };
}

async function fetchHome(proxy, jar) {
    const client = makeClient(proxy, null);
    const headers = {
        ...getBrowserHeaders({}, null),
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Cookie': cookieHeader(jar)
    };

    const res = await client.get('/', { headers, maxRedirects: 5 });
    absorbCookies(jar, res);
    const html = typeof res.data === 'string' ? res.data : '';
    const apiToken = extractApiToken(html);

    console.log(`[HOME] status=${res.status} apiToken=${apiToken ? apiToken.slice(0, 16) + '...' : 'NONE'} cookieNames=[${Object.keys(jar).join(',')}]`);

    return { html, apiToken, status: res.status };
}

function isTextOk(res) {
    return res.status === 200 && typeof res.data === 'string' && res.data.trim() === 'OK';
}

async function callUserData(proxy, jar, { socketPublicKey, pagePass, turnstileResume, cfToken } = {}, signal = null) {
    const params = {};
    if (socketPublicKey) params.socketPublicKey = socketPublicKey;
    if (cfToken) params['cf-turnstile-response'] = cfToken;
    else if (turnstileResume) params.turnstileResume = 1;
    else if (pagePass) params.turnstilePass = pagePass;
    return await postForm(proxy, jar, '/api/userData.php', params, signal);
}

async function startupUserData(proxy, jar, apiToken, pagePassRef, socketPublicKey) {
    let pagePass = pagePassRef.value;

    if (pagePass) {
        const { res, data } = await callUserData(proxy, jar, { socketPublicKey, pagePass });
        if (data && data.success === true) {
            if (typeof data.turnstilePass === 'string') pagePassRef.value = data.turnstilePass;
            return data;
        }
        const stalePass = res.status === 403 && typeof res.data === 'string' &&
            (res.data.includes('iso-8859-1') || res.data.includes('Just a moment'));
        const turnstileRequired = data && /turnstile_required|turnstile_failed/i.test(String(data.msg || ''));
        const textOk = isTextOk(res);

        if (turnstileRequired || stalePass || textOk) {
            pagePass = null;
            pagePassRef.value = null;
        } else {
            const err = new Error(`userData startup failed: http ${res.status} body=${snippet(res.data)}`);
            err.httpStatus = res.status;
            throw err;
        }
    }

    const cdata = computeCData(socketPublicKey);
    const token = await solveTurnstileToken(proxy, 'user_data', 'https://evoworld.io/', cdata);
    const { res, data } = await callUserData(proxy, jar, { socketPublicKey, cfToken: token });

    if (!data || data.success !== true) {
        const err = new Error(`userData startup failed: http ${res.status} body=${snippet(res.data)}`);
        err.httpStatus = res.status;
        throw err;
    }

    if (typeof data.turnstilePass === 'string') {
        pagePassRef.value = data.turnstilePass;
    }
    return data;
}

async function registerAccount(proxy, jar, { login, email, password, apiToken }, pagePassRef) {
    let pagePass = pagePassRef.value;

    async function attempt(useToken) {
        const params = {
            login,
            email,
            password,
            repassword: password,
            apiToken
        };

        if (useToken) {
            const token = await solveTurnstileToken(proxy, 'register');
            params['cf-turnstile-response'] = token;
        } else if (pagePass) {
            params['turnstilePass'] = pagePass;
        }

        const { res, data } = await postForm(proxy, jar, '/api/registerAccount.php', params);

        if (data && data.success === true) {
            if (typeof data.turnstilePass === 'string') pagePassRef.value = data.turnstilePass;
            return data;
        }

        if (data && /turnstile_required|turnstile_failed/i.test(String(data.msg || '')) && !useToken) {
            pagePassRef.value = null;
            return { needToken: true, res, data };
        }

        const err = new Error(data && (data.msg || data.message || data.error) || `http ${res.status} body=${snippet(res.data)}`);
        err.httpStatus = res.status;
        throw err;
    }

    let result = await attempt(false);
    if (result && result.needToken) {
        result = await attempt(true);
    }
    return result;
}

async function getUserData(proxy, jar, pagePassRef, socketPublicKey, allowResume = false) {
    let pagePass = pagePassRef.value;

    async function attempt(useToken, useResume) {
        const cfToken = useToken
            ? await solveTurnstileToken(proxy, 'user_data', 'https://evoworld.io/', computeCData(socketPublicKey))
            : null;
        const { res, data } = await callUserData(proxy, jar, {
            socketPublicKey,
            pagePass: (!useToken && !useResume) ? pagePass : null,
            turnstileResume: useResume,
            cfToken
        });

        if (data && data.success === true && data.user) {
            if (typeof data.turnstilePass === 'string') pagePassRef.value = data.turnstilePass;
            return data;
        }

        if (useToken) {
            const err = new Error(`userData failed: http ${res.status} ct=${res.headers['content-type']} body=${snippet(res.data)}`);
            err.httpStatus = res.status;
            throw err;
        }

        const msg = data && String(data.msg || '');
        if (/socket_key_changed|socket_key_missing/i.test(msg)) {
            const err = new Error(`userData failed: ${msg}`);
            err.httpStatus = res.status;
            err.socketKeyError = msg;
            throw err;
        }

        const stalePass = res.status === 403 && typeof res.data === 'string' &&
            (res.data.includes('iso-8859-1') || res.data.includes('Just a moment'));
        const turnstileRequired = data && /turnstile_required|turnstile_failed/i.test(msg);
        const textOk = isTextOk(res);

        if (stalePass || turnstileRequired || textOk) {
            pagePassRef.value = null;
            pagePass = null;
            return { needToken: true, res, data };
        }

        const err = new Error(`userData failed: http ${res.status} ct=${res.headers['content-type']} body=${snippet(res.data)}`);
        err.httpStatus = res.status;
        throw err;
    }

    if (allowResume) {
        try {
            const first = await attempt(false, true);
            if (!(first && first.needToken)) return first;
        } catch (e) {
            if (e.socketKeyError) throw e;
        }
    }

    if (pagePass) {
        const first = await attempt(false, false);
        if (first && first.needToken) {
            return await attempt(true, false);
        }
        return first;
    }
    return await attempt(true, false);
}

async function acceptRules(proxy, jar, userData, pagePassRef, socketPublicKey) {
    if (!userData || !userData.showRules) return;
    try {
        const params = {};
        if (socketPublicKey) params.socketPublicKey = socketPublicKey;
        if (pagePassRef.value) params.turnstilePass = pagePassRef.value;
        const { data } = await postForm(proxy, jar, '/api/acceptRules.php', params);
        if (data && typeof data.turnstilePass === 'string') pagePassRef.value = data.turnstilePass;
    } catch {}
}

async function loginEndpoint(proxy, jar, { login, password, apiToken }, pagePassRef) {
    let pagePass = pagePassRef.value;

    async function attempt(useToken) {
        const params = { login, password, apiToken };

        if (useToken) {
            const token = await solveTurnstileToken(proxy, 'login');
            params['cf-turnstile-response'] = token;
        } else if (pagePass) {
            params['turnstilePass'] = pagePass;
        }

        const { res, data } = await postForm(proxy, jar, '/api/login.php', params);

        if (data && data.success === true) {
            if (typeof data.turnstilePass === 'string') pagePassRef.value = data.turnstilePass;
            return data;
        }

        if (data && /turnstile_required|turnstile_failed/i.test(String(data.msg || '')) && !useToken) {
            pagePassRef.value = null;
            return { needToken: true, res, data };
        }

        const err = new Error(data && (data.msg || data.message || data.error) || `http ${res.status} body=${snippet(res.data)}`);
        err.httpStatus = res.status;
        throw err;
    }

    let result = await attempt(false);
    if (result && result.needToken) {
        result = await attempt(true);
    }
    return result;
}

function solveChallenge(userData) {
    if (!userData.challenge || !userData.challenge.salt) return null;
    try {
        const difficulty = userData.challenge.difficulty || 3;
        const { nonce, hash } = solvePoW(userData.challenge.salt, difficulty);
        return { nonce, hash, difficulty };
    } catch {
        return null;
    }
}

export async function pingAlive(proxy, cookies) {
    try {
        const agent = buildAgent(proxy);
        const client = axios.create({
            baseURL: BASE,
            headers: getBrowserHeaders({}, null),
            httpAgent: agent,
            httpsAgent: agent,
            timeout: HTTP_TIMEOUT_MS,
            validateStatus: () => true,
            maxRedirects: 0
        });
        const headers = {
            ...getBrowserHeaders({}, null),
            'Accept': 'application/json, text/javascript, */*; q=0.01',
            'X-Requested-With': 'XMLHttpRequest',
            'Origin': BASE,
            'Referer': BASE + '/',
            'Cache-Control': 'no-cache',
            'Pragma': 'no-cache',
            'Cookie': cookies || ''
        };
        const res = await client.get('/api/alive.php', { headers });
        return res.status === 200;
    } catch {
        return false;
    }
}

export async function authorizeSocket(proxy, cookies, { challenge, signature, proof, turnstilePass }, isStale = null, signal = null) {
    async function attempt(params) {
        const agent = buildAgent(proxy);
        const client = axios.create({
            baseURL: BASE,
            headers: getBrowserHeaders({}, null),
            httpAgent: agent,
            httpsAgent: agent,
            timeout: HTTP_TIMEOUT_MS,
            validateStatus: () => true,
            maxRedirects: 0
        });
        const headers = {
            ...getBrowserHeaders({}, null),
            'Accept': 'application/json, text/javascript, */*; q=0.01',
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
            'Origin': BASE,
            'Referer': BASE + '/',
            'Cookie': cookies || ''
        };
        const res = await client.post('/api/authorizeSocket.php', new URLSearchParams(params).toString(), { headers, signal });
        return { res, data: parseJson(res) };
    }

    const base = { challenge, signature, proof };
    if (turnstilePass) base.turnstilePass = turnstilePass;

    let { res, data } = await attempt(base);
    if (res.status === 200 && data && data.success === true && typeof data.ticket === 'string') {
        return data.ticket;
    }

    const msg = data && String(data.msg || '');
    if (/turnstile_required/i.test(msg)) {
        if ((isStale && isStale()) || (signal && signal.aborted)) {
            console.log(`[AUTH-SOCKET] stale before socket_auth solve — aborting`);
            return null;
        }
        console.log(`[AUTH-SOCKET] turnstile_required — solving socket_auth widget cdata=${signature.slice(0, 20)}…`);
        const token = await solveTurnstileToken(proxy, 'socket_auth', 'https://evoworld.io/', signature, signal);
        if ((isStale && isStale()) || (signal && signal.aborted)) {
            console.log(`[AUTH-SOCKET] stale after socket_auth solve — aborting`);
            return null;
        }
        const retryParams = { ...base, 'cf-turnstile-response': token };
        const retry = await attempt(retryParams);
        res = retry.res;
        data = retry.data;

        if (res.status === 200 && data && data.success === true && typeof data.ticket === 'string') {
            return data.ticket;
        }
    }

    const errMsg = (data && (data.msg || data.message || data.error)) || `http ${res.status} body=${snippet(res.data)}`;
    const err = new Error(`authorizeSocket failed: ${errMsg}`);
    err.httpStatus = res.status;
    err.responseData = data;
    throw err;
}

export async function createSession(proxy, providedUsername = null, providedEmail = null) {
    const MAX_NAME_ATTEMPTS = 5;
    let username = providedUsername || generateName();
    let email = providedEmail || generateEmail(username);
    let lastErr = null;
    const keypair = generateKeypair();

    for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt++) {
        const jar = {};
        const pagePassRef = { value: null };
        const password = randomPassword(10);

        try {
            let apiToken = process.env.API_TOKEN || null;
            const home = await fetchHome(proxy, jar);
            if (!apiToken) apiToken = home.apiToken || FALLBACK_API_TOKEN;

            await startupUserData(proxy, jar, apiToken, pagePassRef, keypair.socketPublicKey);
            await registerAccount(proxy, jar, { login: username, email, password, apiToken }, pagePassRef);
            const userData = await getUserData(proxy, jar, pagePassRef, keypair.socketPublicKey, false);
            await acceptRules(proxy, jar, userData, pagePassRef, keypair.socketPublicKey);

            const powSolution = solveChallenge(userData);
            const cookies = cookieHeader(jar);
            console.log(`[REG-OK] ${username} id=${userData.user.id} email=${email} cookies=${cookies ? 'yes' : 'no'} challenge=${powSolution ? powSolution.nonce : 'none'} pass=${pagePassRef.value ? 'yes' : 'no'}`);

            return {
                client: makeClient(proxy, null),
                apiToken,
                cookies,
                username: userData.user.login || username,
                login: userData.user.login || username,
                email,
                password,
                userId: userData.user.id,
                user: userData.user,
                guest: false,
                authData: userData.user.authData || null,
                challenge: userData.challenge || null,
                powSolution,
                servers: userData.servers || [],
                proxy: proxy || null,
                turnstilePass: pagePassRef.value,
                privKey: keypair.privKey,
                socketPublicKey: keypair.socketPublicKey,
                raw: userData
            };
        } catch (err) {
            const msg = String(err.message || '');
            lastErr = err;

            if (/username_already_taken|too_long_username/i.test(msg)) {
                console.warn(`[REG] username rejected (${username}): ${msg} — regenerating (attempt ${attempt}/${MAX_NAME_ATTEMPTS})`);
                username = generateName();
                email = generateEmail(username);
                await sleep(100 + Math.random() * 200);
                continue;
            }

            throw err;
        }
    }

    throw lastErr;
}

export async function createGuestSession(proxy) {
    const jar = {};
    const pagePassRef = { value: null };
    const keypair = generateKeypair();

    let apiToken = process.env.API_TOKEN || null;
    const home = await fetchHome(proxy, jar);
    if (!apiToken) apiToken = home.apiToken || FALLBACK_API_TOKEN;

    const userData = await startupUserData(proxy, jar, apiToken, pagePassRef, keypair.socketPublicKey);
    if (!userData || !userData.user) {
        throw new Error(`guest userData missing user: ${snippet(userData)}`);
    }

    await acceptRules(proxy, jar, userData, pagePassRef, keypair.socketPublicKey);

    const powSolution = solveChallenge(userData);
    const cookies = cookieHeader(jar);
    const username = userData.user.login || userData.user.loginDisplay || `Guest_${userData.user.id}`;

    console.log(`[GUEST-OK] ${username} id=${userData.user.id} guest=${!!userData.user.guest} cookies=${cookies ? 'yes' : 'no'} pass=${pagePassRef.value ? 'yes' : 'no'}`);

    return {
        client: makeClient(proxy, null),
        jar,
        apiToken,
        cookies,
        username,
        login: username,
        email: '',
        password: '',
        userId: userData.user.id,
        user: userData.user,
        guest: true,
        authData: userData.user.authData || null,
        challenge: userData.challenge || null,
        powSolution,
        servers: userData.servers || [],
        proxy: proxy || null,
        turnstilePass: pagePassRef.value,
        privKey: keypair.privKey,
        socketPublicKey: keypair.socketPublicKey,
        raw: userData
    };
}

export async function logoutGuest(proxy, jar, apiToken, turnstilePass) {
    try {
        const agent = buildAgent(proxy);
        const client = axios.create({
            baseURL: BASE,
            headers: getBrowserHeaders({}, null),
            httpAgent: agent,
            httpsAgent: agent,
            timeout: HTTP_TIMEOUT_MS,
            validateStatus: () => true,
            maxRedirects: 0
        });
        const headers = {
            ...getBrowserHeaders({}, null),
            'Accept': 'application/json, text/javascript, */*; q=0.01',
            'X-Requested-With': 'XMLHttpRequest',
            'Origin': BASE,
            'Referer': BASE + '/',
            'Cache-Control': 'no-cache',
            'Pragma': 'no-cache',
            'Cookie': cookieHeader(jar)
        };
        const res = await client.post('/api/logout.php', null, { headers });
        absorbCookies(jar, res);
        const data = parseJson(res);
        console.log(`[POST] /api/logout.php status=${res.status} ct=${res.headers['content-type'] || ''} body=${snippet(res.data)} cookieNames=[${Object.keys(jar).join(',')}]`);
        return {
            success: !!(data && data.success),
            turnstilePass,
            res,
            data
        };
    } catch (e) {
        return { success: false, turnstilePass, error: e.message };
    }
}

export async function resetGuestSlot(proxy, resetLogin, resetPassword, resetKeypair = null) {
    if (!resetLogin || !resetPassword) {
        throw new Error('resetGuestSlot: missing resetter credentials');
    }

    const jar = {};
    const pagePassRef = { value: null };
    const keypair = resetKeypair || generateKeypair();

    let apiToken = process.env.API_TOKEN || null;
    const home = await fetchHome(proxy, jar);
    if (!apiToken) apiToken = home.apiToken || FALLBACK_API_TOKEN;

    await startupUserData(proxy, jar, apiToken, pagePassRef, keypair.socketPublicKey);
    await loginEndpoint(proxy, jar, {
        login: resetLogin,
        password: resetPassword,
        apiToken
    }, pagePassRef);

    const ud = await getUserData(proxy, jar, pagePassRef, keypair.socketPublicKey, false);
    if (!ud || !ud.user) throw new Error('resetGuestSlot: userData returned no user');
    if (ud.user.guest) {
        throw new Error(`resetGuestSlot: login failed — still guest (resetter ${resetLogin} may be invalid or banned)`);
    }

    console.log(`[GUEST-RESET] ${proxyHostLocal(proxy)} logged in as ${ud.user.login} (id=${ud.user.id}), logging out`);

    const logout = await logoutGuest(proxy, jar, apiToken, pagePassRef.value);

    console.log(`[GUEST-RESET] ${proxyHostLocal(proxy)} logout success=${logout.success}`);

    return {
        success: true,
        user: ud.user,
        logoutSuccess: !!logout.success,
        apiToken,
        privKey: keypair.privKey,
        socketPublicKey: keypair.socketPublicKey
    };
}

function proxyHostLocal(p) {
    if (!p) return 'direct';
    try { const u = new URL(p); return `${u.hostname}:${u.port}`; } catch { return p; }
}

export async function resumeSession(cookies, proxy, meta = {}) {
    const jar = {};
    absorbCookieHeader(jar, cookies);
    const pagePassRef = { value: meta.turnstilePass || null };

    if (!meta.privKey || !meta.socketPublicKey) {
        throw new Error('resumeSession: missing keypair on account record (cannot resume — fall back to login)');
    }

    const userData = await getUserData(proxy, jar, pagePassRef, meta.socketPublicKey, true);

    if (!userData || !userData.user) {
        throw new Error(`resumeSession: getUserData returned no user (keys=${Object.keys(userData || {}).join(',')})`);
    }

    if (meta && meta.userId && userData.user.id !== meta.userId) {
        throw new Error(`session expired: identity mismatch (expected userId=${meta.userId}, got ${userData.user.id})`);
    }

    const powSolution = solveChallenge(userData);
    const cookiesOut = cookieHeader(jar) || cookies;
    if (meta) meta.turnstilePass = pagePassRef.value;

    return {
        client: makeClient(proxy, null),
        jar,
        cookies: cookiesOut,
        username: userData.user.loginDisplay || userData.user.login || meta.username,
        login: userData.user.login || meta.username,
        email: meta.email || '',
        password: meta.password || '',
        userId: userData.user.id,
        user: userData.user,
        guest: !!userData.user.guest || !!meta.guest,
        authData: userData.user.authData || null,
        challenge: userData.challenge || null,
        powSolution,
        servers: userData.servers || [],
        proxy: proxy || null,
        turnstilePass: pagePassRef.value,
        privKey: meta.privKey,
        socketPublicKey: meta.socketPublicKey,
        apiToken: meta.apiToken || null,
        raw: userData
    };
}

export async function loginSession(login, password, proxy, meta = {}) {
    const jar = {};
    const pagePassRef = { value: meta.turnstilePass || null };
    const keypair = (meta.privKey && meta.socketPublicKey)
        ? { privKey: meta.privKey, socketPublicKey: meta.socketPublicKey }
        : generateKeypair();

    let apiToken = meta.apiToken || process.env.API_TOKEN || null;
    const home = await fetchHome(proxy, jar);
    if (!apiToken) apiToken = home.apiToken || FALLBACK_API_TOKEN;

    await startupUserData(proxy, jar, apiToken, pagePassRef, keypair.socketPublicKey);
    await loginEndpoint(proxy, jar, {
        login,
        password,
        apiToken
    }, pagePassRef);

    const userData = await getUserData(proxy, jar, pagePassRef, keypair.socketPublicKey, false);
    if (!userData || !userData.user) {
        throw new Error('loginSession: getUserData returned no user');
    }
    if (userData.user.guest) {
        throw new Error(`loginSession: still guest after login (${login})`);
    }

    await acceptRules(proxy, jar, userData, pagePassRef, keypair.socketPublicKey);

    const powSolution = solveChallenge(userData);
    const cookies = cookieHeader(jar);
    console.log(`[LOGIN-OK] ${userData.user.login} id=${userData.user.id} cookies=${cookies ? 'yes' : 'no'} pass=${pagePassRef.value ? 'yes' : 'no'}`);

    return {
        client: makeClient(proxy, null),
        jar,
        apiToken,
        cookies,
        username: userData.user.loginDisplay || userData.user.login || login,
        login: userData.user.login || login,
        email: meta.email || '',
        password,
        userId: userData.user.id,
        user: userData.user,
        guest: false,
        authData: userData.user.authData || null,
        challenge: userData.challenge || null,
        powSolution,
        servers: userData.servers || [],
        proxy: proxy || null,
        turnstilePass: pagePassRef.value,
        privKey: keypair.privKey,
        socketPublicKey: keypair.socketPublicKey,
        raw: userData
    };
}