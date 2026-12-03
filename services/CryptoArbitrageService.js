const ccxt = require('ccxt');
const config = require('../config/arbitrageConfig');

class CryptoArbitrageService {
    constructor() {
        this.exchangeNames = config.EXCHANGE_NAMES;
        this.coinSymbols = config.COIN_SYMBOLS;
        this.MIN_VOLUME = config.MIN_VOLUME;
        this.MAX_RETRIES = config.MAX_RETRIES;
        this.RETRY_DELAY = config.RETRY_DELAY;
        this.MAX_PRICE_AGE = config.MAX_PRICE_AGE;
        this.exchanges = {};
        this.initPromises = {};
    }

    async initializeExchange(exchangeName) {
        if (this.exchanges[exchangeName]) {
            return this.exchanges[exchangeName];
        }
        if (this.initPromises[exchangeName]) {
            return this.initPromises[exchangeName];
        }

        this.initPromises[exchangeName] = (async () => {
            try {
                const exchange = new ccxt[exchangeName]({
                    timeout: 25000,
                    enableRateLimit: true,
                });
                await exchange.loadMarkets();

                if (!exchange.has['fetchTicker'] && !exchange.has['fetchTickers']) {
                    return null;
                }

                this.exchanges[exchangeName] = exchange;
                return exchange;
            } catch (err) {
                console.warn(`Skipping ${exchangeName}: ${err.message}`);
                delete this.exchanges[exchangeName];
                return null;
            } finally {
                delete this.initPromises[exchangeName];
            }
        })();

        return this.initPromises[exchangeName];
    }

    async fetchExchangePrices(exchangeName) {
        const exchange = await this.initializeExchange(exchangeName);
        if (!exchange) return {};

        const symbols = this.coinSymbols.map((coin) => `${coin}/USDT`);
        const availableSymbols = symbols.filter((s) => exchange.markets[s]);
        if (availableSymbols.length === 0) return {};

        const marketData = {};
        try {
            let tickers = {};
            if (exchange.has['fetchTickers']) {
                try {
                    tickers = await exchange.fetchTickers(availableSymbols);
                } catch (_bulkErr) {
                    // Some exchanges reject filtered symbol arrays; try fetching all tickers
                    try {
                        tickers = await exchange.fetchTickers();
                    } catch (_allErr) {
                        tickers = {};
                    }
                }
            }

            // Fallback to individual tickers only if bulk returned nothing
            if (!tickers || Object.keys(tickers).length === 0) {
                const results = await Promise.allSettled(
                    availableSymbols.map((symbol) => exchange.fetchTicker(symbol))
                );
                results.forEach((res, idx) => {
                    if (res.status === 'fulfilled' && res.value) {
                        tickers[availableSymbols[idx]] = res.value;
                    }
                });
            }

            const now = Date.now();
            for (const symbol of availableSymbols) {
                const ticker = tickers[symbol];
                if (!ticker || !ticker.last || ticker.last <= 0) continue;

                const coin = symbol.split('/')[0];
                const bid = ticker.bid && ticker.bid > 0 ? ticker.bid : ticker.last;
                const ask = ticker.ask && ticker.ask > 0 ? ticker.ask : ticker.last;
                const volumeUSDT = ticker.quoteVolume || (ticker.baseVolume ? ticker.baseVolume * ticker.last : 0);

                if (volumeUSDT >= this.MIN_VOLUME) {
                    marketData[coin] = {
                        price: ticker.last,
                        bid,
                        ask,
                        volume: volumeUSDT,
                        timestamp: now,
                    };
                }
            }
        } catch (err) {
            console.error(`Bulk fetch error for ${exchangeName}: ${err.message}`);
        }

        return marketData;
    }

