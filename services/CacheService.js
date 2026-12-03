const redisClient = require('../config/redisClient');

class CacheService {
    static CACHE_KEYS = {
        ARBI_TRACK: 'arbitrack_data',
        ARBI_PAIR: 'arbipair_data',
        SPOT_FUTURES: 'spot_futures_data',
        CACHE_METADATA: 'cache_metadata'
    };

    static CACHE_TTL = 300; // 5 minutes UI refresh cadence
    static STORAGE_TTL = 360; // 6 minutes Redis TTL so keys never expire mid-scan
    static _inflight = new Map();
    static _masterStarted = false;
    static _masterWarmupPromise = null;
    static _lastWarmupCompletedAt = null;

    static arbipairKey(investment = 100000) {
        return `${this.CACHE_KEYS.ARBI_PAIR}:${investment}`;
    }

    static isWarm() {
        return this._lastWarmupCompletedAt !== null;
    }

    static async getCacheMetadata() {
        try {
            const metadata = await redisClient.get(this.CACHE_KEYS.CACHE_METADATA);
            return metadata ? JSON.parse(metadata) : null;
        } catch (error) {
            console.error('Failed to get cache metadata:', error);
            return null;
        }
    }

    static async updateCacheMetadata() {
        const now = new Date();
        const metadata = {
            lastUpdated: now.toISOString(),
            lastUpdatedTimestamp: now.getTime(),
            nextUpdateAt: new Date(now.getTime() + this.CACHE_TTL * 1000).toISOString(),
            nextUpdateTimestamp: now.getTime() + this.CACHE_TTL * 1000
        };

        try {
            await redisClient.setEx(
                this.CACHE_KEYS.CACHE_METADATA,
                this.STORAGE_TTL,
                JSON.stringify(metadata)
            );
            return metadata;
        } catch (error) {
            console.error('Failed to update cache metadata:', error);
            return metadata;
        }
    }

    static async getOrSetCache(key, fetchFunction) {
        try {
            const cachedData = await redisClient.get(key);
            if (cachedData) {
                return JSON.parse(cachedData);
            }

            // If initial master warmup is currently running, wait for it before launching a separate fetch
            if (this._masterWarmupPromise) {
                await this._masterWarmupPromise;
                const warmed = await redisClient.get(key);
                if (warmed) {
                    return JSON.parse(warmed);
                }
            }

            if (this._inflight.has(key)) {
                return await this._inflight.get(key);
            }

            const promise = (async () => {
                const lockKey = `lock:${key}`;
                try {
                    if (typeof redisClient.setNX === 'function') {
                        await redisClient.setNX(lockKey, 30, '1');
                    }
                    const freshData = await fetchFunction();
                    await redisClient.setEx(key, this.STORAGE_TTL, JSON.stringify(freshData));
                    return freshData;
                } finally {
                    this._inflight.delete(key);
                    try {
                        await redisClient.del(lockKey);
                    } catch (_) {}
                }
            })();

            this._inflight.set(key, promise);
            return await promise;
        } catch (error) {
            console.error(`Cache operation failed for key ${key}:`, error);
            return await fetchFunction();
        }
    }

    static async setEntries(entries) {
        for (const { key, data } of entries) {
            if (data !== undefined && data !== null) {
                await redisClient.setEx(key, this.STORAGE_TTL, JSON.stringify(data));
            }
        }
        return this.updateCacheMetadata();
    }

    static startMasterRefresh(refreshTasks) {
        if (this._masterStarted) {
            return this._masterWarmupPromise || Promise.resolve();
        }
        this._masterStarted = true;

        const runRefresh = async () => {
            console.log('Starting Master Refresh Cycle...');
            try {
                const entries = [];
                await Promise.all(
                    refreshTasks.map(async (task) => {
                        try {
                            const result = await task();
                            if (Array.isArray(result)) {
                                entries.push(...result);
                            } else if (result && result.key) {
                                entries.push(result);
                            }
                        } catch (err) {
                            console.error('Master refresh task failed:', err.message);
                        }
                    })
                );

                if (entries.length > 0) {
                    const metadata = await this.setEntries(entries);
                    this._lastWarmupCompletedAt = metadata.lastUpdated;
                    console.log(`Master Refresh Complete. Next update at: ${metadata.nextUpdateAt}`);
                }
            } catch (error) {
                console.error('Master Refresh Cycle failed:', error);
            }
        };

        // Assign synchronously BEFORE any await so concurrent startup requests wait for it
        const warmup = (async () => {
            if (typeof redisClient.whenReady === 'function') {
                await redisClient.whenReady();
            }
            await runRefresh();
        })().finally(() => {
            this._masterWarmupPromise = null;
        });

        this._masterWarmupPromise = warmup;
        warmup.then(() => {
            setInterval(runRefresh, this.CACHE_TTL * 1000);
        });

        return warmup;
    }
}

module.exports = CacheService;
