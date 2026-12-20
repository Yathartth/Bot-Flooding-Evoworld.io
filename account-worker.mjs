import { buildAgent } from './agents.mjs';
import { EngineIOClient } from './socketio.mjs';
import { startAntiAfk } from './afk.mjs';
import { startYieldLoop } from './yield.mjs';
import { getProxy } from './proxies.mjs';
import { signSocketChallenge } from './socket-auth.mjs';
import { authorizeSocket, resumeSession, pingAlive } from './http-session.mjs';

const VERBOSE_ERRORS = false; // flip on when debugging auth failures

export const SERVERS = [
    { name: 'North-East Europe 1', url: 'wss://135-136-6-10.evoworld.io:31860',   cap: 300, players: 124 },
    { name: 'North-East Europe 2', url: 'wss://135-136-6-10.evoworld.io:32860',   cap: 300, players: 19  },
    { name: 'West Europe 1',       url: 'wss://147-135-130-181.evoworld.io:31860', cap: 300, players: 266 },
    { name: 'West Europe 2',       url: 'wss://147-135-130-181.evoworld.io:32860', cap: 300, players: 29  },
    { name: 'North America 1',     url: 'wss://199-231-213-9.evoworld.io:31860',   cap: 300, players: 155 },
    { name: 'South America 1',     url: 'wss://189-1-168-53.evoworld.io:31860',    cap: 300, players: 82  },
    { name: 'East Asia 1',         url: 'wss://152-236-16-43.evoworld.io:31860',   cap: 300, players: 43  },
    { name: 'South-East Asia 1',   url: 'wss://15-235-181-25.evoworld.io:31860',   cap: 300, players: 79  },
    { name: 'South Asia 1',        url: 'wss://148-113-47-158.evoworld.io:31860',  cap: 300, players: 57  },
    { name: 'South Asia 2',        url: 'wss://148-113-47-158.evoworld.io:32860',  cap: 300, players: 0   },
    { name: 'West Asia 1',         url: 'wss://146-70-241-26.evoworld.io:31860',   cap: 300, players: 49  },
    { name: 'Australia 1',         url: 'wss://139-99-208-195.evoworld.io:31860',  cap: 300, players: 41  }
];

export function pickServer(preferred = null) {
    if (preferred) {
        const hit = SERVERS.find(s => s.name.toLowerCase() === String(preferred).toLowerCase() || s.url === preferred);
        if (hit) return hit;
    }
    const emptiest = [...SERVERS].sort((a, b) => a.players - b.players).slice(0, 4);
    return emptiest[Math.floor(Math.random() * emptiest.length)];
}

function proxyHost(p) {
    if (!p) return 'direct';
    try { const u = new URL(p); return `${u.hostname}:${u.port}`; } catch { return p; }
}

const GAME_VERSION = 8.6;
const WS_TIMEOUT_MS = Number(process.env.WS_TIMEOUT_MS || 8000);
const DEAD_PROXY_RE = /ETIMEDOUT|ECONNREFUSED|ECONNRESET|ECONNABORTED|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EPIPE|NetworkUnreachable|ConnectionRefused|Connection timed out|Proxy connection|Opening handshake has timed out|Socks5 proxy rejected|socket hang up|Client network socket disconnected|secure TLS connection|certificate has expired|WebSocket was closed before the connection was established|read ECONNRESET|timeout of \d+ms exceeded|timed out|Solve failed/i;

export class AccountWorker {
    constructor(session, proxy, options = {}) {
        this.session = session;
        this.direct = !!options.direct;
        this.proxy = this.direct ? null : (proxy || null);
        this.lockedProxy = !!options.lockedProxy;
        this.onProxyDead = options.onProxyDead || null;
        this.onBanned = options.onBanned || null;
        this.server = pickServer(options.region || options.server);
        this.sock = null;
        this.status = 'idle';
        this.reconnectAttempts = 0;
        this.lastProxyDeadAt = 0;
        this.switchingProxy = false;
        this.refreshingProxy = false;
        this.afkHandle = null;
        this.yieldHandle = null;
        this.aliveTimer = null;
        this.disposed = false;
        this.banned = false;
        this.lastErrorAt = 0;
        this.gameJoined = false;
        this.eventCount = 0;
        this.saveKey = session.saveKey || null;
        this.serverName = null;
        this.dead = false;
        this.respawnTimer = null;
        this.onSaveKey = options.onSaveKey || null;

        this.phase = 'opening';
        this.challengeDeadline = null;
        this.authFlowId = 0;
        this._currentSid = null;
        this.authAbort = null;

        this.wsUrl = this.buildUrl();
    }

