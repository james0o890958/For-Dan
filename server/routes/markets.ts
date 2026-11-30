import { Router } from 'express';
import { asyncHandler } from '../middleware/security';

const router = Router();

const KRAKEN_API_BASE = 'https://api.kraken.com/0/public';

const SUPPORTED_PAIRS: Record<string, { krakenPair: string; base: string; quote: string }> = {
  'BTC/USDT': { krakenPair: 'XBTUSDT', base: 'BTC', quote: 'USDT' },
  'ETH/USDT': { krakenPair: 'ETHUSDT', base: 'ETH', quote: 'USDT' },
  'XRP/USDT': { krakenPair: 'XRPUSDT', base: 'XRP', quote: 'USDT' },
  'LTC/USDT': { krakenPair: 'LTCUSDT', base: 'LTC', quote: 'USDT' },
  'BCH/USDT': { krakenPair: 'BCHUSDT', base: 'BCH', quote: 'USDT' },
  'TRX/USDT': { krakenPair: 'TRXUSDT', base: 'TRX', quote: 'USDT' },
  'SOL/USDT': { krakenPair: 'SOLUSDT', base: 'SOL', quote: 'USDT' },
};

const TIMEFRAME_TO_INTERVAL: Record<string, { interval: number; limit: number }> = {
  '15M': { interval: 15, limit: 48 },
  '1H': { interval: 60, limit: 48 },
  '4H': { interval: 240, limit: 48 },
  '1D': { interval: 1440, limit: 45 },
  '1W': { interval: 10080, limit: 36 },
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

type PairResolutionResult =
  | { status: 'ok'; pairSymbol: string; krakenPair: string }
  | { status: 'malformed' }
  | { status: 'unknown' };

function resolvePairSymbol(rawSymbol: string): PairResolutionResult {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSymbol);
  } catch {
    return { status: 'malformed' };
  }

  const normalized = decoded.trim().toUpperCase();
  if (SUPPORTED_PAIRS[normalized]) {
    return { status: 'ok', pairSymbol: normalized, krakenPair: SUPPORTED_PAIRS[normalized].krakenPair };
  }
  const byKraken = Object.entries(SUPPORTED_PAIRS).find(([, info]) => info.krakenPair === normalized);
  if (byKraken) {
    return { status: 'ok', pairSymbol: byKraken[0], krakenPair: byKraken[1].krakenPair };
  }
  return { status: 'unknown' };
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

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 5000): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new Error(`Market upstream returned HTTP ${res.status}`);
  }
  const json = (await res.json()) as { error?: string[]; result?: unknown };
  if (json.error && Array.isArray(json.error) && json.error.length > 0) {
    throw new Error(`Kraken upstream error: ${json.error.join(', ')}`);
  }
  return json as T;
}

