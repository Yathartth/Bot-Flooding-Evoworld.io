import https from 'https';

const req = https.request({
    hostname: '51.75.112.168',
    port: 443,
    path: '/api/userData.php',
    method: 'POST',
    rejectUnauthorized: false, // origin cert is for Cloudflare SNI
    headers: {
        'Host': 'evoworld.io',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
        'Accept': 'application/json, text/javascript, */*; q=0.01',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'Content-Length': '0',
        'X-Requested-With': 'XMLHttpRequest',
        'Origin': 'https://evoworld.io',
        'Referer': 'https://evoworld.io/'
    }
}, res => {
    let b = '';
    res.on('data', d => b += d);
    res.on('end', () => console.log(res.statusCode, res.headers['content-type'], b.slice(0, 200)));
});
req.on('error', e => console.log('ERR', e.message));
req.end();