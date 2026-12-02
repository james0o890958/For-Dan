import { Router } from 'express';
import { asyncHandler } from '../middleware/security';
import {
  fetchAllKrakenTickers,
  fetchKrakenJson,
  KRAKEN_API_BASE,
  resolveKrakenPair,
} from '../services/marketFeed';

const router = Router();

const TIMEFRAME_TO_INTERVAL: Record<string, { interval: number }> = {
  '15M': { interval: 15 },
  '1H': { interval: 60 },
  '4H': { interval: 240 },
  '1D': { interval: 1440 },
  '1W': { interval: 10080 },
};

interface CacheEntry<T> {
  expiresAt: number;
  data: T;
}

const cache = new Map<string, CacheEntry<unknown>>();

function getCached<T>(key: string): T | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.data as T;
}

function setCached<T>(key: string, data: T, ttlMs: number) {
  cache.set(key, { expiresAt: Date.now() + ttlMs, data });
}

function formatCandleTimeLabel(openTimeMs: number, timeframe: string): string {
  const d = new Date(openTimeMs);
  if (timeframe === '1D' || timeframe === '1W') {
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }
  if (timeframe === '4H') {
    return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${String(d.getUTCHours()).padStart(2, '0')}:00`;
  }
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

router.get(
  '/tickers',
  asyncHandler(async (_req, res) => {
    try {
      const snapshot = await fetchAllKrakenTickers();
      if (snapshot.dataStatus === 'unavailable' && snapshot.tickers.every((t) => t.dataStatus === 'unavailable')) {
        res.status(503).json({
          ok: false,
          code: 'MARKET_DATA_UNAVAILABLE',
          message: 'Live Kraken spot market tickers are currently unavailable.',
          data: snapshot,
        });
        return;
      }
      res.json({ ok: true, data: snapshot });
    } catch (err) {
      res.status(503).json({
        ok: false,
        code: 'MARKET_DATA_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'Unable to fetch market tickers.',
      });
    }
  })
);

router.get(
  '/:symbol/candles',
  asyncHandler(async (req, res) => {
    let resolved;
    try {
      resolved = await resolveKrakenPair(req.params.symbol);
    } catch (err) {
      res.status(503).json({
        ok: false,
        code: 'CANDLES_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'Unable to verify market pair metadata.',
      });
      return;
    }

    if (resolved.status === 'malformed') {
      res.status(400).json({
        ok: false,
        code: 'INVALID_PAIR_ENCODING',
        message: 'Malformed trading pair encoding.',
      });
      return;
    }
    if (resolved.status === 'unsupported') {
      res.status(404).json({
        ok: false,
        code: 'UNKNOWN_PAIR',
        message: `Pair ${resolved.pairSymbol} is not listed on Kraken spot markets.`,
      });
      return;
    }

    const tfRaw = String(req.query.timeframe || '1H').trim().toUpperCase();
    const tfConfig = TIMEFRAME_TO_INTERVAL[tfRaw] ?? TIMEFRAME_TO_INTERVAL['1H'];
    const effectiveTf = TIMEFRAME_TO_INTERVAL[tfRaw] ? tfRaw : '1H';
    const cacheKey = `candles:${resolved.pair.krakenKey}:${effectiveTf}`;

    const cached = getCached<unknown[]>(cacheKey);
    if (cached) {
      res.json({
        ok: true,
        data: {
          symbol: resolved.pair.pairSymbol,
          timeframe: effectiveTf,
          isCached: true,
          candles: cached,
        },
      });
      return;
    }

    try {
      const result = await fetchKrakenJson<
        Record<string, Array<[number, string, string, string, string, string, string, number]>>
      >(`${KRAKEN_API_BASE}/OHLC?pair=${encodeURIComponent(resolved.pair.krakenKey)}&interval=${tfConfig.interval}`);

      let klines: Array<[number, string, string, string, string, string, string, number]> = [];
      for (const v of Object.values(result)) {
        if (Array.isArray(v)) {
          klines = v;
          break;
        }
      }

      const candles = klines.map((k) => {
        const timestampMs = Number(k[0]) * 1000;
        return {
          timestamp: timestampMs,
          timeLabel: formatCandleTimeLabel(timestampMs, effectiveTf),
          open: Number(k[1]),
          high: Number(k[2]),
          low: Number(k[3]),
          close: Number(k[4]),
          volume: Number(k[6]),
        };
      });

      setCached(cacheKey, candles, 8000);
      res.json({
        ok: true,
        data: {
          symbol: resolved.pair.pairSymbol,
          timeframe: effectiveTf,
          isCached: false,
          candles,
        },
      });
    } catch (err) {
      res.status(503).json({
        ok: false,
        code: 'CANDLES_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'Unable to fetch candlestick data.',
      });
    }
  })
);

router.get(
  '/:symbol/orderbook',
  asyncHandler(async (req, res) => {
    let resolved;
    try {
      resolved = await resolveKrakenPair(req.params.symbol);
    } catch (err) {
      res.status(503).json({
        ok: false,
        code: 'ORDERBOOK_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'Unable to verify market pair metadata.',
      });
      return;
    }

    if (resolved.status === 'malformed') {
      res.status(400).json({
        ok: false,
        code: 'INVALID_PAIR_ENCODING',
        message: 'Malformed trading pair encoding.',
      });
      return;
    }
    if (resolved.status === 'unsupported') {
      res.status(404).json({
        ok: false,
        code: 'UNKNOWN_PAIR',
        message: `Pair ${resolved.pairSymbol} is not listed on Kraken spot markets.`,
      });
      return;
    }

    const limitParam = Math.min(100, Math.max(5, Number(req.query.limit) || 50));
    const cacheKey = `orderbook:${resolved.pair.krakenKey}:${limitParam}`;
    const cached = getCached<Record<string, unknown>>(cacheKey);
    if (cached) {
      res.json({ ok: true, data: { ...cached, isCached: true } });
      return;
    }

    try {
      const result = await fetchKrakenJson<
        Record<
          string,
          {
            bids: Array<[string, string, number]>;
            asks: Array<[string, string, number]>;
          }
        >
      >(`${KRAKEN_API_BASE}/Depth?pair=${encodeURIComponent(resolved.pair.krakenKey)}&count=${limitParam}`);

      let depth: { bids: Array<[string, string, number]>; asks: Array<[string, string, number]> } | undefined;
      for (const v of Object.values(result)) {
        if (v && Array.isArray((v as { bids?: unknown }).bids) && Array.isArray((v as { asks?: unknown }).asks)) {
          depth = v;
          break;
        }
      }

      if (!depth) {
        throw new Error('Order book depth data not found in Kraken response.');
      }

      const bids = depth.bids.map(([p, q]) => [Number(p), Number(q)] as [number, number]);
      const asks = depth.asks.map(([p, q]) => [Number(p), Number(q)] as [number, number]);

      const payload = {
        symbol: resolved.pair.pairSymbol,
        lastUpdateId: Date.now(),
        bids,
        asks,
        updatedAt: new Date().toISOString(),
      };
      setCached(cacheKey, payload, 2500);
      res.json({ ok: true, data: { ...payload, isCached: false } });
    } catch (err) {
      res.status(503).json({
        ok: false,
        code: 'ORDERBOOK_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'Unable to fetch order book depth.',
      });
    }
  })
);

router.get(
  '/:symbol/trades',
  asyncHandler(async (req, res) => {
    let resolved;
    try {
      resolved = await resolveKrakenPair(req.params.symbol);
    } catch (err) {
      res.status(503).json({
        ok: false,
        code: 'TRADES_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'Unable to verify market pair metadata.',
      });
      return;
    }

    if (resolved.status === 'malformed') {
      res.status(400).json({
        ok: false,
        code: 'INVALID_PAIR_ENCODING',
        message: 'Malformed trading pair encoding.',
      });
      return;
    }
    if (resolved.status === 'unsupported') {
      res.status(404).json({
        ok: false,
        code: 'UNKNOWN_PAIR',
        message: `Pair ${resolved.pairSymbol} is not listed on Kraken spot markets.`,
      });
      return;
    }

    const limitParam = Math.min(50, Math.max(5, Number(req.query.limit) || 25));
    const cacheKey = `trades:${resolved.pair.krakenKey}:${limitParam}`;
    const cached = getCached<Record<string, unknown>>(cacheKey);
    if (cached) {
      res.json({ ok: true, data: { ...cached, isCached: true } });
      return;
    }

    try {
      const result = await fetchKrakenJson<
        Record<string, Array<[string, string, number, string, string, string]>>
      >(`${KRAKEN_API_BASE}/Trades?pair=${encodeURIComponent(resolved.pair.krakenKey)}`);

      let rawTrades: Array<[string, string, number, string, string, string]> = [];
      for (const v of Object.values(result)) {
        if (Array.isArray(v)) {
          rawTrades = v;
          break;
        }
      }

      const sortedTrades = rawTrades
        .slice()
        .sort((a, b) => Number(b[2]) - Number(a[2]))
        .slice(0, limitParam);

      const trades = sortedTrades.map((t, idx) => {
        const price = Number(t[0]);
        const qty = Number(t[1]);
        const timeSec = Number(t[2]);
        const timeMs = Math.floor(timeSec * 1000);
        const side = t[3] === 'b' ? ('buy' as const) : ('sell' as const);

        return {
          id: `${timeMs}-${idx}-${t[0]}`,
          symbol: resolved.pair.pairSymbol,
          price,
          quantity: qty,
          quoteAmount: price * qty,
          side,
          timestamp: new Date(timeMs).toISOString(),
        };
      });

      const payload = {
        symbol: resolved.pair.pairSymbol,
        trades,
        updatedAt: new Date().toISOString(),
      };
      setCached(cacheKey, payload, 2500);
      res.json({ ok: true, data: { ...payload, isCached: false } });
    } catch (err) {
      res.status(503).json({
        ok: false,
        code: 'TRADES_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'Unable to fetch recent market trades.',
      });
    }
  })
);

export default router;