    buildUrl() {
        const c = this.session.challenge || {};
        const salt = c.salt || '';
        const solution = this.session.powSolution && this.session.powSolution.nonce !== undefined
            ? String(this.session.powSolution.nonce)
            : '';
        const binding = c.binding || '';
        const socketPublicKey = c.socketPublicKey || this.session.socketPublicKey || '';

        const qs = new URLSearchParams({
            salt,
            solution,
            binding,
            socketPublicKey,
            socketAuth: '2',
            EIO: '3',
            transport: 'websocket'
        }).toString();
        return `${this.server.url}/socket.io/?${qs}`;
    }

    _abortAuth(reason = '') {
        if (this.authAbort) {
            try { this.authAbort.abort(new Error(reason || 'auth aborted')); } catch {}
            this.authAbort = null;
        }
    }

    startAliveLoop() {
        this.stopAliveLoop();
        this.aliveTimer = setInterval(() => {
            if (this.disposed || this.banned) return;
            if (!this.sock || !this.sock.namespaceConnected) return;
            pingAlive(this.proxy, this.session.cookies).catch(() => {});
        }, 60000);
    }

    stopAliveLoop() {
        if (this.aliveTimer) {
            clearInterval(this.aliveTimer);
            this.aliveTimer = null;
        }
    }

    async _refreshSessionForProxy() {
        if (this.direct || this.refreshingProxy) return;
        this.refreshingProxy = true;
        try {
            const resumed = await resumeSession(this.session.cookies, this.proxy, {
                ...this.session,
                privKey: this.session.privKey,
                socketPublicKey: this.session.socketPublicKey,
                turnstilePass: this.session.turnstilePass || null,
                userId: this.session.userId,
                guest: this.session.guest,
                username: this.session.username,
                login: this.session.login,
                email: this.session.email || '',
                password: this.session.password || ''
            });
            this.session.cookies = resumed.cookies || this.session.cookies;
            this.session.challenge = resumed.challenge || this.session.challenge;
            this.session.powSolution = resumed.powSolution || this.session.powSolution;
            this.session.turnstilePass = resumed.turnstilePass || this.session.turnstilePass;
            this.session.user = resumed.user || this.session.user;
            this.session.apiToken = resumed.apiToken || this.session.apiToken;
            this.wsUrl = this.buildUrl();
            console.log(`[PROXY-REFRESH-OK] ${this.session.username} proxy=${proxyHost(this.proxy)} newSalt=${(this.session.challenge && this.session.challenge.salt || '').slice(0, 18)}…`);
        } catch (e) {
            const msg = String(e && e.message || '');
            console.log(`[PROXY-REFRESH-ERR] ${this.session.username} proxy=${proxyHost(this.proxy)}: ${msg.slice(0, 140)}`);
            if (this.lockedProxy && this.onProxyDead && DEAD_PROXY_RE.test(msg)) {
                const oldProxy = this.proxy;
                const newProxy = this.onProxyDead(oldProxy);
                if (newProxy) {
                    console.log(`[PROXY-SWITCH] ${this.session.username} ${proxyHost(oldProxy)} -> ${proxyHost(newProxy)} (refresh)`);
                    this.proxy = newProxy;
                    this.refreshingProxy = false;
                    return this._refreshSessionForProxy();
                }
            }
            throw e;
        } finally {
            this.refreshingProxy = false;
        }
    }

    _swapProxy(reason) {
        if (this.direct || !this.lockedProxy || !this.onProxyDead) return false;
        const now = Date.now();
        if (now - this.lastProxyDeadAt < 800) return false;
        this.lastProxyDeadAt = now;
        const oldProxy = this.proxy;
        const newProxy = this.onProxyDead(oldProxy);
        if (!newProxy) {
            console.warn(`[PROXY-NO-ROOM] ${this.session.username} ${proxyHost(oldProxy)}`);
            return false;
        }
        console.log(`[PROXY-SWITCH] ${this.session.username} ${proxyHost(oldProxy)} -> ${proxyHost(newProxy)} (${reason})`);
        this.proxy = newProxy;
        this.switchingProxy = true;
        return true;
    }

