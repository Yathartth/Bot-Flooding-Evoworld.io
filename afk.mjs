// keeps the player looking active - direction wiggles, boost taps, heartbeat

export function startAntiAfk(worker) {
    const FLY_EVENT = Number(process.env.FLY_EVENT || 2);      // -1 left, 1 right, 0 stop
    const BOOST_EVENT = Number(process.env.BOOST_EVENT || 3);  // true / false
    const SKILL_EVENT = Number(process.env.SKILL_EVENT || 4);  // true / false
    const HEARTBEAT_MIN = 500;
    const HEARTBEAT_MAX = 999;

    const state = {
        direction: 0,
        dirTimer: null,
        boostTimer: null,
        boostEndTimer: null,
        skillTimer: null,
        heartbeatTimer: null,
        stopped: false
    };

    function safeEmit(event, ...args) {
        if (state.stopped) return;
        if (!worker.sock || !worker.sock.namespaceConnected) return;
        if (!worker.gameJoined || worker.dead) return; // only while alive in-game
        worker.sendGameEvent(event, ...args);
    }

    function scheduleDirectionChange() {
        if (state.stopped) return;
        const delay = 700 + Math.random() * 2200; // 0.7–2.9s
        state.dirTimer = setTimeout(() => {
            if (state.stopped) return;
            const r = Math.random();
            let dir;
            if (r < 0.42) dir = 1;       // D / right
            else if (r < 0.84) dir = -1; // A / left
            else dir = 0;                // stop briefly
            if (dir !== state.direction) {
                state.direction = dir;
                safeEmit(FLY_EVENT, dir);
            }
            scheduleDirectionChange();
        }, delay);
    }

    function scheduleBoost() {
        if (state.stopped) return;
        const delay = 3500 + Math.random() * 6500; // 3.5–10s
        state.boostTimer = setTimeout(() => {
            if (state.stopped) return;
            safeEmit(BOOST_EVENT, true); // like left click / W down
            const hold = 150 + Math.random() * 450; // 150–600ms hold
            state.boostEndTimer = setTimeout(() => {
                safeEmit(BOOST_EVENT, false); // release
                scheduleBoost();
            }, hold);
        }, delay);
    }

    function scheduleSkill() {
        if (state.stopped) return;
        if (!process.env.SKILL_EVENT) return; // opt-in only; fly has no active skill
        const delay = 12000 + Math.random() * 18000;
        state.skillTimer = setTimeout(() => {
            if (state.stopped) return;
            safeEmit(SKILL_EVENT, true);
            setTimeout(() => {
                safeEmit(SKILL_EVENT, false);
                scheduleSkill();
            }, 120);
        }, delay);
    }

    function scheduleHeartbeat() {
        if (state.stopped) return;
        state.heartbeatTimer = setTimeout(() => {
            if (state.stopped) return;
            if (worker.sock && worker.sock.namespaceConnected && worker.gameJoined && !worker.dead) {
                const rand = HEARTBEAT_MIN + Math.floor(Math.random() * (HEARTBEAT_MAX - HEARTBEAT_MIN + 1));
                worker.sendGameEvent(rand); // what the browser sends every ~30s
            }
            scheduleHeartbeat();
        }, 30000);
    }

    setTimeout(() => {
        scheduleDirectionChange();
        scheduleBoost();
        scheduleSkill();
        scheduleHeartbeat();
    }, 1500 + Math.random() * 1500);

    return {
        clear() {
            state.stopped = true;
            clearTimeout(state.dirTimer);
            clearTimeout(state.boostTimer);
            clearTimeout(state.boostEndTimer);
            clearTimeout(state.skillTimer);
            clearTimeout(state.heartbeatTimer);
        }
    };
}