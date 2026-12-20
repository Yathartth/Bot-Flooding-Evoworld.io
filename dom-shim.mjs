const USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36'
];

export function getBrowserHeaders(extra = {}, uaOverride = null) {
    const ua = uaOverride || process.env.FORCE_UA || USER_AGENTS[0];

    const headers = {
        'User-Agent': ua,
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Referer': 'https://evoworld.io/',
        'Connection': 'keep-alive',
        'Sec-Ch-Ua': '"Google Chrome";v="159", "Not(A:Brand";v="8", "Chromium";v="159"',
        'Sec-Ch-Ua-Mobile': '?0',
        'Sec-Ch-Ua-Platform': '"Windows"',
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Gpc': '1',
        ...extra
    };

    return headers;
}