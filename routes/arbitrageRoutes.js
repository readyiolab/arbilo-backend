const express = require('express');
const CacheService = require('../services/CacheService');
const {
    startBackgroundScans,
    cryptoService,
    DEFAULT_INVESTMENT,
} = require('../services/cacheBootstrap');
const router = express.Router();
const combinedMiddleware = require('../middleware/userMiddleware');

startBackgroundScans();

const getCachedOrScanBoth = async () => {
    const trackKey = CacheService.CACHE_KEYS.ARBI_TRACK;
    const pairKey = CacheService.arbipairKey(DEFAULT_INVESTMENT);

    const { arbiTrack, arbiPair } = await cryptoService.scanAll(DEFAULT_INVESTMENT);
    await CacheService.setEntries([
        { key: trackKey, data: arbiTrack },
        { key: pairKey, data: arbiPair },
    ]);
    return { arbiTrack, arbiPair };
};

router.get('/cache-info', combinedMiddleware, async (req, res) => {
    try {
        const metadata = await CacheService.getCacheMetadata();
        if (metadata) {
            return res.json(metadata);
        }
        const newMetadata = await CacheService.updateCacheMetadata();
        return res.json(newMetadata);
    } catch (error) {
        console.error('Error fetching cache info:', error);
        return res.status(500).json({ error: 'Failed to fetch cache info' });
    }
});

router.get('/arbitrack', combinedMiddleware, async (req, res) => {
    try {
        const data = await CacheService.getOrSetCache(
            CacheService.CACHE_KEYS.ARBI_TRACK,
            async () => (await getCachedOrScanBoth()).arbiTrack
        );
        const metadata = await CacheService.getCacheMetadata();

        res.json({
            data,
            cacheInfo: metadata || {
                lastUpdated: new Date().toISOString(),
                lastUpdatedTimestamp: Date.now(),
                nextUpdateAt: new Date(Date.now() + 300000).toISOString(),
                nextUpdateTimestamp: Date.now() + 300000,
            },
        });
    } catch (error) {
        console.error('Error fetching ArbiTrack data:', error);
        res.status(500).json({ error: 'Failed to fetch ArbiTrack data' });
    }
});

router.get('/:investment?', combinedMiddleware, async (req, res) => {
    try {
        const parsedInvestment = parseFloat(req.params.investment);
        const investment = parsedInvestment > 0 ? parsedInvestment : DEFAULT_INVESTMENT;

        // Always read from the single cached default snapshot and scale in O(N)
        const baseData = await CacheService.getOrSetCache(
            CacheService.arbipairKey(DEFAULT_INVESTMENT),
            async () => (await getCachedOrScanBoth()).arbiPair
        );

        const data =
            investment === DEFAULT_INVESTMENT
                ? baseData
                : cryptoService.scaleArbitrageOpportunities(baseData, investment);

        const metadata = await CacheService.getCacheMetadata();

        res.json({
            data,
            investment,
            cacheInfo: metadata || {
                lastUpdated: new Date().toISOString(),
                lastUpdatedTimestamp: Date.now(),
                nextUpdateAt: new Date(Date.now() + 300000).toISOString(),
                nextUpdateTimestamp: Date.now() + 300000,
            },
        });
    } catch (error) {
        console.error('Error calculating ArbiPair opportunities:', error);
        res.status(500).json({ error: 'Failed to calculate ArbiPair opportunities' });
    }
});

module.exports = router;
