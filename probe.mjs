import { createSession } from './http-session.mjs';

async function main() {
    try {
        const session = await createSession(null);
        console.log(`[PROBE] OK username=${session.username} id=${session.userId} cookies=${session.cookies ? 'yes' : 'no'}`);
        console.log(`[PROBE] challenge=${session.powSolution ? session.powSolution.nonce : 'none'}`);
        console.log(`[PROBE] servers=${session.servers.length}`);
    } catch (e) {
        console.error(`[PROBE] fatal: ${e.message}`);
    }
}

main();