import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  INITIAL_ASSETS,
  INITIAL_AUDIT_LOGS,
  INITIAL_DEPOSIT_ADDRESSES,
  INITIAL_DEPOSITS,
  INITIAL_KYC_SUBMISSIONS,
  INITIAL_LEDGER_ENTRIES,
  INITIAL_LEDGER_TRANSACTIONS,
  INITIAL_MANUAL_PURCHASE_ORDERS,
  INITIAL_MARKET_PRICES,
  INITIAL_MARKET_SETTINGS,
  INITIAL_NETWORKS,
  INITIAL_NOTIFICATIONS,
  INITIAL_NOTIFICATION_CAMPAIGNS,
  INITIAL_PROFILES,
  INITIAL_RECEIVING_ADDRESSES,
  INITIAL_RECONCILIATION_RUNS,
  INITIAL_SPOT_ORDERS,
  INITIAL_TRADES,
  INITIAL_TRADING_PAIRS,
  INITIAL_USER_ROLES,
  INITIAL_WALLET_BALANCES,
  INITIAL_WITHDRAWALS,
} from '../data/exchangeSeed';
import {
  exchangeService,
  type LedgerAdjustmentInput,
  type RegisterInput,
  type SendCampaignInput,
  type SpotTradeInput,
  type WithdrawalRequestInput,
} from '../services/platformService';
import {
  exchangeApi,
  type ApiResult,
  type ExecuteQuotePayload,
  type InventoryMovementRecord,
} from '../services/exchangeApi';
import {
  INITIAL_PROVIDER_HEALTH,
  unconfiguredCustodyProvider,
} from '../services/providerAdapters';
import { unsubscribePushBestEffortOnLogout } from '../utils/webPushClient';
import type {
  AccountStatus,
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
  MarketPrice,
  MarketSettings,
  NetworkConfig,
  NotificationCampaign,
  NotificationCategory,
  NotificationItem,
  PriceQuoteRecord,
  Profile,
  ProviderHealth,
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
import {
  applyDepositApproval,
  applyWithdrawalApprovalDecision,
  finalizeWithdrawalCompletion,
  previewWithdrawal,
  refundReservedWithdrawal,
} from '../utils/exchangeEngine';
import {
  cancelManualPurchaseOrderRecord,
  createManualPurchaseOrderRecord,
  fulfilManualPurchaseOrderRecord,
  reviewManualPurchaseOrderRecord,
  submitManualPurchasePayment,
  toggleReceivingAddressStatusRecord,
  upsertReceivingAddressRecord,
} from '../utils/manualPurchaseEngine';
import {
  calculateSpotBuyPreview,
  calculateSpotSellPreview,
  formatQty,
  roundAmount,
} from '../utils/tradingMath';
import {
  parseStoredWatchlist,
  toggleWatchlistSymbol,
  WATCHLIST_STORAGE_KEY,
} from '../utils/overviewModel';
import { getFrontendHostConfig, resolveTrustedRedirectUrl } from '../utils/hostnameRouting';
import { deriveEffectiveKycStatus, getLatestKycSubmissionsByUser } from '../utils/kycStatus';

export interface ActionResult {
  ok: boolean;
  message: string;
  code?: string;
  redirectUrl?: string;
  requiresEmailVerification?: boolean;
  email?: string;
  resendCooldownSeconds?: number;
  retryAfterSeconds?: number;
  recoveryToken?: string;
  expiresInSeconds?: number;
}

export interface TotpSetupPayload {
  manualEntryKey: string;
  otpauthUri: string;
  qrCodeDataUrl: string;
}

interface AppStateContextValue {
  theme: 'dark' | 'light';
  toggleTheme: () => void;
  language: string;
  setLanguage: (lang: string) => void;
  hideBalances: boolean;
  toggleHideBalances: () => void;

  // Auth & Role (backed by Supabase Auth & PostgreSQL user_roles)
  currentUserId: string | null;
  currentProfile: Profile | null;
  currentRole: AppRole;
  isAdmin: boolean;
  authLoading: boolean;
  backendMode: boolean;
  backendSyncing: boolean;
  backendSyncError: string | null;
  refreshAccountData: () => Promise<void>;
  login: (identifier: string, password: string) => Promise<ActionResult & { role?: AppRole }>;
  register: (input: RegisterInput) => Promise<ActionResult>;
  verifyEmailCode: (
    email: string,
    code: string
  ) => Promise<ActionResult & { role?: AppRole }>;
  resendVerificationCode: (email: string) => Promise<ActionResult>;
  logout: () => Promise<void>;
  recoverPassword: (identifier: string) => Promise<ActionResult>;
  verifyRecoveryCode: (identifier: string, code: string) => Promise<ActionResult>;
  resetRecoveredPassword: (
    recoveryToken: string,
    newPassword: string
  ) => Promise<ActionResult>;
  updatePassword: (currentPassword: string, newPassword: string) => Promise<ActionResult>;

  // Collections
  profiles: Profile[];
  customerProfiles: Profile[];
  userRoles: UserRoleRecord[];
  assets: Asset[];
  networks: NetworkConfig[];
  tradingPairs: TradingPair[];
  marketPrices: MarketPrice[];
  marketSettings: MarketSettings;
  marketLoading: boolean;
  marketFeedIsCached: boolean;
  marketFeedError: string | null;
  refreshMarketTickers: () => Promise<void>;
  watchlist: string[];
  toggleWatchlist: (symbol: string) => void;
  isWatchlisted: (symbol: string) => boolean;
  providerHealth: ProviderHealth[];
  reconciliationRuns: ReconciliationRun[];
  walletBalances: WalletBalance[];
  depositAddresses: DepositAddress[];
  depositAddressRequests: DepositAddressRequest[];
  deposits: DepositRecord[];
  withdrawals: WithdrawalRequest[];
  kycSubmissions: KycSubmission[];
  spotOrders: SpotOrder[];
  trades: Trade[];
  conversions: ConversionRecord[];
  companyInventory: CompanyInventoryItem[];
  inventoryMovements: InventoryMovementRecord[];
  referralSettings: ReferralSettings | null;
  referralMe: ReferralMePayload | null;
  adminReferrals: AdminReferralsPayload | null;
  ledgerTransactions: LedgerTransaction[];
  ledgerEntries: LedgerEntry[];
  notificationCampaigns: NotificationCampaign[];
  notifications: NotificationItem[];
  auditLogs: AdminAuditLog[];
  receivingAddresses: ReceivingAddress[];
  activeReceivingAddresses: ReceivingAddress[];
  manualPurchaseOrders: ManualPurchaseOrder[];

  // Derived for current user
  currentUserBalances: WalletBalance[];
  currentUserKyc: KycSubmission | null;
  currentUserDepositAddresses: DepositAddress[];
  currentUserDepositAddressRequests: DepositAddressRequest[];
  currentUserDeposits: DepositRecord[];
  currentUserWithdrawals: WithdrawalRequest[];
  currentUserOrders: SpotOrder[];
  currentUserManualPurchaseOrders: ManualPurchaseOrder[];
  currentUserTrades: Trade[];
  currentUserConversions: ConversionRecord[];
  currentUserTransactions: LedgerTransaction[];
  currentUserNotifications: NotificationItem[];
  unreadNotificationsCount: number;

  // Customer actions
  updateCustomerProfile: (updates: { fullName: string; phone?: string; preferredLanguage: string }) => Promise<ActionResult>;
  setupTwoFactor: () => Promise<ActionResult & { setup?: TotpSetupPayload }>;
  verifyTwoFactorSetup: (code: string) => Promise<ActionResult>;
  disableTwoFactor: (currentPassword: string, code: string) => Promise<ActionResult>;
  submitKyc: (payload: {
    fullName: string;
    country: string;
    documentType: 'National ID' | 'Passport' | 'Driver License';
    documentNumber: string;
  }) => Promise<ActionResult>;
  requestDepositAddress: (payload: { assetSymbol: string; networkCode: string }) => Promise<ActionResult>;
  cancelDepositAddressRequest: (requestId: string, reason?: string) => Promise<ActionResult>;
  submitDeposit: (payload: { assetSymbol: string; networkCode: string; amount: number; txHash: string }) => Promise<ActionResult>;
  requestWithdrawal: (input: WithdrawalRequestInput) => Promise<ActionResult>;
  cancelWithdrawal: (withdrawalId: string) => Promise<ActionResult>;
  requestTradeQuote: (input: {
    kind: 'buy' | 'sell' | 'convert';
    pairSymbol?: string;
    fromAsset?: string;
    toAsset?: string;
    amount: number;
  }) => Promise<ActionResult & { quote?: PriceQuoteRecord }>;
  executeTradeQuote: (input: {
    quoteId: string;
    amount: number;
    idempotencyKey?: string;
  }) => Promise<ActionResult & { execution?: ExecuteQuotePayload }>;
  submitSpotOrder: (input: SpotTradeInput) => Promise<ActionResult>;
  createManualPurchaseOrder: (input: {
    pairSymbol: string;
    orderType: 'MARKET' | 'LIMIT';
    requestedQuoteAmount: number;
    limitPrice?: number | null;
    receivingAddressId: string;
  }) => Promise<ActionResult & { order?: ManualPurchaseOrder }>;
  submitManualPurchasePaymentDetails: (input: {
    orderId: string;
    paymentTxHash: string;
    actualAmountSent: number;
    paymentNote?: string;
  }) => Promise<ActionResult & { order?: ManualPurchaseOrder }>;
  cancelManualPurchaseOrder: (orderId: string, reason?: string) => Promise<ActionResult>;
  markNotificationRead: (notificationId: string) => Promise<void>;
  markAllNotificationsRead: () => Promise<void>;

  // Admin actions
  toggleCustomerAccountStatus: (customerUserId: string, nextStatus: AccountStatus, reason: string) => Promise<ActionResult>;
  reviewKyc: (submissionId: string, decision: 'approved' | 'rejected', rejectionReason?: string) => Promise<ActionResult>;
  confirmDepositFinality: (depositId: string, confirmations?: number) => Promise<ActionResult>;
  reviewDeposit: (depositId: string, decision: 'approved' | 'rejected', adminNote: string) => Promise<ActionResult>;
  assignDepositAddress: (payload: { userId: string; assetSymbol: string; networkCode: string; address: string; memoOrTag?: string; requestId?: string }) => Promise<ActionResult>;
  saveReceivingAddress: (payload: {
    id?: string;
    assetSymbol: string;
    networkCode: string;
    address: string;
    memoOrTag?: string;
    label?: string;
    isActive?: boolean;
  }) => Promise<ActionResult & { receivingAddress?: ReceivingAddress }>;
  toggleReceivingAddressStatus: (addressId: string, isActive: boolean, note?: string) => Promise<ActionResult>;
  reviewManualPurchaseOrder: (input: {
    orderId: string;
    targetStatus: 'UNDER_REVIEW' | 'APPROVED' | 'REJECTED';
    checklist?: Partial<ManualPurchaseVerificationChecklist>;
    adminRemark?: string;
    rejectionReason?: string;
    expectedVersion?: number;
  }) => Promise<ActionResult & { order?: ManualPurchaseOrder }>;
  fulfilManualPurchaseOrder: (input: {
    orderId: string;
    finalCryptoAmount?: number;
    finalFeeUsdt?: number;
    adminRemark?: string;
    expectedVersion?: number;
  }) => Promise<ActionResult & { order?: ManualPurchaseOrder }>;
  reviewWithdrawal: (withdrawalId: string, decision: 'approved' | 'rejected', note: string) => Promise<ActionResult>;
  dispatchApprovedWithdrawal: (withdrawalId: string) => Promise<ActionResult>;
  finalizeWithdrawalRecord: (withdrawalId: string) => ActionResult;
  refundFailedWithdrawal: (withdrawalId: string, reason: string) => Promise<ActionResult>;
  updateNetworkConfig: (
    networkId: string,
    updates: {
      requiredConfirmations: number;
      minDeposit: number;
      minWithdrawal: number;
      networkFee: number;
      platformFee: number;
      isDepositEnabled: boolean;
      isWithdrawalEnabled: boolean;
    }
  ) => Promise<ActionResult>;
  createLedgerAdjustment: (input: LedgerAdjustmentInput) => Promise<ActionResult>;
  adjustCompanyInventory: (input: {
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
  }) => Promise<ActionResult>;
  updateAsset: (assetId: string, updates: { isEnabled: boolean; name: string; description: string }) => Promise<ActionResult>;
  updateTradingPair: (
    pairId: string,
    updates: {
      isEnabled: boolean;
      feeRate: number;
      minOrderUsdt: number;
      maxOrderUsdt?: number;
      buySpreadBps?: number;
      sellSpreadBps?: number;
      buyEnabled?: boolean;
      sellEnabled?: boolean;
    }
  ) => Promise<ActionResult>;
  updateMarketSettings: (updates: { providerStatus: MarketDataStatus; refreshIntervalSeconds: number }) => Promise<ActionResult>;
  sendNotificationCampaign: (input: SendCampaignInput) => Promise<ActionResult>;
  updateAdminRole: (userId: string, nextRole: AppRole) => Promise<ActionResult>;
  runBalanceReconciliation: () => Promise<ActionResult>;
  refreshAdminReferrals: (params?: { status?: string; q?: string }) => Promise<void>;
  updateReferralSettings: (payload: {
    isEnabled: boolean;
    rewardAsset: string;
    rewardAmount: number;
  }) => Promise<ActionResult>;
  decideReferral: (
    referralId: string,
    action: 'approve_reward' | 'mark_ineligible',
    note?: string
  ) => Promise<ActionResult>;
}

const AppStateContext = createContext<AppStateContextValue | null>(null);

export const AppStateProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      const saved = localStorage.getItem('app_theme');
      return saved === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });
  const [language, setLanguageState] = useState<string>('English');
  const [hideBalances, setHideBalances] = useState<boolean>(false);

  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [authLoading, setAuthLoading] = useState<boolean>(true);
  const [backendMode, setBackendMode] = useState<boolean>(false);
  const [backendSyncing, setBackendSyncing] = useState<boolean>(false);
  const [backendSyncError, setBackendSyncError] = useState<string | null>(null);

  const pendingIdempotencyKeysRef = useRef<Map<string, { sig: string; key: string }>>(new Map());
  const inFlightFinancialOpsRef = useRef<Map<string, Promise<ApiResult<unknown>>>>(new Map());

  const createFreshIdempotencyKey = (prefix: string): string => {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  };

  const runIdempotentApiCall = <T,>(
    slotKey: string,
    payloadSig: string,
    explicitKey: string | undefined,
    prefix: string,
    runner: (idempotencyKey: string) => Promise<ApiResult<T>>
  ): Promise<ApiResult<T>> => {
    const inFlightKey = `${slotKey}::${payloadSig}`;
    const existingInFlight = inFlightFinancialOpsRef.current.get(inFlightKey);
    if (existingInFlight) {
      return existingInFlight as Promise<ApiResult<T>>;
    }

    let keyToUse = explicitKey?.trim() || '';
    if (!keyToUse) {
      const cached = pendingIdempotencyKeysRef.current.get(slotKey);
      if (cached && cached.sig === payloadSig) {
        keyToUse = cached.key;
      } else {
        keyToUse = createFreshIdempotencyKey(prefix);
        pendingIdempotencyKeysRef.current.set(slotKey, { sig: payloadSig, key: keyToUse });
      }
    }

    const promise = (async () => {
      try {
        const res = await runner(keyToUse);
        const shouldClear =
          res.ok ||
          (res.status >= 400 &&
            res.status < 500 &&
            res.status !== 408 &&
            res.status !== 429);
        if (shouldClear && !explicitKey?.trim()) {
          const current = pendingIdempotencyKeysRef.current.get(slotKey);
          if (current?.key === keyToUse) {
            pendingIdempotencyKeysRef.current.delete(slotKey);
          }
        }
        return res;
      } finally {
        inFlightFinancialOpsRef.current.delete(inFlightKey);
      }
    })();

    inFlightFinancialOpsRef.current.set(inFlightKey, promise as Promise<ApiResult<unknown>>);
    return promise;
  };
  const [profiles, setProfiles] = useState<Profile[]>(INITIAL_PROFILES);
  const [userRoles, setUserRoles] = useState<UserRoleRecord[]>(INITIAL_USER_ROLES);
  const [assets, setAssets] = useState<Asset[]>(INITIAL_ASSETS);
  const [networks, setNetworks] = useState<NetworkConfig[]>(INITIAL_NETWORKS);
  const [tradingPairs, setTradingPairs] = useState<TradingPair[]>(INITIAL_TRADING_PAIRS);
  const [marketPrices, setMarketPrices] = useState<MarketPrice[]>(INITIAL_MARKET_PRICES);
  const [marketSettings, setMarketSettings] = useState<MarketSettings>(INITIAL_MARKET_SETTINGS);
  const [marketLoading, setMarketLoading] = useState<boolean>(true);
  const [marketFeedIsCached, setMarketFeedIsCached] = useState<boolean>(false);
  const [marketFeedError, setMarketFeedError] = useState<string | null>(null);
  const [watchlist, setWatchlist] = useState<string[]>(() => {
    try {
      return parseStoredWatchlist(localStorage.getItem(WATCHLIST_STORAGE_KEY));
    } catch {
      return parseStoredWatchlist(null);
    }
  });
  const [providerHealth] = useState<ProviderHealth[]>(INITIAL_PROVIDER_HEALTH);
  const [reconciliationRuns, setReconciliationRuns] = useState<ReconciliationRun[]>(
    INITIAL_RECONCILIATION_RUNS
  );
  const [walletBalances, setWalletBalances] = useState<WalletBalance[]>(INITIAL_WALLET_BALANCES);
  const [depositAddresses, setDepositAddresses] = useState<DepositAddress[]>(INITIAL_DEPOSIT_ADDRESSES);
  const [depositAddressRequests, setDepositAddressRequests] = useState<DepositAddressRequest[]>([]);
  const [deposits, setDeposits] = useState<DepositRecord[]>(INITIAL_DEPOSITS);
  const [withdrawals, setWithdrawals] = useState<WithdrawalRequest[]>(INITIAL_WITHDRAWALS);
  const [kycSubmissions, setKycSubmissions] = useState<KycSubmission[]>(INITIAL_KYC_SUBMISSIONS);
  const [spotOrders, setSpotOrders] = useState<SpotOrder[]>(INITIAL_SPOT_ORDERS);
  const [trades, setTrades] = useState<Trade[]>(INITIAL_TRADES);
  const [conversions, setConversions] = useState<ConversionRecord[]>([]);
  const [companyInventory, setCompanyInventory] = useState<CompanyInventoryItem[]>([]);
  const [inventoryMovements, setInventoryMovements] = useState<InventoryMovementRecord[]>([]);
  const [referralSettings, setReferralSettings] = useState<ReferralSettings | null>(null);
  const [referralMe, setReferralMe] = useState<ReferralMePayload | null>(null);
  const [adminReferrals, setAdminReferrals] = useState<AdminReferralsPayload | null>(null);
  const [ledgerTransactions, setLedgerTransactions] = useState<LedgerTransaction[]>(
    INITIAL_LEDGER_TRANSACTIONS
  );
  const [ledgerEntries, setLedgerEntries] = useState<LedgerEntry[]>(INITIAL_LEDGER_ENTRIES);
  const [notificationCampaigns, setNotificationCampaigns] = useState<NotificationCampaign[]>(
    INITIAL_NOTIFICATION_CAMPAIGNS
  );
  const [notifications, setNotifications] = useState<NotificationItem[]>(INITIAL_NOTIFICATIONS);
  const [auditLogs, setAuditLogs] = useState<AdminAuditLog[]>(INITIAL_AUDIT_LOGS);
  const [receivingAddresses, setReceivingAddresses] = useState<ReceivingAddress[]>(
    INITIAL_RECEIVING_ADDRESSES
  );
  const [manualPurchaseOrders, setManualPurchaseOrders] = useState<ManualPurchaseOrder[]>(
    INITIAL_MANUAL_PURCHASE_ORDERS
  );

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      localStorage.setItem('app_theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  const toggleTheme = () => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  const toggleHideBalances = () => setHideBalances((prev) => !prev);

  useEffect(() => {
    try {
      localStorage.setItem(WATCHLIST_STORAGE_KEY, JSON.stringify(watchlist));
    } catch {
      // ignore storage errors
    }
  }, [watchlist]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === WATCHLIST_STORAGE_KEY) {
        setWatchlist(parseStoredWatchlist(e.newValue));
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const toggleWatchlist = (symbol: string) => {
    setWatchlist((prev) => toggleWatchlistSymbol(prev, symbol));
  };

  const isWatchlisted = (symbol: string) => watchlist.includes(symbol.trim().toUpperCase());

  const setLanguage = (lang: string) => {
    setLanguageState(lang);
    if (currentUserId) {
      setProfiles((prev) =>
        prev.map((p) => (p.id === currentUserId ? { ...p, preferredLanguage: lang } : p))
      );
    }
  };

  const latestKycByUser = useMemo(
    () => getLatestKycSubmissionsByUser(kycSubmissions),
    [kycSubmissions]
  );

  const enhancedProfiles = useMemo(() => {
    return profiles.map((p) => {
      const effectiveKyc = deriveEffectiveKycStatus(p, latestKycByUser.get(p.id) ?? null);
      return effectiveKyc !== p.kycStatus ? { ...p, kycStatus: effectiveKyc } : p;
    });
  }, [profiles, latestKycByUser]);

  const currentProfile = useMemo(
    () => enhancedProfiles.find((p) => p.id === currentUserId) ?? null,
    [enhancedProfiles, currentUserId]
  );

  const currentRole = useMemo<AppRole>(() => {
    if (!currentUserId) return 'customer';
    return userRoles.find((r) => r.userId === currentUserId)?.role ?? 'customer';
  }, [userRoles, currentUserId]);

  const isAdmin =
    currentRole === 'super_admin' ||
    currentRole === 'operations_admin' ||
    currentRole === 'finance_admin' ||
    currentRole === 'compliance_admin';

  const customerProfiles = useMemo(() => {
    const adminIds = new Set(
      userRoles.filter((r) => r.role !== 'customer').map((r) => r.userId)
    );
    return enhancedProfiles.filter((p) => !adminIds.has(p.id));
  }, [enhancedProfiles, userRoles]);

  const appendAudit = (params: {
    action: string;
    affectedUserId: string | null;
    recordType: string;
    recordId: string;
    details: string;
  }) => {
    const actor = currentProfile;
    const actorRole = exchangeService.getRoleLabel(currentRole);
    const affected = params.affectedUserId
      ? profiles.find((p) => p.id === params.affectedUserId)
      : null;
    const entry: AdminAuditLog = {
      id: exchangeService.generateId('aud'),
      adminUserId: actor?.id ?? 'system',
      adminLabel: `${actor?.fullName ?? 'System'} (${actorRole})`,
      action: params.action,
      affectedUserId: params.affectedUserId,
      affectedPublicUserId: affected?.publicUserId ?? null,
      recordType: params.recordType,
      recordId: params.recordId,
      details: params.details,
      createdAt: new Date().toISOString(),
    };
    setAuditLogs((prev) => [entry, ...prev]);
  };

  const refreshAccountData = async () => {
    if (!currentUserId || !backendMode) return;
    setBackendSyncing(true);
    setBackendSyncError(null);
    const adminSession = currentRole !== 'customer';

    try {
      if (adminSession) {
        const [
          summaryRes,
          customersRes,
          ledgerRes,
          depositsRes,
          depAddrRes,
          depAddrReqRes,
          recAddrRes,
          ordersRes,
          kycRes,
          bootstrapRes,
          invRes,
          tradingRes,
          wdRes,
          refRes,
        ] = await Promise.all([
          exchangeApi.fetchWalletSummary(),
          exchangeApi.fetchAdminCustomers(),
          exchangeApi.fetchAdminLedger(),
          exchangeApi.fetchAdminDeposits(),
          exchangeApi.fetchAdminDepositAddresses(),
          exchangeApi.fetchAdminDepositAddressRequests(),
          exchangeApi.fetchAdminReceivingAddresses(),
          exchangeApi.fetchAdminPurchaseOrders(),
          exchangeApi.fetchAdminKyc(),
          exchangeApi.fetchAdminBootstrap(),
          exchangeApi.fetchAdminInventory(),
          exchangeApi.fetchAdminTradingSummary(),
          exchangeApi.fetchAdminWithdrawals(),
          exchangeApi.fetchAdminReferrals(),
        ]);

        if (summaryRes.ok && summaryRes.data) {
          if (summaryRes.data.assets.length > 0) setAssets(summaryRes.data.assets);
          if (summaryRes.data.networks.length > 0) setNetworks(summaryRes.data.networks);
          if (summaryRes.data.tradingPairs.length > 0) setTradingPairs(summaryRes.data.tradingPairs);
          setNotifications(summaryRes.data.notifications);
          if (summaryRes.data.marketSettings) setMarketSettings(summaryRes.data.marketSettings);
        }
        if (customersRes.ok && customersRes.data) {
          setProfiles(customersRes.data.profiles);
          setUserRoles(customersRes.data.userRoles);
        }
        if (ledgerRes.ok && ledgerRes.data) {
          setWalletBalances(ledgerRes.data.walletBalances);
          setLedgerTransactions(ledgerRes.data.ledgerTransactions);
          setLedgerEntries(ledgerRes.data.ledgerEntries);
          setAuditLogs(ledgerRes.data.auditLogs);
        }
        if (depositsRes.ok && depositsRes.data) {
          setDeposits(depositsRes.data);
        }
        if (depAddrRes.ok && depAddrRes.data) {
          setDepositAddresses(depAddrRes.data);
        }
        if (depAddrReqRes.ok && depAddrReqRes.data) {
          setDepositAddressRequests(depAddrReqRes.data);
        }
        if (recAddrRes.ok && recAddrRes.data) {
          setReceivingAddresses(recAddrRes.data);
        }
        if (ordersRes.ok && ordersRes.data) {
          setManualPurchaseOrders(ordersRes.data);
        }
        if (kycRes.ok && kycRes.data) {
          setKycSubmissions(kycRes.data);
        }
        if (bootstrapRes.ok && bootstrapRes.data) {
          if (bootstrapRes.data.marketSettings) {
            setMarketSettings(bootstrapRes.data.marketSettings);
          }
          if (!kycRes.ok) {
            setKycSubmissions(bootstrapRes.data.kycSubmissions);
          }
          setReconciliationRuns(bootstrapRes.data.reconciliationRuns);
          setNotificationCampaigns(bootstrapRes.data.notificationCampaigns);
        }
        if (invRes.ok && invRes.data) {
          setCompanyInventory(invRes.data.inventory);
          setInventoryMovements(invRes.data.movements);
        }
        if (tradingRes.ok && tradingRes.data) {
          setSpotOrders(tradingRes.data.spotOrders);
          setTrades(tradingRes.data.trades);
          setConversions(tradingRes.data.conversions);
        }
        if (wdRes.ok && wdRes.data) {
          setWithdrawals(wdRes.data);
        }
        if (refRes.ok && refRes.data) {
          setAdminReferrals(refRes.data);
          setReferralSettings(refRes.data.settings);
        }

        const firstFailure = [
          summaryRes,
          customersRes,
          ledgerRes,
          depositsRes,
          depAddrRes,
          depAddrReqRes,
          recAddrRes,
          ordersRes,
          kycRes,
          bootstrapRes,
          invRes,
          tradingRes,
          wdRes,
          refRes,
        ].find((r) => !r.ok);
        if (firstFailure) {
          setBackendSyncError(firstFailure.message);
        }
      } else {
        const [
          summaryRes,
          txRes,
          depositsRes,
          recAddrRes,
          ordersRes,
          spotOrdersRes,
          tradesRes,
          conversionsRes,
          wdRes,
          kycRes,
          refRes,
        ] = await Promise.all([
          exchangeApi.fetchWalletSummary(),
          exchangeApi.fetchTransactions(),
          exchangeApi.fetchCustomerDeposits(),
          exchangeApi.fetchCustomerReceivingAddresses(),
          exchangeApi.fetchCustomerPurchaseOrders(),
          exchangeApi.fetchCustomerOrders(),
          exchangeApi.fetchCustomerTrades(),
          exchangeApi.fetchCustomerConversions(),
          exchangeApi.fetchCustomerWithdrawals(),
          exchangeApi.fetchCustomerKyc(),
          exchangeApi.fetchMyReferrals(),
        ]);

        if (summaryRes.ok && summaryRes.data) {
          const d = summaryRes.data;
          setProfiles([d.profile]);
          setUserRoles([
            {
              id: `role-${d.profile.id}`,
              userId: d.profile.id,
              role: d.role,
              assignedBy: 'database',
              createdAt: d.profile.createdAt,
            },
          ]);
          setWalletBalances(d.balances);
          setDepositAddresses(d.depositAddresses);
          if (Array.isArray(d.depositAddressRequests)) {
            setDepositAddressRequests(d.depositAddressRequests);
          }
          if (d.assets.length > 0) setAssets(d.assets);
          if (d.networks.length > 0) setNetworks(d.networks);
          if (d.tradingPairs.length > 0) setTradingPairs(d.tradingPairs);
          setNotifications(d.notifications);
          if (d.marketSettings) setMarketSettings(d.marketSettings);
        }
        if (txRes.ok && txRes.data) {
          setLedgerTransactions(txRes.data.transactions);
          setLedgerEntries(txRes.data.entries);
        }
        if (depositsRes.ok && depositsRes.data) {
          setDeposits(depositsRes.data);
        }
        if (recAddrRes.ok && recAddrRes.data) {
          setReceivingAddresses(recAddrRes.data);
        }
        if (ordersRes.ok && ordersRes.data) {
          setManualPurchaseOrders(ordersRes.data);
        }
        if (spotOrdersRes.ok && spotOrdersRes.data) {
          setSpotOrders(spotOrdersRes.data);
        }
        if (tradesRes.ok && tradesRes.data) {
          setTrades(tradesRes.data);
        }
        if (conversionsRes.ok && conversionsRes.data) {
          setConversions(conversionsRes.data);
        }
        if (wdRes.ok && wdRes.data) {
          setWithdrawals(wdRes.data);
        }
        if (kycRes.ok && kycRes.data) {
          setKycSubmissions(kycRes.data);
        }
        if (refRes.ok && refRes.data) {
          setReferralMe(refRes.data);
          setReferralSettings(refRes.data.settings);
        }

        const firstFailure = [
          summaryRes,
          txRes,
          depositsRes,
          recAddrRes,
          ordersRes,
          spotOrdersRes,
          tradesRes,
          conversionsRes,
          wdRes,
          kycRes,
          refRes,
        ].find((r) => !r.ok);
        if (firstFailure) {
          setBackendSyncError(firstFailure.message);
        }
      }
    } finally {
      setBackendSyncing(false);
    }
  };

  const hydrateAuthenticatedSnapshot = (snapshot: {
    profile: Profile;
    role: AppRole;
    balances?: WalletBalance[];
  }) => {
    setBackendMode(true);
    setBackendSyncError(null);
    setProfiles([snapshot.profile]);
    setUserRoles([
      {
        id: `role-${snapshot.profile.id}`,
        userId: snapshot.profile.id,
        role: snapshot.role,
        assignedBy: 'database',
        createdAt: snapshot.profile.createdAt,
      },
    ]);
    setWalletBalances(Array.isArray(snapshot.balances) ? snapshot.balances : []);
    setDepositAddresses([]);
    setDepositAddressRequests([]);
    setDeposits([]);
    setWithdrawals([]);
    setKycSubmissions([]);
    setSpotOrders([]);
    setTrades([]);
    setConversions([]);
    setCompanyInventory([]);
    setInventoryMovements([]);
    setReferralMe(null);
    setAdminReferrals(null);
    setLedgerTransactions([]);
    setLedgerEntries([]);
    setNotifications([]);
    setAuditLogs([]);
    setReceivingAddresses([]);
    setManualPurchaseOrders([]);

    setCurrentUserId(snapshot.profile.id);
    setLanguageState(snapshot.profile.preferredLanguage);
  };

  const refreshAccountDataRef = useRef(refreshAccountData);
  refreshAccountDataRef.current = refreshAccountData;

  useEffect(() => {
    if (!backendMode || !currentUserId) return;
    void refreshAccountData();

    const onVisibleOrFocus = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void refreshAccountData();
    };
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void refreshAccountData();
    }, 12_000);

    document.addEventListener('visibilitychange', onVisibleOrFocus);
    window.addEventListener('focus', onVisibleOrFocus);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibleOrFocus);
      window.removeEventListener('focus', onVisibleOrFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backendMode, currentUserId, currentRole]);

  useEffect(() => {
    if (
      !backendMode ||
      !currentUserId ||
      typeof window === 'undefined' ||
      typeof EventSource === 'undefined'
    ) {
      return;
    }

    const es = new EventSource('/api/events/stream', { withCredentials: true });

    const onAddressRequestCreated = (event: MessageEvent) => {
      try {
        const payload = JSON.parse(event.data) as { request?: DepositAddressRequest };
        const reqItem = payload?.request;
        if (!reqItem || typeof reqItem.id !== 'string') return;
        if (reqItem.userId !== currentUserId && currentRole === 'customer') return;
        setDepositAddressRequests((prev) => [
          reqItem,
          ...prev.filter((r) => r.id !== reqItem.id),
        ]);
        void refreshAccountDataRef.current();
      } catch {
        // Ignore malformed SSE payload
      }
    };

    const onAddressRequestCancelled = (event: MessageEvent) => {
      try {
        const payload = JSON.parse(event.data) as {
          request?: DepositAddressRequest;
          notification?: NotificationItem | null;
        };
        const reqItem = payload?.request;
        const notif = payload?.notification;
        if (!reqItem || typeof reqItem.id !== 'string') return;
        if (reqItem.userId !== currentUserId && currentRole === 'customer') return;

        setDepositAddressRequests((prev) => [
          reqItem,
          ...prev.filter((r) => r.id !== reqItem.id),
        ]);
        if (notif && notif.userId === currentUserId) {
          setNotifications((prev) => [notif, ...prev.filter((n) => n.id !== notif.id)]);
        }
        void refreshAccountDataRef.current();
      } catch {
        // Ignore malformed SSE payload
      }
    };

    const onAddressAssigned = (event: MessageEvent) => {
      try {
        const payload = JSON.parse(event.data) as {
          depositAddress?: DepositAddress;
          fulfilledRequest?: DepositAddressRequest | null;
          notification?: NotificationItem | null;
        };
        const addr = payload?.depositAddress;
        const fulfilled = payload?.fulfilledRequest;
        const notif = payload?.notification;

        if (addr && (addr.userId === currentUserId || currentRole !== 'customer')) {
          setDepositAddresses((prev) => [
            addr,
            ...prev.filter(
              (d) =>
                !(
                  d.userId === addr.userId &&
                  d.assetSymbol === addr.assetSymbol &&
                  d.networkCode === addr.networkCode
                )
            ),
          ]);
        }

        if (fulfilled && typeof fulfilled.id === 'string') {
          setDepositAddressRequests((prev) => [
            fulfilled,
            ...prev.filter((r) => r.id !== fulfilled.id),
          ]);
        } else if (addr) {
          setDepositAddressRequests((prev) =>
            prev.map((r) =>
              r.userId === addr.userId &&
              r.assetSymbol === addr.assetSymbol &&
              r.networkCode === addr.networkCode &&
              r.status === 'PENDING'
                ? {
                    ...r,
                    status: 'FULFILLED',
                    assignedAddressId: addr.id,
                    fulfilledAt: addr.createdAt || new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                  }
                : r
            )
          );
        }

        if (notif && notif.userId === currentUserId) {
          setNotifications((prev) => [notif, ...prev.filter((n) => n.id !== notif.id)]);
        }

        void refreshAccountDataRef.current();
      } catch {
        // Ignore malformed SSE payload
      }
    };

    const onNotificationCreated = (event: MessageEvent) => {
      try {
        const payload = JSON.parse(event.data) as { notification?: NotificationItem };
        const notif = payload?.notification;
        if (!notif || notif.userId !== currentUserId) return;
        setNotifications((prev) => [notif, ...prev.filter((n) => n.id !== notif.id)]);
      } catch {
        // Ignore malformed SSE payload
      }
    };

    es.addEventListener('deposit_address_request.created', onAddressRequestCreated as EventListener);
    es.addEventListener('deposit_address_request.cancelled', onAddressRequestCancelled as EventListener);
    es.addEventListener('deposit_address.assigned', onAddressAssigned as EventListener);
    es.addEventListener('notification.created', onNotificationCreated as EventListener);

    return () => {
      es.removeEventListener(
        'deposit_address_request.created',
        onAddressRequestCreated as EventListener
      );
      es.removeEventListener(
        'deposit_address_request.cancelled',
        onAddressRequestCancelled as EventListener
      );
      es.removeEventListener('deposit_address.assigned', onAddressAssigned as EventListener);
      es.removeEventListener('notification.created', onNotificationCreated as EventListener);
      es.close();
    };
  }, [backendMode, currentUserId, currentRole]);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await fetch('/api/auth/session', {
          credentials: 'include',
          cache: 'no-store',
        });
        if (!res.ok) return;
        const json = await res.json();
        if (
          active &&
          json?.code === 'ADMIN_HOST_REDIRECT' &&
          typeof json?.redirectUrl === 'string'
        ) {
          const safeUrl = resolveTrustedRedirectUrl(
            json.redirectUrl,
            getFrontendHostConfig().adminOrigin
          );
          if (safeUrl && typeof window !== 'undefined') {
            window.location.replace(safeUrl);
            return;
          }
        }
        if (active && json?.ok && json?.authenticated && json?.data?.profile) {
          hydrateAuthenticatedSnapshot(json.data);
        }
      } catch {
        // Ignore network failure during unauthenticated startup
      } finally {
        if (active) setAuthLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const syncMarketTickers = async (isActiveCheck?: () => boolean) => {
    const canUpdate = () => (isActiveCheck ? isActiveCheck() : true);
    try {
      const res = await fetch('/api/markets/tickers', { cache: 'no-store' });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        message?: string;
        data?: {
          providerName?: string;
          dataStatus?: MarketDataStatus;
          syncedAt?: string;
          isCached?: boolean;
          tickers?: Array<{
            symbol: string;
            price: number;
            change24hPct: number;
            high24h: number;
            low24h: number;
            volume24h: number;
            dataStatus: MarketDataStatus;
            updatedAt: string;
          }>;
        };
      } | null;

      if (!canUpdate()) return;

      if (!res.ok || !json?.ok || !Array.isArray(json?.data?.tickers)) {
        const errMsg = json?.message || `Market feed unavailable (HTTP ${res.status}).`;
        setMarketFeedError(errMsg);
        setMarketPrices((prev) => {
          const hasAnyCached = prev.some((m) => m.price > 0);
          setMarketFeedIsCached(hasAnyCached);
          if (!hasAnyCached) {
            setMarketSettings((s) => ({ ...s, providerStatus: 'unavailable' }));
          }
          return prev;
        });
        return;
      }

      const incomingTickers = json.data.tickers;
      const incomingMap = new Map(incomingTickers.map((t) => [t.symbol, t]));
      const fromServerCache = Boolean(json.data.isCached);

      setMarketPrices((prev) =>
        prev.map((mp) => {
          const fresh = incomingMap.get(mp.symbol);
          if (!fresh || fresh.price <= 0) return mp;
          return {
            ...mp,
            price: fresh.price,
            change24hPct: fresh.change24hPct,
            high24h: fresh.high24h,
            low24h: fresh.low24h,
            volume24h: fresh.volume24h,
            dataStatus: fresh.dataStatus,
            updatedAt: fresh.updatedAt,
          };
        })
      );

      setMarketFeedIsCached(fromServerCache);
      setMarketFeedError(null);
      setMarketSettings((prev) => ({
        ...prev,
        providerName: json.data?.providerName || 'Spot Market Feed',
        providerStatus: json.data?.dataStatus === 'live' ? 'live' : prev.providerStatus,
        lastSyncedAt: json.data?.syncedAt || new Date().toISOString(),
      }));
    } catch {
      if (!canUpdate()) return;
      setMarketFeedError('Unable to reach live market ticker endpoint.');
      setMarketPrices((prev) => {
        const hasAnyCached = prev.some((m) => m.price > 0);
        setMarketFeedIsCached(hasAnyCached);
        if (!hasAnyCached) {
          setMarketSettings((s) => ({ ...s, providerStatus: 'unavailable' }));
        }
        return prev;
      });
    } finally {
      if (canUpdate()) {
        setMarketLoading(false);
      }
    }
  };

  const refreshMarketTickers = async () => {
    setMarketLoading(true);
    await syncMarketTickers();
  };

  useEffect(() => {
    let active = true;
    void syncMarketTickers(() => active);
    const timer = window.setInterval(() => {
      void syncMarketTickers(() => active);
    }, 10_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const login = async (
    identifier: string,
    password: string
  ): Promise<ActionResult & { role?: AppRole }> => {
    if (!identifier.trim() || !password) {
      return {
        ok: false,
        message: 'Please enter your email, phone, or User ID and password.',
      };
    }

    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        cache: 'no-store',
        body: JSON.stringify({ identifier: identifier.trim(), password }),
      });
      const json = await res.json();
      if (!res.ok || !json?.ok || !json?.data?.profile) {
        const safeRedirect =
          typeof json?.redirectUrl === 'string'
            ? resolveTrustedRedirectUrl(json.redirectUrl, getFrontendHostConfig().adminOrigin)
            : null;
        return {
          ok: false,
          code: typeof json?.code === 'string' ? json.code : undefined,
          requiresEmailVerification: Boolean(json?.requiresEmailVerification),
          email: typeof json?.email === 'string' ? json.email : undefined,
          redirectUrl: safeRedirect ?? undefined,
          message: json?.message || 'Unable to sign in with the provided credentials.',
        };
      }
      hydrateAuthenticatedSnapshot(json.data);
      return {
        ok: true,
        message: json.message || 'Signed in successfully.',
        role: json.data.role,
      };
    } catch {
      return {
        ok: false,
        message: 'Authentication service is unreachable.',
      };
    }
  };

  const register = async (input: RegisterInput): Promise<ActionResult> => {
    const email = input.email.trim().toLowerCase();
    const rawPhone = typeof input.phone === 'string' ? input.phone.trim() : '';
    if (!input.fullName.trim() || !email || input.password.length < 8) {
      return {
        ok: false,
        message: 'Full name, email, and password (min 8 characters) are required.',
      };
    }

    let res: Response;
    try {
      res = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        cache: 'no-store',
        body: JSON.stringify({
          fullName: input.fullName.trim(),
          email,
          phone: rawPhone || undefined,
          password: input.password,
          preferredLanguage: input.preferredLanguage || 'English',
          referralCode: input.referralCode?.trim() || undefined,
        }),
      });
    } catch (networkErr) {
      console.error('Registration network failure:', networkErr instanceof Error ? networkErr.message : networkErr);
      return {
        ok: false,
        message: 'Registration service is unreachable (network connection error).',
      };
    }

    let json: any;
    try {
      json = await res.json();
    } catch (parseErr) {
      console.error('Registration invalid JSON response from server:', parseErr instanceof Error ? parseErr.message : parseErr);
      return {
        ok: false,
        message: `Registration service returned an invalid response (HTTP ${res.status}).`,
      };
    }

    if (!res.ok || !json?.ok) {
      return {
        ok: false,
        code: typeof json?.code === 'string' ? json.code : undefined,
        message: json?.message || `Registration failed with status ${res.status}.`,
      };
    }

    if (json?.requiresEmailVerification || !json?.data?.profile) {
      return {
        ok: true,
        requiresEmailVerification: true,
        email: typeof json?.email === 'string' ? json.email : email,
        resendCooldownSeconds:
          typeof json?.resendCooldownSeconds === 'number' ? json.resendCooldownSeconds : 60,
        message:
          json?.message ||
          'Account created. Enter the 6-digit verification code sent to your email address.',
      };
    }
    hydrateAuthenticatedSnapshot(json.data);
    return {
      ok: true,
      message: json.message || 'Account created with 0.00 starting balances.',
    };
  };

  const verifyEmailCode = async (
    email: string,
    code: string
  ): Promise<ActionResult & { role?: AppRole }> => {
    const cleanEmail = email.trim().toLowerCase();
    const cleanCode = code.trim();
    if (!cleanEmail || !cleanEmail.includes('@') || !/^\d{6}$/.test(cleanCode)) {
      return {
        ok: false,
        message: 'Enter a valid email address and 6-digit verification code.',
      };
    }

    try {
      const res = await fetch('/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        cache: 'no-store',
        body: JSON.stringify({ email: cleanEmail, code: cleanCode }),
      });
      const json = await res.json();
      if (!res.ok || !json?.ok || !json?.data?.profile) {
        const safeRedirect =
          typeof json?.redirectUrl === 'string'
            ? resolveTrustedRedirectUrl(json.redirectUrl, getFrontendHostConfig().adminOrigin)
            : null;
        return {
          ok: false,
          code: typeof json?.code === 'string' ? json.code : undefined,
          redirectUrl: safeRedirect ?? undefined,
          message: json?.message || 'Unable to verify email code.',
        };
      }
      hydrateAuthenticatedSnapshot(json.data);
      return {
        ok: true,
        message: json.message || 'Email verified and signed in successfully.',
        role: json.data.role,
      };
    } catch {
      return {
        ok: false,
        message: 'Email verification service is unreachable.',
      };
    }
  };

  const resendVerificationCode = async (email: string): Promise<ActionResult> => {
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      return { ok: false, message: 'Enter a valid email address.' };
    }
    try {
      const res = await fetch('/api/auth/resend-verification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        cache: 'no-store',
        body: JSON.stringify({ email: cleanEmail }),
      });
      const json = await res.json();
      return {
        ok: Boolean(res.ok && json?.ok),
        code: typeof json?.code === 'string' ? json.code : undefined,
        resendCooldownSeconds:
          typeof json?.resendCooldownSeconds === 'number' ? json.resendCooldownSeconds : undefined,
        retryAfterSeconds:
          typeof json?.retryAfterSeconds === 'number' ? json.retryAfterSeconds : undefined,
        message: json?.message || 'Unable to resend verification code.',
      };
    } catch {
      return {
        ok: false,
        message: 'Verification resend service is unreachable.',
      };
    }
  };

  const logout = async (): Promise<void> => {
    await unsubscribePushBestEffortOnLogout();
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
      });
    } catch {
      // Clear local session state regardless of network status
    }
    setCurrentUserId(null);
    setBackendMode(false);
    setBackendSyncError(null);
    setProfiles(INITIAL_PROFILES);
    setUserRoles(INITIAL_USER_ROLES);
    setAssets(INITIAL_ASSETS);
    setNetworks(INITIAL_NETWORKS);
    setTradingPairs(INITIAL_TRADING_PAIRS);
    setWalletBalances(INITIAL_WALLET_BALANCES);
    setDepositAddresses(INITIAL_DEPOSIT_ADDRESSES);
    setDepositAddressRequests([]);
    setDeposits(INITIAL_DEPOSITS);
    setWithdrawals(INITIAL_WITHDRAWALS);
    setKycSubmissions(INITIAL_KYC_SUBMISSIONS);
    setSpotOrders(INITIAL_SPOT_ORDERS);
    setTrades(INITIAL_TRADES);
    setConversions([]);
    setCompanyInventory([]);
    setInventoryMovements([]);
    setReferralSettings(null);
    setReferralMe(null);
    setAdminReferrals(null);
    setLedgerTransactions(INITIAL_LEDGER_TRANSACTIONS);
    setLedgerEntries(INITIAL_LEDGER_ENTRIES);
    setNotifications(INITIAL_NOTIFICATIONS);
    setAuditLogs(INITIAL_AUDIT_LOGS);
    setReceivingAddresses(INITIAL_RECEIVING_ADDRESSES);
    setManualPurchaseOrders(INITIAL_MANUAL_PURCHASE_ORDERS);
  };

  const recoverPassword = async (identifier: string): Promise<ActionResult> => {
    if (!identifier.trim()) {
      return { ok: false, message: 'Enter your account email, phone, or User ID.' };
    }
    try {
      const res = await fetch('/api/auth/recover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ identifier: identifier.trim() }),
      });
      const json = await res.json();
      return {
        ok: Boolean(res.ok && json?.ok),
        code: typeof json?.code === 'string' ? json.code : undefined,
        resendCooldownSeconds:
          typeof json?.resendCooldownSeconds === 'number' ? json.resendCooldownSeconds : 60,
        message:
          json?.message ||
          'Unable to process password recovery request.',
      };
    } catch {
      return {
        ok: false,
        message: 'Password recovery service is unreachable.',
      };
    }
  };

  const verifyRecoveryCode = async (
    identifier: string,
    code: string
  ): Promise<ActionResult> => {
    if (!identifier.trim() || !/^\d{6}$/.test(code.trim())) {
      return {
        ok: false,
        message: 'Enter your account identifier and the 6-digit recovery code.',
      };
    }
    try {
      const res = await fetch('/api/auth/recover/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ identifier: identifier.trim(), code: code.trim() }),
      });
      const json = await res.json();
      return {
        ok: Boolean(res.ok && json?.ok),
        code: typeof json?.code === 'string' ? json.code : undefined,
        recoveryToken: typeof json?.recoveryToken === 'string' ? json.recoveryToken : undefined,
        expiresInSeconds:
          typeof json?.expiresInSeconds === 'number' ? json.expiresInSeconds : undefined,
        message: json?.message || 'Invalid or expired password recovery code.',
      };
    } catch {
      return {
        ok: false,
        message: 'Password recovery verification service is unreachable.',
      };
    }
  };

  const resetRecoveredPassword = async (
    recoveryToken: string,
    newPassword: string
  ): Promise<ActionResult> => {
    if (!recoveryToken.trim() || newPassword.length < 8) {
      return {
        ok: false,
        message: 'Valid recovery verification and a new password (min 8 characters) are required.',
      };
    }
    try {
      const res = await fetch('/api/auth/recover/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ recoveryToken: recoveryToken.trim(), newPassword }),
      });
      const json = await res.json();
      return {
        ok: Boolean(res.ok && json?.ok),
        code: typeof json?.code === 'string' ? json.code : undefined,
        message: json?.message || 'Unable to reset password.',
      };
    } catch {
      return {
        ok: false,
        message: 'Password reset service is unreachable.',
      };
    }
  };

  const updatePassword = async (
    currentPassword: string,
    newPassword: string
  ): Promise<ActionResult> => {
    if (!currentPassword || newPassword.length < 8) {
      return {
        ok: false,
        message: 'Enter your current password and a new password (min 8 characters).',
      };
    }
    try {
      const res = await fetch('/api/auth/update-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        cache: 'no-store',
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      const json = await res.json();
      return {
        ok: Boolean(res.ok && json?.ok),
        message: json?.message || 'Unable to update password.',
      };
    } catch {
      return {
        ok: false,
        message: 'Password update service is unreachable.',
      };
    }
  };

  const currentUserBalances = useMemo(
    () => walletBalances.filter((b) => b.userId === currentUserId),
    [walletBalances, currentUserId]
  );

  const currentUserKyc = useMemo(() => {
    const list = kycSubmissions
      .filter((k) => k.userId === currentUserId)
      .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
    return list[0] ?? null;
  }, [kycSubmissions, currentUserId]);

  const currentUserDepositAddresses = useMemo(
    () => depositAddresses.filter((d) => d.userId === currentUserId),
    [depositAddresses, currentUserId]
  );

  const currentUserDepositAddressRequests = useMemo(
    () =>
      depositAddressRequests
        .filter((r) => r.userId === currentUserId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [depositAddressRequests, currentUserId]
  );

  const currentUserDeposits = useMemo(
    () =>
      deposits
        .filter((d) => d.userId === currentUserId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [deposits, currentUserId]
  );

  const currentUserWithdrawals = useMemo(
    () =>
      withdrawals
        .filter((w) => w.userId === currentUserId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [withdrawals, currentUserId]
  );

  const currentUserOrders = useMemo(
    () =>
      spotOrders
        .filter((o) => o.userId === currentUserId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [spotOrders, currentUserId]
  );

  const activeReceivingAddresses = useMemo(
    () => receivingAddresses.filter((r) => r.isActive),
    [receivingAddresses]
  );

  const currentUserManualPurchaseOrders = useMemo(
    () =>
      manualPurchaseOrders
        .filter((o) => o.userId === currentUserId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [manualPurchaseOrders, currentUserId]
  );

  const currentUserTrades = useMemo(
    () =>
      trades
        .filter((t) => t.userId === currentUserId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [trades, currentUserId]
  );

  const currentUserConversions = useMemo(
    () =>
      conversions
        .filter((c) => c.userId === currentUserId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [conversions, currentUserId]
  );

  const currentUserTransactions = useMemo(
    () =>
      ledgerTransactions
        .filter((tx) => tx.userId === currentUserId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [ledgerTransactions, currentUserId]
  );

  const currentUserNotifications = useMemo(
    () =>
      notifications
        .filter((n) => n.userId === currentUserId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [notifications, currentUserId]
  );

  const unreadNotificationsCount = useMemo(
    () => currentUserNotifications.filter((n) => !n.isRead).length,
    [currentUserNotifications]
  );

  const updateCustomerProfile = async (updates: {
    fullName: string;
    phone?: string;
    preferredLanguage: string;
  }): Promise<ActionResult> => {
    if (!currentProfile) return { ok: false, message: 'Authentication required.' };
    if (!updates.fullName.trim()) {
      return { ok: false, message: 'Full name cannot be empty.' };
    }
    const cleanPhone = typeof updates.phone === 'string' ? updates.phone.replace(/[\s().-]+/g, '').trim() : '';
    if (cleanPhone && !/^\+[1-9][0-9]{6,14}$/.test(cleanPhone)) {
      return { ok: false, message: 'Phone number must be in international E.164 format (e.g. +15550102030).' };
    }

    if (backendMode) {
      const apiRes = await exchangeApi.updateProfile({
        fullName: updates.fullName.trim(),
        phone: cleanPhone || null,
        preferredLanguage: updates.preferredLanguage,
      });
      if (!apiRes.ok || !apiRes.data) {
        return { ok: false, message: apiRes.message };
      }
      setLanguageState(apiRes.data.preferredLanguage);
      await refreshAccountData();
      return { ok: true, message: 'Profile details updated.' };
    }

    setProfiles((prev) =>
      prev.map((p) =>
        p.id === currentProfile.id
          ? {
              ...p,
              fullName: updates.fullName.trim(),
              phone: cleanPhone || null,
              preferredLanguage: updates.preferredLanguage,
            }
          : p
      )
    );
    setLanguageState(updates.preferredLanguage);
    return { ok: true, message: 'Profile details updated.' };
  };

  const setupTwoFactor = async (): Promise<ActionResult & { setup?: TotpSetupPayload }> => {
    if (!currentProfile) return { ok: false, message: 'Authentication required.' };
    if (!backendMode) {
      return {
        ok: false,
        message: 'Sign in with a live backend account to configure an authenticator app.',
      };
    }
    const apiRes = await exchangeApi.setupTwoFactor();
    if (!apiRes.ok || !apiRes.data) {
      return { ok: false, code: apiRes.code, message: apiRes.message };
    }
    return {
      ok: true,
      message: apiRes.message,
      setup: apiRes.data,
    };
  };

  const verifyTwoFactorSetup = async (code: string): Promise<ActionResult> => {
    if (!currentProfile) return { ok: false, message: 'Authentication required.' };
    if (!/^\d{6}$/.test(code.trim())) {
      return { ok: false, message: 'Enter a valid 6-digit authenticator verification code.' };
    }
    if (!backendMode) {
      return {
        ok: false,
        message: 'Sign in with a live backend account to verify your authenticator app.',
      };
    }
    const apiRes = await exchangeApi.verifyTwoFactorSetup(code.trim());
    if (!apiRes.ok) {
      return { ok: false, code: apiRes.code, message: apiRes.message };
    }
    await refreshAccountData();
    return {
      ok: true,
      message: apiRes.message || 'Authenticator app two-factor authentication enabled.',
    };
  };

  const disableTwoFactor = async (
    currentPassword: string,
    code: string
  ): Promise<ActionResult> => {
    if (!currentProfile) return { ok: false, message: 'Authentication required.' };
    if (!currentPassword || !/^\d{6}$/.test(code.trim())) {
      return {
        ok: false,
        message: 'Current password and a valid 6-digit authenticator code are required.',
      };
    }
    if (!backendMode) {
      return {
        ok: false,
        message: 'Sign in with a live backend account to manage authenticator settings.',
      };
    }
    const apiRes = await exchangeApi.disableTwoFactor(currentPassword, code.trim());
    if (!apiRes.ok) {
      return { ok: false, code: apiRes.code, message: apiRes.message };
    }
    await refreshAccountData();
    return {
      ok: true,
      message: apiRes.message || 'Authenticator app two-factor authentication disabled.',
    };
  };

  const submitKyc = async (payload: {
    fullName: string;
    country: string;
    documentType: 'National ID' | 'Passport' | 'Driver License';
    documentNumber: string;
  }): Promise<ActionResult> => {
    if (!currentProfile) return { ok: false, message: 'Please sign in first.' };
    if (!payload.fullName.trim() || !payload.country.trim() || !payload.documentNumber.trim()) {
      return { ok: false, message: 'All identity verification fields are required.' };
    }

    if (backendMode) {
      const apiRes = await exchangeApi.submitKyc({
        fullName: payload.fullName.trim(),
        country: payload.country.trim(),
        documentType: payload.documentType,
        documentNumber: payload.documentNumber.trim(),
      });
      if (!apiRes.ok || !apiRes.data) {
        return { ok: false, message: apiRes.message };
      }
      await refreshAccountData();
      return { ok: true, message: 'KYC submission queued for compliance review.' };
    }

    const now = new Date().toISOString();
    const submission: KycSubmission = {
      id: exchangeService.generateId('kyc'),
      userId: currentProfile.id,
      providerName: 'Compliance Review Desk',
      sanctionsStatus: 'pending',
      livenessPassed: false,
      fullName: payload.fullName.trim(),
      country: payload.country.trim(),
      documentType: payload.documentType,
      documentNumber: payload.documentNumber.trim(),
      submittedAt: now,
      status: 'pending',
      rejectionReason: null,
      reviewedBy: null,
      reviewedAt: null,
    };
    setKycSubmissions((prev) => [submission, ...prev]);
    setProfiles((prev) =>
      prev.map((p) => (p.id === currentProfile.id ? { ...p, kycStatus: 'pending' } : p))
    );
    return { ok: true, message: 'KYC submission queued for compliance review.' };
  };

  const requestDepositAddress = async (payload: {
    assetSymbol: string;
    networkCode: string;
  }): Promise<ActionResult> => {
    if (!currentProfile) return { ok: false, message: 'Please sign in first.' };
    if (currentProfile.accountStatus !== 'active') {
      return {
        ok: false,
        message:
          currentProfile.accountStatus === 'closed'
            ? 'Account is closed. Deposits are disabled.'
            : 'Account is suspended. Deposits are disabled.',
      };
    }

    const cleanedAsset = payload.assetSymbol.trim().toUpperCase();
    const cleanedNet = payload.networkCode.trim().toUpperCase();
    if (!cleanedAsset || !cleanedNet) {
      return { ok: false, message: 'Select an asset and network first.' };
    }

    const existing = depositAddresses.find(
      (d) =>
        d.userId === currentProfile.id &&
        d.assetSymbol.toUpperCase() === cleanedAsset &&
        d.networkCode.toUpperCase() === cleanedNet
    );
    if (existing) {
      return { ok: true, message: 'Your personal deposit address is ready.' };
    }

    const existingPending = depositAddressRequests.find(
      (r) =>
        r.userId === currentProfile.id &&
        r.assetSymbol.toUpperCase() === cleanedAsset &&
        r.networkCode.toUpperCase() === cleanedNet &&
        r.status === 'PENDING'
    );
    if (existingPending) {
      return {
        ok: false,
        code: 'DUPLICATE_REQUEST',
        message: 'A deposit address request for this asset and network is already pending.',
      };
    }

    if (backendMode) {
      const apiRes = await exchangeApi.requestDepositAddress({
        assetSymbol: cleanedAsset,
        networkCode: cleanedNet,
      });
      if (!apiRes.ok || !apiRes.data) {
        await refreshAccountData();
        return { ok: false, code: apiRes.code, message: apiRes.message };
      }
      const created = apiRes.data;
      setDepositAddressRequests((prev) => [
        created,
        ...prev.filter((r) => r.id !== created.id),
      ]);
      await refreshAccountData();
      return {
        ok: true,
        message:
          'Your deposit address request has been sent. We’ll notify you when your address is ready.',
      };
    }

    const net = networks.find(
      (n) =>
        n.assetSymbol.toUpperCase() === cleanedAsset &&
        n.code.toUpperCase() === cleanedNet
    );
    if (!net) {
      return {
        ok: false,
        message: `Unsupported asset or network (${cleanedAsset} / ${cleanedNet}).`,
      };
    }
    if (!net.isDepositEnabled) {
      return {
        ok: false,
        message: `Deposits on ${net.code} are currently disabled.`,
      };
    }

    const now = new Date().toISOString();
    const newRequest: DepositAddressRequest = {
      id: exchangeService.generateId('dar'),
      userId: currentProfile.id,
      customerEmail: currentProfile.email,
      customerFullName: currentProfile.fullName,
      customerPublicUserId: currentProfile.publicUserId,
      assetSymbol: net.assetSymbol,
      networkCode: net.code,
      status: 'PENDING',
      assignedAddressId: null,
      fulfilledBy: null,
      fulfilledAt: null,
      createdAt: now,
      updatedAt: now,
    };
    setDepositAddressRequests((prev) => [newRequest, ...prev]);

    const adminUserIds = Array.from(
      new Set(userRoles.filter((r) => r.role !== 'customer').map((r) => r.userId))
    );
    for (const adminId of adminUserIds) {
      pushSystemNotification(
        adminId,
        `Deposit Address Request (${net.assetSymbol} · ${net.code})`,
        `${currentProfile.fullName} (${currentProfile.email}) requested a ${net.assetSymbol} (${net.code}) deposit address.`,
        'Deposit'
      );
    }

    return {
      ok: true,
      message:
        'Your deposit address request has been sent. We’ll notify you when your address is ready.',
    };
  };

  const submitDeposit = async (payload: {
    assetSymbol: string;
    networkCode: string;
    amount: number;
    txHash: string;
  }): Promise<ActionResult> => {
    if (!currentProfile) return { ok: false, message: 'Please sign in first.' };

    if (backendMode) {
      const sig = JSON.stringify({
        assetSymbol: payload.assetSymbol.trim().toUpperCase(),
        networkCode: payload.networkCode.trim().toUpperCase(),
        amount: Number(payload.amount),
        txHash: payload.txHash.trim(),
      });
      const apiRes = await runIdempotentApiCall(
        'deposit_submit',
        sig,
        undefined,
        'dep',
        (idempotencyKey) =>
          exchangeApi.submitDeposit({
            ...payload,
            idempotencyKey,
          })
      );
      if (!apiRes.ok || !apiRes.data) {
        return { ok: false, message: apiRes.message };
      }
      setDeposits((prev) => [apiRes.data!, ...prev.filter((d) => d.id !== apiRes.data!.id)]);
      await refreshAccountData();
      return {
        ok: true,
        message: 'Deposit submitted successfully and queued for admin verification.',
      };
    }

    if (currentProfile.accountStatus !== 'active') {
      return { ok: false, message: `Account is ${currentProfile.accountStatus}. Deposits are disabled.` };
    }
    const net = networks.find(
      (n) =>
        n.assetSymbol.toUpperCase() === payload.assetSymbol.toUpperCase() &&
        n.code.toUpperCase() === payload.networkCode.toUpperCase()
    );
    if (net && !net.isDepositEnabled) {
      return { ok: false, message: `Deposits on ${payload.networkCode} are currently disabled.` };
    }
    const assigned = depositAddresses.find(
      (d) =>
        d.userId === currentProfile.id &&
        d.assetSymbol === payload.assetSymbol &&
        d.networkCode === payload.networkCode
    );
    if (!assigned) {
      return { ok: false, message: 'No deposit address assigned for this asset and network. Please request an address first.' };
    }
    const amt = Number(payload.amount);
    if (isNaN(amt) || amt <= 0) {
      return { ok: false, message: 'Please enter a valid deposit amount greater than zero.' };
    }
    const tx = payload.txHash.trim();
    if (!tx || tx.length < 10 || /\s/.test(tx)) {
      return { ok: false, message: 'A valid transaction hash / reference (min 10 chars, no spaces) is required.' };
    }
    const normalizedTx = tx.toLowerCase();
    const normalizedNet = payload.networkCode.trim().toUpperCase();
    const duplicateDeposit = deposits.some(
      (d) =>
        d.networkCode.trim().toUpperCase() === normalizedNet &&
        d.txHash.trim().toLowerCase() === normalizedTx
    );
    const duplicatePurchaseOrder = manualPurchaseOrders.some(
      (o) =>
        o.receivingNetwork.trim().toUpperCase() === normalizedNet &&
        (o.paymentTxHash?.trim().toLowerCase() ?? '') === normalizedTx &&
        o.status !== 'REJECTED' &&
        o.status !== 'CANCELLED'
    );
    if (duplicateDeposit || duplicatePurchaseOrder) {
      return { ok: false, message: 'Duplicate transaction hash detected on this network. This transaction has already been recorded.' };
    }

    const minDep = net?.minDeposit ?? 10;
    if (amt < minDep) {
      return { ok: false, message: `Amount is below the minimum deposit requirement of ${minDep} ${payload.assetSymbol}.` };
    }

    const now = new Date().toISOString();
    const newDep: DepositRecord = {
      id: `dep-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      userId: currentProfile.id,
      assetSymbol: payload.assetSymbol.toUpperCase(),
      networkCode: payload.networkCode,
      depositAddress: assigned.address,
      memoOrTag: assigned.memoOrTag,
      txHash: tx,
      fromAddress: null,
      amount: amt,
      confirmations: 1,
      requiredConfirmations: net?.requiredConfirmations ?? 12,
      addressVerified: true,
      networkVerified: true,
      amountVerified: true,
      duplicateChecked: true,
      kytStatus: 'passed',
      kytRiskScore: 10,
      status: 'PENDING_ADMIN_REVIEW',
      adminNote: null,
      reviewedBy: null,
      reviewedAt: null,
      creditedTxId: null,
      createdAt: now,
      updatedAt: now,
    };

    setDeposits((prev) => [newDep, ...prev]);
    return { ok: true, message: 'Deposit submitted successfully and queued for admin verification.' };
  };

  const assignDepositAddress = async (payload: {
    userId: string;
    assetSymbol: string;
    networkCode: string;
    address: string;
    memoOrTag?: string;
    requestId?: string;
  }): Promise<ActionResult> => {
    if (!currentProfile || !isAdmin) {
      return { ok: false, message: 'Unauthorized. Admin role required to assign deposit addresses.' };
    }

    if (backendMode) {
      const apiRes = await exchangeApi.assignDepositAddress(payload);
      if (!apiRes.ok || !apiRes.data) {
        return { ok: false, message: apiRes.message };
      }
      const saved = apiRes.data;
      setDepositAddresses((prev) => [
        saved,
        ...prev.filter(
          (d) =>
            !(
              d.userId === saved.userId &&
              d.assetSymbol === saved.assetSymbol &&
              d.networkCode === saved.networkCode
            )
        ),
      ]);
      const now = new Date().toISOString();
      setDepositAddressRequests((prev) =>
        prev.map((r) => {
          const matches = payload.requestId
            ? r.id === payload.requestId
            : r.userId === saved.userId &&
              r.assetSymbol === saved.assetSymbol &&
              r.networkCode === saved.networkCode &&
              r.status === 'PENDING';
          return matches && r.status === 'PENDING'
            ? {
                ...r,
                status: 'FULFILLED',
                assignedAddressId: saved.id,
                fulfilledBy: currentProfile.id,
                fulfilledAt: now,
                updatedAt: now,
              }
            : r;
        })
      );
      await refreshAccountData();
      return {
        ok: true,
        message: `Successfully assigned ${saved.assetSymbol} (${saved.networkCode}) address to customer.`,
      };
    }

    const targetCustomer = profiles.find((p) => p.id === payload.userId);
    if (!targetCustomer) {
      return { ok: false, message: 'Customer profile not found.' };
    }
    if (targetCustomer.accountStatus !== 'active') {
      return { ok: false, message: `Cannot assign deposit address to ${targetCustomer.accountStatus} customer account.` };
    }
    const trimmed = payload.address.trim();
    if (!trimmed) {
      return { ok: false, message: 'Deposit address cannot be empty.' };
    }
    const normalizedAsset = payload.assetSymbol.toUpperCase();
    const net = networks.find(
      (n) =>
        n.assetSymbol.toUpperCase() === normalizedAsset &&
        n.code.toUpperCase() === payload.networkCode.trim().toUpperCase()
    );
    if (net) {
      try {
        const regex = new RegExp(net.addressPattern);
        if (!regex.test(trimmed)) {
          return { ok: false, message: `Address format does not match ${net.code} network validation rules.` };
        }
      } catch {
        // Ignore malformed pattern
      }
      if (net.memoRequired && !payload.memoOrTag?.trim()) {
        return { ok: false, message: `Destination tag/memo is required for ${net.code}.` };
      }
    }
    const now = new Date().toISOString();
    const newAddr: DepositAddress = {
      id: `addr-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      userId: payload.userId,
      assetSymbol: normalizedAsset,
      networkCode: net?.code ?? payload.networkCode,
      custodyVaultId: 'vault-manual-admin',
      address: trimmed,
      memoOrTag: payload.memoOrTag?.trim() || null,
      createdAt: now,
    };
    setDepositAddresses((prev) => [
      newAddr,
      ...prev.filter(
        (d) => !(d.userId === payload.userId && d.assetSymbol === newAddr.assetSymbol && d.networkCode === newAddr.networkCode)
      ),
    ]);
    setDepositAddressRequests((prev) =>
      prev.map((r) => {
        const matches = payload.requestId
          ? r.id === payload.requestId
          : r.userId === payload.userId &&
            r.assetSymbol === newAddr.assetSymbol &&
            r.networkCode === newAddr.networkCode &&
            r.status === 'PENDING';
        return matches && r.status === 'PENDING'
          ? {
              ...r,
              status: 'FULFILLED',
              assignedAddressId: newAddr.id,
              fulfilledBy: currentProfile.id,
              fulfilledAt: now,
              updatedAt: now,
            }
          : r;
      })
    );
    pushSystemNotification(
      payload.userId,
      `Your ${newAddr.assetSymbol} deposit address is ready.`,
      `Your ${newAddr.assetSymbol} deposit address is ready. (${newAddr.assetSymbol} · ${newAddr.networkCode})`,
      'Deposit'
    );
    return { ok: true, message: `Successfully assigned ${newAddr.assetSymbol} (${newAddr.networkCode}) address to customer.` };
  };

  const cancelDepositAddressRequest = async (
    requestId: string,
    reason?: string
  ): Promise<ActionResult> => {
    if (!currentProfile || !isAdmin) {
      return { ok: false, message: 'Unauthorized. Admin role required.' };
    }

    if (backendMode) {
      const apiRes = await exchangeApi.cancelDepositAddressRequest(requestId, reason);
      if (!apiRes.ok || !apiRes.data) {
        return { ok: false, message: apiRes.message };
      }
      const updated = apiRes.data;
      setDepositAddressRequests((prev) =>
        prev.map((r) => (r.id === updated.id ? updated : r))
      );
      await refreshAccountData();
      return { ok: true, message: 'Deposit address request cancelled successfully.' };
    }

    const now = new Date().toISOString();
    let found = false;
    setDepositAddressRequests((prev) =>
      prev.map((r) => {
        if (r.id === requestId && r.status === 'PENDING') {
          found = true;
          return {
            ...r,
            status: 'CANCELLED',
            cancelledBy: currentProfile.id,
            cancelledAt: now,
            cancelReason: reason?.trim() || null,
            updatedAt: now,
          };
        }
        return r;
      })
    );

    if (!found) {
      return { ok: false, message: 'Request not found or already processed.' };
    }
    return { ok: true, message: 'Deposit address request cancelled successfully.' };
  };

  const requestWithdrawal = async (input: WithdrawalRequestInput): Promise<ActionResult> => {
    if (!currentProfile) return { ok: false, message: 'Please sign in first.' };

    if (backendMode) {
      const sig = JSON.stringify({
        assetSymbol: input.assetSymbol.trim().toUpperCase(),
        networkCode: input.networkCode.trim().toUpperCase(),
        destinationAddress: input.destinationAddress.trim(),
        memoOrTag: input.memoOrTag?.trim() ?? '',
        grossAmount: Number(input.grossAmount),
      });
      const apiRes = await runIdempotentApiCall(
        'withdrawal_submit',
        sig,
        undefined,
        'wd',
        (idempotencyKey) =>
          exchangeApi.submitWithdrawalRequest({
            assetSymbol: input.assetSymbol,
            networkCode: input.networkCode,
            destinationAddress: input.destinationAddress,
            memoOrTag: input.memoOrTag,
            grossAmount: input.grossAmount,
            twoFactorCode: input.twoFactorCode,
            currentPassword: input.currentPassword,
            idempotencyKey,
          })
      );
      if (!apiRes.ok || !apiRes.data) {
        return { ok: false, code: apiRes.code, message: apiRes.message };
      }
      await refreshAccountData();
      const processedAmount = formatQty(apiRes.data.grossAmount, 8);
      return {
        ok: true,
        message: [
          'Withdrawal Successful',
          '',
          'Your withdrawal request has been successfully Approved.',
          '',
          `Amount: ${processedAmount} ${apiRes.data.assetSymbol}`,
          '',
          'Your account balance has been updated.',
          '',
          'Thank you for using Zoomex.',
        ].join('\n'),
      };
    }

    const net = networks.find(
      (n) => n.assetSymbol === input.assetSymbol && n.code === input.networkCode
    );
    const bal = walletBalances.find(
      (b) => b.userId === currentProfile.id && b.assetSymbol === input.assetSymbol
    );
    const available = bal?.available ?? 0;
    const market = marketPrices.find((m) => m.symbol === `${input.assetSymbol}/USDT`);
    const quote = previewWithdrawal({
      accountStatus: currentProfile.accountStatus,
      kycStatus: currentProfile.kycStatus,
      twoFactorEnabled: currentProfile.twoFactorEnabled,
      twoFactorCode: input.twoFactorCode,
      currentPassword: input.currentPassword,
      network: net,
      destinationAddress: input.destinationAddress,
      memoOrTag: input.memoOrTag,
      grossAmount: input.grossAmount,
      availableBalance: available,
      estimatedUsdtPrice: input.assetSymbol === 'USDT' ? 1 : (market?.price ?? 0),
    });

    if (!quote.valid || !net || !bal) {
      return { ok: false, message: quote.error ?? 'Withdrawal validation failed.' };
    }

    const invRow = companyInventory.find((i) => i.assetSymbol === input.assetSymbol);
    if (!invRow || invRow.availableAmount < quote.grossAmount) {
      return {
        ok: false,
        code: 'INSUFFICIENT_COMPANY_INVENTORY',
        message: `Insufficient company inventory for ${input.assetSymbol}. Available inventory is ${formatQty(invRow?.availableAmount ?? 0, 8)} ${input.assetSymbol}.`,
      };
    }

    const now = new Date().toISOString();
    const wdId = exchangeService.generateId('wd');
    const txId = exchangeService.generateId('ltx');
    const nextAvailable = roundAmount(bal.available - quote.grossAmount, 8);
    const nextInvAvailable = roundAmount(invRow.availableAmount - quote.grossAmount, 8);

    const reqItem: WithdrawalRequest = {
      id: wdId,
      userId: currentProfile.id,
      assetSymbol: input.assetSymbol,
      networkCode: input.networkCode,
      destinationAddress: input.destinationAddress.trim(),
      memoOrTag: input.memoOrTag?.trim() || null,
      grossAmount: quote.grossAmount,
      networkFee: quote.networkFee,
      platformFee: quote.platformFee,
      netAmount: quote.netReceived,
      twoFactorVerified: Boolean(currentProfile.twoFactorEnabled),
      riskLevel: quote.riskLevel,
      kytStatus: 'passed',
      requiredApprovals: 1,
      approvals: [],
      custodyTxId: null,
      txHash: null,
      confirmations: 0,
      requiredConfirmations: net.requiredConfirmations,
      status: 'COMPLETED',
      failureReason: null,
      rejectionReason: null,
      idempotencyKey: `wd-${wdId}`,
      createdAt: now,
      updatedAt: now,
    };

    setWalletBalances((prev) =>
      prev.map((b) =>
        b.id === bal.id
          ? { ...b, available: nextAvailable, updatedAt: now }
          : b
      )
    );
    setCompanyInventory((prev) =>
      prev.map((i) =>
        i.id === invRow.id
          ? { ...i, availableAmount: nextInvAvailable, updatedAt: now }
          : i
      )
    );
    setWithdrawals((prev) => [reqItem, ...prev]);
    setLedgerTransactions((prev) => [
      {
        id: txId,
        userId: currentProfile.id,
        type: 'withdrawal_settle',
        referenceId: wdId,
        idempotencyKey: `wd-settle-${wdId}`,
        sourceAccount: 'customer_available',
        reasonCode: 'INTERNAL_WITHDRAWAL_PROCESSED',
        reversalOfTxId: null,
        summary: `Withdrawal processed internally: ${quote.netReceived} ${input.assetSymbol} net + ${quote.networkFee} network fee + ${quote.platformFee} platform fee (gross ${quote.grossAmount} ${input.assetSymbol}, ${input.networkCode})`,
        createdAt: now,
      },
      ...prev,
    ]);
    setLedgerEntries((prev) => [
      {
        id: exchangeService.generateId('le'),
        transactionId: txId,
        userId: currentProfile.id,
        assetSymbol: input.assetSymbol,
        bucket: 'available',
        deltaAmount: -quote.grossAmount,
        balanceAfter: nextAvailable,
        entryRole: 'debit_available_withdrawal',
        createdAt: now,
      },
      ...prev,
    ]);

    return {
      ok: true,
      message: [
        'Withdrawal Successful',
        '',
        'Your withdrawal request has been successfully Approved.',
        '',
        `Amount: ${formatQty(quote.grossAmount, 8)} ${input.assetSymbol}`,
        '',
        'Your account balance has been updated.',
        '',
        'Thank you for using Zoomex.',
      ].join('\n'),
    };
  };

  const cancelWithdrawal = async (withdrawalId: string): Promise<ActionResult> => {
    if (!currentProfile) return { ok: false, message: 'Authentication required.' };

    if (backendMode) {
      const apiRes = await runIdempotentApiCall(
        `withdrawal_cancel:${withdrawalId}`,
        withdrawalId,
        undefined,
        'wdcancel',
        (idempotencyKey) => exchangeApi.cancelWithdrawalRequest(withdrawalId, idempotencyKey)
      );
      if (!apiRes.ok) {
        return { ok: false, message: apiRes.message };
      }
      await refreshAccountData();
      return { ok: true, message: 'Withdrawal cancelled and reserved funds restored to available balance.' };
    }

    const wd = withdrawals.find((w) => w.id === withdrawalId && w.userId === currentProfile.id);
    if (!wd) return { ok: false, message: 'Withdrawal record not found.' };
    if (wd.status !== 'REQUESTED' && wd.status !== 'RISK_REVIEW' && wd.status !== 'PENDING_ADMIN_APPROVAL') {
      return { ok: false, message: `Withdrawal cannot be cancelled in status ${wd.status}.` };
    }
    const now = new Date().toISOString();
    const res = refundReservedWithdrawal({
      withdrawal: wd,
      targetStatus: 'CANCELLED',
      reason: 'Cancelled by customer prior to approval',
      balances: walletBalances,
      txId: exchangeService.generateId('ltx'),
      releaseEntryId: exchangeService.generateId('le'),
      creditEntryId: exchangeService.generateId('le'),
      nowIso: now,
    });
    if (!res.ok || !res.data) return { ok: false, message: res.error ?? 'Unable to cancel withdrawal.' };

    setWithdrawals((prev) => prev.map((w) => (w.id === wd.id ? res.data!.updatedWithdrawal : w)));
    setWalletBalances(res.data.updatedBalances);
    setLedgerTransactions((prev) => [res.data!.newTransaction, ...prev]);
    setLedgerEntries((prev) => [...res.data!.newEntries, ...prev]);
    return { ok: true, message: 'Withdrawal cancelled and reserved funds restored to available balance.' };
  };

  const requestTradeQuote = async (input: {
    kind: 'buy' | 'sell' | 'convert';
    pairSymbol?: string;
    fromAsset?: string;
    toAsset?: string;
    amount: number;
  }): Promise<ActionResult & { quote?: PriceQuoteRecord }> => {
    if (!currentProfile) return { ok: false, message: 'Please sign in first.' };
    if (!backendMode) {
      return { ok: false, message: 'Sign in with an active account to generate an executable quote.' };
    }
    const apiRes = await exchangeApi.requestTradingQuote(input);
    if (!apiRes.ok || !apiRes.data) {
      return { ok: false, message: apiRes.message };
    }
    return {
      ok: true,
      message: 'Live execution quote locked.',
      quote: apiRes.data,
    };
  };

  const executeTradeQuote = async (input: {
    quoteId: string;
    amount: number;
    idempotencyKey?: string;
  }): Promise<ActionResult & { execution?: ExecuteQuotePayload }> => {
    if (!currentProfile) return { ok: false, message: 'Please sign in first.' };
    if (!backendMode) {
      return { ok: false, message: 'Sign in with an active account to execute trades.' };
    }
    const sig = JSON.stringify({ quoteId: input.quoteId, amount: Number(input.amount) });
    const apiRes = await runIdempotentApiCall(
      `trading_execute:${input.quoteId}`,
      sig,
      input.idempotencyKey,
      'exec',
      (idempotencyKey) =>
        exchangeApi.executeTradingQuote({
          quoteId: input.quoteId,
          amount: input.amount,
          idempotencyKey,
        })
    );
    if (!apiRes.ok || !apiRes.data) {
      return { ok: false, message: apiRes.message };
    }
    await refreshAccountData();
    const label =
      apiRes.data.kind === 'convert' && apiRes.data.conversion
        ? `Converted ${apiRes.data.conversion.fromAmount} ${apiRes.data.conversion.fromAsset} to ${apiRes.data.conversion.toAmount} ${apiRes.data.conversion.toAsset}.`
        : apiRes.data.trade
          ? `Executed ${apiRes.data.trade.side.toUpperCase()} ${apiRes.data.trade.baseQuantity} ${apiRes.data.trade.baseAsset} at ${apiRes.data.trade.executedPrice} ${apiRes.data.trade.quoteAsset}.`
          : 'Trade executed successfully.';
    return {
      ok: true,
      message: label,
      execution: apiRes.data,
    };
  };

  const submitSpotOrder = async (input: SpotTradeInput): Promise<ActionResult> => {
    if (!currentProfile) return { ok: false, message: 'Please sign in first.' };
    const pair = tradingPairs.find((p) => p.symbol === input.pairSymbol);
    if (!pair) return { ok: false, message: 'Selected trading pair not found.' };

    const baseAssetMeta = assets.find((a) => a.symbol === pair.baseAsset);
    const quoteAssetMeta = assets.find((a) => a.symbol === pair.quoteAsset);
    const market = marketPrices.find((m) => m.symbol === pair.symbol);
    if (!market) return { ok: false, message: 'Market price quote unavailable.' };

    const effectiveOrderType: 'MARKET' | 'LIMIT' = input.orderType === 'LIMIT' ? 'LIMIT' : 'MARKET';
    const effectivePrice =
      effectiveOrderType === 'LIMIT'
        ? Number(input.limitPrice ?? 0)
        : market.price;

    if (effectiveOrderType === 'LIMIT' && (!Number.isFinite(effectivePrice) || effectivePrice <= 0)) {
      return { ok: false, message: 'Enter a valid positive limit price.' };
    }

    const usdtBal =
      walletBalances.find((b) => b.userId === currentProfile.id && b.assetSymbol === 'USDT')
        ?.available ?? 0;
    const baseBal =
      walletBalances.find(
        (b) => b.userId === currentProfile.id && b.assetSymbol === pair.baseAsset
      )?.available ?? 0;

    const preview =
      input.side === 'buy'
        ? calculateSpotBuyPreview({
            usdtAmount: input.amountInput,
            executionPrice: effectivePrice,
            feeRate: pair.feeRate,
            availableUsdt: usdtBal,
            minOrderUsdt: pair.minOrderUsdt,
            dataStatus: marketSettings.providerStatus,
            kycStatus: currentProfile.kycStatus,
            accountStatus: currentProfile.accountStatus,
            pairEnabled: pair.isEnabled,
            assetEnabled: Boolean(baseAssetMeta?.isEnabled && quoteAssetMeta?.isEnabled),
          })
        : calculateSpotSellPreview({
            baseQuantity: input.amountInput,
            executionPrice: effectivePrice,
            feeRate: pair.feeRate,
            availableBase: baseBal,
            minOrderUsdt: pair.minOrderUsdt,
            dataStatus: marketSettings.providerStatus,
            kycStatus: currentProfile.kycStatus,
            accountStatus: currentProfile.accountStatus,
            pairEnabled: pair.isEnabled,
            assetEnabled: Boolean(baseAssetMeta?.isEnabled && quoteAssetMeta?.isEnabled),
          });

    if (!preview.valid) {
      return { ok: false, message: preview.error ?? 'Order validation failed.' };
    }

    if (backendMode && effectiveOrderType === 'MARKET') {
      const quoteRes = await requestTradeQuote({
        kind: input.side,
        pairSymbol: pair.symbol,
        amount: input.amountInput,
      });
      if (!quoteRes.ok || !quoteRes.quote) {
        return { ok: false, message: quoteRes.message };
      }
      const execRes = await executeTradeQuote({
        quoteId: quoteRes.quote.id,
        amount: input.amountInput,
        idempotencyKey: exchangeService.generateId('ord'),
      });
      return { ok: execRes.ok, message: execRes.message };
    }

    return {
      ok: false,
      message: 'Instant internal trading settles Market orders against live server quotes.',
    };
  };

  const pushSystemNotification = (
    userId: string,
    title: string,
    message: string,
    category: NotificationCategory = 'Trade'
  ) => {
    const now = new Date().toISOString();
    const item: NotificationItem = {
      id: exchangeService.generateId('notif'),
      campaignId: 'system-manual-purchase',
      userId,
      title,
      message,
      category,
      isRead: false,
      readAt: null,
      createdAt: now,
    };
    setNotifications((prev) => [item, ...prev]);
  };

  const createManualPurchaseOrder = async (input: {
    pairSymbol: string;
    orderType: 'MARKET' | 'LIMIT';
    requestedQuoteAmount: number;
    limitPrice?: number | null;
    receivingAddressId: string;
  }): Promise<ActionResult & { order?: ManualPurchaseOrder }> => {
    if (!currentProfile) {
      return { ok: false, message: 'Please sign in first.' };
    }

    if (backendMode) {
      const sig = JSON.stringify({
        pairSymbol: input.pairSymbol,
        orderType: input.orderType,
        requestedQuoteAmount: Number(input.requestedQuoteAmount),
        limitPrice: input.limitPrice ?? null,
        receivingAddressId: input.receivingAddressId,
      });
      const apiRes = await runIdempotentApiCall(
        'mpo_create',
        sig,
        undefined,
        'mpo',
        (idempotencyKey) =>
          exchangeApi.createPurchaseOrder({
            ...input,
            idempotencyKey,
          })
      );
      if (!apiRes.ok || !apiRes.data) {
        return { ok: false, message: apiRes.message };
      }
      const created = apiRes.data;
      setManualPurchaseOrders((prev) => [created, ...prev.filter((o) => o.id !== created.id)]);
      await refreshAccountData();
      return {
        ok: true,
        message: `Purchase order ${created.orderRef} created. Follow the payment instructions to submit your transaction reference.`,
        order: created,
      };
    }

    const pair = tradingPairs.find((p) => p.symbol === input.pairSymbol);
    const baseAsset = pair ? assets.find((a) => a.symbol === pair.baseAsset) : undefined;
    const quoteAsset = pair ? assets.find((a) => a.symbol === pair.quoteAsset) : undefined;
    const market = pair ? marketPrices.find((m) => m.symbol === pair.symbol) : undefined;
    const referenceMarketPrice = market && market.price > 0 ? market.price : 0;

    const selectedAddr = receivingAddresses.find((r) => r.id === input.receivingAddressId);
    const networkConfig = selectedAddr
      ? networks.find(
          (n) =>
            n.assetSymbol === selectedAddr.assetSymbol &&
            n.code === selectedAddr.networkCode
        )
      : undefined;

    const now = new Date().toISOString();
    const id = exchangeService.generateId('mpo');
    const orderRef = `MPO-${now.slice(0, 10).replace(/-/g, '')}-${id.slice(-6).toUpperCase()}`;

    const res = createManualPurchaseOrderRecord({
      id,
      orderRef,
      eventId: exchangeService.generateId('mpe'),
      userId: currentProfile.id,
      actorLabel: currentProfile.fullName,
      side: 'buy',
      orderType: input.orderType,
      pair,
      baseAsset,
      quoteAsset,
      requestedQuoteAmount: input.requestedQuoteAmount,
      limitPrice: input.limitPrice,
      referenceMarketPrice,
      accountStatus: currentProfile.accountStatus,
      kycStatus: currentProfile.kycStatus,
      receivingAddress: selectedAddr,
      networkConfig,
      nowIso: now,
    });

    if (!res.ok || !res.data) {
      return { ok: false, message: res.error ?? 'Unable to create purchase order.' };
    }

    setManualPurchaseOrders((prev) => [res.data!, ...prev]);
    pushSystemNotification(
      currentProfile.id,
      `Purchase Request Created (${res.data.orderRef})`,
      `Send ${res.data.totalPaymentAmount} ${res.data.paymentAsset} on ${res.data.receivingNetwork} to complete your ${res.data.pairSymbol} manual buy order.`,
      'Trade'
    );

    return {
      ok: true,
      message: `Purchase order ${res.data.orderRef} created. Follow the payment instructions to submit your transaction reference.`,
      order: res.data,
    };
  };

  const submitManualPurchasePaymentDetails = async (input: {
    orderId: string;
    paymentTxHash: string;
    actualAmountSent: number;
    paymentNote?: string;
  }): Promise<ActionResult & { order?: ManualPurchaseOrder }> => {
    if (!currentProfile) {
      return { ok: false, message: 'Authentication required.' };
    }

    if (backendMode) {
      const sig = JSON.stringify({
        orderId: input.orderId,
        paymentTxHash: input.paymentTxHash.trim(),
        actualAmountSent: Number(input.actualAmountSent),
        paymentNote: input.paymentNote?.trim() ?? '',
      });
      const apiRes = await runIdempotentApiCall(
        `mpo_payment:${input.orderId}`,
        sig,
        undefined,
        'mpopay',
        (idempotencyKey) =>
          exchangeApi.submitPurchasePayment(input.orderId, {
            paymentTxHash: input.paymentTxHash,
            actualAmountSent: input.actualAmountSent,
            paymentNote: input.paymentNote,
            idempotencyKey,
          })
      );
      if (!apiRes.ok || !apiRes.data) {
        return { ok: false, message: apiRes.message };
      }
      const updated = apiRes.data;
      setManualPurchaseOrders((prev) =>
        prev.map((o) => (o.id === updated.id ? updated : o))
      );
      await refreshAccountData();
      return {
        ok: true,
        message: `Payment details submitted for ${updated.orderRef}. Order status is now ${updated.status}.`,
        order: updated,
      };
    }

    const target = manualPurchaseOrders.find((o) => o.id === input.orderId);
    if (!target || target.userId !== currentProfile.id) {
      return { ok: false, message: 'Purchase order not found.' };
    }

    const res = submitManualPurchasePayment({
      order: target,
      actorUserId: currentProfile.id,
      actorLabel: currentProfile.fullName,
      actorAccountStatus: currentProfile.accountStatus,
      paymentTxHash: input.paymentTxHash,
      actualAmountSent: input.actualAmountSent,
      paymentNote: input.paymentNote,
      existingOrders: manualPurchaseOrders,
      existingDeposits: deposits,
      eventId: exchangeService.generateId('mpe'),
      nowIso: new Date().toISOString(),
    });

    if (!res.ok || !res.data) {
      return { ok: false, message: res.error ?? 'Unable to submit payment details.' };
    }

    setManualPurchaseOrders((prev) =>
      prev.map((o) => (o.id === target.id ? res.data! : o))
    );
    pushSystemNotification(
      currentProfile.id,
      `Payment Submitted (${res.data.orderRef})`,
      `Transaction reference recorded for ${res.data.pairSymbol}. An administrator will independently verify your payment.`,
      'Trade'
    );

    return {
      ok: true,
      message: `Payment details submitted for ${res.data.orderRef}. Order status is now PAYMENT_SUBMITTED.`,
      order: res.data,
    };
  };

  const cancelManualPurchaseOrder = async (
    orderId: string,
    reason?: string
  ): Promise<ActionResult> => {
    if (!currentProfile) return { ok: false, message: 'Authentication required.' };

    if (backendMode) {
      const sig = JSON.stringify({ orderId, reason: reason?.trim() ?? '' });
      const apiRes = await runIdempotentApiCall(
        `mpo_cancel:${orderId}`,
        sig,
        undefined,
        'mpocancel',
        (idempotencyKey) => exchangeApi.cancelPurchaseOrder(orderId, reason, idempotencyKey)
      );
      if (!apiRes.ok || !apiRes.data) {
        return { ok: false, message: apiRes.message };
      }
      const cancelled = apiRes.data;
      setManualPurchaseOrders((prev) =>
        prev.map((o) => (o.id === cancelled.id ? cancelled : o))
      );
      await refreshAccountData();
      return { ok: true, message: `Order ${cancelled.orderRef} cancelled.` };
    }

    const target = manualPurchaseOrders.find((o) => o.id === orderId);
    if (!target || target.userId !== currentProfile.id) {
      return { ok: false, message: 'Purchase order not found.' };
    }

    const res = cancelManualPurchaseOrderRecord({
      order: target,
      actorUserId: currentProfile.id,
      actorLabel: currentProfile.fullName,
      reason,
      eventId: exchangeService.generateId('mpe'),
      nowIso: new Date().toISOString(),
    });

    if (!res.ok || !res.data) {
      return { ok: false, message: res.error ?? 'Unable to cancel purchase order.' };
    }

    setManualPurchaseOrders((prev) =>
      prev.map((o) => (o.id === target.id ? res.data! : o))
    );
    pushSystemNotification(
      currentProfile.id,
      `Order Cancelled (${res.data.orderRef})`,
      `Your manual crypto purchase order ${res.data.orderRef} has been cancelled.`,
      'Trade'
    );

    return { ok: true, message: `Order ${res.data.orderRef} cancelled.` };
  };

  const saveReceivingAddress = async (payload: {
    id?: string;
    assetSymbol: string;
    networkCode: string;
    address: string;
    memoOrTag?: string;
    label?: string;
    isActive?: boolean;
  }): Promise<ActionResult & { receivingAddress?: ReceivingAddress }> => {
    if (!currentProfile || !isAdmin) {
      return { ok: false, message: 'Administrator permission required.' };
    }

    if (backendMode) {
      const apiRes = await exchangeApi.saveReceivingAddress(payload);
      if (!apiRes.ok || !apiRes.data) {
        return { ok: false, message: apiRes.message };
      }
      const saved = apiRes.data;
      setReceivingAddresses((prev) => {
        const exists = prev.some((a) => a.id === saved.id);
        return exists ? prev.map((a) => (a.id === saved.id ? saved : a)) : [saved, ...prev];
      });
      await refreshAccountData();
      return {
        ok: true,
        message: `Receiving address saved for ${saved.assetSymbol} (${saved.networkCode}).`,
        receivingAddress: saved,
      };
    }

    const net = networks.find(
      (n) =>
        n.assetSymbol === payload.assetSymbol.trim().toUpperCase() &&
        n.code === payload.networkCode.trim().toUpperCase()
    );
    const id = payload.id?.trim() || exchangeService.generateId('recv');
    const res = upsertReceivingAddressRecord({
      id,
      assetSymbol: payload.assetSymbol,
      networkCode: payload.networkCode,
      address: payload.address,
      memoOrTag: payload.memoOrTag,
      label: payload.label,
      isActive: payload.isActive,
      adminUserId: currentProfile.id,
      adminLabel: currentProfile.fullName,
      adminRole: currentRole,
      existingAddresses: receivingAddresses,
      networkConfig: net,
      nowIso: new Date().toISOString(),
    });

    if (!res.ok || !res.data) {
      return { ok: false, message: res.error ?? 'Unable to save receiving address.' };
    }

    const exists = receivingAddresses.some((a) => a.id === res.data!.id);
    setReceivingAddresses((prev) =>
      exists
        ? prev.map((a) => (a.id === res.data!.id ? res.data! : a))
        : [res.data!, ...prev]
    );
    appendAudit({
      action: exists ? 'RECEIVING_ADDRESS_UPDATED' : 'RECEIVING_ADDRESS_CREATED',
      affectedUserId: null,
      recordType: 'receiving_addresses',
      recordId: res.data.id,
      details: `${exists ? 'Updated' : 'Registered'} receiving address for ${res.data.assetSymbol} (${res.data.networkCode}): ${res.data.address}`,
    });

    return {
      ok: true,
      message: `Receiving address saved for ${res.data.assetSymbol} (${res.data.networkCode}).`,
      receivingAddress: res.data,
    };
  };

  const toggleReceivingAddressStatus = async (
    addressId: string,
    isActive: boolean,
    note?: string
  ): Promise<ActionResult> => {
    if (!currentProfile || !isAdmin) {
      return { ok: false, message: 'Administrator permission required.' };
    }

    if (backendMode) {
      const apiRes = await exchangeApi.toggleReceivingAddressStatus(addressId, isActive, note);
      if (!apiRes.ok || !apiRes.data) {
        return { ok: false, message: apiRes.message };
      }
      const updated = apiRes.data;
      setReceivingAddresses((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
      await refreshAccountData();
      return {
        ok: true,
        message: `Receiving address marked ${updated.isActive ? 'active' : 'disabled'}. Existing submitted orders retain their snapshot.`,
      };
    }

    const target = receivingAddresses.find((a) => a.id === addressId);
    if (!target) return { ok: false, message: 'Receiving address not found.' };

    const res = toggleReceivingAddressStatusRecord({
      addressRecord: target,
      nextIsActive: isActive,
      adminUserId: currentProfile.id,
      adminLabel: currentProfile.fullName,
      adminRole: currentRole,
      note,
      nowIso: new Date().toISOString(),
    });

    if (!res.ok || !res.data) {
      return { ok: false, message: res.error ?? 'Unable to update address status.' };
    }

    setReceivingAddresses((prev) =>
      prev.map((a) => (a.id === addressId ? res.data! : a))
    );
    appendAudit({
      action: isActive ? 'RECEIVING_ADDRESS_ACTIVATED' : 'RECEIVING_ADDRESS_DISABLED',
      affectedUserId: null,
      recordType: 'receiving_addresses',
      recordId: addressId,
      details: `${isActive ? 'Activated' : 'Disabled'} ${target.assetSymbol} (${target.networkCode}) receiving address ${target.address}.`,
    });

    return {
      ok: true,
      message: `Receiving address marked ${isActive ? 'active' : 'disabled'}. Existing submitted orders retain their snapshot.`,
    };
  };

  const reviewManualPurchaseOrder = async (input: {
    orderId: string;
    targetStatus: 'UNDER_REVIEW' | 'APPROVED' | 'REJECTED';
    checklist?: Partial<ManualPurchaseVerificationChecklist>;
    adminRemark?: string;
    rejectionReason?: string;
    expectedVersion?: number;
  }): Promise<ActionResult & { order?: ManualPurchaseOrder }> => {
    if (!currentProfile || !isAdmin) {
      return { ok: false, message: 'Administrator permission required.' };
    }

    if (backendMode) {
      const sig = JSON.stringify({
        orderId: input.orderId,
        targetStatus: input.targetStatus,
        checklist: input.checklist ?? null,
        adminRemark: input.adminRemark ?? '',
        rejectionReason: input.rejectionReason ?? '',
        expectedVersion: input.expectedVersion ?? null,
      });
      const apiRes = await runIdempotentApiCall(
        `mpo_review:${input.orderId}`,
        sig,
        undefined,
        'mporev',
        (idempotencyKey) =>
          exchangeApi.reviewManualPurchaseOrder(input.orderId, {
            targetStatus: input.targetStatus,
            checklist: input.checklist,
            adminRemark: input.adminRemark,
            rejectionReason: input.rejectionReason,
            expectedVersion: input.expectedVersion,
            idempotencyKey,
          })
      );
      if (!apiRes.ok || !apiRes.data) {
        await refreshAccountData();
        return { ok: false, message: apiRes.message };
      }
      const updated = apiRes.data;
      setManualPurchaseOrders((prev) =>
        prev.map((o) => (o.id === updated.id ? updated : o))
      );
      await refreshAccountData();
      return {
        ok: true,
        message: `Order ${updated.orderRef} updated to ${updated.status}.`,
        order: updated,
      };
    }

    const target = manualPurchaseOrders.find((o) => o.id === input.orderId);
    if (!target) return { ok: false, message: 'Manual purchase order not found.' };

    const res = reviewManualPurchaseOrderRecord({
      order: target,
      adminUserId: currentProfile.id,
      adminLabel: currentProfile.fullName,
      adminRole: currentRole,
      targetStatus: input.targetStatus,
      checklist: input.checklist,
      adminRemark: input.adminRemark,
      rejectionReason: input.rejectionReason,
      expectedVersion: input.expectedVersion,
      existingOrders: manualPurchaseOrders,
      existingDeposits: deposits,
      eventId: exchangeService.generateId('mpe'),
      nowIso: new Date().toISOString(),
    });

    if (!res.ok || !res.data) {
      return { ok: false, message: res.error ?? 'Order review failed.' };
    }

    setManualPurchaseOrders((prev) =>
      prev.map((o) => (o.id === target.id ? res.data! : o))
    );

    const actionMap = {
      UNDER_REVIEW: 'MANUAL_PURCHASE_UNDER_REVIEW',
      APPROVED: 'MANUAL_PURCHASE_APPROVED',
      REJECTED: 'MANUAL_PURCHASE_REJECTED',
    } as const;
    const titleMap = {
      UNDER_REVIEW: `Order Under Review (${res.data.orderRef})`,
      APPROVED: `Order Approved for Fulfilment (${res.data.orderRef})`,
      REJECTED: `Purchase Order Rejected (${res.data.orderRef})`,
    };
    const msgMap = {
      UNDER_REVIEW: `Your ${res.data.pairSymbol} payment proof is currently under verification review.`,
      APPROVED: `Your payment for ${res.data.orderRef} passed verification and is awaiting final wallet credit.`,
      REJECTED: `Your purchase order ${res.data.orderRef} was rejected. Reason: ${res.data.rejectionReason}`,
    };

    appendAudit({
      action: actionMap[input.targetStatus],
      affectedUserId: target.userId,
      recordType: 'manual_purchase_orders',
      recordId: target.id,
      details: `${input.targetStatus} order ${res.data.orderRef} (${res.data.pairSymbol}). ${res.data.rejectionReason || res.data.adminRemark || ''}`,
    });
    pushSystemNotification(
      target.userId,
      titleMap[input.targetStatus],
      msgMap[input.targetStatus],
      'Trade'
    );

    return {
      ok: true,
      message: `Order ${res.data.orderRef} updated to ${res.data.status}.`,
      order: res.data,
    };
  };

  const fulfilManualPurchaseOrder = async (input: {
    orderId: string;
    finalCryptoAmount?: number;
    finalFeeUsdt?: number;
    adminRemark?: string;
    expectedVersion?: number;
  }): Promise<ActionResult & { order?: ManualPurchaseOrder }> => {
    if (!currentProfile || !isAdmin) {
      return { ok: false, message: 'Administrator permission required.' };
    }

    if (backendMode) {
      const sig = JSON.stringify({
        orderId: input.orderId,
        finalCryptoAmount: input.finalCryptoAmount ?? null,
        finalFeeUsdt: input.finalFeeUsdt ?? null,
        adminRemark: input.adminRemark ?? '',
        expectedVersion: input.expectedVersion ?? null,
      });
      const apiRes = await runIdempotentApiCall(
        `mpo_fulfil:${input.orderId}`,
        sig,
        undefined,
        'mpofulfil',
        (idempotencyKey) =>
          exchangeApi.fulfilManualPurchaseOrder(input.orderId, {
            finalCryptoAmount: input.finalCryptoAmount,
            finalFeeUsdt: input.finalFeeUsdt,
            adminRemark: input.adminRemark,
            expectedVersion: input.expectedVersion,
            idempotencyKey,
          })
      );
      if (!apiRes.ok || !apiRes.data) {
        await refreshAccountData();
        return { ok: false, message: apiRes.message };
      }
      const updated = apiRes.data;
      setManualPurchaseOrders((prev) =>
        prev.map((o) => (o.id === updated.id ? updated : o))
      );
      await refreshAccountData();
      return {
        ok: true,
        message: `Order ${updated.orderRef} fulfilled. Credited ${updated.finalCryptoAmount} ${updated.baseAsset} via ledger transaction ${updated.creditedTxId ?? 'posted'}.`,
        order: updated,
      };
    }

    const target = manualPurchaseOrders.find((o) => o.id === input.orderId);
    if (!target) return { ok: false, message: 'Manual purchase order not found.' };

    const customer = profiles.find((p) => p.id === target.userId);
    const res = fulfilManualPurchaseOrderRecord({
      order: target,
      adminUserId: currentProfile.id,
      adminLabel: currentProfile.fullName,
      adminRole: currentRole,
      customerAccountStatus: customer?.accountStatus ?? 'closed',
      finalCryptoAmount: input.finalCryptoAmount,
      finalFeeUsdt: input.finalFeeUsdt,
      adminRemark: input.adminRemark,
      expectedVersion: input.expectedVersion,
      existingOrders: manualPurchaseOrders,
      existingDeposits: deposits,
      balances: walletBalances,
      ledgerTransactions,
      txId: exchangeService.generateId('ltx'),
      entryId: exchangeService.generateId('le'),
      balanceId: exchangeService.generateId('wb'),
      eventId: exchangeService.generateId('mpe'),
      nowIso: new Date().toISOString(),
    });

    if (!res.ok || !res.data) {
      return { ok: false, message: res.error ?? 'Order fulfilment failed.' };
    }

    const { updatedOrder, updatedBalances, newTransaction, newEntry } = res.data;
    setManualPurchaseOrders((prev) =>
      prev.map((o) => (o.id === target.id ? updatedOrder : o))
    );
    setWalletBalances(updatedBalances);
    setLedgerTransactions((prev) => [newTransaction, ...prev]);
    setLedgerEntries((prev) => [newEntry, ...prev]);

    appendAudit({
      action: 'MANUAL_PURCHASE_FULFILLED',
      affectedUserId: target.userId,
      recordType: 'manual_purchase_orders',
      recordId: target.id,
      details: `Fulfilled ${updatedOrder.orderRef}: credited ${updatedOrder.finalCryptoAmount} ${updatedOrder.baseAsset} via ledger tx ${newTransaction.id}.`,
    });
    pushSystemNotification(
      target.userId,
      `Order Completed & Credited (${updatedOrder.orderRef})`,
      `${updatedOrder.finalCryptoAmount} ${updatedOrder.baseAsset} has been credited to your internal wallet ledger.`,
      'Trade'
    );

    return {
      ok: true,
      message: `Order ${updatedOrder.orderRef} fulfilled. Credited ${updatedOrder.finalCryptoAmount} ${updatedOrder.baseAsset} via ledger transaction ${newTransaction.id}.`,
      order: updatedOrder,
    };
  };

  const markNotificationRead = async (notificationId: string): Promise<void> => {
    const now = new Date().toISOString();
    setNotifications((prev) =>
      prev.map((n) => (n.id === notificationId && !n.isRead ? { ...n, isRead: true, readAt: now } : n))
    );
    if (backendMode) {
      await exchangeApi.markNotificationRead(notificationId);
    }
  };

  const markAllNotificationsRead = async (): Promise<void> => {
    if (!currentUserId) return;
    const now = new Date().toISOString();
    setNotifications((prev) =>
      prev.map((n) =>
        n.userId === currentUserId && !n.isRead ? { ...n, isRead: true, readAt: now } : n
      )
    );
    if (backendMode) {
      await exchangeApi.markAllNotificationsRead();
    }
  };

  // Admin Operations
  const toggleCustomerAccountStatus = async (
    customerUserId: string,
    nextStatus: AccountStatus,
    reason: string
  ): Promise<ActionResult> => {
    if (!isAdmin) return { ok: false, message: 'Admin permission required.' };

    if (backendMode) {
      const apiRes = await exchangeApi.updateCustomerStatus(customerUserId, nextStatus);
      if (!apiRes.ok) {
        return { ok: false, message: apiRes.message };
      }
      await refreshAccountData();
      return {
        ok: true,
        message: apiRes.message || `Customer account marked as ${nextStatus}.`,
      };
    }

    setProfiles((prev) =>
      prev.map((p) => (p.id === customerUserId ? { ...p, accountStatus: nextStatus } : p))
    );
    appendAudit({
      action: nextStatus === 'suspended' ? 'CUSTOMER_SUSPENDED' : 'CUSTOMER_REACTIVATED',
      affectedUserId: customerUserId,
      recordType: 'profiles',
      recordId: customerUserId,
      details: `${nextStatus === 'suspended' ? 'Suspended' : 'Reactivated'} account. Note: ${reason || 'Administrative review'}`,
    });
    return {
      ok: true,
      message: `Customer account marked as ${nextStatus}.`,
    };
  };

  const reviewKyc = async (
    submissionId: string,
    decision: 'approved' | 'rejected',
    rejectionReason?: string
  ): Promise<ActionResult> => {
    if (!isAdmin) return { ok: false, message: 'Admin permission required.' };

    if (backendMode) {
      const apiRes = await exchangeApi.reviewAdminKyc(submissionId, decision, rejectionReason);
      if (!apiRes.ok) {
        return { ok: false, message: apiRes.message };
      }
      await refreshAccountData();
      return { ok: true, message: `KYC submission ${decision}.` };
    }

    const target = kycSubmissions.find((k) => k.id === submissionId);
    if (!target) return { ok: false, message: 'KYC submission not found.' };
    if (decision === 'approved' && target.sanctionsStatus === 'match') {
      return { ok: false, message: 'KYC submission cannot be approved while sanctions status is match.' };
    }
    if (decision === 'rejected' && !rejectionReason?.trim()) {
      return { ok: false, message: 'Provide a rejection reason before rejecting KYC.' };
    }
    const now = new Date().toISOString();
    setKycSubmissions((prev) =>
      prev.map((k) =>
        k.id === submissionId
          ? {
              ...k,
              status: decision,
              sanctionsStatus: k.sanctionsStatus,
              livenessPassed: k.livenessPassed,
              rejectionReason: decision === 'rejected' ? rejectionReason!.trim() : null,
              reviewedBy: currentUserId,
              reviewedAt: now,
            }
          : k
      )
    );
    setProfiles((prev) =>
      prev.map((p) => (p.id === target.userId ? { ...p, kycStatus: decision } : p))
    );
    appendAudit({
      action: decision === 'approved' ? 'KYC_APPROVED' : 'KYC_REJECTED',
      affectedUserId: target.userId,
      recordType: 'kyc_submissions',
      recordId: submissionId,
      details:
        decision === 'approved'
          ? 'Approved manual customer KYC verification.'
          : `Rejected KYC verification: ${rejectionReason?.trim()}`,
    });
    return { ok: true, message: `KYC submission ${decision}.` };
  };

  const confirmDepositFinality = async (
    depositId: string,
    confirmations?: number
  ): Promise<ActionResult> => {
    if (!isAdmin || !currentUserId) return { ok: false, message: 'Admin permission required.' };

    if (backendMode) {
      const sig = JSON.stringify({ depositId, confirmations: confirmations ?? null });
      const apiRes = await runIdempotentApiCall(
        `dep_finality:${depositId}`,
        sig,
        undefined,
        'depfin',
        (idempotencyKey) =>
          exchangeApi.confirmDepositFinality(depositId, confirmations, idempotencyKey)
      );
      if (!apiRes.ok || !apiRes.data) {
        await refreshAccountData();
        return { ok: false, message: apiRes.message };
      }
      const updated = apiRes.data;
      setDeposits((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
      await refreshAccountData();
      return {
        ok: true,
        message: `Confirmations updated to ${updated.confirmations}/${updated.requiredConfirmations}.`,
      };
    }

    const target = deposits.find((d) => d.id === depositId);
    if (!target) return { ok: false, message: 'Deposit record not found.' };
    if (target.status === 'CREDITED' || target.status === 'REJECTED') {
      return { ok: false, message: 'Cannot modify block confirmations for a terminal deposit.' };
    }
    const nextConfirmations = Math.max(
      target.confirmations,
      confirmations ?? target.requiredConfirmations
    );
    const now = new Date().toISOString();
    setDeposits((prev) =>
      prev.map((d) =>
        d.id === depositId
          ? {
              ...d,
              confirmations: nextConfirmations,
              updatedAt: now,
            }
          : d
      )
    );
    appendAudit({
      action: 'DEPOSIT_FINALITY_VERIFIED',
      affectedUserId: target.userId,
      recordType: 'deposits',
      recordId: depositId,
      details: `Verified on-chain block finality for deposit ${target.amount} ${target.assetSymbol} (${target.networkCode}): ${nextConfirmations}/${target.requiredConfirmations} confirmations.`,
    });
    return {
      ok: true,
      message: `Confirmations updated to ${nextConfirmations}/${target.requiredConfirmations}.`,
    };
  };

  const reviewDeposit = async (
    depositId: string,
    decision: 'approved' | 'rejected',
    adminNote: string
  ): Promise<ActionResult> => {
    if (!isAdmin || !currentUserId) return { ok: false, message: 'Admin permission required.' };

    if (backendMode) {
      const sig = JSON.stringify({ depositId, decision, adminNote });
      const apiRes = await runIdempotentApiCall(
        `dep_review:${depositId}`,
        sig,
        undefined,
        'deprev',
        (idempotencyKey) =>
          exchangeApi.reviewDeposit(depositId, decision, adminNote, idempotencyKey)
      );
      if (!apiRes.ok || !apiRes.data) {
        await refreshAccountData();
        return { ok: false, message: apiRes.message };
      }
      const updated = apiRes.data;
      setDeposits((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
      await refreshAccountData();
      return {
        ok: true,
        message:
          decision === 'approved'
            ? 'Verified deposit approved and credited once to ledger.'
            : 'Deposit rejected.',
      };
    }

    const target = deposits.find((d) => d.id === depositId);
    if (!target) return { ok: false, message: 'Deposit record not found.' };
    const now = new Date().toISOString();

    if (decision === 'rejected') {
      if (target.status === 'CREDITED' || target.status === 'REJECTED') {
        return { ok: false, message: 'This deposit has already reached a terminal state.' };
      }
      setDeposits((prev) =>
        prev.map((d) =>
          d.id === depositId
            ? {
                ...d,
                status: 'REJECTED',
                adminNote: adminNote.trim() || 'Rejected by administrator',
                reviewedBy: currentUserId,
                reviewedAt: now,
                updatedAt: now,
              }
            : d
        )
      );
      appendAudit({
        action: 'DEPOSIT_REJECTED',
        affectedUserId: target.userId,
        recordType: 'deposits',
        recordId: depositId,
        details: `Rejected deposit ${target.amount} ${target.assetSymbol} (${target.networkCode}). ${adminNote}`,
      });
      return { ok: true, message: 'Deposit rejected.' };
    }

    const customer = profiles.find((p) => p.id === target.userId);
    const applied = applyDepositApproval({
      deposit: target,
      existingDeposits: deposits,
      balances: walletBalances,
      ledgerTransactions,
      customerAccountStatus: customer?.accountStatus ?? 'closed',
      existingManualPurchaseOrders: manualPurchaseOrders,
      adminUserId: currentUserId,
      adminNote,
      nowIso: now,
      txId: exchangeService.generateId('ltx'),
      entryId: exchangeService.generateId('le'),
      balanceId: exchangeService.generateId('bal'),
    });

    if (!applied.ok || !applied.data) {
      return { ok: false, message: applied.error ?? 'Deposit verification failed.' };
    }

    setDeposits((prev) =>
      prev.map((d) => (d.id === depositId ? applied.data!.updatedDeposit : d))
    );
    setWalletBalances(applied.data.updatedBalances);
    setLedgerTransactions((prev) => [applied.data!.newTransaction, ...prev]);
    setLedgerEntries((prev) => [applied.data!.newEntry, ...prev]);

    appendAudit({
      action: 'DEPOSIT_VERIFIED_AND_CREDITED',
      affectedUserId: target.userId,
      recordType: 'deposits',
      recordId: depositId,
      details: `Approved & credited verified deposit of ${target.amount} ${target.assetSymbol} (${target.networkCode}, tx ${target.txHash}).`,
    });

    return { ok: true, message: 'Verified deposit approved and credited once to ledger.' };
  };

  const reviewWithdrawal = async (
    withdrawalId: string,
    decision: 'approved' | 'rejected',
    note: string
  ): Promise<ActionResult> => {
    if (!isAdmin || !currentUserId || !currentProfile) {
      return { ok: false, message: 'Admin permission required.' };
    }

    if (backendMode) {
      const sig = JSON.stringify({ withdrawalId, decision, note });
      const apiRes = await runIdempotentApiCall(
        `wd_review:${withdrawalId}`,
        sig,
        undefined,
        'wdrev',
        (idempotencyKey) =>
          exchangeApi.reviewAdminWithdrawal(withdrawalId, decision, note, idempotencyKey)
      );
      if (!apiRes.ok || !apiRes.data) {
        await refreshAccountData();
        return { ok: false, message: apiRes.message };
      }
      await refreshAccountData();
      if (decision === 'rejected') {
        return { ok: true, message: 'Withdrawal rejected and reserved funds returned to available balance.' };
      }
      return {
        ok: true,
        message:
          apiRes.data.status === 'APPROVED'
            ? 'Withdrawal approved and queued for manual external settlement.'
            : 'First approval recorded. Second distinct administrator approval required.',
      };
    }

    const target = withdrawals.find((w) => w.id === withdrawalId);
    if (!target) return { ok: false, message: 'Withdrawal record not found.' };
    const now = new Date().toISOString();

    const res = applyWithdrawalApprovalDecision({
      withdrawal: target,
      adminUserId: currentUserId,
      adminLabel: currentProfile.fullName,
      adminRole: currentRole,
      decision,
      note,
      nowIso: now,
    });

    if (!res.ok || !res.data) {
      return { ok: false, message: res.error ?? 'Unable to record withdrawal decision.' };
    }

    if (decision === 'rejected') {
      const refunded = refundReservedWithdrawal({
        withdrawal: res.data,
        targetStatus: 'REJECTED',
        reason: note.trim(),
        balances: walletBalances,
        txId: exchangeService.generateId('ltx'),
        releaseEntryId: exchangeService.generateId('le'),
        creditEntryId: exchangeService.generateId('le'),
        nowIso: now,
      });
      if (!refunded.ok || !refunded.data) {
        return { ok: false, message: refunded.error ?? 'Failed to release reserved balance.' };
      }
      setWithdrawals((prev) =>
        prev.map((w) => (w.id === withdrawalId ? refunded.data!.updatedWithdrawal : w))
      );
      setWalletBalances(refunded.data.updatedBalances);
      setLedgerTransactions((prev) => [refunded.data!.newTransaction, ...prev]);
      setLedgerEntries((prev) => [...refunded.data!.newEntries, ...prev]);
      appendAudit({
        action: 'WITHDRAWAL_REJECTED',
        affectedUserId: target.userId,
        recordType: 'withdrawals',
        recordId: withdrawalId,
        details: `Rejected withdrawal of ${target.grossAmount} ${target.assetSymbol}. Reason: ${note}`,
      });
      return { ok: true, message: 'Withdrawal rejected and reserved funds returned to available balance.' };
    }

    setWithdrawals((prev) => prev.map((w) => (w.id === withdrawalId ? res.data! : w)));
    appendAudit({
      action:
        res.data.status === 'APPROVED'
          ? 'WITHDRAWAL_APPROVED'
          : 'WITHDRAWAL_PARTIAL_APPROVAL',
      affectedUserId: target.userId,
      recordType: 'withdrawals',
      recordId: withdrawalId,
      details: `Recorded approval for ${target.grossAmount} ${target.assetSymbol} withdrawal (status: ${res.data.status}).`,
    });
    return {
      ok: true,
      message:
        res.data.status === 'APPROVED'
          ? 'Withdrawal approved and awaiting manual external settlement.'
          : 'First approval recorded. Second distinct administrator approval required.',
    };
  };

  const dispatchApprovedWithdrawal = async (withdrawalId: string): Promise<ActionResult> => {
    if (!isAdmin) return { ok: false, message: 'Admin permission required.' };
    const target = withdrawals.find((w) => w.id === withdrawalId);
    if (!target) return { ok: false, message: 'Withdrawal not found.' };
    if (target.status !== 'APPROVED') {
      return { ok: false, message: 'Withdrawal must be APPROVED before external payout.' };
    }

    const res = await unconfiguredCustodyProvider.submitWithdrawal({
      withdrawalId: target.id,
      assetSymbol: target.assetSymbol,
      networkCode: target.networkCode,
      destinationAddress: target.destinationAddress,
      memoOrTag: target.memoOrTag,
      netAmount: target.netAmount,
      idempotencyKey: target.idempotencyKey,
    });
    return { ok: res.ok, message: res.message };
  };

  const finalizeWithdrawalRecord = (withdrawalId: string): ActionResult => {
    if (!isAdmin) return { ok: false, message: 'Admin permission required.' };
    const target = withdrawals.find((w) => w.id === withdrawalId);
    if (!target) return { ok: false, message: 'Withdrawal not found.' };
    const settled = finalizeWithdrawalCompletion({
      withdrawal: target,
      balances: walletBalances,
      txId: exchangeService.generateId('ltx'),
      entryId: exchangeService.generateId('le'),
      nowIso: new Date().toISOString(),
    });
    if (!settled.ok || !settled.data) {
      return { ok: false, message: settled.error ?? 'Cannot complete withdrawal before confirmation finality.' };
    }
    setWithdrawals((prev) =>
      prev.map((w) => (w.id === withdrawalId ? settled.data!.updatedWithdrawal : w))
    );
    setWalletBalances(settled.data.updatedBalances);
    setLedgerTransactions((prev) => [settled.data!.newTransaction, ...prev]);
    setLedgerEntries((prev) => [settled.data!.newEntry, ...prev]);
    return { ok: true, message: 'Withdrawal marked COMPLETED after on-chain finality.' };
  };

  const refundFailedWithdrawal = async (withdrawalId: string, reason: string): Promise<ActionResult> => {
    if (!isAdmin) return { ok: false, message: 'Admin permission required.' };

    if (backendMode) {
      const sig = JSON.stringify({ withdrawalId, reason });
      const apiRes = await runIdempotentApiCall(
        `wd_refund:${withdrawalId}`,
        sig,
        undefined,
        'wdref',
        (idempotencyKey) =>
          exchangeApi.refundAdminWithdrawal(withdrawalId, reason, idempotencyKey)
      );
      if (!apiRes.ok) {
        await refreshAccountData();
        return { ok: false, message: apiRes.message };
      }
      await refreshAccountData();
      return { ok: true, message: 'Reserved withdrawal funds refunded to customer available balance.' };
    }

    const target = withdrawals.find((w) => w.id === withdrawalId);
    if (!target) return { ok: false, message: 'Withdrawal not found.' };
    if (target.status !== 'FAILED' && target.status !== 'PROCESSING' && target.status !== 'APPROVED') {
      return { ok: false, message: `Cannot refund withdrawal in status ${target.status}.` };
    }
    const res = refundReservedWithdrawal({
      withdrawal: target,
      targetStatus: 'REFUNDED',
      reason: reason.trim() || 'Reserved withdrawal refunded',
      balances: walletBalances,
      txId: exchangeService.generateId('ltx'),
      releaseEntryId: exchangeService.generateId('le'),
      creditEntryId: exchangeService.generateId('le'),
      nowIso: new Date().toISOString(),
    });
    if (!res.ok || !res.data) return { ok: false, message: res.error ?? 'Refund failed.' };
    setWithdrawals((prev) =>
      prev.map((w) => (w.id === withdrawalId ? res.data!.updatedWithdrawal : w))
    );
    setWalletBalances(res.data.updatedBalances);
    setLedgerTransactions((prev) => [res.data!.newTransaction, ...prev]);
    setLedgerEntries((prev) => [...res.data!.newEntries, ...prev]);
    appendAudit({
      action: 'WITHDRAWAL_REFUNDED',
      affectedUserId: target.userId,
      recordType: 'withdrawals',
      recordId: withdrawalId,
      details: `Refunded withdrawal of ${target.grossAmount} ${target.assetSymbol}. Reason: ${reason}`,
    });
    return { ok: true, message: 'Reserved withdrawal refunded to customer available balance.' };
  };

  const updateNetworkConfig = async (
    networkId: string,
    updates: {
      requiredConfirmations: number;
      minDeposit: number;
      minWithdrawal: number;
      networkFee: number;
      platformFee: number;
      isDepositEnabled: boolean;
      isWithdrawalEnabled: boolean;
    }
  ): Promise<ActionResult> => {
    if (!isAdmin) return { ok: false, message: 'Admin permission required.' };
    if (updates.requiredConfirmations < 1 || updates.networkFee < 0 || updates.platformFee < 0) {
      return { ok: false, message: 'Confirmations must be >= 1 and fees cannot be negative.' };
    }

    if (backendMode) {
      const apiRes = await exchangeApi.updateAdminNetwork(networkId, updates);
      if (!apiRes.ok) {
        return { ok: false, message: apiRes.message };
      }
      await refreshAccountData();
      return { ok: true, message: apiRes.message || 'Network configuration updated.' };
    }

    const now = new Date().toISOString();
    setNetworks((prev) =>
      prev.map((n) => (n.id === networkId ? { ...n, ...updates, updatedAt: now } : n))
    );
    appendAudit({
      action: 'NETWORK_CONFIG_UPDATED',
      affectedUserId: null,
      recordType: 'networks',
      recordId: networkId,
      details: `Updated confirmations=${updates.requiredConfirmations}, netFee=${updates.networkFee}, deposit=${updates.isDepositEnabled}, withdraw=${updates.isWithdrawalEnabled}.`,
    });
    return { ok: true, message: 'Network configuration updated.' };
  };

  const createLedgerAdjustment = async (input: LedgerAdjustmentInput): Promise<ActionResult> => {
    if (!isAdmin) return { ok: false, message: 'Admin permission required.' };
    const customer = customerProfiles.find((p) => p.publicUserId === input.publicUserId.trim());
    if (!customer) {
      return { ok: false, message: `No customer found with Public User ID ${input.publicUserId}.` };
    }
    if (!Number.isFinite(input.amount) || input.amount <= 0) {
      return { ok: false, message: 'Adjustment amount must be positive.' };
    }
    if (!input.reasonCode.trim() || !input.sourceAccount.trim() || !input.summaryNote.trim()) {
      return { ok: false, message: 'Source account, reason code, and summary note are required.' };
    }

    if (backendMode) {
      const note = `${input.sourceAccount.trim()}${input.reversalOfTxId?.trim() ? ` [ref ${input.reversalOfTxId.trim()}]` : ''}: ${input.summaryNote.trim()}`;
      const sig = JSON.stringify({
        userId: customer.id,
        assetSymbol: input.assetSymbol,
        direction: input.direction,
        amount: input.amount,
        reasonCode: input.reasonCode.trim(),
        sourceAccount: input.sourceAccount.trim(),
        reversalOfTxId: input.reversalOfTxId?.trim() || null,
        note,
      });
      const apiRes = await runIdempotentApiCall(
        `admin_adjustment:${customer.id}`,
        sig,
        input.idempotencyKey,
        'adj',
        (idempotencyKey) =>
          exchangeApi.postAdminAdjustment({
            userId: customer.id,
            assetSymbol: input.assetSymbol,
            direction: input.direction,
            amount: input.amount,
            reasonCode: input.reasonCode.trim(),
            sourceAccount: input.sourceAccount.trim(),
            reversalOfTxId: input.reversalOfTxId?.trim() || undefined,
            approvalRequestId: input.approvalRequestId?.trim() || undefined,
            fundingRecordId: input.fundingRecordId?.trim() || undefined,
            reconciliationRunId: input.reconciliationRunId?.trim() || undefined,
            idempotencyKey,
            note,
          })
      );
      if (!apiRes.ok) {
        await refreshAccountData();
        return { ok: false, message: apiRes.message };
      }
      await refreshAccountData();
      return {
        ok: true,
        message: `Immutable adjustment entry recorded for ${customer.fullName}.`,
      };
    }

    const bal = walletBalances.find(
      (b) => b.userId === customer.id && b.assetSymbol === input.assetSymbol
    );
    const currentAvail = bal?.available ?? 0;
    const delta = input.direction === 'credit' ? roundAmount(input.amount, 8) : -roundAmount(input.amount, 8);
    const nextAvail = roundAmount(currentAvail + delta, 8);
    if (nextAvail < 0) {
      return { ok: false, message: 'Debit adjustment cannot drive customer available balance below zero.' };
    }

    const now = new Date().toISOString();
    const txId = exchangeService.generateId('ltx');
    const isReversal = Boolean(input.reversalOfTxId?.trim());
    const idempotencyKey = `adj-${Date.now()}-${customer.publicUserId}`;

    setWalletBalances((prev) => {
      if (bal) {
        return prev.map((b) => (b.id === bal.id ? { ...b, available: nextAvail, updatedAt: now } : b));
      }
      return [
        ...prev,
        {
          id: exchangeService.generateId('bal'),
          userId: customer.id,
          assetSymbol: input.assetSymbol,
          available: nextAvail,
          reserved: 0,
          updatedAt: now,
        },
      ];
    });

    setLedgerTransactions((prev) => [
      {
        id: txId,
        userId: customer.id,
        type: isReversal ? 'reversal' : 'adjustment',
        referenceId: input.reversalOfTxId?.trim() || txId,
        idempotencyKey,
        sourceAccount: input.sourceAccount.trim(),
        reasonCode: input.reasonCode.trim(),
        reversalOfTxId: input.reversalOfTxId?.trim() || null,
        summary: `${isReversal ? 'Reversal' : 'Adjustment'} (${input.reasonCode}): ${input.summaryNote.trim()}`,
        createdAt: now,
      },
      ...prev,
    ]);

    setLedgerEntries((prev) => [
      {
        id: exchangeService.generateId('le'),
        transactionId: txId,
        userId: customer.id,
        assetSymbol: input.assetSymbol,
        bucket: 'available',
        deltaAmount: delta,
        balanceAfter: nextAvail,
        entryRole: input.direction === 'credit' ? 'ledger_adjustment_credit' : 'ledger_adjustment_debit',
        createdAt: now,
      },
      ...prev,
    ]);

    appendAudit({
      action: isReversal ? 'LEDGER_REVERSAL_POSTED' : 'LEDGER_ADJUSTMENT_POSTED',
      affectedUserId: customer.id,
      recordType: 'ledger_transactions',
      recordId: txId,
      details: `${input.direction.toUpperCase()} ${input.amount} ${input.assetSymbol} via ${input.sourceAccount} (${input.reasonCode}): ${input.summaryNote}`,
    });

    return {
      ok: true,
      message: `Immutable ${isReversal ? 'reversal' : 'adjustment'} entry recorded for ${customer.fullName}.`,
    };
  };

  const adjustCompanyInventory = async (input: {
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
  }): Promise<ActionResult> => {
    if (!isAdmin) return { ok: false, message: 'Admin permission required.' };
    if (!backendMode) {
      return { ok: false, message: 'Sign in with an administrator account connected to PostgreSQL to adjust inventory.' };
    }
    const sig = JSON.stringify({
      assetSymbol: input.assetSymbol,
      direction: input.direction,
      amount: input.amount ?? null,
      note: input.note,
      tradingEnabled: input.tradingEnabled ?? null,
      minThreshold: input.minThreshold ?? null,
      approvalRequestId: input.approvalRequestId ?? null,
      fundingRecordId: input.fundingRecordId ?? null,
      reconciliationRunId: input.reconciliationRunId ?? null,
    });
    const apiRes = await runIdempotentApiCall(
      `inv_adjust:${input.assetSymbol}`,
      sig,
      input.idempotencyKey,
      'inv',
      (idempotencyKey) =>
        exchangeApi.adjustCompanyInventory({
          ...input,
          idempotencyKey,
        })
    );
    if (!apiRes.ok) {
      await refreshAccountData();
      return { ok: false, message: apiRes.message };
    }
    await refreshAccountData();
    return {
      ok: true,
      message: apiRes.message || `Updated company inventory for ${input.assetSymbol}.`,
    };
  };

  const updateAsset = async (
    assetId: string,
    updates: { isEnabled: boolean; name: string; description: string }
  ): Promise<ActionResult> => {
    if (!isAdmin) return { ok: false, message: 'Admin permission required.' };

    if (backendMode) {
      const apiRes = await exchangeApi.updateAdminAsset(assetId, updates);
      if (!apiRes.ok) {
        return { ok: false, message: apiRes.message };
      }
      await refreshAccountData();
      return { ok: true, message: apiRes.message || 'Asset configuration updated.' };
    }

    setAssets((prev) => prev.map((a) => (a.id === assetId ? { ...a, ...updates } : a)));
    appendAudit({
      action: 'ASSET_UPDATED',
      affectedUserId: null,
      recordType: 'assets',
      recordId: assetId,
      details: `Updated asset "${updates.name}" (enabled: ${updates.isEnabled}).`,
    });
    return { ok: true, message: 'Asset configuration updated.' };
  };

  const updateTradingPair = async (
    pairId: string,
    updates: {
      isEnabled: boolean;
      feeRate: number;
      minOrderUsdt: number;
      maxOrderUsdt?: number;
      buySpreadBps?: number;
      sellSpreadBps?: number;
      buyEnabled?: boolean;
      sellEnabled?: boolean;
    }
  ): Promise<ActionResult> => {
    if (!isAdmin) return { ok: false, message: 'Admin permission required.' };
    if (updates.feeRate < 0 || updates.feeRate > 0.05) {
      return { ok: false, message: 'Fee rate must be between 0% and 5%.' };
    }

    if (backendMode) {
      const apiRes = await exchangeApi.updateAdminPair(pairId, updates);
      if (!apiRes.ok) {
        return { ok: false, message: apiRes.message };
      }
      await refreshAccountData();
      return { ok: true, message: apiRes.message || 'Trading pair configuration saved.' };
    }

    setTradingPairs((prev) => prev.map((p) => (p.id === pairId ? { ...p, ...updates } : p)));
    appendAudit({
      action: 'TRADING_PAIR_UPDATED',
      affectedUserId: null,
      recordType: 'trading_pairs',
      recordId: pairId,
      details: `Updated pair settings (enabled: ${updates.isEnabled}, fee: ${(updates.feeRate * 100).toFixed(2)}%, min: ${updates.minOrderUsdt} USDT).`,
    });
    return { ok: true, message: 'Trading pair configuration saved.' };
  };

  const updateMarketSettings = async (updates: {
    providerStatus: MarketDataStatus;
    refreshIntervalSeconds: number;
  }): Promise<ActionResult> => {
    if (!isAdmin) return { ok: false, message: 'Admin permission required.' };

    if (backendMode) {
      const apiRes = await exchangeApi.updateAdminMarketSettings(updates);
      if (!apiRes.ok) {
        return { ok: false, message: apiRes.message };
      }
      await refreshAccountData();
      return { ok: true, message: apiRes.message || 'Market settings updated.' };
    }

    const now = new Date().toISOString();
    setMarketSettings((prev) => ({
      ...prev,
      providerStatus: updates.providerStatus,
      refreshIntervalSeconds: updates.refreshIntervalSeconds,
      lastSyncedAt: now,
    }));
    setMarketPrices((prev) =>
      prev.map((m) => ({ ...m, dataStatus: updates.providerStatus, updatedAt: now }))
    );
    appendAudit({
      action: 'MARKET_SETTINGS_UPDATED',
      affectedUserId: null,
      recordType: 'market_settings',
      recordId: 'global',
      details: `Updated market settings (${updates.providerStatus}, ${updates.refreshIntervalSeconds}s refresh).`,
    });
    return { ok: true, message: 'Market settings updated.' };
  };

  const sendNotificationCampaign = async (input: SendCampaignInput): Promise<ActionResult> => {
    if (!isAdmin) return { ok: false, message: 'Admin permission required.' };
    if (!input.title.trim() || !input.message.trim()) {
      return { ok: false, message: 'Title and message are required.' };
    }
    if (input.recipientUserIds.length === 0) {
      return { ok: false, message: 'Select at least one recipient.' };
    }

    if (backendMode) {
      const apiRes = await exchangeApi.sendAdminNotificationCampaign({
        title: input.title.trim(),
        message: input.message.trim(),
        category: input.category,
        recipientType: input.recipientType,
        kycFilter: input.kycFilter,
        statusFilter: input.statusFilter,
        individualUserId: input.individualUserId ?? (input.recipientType === 'individual' ? input.recipientUserIds[0] : undefined),
      });
      if (!apiRes.ok || !apiRes.data) {
        return { ok: false, message: apiRes.message };
      }
      await refreshAccountData();
      return {
        ok: true,
        message: `Notification sent to ${apiRes.data.recipientCount} recipient(s).`,
      };
    }

    const now = new Date().toISOString();
    const campaignId = exchangeService.generateId('camp');
    const campaign: NotificationCampaign = {
      id: campaignId,
      title: input.title.trim(),
      message: input.message.trim(),
      category: input.category,
      recipientType: input.recipientType,
      filterSummary: input.filterSummary,
      recipientCount: input.recipientUserIds.length,
      createdBy: currentUserId ?? 'system',
      createdAt: now,
    };

    const items: NotificationItem[] = input.recipientUserIds.map((uid) => ({
      id: exchangeService.generateId('notif'),
      campaignId,
      userId: uid,
      title: campaign.title,
      message: campaign.message,
      category: campaign.category,
      isRead: false,
      readAt: null,
      createdAt: now,
    }));

    setNotificationCampaigns((prev) => [campaign, ...prev]);
    setNotifications((prev) => [...items, ...prev]);

    appendAudit({
      action: 'NOTIFICATION_CAMPAIGN_SENT',
      affectedUserId: input.recipientUserIds.length === 1 ? input.recipientUserIds[0] : null,
      recordType: 'notification_campaigns',
      recordId: campaignId,
      details: `Sent "${campaign.title}" (${campaign.recipientType}) to ${campaign.recipientCount} recipient(s).`,
    });

    return {
      ok: true,
      message: `Notification sent to ${campaign.recipientCount} recipient(s).`,
    };
  };

  const updateAdminRole = async (userId: string, nextRole: AppRole): Promise<ActionResult> => {
    if (!isAdmin) {
      return { ok: false, message: 'Authorized administrator privileges are required to modify roles.' };
    }

    if (backendMode) {
      const apiRes = await exchangeApi.updateAdminUserRole(userId, nextRole);
      if (!apiRes.ok) {
        return { ok: false, message: apiRes.message };
      }
      await refreshAccountData();
      return { ok: true, message: `Updated role to ${exchangeService.getRoleLabel(nextRole)}.` };
    }

    setUserRoles((prev) =>
      prev.map((r) =>
        r.userId === userId ? { ...r, role: nextRole, assignedBy: currentUserId ?? 'admin-1' } : r
      )
    );
    appendAudit({
      action: 'ADMIN_ROLE_UPDATED',
      affectedUserId: userId,
      recordType: 'user_roles',
      recordId: userId,
      details: `Assigned role "${exchangeService.getRoleLabel(nextRole)}".`,
    });
    return { ok: true, message: `Updated role to ${exchangeService.getRoleLabel(nextRole)}.` };
  };

  const runBalanceReconciliation = async (): Promise<ActionResult> => {
    if (!isAdmin) return { ok: false, message: 'Admin permission required.' };

    if (backendMode) {
      const apiRes = await exchangeApi.runAdminReconciliation();
      if (!apiRes.ok || !apiRes.data) {
        return { ok: false, message: apiRes.message };
      }
      const runs = apiRes.data;
      const allMatched = runs.every((r) => r.status === 'matched');
      await refreshAccountData();
      return {
        ok: allMatched,
        message: apiRes.message || (allMatched ? 'Ledger and inventory reconciliation matched.' : 'Reconciliation discrepancy detected.'),
      };
    }

    const totalWalletBalances = roundAmount(
      walletBalances.reduce((sum, b) => sum + b.available + b.reserved, 0),
      8
    );
    const totalLedgerEntries = roundAmount(
      ledgerEntries.reduce((sum, e) => sum + e.deltaAmount, 0),
      8
    );
    const diff = roundAmount(totalWalletBalances - totalLedgerEntries, 8);
    const run: ReconciliationRun = {
      id: exchangeService.generateId('rec'),
      scope: 'ledger_vs_balances',
      assetSymbol: 'ALL',
      expectedTotal: totalLedgerEntries,
      observedTotal: totalWalletBalances,
      discrepancy: diff,
      status: diff === 0 ? 'matched' : 'mismatch',
      details:
        diff === 0
          ? 'Wallet available+reserved totals match append-only ledger entry sums.'
          : `Detected discrepancy of ${diff} between wallet balances and ledger sums.`,
      createdAt: new Date().toISOString(),
    };
    setReconciliationRuns((prev) => [run, ...prev]);
    appendAudit({
      action: 'RECONCILIATION_EXECUTED',
      affectedUserId: null,
      recordType: 'reconciliation_runs',
      recordId: run.id,
      details: run.details,
    });
    return { ok: diff === 0, message: run.details };
  };

  const refreshAdminReferrals = async (params?: { status?: string; q?: string }): Promise<void> => {
    if (!isAdmin || !backendMode) return;
    const res = await exchangeApi.fetchAdminReferrals(params);
    if (res.ok && res.data) {
      setAdminReferrals(res.data);
      setReferralSettings(res.data.settings);
    }
  };

  const updateReferralSettings = async (payload: {
    isEnabled: boolean;
    rewardAsset: string;
    rewardAmount: number;
  }): Promise<ActionResult> => {
    if (!isAdmin) return { ok: false, message: 'Admin permission required.' };
    if (!backendMode) {
      return { ok: false, message: 'Sign in with an administrator account to update referral settings.' };
    }
    const apiRes = await exchangeApi.updateReferralSettings(payload);
    if (!apiRes.ok) {
      return { ok: false, message: apiRes.message };
    }
    await refreshAccountData();
    return { ok: true, message: apiRes.message || 'Referral settings updated.' };
  };

  const decideReferral = async (
    referralId: string,
    action: 'approve_reward' | 'mark_ineligible',
    note?: string
  ): Promise<ActionResult> => {
    if (!isAdmin) return { ok: false, message: 'Admin permission required.' };
    if (!backendMode) {
      return { ok: false, message: 'Sign in with an administrator account to review referrals.' };
    }
    const sig = JSON.stringify({ referralId, action, note: note ?? '' });
    const apiRes = await runIdempotentApiCall(
      `referral_decision:${referralId}`,
      sig,
      undefined,
      'refdec',
      (idempotencyKey) =>
        exchangeApi.decideReferral(referralId, { action, note, idempotencyKey })
    );
    if (!apiRes.ok) {
      await refreshAccountData();
      return { ok: false, message: apiRes.message };
    }
    await refreshAccountData();
    return {
      ok: true,
      message:
        apiRes.message ||
        (action === 'approve_reward' ? 'Referral reward approved and credited.' : 'Referral marked ineligible.'),
    };
  };

  const value: AppStateContextValue = {
    theme,
    toggleTheme,
    language,
    setLanguage,
    hideBalances,
    toggleHideBalances,
    currentUserId,
    currentProfile,
    currentRole,
    isAdmin,
    authLoading,
    backendMode,
    backendSyncing,
    backendSyncError,
    refreshAccountData,
    login,
    register,
    verifyEmailCode,
    resendVerificationCode,
    logout,
    recoverPassword,
    verifyRecoveryCode,
    resetRecoveredPassword,
    updatePassword,
    profiles,
    customerProfiles,
    userRoles,
    assets,
    networks,
    tradingPairs,
    marketPrices,
    marketSettings,
    marketLoading,
    marketFeedIsCached,
    marketFeedError,
    refreshMarketTickers,
    watchlist,
    toggleWatchlist,
    isWatchlisted,
    providerHealth,
    reconciliationRuns,
    walletBalances,
    depositAddresses,
    depositAddressRequests,
    deposits,
    withdrawals,
    kycSubmissions,
    spotOrders,
    trades,
    conversions,
    companyInventory,
    inventoryMovements,
    referralSettings,
    referralMe,
    adminReferrals,
    ledgerTransactions,
    ledgerEntries,
    notificationCampaigns,
    notifications,
    auditLogs,
    receivingAddresses,
    activeReceivingAddresses,
    manualPurchaseOrders,
    currentUserBalances,
    currentUserKyc,
    currentUserDepositAddresses,
    currentUserDepositAddressRequests,
    currentUserDeposits,
    currentUserWithdrawals,
    currentUserOrders,
    currentUserManualPurchaseOrders,
    currentUserTrades,
    currentUserConversions,
    currentUserTransactions,
    currentUserNotifications,
    unreadNotificationsCount,
    updateCustomerProfile,
    setupTwoFactor,
    verifyTwoFactorSetup,
    disableTwoFactor,
    submitKyc,
    requestDepositAddress,
    cancelDepositAddressRequest,
    submitDeposit,
    requestWithdrawal,
    cancelWithdrawal,
    requestTradeQuote,
    executeTradeQuote,
    submitSpotOrder,
    createManualPurchaseOrder,
    submitManualPurchasePaymentDetails,
    cancelManualPurchaseOrder,
    markNotificationRead,
    markAllNotificationsRead,
    toggleCustomerAccountStatus,
    reviewKyc,
    confirmDepositFinality,
    reviewDeposit,
    assignDepositAddress,
    saveReceivingAddress,
    toggleReceivingAddressStatus,
    reviewManualPurchaseOrder,
    fulfilManualPurchaseOrder,
    reviewWithdrawal,
    dispatchApprovedWithdrawal,
    finalizeWithdrawalRecord,
    refundFailedWithdrawal,
    updateNetworkConfig,
    createLedgerAdjustment,
    adjustCompanyInventory,
    updateAsset,
    updateTradingPair,
    updateMarketSettings,
    sendNotificationCampaign,
    updateAdminRole,
    runBalanceReconciliation,
    refreshAdminReferrals,
    updateReferralSettings,
    decideReferral,
  };

  return <AppStateContext.Provider value={value}>{children}</AppStateContext.Provider>;
};

export function useAppState(): AppStateContextValue {
  const ctx = useContext(AppStateContext);
  if (!ctx) throw new Error('useAppState must be used within AppStateProvider');
  return ctx;
}