    connect() {
        if (this.disposed || this.banned) return;
        this._abortAuth('reconnect');
        this.wsUrl = this.buildUrl();
        this.status = 'connecting';
        this.phase = 'opening';
        this.gameJoined = false;
        this.dead = false;
        this.eventCount = 0;
        this._currentSid = null;
        this.authFlowId = (this.authFlowId || 0) + 1;
        if (this.challengeDeadline) { clearTimeout(this.challengeDeadline); this.challengeDeadline = null; }

        const agent = buildAgent(this.proxy);
        const headers = {
            'Origin': 'https://evoworld.io',
            'Referer': 'https://evoworld.io/',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36',
            'Accept-Language': 'en-US,en;q=0.9',
            'Cache-Control': 'no-cache',
            'Pragma': 'no-cache'
        };
        if (this.session.cookies) headers['Cookie'] = this.session.cookies;

        console.log(`[SIO] ${this.session.username} -> ${this.wsUrl} direct=${this.direct} proxy=${proxyHost(this.proxy)} locked=${this.lockedProxy} resumed=${!!this.session.resumed}`);

        this.sock = new EngineIOClient(this.wsUrl, { headers, agent, timeoutMs: WS_TIMEOUT_MS });

        this.sock.on('ws_open', () => {
            console.log(`[WS-OPEN] ${this.session.username} via ${this.server.name} proxy=${proxyHost(this.proxy)}`);
        });

        this.sock.on('handshake', (info) => {
            this._currentSid = info && info.sid ? info.sid : null;
            console.log(`[HANDSHAKE] ${this.session.username} sid=${info && info.sid}`);
        });

        this.sock.on('connect', () => {
            if (this.disposed || this.banned) return;
            if (this.phase === 'failed') {
                console.log(`[SIO-CONNECT-SKIP] ${this.session.username} phase=failed — ignoring connect`);
                return;
            }
            this._abortAuth('new connect');
            const sid = this._currentSid || (this.sock && this.sock.sid) || null;
            this.phase = 'challenge';
            this.authFlowId = (this.authFlowId || 0) + 1;
            this.status = 'challenging';
            this.reconnectAttempts = 0;
            console.log(`[SIO-CONNECT] ${this.session.username} awaiting socket:challenge flow=${this.authFlowId} sid=${sid}`);

            if (this.challengeDeadline) clearTimeout(this.challengeDeadline);
            this.challengeDeadline = setTimeout(() => {
                if (this.phase === 'challenge') {
                    console.log(`[SIO-NOCHAL] ${this.session.username} no socket:challenge in 10s`);
                    try { this.sock?.close?.('no challenge'); } catch {}
                }
            }, 10000);
        });

        this.sock.on('event', (name, ...args) => {
            this.eventCount++;
            const preview = JSON.stringify(args).slice(0, 2000);
            const sname = String(name);
            if (this.eventCount <= 10 || sname.startsWith('socket:') || sname.includes('kick') || sname.includes('dead') || sname.includes('join')) {
                console.log(`[SIO-EVENT] ${this.session.username} name=${JSON.stringify(name)} ${preview}`);
            }
            this.handleGameEvent(name, args);
        });

        this.sock.on('error_packet', (d) => {
            console.log(`[SIO-ERRPKT] ${this.session.username} ${d.slice(0, 200)}`);
        });

        this.sock.on('error', (err) => {
            if (this.disposed || this.banned) return;
            const msg = String(err.message || '');
            const now = Date.now();
            if (now - this.lastErrorAt >= 1200) {
                this.lastErrorAt = now;
                console.log(`[SIO-ERR] ${this.session.username} proxy=${proxyHost(this.proxy)}: ${msg}`);
            }

            if (this.lockedProxy && this.onProxyDead && DEAD_PROXY_RE.test(msg)) {
                if (this._swapProxy('error')) {
                    this._abortAuth('dead proxy');
                    try { this.sock?.close?.('dead proxy'); } catch {}
                }
            }
        });

        this.sock.on('close', (code, reason) => {
            this._abortAuth('socket closed');
            this.cleanupTimers();
            if (this.challengeDeadline) { clearTimeout(this.challengeDeadline); this.challengeDeadline = null; }
            if (this.respawnTimer) { clearTimeout(this.respawnTimer); this.respawnTimer = null; }
            if (this.disposed || this.banned) return;

            const needSwitch = this.switchingProxy
                || (this.lockedProxy && (code === 1005 || code === 1006 || /auth fail|dead proxy|auth error/i.test(String(reason || ''))));

            if (needSwitch) {
                const wasSwitching = this.switchingProxy;
                this.switchingProxy = false;
                this.reconnectAttempts = 0;
                this.status = 'disconnected';
                this.phase = 'opening';
                this.gameJoined = false;
                console.log(`[SIO-CLOSE] ${this.session.username} code=${code} reason=${reason} (${wasSwitching ? 'proxy switch' : 'forcing proxy refresh'})`);

                if (!wasSwitching && this.lockedProxy) {
                    if (!this._swapProxy(`close ${code}`)) {
                        const delay = Math.min(30000, 1500 * (++this.reconnectAttempts)) + Math.random() * 1500;
                        setTimeout(() => this.connect(), delay);
                        return;
                    }
                }

                (async () => {
                    try { await this._refreshSessionForProxy(); }
                    catch (e) { console.log(`[PROXY-REFRESH-FAIL] ${this.session.username}: ${String(e && e.message || '').slice(0, 120)}`); }
                    if (!this.disposed && !this.banned) this.connect();
                })();
                return;
            }

            this.status = 'disconnected';
            this.phase = 'opening';
            this.reconnectAttempts++;
            this.gameJoined = false;
            console.log(`[SIO-CLOSE] ${this.session.username} code=${code} reason=${reason}`);

            if (!this.direct && !this.lockedProxy && this.reconnectAttempts % 3 === 0) {
                const np = getProxy();
                if (np) {
                    this.proxy = np;
                    console.log(`[ROTATE] ${this.session.username} -> ${proxyHost(np)}`);
                }
            }

            const delay = Math.min(30000, 1500 * this.reconnectAttempts) + Math.random() * 1500;
            setTimeout(async () => {
                if (this.disposed || this.banned) return;
                if (!this.lockedProxy && this.reconnectAttempts % 3 === 0) {
                    try { await this._refreshSessionForProxy(); } catch {}
                }
                this.connect();
            }, delay);
        });

        this.sock.connect();
    }

