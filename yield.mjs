export function startYieldLoop(worker) {
    const attackEvent = process.env.ATTACK_EVENT || '';
    const initialDelay = 1000 + Math.random() * 1000;
    let interval = null;

    const startTimer = setTimeout(() => {
        if (!attackEvent) return;
        interval = setInterval(() => {
            if (!worker.sock || !worker.sock.connected) return;
            worker.sendGameEvent(attackEvent, {});
        }, 1000 + Math.random() * 700);
    }, initialDelay);

    return {
        clear() {
            clearTimeout(startTimer);
            if (interval) clearInterval(interval);
        }
    };
}