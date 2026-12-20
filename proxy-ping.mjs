import axios from 'axios';
import WebSocket from 'ws';
import { buildAgent } from './agents.mjs';
import { loadProxies, writeProxyLines } from './proxies.mjs';

const HTTPS_TEST = 'https://evoworld.io/';
const WS_TEST = 'wss://148-113-47-158.evoworld.io:31850/socket.io/?EIO=3&transport=websocket';
const TIMEOUT_MS = 8000;
const CONCURRENCY = 50;

async function pingHttps(proxy) {
    const agent = buildAgent(proxy);
    const res = await axios.get(HTTPS_TEST, {
        httpAgent: agent,
        httpsAgent: agent,
        timeout: TIMEOUT_MS,
        validateStatus: () => true,
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml'
        }
    });
    if (res.status >= 500) throw new Error(`https ${res.status}`);
    return res.status;
}

function pingWsPort(proxy) {
    return new Promise((resolve, reject) => {
        const agent = buildAgent(proxy);
        let done = false;
        const finish = (err) => {
            if (done) return;
            done = true;
            try { ws.close(); } catch {}
            if (err) reject(err);
            else resolve();
        };

        let ws;
        try {
            ws = new WebSocket(WS_TEST, {
                agent,
                headers: {
                    'Origin': 'https://evoworld.io',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36'
                },
                handshakeTimeout: TIMEOUT_MS,
                perMessageDeflate: false,
                rejectUnauthorized: false
            });
        } catch (e) {
            return reject(e);
        }

        ws.on('open', () => finish());
        ws.on('message', () => finish());
        ws.on('unexpected-response', () => finish()); // 403/etc still proves port is reachable
        ws.on('error', (err) => finish(err));
        ws.on('close', () => finish(new Error('closed')));

        setTimeout(() => finish(new Error('timeout')), TIMEOUT_MS + 2000);
    });
}

async function testOne(proxy) {
    const start = Date.now();
    try {
        const httpsStatus = await pingHttps(proxy);
        await pingWsPort(proxy);
        return { proxy, ok: true, ms: Date.now() - start, status: httpsStatus };
    } catch (e) {
        return { proxy, ok: false, ms: Date.now() - start, reason: e.code || e.message };
    }
}

async function run() {
    const list = loadProxies(false);   // always reads data/proxies.txt
    if (!list.length) {
        console.error('[PING] no proxies in data/proxies.txt');
        process.exit(1);
    }
    console.log(`[PING] testing ${list.length} unique proxies (HTTPS + game port), concurrency ${CONCURRENCY}, timeout ${TIMEOUT_MS}ms`);

    const alive = [];
    const dead = [];

    for (let i = 0; i < list.length; i += CONCURRENCY) {
        const batch = list.slice(i, i + CONCURRENCY);
        const results = await Promise.all(batch.map(testOne));

        for (const r of results) {
            if (r.ok) {
                alive.push(r);
                console.log(`[OK] ${String(r.ms).padStart(6)}ms  https=${r.status}  ${r.proxy}`);
            } else {
                dead.push(r);
                console.log(`[--] FAIL  ${String(r.reason).padEnd(28)} ${r.proxy}`);
            }
        }
    }

    alive.sort((a, b) => a.ms - b.ms);

    writeProxyLines('proxies_alive.txt', alive.map(r => r.proxy));
    writeProxyLines('proxies_dead.txt', dead.map(r => r.proxy));

    console.log(`\n[PING] done. alive=${alive.length} dead=${dead.length}`);
    console.log('[PING] alive list saved to data/proxies_alive.txt');
    console.log('[PING] dead list saved to data/proxies_dead.txt');
}

run().catch(err => {
    console.error('[PING] fatal:', err);
    process.exit(1);
});