    subscribeEvents() {
        if (!this.sock || !this.sock.namespaceConnected || this.banned) return;
        const userData = this.session.user;
        if (!userData) {
            console.log(`[WARN] ${this.session.username} no userData for subscribeEvents`);
            return;
        }
        this.sock.emit('subscribeEvents', { userData });
        console.log(`[SUBSCRIBE] ${this.session.username}`);
    }

    sendGameJoin(mode) {
        if (!this.sock || !this.sock.namespaceConnected || this.banned) return;
        const s = this.session;
        const nick = process.env.GAME_NICK || 'xX[██████████]Xx';

        const payload = {
            nick,
            saveKey: this.saveKey || null,
            version: GAME_VERSION,
            adblockDisabled: false,
            userData: s.user,
            startBonus: false,
            partyInvitesEnabled: false,
            startCharacter: 0,
            buyStartCharacter: false
        };

        if (mode !== undefined) payload.mode = mode;

        console.log(`[GAME-JOIN] ${this.session.username} nick="${nick}" saveKey=${this.saveKey || 'null'} mode=${mode === undefined ? 'none' : mode}`);
        this.sock.emit('game:join', payload);
    }

    async _handleSocketChallenge(e) {
        if (this.disposed || this.banned) return;
        console.log(`[SIO-CHAL-FULL] ${this.session.username} ${JSON.stringify(e)}`);

        if (!this.sock || !this.sock.namespaceConnected) return;

        if (this.phase === 'ready' || this.phase === 'failed') {
            console.log(`[SIO-CHAL-SKIP] ${this.session.username} phase=${this.phase} — ignoring challenge`);
            return;
        }

        const forceWeb = e && e.forceWeb === true;
        if (this.phase !== 'challenge' && (this.phase !== 'transfer' || !forceWeb)) {
            console.log(`[SIO-CHAL-SKIP] ${this.session.username} phase=${this.phase} — ignoring challenge`);
            return;
        }

        this._abortAuth('new challenge');
        if (this.challengeDeadline) { clearTimeout(this.challengeDeadline); this.challengeDeadline = null; }
        this.phase = 'web';

        const myFlowId = this.authFlowId;
        const mySock = this.sock;
        const abortCtrl = new AbortController();
        this.authAbort = abortCtrl;
        const signal = abortCtrl.signal;

        const isStale = () => this.authFlowId !== myFlowId || this.sock !== mySock || signal.aborted;

        this.challengeDeadline = setTimeout(() => {
            if (this.phase === 'web' || this.phase === 'ticket') {
                console.log(`[SIO-AUTHTIMEOUT] ${this.session.username} auth timed out`);
                this.phase = 'failed';
                this._abortAuth('timeout');
                try { this.sock?.close?.('auth timeout'); } catch {}
            }
        }, 120000);

        const { challenge, signature } = e || {};
        if (!challenge || !signature) {
            console.log(`[SIO-CHAL] ${this.session.username} missing fields challenge=${!!challenge} signature=${!!signature}`);
            this.phase = 'failed';
            try { this.sock?.close?.('bad challenge'); } catch {}
            return;
        }

        console.log(`[SIO-CHAL-RCVD] ${this.session.username} chalLen=${challenge.length} sigLen=${signature.length} flow=${myFlowId}`);

        if (!this.session.privKey) {
            console.log(`[SIO-CHAL] ${this.session.username} no privKey on session — cannot sign`);
            this.phase = 'failed';
            try { this.sock?.close?.('no privkey'); } catch {}
            return;
        }

        try {
            const proof = signSocketChallenge(this.session.privKey, challenge);
            console.log(`[SIO-PROOF] ${this.session.username} proof len=${proof.length} flow=${myFlowId}`);

            if (isStale()) {
                console.log(`[SIO-STALE] ${this.session.username} stale before POST (flow ${myFlowId})`);
                return;
            }

            const ticket = await authorizeSocket(this.proxy, this.session.cookies, {
                challenge,
                signature,
                proof,
                turnstilePass: this.session.turnstilePass || null
            }, isStale, signal);

            if (ticket === null || isStale()) {
                console.log(`[SIO-STALE] ${this.session.username} auth aborted (stale flow ${myFlowId})`);
                return;
            }

            if (this.disposed || this.banned) return;
            if (!this.sock || !this.sock.namespaceConnected) return;

            console.log(`[SIO-TICKET] ${this.session.username} ok len=${ticket.length} tkt=${ticket.slice(0, 25)}… flow=${myFlowId}`);
            this.phase = 'ticket';
            console.log(`[SIO-AUTH-EMIT] ${this.session.username} emitting socket:authorize (flow ${myFlowId})`);
            this.sock.emit('socket:authorize', { ticket, proof });
        } catch (err) {
            if (isStale() || (err && err.name === 'AbortError')) {
                console.log(`[SIO-STALE] ${this.session.username} stale/aborted error suppressed (flow ${myFlowId}): ${String(err && err.message || '').slice(0, 60)}`);
                return;
            }
            const msg = String(err.message || '');
            console.log(`[SIO-AUTHFAIL] ${this.session.username} ${msg.slice(0, 160)}`);

            if (this.lockedProxy && this.onProxyDead && DEAD_PROXY_RE.test(msg)) {
                this._swapProxy('authfail');
            }

            this.phase = 'failed';
            try { this.sock?.close?.('auth fail'); } catch {}
        }
    }

