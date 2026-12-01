import test from 'node:test';
import assert from 'node:assert/strict';
import { INITIAL_ASSETS, INITIAL_MARKET_PRICES, INITIAL_TRADING_PAIRS } from '../data/exchangeSeed';
import {
  buildGlobalSearchMatches,
  buildPortfolioOverviewModel,
  buildRecentActivityRows,
  formatMarketPriceDisplay,
  formatQuantityDisplay,
  generatePortfolioSeries,
  resolveMarketOverviewRows,
} from './overviewModel';

test('buildPortfolioOverviewModel renders zero balances cleanly when user has zero account balances', () => {
  const model = buildPortfolioOverviewModel({
    userBalances: [],
    marketPrices: INITIAL_MARKET_PRICES,
    assets: INITIAL_ASSETS,
    timeframe: '7D',
  });

  assert.equal(model.hasLiveBalances, false);
  assert.equal(model.totalValueUsdt, 0);
  assert.equal(model.availableBalanceUsdt, 0);
  assert.equal(model.lockedBalanceUsdt, 0);
  assert.equal(model.allocations.length, 0);
  assert.equal(model.chartPoints.length, 14);
  assert.ok(model.chartPoints.every((p) => p.valueUsdt === 0));
});

test('buildPortfolioOverviewModel computes portfolio valuation from account balances', () => {
  const livePrices = INITIAL_MARKET_PRICES.map((m) =>
    m.symbol === 'BTC/USDT' ? { ...m, price: 100000, change24hPct: 4.5, dataStatus: 'live' as const } : m
  );

  const model = buildPortfolioOverviewModel({
    userBalances: [
      { id: 'b1', userId: 'u1', assetSymbol: 'USDT', available: 2500, reserved: 500, updatedAt: '2026-11-23T00:00:00Z' },
      { id: 'b2', userId: 'u1', assetSymbol: 'BTC', available: 0.5, reserved: 0, updatedAt: '2026-11-23T00:00:00Z' },
    ],
    marketPrices: livePrices,
    assets: INITIAL_ASSETS,
    timeframe: '24H',
  });

  assert.equal(model.hasLiveBalances, true);
  assert.equal(model.totalValueUsdt, 53000);
  assert.equal(model.availableBalanceUsdt, 52500);
  assert.equal(model.lockedBalanceUsdt, 500);
});

test('buildPortfolioOverviewModel renders zero chart cleanly for empty 30D account', () => {
  const model = buildPortfolioOverviewModel({
    userBalances: [],
    marketPrices: INITIAL_MARKET_PRICES,
    assets: INITIAL_ASSETS,
    timeframe: '30D',
  });

  assert.equal(model.totalValueUsdt, 0);
  assert.equal(model.periodDeltaUsdt, 0);
  assert.equal(model.periodDeltaPct, 0);
  assert.ok(model.chartPoints.every((p) => p.valueUsdt === 0));
});

test('generatePortfolioSeries ends at exact current total valuation', () => {
  const series = generatePortfolioSeries(48250.75, '90D', 3.1);
  assert.equal(series.length, 18);
  assert.equal(series[series.length - 1]?.valueUsdt, 48250.75);
});

