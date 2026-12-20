evoworld-fleet
==============

Fleet manager for evoworld.io. Spins up accounts, keeps them connected through
rotating proxies, and keeps them active in-game. Guest or registered mode,
shardable, resumable.

Built for tinkering with the socket/auth flow. Plain Node ESM plus one Python
proxy checker.

---

REQUIREMENTS
------------

- Node 18+ (native fetch, top-level await)
- Python 3.11+ for the proxy checker
- npm install

SETUP
-----

    npm install

Drop these in data/ before running:

- proxies.json   - one proxy per line or a JSON array. Formats accepted:
                  socks5://u:p@ip:port, http://ip:port, ip:port:user:pass,
                  ip:port (bare defaults to socks5)
- peak_keys.txt  - your peak.fo API keys, one pk_... per line (or set
                  PEAK_API_KEYS env)

Optional:

- data/resetter.txt - login/password pairs for the guest slot resetter,
                     one per line, "login:password"

PROXY PIPELINE
--------------

Filter the list down to alive proxies first:

    python ping.py

Reads data/proxies.json, writes data/proxies_alive.json and
data/proxies_dead.json. Asyncio-based, splits across processes, ~1-2s for a
couple thousand proxies. -c 4000 bumps concurrency, --timeout 900 tightens
the per-proxy budget.

RUNNING THE FLEET
-----------------

Basic: 400 accounts, 20 concurrency, fixed server

    npm start

MODES
-----

Registered (default) - creates new accounts, stores username + password +
cookies in data/accounts.json. Resumable across restarts.

Guest - spawns guest sessions, one per proxy by default. --guest-reset-always
or --proxy_acc > 1 requires a resetter account that logs in/out to free the
guest slot per proxy.

FLAGS
-----

    --proxy                    force proxy mode (default)
    --direct                   no proxies (mostly for testing)
    --guest                    spawn guests instead of registered accounts
    --guest-reset-always       reset the guest slot every time, even for slot 1
    --no-register              reconnect to saved accounts only, don't spawn new
    --list-servers             print the server table and exit
    --server "South Asia 1"    pin to a specific server by name
    --mode fixed|auto          server selection mode
    --store NAME               use data/NAME.json as the account store
    --accounts N               target account count (default 400)
    --proxy_acc N              max accounts per proxy (multi-slot mode)
    --concurrency N            reconnect concurrency (default 20)
    --reg-concurrency N        registration concurrency (default 3)

EXAMPLES
--------

    # 400 accounts on South Asia 1
    node fleet.mjs --server "South Asia 1"

    # guest flood, 5 slots per proxy
    node fleet.mjs --guest --proxy_acc 5 --accounts 1000

    # reconnect to whatever's saved, don't register
    node fleet.mjs --no-register --concurrency 40

Ctrl+C saves the store and disposes all workers cleanly.

HOW IT WORKS
------------

    fleet.mjs
      |- loads saved accounts from data/<store>.json
      |- phase A: reconnect as many as possible (resume or login)
      |- phase B: register/spawn until target count
            |
            v
      AccountWorker (account-worker.mjs)
        |- connects socket.io (EIO v3) through proxy
        |- handles socket:challenge -> signs proof -> POSTs auth
        |- subscribeEvents, then game:join
        |- afk.mjs   - keeps the player looking alive
        |- yield.mjs - fires the attack event on a timer
        |- reconnects on close, swaps proxies on dead proxy errors
            |
            v
      EngineIOClient (socketio.mjs)
        |- raw ws wrapper for engine.io v3
        |- handshake, ping/pong, namespace connect
        |- emits "event" for socket.io 42 packets

AUTH FLOW
---------

1. Session created (http-session.mjs) - userData request, turnstile solved
   via peak, PoW solved, keypair generated
2. Socket opens, server sends socket:challenge with a nonce
3. Worker signs "socket:proof:v1:<challenge>" with the account's ECDSA
   P-256 key
