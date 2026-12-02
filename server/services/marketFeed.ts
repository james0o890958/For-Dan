import { getDbPool } from '../db';

export const KRAKEN_API_BASE = 'https://api.kraken.com/0/public';
export const MARKET_PROVIDER_NAME = 'Kraken Spot Market Feed';

const ASSET_PAIRS_TTL_MS = 15 * 60 * 1000;
const TICKER_CACHE_TTL_MS = 4 * 1000;

export const DEFAULT_MARKET_PAIRS = [
  'BTC/USDT',
  'ETH/USDT',
  'XRP/USDT',
  'LTC/USDT',
  'BCH/USDT',
  'TRX/USDT',
  'SOL/USDT',
];

const KRAKEN_ASSET_ALIASES: Record<string, string> = {
  XBT: 'BTC',
  XXBT: 'BTC',
  BTC: 'BTC',
  XETH: 'ETH',
  ETH: 'ETH',
  XXRP: 'XRP',
  XRP: 'XRP',
  XLTC: 'LTC',
  LTC: 'LTC',
  BCH: 'BCH',
  XBCH: 'BCH',
  TRX: 'TRX',
  XTRX: 'TRX',
  SOL: 'SOL',
  XSOL: 'SOL',
  USDT: 'USDT',
  ZUSD: 'USD',
  USD: 'USD',
};

export interface KrakenAssetPairInfo {
  altname?: string;
  wsname?: string;
  base: string;
  quote: string;
  status?: string;
}

export interface DiscoveredKrakenPair {
  pairSymbol: string;
  baseAsset: string;
  quoteAsset: string;
  krakenKey: string;
  wsname: string;
  altname: string;
}

export interface MarketTickerSnapshot {
  symbol: string;
  venueSymbol: string;
  price: number;
  change24hPct: number;
  high24h: number;
  low24h: number;
  volume24h: number;
  dataStatus: 'live' | 'unavailable';
  updatedAt: string;
  errorReason?: string;
}

export interface AllTickersSnapshot {
  providerName: string;
  dataStatus: 'live' | 'unavailable';
  syncedAt: string;
  isCached: boolean;
  tickers: MarketTickerSnapshot[];
}

export interface VerifiedLivePriceResult {
  ok: true;
  pairSymbol: string;
  price: number;
  priceText: string;
  sourceName: string;
  fetchedAt: string;
}

export interface UnavailableLivePriceResult {
  ok: false;
  code: 'UNSUPPORTED_PAIR' | 'MARKET_FEED_PAUSED' | 'LIVE_PRICE_UNAVAILABLE' | 'STALE_PRICE';
  message: string;
}

export type FetchLike = typeof fetch;

interface CacheEntry<T> {
  expiresAt: number;
  data: T;
}

const cache = new Map<string, CacheEntry<unknown>>();

export function clearMarketFeedCache(): void {
  cache.clear();
}

function getCached<T>(key: string): T | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.data as T;
}

function setCached<T>(key: string, data: T, ttlMs: number): void {
  cache.set(key, { expiresAt: Date.now() + ttlMs, data });
}

export function normalizeKrakenAssetCode(raw: string): string {
  const cleaned = raw.trim().toUpperCase();
  return KRAKEN_ASSET_ALIASES[cleaned] ?? cleaned;
}

export function normalizePairSymbol(raw: string): string {
  return raw.trim().toUpperCase();
}

export function buildKrakenPairCatalog(
  assetPairsResult: Record<string, KrakenAssetPairInfo>
): Map<string, DiscoveredKrakenPair> {
  const catalog = new Map<string, DiscoveredKrakenPair>();

  for (const [krakenKey, info] of Object.entries(assetPairsResult)) {
    if (!info || typeof info !== 'object') continue;
    // Skip derivative/margin/darkpool pairs (contain "." like BTCUSDT.d or .S/.F)
    if (krakenKey.includes('.')) continue;
    if (info.status && info.status !== 'online') continue;

    const baseAsset = normalizeKrakenAssetCode(info.base || '');
    const quoteAsset = normalizeKrakenAssetCode(info.quote || '');
    if (!baseAsset || !quoteAsset) continue;

    const canonicalPair = `${baseAsset}/${quoteAsset}`;
    const wsname = info.wsname ? String(info.wsname).toUpperCase() : canonicalPair;
    const altname = info.altname ? String(info.altname).toUpperCase() : krakenKey.toUpperCase();

    const candidate: DiscoveredKrakenPair = {
      pairSymbol: canonicalPair,
      baseAsset,
      quoteAsset,
      krakenKey,
      wsname,
      altname,
    };

    const existing = catalog.get(canonicalPair);
    if (!existing) {
      catalog.set(canonicalPair, candidate);
    } else {
      // Prefer exact altname without legacy X/Z prefix or matching canonical wsname
      const candidateScore =
        (candidate.wsname === `${baseAsset}/${quoteAsset}` ? 2 : 0) +
        (candidate.altname === `${baseAsset}${quoteAsset}` ? 1 : 0);
      const existingScore =
        (existing.wsname === `${baseAsset}/${quoteAsset}` ? 2 : 0) +
        (existing.altname === `${baseAsset}${quoteAsset}` ? 1 : 0);
      if (candidateScore > existingScore) {
        catalog.set(canonicalPair, candidate);
      }
    }
  }

  return catalog;
}

