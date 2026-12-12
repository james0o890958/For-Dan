import type {
  AdminAuditLog,
  AdminReferralsPayload,
  AppRole,
  Asset,
  CompanyInventoryItem,
  ConversionRecord,
  DepositAddress,
  DepositAddressRequest,
  DepositRecord,
  KycSubmission,
  LedgerEntry,
  LedgerTransaction,
  ManualPurchaseOrder,
  ManualPurchaseVerificationChecklist,
  MarketDataStatus,
  MarketSettings,
  NetworkConfig,
  NotificationCampaign,
  NotificationItem,
  PriceQuoteRecord,
  Profile,
  ReceivingAddress,
  ReconciliationRun,
  ReferralMePayload,
  ReferralSettings,
  SpotOrder,
  Trade,
  TradingPair,
  UserRoleRecord,
  WalletBalance,
  WithdrawalRequest,
} from '../types/domain';
import type { LedgerAdjustmentInput, SendCampaignInput } from './platformService';

export interface AuthSecurityEventRecord {
  id: string;
  eventType: 'register' | 'login_success' | 'login_failure';
  userId: string | null;
  identifierAttempted: string | null;
  ipAddress: string | null;
  ipVersion: 4 | 6 | null;
  ipSource: string;
  isGeolocationApproximate: boolean;
  locationNotice: string;
  countryCode: string | null;
  countryName: string | null;
  regionState: string | null;
  approximateCity: string | null;
  isp: string | null;
  asn: string | null;
  asnOrganization: string | null;
  deviceType: string;
  operatingSystem: string;
  browser: string;
  userAgentSummary: string;
  ipIntelProvider: string;
  ipIntelStatus: string;
  ipIntelError: string | null;
  vpnDetectionStatus: string;
  proxyDetectionStatus: string;
  torDetectionStatus: string;
  isVpn: boolean | null;
  isProxy: boolean | null;
  isResidentialProxy: boolean | null;
  isDatacenterProxy: boolean | null;
  isTor: boolean | null;
  createdAt: string;
}

export interface SecurityProviderStatusPayload {
  provider: string;
  endpoint: string;
  configured: boolean;
  trustedProxyHops: number;
  cacheEntries: number;
  locationNotice: string;
  capabilities: {
    geolocationApproximate: boolean;
    ispAndAsn: boolean;
    vpnProxyTorDetection: Record<string, unknown>;
  };
}

export interface SecurityEventsPayload {
  source: 'database' | 'runtime';
  locationNotice: string;
  events: AuthSecurityEventRecord[];
}

export interface ApiResult<T> {
  ok: boolean;
  status: number;
  code?: string;
  message: string;
  data?: T;
}

