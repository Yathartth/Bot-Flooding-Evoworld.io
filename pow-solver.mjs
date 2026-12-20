import crypto from 'crypto';

export function solvePoW(challenge, difficulty = 4, maxIterations = 20_000_000) {
    const target = '0'.repeat(difficulty);
    let nonce = 0;

    while (nonce < maxIterations) {
        const hash = crypto.createHash('sha256').update(`${challenge}${nonce}`).digest('hex');
        if (hash.startsWith(target)) {
            return { nonce, hash };
        }
        nonce++;
    }
    throw new Error(`PoW not solved within ${maxIterations} iterations`);
}

export function verifyPoW(challenge, nonce, difficulty = 4) {
    const hash = crypto.createHash('sha256').update(`${challenge}${nonce}`).digest('hex');
    return hash.startsWith('0'.repeat(difficulty));
}

export function solvePoWAsync(challenge, difficulty = 4) {
    return new Promise((resolve, reject) => {
        setImmediate(() => {
            try {
                resolve(solvePoW(challenge, difficulty));
            } catch (e) {
                reject(e);
            }
        });
    });
}