    _handleSocketAuthorized(e) {
        if (this.disposed || this.banned) return;
        if (!this.sock || !this.sock.namespaceConnected) return;
        if (!['challenge', 'transfer', 'web', 'ticket'].includes(this.phase)) return;

        this._abortAuth('authorized');
        if (this.challengeDeadline) { clearTimeout(this.challengeDeadline); this.challengeDeadline = null; }

        this.phase = 'ready';
        this.status = 'online';
        this.reconnectAttempts = 0;
        console.log(`[SIO-AUTHORIZED] ${this.session.username} server=${this.server.name} flow=${this.authFlowId}`);

        this.subscribeEvents();
        setTimeout(() => this.sendGameJoin(), 50);

        this.afkHandle = startAntiAfk(this);
        this.yieldHandle = startYieldLoop(this);
        this.startAliveLoop();
    }

    handleGameEvent(name, args) {
        const sname = String(name).toLowerCase();

        if (sname === 'socket:challenge') {
            this._handleSocketChallenge(args && args[0] ? args[0] : {}).catch(e => {
                console.log(`[SIO-CHAL-ERR] ${this.session.username} ${e.message}`);
            });
            return;
        }

        if (sname === 'socket:authorized') {
            this._handleSocketAuthorized(args && args[0] ? args[0] : {});
            return;
        }

        if (sname === 'socket:autherror') {
            const data = args && args[0] ? args[0] : {};
            console.log(`[SIO-AUTHERR-FULL] ${this.session.username} ${JSON.stringify(data)}`);
            const code = data && data.code ? String(data.code) : '';
            console.log(`[SIO-AUTHERR] ${this.session.username} code=${code} flow=${this.authFlowId}`);

            if (this.phase === 'ready') {
                console.log(`[SIO-AUTHERR-IGNORED] ${this.session.username} phase=ready — ignoring authError`);
                return;
            }

            this._abortAuth('authError');
            this.phase = 'failed';
            try { this.sock?.close?.('auth error'); } catch {}
            return;
        }

        if (sname === 'game:joined') {
            const data = args && args[0] ? args[0] : {};
            if (data.saveKey) {
                this.saveKey = data.saveKey;
                if (this.onSaveKey) { try { this.onSaveKey(data.saveKey); } catch {} }
            }
            this.serverName = data.serverName || this.serverName;
            this.gameJoined = true;
            this.dead = false;
            console.log(`[GAME-JOINED] ${this.session.username} saveKey=${this.saveKey} server=${data.serverName}`);
            return;
        }

        if (sname === 'game:dead') {
            if (this.banned || this.disposed) return;
            const data = args && args[0] ? args[0] : {};
            console.log(`[GAME-DEAD] ${this.session.username} killer=${data.killer} exp=${data.newExperience}`);
            this.dead = true;
            this.gameJoined = false;
            if (this.respawnTimer) clearTimeout(this.respawnTimer);
            const delay = 1500 + Math.random() * 1500;
            this.respawnTimer = setTimeout(() => {
                if (this.banned || this.disposed) return;
                console.log(`[RESPAWN] ${this.session.username} sending game:join mode=0`);
                this.dead = false;
                this.sendGameJoin(0);
            }, delay);
            return;
        }

        if (name === 1 || sname === '1') return;
        if (name === 13 || sname === '13') return;

        if (sname.includes('kick')) {
            const msg = args && args[0] && args[0].msg ? args[0].msg : '';
            console.log(`[KICKED] ${this.session.username} ${msg}`);

            if (/ban/i.test(msg)) {
                this.banned = true;
                this.disposed = true;
                this.cleanupTimers();
                if (this.respawnTimer) { clearTimeout(this.respawnTimer); this.respawnTimer = null; }
                console.log(`[BANNED] ${this.session.username} detected banned, stopping worker`);
                if (this.onBanned) { try { this.onBanned(this); } catch {} }
                try { this.sock?.close?.('banned'); } catch {}
            }
            return;
        }

        if (sname.includes('savekey')) return;
    }

    sendGameEvent(name, ...args) {
        if (!this.sock || !this.sock.namespaceConnected || this.banned) return false;
        return this.sock.emit(name, ...args);
    }

    cleanupTimers() {
        if (this.afkHandle)   { this.afkHandle.clear();   this.afkHandle = null;   }
        if (this.yieldHandle) { this.yieldHandle.clear(); this.yieldHandle = null; }
        this.stopAliveLoop();
    }

    dispose() {
        this.disposed = true;
        this._abortAuth('dispose');
        if (this.challengeDeadline) { clearTimeout(this.challengeDeadline); this.challengeDeadline = null; }
        this.cleanupTimers();
        if (this.respawnTimer) { clearTimeout(this.respawnTimer); this.respawnTimer = null; }
        if (this.sock) { this.sock.close('bye'); this.sock = null; }
        this.status = 'disposed';
    }
}