4. POSTs to authorizeSocket endpoint with challenge + signature + proof
5. Server issues a ticket -> emitted via socket:authorize
6. Server replies socket:authorized -> worker subscribes and joins the game

If a session drops mid-auth, the flow id increments and any in-flight POST
is aborted. No race leaks.

PROXY HANDLING
--------------

- Every worker gets a proxy slot. --proxy_acc N raises the ceiling per proxy
- On a dead proxy (timeouts, socks rejections, TLS fails), the worker calls
  onProxyDead; fleet marks it dead for 5 min and reassigns the worker to a
  fresh slot
- lockedProxy mode means the worker can't rotate on its own - the fleet owns
  reassignment
- Proxies are reloaded every 60s so additions to proxies_alive.txt pick up
  live

GUEST RESET
-----------

Guests get one slot per proxy per account. For more than that on the same
proxy, the fleet logs in with a resetter account, does a resetGuestSlot
call, then spawns the new guest. Resetter accounts come from
data/resetter.txt or GUEST_RESET_LOGIN / GUEST_RESET_PASSWORD env vars.

FILE MAP
--------

    fleet.mjs            main entry. arg parsing, proxy pool, phase A/B,
                         spawn/reconnect
    account-worker.mjs   per-account lifecycle. socket, auth, game events,
                         reconnect
    socketio.mjs         engine.io v3 / socket.io v2 client
    socket-auth.mjs      ECDSA P-256 keypair gen + proof signing
    http-session.mjs     session create/resume/login/resetGuestSlot
    cf-solver.mjs        peak.fo turnstile / cf_clearance solver with key
                         rotation
    pow-solver.mjs       sha256 PoW solver
    pow-hook.mjs         interceptor that solves PoW challenges mid-request
    afk.mjs              simulates browser input (direction, boost, heartbeat)
    yield.mjs            periodic attack-event spam
    agents.mjs           socks5 / http proxy agent builder
    proxies.mjs          proxy list loader + normalizer
    store.mjs            json store read/write
    names.mjs            random username + email generation
    shard.mjs            chunk + distribute helpers
    dom-shim.mjs         browser header defaults
    ping.py              asyncio proxy checker
    count.mjs            live player-count feed
    probe.mjs            quick smoke test - registers one account, prints
                         session shape
    test-peak.mjs        test the turnstile solver standalone
    ws-once.mjs          single ws connection, verbose trace
    split-accounts.mjs   split an account store across multiple shards
    cf-origin-test.mjs   direct-origin test that bypasses cloudflare

DATA LAYOUT
-----------

    data/
      proxies.json            source list
      proxies_alive.json      after ping.py
      proxies_dead.json       after ping.py
      peak_keys.txt           pk_... keys, one per line
      accounts.json           main account store
      resetter.txt            login:password pairs for guest reset (optional)
      <store>.json            any --store NAME lands here

Stores are plain JSON arrays. Each entry is one account. No DB, no lockfiles,
no migration. Edit by hand if you want.

TROUBLESHOOTING
---------------

"no proxy available"
    Pool exhausted or everything marked dead. Re-run ping.py, check
    proxies_alive.json.

"no PEAK API keys configured"
    Drop keys in data/peak_keys.txt or set PEAK_API_KEYS=...

"all PEAK keys burned"
    Every key hit a 401/402/403. Rotate keys, they're on 24h cooldown after
    burn.

"guest mode with --proxy_acc > 1 requires a resetter account"
    Set one up in data/resetter.txt or via env.

"workers keep dying on TLS"
    Usually a bad proxy. Check proxies_dead.json and the [SIO-ERR] lines in
    the log.

"auth timed out"
    Server took >120s on the authorize step. Usually a slow peak solve. Bump
    timeout or add keys.

CREDITS
-------

Built on the shoulders of two absolute legends:

- debijt (dc : yoyoyo_chaper , fluorine.xd)
- yatharth (dc : yatharthhxd , chlorine.xd) 
Thanks lads.

LICENSE
-------

Unlicensed personal project. Use it, fork it, do what you want with it.
Don't come crying if your proxies are trash.