export async function fetchKrakenJson<T>(
  url: string,
  fetchFn: FetchLike = fetch,
  timeoutMs = 5000
): Promise<T> {
  const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new Error(`Kraken upstream returned HTTP ${res.status}`);
  }
  const json = (await res.json()) as { error?: string[]; result?: T };
  if (json.error && Array.isArray(json.error) && json.error.length > 0) {
    throw new Error(`Kraken upstream error: ${json.error.join(', ')}`);
  }
  if (!json.result) {
    throw new Error('Kraken upstream returned an empty result payload.');
  }
  return json.result;
}

export async function getKrakenPairCatalog(
  fetchFn: FetchLike = fetch
): Promise<Map<string, DiscoveredKrakenPair>> {
  const cacheKey = 'kraken:asset_pairs';
  if (fetchFn === fetch) {
    const cached = getCached<Map<string, DiscoveredKrakenPair>>(cacheKey);
    if (cached) return cached;
  }

  const rawResult = await fetchKrakenJson<Record<string, KrakenAssetPairInfo>>(
    `${KRAKEN_API_BASE}/AssetPairs`,
    fetchFn,
    6000
  );
  const catalog = buildKrakenPairCatalog(rawResult);
  if (fetchFn === fetch && catalog.size > 0) {
    setCached(cacheKey, catalog, ASSET_PAIRS_TTL_MS);
  }
  return catalog;
}

export async function resolveKrakenPair(
  rawPairSymbol: string,
  fetchFn: FetchLike = fetch
): Promise<
  | { status: 'ok'; pair: DiscoveredKrakenPair }
  | { status: 'malformed' }
  | { status: 'unsupported'; pairSymbol: string }
> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPairSymbol);
  } catch {
    return { status: 'malformed' };
  }

  const normalized = normalizePairSymbol(decoded);
  if (!normalized) return { status: 'malformed' };

  const catalog = await getKrakenPairCatalog(fetchFn);
  const direct = catalog.get(normalized);
  if (direct) return { status: 'ok', pair: direct };

  for (const item of catalog.values()) {
    if (
      item.krakenKey.toUpperCase() === normalized ||
      item.altname === normalized ||
      item.wsname === normalized
    ) {
      return { status: 'ok', pair: item };
    }
  }

  return { status: 'unsupported', pairSymbol: normalized };
}

async function listConfiguredPairsFromDb(): Promise<string[]> {
  const pool = getDbPool();
  if (!pool) return DEFAULT_MARKET_PAIRS;
  try {
    const res = await pool.query<{ symbol: string }>(
      `SELECT symbol FROM public.trading_pairs WHERE is_enabled = TRUE ORDER BY symbol ASC`
    );
    const symbols = res.rows.map((r) => normalizePairSymbol(r.symbol)).filter(Boolean);
    return symbols.length > 0 ? symbols : DEFAULT_MARKET_PAIRS;
  } catch {
    return DEFAULT_MARKET_PAIRS;
  }
}

async function getDbMarketFeedStatus(): Promise<'live' | 'delayed' | 'unavailable'> {
  const pool = getDbPool();
  if (!pool) return 'live';
  try {
    const res = await pool.query<{ provider_status: 'live' | 'delayed' | 'unavailable' }>(
      `SELECT provider_status FROM public.market_settings WHERE id = 1 LIMIT 1`
    );
    return res.rows[0]?.provider_status ?? 'live';
  } catch {
    return 'live';
  }
}

