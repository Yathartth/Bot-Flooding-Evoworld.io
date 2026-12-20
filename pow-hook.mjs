import { solvePoW } from './pow-solver.mjs';

// patches client.request so a mid-session PoW challenge gets solved automatically
export function hookPoW(client, options = {}) {
    const { onSolved = null } = options;

    if (!client || typeof client.request !== 'function') {
        throw new Error('hookPoW: client with request() required');
    }

    return async function handleChallenge(challengeData) {
        const { challenge, difficulty = 4 } = challengeData || {};
        if (!challenge) throw new Error('hookPoW: missing challenge');

        const started = Date.now();
        const { nonce, hash } = solvePoW(challenge, difficulty);
        const elapsed = Date.now() - started;

        const solution = { nonce, hash, elapsed };
        if (onSolved) onSolved(solution);
        return solution;
    };
}

export function attachPoWInterceptor(client) {
    const originalRequest = client.request.bind(client);
    client.request = async function patchedRequest(config) {
        const res = await originalRequest(config);
        if (res && res.data && res.data.challenge && res.data.difficulty !== undefined) {
            const solver = hookPoW(client);
            const solution = await solver({
                challenge: res.data.challenge,
                difficulty: res.data.difficulty
            });
            res.powSolution = solution;
        }
        return res;
    };
    return client;
}