    /**
     * Filters out glitchy/outlier prices using median-based deviation checks.
     */
    filterOutliers(cryptoData) {
        const filteredData = {};
        for (const ex of Object.keys(cryptoData)) {
            filteredData[ex] = { ...cryptoData[ex] };
        }

        const coinPrices = {};
        for (const exchange of Object.keys(filteredData)) {
            for (const coin of Object.keys(filteredData[exchange])) {
                if (!coinPrices[coin]) coinPrices[coin] = [];
                coinPrices[coin].push({
                    exchange,
                    price: filteredData[exchange][coin].price,
                });
            }
        }

        for (const coin of Object.keys(coinPrices)) {
            const prices = coinPrices[coin].map((p) => p.price).sort((a, b) => a - b);
            if (prices.length < 3) continue;

            const mid = Math.floor(prices.length / 2);
            const median =
                prices.length % 2 === 0
                    ? (prices[mid - 1] + prices[mid]) / 2
                    : prices[mid];

            if (!median || median <= 0) continue;

            for (const p of coinPrices[coin]) {
                const deviation = Math.abs(p.price - median) / median;
                if (deviation > 0.5) {
                    console.warn(
                        `Discarding outlier price for ${coin} on ${p.exchange}: $${p.price} (Median: $${median})`
                    );
                    delete filteredData[p.exchange][coin];
                }
            }
        }

        return filteredData;
    }

    async fetchAllPrices() {
        const cryptoData = {};
        await Promise.all(
            this.exchangeNames.map(async (exchangeName) => {
                try {
                    const marketData = await this.fetchExchangePrices(exchangeName);
                    if (Object.keys(marketData).length > 0) {
                        cryptoData[exchangeName] = marketData;
                    }
                } catch (err) {
                    console.error(`Error fetching data from ${exchangeName}:`, err.message);
                }
            })
        );

        return this.filterOutliers(cryptoData);
    }

    isPriceStale(timestamp) {
        return Date.now() - timestamp > this.MAX_PRICE_AGE;
    }

    /**
     * ArbiPair 4-step loop:
     * 1. Buy Coin1 at Exchange A (ask1A)
     * 2. Sell Coin1 at Exchange B (bid1B)
     * 3. Buy Coin2 at Exchange B (ask2B)
     * 4. Sell Coin2 at Exchange A (bid2A)
     */
    calculateProfitForPair(investment, ask1A, bid1B, ask2B, bid2A) {
        if (!ask1A || !bid1B || !ask2B || !bid2A) {
            return { profit: 0, profitPercentage: 0 };
        }
        const coin1Bought = investment / ask1A;
        const usdtAtB = coin1Bought * bid1B;
        const coin2Bought = usdtAtB / ask2B;
        const finalAmount = coin2Bought * bid2A;

        const profit = finalAmount - investment;
        return { profit, profitPercentage: (profit / investment) * 100 };
    }

    createCoinPairs() {
        const pairs = [];
        for (let i = 0; i < this.coinSymbols.length; i++) {
            for (let j = i + 1; j < this.coinSymbols.length; j++) {
                pairs.push([this.coinSymbols[i], this.coinSymbols[j]]);
            }
        }
        return pairs;
    }

    calculateArbitrageProfit(cryptoData, initialInvestment) {
        if (!cryptoData || Object.keys(cryptoData).length === 0) return [];

        const results = [];
        const coinPairs = this.createCoinPairs();

        for (const [coin1, coin2] of coinPairs) {
            const opportunities = [];
            for (const exchange of this.exchangeNames) {
                const c1 = cryptoData[exchange]?.[coin1];
                const c2 = cryptoData[exchange]?.[coin2];
                if (
                    c1 &&
                    c2 &&
                    !this.isPriceStale(c1.timestamp) &&
                    !this.isPriceStale(c2.timestamp)
                ) {
                    opportunities.push({ exchange, c1, c2 });
                }
            }

            if (opportunities.length < 2) continue;

            // Evaluate all ordered exchange pairs (A -> B) to find the true optimal 4-step loop
            let bestLoop = null;
            for (let i = 0; i < opportunities.length; i++) {
                for (let j = 0; j < opportunities.length; j++) {
                    if (i === j) continue;
                    const exA = opportunities[i];
                    const exB = opportunities[j];

                    const { profit, profitPercentage } = this.calculateProfitForPair(
                        initialInvestment,
                        exA.c1.ask,
                        exB.c1.bid,
                        exB.c2.ask,
                        exA.c2.bid
                    );

                    if (
                        profit > 0 &&
                        profitPercentage < 50 &&
                        (!bestLoop || profitPercentage > bestLoop.profitPercentage)
                    ) {
                        bestLoop = {
                            pair: `${coin1} - ${coin2}`,
                            coin1,
                            coin2,
                            minExchange: exA.exchange,
                            maxExchange: exB.exchange,
                            minPrice1: exA.c1.ask,
                            minPrice2: exA.c2.bid,
                            maxPrice1: exB.c1.bid,
                            maxPrice2: exB.c2.ask,
                            volume1Min: exA.c1.volume,
                            volume2Min: exA.c2.volume,
                            volume1Max: exB.c1.volume,
                            volume2Max: exB.c2.volume,
                            profit,
                            profitPercentage,
                            investmentAmount: initialInvestment,
                        };
                    }
                }
            }

            if (bestLoop) {
                results.push(bestLoop);
            }
        }

        return results.sort((a, b) => b.profitPercentage - a.profitPercentage);
    }

