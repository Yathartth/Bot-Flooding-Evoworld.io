import express from 'express';
import path from 'path';
import { loadStore } from './store.mjs';

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.resolve('./web')));

app.get('/api/stats', (req, res) => {
    const accounts = loadStore('accounts') || [];
    const proxiesAlive = loadStore('proxies_alive') || [];
    const proxiesDead = loadStore('proxies_dead') || [];

    res.json({
        totalAccounts: accounts.length,
        activeProxies: proxiesAlive.length,
        deadProxies: proxiesDead.length,
        accounts
    });
});

app.get('/api/accounts', (req, res) => {
    res.json(loadStore('accounts') || []);
});

app.listen(PORT, () => {
    console.log(`[DASHBOARD] http://localhost:${PORT}`);
});