async function persistLiveTickerToDb(ticker: MarketTickerSnapshot): Promise<void> {
  const pool = getDbPool();
  if (!pool || ticker.dataStatus !== 'live' || ticker.price <= 0) return;
  try {
    await pool.query(
      `INSERT INTO public.market_prices (
         pair_symbol, price, change_24h_pct, high_24h, low_24h, volume_24h,
         source_name, data_status, provider_timestamp, fetched_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'live', NOW(), NOW())
       ON CONFLICT (pair_symbol) DO UPDATE SET
         price = EXCLUDED.price,
         change_24h_pct = EXCLUDED.change_24h_pct,
         high_24h = EXCLUDED.high_24h,
         low_24h = EXCLUDED.low_24h,
         volume_24h = EXCLUDED.volume_24h,
         source_name = EXCLUDED.source_name,
         data_status = 'live',
         provider_timestamp = NOW(),
         fetched_at = NOW()`,
      [
        ticker.symbol,
        ticker.price,
        ticker.change24hPct,
        ticker.high24h,
        ticker.low24h,
        ticker.volume24h,
        MARKET_PROVIDER_NAME,
      ]
    );
  } catch {
    // Ignore DB write errors if trading_pairs row doesn't exist or DB isn't migrated yet
  }
}

interface KrakenTickerResult {
  c?: [string, string];
  h?: [string, string];
  l?: [string, string];
  v?: [string, string];
  o?: string;
}

export async function fetchAllKrakenTickers(options?: {
  pairs?: string[];
  fetchFn?: FetchLike;
  skipDb?: boolean;
}): Promise<AllTickersSnapshot> {
  const fetchFn = options?.fetchFn ?? fetch;
  const targetPairs = options?.pairs ?? (await listConfiguredPairsFromDb());
  const cacheKey = `tickers:${targetPairs.join(',')}`;

  if (fetchFn === fetch && !options?.pairs) {
    const cached = getCached<AllTickersSnapshot>(cacheKey);
    if (cached) {
      return { ...cached, isCached: true };
    }
  }

  const nowIso = new Date().toISOString();

  if (!options?.skipDb) {
    const dbFeedStatus = await getDbMarketFeedStatus();
    if (dbFeedStatus === 'unavailable') {
      return {
        providerName: MARKET_PROVIDER_NAME,
        dataStatus: 'unavailable',
        syncedAt: nowIso,
        isCached: false,
        tickers: targetPairs.map((symbol) => ({
          symbol,
          venueSymbol: symbol.replace('/', ''),
          price: 0,
          change24hPct: 0,
          high24h: 0,
          low24h: 0,
          volume24h: 0,
          dataStatus: 'unavailable',
          updatedAt: nowIso,
          errorReason: 'Market data feed is paused in admin settings.',
        })),
      };
    }
  }

  const catalog = await getKrakenPairCatalog(fetchFn);

  // Fetch each verified pair independently so one missing/failing pair cannot break the rest of the feed.
  const settled = await Promise.allSettled(
    targetPairs.map(async (pairSymbol): Promise<MarketTickerSnapshot> => {
      const normalized = normalizePairSymbol(pairSymbol);
      const discovered = catalog.get(normalized);
      if (!discovered) {
        return {
          symbol: normalized,
          venueSymbol: normalized.replace('/', ''),
          price: 0,
          change24hPct: 0,
          high24h: 0,
          low24h: 0,
          volume24h: 0,
          dataStatus: 'unavailable',
          updatedAt: nowIso,
          errorReason: 'Pair is not listed on Kraken spot markets.',
        };
      }

      try {
        const result = await fetchKrakenJson<Record<string, KrakenTickerResult>>(
          `${KRAKEN_API_BASE}/Ticker?pair=${encodeURIComponent(discovered.krakenKey)}`,
          fetchFn,
          5000
        );
        const item =
          result[discovered.krakenKey] ??
          Object.values(result).find((v) => v && typeof v === 'object' && Array.isArray(v.c));

        const lastPrice = item?.c?.[0] ? Number(item.c[0]) : 0;
        if (!Number.isFinite(lastPrice) || lastPrice <= 0) {
          return {
            symbol: normalized,
            venueSymbol: discovered.altname,
            price: 0,
            change24hPct: 0,
            high24h: 0,
            low24h: 0,
            volume24h: 0,
            dataStatus: 'unavailable',
            updatedAt: nowIso,
            errorReason: 'Kraken returned no valid last trade price.',
          };
        }

        const openPrice = item?.o ? Number(item.o) : lastPrice;
        const change24hPct = openPrice > 0 ? ((lastPrice - openPrice) / openPrice) * 100 : 0;
        const snapshot: MarketTickerSnapshot = {
          symbol: normalized,
          venueSymbol: discovered.altname,
          price: lastPrice,
          change24hPct,
          high24h: item?.h?.[1] ? Number(item.h[1]) : lastPrice,
          low24h: item?.l?.[1] ? Number(item.l[1]) : lastPrice,
          volume24h: item?.v?.[1] ? Number(item.v[1]) : 0,
          dataStatus: 'live',
          updatedAt: nowIso,
        };

        if (!options?.skipDb) {
          await persistLiveTickerToDb(snapshot);
        }
        return snapshot;
      } catch (err) {
        return {
          symbol: normalized,
          venueSymbol: discovered.altname,
          price: 0,
          change24hPct: 0,
          high24h: 0,
          low24h: 0,
          volume24h: 0,
          dataStatus: 'unavailable',
          updatedAt: nowIso,
          errorReason: err instanceof Error ? err.message : 'Ticker fetch failed.',
        };
      }
    })
  );

  const tickers = settled.map((res, idx) =>
    res.status === 'fulfilled'
      ? res.value
      : {
          symbol: targetPairs[idx],
          venueSymbol: targetPairs[idx].replace('/', ''),
          price: 0,
          change24hPct: 0,
          high24h: 0,
          low24h: 0,
          volume24h: 0,
          dataStatus: 'unavailable' as const,
          updatedAt: nowIso,
          errorReason: 'Unexpected ticker error.',
        }
  );

  const hasAnyLive = tickers.some((t) => t.dataStatus === 'live' && t.price > 0);
  const payload: AllTickersSnapshot = {
    providerName: MARKET_PROVIDER_NAME,
    dataStatus: hasAnyLive ? 'live' : 'unavailable',
    syncedAt: nowIso,
    isCached: false,
    tickers,
  };

  if (fetchFn === fetch && !options?.pairs && hasAnyLive) {
    setCached(cacheKey, payload, TICKER_CACHE_TTL_MS);
  }

  return payload;
}