    computeArbiTrackFromData(cryptoData) {
        const entries = [];

        for (const coin of this.coinSymbols) {
            const prices = [];
            for (const exchange of this.exchangeNames) {
                const data = cryptoData[exchange]?.[coin];
                if (data && !this.isPriceStale(data.timestamp)) {
                    prices.push({ exchange, ...data });
                }
            }

            if (prices.length < 2) continue;

            const lowest = prices.reduce((min, p) => (p.ask < min.ask ? p : min));
            const highest = prices.reduce((max, p) => (p.bid > max.bid ? p : max));
            if (lowest.exchange === highest.exchange || lowest.ask <= 0) continue;

            const profitPercentage = ((highest.bid - lowest.ask) / lowest.ask) * 100;

            if (profitPercentage > 0 && profitPercentage < 50) {
                entries.push([
                    coin,
                    {
                        coin,
                        lowestExchange: lowest.exchange,
                        highestExchange: highest.exchange,
                        lowestPrice: lowest.ask,
                        highestPrice: highest.bid,
                        profitPercentage,
                        lowestVolume: lowest.volume,
                        highestVolume: highest.volume,
                    },
                ]);
            }
        }

        entries.sort(([, a], [, b]) => b.profitPercentage - a.profitPercentage);
        return Object.fromEntries(entries);
    }

    /**
     * Single-pass scan returning both ArbiTrack and ArbiPair from the exact same market snapshot.
     */
    async scanAll(investment = 100000) {
        const cryptoData = await this.fetchAllPrices();
        const arbiTrack = this.computeArbiTrackFromData(cryptoData);
        const pairResults = this.calculateArbitrageProfit(cryptoData, investment);
        return {
            arbiTrack,
            arbiPair: {
                results: pairResults.slice(0, 30),
                lastUpdated: new Date().toISOString(),
            },
        };
    }

    /**
     * Scales cached ArbiPair results to any custom investment amount without hitting exchanges.
     */
    scaleArbitrageOpportunities(cachedPairData, investment) {
        if (!cachedPairData || !Array.isArray(cachedPairData.results)) {
            return cachedPairData;
        }
        return {
            ...cachedPairData,
            results: cachedPairData.results.map((item) => ({
                ...item,
                profit: investment * (item.profitPercentage / 100),
                investmentAmount: investment,
            })),
        };
    }

    async getArbiTrackData() {
        const cryptoData = await this.fetchAllPrices();
        return this.computeArbiTrackFromData(cryptoData);
    }

    async getArbitrageOpportunities(investment = 100000) {
        try {
            const cryptoData = await this.fetchAllPrices();
            const results = this.calculateArbitrageProfit(cryptoData, investment);
            return { results: results.slice(0, 30), lastUpdated: new Date().toISOString() };
        } catch (error) {
            console.error('Error calculating arbitrage opportunities:', error);
            return { results: [], lastUpdated: new Date().toISOString() };
        }
    }
}

module.exports = CryptoArbitrageService;
