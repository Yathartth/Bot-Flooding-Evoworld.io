import fs from 'fs';
import path from 'path';

const DATA_DIR = path.resolve('./data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

export function loadStore(name) {
    const file = path.join(DATA_DIR, `${name}.json`);
    if (!fs.existsSync(file)) return null;
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
}

export function saveStore(name, data) {
    const file = path.join(DATA_DIR, `${name}.json`);
    fs.writeFileSync(file, JSON.stringify(data, null, 4));
}

export function appendStore(name, item) {
    const existing = loadStore(name) || [];
    existing.push(item);
    saveStore(name, existing);
    return existing;
}

export { DATA_DIR };