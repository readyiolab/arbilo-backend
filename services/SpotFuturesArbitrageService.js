const ccxt = require('ccxt');

class SpotFuturesArbitrageService {
    constructor() {
        this.exchangeConfigs = [
            { name: 'binance', spotType: 'spot', futuresType: 'future' },
            { name: 'bybit', spotType: 'spot', futuresType: 'linear' },
            { name: 'okx', spotType: 'spot', futuresType: 'swap' },
        ];

        this.symbols = [
            'BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'AVAX',
            'LINK', 'DOT', 'POL', 'LTC', 'BCH', 'UNI', 'ATOM',
            'FIL', 'NEAR', 'ARB', 'OP', 'APT', 'SUI'
        ];

        this.MAX_RETRIES = 2;
        this.RETRY_DELAY = 500;
        this.exchanges = {};
        this.initPromises = {};
    }

    async delay(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    async initializeExchange(exchangeName, type) {
        const key = `${exchangeName}_${type}`;
        if (this.exchanges[key]) return this.exchanges[key];
        if (this.initPromises[key]) return this.initPromises[key];

        this.initPromises[key] = (async () => {
            try {
                const config = {
                    enableRateLimit: true,
                    timeout: 20000,
                };
                if (type !== 'spot') {
                    config.options = { defaultType: type };
                }

                const exchange = new ccxt[exchangeName](config);
                await exchange.loadMarkets();
                this.exchanges[key] = exchange;
                return exchange;
            } catch (err) {
                console.warn(`Failed to init ${exchangeName} (${type}): ${err.message}`);
                return null;
            } finally {
                delete this.initPromises[key];
            }
        })();

        return this.initPromises[key];
    }

    async fetchWithRetry(fn, retries = 0) {
        try {
            return await fn();
        } catch (error) {
            if (retries < this.MAX_RETRIES) {
                await this.delay(this.RETRY_DELAY * (retries + 1));
                return this.fetchWithRetry(fn, retries + 1);
            }
            throw error;
        }
    }

    resolvePair(exchange, candidates) {
        for (const p of candidates) {
            if (exchange.markets[p]) return p;
        }
        return null;
    }

    /**
     * Bulk fetch spot tickers for an exchange (1 request instead of 20)
     */
    async fetchBulkSpotPrices(exchangeName) {
        const exchange = await this.initializeExchange(exchangeName, 'spot');
        if (!exchange) return {};

        const symbolToPair = {};
        for (const symbol of this.symbols) {
            const pair = `${symbol}/USDT`;
            if (exchange.markets[pair]) symbolToPair[symbol] = pair;
        }
        const pairs = Object.values(symbolToPair);
        if (pairs.length === 0) return {};

        let tickers = {};
        try {
            if (exchange.has['fetchTickers']) {
                tickers = await this.fetchWithRetry(() => exchange.fetchTickers(pairs));
            }
        } catch (_err) {
            tickers = {};
        }

        if (!tickers || Object.keys(tickers).length === 0) {
            const settled = await Promise.allSettled(
                pairs.map((p) => this.fetchWithRetry(() => exchange.fetchTicker(p)))
            );
            settled.forEach((res, idx) => {
                if (res.status === 'fulfilled' && res.value) {
                    tickers[pairs[idx]] = res.value;
                }
            });
        }

        const out = {};
        const now = Date.now();
        for (const [symbol, pair] of Object.entries(symbolToPair)) {
            const t = tickers[pair];
            if (!t || !t.last || t.last <= 0) continue;
            out[symbol] = {
                price: t.last,
                bid: t.bid || t.last,
                ask: t.ask || t.last,
                volume: t.quoteVolume || (t.baseVolume ? t.baseVolume * t.last : 0) || 0,
                timestamp: now,
            };
        }
        return out;
    }

    /**
     * Bulk fetch futures tickers and funding rates for an exchange (2 requests instead of 40)
     */
    async fetchBulkFuturesAndFunding(exchangeName, futuresType) {
        const exchange = await this.initializeExchange(exchangeName, futuresType);
        if (!exchange) return { futuresMap: {}, fundingMap: {} };

        const symbolToPair = {};
        for (const symbol of this.symbols) {
            const pair = this.resolvePair(exchange, [`${symbol}/USDT:USDT`, `${symbol}/USDT`]);
            if (pair) symbolToPair[symbol] = pair;
        }
        const pairs = Object.values(symbolToPair);
        if (pairs.length === 0) return { futuresMap: {}, fundingMap: {} };

        const [tickersResult, fundingResult] = await Promise.allSettled([
            (async () => {
                if (exchange.has['fetchTickers']) {
                    try {
                        return await this.fetchWithRetry(() => exchange.fetchTickers(pairs));
                    } catch (_e) {
                        return await this.fetchWithRetry(() => exchange.fetchTickers());
                    }
                }
                return null;
            })(),
            (async () => {
                if (exchange.has['fetchFundingRates']) {
                    try {
                        return await this.fetchWithRetry(() => exchange.fetchFundingRates(pairs));
                    } catch (_e) {
                        try {
                            return await this.fetchWithRetry(() => exchange.fetchFundingRates());
                        } catch (_e2) {
                            return null;
                        }
                    }
                }
                return null;
            })(),
        ]);

        let tickers = tickersResult.status === 'fulfilled' ? tickersResult.value : null;
        let fundingRates = fundingResult.status === 'fulfilled' ? fundingResult.value : null;

        if (!tickers || Object.keys(tickers).length === 0) {
            tickers = {};
            const settled = await Promise.allSettled(
                pairs.map((p) => this.fetchWithRetry(() => exchange.fetchTicker(p)))
            );
            settled.forEach((res, idx) => {
                if (res.status === 'fulfilled' && res.value) tickers[pairs[idx]] = res.value;
            });
        }

        if (!fundingRates || Object.keys(fundingRates).length === 0) {
            fundingRates = {};
            const settled = await Promise.allSettled(
                pairs.map((p) => this.fetchWithRetry(() => exchange.fetchFundingRate(p)))
            );
            settled.forEach((res, idx) => {
                if (res.status === 'fulfilled' && res.value) fundingRates[pairs[idx]] = res.value;
            });
        }

        const futuresMap = {};
        const fundingMap = {};
        const now = Date.now();

        for (const [symbol, pair] of Object.entries(symbolToPair)) {
            const t = tickers[pair];
            if (t && t.last && t.last > 0) {
                futuresMap[symbol] = {
                    price: t.last,
                    bid: t.bid || t.last,
                    ask: t.ask || t.last,
                    volume: t.quoteVolume || (t.baseVolume ? t.baseVolume * t.last : 0) || 0,
                    pair,
                    timestamp: now,
                };
            }

            const fr = fundingRates[pair];
            if (fr && fr.fundingRate !== undefined && fr.fundingRate !== null) {
                fundingMap[symbol] = {
                    symbol,
                    fundingRate: fr.fundingRate || 0,
                    fundingTimestamp: fr.fundingDatetime || fr.timestamp || null,
                    nextFundingTimestamp: fr.nextFundingDatetime || fr.nextFundingTimestamp || null,
                    markPrice: fr.markPrice || null,
                    indexPrice: fr.indexPrice || null,
                };
            }
        }

        return { futuresMap, fundingMap };
    }

    calculateFees(exchangeName) {
        const feeStructure = {
            binance: { spotMaker: 0.001, spotTaker: 0.001, futuresMaker: 0.0002, futuresTaker: 0.0005 },
            bybit: { spotMaker: 0.001, spotTaker: 0.001, futuresMaker: 0.0002, futuresTaker: 0.00055 },
            okx: { spotMaker: 0.0008, spotTaker: 0.001, futuresMaker: 0.0002, futuresTaker: 0.0005 },
        };
        return feeStructure[exchangeName] || {
            spotMaker: 0.001, spotTaker: 0.001, futuresMaker: 0.0005, futuresTaker: 0.0005
        };
    }

    calculateNetProfit(spotPrice, futuresPrice, fundingRate, exchangeName, investmentUSD = 10000, daysHeld = 7) {
        const fees = this.calculateFees(exchangeName);
        const spreadPct = ((futuresPrice - spotPrice) / spotPrice) * 100;
        const totalFeesPct = (fees.spotTaker + fees.futuresTaker) * 2 * 100;

        const fundingCycles = daysHeld * 3;
        const dailyFundingPct = (fundingRate || 0) * 3 * 100;
        const totalFundingPct = (fundingRate || 0) * fundingCycles * 100;

        const isContango = spreadPct >= 0;
        const grossProfitPct = isContango
            ? spreadPct + totalFundingPct
            : -spreadPct + -totalFundingPct;

        const netProfitPct = grossProfitPct - totalFeesPct;
        const netProfitUSD = investmentUSD * (netProfitPct / 100);

        return {
            spreadPct: Number(spreadPct.toFixed(4)),
            totalFeesPct: Number(totalFeesPct.toFixed(4)),
            dailyFundingPct: Number(dailyFundingPct.toFixed(4)),
            totalFundingPct: Number(totalFundingPct.toFixed(4)),
            grossProfitPct: Number(grossProfitPct.toFixed(4)),
            netProfitPct: Number(netProfitPct.toFixed(4)),
            netProfitUSD: Number(netProfitUSD.toFixed(2)),
        };
    }

    assessRisk(opportunity) {
        const risks = [];
        let riskLevel = 'low';
        const isContango = opportunity.spreadPct >= 0;

        if (isContango && opportunity.fundingRate < 0) {
            risks.push('Negative funding rate - you pay fees when shorting');
            riskLevel = 'high';
        } else if (!isContango && opportunity.fundingRate > 0) {
            risks.push('Positive funding rate - you pay fees when long');
            riskLevel = 'high';
        }

        if (opportunity.spotVolume < 500000) {
            risks.push('Low spot liquidity - slippage risk');
            riskLevel = riskLevel === 'high' ? 'high' : 'medium';
        }

        if (opportunity.futuresVolume < 500000) {
            risks.push('Low futures liquidity - slippage risk');
            riskLevel = riskLevel === 'high' ? 'high' : 'medium';
        }

        if (Math.abs(opportunity.spreadPct) > 5) {
            risks.push('Unusually large spread - verify data accuracy');
            riskLevel = riskLevel === 'high' ? 'high' : 'medium';
        }

        if (risks.length === 0) {
            risks.push('No significant risks detected');
        }

        return { riskLevel, risks };
    }

    async scanOpportunities() {
        console.log('Starting Spot-Futures Arbitrage bulk scan...');
        const opportunities = [];
        const fundingRates = [];

        await Promise.all(
            this.exchangeConfigs.map(async ({ name: exchangeName, futuresType }) => {
                try {
                    const [spotMap, { futuresMap, fundingMap }] = await Promise.all([
                        this.fetchBulkSpotPrices(exchangeName),
                        this.fetchBulkFuturesAndFunding(exchangeName, futuresType),
                    ]);

                    for (const symbol of this.symbols) {
                        const fundingData = fundingMap[symbol];
                        if (fundingData) {
                            fundingRates.push({
                                exchange: exchangeName,
                                symbol,
                                fundingRate: fundingData.fundingRate,
                                fundingRatePct: Number((fundingData.fundingRate * 100).toFixed(4)),
                                annualizedPct: Number((fundingData.fundingRate * 3 * 365 * 100).toFixed(2)),
                                dailyPct: Number((fundingData.fundingRate * 3 * 100).toFixed(4)),
                                nextFundingTime: fundingData.nextFundingTimestamp,
                                markPrice: fundingData.markPrice,
                                indexPrice: fundingData.indexPrice,
                            });
                        }

                        const spotData = spotMap[symbol];
                        const futuresData = futuresMap[symbol];
                        if (!spotData || !futuresData) continue;

                        const fundingRate = fundingData ? fundingData.fundingRate : 0;
                        const profitMetrics = this.calculateNetProfit(
                            spotData.price,
                            futuresData.price,
                            fundingRate,
                            exchangeName
                        );

                        // Guard against extreme feed glitches
                        if (Math.abs(profitMetrics.spreadPct) > 50) continue;

                        const riskData = this.assessRisk({
                            fundingRate,
                            spotVolume: spotData.volume,
                            futuresVolume: futuresData.volume,
                            spreadPct: profitMetrics.spreadPct,
                        });

                        const direction = profitMetrics.spreadPct >= 0 ? 'contango' : 'backwardation';
                        const strategy =
                            direction === 'contango'
                                ? 'Buy Spot + Short Futures'
                                : 'Short Spot + Buy Futures';

                        opportunities.push({
                            symbol,
                            exchange: exchangeName,
                            spotPrice: spotData.price,
                            futuresPrice: futuresData.price,
                            spotVolume: Number(spotData.volume.toFixed(2)),
                            futuresVolume: Number(futuresData.volume.toFixed(2)),
                            fundingRate: Number((fundingRate * 100).toFixed(4)),
                            dailyFundingPct: profitMetrics.dailyFundingPct,
                            spreadPct: profitMetrics.spreadPct,
                            netProfitPct: profitMetrics.netProfitPct,
                            netProfitUSD: profitMetrics.netProfitUSD,
                            totalFeesPct: profitMetrics.totalFeesPct,
                            grossProfitPct: profitMetrics.grossProfitPct,
                            direction,
                            strategy,
                            riskLevel: riskData.riskLevel,
                            risks: riskData.risks,
                            timestamp: Date.now(),
                        });
                    }
                } catch (err) {
                    console.warn(`Error scanning ${exchangeName}: ${err.message}`);
                }
            })
        );

        opportunities.sort((a, b) => b.netProfitPct - a.netProfitPct);
        fundingRates.sort((a, b) => Math.abs(b.dailyPct) - Math.abs(a.dailyPct));

        console.log(`Spot-Futures scan complete. Found ${opportunities.length} opportunities.`);

        return {
            opportunities,
            fundingRates,
            summary: this.generateSummary(opportunities, fundingRates),
            lastUpdated: new Date().toISOString(),
        };
    }

    generateSummary(opportunities, fundingRates) {
        const profitable = opportunities.filter((o) => o.netProfitPct > 0);
        const highProfit = opportunities.filter((o) => o.netProfitPct > 1);

        const avgSpread =
            opportunities.length > 0
                ? opportunities.reduce((sum, o) => sum + Math.abs(o.spreadPct), 0) / opportunities.length
                : 0;

        const avgFunding =
            fundingRates.length > 0
                ? fundingRates.reduce((sum, f) => sum + f.dailyPct, 0) / fundingRates.length
                : 0;

        const topOpportunity = opportunities[0] || null;
        const bestFundingRate = fundingRates[0] || null;

        return {
            totalScanned: opportunities.length,
            profitableCount: profitable.length,
            highProfitCount: highProfit.length,
            avgSpreadPct: Number(avgSpread.toFixed(4)),
            avgDailyFundingPct: Number(avgFunding.toFixed(4)),
            topOpportunity: topOpportunity
                ? {
                      symbol: topOpportunity.symbol,
                      exchange: topOpportunity.exchange,
                      netProfitPct: topOpportunity.netProfitPct,
                  }
                : null,
            bestFundingRate: bestFundingRate
                ? {
                      symbol: bestFundingRate.symbol,
                      exchange: bestFundingRate.exchange,
                      dailyPct: bestFundingRate.dailyPct,
                      annualizedPct: bestFundingRate.annualizedPct,
                  }
                : null,
            exchangesScanned: this.exchangeConfigs.map((e) => e.name),
            symbolsScanned: this.symbols.length,
        };
    }

    calculateCustomProfit(spotPrice, futuresPrice, fundingRatePct, exchangeName, investmentUSD, daysHeld) {
        const fundingRate = fundingRatePct / 100;
        return this.calculateNetProfit(spotPrice, futuresPrice, fundingRate, exchangeName, investmentUSD, daysHeld);
    }
}

module.exports = SpotFuturesArbitrageService;
