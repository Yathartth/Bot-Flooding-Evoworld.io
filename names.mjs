const prefixes = [
    'sof', 'efst', 'wefst', 'fafcon', 'bright', 'under', 'intfr', 'ofer', 'oft', 'ua',
    'nofth', 'softh', 'ffe1', 'nck1', 'mi1d', 'sub', 'pre', 'tfans'
];

const middles = [
    'cres1t', 'winf', 'for54d', 'r54e', 'va54l', 'ke54lp', 'gla54d', 'brf54k', 's54rd', 'st54g',
    'willo111w', 'rige5', 'so54ne', 'fie4ld', 'w54ter', 'le54f', 'b54fom', 'st54', 'fi54e', 'fr54st'
];

const suffixes = [
    'path', 'ly', 'ness', 'ing', 'town', 'er', 'ma5k', 'p1t', 'sihf', 'aa',
    'v5w', 'b5', 'r', 'tr0l', '5pe9', 'ghe', 'mgg', 'w54a', 'd54aa', '54t'
];

const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
const usedNames = new Set();
const MAX_USERNAME_LEN = 10;

function randomChars(n = 3) {
    let s = '';
    for (let i = 0; i < n; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return s;
}

export function generateName() {
    for (let attempt = 0; attempt < 500; attempt++) {
        const p = prefixes[Math.floor(Math.random() * prefixes.length)];
        const m = middles[Math.floor(Math.random() * middles.length)];
        const s = suffixes[Math.floor(Math.random() * suffixes.length)];

        const roll = Math.random();
        let name;

        if (roll < 0.45) {
            // prefix + suffix + 2 random chars (e.g. westpath7k)
            const base = `${p}${s}`;
            const room = MAX_USERNAME_LEN - base.length;
            if (room < 2) continue;
            name = base + randomChars(2);
        } else if (roll < 0.7) {
            // prefix + 4 random chars (e.g. east9x2k)
            const room = MAX_USERNAME_LEN - p.length;
            if (room < 4) continue;
            name = p + randomChars(4);
        } else if (roll < 0.9) {
            // prefix + middle + 2 random chars
            const base = `${p}${m}`;
            const room = MAX_USERNAME_LEN - base.length;
            if (room < 2) continue;
            name = base + randomChars(2);
        } else {
            // prefix + 5-digit number (e.g. falcon48291)
            name = `${p}${Math.floor(Math.random() * 99999)}`;
        }

        if (name.length < 4 || name.length > MAX_USERNAME_LEN) continue;
        if (usedNames.has(name)) continue;

        usedNames.add(name);
        return name;
    }

    // last resort — timestamp + random
    const fallback = (`b${Date.now().toString(36).slice(-4)}${randomChars(2)}`).slice(0, MAX_USERNAME_LEN);
    usedNames.add(fallback);
    return fallback;
}

// Totally random email — 8–14 random lowercase letters/digits + random domain
export function generateEmail(username) {
    const len = 8 + Math.floor(Math.random() * 7);
    let local = '';
    for (let i = 0; i < len; i++) local += chars[Math.floor(Math.random() * chars.length)];

    const domains = ['gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'protonmail.com', 'mail.com', 'icloud.com'];
    const domain = domains[Math.floor(Math.random() * domains.length)];

    return `${local}@${domain}`;
}

export function resetUsedNames() {
    usedNames.clear();
}

export function markUsed(name) {
    if (name) usedNames.add(name);
}