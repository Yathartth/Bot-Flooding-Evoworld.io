export function chunkArray(array, chunkSize) {
    const chunks = [];
    for (let i = 0; i < array.length; i += chunkSize) {
        chunks.push(array.slice(i, i + chunkSize));
    }
    return chunks;
}

export function distributeAccounts(accounts, shardsCount) {
    if (shardsCount <= 0) return [];
    const size = Math.ceil(accounts.length / shardsCount);
    return chunkArray(accounts, size).map((chunk, i) => ({
        shardId: i,
        accounts: chunk
    }));
}

export function shardIndexFor(workerIndex, totalShards) {
    return workerIndex % totalShards;
}