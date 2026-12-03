const CacheService = require('./CacheService');
const CryptoArbitrageService = require('./CryptoArbitrageService');
const SpotFuturesArbitrageService = require('./SpotFuturesArbitrageService');

let started = false;
const DEFAULT_INVESTMENT = 100000;
const cryptoService = new CryptoArbitrageService();
const sfService = new SpotFuturesArbitrageService();

function startBackgroundScans() {
  if (started) return;
  started = true;

  CacheService.startMasterRefresh([
    // Single-pass scan produces BOTH ArbiTrack and ArbiPair from one snapshot
    async () => {
      const { arbiTrack, arbiPair } = await cryptoService.scanAll(DEFAULT_INVESTMENT);
      return [
        { key: CacheService.CACHE_KEYS.ARBI_TRACK, data: arbiTrack },
        { key: CacheService.arbipairKey(DEFAULT_INVESTMENT), data: arbiPair },
      ];
    },
    async () => {
      const sfData = await sfService.scanOpportunities();
      return { key: CacheService.CACHE_KEYS.SPOT_FUTURES, data: sfData };
    },
  ]);
}

module.exports = { startBackgroundScans, cryptoService, sfService, DEFAULT_INVESTMENT };
