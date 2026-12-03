const express = require('express');
const router = express.Router();
const combinedMiddleware = require('../middleware/userMiddleware');
const adminMiddleware = require('../middleware/adminMiddleware');
const CacheService = require('../services/CacheService');
const { calculateProfit } = require('../controllers/spotFuturesController');
const { startBackgroundScans, sfService } = require('../services/cacheBootstrap');
const { publicApiLimiter } = require('../ratelimit/rateLimit');

const CACHE_KEY_SF = CacheService.CACHE_KEYS.SPOT_FUTURES;

startBackgroundScans();

const fetchSpotFuturesData = async () => sfService.scanOpportunities();

const buildCacheInfo = (metadata) =>
    metadata || {
        lastUpdated: new Date().toISOString(),
        lastUpdatedTimestamp: Date.now(),
        nextUpdateAt: new Date(Date.now() + 300000).toISOString(),
        nextUpdateTimestamp: Date.now() + 300000,
    };

router.get('/all', combinedMiddleware, async (req, res) => {
    try {
        const [data, metadata] = await Promise.all([
            CacheService.getOrSetCache(CACHE_KEY_SF, fetchSpotFuturesData),
            CacheService.getCacheMetadata(),
        ]);

        res.json({
            success: true,
            opportunities: data.opportunities || [],
            fundingRates: data.fundingRates || [],
            summary: data.summary || {},
            lastUpdated: data.lastUpdated,
            cacheInfo: buildCacheInfo(metadata),
        });
    } catch (error) {
        console.error('Error fetching spot-futures data:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch data' });
    }
});

router.get('/opportunities', combinedMiddleware, async (req, res) => {
    try {
        const [data, metadata] = await Promise.all([
            CacheService.getOrSetCache(CACHE_KEY_SF, fetchSpotFuturesData),
            CacheService.getCacheMetadata(),
        ]);

        res.json({
            success: true,
            data: data.opportunities || [],
            summary: data.summary || {},
            lastUpdated: data.lastUpdated,
            cacheInfo: buildCacheInfo(metadata),
        });
    } catch (error) {
        console.error('Error fetching opportunities:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch opportunities' });
    }
});

// Publicly readable cached funding rates (eliminates browser CORS / ISP blocks on fapi.binance.com)
router.get('/funding-rates', publicApiLimiter, async (req, res) => {
    try {
        const data = await CacheService.getOrSetCache(CACHE_KEY_SF, fetchSpotFuturesData);

        res.json({
            success: true,
            data: data.fundingRates || [],
            lastUpdated: data.lastUpdated,
        });
    } catch (error) {
        console.error('Error fetching funding rates:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch funding rates' });
    }
});

router.post('/calculate', combinedMiddleware, calculateProfit);

router.get('/admin/summary', adminMiddleware, async (req, res) => {
    try {
        const [data, metadata] = await Promise.all([
            CacheService.getOrSetCache(CACHE_KEY_SF, fetchSpotFuturesData),
            CacheService.getCacheMetadata(),
        ]);

        const opps = data.opportunities || [];
        res.json({
            success: true,
            summary: data.summary || {},
            totalOpportunities: opps.length,
            totalFundingRates: (data.fundingRates || []).length,
            profitableOpportunities: opps.filter((o) => o.netProfitPct > 0).length,
            highRiskCount: opps.filter((o) => o.riskLevel === 'high').length,
            cacheInfo: metadata,
            lastUpdated: data.lastUpdated,
        });
    } catch (error) {
        console.error('Error fetching admin summary:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch admin summary' });
    }
});

router.get('/admin/all', adminMiddleware, async (req, res) => {
    try {
        const [data, metadata] = await Promise.all([
            CacheService.getOrSetCache(CACHE_KEY_SF, fetchSpotFuturesData),
            CacheService.getCacheMetadata(),
        ]);

        res.json({
            success: true,
            opportunities: data.opportunities || [],
            fundingRates: data.fundingRates || [],
            summary: data.summary || {},
            lastUpdated: data.lastUpdated,
            cacheInfo: metadata,
        });
    } catch (error) {
        console.error('Error fetching admin data:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch admin data' });
    }
});

module.exports = router;
