import WebSocket from 'ws';

// engine.io v3 + socket.io v2. browser sends "2" every pingInterval, server answers "3"
const DEBUG_WIRE = false; // log raw frames when the handshake gets weird

export class EngineIOClient {
    constructor(wsUrl, opts = {}) {
        this.wsUrl = wsUrl;
        this.headers = opts.headers || {};
        this.agent = opts.agent;
        this.timeoutMs = opts.timeoutMs || 8000;

        this.ws = null;
        this.sid = null;
        this.pingInterval = 1000;
        this.pingTimeout = 125000;
        this.connected = false;
        this.namespaceConnected = false;
        this.listeners = new Map();
        this.closed = false;

        this.pingTimer = null;
        this.lastPongAt = 0;
        this.pingsSent = 0;
    }

    on(event, cb) {
        if (!this.listeners.has(event)) this.listeners.set(event, []);
        this.listeners.get(event).push(cb);
        return this;
    }

    emitLocal(event, ...args) {
        const cbs = this.listeners.get(event);
        if (!cbs) return;
        for (const cb of cbs) {
            try { cb(...args); }
            catch (e) { console.error(`[EIO] listener error ${event}: ${e.message}`); }
        }
    }

    connect() {
        this.ws = new WebSocket(this.wsUrl, {
            headers: this.headers,
            agent: this.agent,
            handshakeTimeout: this.timeoutMs,
            perMessageDeflate: false,
            rejectUnauthorized: false
        });

        this.ws.on('open', () => this.emitLocal('ws_open'));
        this.ws.on('message', (data) => this.handleMessage(data));

        this.ws.on('close', (code, reason) => {
            this.stopPing();
            this.connected = false;
            this.namespaceConnected = false;
            this.emitLocal('close', code, reason ? reason.toString() : '');
        });

        this.ws.on('error', (err) => this.emitLocal('error', err));

        this.ws.on('unexpected-response', (req, res) => {
            let body = '';
            res.on('data', d => { body += d.toString(); });
            res.on('end', () => {
                this.emitLocal('unexpected_response', res.statusCode, res.headers, body);
            });
        });
    }

    startPing() {
        this.stopPing();
        const interval = Math.max(500, this.pingInterval || 1000);
        this.pingTimer = setInterval(() => {
            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
            this.pingsSent++;
            this.send('2');
        }, interval);
    }

    stopPing() {
        if (this.pingTimer) {
            clearInterval(this.pingTimer);
            this.pingTimer = null;
        }
    }

    handleMessage(raw) {
        const str = typeof raw === 'string' ? raw : raw.toString('utf8');
        if (!str.length) return;
        if (DEBUG_WIRE) console.error(`[EIO<-] ${str.slice(0, 200)}`);
        const first = str[0];

        // eio open -> carries sid + ping settings
        if (first === '0') {
            let info = {};
            try { info = JSON.parse(str.slice(1)); } catch {}
            this.sid = info.sid || null;
            this.pingInterval = info.pingInterval || 1000;
            this.pingTimeout = info.pingTimeout || 125000;
            this.lastPongAt = Date.now();
            this.emitLocal('handshake', info);

            this.send('40'); // socket.io v2 ns connect, no auth payload
            this.startPing();
            return;
        }

        // server-initiated ping (rare in eio3)
        if (first === '2') {
            this.send('3');
            this.emitLocal('ping', str.slice(1));
            return;
        }

        // pong
        if (first === '3') {
            this.lastPongAt = Date.now();
            this.emitLocal('pong', str.slice(1));
            return;
        }

        // ns connected
        if (str.startsWith('40')) {
            this.connected = true;
            this.namespaceConnected = true;
            this.emitLocal('connect', str.length > 2 ? str.slice(2) : null);
            return;
        }

        // ns disconnect
        if (str.startsWith('41')) {
            this.connected = false;
            this.namespaceConnected = false;
            this.emitLocal('disconnect', str.slice(2));
            return;
        }

        // event
        if (str.startsWith('42')) {
            let arr = null;
            try { arr = JSON.parse(str.slice(2)); } catch {}
            if (Array.isArray(arr) && arr.length) {
                const [name, ...args] = arr;
                this.emitLocal('event', name, ...args);
            } else {
                this.emitLocal('event_raw', str.slice(2));
            }
            return;
        }

        // ack
        if (str.startsWith('43')) {
            this.emitLocal('ack', str.slice(2));
            return;
        }

        // error packet
        if (str.startsWith('44')) {
            this.emitLocal('error_packet', str.slice(2));
            return;
        }

        this.emitLocal('raw', str);
    }

    send(pkt) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
        try { this.ws.send(pkt); return true; }
        catch { return false; }
    }

    emit(event, ...args) {
        if (!this.namespaceConnected) return false;
        return this.send('42' + JSON.stringify([event, ...args]));
    }

    close(reason = 'bye') {
        this.closed = true;
        this.stopPing();
        if (!this.ws) return;
        try {
            if (this.namespaceConnected) this.send('41');
            this.ws.close(1000, reason);
        } catch {}
        this.ws = null;
        this.connected = false;
        this.namespaceConnected = false;
    }
}