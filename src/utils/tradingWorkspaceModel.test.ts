import test from 'node:test';
import assert from 'node:assert/strict';
import { INITIAL_ASSETS, INITIAL_TRADING_PAIRS } from '../data/exchangeSeed';
import {
  applyPercentageShortcut,
  buildOrderPreviewSummary,
  filterWorkspacePairs,
  getPairPrecision,
  resolveTradingBalances,
  validateWorkspaceOrder,
} from './tradingWorkspaceModel';
import { resolveMarketsCatalogRows } from './marketsModel';
import { INITIAL_MARKET_PRICES } from '../data/exchangeSeed';

const btcPair = INITIAL_TRADING_PAIRS[0];
const trxPair = INITIAL_TRADING_PAIRS.find((p) => p.symbol === 'TRX/USDT')!;

test('resolveTradingBalances returns zero balances for empty accounts and real balances when funded', () => {
  const rows = resolveMarketsCatalogRows({
    marketPrices: INITIAL_MARKET_PRICES,
    assets: INITIAL_ASSETS,
    tradingPairs: INITIAL_TRADING_PAIRS,
    watchlistSymbols: ['BTC/USDT'],
    categoryFilter: 'all',
  });

  const emptyBalances = resolveTradingBalances({
    userBalances: [],
    baseAsset: 'BTC',
    quoteAsset: 'USDT',
    assets: INITIAL_ASSETS,
    marketRows: rows,
  });

  assert.equal(emptyBalances.balanceSource, 'account');
  assert.equal(emptyBalances.quoteAvailable, 0);
  assert.equal(emptyBalances.baseAvailable, 0);

  const fundedBalances = resolveTradingBalances({
    userBalances: [
      { id: 'b1', userId: 'u1', assetSymbol: 'USDT', available: 12450, reserved: 0, updatedAt: '' },
      { id: 'b2', userId: 'u1', assetSymbol: 'TRX', available: 500, reserved: 0, updatedAt: '' },
    ],
    baseAsset: 'TRX',
    quoteAsset: 'USDT',
    assets: INITIAL_ASSETS,
    marketRows: rows,
  });
  assert.equal(fundedBalances.balanceSource, 'account');
  assert.equal(fundedBalances.quoteAvailable, 12450);
  assert.equal(fundedBalances.baseAvailable, 500);
});

test('percentage shortcuts produce precision-valid Buy and Sell inputs that never exceed available balance', () => {
  const precision = getPairPrecision(64200, 8);
  const buy100 = applyPercentageShortcut({
    pct: 1,
    side: 'buy',
    orderType: 'limit',
    executionPrice: 64200,
    availableQuote: 12450,
    availableBase: 0.215,
    precision,
  });

  const validation = validateWorkspaceOrder({
    pair: btcPair,
    pairEnabled: true,
    assetEnabled: true,
    side: 'buy',
    orderType: 'limit',
    marketPrice: 64200,
    quoteSource: 'live',
    stopPriceRaw: '',
    limitPriceRaw: '64200',
    quantityRaw: buy100.quantityInput,
    totalRaw: buy100.totalInput,
    availableQuote: 12450,
    availableBase: 0.215,
    balanceSource: 'account',
    precision,
  });

  assert.equal(validation.valid, true, validation.error ?? undefined);
  assert.ok(validation.grossTotalUsdt <= 12450);

  const sell50 = applyPercentageShortcut({
    pct: 0.5,
    side: 'sell',
    orderType: 'market',
    executionPrice: 64200,
    availableQuote: 12450,
    availableBase: 0.215,
    precision,
  });

  const sellVal = validateWorkspaceOrder({
    pair: btcPair,
    pairEnabled: true,
    assetEnabled: true,
    side: 'sell',
    orderType: 'market',
    marketPrice: 64200,
    quoteSource: 'live',
    stopPriceRaw: '',
    limitPriceRaw: '',
    quantityRaw: sell50.quantityInput,
    totalRaw: sell50.totalInput,
    availableQuote: 12450,
    availableBase: 0.215,
    balanceSource: 'account',
    precision,
  });

  assert.equal(sellVal.valid, true, sellVal.error ?? undefined);
  assert.ok(sellVal.quantity <= 0.215);
});

