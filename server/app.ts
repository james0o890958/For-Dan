import express, {
  type Express,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
  type Router,
} from 'express';
import path from 'path';
import type { Pool } from 'pg';
import { getEnvConfig } from './config';
import { testDatabaseConnection } from './db';
import { getHostDomainConfigFromEnv, resolveRequestHostContext } from './hostname';
import { requireAuth } from './middleware/auth';
import {
  applyNoStoreHeaders,
  asyncHandler,
  createApiNoStoreMiddleware,
  createCsrfProtectionMiddleware,
  createSetCookieNoStoreMiddleware,
} from './middleware/security';
import adminOpsRoutes, { createAdminOpsRouter } from './routes/adminOps';
import { createAuthRouter, type AuthRouterOptions } from './routes/auth';
import depositsRoutes, { createDepositsRouter } from './routes/deposits';
import marketsRoutes from './routes/markets';
import purchaseOrdersRoutes, { createPurchaseOrdersRouter } from './routes/purchaseOrders';
import referralsRoutes, { createReferralsRouter } from './routes/referrals';
import securityRoutes, { createSecurityRouter } from './routes/security';
import tradingRoutes, { createTradingRouter } from './routes/trading';
import withdrawalsRoutes, { createWithdrawalsRouter } from './routes/withdrawals';
import pushRoutes, { createPushRouter } from './routes/push';
import { getMarketHealthSummary } from './services/marketFeed';
import type { SendPushToUserFn } from './services/pushService';
import type { RealtimeEventBus } from './services/realtimeEvents';
import { testSupabaseAuthHealth } from './supabase';
import type { ProviderHealth } from '../src/types/domain';

export interface CreateApiAppOptions {
  trustedProxyHops?: number | false;
  appUrl?: string | null;
  isProduction?: boolean;
  mainDomain?: string;
  adminDomain?: string;
  mainOrigin?: string;
  adminOrigin?: string;
  authRouter?: Router;
  authRouterOptions?: AuthRouterOptions;
  authMiddleware?: RequestHandler;
  pool?: Pool;
  preferDbPrice?: boolean;
  purchaseOrdersRouter?: Router;
  depositsRouter?: Router;
  tradingRouter?: Router;
  withdrawalsRouter?: Router;
  referralsRouter?: Router;
  adminOpsRouter?: Router;
  pushRouter?: Router;
  sendPushFn?: SendPushToUserFn;
  extraTestRouter?: (app: Express) => void;
  realtimeBus?: RealtimeEventBus;
  checkHealth?: () => Promise<{ databaseConnected: boolean; authReachable: boolean }>;
}