/**
 * Fetches an executable, verified live spot price against USDT from Kraken (or fresh DB cache if configured for tests).
 * NEVER returns hardcoded fallback reference quotes.
 */
export async function getVerifiedLivePrice(
  pairSymbol: string,
  options?: {
    maxAgeSeconds?: number;
    preferDbPrice?: boolean;
    fetchFn?: FetchLike;
  }
): Promise<VerifiedLivePriceResult | UnavailableLivePriceResult> {
  const normalized = normalizePairSymbol(pairSymbol);
  const maxAgeSeconds = options?.maxAgeSeconds ?? 30;
  const pool = getDbPool();

  if (pool) {
    const dbStatus = await getDbMarketFeedStatus();
    if (dbStatus === 'unavailable') {
      return {
        ok: false,
        code: 'MARKET_FEED_PAUSED',
        message: 'Market data feed is currently paused by platform administration.',
      };
    }

    if (options?.preferDbPrice) {
      const dbRes = await pool.query<{
        price: string;
        data_status: string;
        fetched_at: string;
        age_seconds: string;
      }>(
        `SELECT price::text AS price, data_status, fetched_at::text AS fetched_at,
                EXTRACT(EPOCH FROM (NOW() - fetched_at))::text AS age_seconds
         FROM public.market_prices
         WHERE pair_symbol = $1
         LIMIT 1`,
        [normalized]
      );
      const row = dbRes.rows[0];
      const numeric = Number(row?.price ?? 0);
      const age = Number(row?.age_seconds ?? Infinity);
      if (row && row.data_status === 'live' && Number.isFinite(numeric) && numeric > 0 && age <= maxAgeSeconds) {
        return {
          ok: true,
          pairSymbol: normalized,
          price: numeric,
          priceText: row.price,
          sourceName: MARKET_PROVIDER_NAME,
          fetchedAt: row.fetched_at,
        };
      }
    }
  }

  const fetchFn = options?.fetchFn ?? fetch;
  try {
    const resolved = await resolveKrakenPair(normalized, fetchFn);
    if (resolved.status !== 'ok') {
      return {
        ok: false,
        code: 'UNSUPPORTED_PAIR',
        message: `Live Kraken market pricing is unavailable for ${normalized}.`,
      };
    }

    const result = await fetchKrakenJson<Record<string, KrakenTickerResult>>(
      `${KRAKEN_API_BASE}/Ticker?pair=${encodeURIComponent(resolved.pair.krakenKey)}`,
      fetchFn,
      5000
    );
    const item =
      result[resolved.pair.krakenKey] ??
      Object.values(result).find((v) => v && typeof v === 'object' && Array.isArray(v.c));

    const priceText = item?.c?.[0] ?? '';
    const price = Number(priceText);
    if (!Number.isFinite(price) || price <= 0) {
      return {
        ok: false,
        code: 'LIVE_PRICE_UNAVAILABLE',
        message: `Kraken did not return a valid executable price for ${normalized}.`,
      };
    }

    const nowIso = new Date().toISOString();
    const openPrice = item?.o ? Number(item.o) : price;
    const change24hPct = openPrice > 0 ? ((price - openPrice) / openPrice) * 100 : 0;
    await persistLiveTickerToDb({
      symbol: normalized,
      venueSymbol: resolved.pair.altname,
      price,
      change24hPct,
      high24h: item?.h?.[1] ? Number(item.h[1]) : price,
      low24h: item?.l?.[1] ? Number(item.l[1]) : price,
      volume24h: item?.v?.[1] ? Number(item.v[1]) : 0,
      dataStatus: 'live',
      updatedAt: nowIso,
    });

    return {
      ok: true,
      pairSymbol: normalized,
      price,
      priceText,
      sourceName: MARKET_PROVIDER_NAME,
      fetchedAt: nowIso,
    };
  } catch (err) {
    // Also check if a fresh non-stale live row exists in market_prices (within maxAgeSeconds)
    if (pool) {
      try {
        const dbRes = await pool.query<{
          price: string;
          data_status: string;
          fetched_at: string;
          age_seconds: string;
        }>(
          `SELECT price::text AS price, data_status, fetched_at::text AS fetched_at,
                  EXTRACT(EPOCH FROM (NOW() - fetched_at))::text AS age_seconds
           FROM public.market_prices
           WHERE pair_symbol = $1
           LIMIT 1`,
          [normalized]
        );
        const row = dbRes.rows[0];
        const numeric = Number(row?.price ?? 0);
        const age = Number(row?.age_seconds ?? Infinity);
        if (row && row.data_status === 'live' && Number.isFinite(numeric) && numeric > 0) {
          if (age <= maxAgeSeconds) {
            return {
              ok: true,
              pairSymbol: normalized,
              price: numeric,
              priceText: row.price,
              sourceName: MARKET_PROVIDER_NAME,
              fetchedAt: row.fetched_at,
            };
          }
          return {
            ok: false,
            code: 'STALE_PRICE',
            message: `Market price for ${normalized} is stale (${Math.round(age)}s old) and Kraken upstream is unreachable.`,
          };
        }
      } catch {
        // Fall through
      }
    }

    return {
      ok: false,
      code: 'LIVE_PRICE_UNAVAILABLE',
      message:
        err instanceof Error
          ? `Live market price unavailable for ${normalized}: ${err.message}`
          : `Live market price unavailable for ${normalized}.`,
    };
  }
}