test('validateWorkspaceOrder validates Limit, Market, Stop-Limit, precision, minimum notional, and balances', () => {
  const precision = getPairPrecision(64000, 8);

  // Stop-Limit missing stop price
  const missingStop = validateWorkspaceOrder({
    pair: btcPair,
    pairEnabled: true,
    assetEnabled: true,
    side: 'buy',
    orderType: 'stop_limit',
    marketPrice: 64000,
    quoteSource: 'live',
    stopPriceRaw: '',
    limitPriceRaw: '64500',
    quantityRaw: '0.1',
    totalRaw: '6450',
    availableQuote: 12450,
    availableBase: 0.215,
    balanceSource: 'account',
    precision,
  });
  assert.equal(missingStop.valid, false);
  assert.match(missingStop.error ?? '', /stop trigger price/i);

  // Excess precision check
  const badPrecision = validateWorkspaceOrder({
    pair: btcPair,
    pairEnabled: true,
    assetEnabled: true,
    side: 'buy',
    orderType: 'limit',
    marketPrice: 64000,
    quoteSource: 'live',
    stopPriceRaw: '',
    limitPriceRaw: '64000.123',
    quantityRaw: '0.1',
    totalRaw: '6400',
    availableQuote: 12450,
    availableBase: 0.215,
    balanceSource: 'account',
    precision,
  });
  assert.equal(badPrecision.valid, false);
  assert.match(badPrecision.error ?? '', /decimal places/i);

  // Minimum order notional check
  const belowMin = validateWorkspaceOrder({
    pair: btcPair,
    pairEnabled: true,
    assetEnabled: true,
    side: 'buy',
    orderType: 'limit',
    marketPrice: 64000,
    quoteSource: 'live',
    stopPriceRaw: '',
    limitPriceRaw: '64000',
    quantityRaw: '0.0001',
    totalRaw: '6.4',
    availableQuote: 12450,
    availableBase: 0.215,
    balanceSource: 'account',
    precision,
  });
  assert.equal(belowMin.valid, false);
  assert.match(belowMin.error ?? '', /Minimum order value/i);

  // Valid Stop-Limit Buy with immediate trigger warning
  const validStopLimit = validateWorkspaceOrder({
    pair: btcPair,
    pairEnabled: true,
    assetEnabled: true,
    side: 'buy',
    orderType: 'stop_limit',
    marketPrice: 64000,
    quoteSource: 'reference',
    stopPriceRaw: '63500',
    limitPriceRaw: '63600',
    quantityRaw: '0.1',
    totalRaw: '6360',
    availableQuote: 12450,
    availableBase: 0.215,
    balanceSource: 'account',
    precision,
  });
  assert.equal(validStopLimit.valid, true);
  assert.ok(validStopLimit.warnings.some((w) => /trigger immediately/i.test(w)));
  assert.ok(validStopLimit.warnings.some((w) => /offline reference quotes/i.test(w)));

  const preview = buildOrderPreviewSummary({
    pair: btcPair,
    side: 'buy',
    orderType: 'stop_limit',
    validation: validStopLimit,
    balanceSource: 'account',
    quoteSource: 'reference',
    precision,
  });
  assert.equal(preview.orderTypeLabel, 'Stop-Limit');
  assert.ok(preview.stopPriceFormatted);
  assert.match(preview.executionNotice, /active liquidity venue connection/i);
});

test('filterWorkspacePairs searches by symbol or asset name and respects precision on low-priced pairs', () => {
  const rows = resolveMarketsCatalogRows({
    marketPrices: INITIAL_MARKET_PRICES,
    assets: INITIAL_ASSETS,
    tradingPairs: INITIAL_TRADING_PAIRS,
    watchlistSymbols: ['SOL/USDT'],
    categoryFilter: 'all',
  });

  const solMatches = filterWorkspacePairs(rows, 'solana');
  assert.equal(solMatches.length, 1);
  assert.equal(solMatches[0].symbol, 'SOL/USDT');

  const trxPrecision = getPairPrecision(0.2418, trxPair.baseAsset === 'TRX' ? 6 : 8);
  assert.equal(trxPrecision.priceDecimals, 6);
  assert.equal(trxPrecision.qtyDecimals, 1);
});