async function apiRequest<T>(
  path: string,
  options?: {
    method?: string;
    body?: unknown;
    idempotencyKey?: string;
  }
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {};
  if (options?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options?.idempotencyKey?.trim()) {
    headers['Idempotency-Key'] = options.idempotencyKey.trim();
  }

  try {
    const res = await fetch(path, {
      method: options?.method ?? 'GET',
      headers,
      credentials: 'include',
      cache: 'no-store',
      body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const json = (await res.json().catch(() => null)) as {
      ok?: boolean;
      code?: string;
      message?: string;
      data?: T;
    } | null;

    const ok = Boolean(res.ok && json?.ok);
    const fallbackMessage = ok
      ? 'Request succeeded.'
      : `Request failed (HTTP ${res.status}).`;

    return {
      ok,
      status: res.status,
      code: json?.code,
      message: json?.message || fallbackMessage,
      data: json?.data,
    };
  } catch {
    return {
      ok: false,
      status: 0,
      code: 'NETWORK_ERROR',
      message: 'Backend API service is unreachable. Please verify connectivity and try again.',
    };
  }
}

export interface WalletSummaryPayload {
  profile: Profile;
  role: AppRole;
  balances: WalletBalance[];
  depositAddresses: DepositAddress[];
  depositAddressRequests?: DepositAddressRequest[];
  assets: Asset[];
  networks: NetworkConfig[];
  tradingPairs: TradingPair[];
  notifications: NotificationItem[];
  marketSettings?: MarketSettings | null;
}

export interface TransactionsPayload {
  transactions: LedgerTransaction[];
  entries: LedgerEntry[];
}

export interface AdminCustomersPayload {
  profiles: Profile[];
  userRoles: UserRoleRecord[];
}

export interface AdminLedgerPayload {
  walletBalances: WalletBalance[];
  ledgerTransactions: LedgerTransaction[];
  ledgerEntries: LedgerEntry[];
  auditLogs: AdminAuditLog[];
}

export interface InventoryMovementRecord {
  id: string;
  assetSymbol: string;
  movementType: string;
  bucket: string;
  deltaAmount: number;
  balanceAfter: number;
  summary: string;
  createdBy: string | null;
  createdAt: string;
}

export interface AdminInventoryPayload {
  inventory: CompanyInventoryItem[];
  movements: InventoryMovementRecord[];
}

export interface AdminTradingSummaryPayload {
  spotOrders: SpotOrder[];
  trades: Trade[];
  conversions: ConversionRecord[];
}

export interface AdminBootstrapPayload {
  marketSettings: MarketSettings | null;
  kycSubmissions: KycSubmission[];
  reconciliationRuns: ReconciliationRun[];
  notificationCampaigns: NotificationCampaign[];
}

export interface ExecuteQuotePayload {
  kind: 'spot' | 'convert';
  idempotentReplay: boolean;
  order?: SpotOrder;
  trade?: Trade | null;
  conversion?: ConversionRecord;
}

export const exchangeApi = {
  // Customer wallet, profile, security, KYC, notifications & ledger
  fetchWalletSummary: () => apiRequest<WalletSummaryPayload>('/api/wallet/summary'),
  fetchTransactions: () => apiRequest<TransactionsPayload>('/api/transactions'),
  updateProfile: (payload: { fullName: string; phone?: string | null; preferredLanguage: string }) =>
    apiRequest<Profile>('/api/account/profile', { method: 'PATCH', body: payload }),
  setupTwoFactor: () =>
    apiRequest<{
      manualEntryKey: string;
      otpauthUri: string;
      qrCodeDataUrl: string;
    }>('/api/account/2fa/setup', {
      method: 'POST',
    }),
  verifyTwoFactorSetup: (code: string) =>
    apiRequest<{ twoFactorEnabled: boolean }>('/api/account/2fa/verify', {
      method: 'POST',
      body: { code },
    }),
  disableTwoFactor: (currentPassword: string, code: string) =>
    apiRequest<{ twoFactorEnabled: boolean }>('/api/account/2fa/disable', {
      method: 'POST',
      body: { currentPassword, code },
    }),
  fetchCustomerKyc: () => apiRequest<KycSubmission[]>('/api/kyc'),
  submitKyc: (payload: {
    fullName: string;
    country: string;
    documentType: KycSubmission['documentType'];
    documentNumber: string;
  }) => apiRequest<KycSubmission>('/api/kyc', { method: 'POST', body: payload }),
  markNotificationRead: (id: string) =>
    apiRequest<NotificationItem>(`/api/notifications/${encodeURIComponent(id)}/read`, {
      method: 'PATCH',
    }),
  markAllNotificationsRead: () =>
    apiRequest<{ updatedCount: number }>('/api/notifications/read-all', { method: 'POST' }),

  // Web Push device subscription
  getPushPublicKey: () => apiRequest<{ publicKey: string }>('/api/push/public-key'),
  subscribePush: (subscription: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  }) =>
    apiRequest<{ id: string; endpoint: string }>('/api/push/subscribe', {
      method: 'POST',
      body: { subscription },
    }),
  unsubscribePush: (endpoint: string) =>
    apiRequest<{ deleted: boolean }>('/api/push/subscribe', {
      method: 'DELETE',
      body: { endpoint },
    }),

  // Customer deposits
  fetchCustomerDeposits: () => apiRequest<DepositRecord[]>('/api/deposits'),
  fetchCustomerDepositAddressRequests: () =>
    apiRequest<DepositAddressRequest[]>('/api/deposits/address-requests'),
  requestDepositAddress: (payload: { assetSymbol: string; networkCode: string }) =>
    apiRequest<DepositAddressRequest>('/api/deposits/address-requests', {
      method: 'POST',
      body: payload,
    }),
  submitDeposit: (payload: {
    assetSymbol: string;
    networkCode: string;
    amount: number;
    txHash: string;
    idempotencyKey?: string;
  }) => {
    const { idempotencyKey, ...body } = payload;
    return apiRequest<DepositRecord>('/api/deposits', {
      method: 'POST',
      body,
      idempotencyKey,
    });
  },

  // Customer simplified internal trading & asset conversion
  fetchCustomerOrders: () => apiRequest<SpotOrder[]>('/api/trading/orders'),
  fetchCustomerTrades: () => apiRequest<Trade[]>('/api/trading/trades'),
  fetchCustomerConversions: () => apiRequest<ConversionRecord[]>('/api/trading/conversions'),
  requestTradingQuote: (payload: {
    kind: 'buy' | 'sell' | 'convert';
    pairSymbol?: string;
    fromAsset?: string;
    toAsset?: string;
    amount: number;
  }) => apiRequest<PriceQuoteRecord>('/api/trading/quote', { method: 'POST', body: payload }),
  executeTradingQuote: (payload: {
    quoteId: string;
    amount: number;
    idempotencyKey: string;
  }) =>
    apiRequest<ExecuteQuotePayload>('/api/trading/execute', {
      method: 'POST',
      body: payload,
      idempotencyKey: payload.idempotencyKey,
    }),

  // Customer withdrawals
  fetchCustomerWithdrawals: () => apiRequest<WithdrawalRequest[]>('/api/withdrawals'),
  submitWithdrawalRequest: (payload: {
    assetSymbol: string;
    networkCode: string;
    destinationAddress: string;
    memoOrTag?: string;
    grossAmount: number;
    twoFactorCode?: string;
    currentPassword?: string;
    idempotencyKey?: string;
  }) =>
    apiRequest<WithdrawalRequest>('/api/withdrawals', {
      method: 'POST',
      body: payload,
      idempotencyKey: payload.idempotencyKey,
    }),
  cancelWithdrawalRequest: (withdrawalId: string, idempotencyKey?: string) =>
    apiRequest<WithdrawalRequest>(`/api/withdrawals/${encodeURIComponent(withdrawalId)}/cancel`, {
      method: 'POST',
      idempotencyKey,
    }),

  // Customer & public referrals
  fetchReferralSettings: () => apiRequest<ReferralSettings>('/api/referrals/settings'),
  fetchMyReferrals: () => apiRequest<ReferralMePayload>('/api/referrals/me'),

  // Customer manual crypto purchases
  fetchCustomerReceivingAddresses: () =>
    apiRequest<ReceivingAddress[]>('/api/purchase-orders/receiving-addresses'),
  fetchCustomerPurchaseOrders: () =>
    apiRequest<ManualPurchaseOrder[]>('/api/purchase-orders'),
  createPurchaseOrder: (payload: {
    pairSymbol: string;
    orderType: 'MARKET' | 'LIMIT';
    requestedQuoteAmount: number;
    limitPrice?: number | null;
    receivingAddressId: string;
    idempotencyKey?: string;
  }) => {
    const { idempotencyKey, ...body } = payload;
    return apiRequest<ManualPurchaseOrder>('/api/purchase-orders', {
      method: 'POST',
      body,
      idempotencyKey,
    });
  },
  submitPurchasePayment: (
    orderId: string,
    payload: {
      paymentTxHash: string;
      actualAmountSent: number;
      paymentNote?: string;
      idempotencyKey?: string;
    }
  ) => {
    const { idempotencyKey, ...body } = payload;
    return apiRequest<ManualPurchaseOrder>(
      `/api/purchase-orders/${encodeURIComponent(orderId)}/payment`,
      { method: 'POST', body, idempotencyKey }
    );
  },
  cancelPurchaseOrder: (orderId: string, reason?: string, idempotencyKey?: string) =>
    apiRequest<ManualPurchaseOrder>(
      `/api/purchase-orders/${encodeURIComponent(orderId)}/cancel`,
      { method: 'POST', body: { reason }, idempotencyKey }
    ),

  // Admin customers, ledger, deposits, inventory & operations
  fetchAdminBootstrap: () => apiRequest<AdminBootstrapPayload>('/api/admin/bootstrap'),
  fetchAdminKyc: (status?: KycSubmission['status']) => {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return apiRequest<KycSubmission[]>(`/api/admin/kyc${qs}`);
  },
  fetchAdminCustomers: () => apiRequest<AdminCustomersPayload>('/api/admin/customers'),
  fetchAdminLedger: () => apiRequest<AdminLedgerPayload>('/api/admin/ledger'),
  fetchAdminInventory: () => apiRequest<AdminInventoryPayload>('/api/admin/inventory'),
  fetchAdminTradingSummary: () => apiRequest<AdminTradingSummaryPayload>('/api/admin/trading/summary'),
  fetchAdminDeposits: () => apiRequest<DepositRecord[]>('/api/admin/deposits'),
  fetchAdminDepositAddresses: () => apiRequest<DepositAddress[]>('/api/admin/deposits/addresses'),
  fetchAdminDepositAddressRequests: () =>
    apiRequest<DepositAddressRequest[]>('/api/admin/deposits/address-requests'),
  assignDepositAddress: (payload: {
    userId: string;
    assetSymbol: string;
    networkCode: string;
    address: string;
    memoOrTag?: string;
    requestId?: string;
  }) => apiRequest<DepositAddress>('/api/admin/deposits/addresses', { method: 'POST', body: payload }),
  cancelDepositAddressRequest: (requestId: string, reason?: string) =>
    apiRequest<DepositAddressRequest>(`/api/admin/deposits/address-requests/${encodeURIComponent(requestId)}/cancel`, {
      method: 'POST',
      body: { reason },
    }),
  confirmDepositFinality: (depositId: string, confirmations?: number, idempotencyKey?: string) =>
    apiRequest<DepositRecord>(
      `/api/admin/deposits/${encodeURIComponent(depositId)}/confirm-finality`,
      {
        method: 'POST',
        body: confirmations !== undefined ? { confirmations } : {},
        idempotencyKey,
      }
    ),
  reviewDeposit: (
    depositId: string,
    decision: 'approved' | 'rejected',
    adminNote: string,
    idempotencyKey?: string
  ) =>
    apiRequest<DepositRecord>(`/api/admin/deposits/${encodeURIComponent(depositId)}/review`, {
      method: 'POST',
      body: { decision, adminNote },
      idempotencyKey,
    }),

  // Admin withdrawals
  fetchAdminWithdrawals: () => apiRequest<WithdrawalRequest[]>('/api/admin/withdrawals'),
  reviewAdminWithdrawal: (
    withdrawalId: string,
    decision: 'approved' | 'rejected',
    note: string,
    idempotencyKey?: string
  ) =>
    apiRequest<WithdrawalRequest>(
      `/api/admin/withdrawals/${encodeURIComponent(withdrawalId)}/review`,
      { method: 'POST', body: { decision, note }, idempotencyKey }
    ),
  refundAdminWithdrawal: (withdrawalId: string, reason?: string, idempotencyKey?: string) =>
    apiRequest<WithdrawalRequest>(
      `/api/admin/withdrawals/${encodeURIComponent(withdrawalId)}/refund`,
      { method: 'POST', body: { reason }, idempotencyKey }
    ),

  // Admin adjustments, inventory, catalog, customers, KYC, notifications, roles & reconciliation
  postAdminAdjustment: (payload: {
    userId: string;
    assetSymbol: string;
    direction: LedgerAdjustmentInput['direction'];
    amount: number;
    reasonCode: string;
    note: string;
    idempotencyKey?: string;
    sourceAccount?: string;
    reversalOfTxId?: string;
    approvalRequestId?: string;
    fundingRecordId?: string;
    reconciliationRunId?: string;
  }) =>
    apiRequest<{
      transaction: LedgerTransaction;
      entry: LedgerEntry;
      availableAfter: number;
    }>('/api/admin/adjustments', {
      method: 'POST',
      body: payload,
      idempotencyKey: payload.idempotencyKey,
    }),
  adjustCompanyInventory: (payload: {
    assetSymbol: string;
    direction: 'credit' | 'debit' | 'config_only';
    amount?: number;
    note: string;
    tradingEnabled?: boolean;
    minThreshold?: number;
    idempotencyKey?: string;
    approvalRequestId?: string;
    fundingRecordId?: string;
    reconciliationRunId?: string;
  }) =>
    apiRequest<CompanyInventoryItem>('/api/admin/inventory/adjust', {
      method: 'POST',
      body: payload,
      idempotencyKey: payload.idempotencyKey,
    }),
  updateAdminAsset: (assetId: string, patch: Partial<Asset>) =>
    apiRequest<Asset>(`/api/admin/assets/${encodeURIComponent(assetId)}`, {
      method: 'PATCH',
      body: patch,
    }),
  updateAdminPair: (pairId: string, patch: Partial<TradingPair>) =>
    apiRequest<TradingPair>(`/api/admin/pairs/${encodeURIComponent(pairId)}`, {
      method: 'PATCH',
      body: patch,
    }),
  updateAdminNetwork: (networkId: string, patch: Partial<NetworkConfig>) =>
    apiRequest<NetworkConfig>(`/api/admin/networks/${encodeURIComponent(networkId)}`, {
      method: 'PATCH',
      body: patch,
    }),
  updateAdminMarketSettings: (patch: {
    providerName?: string;
    providerStatus?: MarketDataStatus;
    refreshIntervalSeconds?: number;
  }) => apiRequest<MarketSettings>('/api/admin/market-settings', { method: 'PATCH', body: patch }),
  updateCustomerStatus: (userId: string, accountStatus: Profile['accountStatus']) =>
    apiRequest<{ userId: string; accountStatus: Profile['accountStatus'] }>(
      `/api/admin/customers/${encodeURIComponent(userId)}/status`,
      { method: 'PATCH', body: { accountStatus } }
    ),
  reviewAdminKyc: (kycId: string, decision: 'approved' | 'rejected', reason?: string) =>
    apiRequest<KycSubmission>(`/api/admin/kyc/${encodeURIComponent(kycId)}/review`, {
      method: 'POST',
      body: { decision, reason },
    }),
  sendAdminNotificationCampaign: (payload: {
    title: string;
    message: string;
    category: SendCampaignInput['category'];
    recipientType: SendCampaignInput['recipientType'];
    kycFilter?: string;
    statusFilter?: string;
    individualUserId?: string;
  }) => apiRequest<NotificationCampaign>('/api/admin/notifications', { method: 'POST', body: payload }),
  updateAdminUserRole: (userId: string, role: AppRole) =>
    apiRequest<UserRoleRecord>(`/api/admin/roles/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      body: { role },
    }),
  runAdminReconciliation: () => apiRequest<ReconciliationRun[]>('/api/admin/reconcile', { method: 'POST' }),

  // Admin referrals
  fetchAdminReferrals: (params?: { status?: string; q?: string }) => {
    const query = new URLSearchParams();
    if (params?.status && params.status !== 'ALL') query.set('status', params.status);
    if (params?.q?.trim()) query.set('q', params.q.trim());
    const qs = query.toString();
    return apiRequest<AdminReferralsPayload>(`/api/admin/referrals${qs ? `?${qs}` : ''}`);
  },
  updateReferralSettings: (payload: {
    isEnabled: boolean;
    rewardAsset: string;
    rewardAmount: number;
  }) => apiRequest<ReferralSettings>('/api/admin/referrals/settings', { method: 'PATCH', body: payload }),
  decideReferral: (
    referralId: string,
    payload: { action: 'approve_reward' | 'mark_ineligible'; note?: string; idempotencyKey?: string }
  ) => {
    const { idempotencyKey, ...body } = payload;
    return apiRequest<void>(`/api/admin/referrals/${encodeURIComponent(referralId)}/decision`, {
      method: 'POST',
      body,
      idempotencyKey,
    });
  },

  // Admin manual crypto purchases & receiving addresses
  fetchAdminReceivingAddresses: () =>
    apiRequest<ReceivingAddress[]>('/api/admin/purchase-orders/receiving-addresses'),
  saveReceivingAddress: (payload: {
    id?: string;
    assetSymbol: string;
    networkCode: string;
    address: string;
    memoOrTag?: string;
    label?: string;
    isActive?: boolean;
  }) =>
    apiRequest<ReceivingAddress>('/api/admin/purchase-orders/receiving-addresses', {
      method: 'POST',
      body: payload,
    }),
  toggleReceivingAddressStatus: (addressId: string, isActive: boolean, note?: string) =>
    apiRequest<ReceivingAddress>(
      `/api/admin/purchase-orders/receiving-addresses/${encodeURIComponent(addressId)}/status`,
      { method: 'PATCH', body: { isActive, note } }
    ),
  fetchAdminPurchaseOrders: () =>
    apiRequest<ManualPurchaseOrder[]>('/api/admin/purchase-orders'),
  reviewManualPurchaseOrder: (
    orderId: string,
    payload: {
      targetStatus: 'UNDER_REVIEW' | 'APPROVED' | 'REJECTED';
      checklist?: Partial<ManualPurchaseVerificationChecklist>;
      adminRemark?: string;
      rejectionReason?: string;
      expectedVersion?: number;
      idempotencyKey?: string;
    }
  ) => {
    const { idempotencyKey, ...body } = payload;
    return apiRequest<ManualPurchaseOrder>(
      `/api/admin/purchase-orders/${encodeURIComponent(orderId)}/review`,
      { method: 'POST', body, idempotencyKey }
    );
  },
  fulfilManualPurchaseOrder: (
    orderId: string,
    payload: {
      finalCryptoAmount?: number;
      finalFeeUsdt?: number;
      adminRemark?: string;
      expectedVersion?: number;
      idempotencyKey?: string;
    }
  ) => {
    const { idempotencyKey, ...body } = payload;
    return apiRequest<ManualPurchaseOrder>(
      `/api/admin/purchase-orders/${encodeURIComponent(orderId)}/fulfil`,
      { method: 'POST', body, idempotencyKey }
    );
  },

  // Admin security & login activity
  fetchSecurityProviderStatus: () =>
    apiRequest<SecurityProviderStatusPayload>('/api/security/provider-status'),
  fetchAdminSecurityEvents: (limit = 100, eventType?: string) => {
    const q = new URLSearchParams();
    q.set('limit', String(limit));
    if (eventType && eventType !== 'ALL') q.set('eventType', eventType);
    return apiRequest<SecurityEventsPayload>(`/api/security/events?${q.toString()}`);
  },
};