export async function getAssetUsdtLivePrice(
  assetSymbol: string,
  options?: {
    maxAgeSeconds?: number;
    preferDbPrice?: boolean;
    fetchFn?: FetchLike;
  }
): Promise<VerifiedLivePriceResult | UnavailableLivePriceResult> {
  const sym = assetSymbol.trim().toUpperCase();
  if (sym === 'USDT') {
    return {
      ok: true,
      pairSymbol: 'USDT/USDT',
      price: 1,
      priceText: '1',
      sourceName: 'Settlement Peg (USDT)',
      fetchedAt: new Date().toISOString(),
    };
  }
  return getVerifiedLivePrice(`${sym}/USDT`, options);
}

export async function getMarketHealthSummary(): Promise<{
  status: 'live' | 'degraded' | 'unavailable';
  message: string;
  lastCheckedAt: string;
}> {
  const nowIso = new Date().toISOString();
  const dbStatus = await getDbMarketFeedStatus();
  if (dbStatus === 'unavailable') {
    return {
      status: 'unavailable',
      message: 'Market feed paused by administrator configuration.',
      lastCheckedAt: nowIso,
    };
  }

  try {
    const tickers = await fetchAllKrakenTickers({ skipDb: true });
    const liveCount = tickers.tickers.filter((t) => t.dataStatus === 'live').length;
    if (liveCount === 0) {
      return {
        status: 'unavailable',
        message: 'Kraken public market feed returned no live tickers.',
        lastCheckedAt: nowIso,
      };
    }
    if (liveCount < tickers.tickers.length) {
      return {
        status: 'degraded',
        message: `Kraken live feed active for ${liveCount}/${tickers.tickers.length} configured markets.`,
        lastCheckedAt: nowIso,
      };
    }
    return {
      status: 'live',
      message: `Kraken public REST feed operational (${liveCount} markets active).`,
      lastCheckedAt: nowIso,
    };
  } catch (err) {
    return {
      status: 'unavailable',
      message: err instanceof Error ? err.message : 'Unable to reach Kraken public REST API.',
      lastCheckedAt: nowIso,
    };
  }
}