export function createApiApp(options?: CreateApiAppOptions): Express {
  const app = express();
  const env = getEnvConfig();
  const trustedProxyHops =
    options?.trustedProxyHops !== undefined ? options.trustedProxyHops : env.trustedProxyHops;
  const appUrl = options?.appUrl !== undefined ? options.appUrl : env.appUrl;
  const isProduction =
    options?.isProduction !== undefined ? options.isProduction : env.isProduction;
  const hostDomainConfig = getHostDomainConfigFromEnv({
    mainDomain: options?.mainDomain,
    adminDomain: options?.adminDomain,
    mainOrigin: options?.mainOrigin,
    adminOrigin: options?.adminOrigin,
  });

  app.set('etag', false);
  app.set('trust proxy', trustedProxyHops);
  app.use((req, _res, next) => {
    req.hostContext = resolveRequestHostContext(req, hostDomainConfig, trustedProxyHops);
    next();
  });
  app.use(createSetCookieNoStoreMiddleware());
  app.use('/api', createApiNoStoreMiddleware());
  app.use(express.json({ limit: '1mb' }));

  app.use(
    '/api',
    createCsrfProtectionMiddleware({
      getConfig: () => ({
        trustedProxyHops,
        appUrl,
        isProduction,
        mainDomain: hostDomainConfig.mainDomain,
        adminDomain: hostDomainConfig.adminDomain,
        mainOrigin: hostDomainConfig.mainOrigin,
        adminOrigin: hostDomainConfig.adminOrigin,
      }),
    })
  );

  // Enforce strict hostname separation for all administrative API routes
  app.use('/api/admin', (req, res, next) => {
    const hostContext =
      req.hostContext ?? resolveRequestHostContext(req, hostDomainConfig, trustedProxyHops);
    if (hostContext.mode === 'main') {
      res.status(403).json({
        ok: false,
        code: 'ADMIN_HOST_REQUIRED',
        message: 'Administrative APIs are not accessible on the main customer domain.',
        redirectUrl: `${hostContext.adminOrigin}/login`,
      });
      return;
    }
    next();
  });

  app.get(
    '/api/health',
    asyncHandler(async (_req, res) => {
      let databaseConnected = false;
      let authReachable = false;

      if (options?.checkHealth) {
        const result = await options.checkHealth();
        databaseConnected = result.databaseConnected;
        authReachable = result.authReachable;
      } else {
        const [dbHealth, authHealth] = await Promise.all([
          testDatabaseConnection(),
          testSupabaseAuthHealth(),
        ]);
        databaseConnected = dbHealth.connected;
        authReachable = authHealth.reachable;
      }

      const healthy = databaseConnected && authReachable;

      res.json({
        ok: true,
        status: healthy ? 'healthy' : 'degraded',
        checks: {
          database: databaseConnected ? 'ok' : 'unavailable',
          auth: authReachable ? 'ok' : 'unavailable',
        },
        timestamp: new Date().toISOString(),
      });
    })
  );

  const mountedAuth =
    options?.authRouter ??
    createAuthRouter(
      options?.sendPushFn && !options?.authRouterOptions?.sendPushFn
        ? { ...options?.authRouterOptions, sendPushFn: options.sendPushFn }
        : options?.authRouterOptions
    );
  app.use('/api/auth', mountedAuth);
  app.use('/api/markets', marketsRoutes);
  const mountedSecurity = options?.authMiddleware
    ? createSecurityRouter({ authMiddleware: options.authMiddleware })
    : securityRoutes;
  app.use('/api/admin/security', mountedSecurity);

  const mountedPurchaseOrders =
    options?.purchaseOrdersRouter ??
    (options?.pool || options?.authMiddleware || options?.sendPushFn
      ? createPurchaseOrdersRouter({
          pool: options.pool,
          authMiddleware: options.authMiddleware,
          preferDbPrice: options.preferDbPrice,
          sendPushFn: options.sendPushFn,
        })
      : purchaseOrdersRoutes);
  const mountedDeposits =
    options?.depositsRouter ??
    (options?.pool || options?.authMiddleware || options?.realtimeBus || options?.sendPushFn
      ? createDepositsRouter({
          pool: options.pool,
          authMiddleware: options.authMiddleware,
          realtimeBus: options.realtimeBus,
          sendPushFn: options.sendPushFn,
        })
      : depositsRoutes);
  const mountedTrading =
    options?.tradingRouter ??
    (options?.pool || options?.authMiddleware || options?.preferDbPrice !== undefined || options?.sendPushFn
      ? createTradingRouter({
          pool: options.pool,
          authMiddleware: options.authMiddleware,
          preferDbPrice: options.preferDbPrice,
          sendPushFn: options.sendPushFn,
        })
      : tradingRoutes);
  const mountedWithdrawals =
    options?.withdrawalsRouter ??
    (options?.pool || options?.authMiddleware || options?.preferDbPrice !== undefined || options?.sendPushFn
      ? createWithdrawalsRouter({
          pool: options.pool,
          authMiddleware: options.authMiddleware,
          preferDbPrice: options.preferDbPrice,
          sendPushFn: options.sendPushFn,
        })
      : withdrawalsRoutes);
  const mountedReferrals =
    options?.referralsRouter ??
    (options?.pool || options?.authMiddleware || options?.sendPushFn
      ? createReferralsRouter({
          pool: options.pool,
          authMiddleware: options.authMiddleware,
          sendPushFn: options.sendPushFn,
        })
      : referralsRoutes);
  const mountedAdminOps =
    options?.adminOpsRouter ??
    (options?.pool || options?.authMiddleware || options?.sendPushFn
      ? createAdminOpsRouter({
          pool: options.pool,
          authMiddleware: options.authMiddleware,
          sendPushFn: options.sendPushFn,
        })
      : adminOpsRoutes);

  const mountedPush =
    options?.pushRouter ??
    (options?.pool || options?.authMiddleware
      ? createPushRouter({
          pool: options.pool,
          authMiddleware: options.authMiddleware,
        })
      : pushRoutes);

  app.use('/api', mountedPurchaseOrders);
  app.use('/api', mountedDeposits);
  app.use('/api', mountedTrading);
  app.use('/api', mountedWithdrawals);
  app.use('/api', mountedReferrals);
  app.use('/api', mountedAdminOps);
  app.use('/api', mountedPush);

  app.get(
    '/api/providers/health',
    asyncHandler(async (_req, res) => {
      const marketSummary = await getMarketHealthSummary().catch(() => ({
        status: 'degraded' as const,
        message: 'Live Kraken market feed check unavailable.',
        lastCheckedAt: new Date().toISOString(),
      }));

      const providers: ProviderHealth[] = [
        {
          id: 'prov-market',
          name: 'Kraken Public Market Feed',
          category: 'market_data',
          status:
            marketSummary.status === 'live'
              ? 'connected'
              : marketSummary.status === 'degraded'
                ? 'degraded'
                : 'offline',
          requiredPhase: 'Operational',
          details: marketSummary.message,
          lastCheckedAt: marketSummary.lastCheckedAt,
        },
        {
          id: 'prov-custody',
          name: 'Treasury & Custody Settlement',
          category: 'custody',
          status: 'connected',
          requiredPhase: 'Internal Ledger Settlement',
          details: 'Deposit addresses are assigned by administrators; valid withdrawals are processed internally against available company inventory.',
          lastCheckedAt: new Date().toISOString(),
        },
        {
          id: 'prov-liquidity',
          name: 'Internal Inventory Trading Engine',
          category: 'liquidity',
          status: 'connected',
          requiredPhase: 'Operational',
          details: 'Instant buy, sell, and convert executions settle against company inventory at live Kraken quotes.',
          lastCheckedAt: new Date().toISOString(),
        },
        {
          id: 'prov-kyt',
          name: 'Duplicate-Hash & Address Controls',
          category: 'kyt_indexer',
          status: 'connected',
          requiredPhase: 'Operational',
          details: 'Transaction hash uniqueness checks and network regex controls enforced before crediting.',
          lastCheckedAt: new Date().toISOString(),
        },
        {
          id: 'prov-kyc',
          name: 'Compliance KYC Review Desk',
          category: 'kyc_sanctions',
          status: 'connected',
          requiredPhase: 'Operational',
          details: 'Document verification and withdrawal eligibility screening managed by compliance staff.',
          lastCheckedAt: new Date().toISOString(),
        },
      ];

      res.json({
        ok: true,
        providers,
      });
    })
  );

  app.post(
    '/api/deposits/address',
    options?.authMiddleware ?? requireAuth,
    (_req, res) => {
      res.status(503).json({
        ok: false,
        code: 'DEPOSIT_ADDRESS_ADMIN_ASSIGNED',
        message:
          'Automated self-service address provisioning is disabled. Deposit addresses are assigned directly by platform administration.',
      });
    }
  );

  if (options?.extraTestRouter) {
    options.extraTestRouter(app);
  }

  app.all('/api/*', (_req, res) => {
    res.status(404).json({
      ok: false,
      code: 'NOT_FOUND',
      message: 'API endpoint not found.',
    });
  });

  // Centralized API error handler: sanitizes unexpected errors and malformed JSON payloads
  app.use('/api', (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    applyNoStoreHeaders(res);
    if (
      err instanceof SyntaxError &&
      typeof err === 'object' &&
      err !== null &&
      'status' in err &&
      (err as { status?: number }).status === 400
    ) {
      res.status(400).json({
        ok: false,
        code: 'INVALID_JSON',
        message: 'Malformed JSON request payload.',
      });
      return;
    }

    console.error(`[API Error] ${req.method} ${req.originalUrl}:`, err);
    if (res.headersSent) return;
    res.status(500).json({
      ok: false,
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected server error occurred. Please try again later.',
    });
  });

  return app;
}