test('resolveMarketOverviewRows marks reference quotes honestly when feed is offline and filters watchlist', () => {
  const watchlistRows = resolveMarketOverviewRows({
    marketPrices: INITIAL_MARKET_PRICES,
    assets: INITIAL_ASSETS,
    tradingPairs: INITIAL_TRADING_PAIRS,
    watchlistSymbols: ['BTC/USDT', 'SOL/USDT'],
    filterTab: 'watchlist',
  });

  assert.equal(watchlistRows.length, 2);
  assert.deepEqual(
    watchlistRows.map((r) => r.symbol),
    ['BTC/USDT', 'SOL/USDT']
  );
  assert.ok(watchlistRows.every((r) => r.isReferenceQuote === true && r.price > 0));

  const livePrices = INITIAL_MARKET_PRICES.map((m) =>
    m.symbol === 'BTC/USDT' ? { ...m, price: 95000, change24hPct: 1.5, dataStatus: 'live' as const } : m
  );
  const ethSearchRows = resolveMarketOverviewRows({
    marketPrices: livePrices,
    assets: INITIAL_ASSETS,
    tradingPairs: INITIAL_TRADING_PAIRS,
    watchlistSymbols: ['BTC/USDT'],
    filterTab: 'all',
    searchQuery: 'Bitcoin',
  });

  assert.equal(ethSearchRows.length, 2);
  const btcRow = ethSearchRows.find((r) => r.symbol === 'BTC/USDT');
  assert.ok(btcRow);
  assert.equal(btcRow.isReferenceQuote, false);
  assert.equal(btcRow.price, 95000);
});

test('buildRecentActivityRows returns empty rows when account records are empty and filters real records accurately', () => {
  const emptyResult = buildRecentActivityRows({
    deposits: [],
    withdrawals: [],
    trades: [],
    ledgerTransactions: [],
    filter: 'all',
  });
  assert.equal(emptyResult.rows.length, 0);

  const realResult = buildRecentActivityRows({
    deposits: [
      {
        id: 'd1',
        userId: 'u1',
        assetSymbol: 'USDT',
        networkCode: 'TRC-20',
        depositAddress: 'TAddr1',
        memoOrTag: null,
        fromAddress: null,
        amount: 250,
        txHash: '0xdep1234567890abcdef',
        confirmations: 20,
        requiredConfirmations: 20,
        addressVerified: true,
        networkVerified: true,
        amountVerified: true,
        duplicateChecked: true,
        kytStatus: 'passed',
        kytRiskScore: 0,
        status: 'CREDITED',
        adminNote: null,
        reviewedBy: null,
        reviewedAt: null,
        creditedTxId: 'ltx-1',
        createdAt: '2026-11-23T01:00:00Z',
        updatedAt: '2026-11-23T01:05:00Z',
      },
    ],
    withdrawals: [],
    trades: [
      {
        id: 't1',
        orderId: 'o1',
        userId: 'u1',
        pairSymbol: 'BTC/USDT',
        side: 'buy',
        baseAsset: 'BTC',
        quoteAsset: 'USDT',
        baseQuantity: 0.01,
        executedPrice: 90000,
        quoteAmount: 900,
        feeUsdt: 0.9,
        totalUsdt: 900,
        venueTradeId: 'vt1',
        createdAt: '2026-11-23T02:00:00Z',
      },
    ],
    ledgerTransactions: [],
    filter: 'deposit',
  });
  assert.equal(realResult.rows.length, 1);
  assert.equal(realResult.rows[0].category, 'deposit');
});

test('buildGlobalSearchMatches finds markets and workspace routes', () => {
  const btcMatches = buildGlobalSearchMatches({
    query: 'sol',
    marketPrices: INITIAL_MARKET_PRICES,
    assets: INITIAL_ASSETS,
  });
  assert.ok(btcMatches.some((m) => m.group === 'Markets' && m.label === 'SOL/USDT'));

  const depositMatches = buildGlobalSearchMatches({
    query: 'deposit',
    marketPrices: INITIAL_MARKET_PRICES,
    assets: INITIAL_ASSETS,
  });
  assert.ok(depositMatches.some((m) => m.group === 'Workspace' && m.to === '/deposit'));
});

test('formatMarketPriceDisplay and formatQuantityDisplay apply thousand separators properly', () => {
  assert.equal(formatMarketPriceDisplay(63503.46), '63,503.46');
  assert.equal(formatMarketPriceDisplay(1.428), '1.4280');
  assert.equal(formatMarketPriceDisplay(0.3096), '0.309600');
  assert.equal(formatQuantityDisplay(14300), '14,300');
  assert.equal(formatQuantityDisplay(0.24), '0.24');
});
