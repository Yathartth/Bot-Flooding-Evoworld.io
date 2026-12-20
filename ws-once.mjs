import WebSocket from 'ws';
import { createSession } from './http-session.mjs';
import { generateName, generateEmail } from './names.mjs';

const URL = 'wss://148-113-47-158.evoworld.io:31850/socket.io/?EIO=4&transport=websocket';
const SESSION_TIMEOUT_MS = 45000;

const username = generateName();
const email = generateEmail(username);

console.log(`[ONCE] registering ${username} / ${email}`);
const session = await createSession(null, username, email);
console.log(`[ONCE] session userId=${session.userId} cookies=${session.cookies ? 'yes' : 'no'}`);

const headers = {
    'Origin': 'https://evoworld.io',
    'Referer': 'https://evoworld.io/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36',
    'Accept-Language': 'en-US,en;q=0.9',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache',
    'Cookie': session.cookies || ''
};

console.log(`[ONCE] connecting ${URL}`);
console.log(`[ONCE] cookie header length=${headers.Cookie.length}`);

const ws = new WebSocket(URL, {
    headers,
    handshakeTimeout: 30000,
    perMessageDeflate: false,
    rejectUnauthorized: false
});

let sentConnect = false;

ws.on('open', () => {
    console.log('[ONCE] OPEN');
});

ws.on('upgrade', (res) => {
    console.log(`[ONCE] UPGRADE status=${res.statusCode} headers=${JSON.stringify(res.headers)}`);
});

ws.on('unexpected-response', (req, res) => {
    let body = '';
    res.on('data', d => body += d.toString());
    res.on('end', () => {
        console.log(`[ONCE] UNEXPECTED status=${res.statusCode} headers=${JSON.stringify(res.headers)} body=${body.slice(0, 300)}`);
    });
});

ws.on('message', (raw) => {
    const str = typeof raw === 'string' ? raw : raw.toString('utf8');
    console.log(`[ONCE] MSG len=${str.length} ${str.slice(0, 300)}`);

    if (!sentConnect && str[0] === '0') {
        sentConnect = true;
        console.log('[ONCE] sending 40');
        ws.send('40');
        return;
    }

    if (str[0] === '2') {
        console.log('[ONCE] ping -> sending 3');
        ws.send('3');
        return;
    }

    if (str.startsWith('40')) {
        console.log('[ONCE] namespace connected');
        return;
    }

    if (str.startsWith('42')) {
        console.log(`[ONCE] event ${str.slice(2)}`);
        return;
    }

    if (str.startsWith('44')) {
        console.log(`[ONCE] error packet ${str.slice(2)}`);
        return;
    }
});

ws.on('error', (e) => {
    console.log(`[ONCE] ERR ${e.message}`);
});

ws.on('close', (c, r) => {
    console.log(`[ONCE] CLOSE code=${c} reason=${r?.toString() || ''}`);
    process.exit(0);
});

setTimeout(() => {
    console.log('[ONCE] 45s timeout, closing');
    try { ws.close(); } catch {}
    process.exit(0);
}, SESSION_TIMEOUT_MS);