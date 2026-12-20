import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpProxyAgent } from 'http-proxy-agent';

export function buildAgent(proxy) {
    if (!proxy) return undefined;

    let p = String(proxy).trim();
    if (!p) return undefined;

    if (p.startsWith('socks')) {
        return new SocksProxyAgent(p, { rejectUnauthorized: false });
    }

    if (p.startsWith('https://')) {
        p = 'http://' + p.slice('https://'.length);
    }

    return new HttpProxyAgent(p, { rejectUnauthorized: false });
}