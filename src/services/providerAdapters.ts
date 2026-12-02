import type {
  KytStatus,
  MarketPrice,
  ProviderHealth,
  TradeSide,
} from '../types/domain';

export interface ProviderCallResult<T> {
  ok: boolean;
  code: 'OK' | 'PROVIDER_NOT_CONFIGURED' | 'VALIDATION_ERROR' | 'UPSTREAM_ERROR';
  message: string;
  data?: T;
}

export interface CustodyDepositAddressResult {
  custodyVaultId: string;
  address: string;
  memoOrTag: string | null;
}

export interface CustodyBroadcastResult {
  custodyTxId: string;
  txHash: string;
}

export interface ICustodyProvider {
  readonly providerName: string;
  readonly isConfigured: boolean;
  getOrCreateDepositAddress(params: {
    userId: string;
    assetSymbol: string;
    networkCode: string;
  }): Promise<ProviderCallResult<CustodyDepositAddressResult>>;
  submitWithdrawal(params: {
    withdrawalId: string;
    assetSymbol: string;
    networkCode: string;
    destinationAddress: string;
    memoOrTag: string | null;
    netAmount: number;
    idempotencyKey: string;
  }): Promise<ProviderCallResult<CustodyBroadcastResult>>;
}

export interface VenueOrderExecutionResult {
  venueName: string;
  venueOrderId: string;
  venueTradeId: string;
  executedPrice: number;
  filledBaseQty: number;
  filledQuoteAmount: number;
  status: 'FILLED' | 'PARTIALLY_FILLED' | 'REJECTED';
  rejectReason: string | null;
}

export interface ILiquidityProvider {
  readonly providerName: string;
  readonly isConfigured: boolean;
  submitMarketOrder(params: {
    clientOrderId: string;
    venueSymbol: string;
    side: TradeSide;
    requestedAmount: number;
  }): Promise<ProviderCallResult<VenueOrderExecutionResult>>;
}

export interface IMarketDataProvider {
  readonly providerName: string;
  readonly isConfigured: boolean;
  fetchLatestQuotes(symbols: string[]): Promise<ProviderCallResult<MarketPrice[]>>;
}

export interface IKytProvider {
  readonly providerName: string;
  readonly isConfigured: boolean;
  screenTransaction(params: {
    networkCode: string;
    txHash?: string;
    address: string;
    direction: 'inbound' | 'outbound';
  }): Promise<ProviderCallResult<{ kytStatus: KytStatus; riskScore: number }>>;
}

export interface IKycProvider {
  readonly providerName: string;
  readonly isConfigured: boolean;
  createApplicantSession(params: {
    userId: string;
    fullName: string;
    country: string;
  }): Promise<ProviderCallResult<{ applicantId: string }>>;
}

/**
 * Integration Boundary Adapters:
 * Explicitly return PROVIDER_NOT_CONFIGURED rather than fabricating addresses,
 * transactions, balances, or external executions.
 */
export const unconfiguredCustodyProvider: ICustodyProvider = {
  providerName: 'External Custody Vault (Manual Settlement)',
  isConfigured: false,
  async getOrCreateDepositAddress() {
    return {
      ok: false,
      code: 'PROVIDER_NOT_CONFIGURED',
      message:
        'Automated custody address provisioning is not enabled. Assigned platform addresses are managed in Operations.',
    };
  },
  async submitWithdrawal() {
    return {
      ok: false,
      code: 'PROVIDER_NOT_CONFIGURED',
      message:
        'Automated MPC broadcast is not enabled. Approved withdrawals are settled manually by Finance Operations.',
    };
  },
};

export const unconfiguredLiquidityProvider: ILiquidityProvider = {
  providerName: 'Internal Company Inventory Desk',
  isConfigured: false,
  async submitMarketOrder() {
    return {
      ok: false,
      code: 'PROVIDER_NOT_CONFIGURED',
      message:
        'External order routing is disabled. Instant trades execute against internal platform inventory.',
    };
  },
};

export const unconfiguredMarketDataProvider: IMarketDataProvider = {
  providerName: 'Kraken Public Market Feed',
  isConfigured: false,
  async fetchLatestQuotes() {
    return {
      ok: false,
      code: 'PROVIDER_NOT_CONFIGURED',
      message: 'Live market quotes are currently unavailable.',
    };
  },
};

export const INITIAL_PROVIDER_HEALTH: ProviderHealth[] = [
  {
    id: 'prov-market',
    name: 'Kraken Public Market Data (REST)',
    category: 'market_data',
    status: 'connected',
    requiredPhase: 'Active',
    details: 'Live 24h tickers, candles, order book depth, and recent trades via Kraken public API.',
    lastCheckedAt: null,
  },
  {
    id: 'prov-custody',
    name: 'External Custody & Automated Payouts',
    category: 'custody',
    status: 'not_configured',
    requiredPhase: 'Manual Operations',
    details: 'Deposit addresses and withdrawal settlements are reviewed and processed manually by platform admins.',
    lastCheckedAt: null,
  },
  {
    id: 'prov-liquidity',
    name: 'Internal Desk & Company Inventory',
    category: 'liquidity',
    status: 'connected',
    requiredPhase: 'Active',
    details: 'Instant Buy, Sell, and Convert orders settle atomically against tracked company inventory.',
    lastCheckedAt: null,
  },
  {
    id: 'prov-kyt',
    name: 'Transaction Verification & Compliance Desk',
    category: 'kyt_indexer',
    status: 'not_configured',
    requiredPhase: 'Manual Operations',
    details: 'Deposits and withdrawal risk checks are audited manually in Admin Operations.',
    lastCheckedAt: null,
  },
  {
    id: 'prov-kyc',
    name: 'Identity Verification (KYC) Review Desk',
    category: 'kyc_sanctions',
    status: 'connected',
    requiredPhase: 'Active',
    details: 'Customer identity documents are submitted and reviewed directly in Compliance Operations.',
    lastCheckedAt: null,
  },
];
