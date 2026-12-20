import crypto from 'crypto';

// per-account ECDSA P-256 keypair for socket auth
// privKey: PKCS8 DER base64 (string), stored on the account
// socketPublicKey: SPKI DER base64url, sent on userData + echoed in WS query
// proof: ECDSA-P256-SHA256(privKey, "socket:proof:v1:" + challenge) -> 64-byte r||s, b64url

const PROOF_PREFIX = 'socket:proof:v1:';

function b64url(buf) {
    return Buffer.from(buf).toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
}

export function generateKeypair() {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
        namedCurve: 'prime256v1'
    });
    const privDer = privateKey.export({ type: 'pkcs8', format: 'der' });
    const pubDer  = publicKey.export({ type: 'spki',  format: 'der' });
    return {
        privKey: privDer.toString('base64'),
        socketPublicKey: b64url(pubDer)
    };
}

export function loadKeypair(record) {
    if (record && record.privKey && record.socketPublicKey) {
        return { privKey: record.privKey, socketPublicKey: record.socketPublicKey };
    }
    return null;
}

export function ensureKeypair(record) {
    const existing = loadKeypair(record);
    if (existing) return existing;
    const fresh = generateKeypair();
    if (record) {
        record.privKey = fresh.privKey;
        record.socketPublicKey = fresh.socketPublicKey;
    }
    return fresh;
}

// matches browser crypto.subtle.sign ECDSA/SHA-256 -> 64-byte ieee-p1363
export function signSocketChallenge(privKeyB64, challenge) {
    if (!privKeyB64) throw new Error('signSocketChallenge: missing privKey');
    if (!challenge)  throw new Error('signSocketChallenge: missing challenge');
    const privDer = Buffer.from(privKeyB64, 'base64');
    const keyObj  = crypto.createPrivateKey({ key: privDer, format: 'der', type: 'pkcs8' });
    const msg     = Buffer.from(PROOF_PREFIX + challenge, 'utf8');
    const sig     = crypto.sign('sha256', msg, {
        key: keyObj,
        dsaEncoding: 'ieee-p1363'
    });
    if (sig.length !== 64) throw new Error(`unexpected sig length ${sig.length}`);
    return b64url(sig);
}