router.get(
  '/tickers',
  asyncHandler(async (_req, res) => {
    const cacheKey = 'tickers:all';
    const cached = getCached<{
      providerName: string;
      dataStatus: 'live';
      syncedAt: string;
      tickers: unknown[];
    }>(cacheKey);
    if (cached) {
      res.json({ ok: true, data: { ...cached, isCached: true } });
      return;
    }

    try {
      const krakenPairs = Object.values(SUPPORTED_PAIRS).map((p) => p.krakenPair).join(',');
      const raw = await fetchJsonWithTimeout<{
        result: Record<
          string,
          {
            a: [string, string, string];
            b: [string, string, string];
            c: [string, string];
            v: [string, string];
            p: [string, string];
            h: [string, string];
            l: [string, string];
            o: string;
          }
        >;
      }>(`${KRAKEN_API_BASE}/Ticker?pair=${krakenPairs}`);

      const resultMap = new Map<string, any>();
      if (raw.result) {
        for (const [k, v] of Object.entries(raw.result)) {
          resultMap.set(k.toUpperCase(), v);
        }
      }

      const nowIso = new Date().toISOString();

      const tickers = Object.entries(SUPPORTED_PAIRS).map(([pairSymbol, info]) => {
        const item =
          resultMap.get(info.krakenPair) ||
          Array.from(resultMap.entries()).find(([k]) => k.includes(info.base))?.[1];

        const lastPrice = item ? Number(item.c[0]) : 0;
        const openPrice = item && item.o ? Number(item.o) : lastPrice;
        const change24hPct = openPrice > 0 ? ((lastPrice - openPrice) / openPrice) * 100 : 0;

        return {
          symbol: pairSymbol,
          venueSymbol: info.krakenPair,
          price: lastPrice,
          change24hPct,
          high24h: item && item.h ? Number(item.h[1]) : lastPrice,
          low24h: item && item.l ? Number(item.l[1]) : lastPrice,
          volume24h: item && item.v ? Number(item.v[1]) : 0,
          dataStatus: item && lastPrice > 0 ? ('live' as const) : ('unavailable' as const),
          updatedAt: nowIso,
        };
      });

      const payload = {
        providerName: 'Kraken Spot Market Feed',
        dataStatus: 'live' as const,
        syncedAt: nowIso,
        tickers,
      };
      setCached(cacheKey, payload, 4000);
      res.json({ ok: true, data: { ...payload, isCached: false } });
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
    const resolved = resolvePairSymbol(req.params.symbol);
    if (resolved.status === 'malformed') {
      res.status(400).json({
        ok: false,
        code: 'INVALID_PAIR_ENCODING',
        message: 'Malformed trading pair encoding.',
      });
      return;
    }
    if (resolved.status === 'unknown') {
      res.status(404).json({ ok: false, code: 'UNKNOWN_PAIR', message: 'Unsupported trading pair.' });
      return;
    }

    const tfRaw = String(req.query.timeframe || '1H').trim().toUpperCase();
    const tfConfig = TIMEFRAME_TO_INTERVAL[tfRaw] ?? TIMEFRAME_TO_INTERVAL['1H'];
    const effectiveTf = TIMEFRAME_TO_INTERVAL[tfRaw] ? tfRaw : '1H';
    const cacheKey = `candles:${resolved.krakenPair}:${effectiveTf}`;

    const cached = getCached<unknown[]>(cacheKey);
    if (cached) {
      res.json({
        ok: true,
        data: {
          symbol: resolved.pairSymbol,
          timeframe: effectiveTf,
          isCached: true,
          candles: cached,
        },
      });
      return;
    }

    try {
      const raw = await fetchJsonWithTimeout<{
        result: Record<string, Array<[number, string, string, string, string, string, string, number]>>;
      }>(`${KRAKEN_API_BASE}/OHLC?pair=${resolved.krakenPair}&interval=${tfConfig.interval}`);

      let klines: Array<[number, string, string, string, string, string, string, number]> = [];
      if (raw.result) {
        for (const [k, v] of Object.entries(raw.result)) {
          if (Array.isArray(v)) {
            klines = v;
            break;
          }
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
          symbol: resolved.pairSymbol,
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
    const resolved = resolvePairSymbol(req.params.symbol);
    if (resolved.status === 'malformed') {
      res.status(400).json({
        ok: false,
        code: 'INVALID_PAIR_ENCODING',
        message: 'Malformed trading pair encoding.',
      });
      return;
    }
    if (resolved.status === 'unknown') {
      res.status(404).json({ ok: false, code: 'UNKNOWN_PAIR', message: 'Unsupported trading pair.' });
      return;
    }

    const limitParam = Math.min(100, Math.max(5, Number(req.query.limit) || 50));
    const cacheKey = `orderbook:${resolved.krakenPair}:${limitParam}`;
    const cached = getCached<Record<string, unknown>>(cacheKey);
    if (cached) {
      res.json({ ok: true, data: { ...cached, isCached: true } });
      return;
    }

    try {
      const raw = await fetchJsonWithTimeout<{
        result: Record<
          string,
          {
            bids: Array<[string, string, number]>;
            asks: Array<[string, string, number]>;
          }
        >;
      }>(`${KRAKEN_API_BASE}/Depth?pair=${resolved.krakenPair}&count=${limitParam}`);

      let depth: { bids: Array<[string, string, number]>; asks: Array<[string, string, number]> } | undefined;
      if (raw.result) {
        for (const v of Object.values(raw.result)) {
          if (v && Array.isArray((v as any).bids) && Array.isArray((v as any).asks)) {
            depth = v as any;
            break;
          }
        }
      }

      if (!depth) {
        throw new Error('Order book depth data not found in Kraken response.');
      }

      const bids = depth.bids.map(([p, q]) => [Number(p), Number(q)] as [number, number]);
      const asks = depth.asks.map(([p, q]) => [Number(p), Number(q)] as [number, number]);

      const payload = {
        symbol: resolved.pairSymbol,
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
    const resolved = resolvePairSymbol(req.params.symbol);
    if (resolved.status === 'malformed') {
      res.status(400).json({
        ok: false,
        code: 'INVALID_PAIR_ENCODING',
        message: 'Malformed trading pair encoding.',
      });
      return;
    }
    if (resolved.status === 'unknown') {
      res.status(404).json({ ok: false, code: 'UNKNOWN_PAIR', message: 'Unsupported trading pair.' });
      return;
    }

    const limitParam = Math.min(50, Math.max(5, Number(req.query.limit) || 25));
    const cacheKey = `trades:${resolved.krakenPair}:${limitParam}`;
    const cached = getCached<Record<string, unknown>>(cacheKey);
    if (cached) {
      res.json({ ok: true, data: { ...cached, isCached: true } });
      return;
    }

    try {
      const raw = await fetchJsonWithTimeout<{
        result: Record<string, Array<[string, string, number, string, string, string]>>;
      }>(`${KRAKEN_API_BASE}/Trades?pair=${resolved.krakenPair}`);

      let rawTrades: Array<[string, string, number, string, string, string]> = [];
      if (raw.result) {
        for (const v of Object.values(raw.result)) {
          if (Array.isArray(v)) {
            rawTrades = v as any;
            break;
          }
        }
      }

      const sortedTrades = rawTrades
        .slice()
        .sort((a, b) => b[2] - a[2])
        .slice(0, limitParam);

      const trades = sortedTrades.map((t, idx) => {
        const price = Number(t[0]);
        const qty = Number(t[1]);
        const timeSec = Number(t[2]);
        const timeMs = Math.floor(timeSec * 1000);
        const side = t[3] === 'b' ? ('buy' as const) : ('sell' as const);

        return {
          id: `${timeMs}-${idx}-${t[0]}`,
          symbol: resolved.pairSymbol,
          price,
          quantity: qty,
          quoteAmount: price * qty,
          side,
          timestamp: new Date(timeMs).toISOString(),
        };
      });

      const payload = {
        symbol: resolved.pairSymbol,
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
