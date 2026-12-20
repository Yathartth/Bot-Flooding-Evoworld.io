import fs from 'fs';
import { solveTurnstileToken } from './cf-solver.mjs';
import { createSession } from './http-session.mjs';
import { generateName, generateEmail } from './names.mjs';

const args = process.argv.slice(2);
const DEFAULT_ACTION = 'user_data';

function argVal(flag) {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

let proxy = null;

if (!args.includes('--direct')) {
    const cliProxy = argVal('--proxy');
    if (cliProxy && !cliProxy.startsWith('--')) {
        proxy = cliProxy;
    } else if (fs.existsSync('data/proxies_alive.txt')) {
        const lines = fs.readFileSync('data/proxies_alive.txt', 'utf8')
            .split(/\r?\n/)
            .map(s => s.trim())
            .filter(s => s && !s.startsWith('#'));
        proxy = lines[0] || null;
    }
}

console.log(`[TEST] mode=${proxy ? 'proxy' : 'direct'} proxy=${proxy || '(none)'} PEAK_API_KEY=${process.env.PEAK_API_KEY ? 'set' : 'not set'} PEAK_TASK_TYPE=${process.env.PEAK_TASK_TYPE || 'default'} PEAK_DISABLE=${process.env.PEAK_DISABLE || 'no'}`);

if (args.includes('--token-only')) {
    try {
        const action = args.includes('--action') ? argVal('--action') : DEFAULT_ACTION;
        const token = await solveTurnstileToken(proxy, action);
        console.log('[TEST] token len=', token.length, token.slice(0, 30) + '...');
    } catch (e) {
        console.error('[TEST] token solve failed:', e.message);
    }
    process.exit(0);
}

try {
    const user = generateName();
    const email = generateEmail(user);
    const session = await createSession(proxy, user, email);
    console.log('[TEST] OK registered:', session.username, session.userId, 'cookies=', !!session.cookies, 'turnstilePass=', !!session.turnstilePass);
} catch (e) {
    console.error('[TEST] register failed:', e.message);
}