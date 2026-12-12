export type AccountStatus = 'active' | 'suspended' | 'closed';
export type KycStatus = 'not_submitted' | 'pending' | 'approved' | 'rejected';
export type AppRole =
  | 'customer'
  | 'super_admin'
  | 'operations_admin'
  | 'finance_admin'
  | 'compliance_admin';

export type MarketDataStatus = 'live' | 'delayed' | 'unavailable';

export type LedgerTransactionType =
  | 'deposit_credit'
  | 'withdrawal_reserve'
  | 'withdrawal_release'
  | 'withdrawal_settle'
  | 'withdrawal_refund'
  | 'spot_buy'
  | 'spot_sell'
  | 'crypto_convert'
  | 'referral_reward'
  | 'trading_fee'
  | 'adjustment'
  | 'reversal';

export type DepositStatus =
  | 'PENDING_DETECTION'
  | 'DETECTED'
  | 'AWAITING_CONFIRMATIONS'
  | 'PENDING_ADMIN_REVIEW'
  | 'APPROVED'
  | 'REJECTED'
  | 'CREDITED';

export type WithdrawalStatus =
  | 'REQUESTED'
  | 'RISK_REVIEW'
  | 'PENDING_ADMIN_APPROVAL'
  | 'APPROVED'
  | 'PROCESSING'
  | 'BROADCAST'
  | 'CONFIRMING'
  | 'COMPLETED'
  | 'REJECTED'
  | 'CANCELLED'
  | 'FAILED'
  | 'REFUNDED';

export type SpotOrderStatus = 'SUBMITTED' | 'PARTIALLY_FILLED' | 'FILLED' | 'REJECTED';
export type TradeSide = 'buy' | 'sell';
export type KytStatus = 'pending' | 'passed' | 'flagged';
export type RiskLevel = 'low' | 'medium' | 'high';
export type LedgerBucket = 'available' | 'reserved' | 'platform_fee' | 'omnibus';

export type NotificationRecipientType = 'everyone' | 'selected_group' | 'individual';
export type NotificationCategory =
  | 'Account'
  | 'Deposit'
  | 'Withdrawal'
  | 'KYC'
  | 'Market'
  | 'Trade'
  | 'Referral'
  | 'Compliance'
  | 'Notice';

export interface Profile {
  id: string;
  publicUserId: string;
  email: string;
  fullName: string;
  phone: string | null;
  twoFactorEnabled: boolean;
  accountStatus: AccountStatus;
  kycStatus: KycStatus;
  preferredLanguage: string;
  referralCode?: string | null;
  createdAt: string;
}

export interface UserRoleRecord {
  id: string;
  userId: string;
  role: AppRole;
  assignedBy: string;
  createdAt: string;
}

export interface KycSubmission {
  id: string;
  userId: string;
  providerName: string;
  sanctionsStatus: 'pending' | 'clear' | 'match';
  livenessPassed: boolean;
  fullName: string;
  country: string;
  documentType: 'National ID' | 'Passport' | 'Driver License';
  documentNumber: string;
  submittedAt: string;
  status: 'pending' | 'approved' | 'rejected';
  rejectionReason: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
}

export interface Asset {
  id: string;
  symbol: string;
  name: string;
  decimals: number;
  isEnabled: boolean;
  sortOrder: number;
  badgeColor: string;
  description: string;
}

export interface NetworkConfig {
  id: string;
  code: string;
  name: string;
  assetSymbol: string;
  requiredConfirmations: number;
  minDeposit: number;
  minWithdrawal: number;
  networkFee: number;
  platformFee: number;
  addressPattern: string;
  memoRequired: boolean;
  isDepositEnabled: boolean;
  isWithdrawalEnabled: boolean;
  updatedAt: string;
}

export interface TradingPair {
  id: string;
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  feeRate: number;
  minOrderUsdt: number;
  venueSymbol: string;
  isEnabled: boolean;
  buySpreadBps?: number;
  sellSpreadBps?: number;
  maxOrderUsdt?: number;
  quoteTtlSeconds?: number;
  buyEnabled?: boolean;
  sellEnabled?: boolean;
}

export type MarketTimeframe = '15M' | '1H' | '4H' | '1D' | '1W';

export interface CandlePoint {
  timestamp?: number;
  timeLabel: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface MarketPrice {
  symbol: string;
  price: number;
  change24hPct: number;
  high24h: number;
  low24h: number;
  volume24h: number;
  dataStatus: MarketDataStatus;
  updatedAt: string;
  candles: CandlePoint[];
}

export interface OrderBookLevel {
  price: number;
  size: number;
  total: number;
  totalUsdt: number;
  depthPct: number;
}

export interface OrderBookSnapshot {
  symbol: string;
  asks: OrderBookLevel[];
  bids: OrderBookLevel[];
  bestAsk: number;
  bestBid: number;
  midPrice: number;
  spreadUsdt: number;
  spreadPct: number;
  updatedAt: string;
}

export interface PublicMarketTrade {
  id: string;
  symbol: string;
  price: number;
  quantity: number;
  quoteAmount: number;
  side: TradeSide;
  timestamp: string;
}

export interface WalletBalance {
  id: string;
  userId: string;
  assetSymbol: string;
  available: number;
  reserved: number;
  updatedAt: string;
}

export interface DepositAddress {
  id: string;
  userId: string;
  assetSymbol: string;
  networkCode: string;
  custodyVaultId: string;
  address: string;
  memoOrTag: string | null;
  createdAt: string;
}

export type DepositAddressRequestStatus = 'PENDING' | 'FULFILLED' | 'CANCELLED';

export interface DepositAddressRequest {
  id: string;
  userId: string;
  customerEmail?: string | null;
  customerFullName?: string | null;
  customerPublicUserId?: string | null;
  assetSymbol: string;
  networkCode: string;
  status: DepositAddressRequestStatus;
  assignedAddressId: string | null;
  fulfilledBy: string | null;
  fulfilledAt: string | null;
  cancelledBy?: string | null;
  cancelledAt?: string | null;
  cancelReason?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DepositRecord {
  id: string;
  userId: string;
  assetSymbol: string;
  networkCode: string;
  depositAddress: string;
  memoOrTag: string | null;
  txHash: string;
  fromAddress: string | null;
  amount: number;
  confirmations: number;
  requiredConfirmations: number;
  addressVerified: boolean;
  networkVerified: boolean;
  amountVerified: boolean;
  duplicateChecked: boolean;
  kytStatus: KytStatus;
  kytRiskScore: number | null;
  status: DepositStatus;
  adminNote: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  creditedTxId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WithdrawalApproval {
  adminUserId: string;
  adminLabel: string;
  role: AppRole;
  decision: 'approved' | 'rejected';
  note: string;
  createdAt: string;
}

export interface WithdrawalRequest {
  id: string;
  userId: string;
  assetSymbol: string;
  networkCode: string;
  destinationAddress: string;
  memoOrTag: string | null;
  grossAmount: number;
  networkFee: number;
  platformFee: number;
  netAmount: number;
  twoFactorVerified: boolean;
  riskLevel: RiskLevel;
  kytStatus: KytStatus;
  requiredApprovals: 1 | 2;
  approvals: WithdrawalApproval[];
  custodyTxId: string | null;
  txHash: string | null;
  confirmations: number;
  requiredConfirmations: number;
  status: WithdrawalStatus;
  failureReason: string | null;
  rejectionReason: string | null;
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
}

export interface SpotOrder {
  id: string;
  userId: string;
  pairSymbol: string;
  side: TradeSide;
  orderType: 'MARKET' | 'LIMIT';
  limitPrice?: number | null;
  requestedAmount: number;
  reservedAsset: string;
  reservedAmount: number;
  filledBaseQty: number;
  filledQuoteAmount: number;
  feeUsdt: number;
  venueName: string | null;
  venueOrderId: string | null;
  status: SpotOrderStatus;
  rejectReason: string | null;
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
}

export interface Trade {
  id: string;
  orderId: string;
  userId: string;
  pairSymbol: string;
  side: TradeSide;
  baseAsset: string;
  quoteAsset: string;
  executedPrice: number;
  baseQuantity: number;
  quoteAmount: number;
  feeUsdt: number;
  totalUsdt: number;
  venueTradeId: string;
  createdAt: string;
}

export interface LedgerTransaction {
  id: string;
  userId: string;
  type: LedgerTransactionType;
  referenceId: string;
  idempotencyKey: string;
  sourceAccount: string;
  reasonCode: string | null;
  reversalOfTxId: string | null;
  summary: string;
  createdAt: string;
}

export interface LedgerEntry {
  id: string;
  transactionId: string;
  userId: string;
  assetSymbol: string;
  bucket: LedgerBucket;
  deltaAmount: number;
  balanceAfter: number;
  entryRole: string;
  createdAt: string;
}

export interface NotificationCampaign {
  id: string;
  title: string;
  message: string;
  category: NotificationCategory;
  recipientType: NotificationRecipientType;
  filterSummary: string;
  recipientCount: number;
  createdBy: string;
  createdAt: string;
}

export interface NotificationItem {
  id: string;
  campaignId: string;
  userId: string;
  title: string;
  message: string;
  category: NotificationCategory;
  isRead: boolean;
  readAt: string | null;
  createdAt: string;
}

export interface AdminAuditLog {
  id: string;
  adminUserId: string;
  adminLabel: string;
  action: string;
  affectedUserId: string | null;
  affectedPublicUserId: string | null;
  recordType: string;
  recordId: string;
  details: string;
  createdAt: string;
}

export interface MarketSettings {
  providerName: string;
  providerStatus: MarketDataStatus;
  refreshIntervalSeconds: number;
  lastSyncedAt: string;
}

export type ProviderConnectionStatus = 'not_configured' | 'connected' | 'degraded' | 'offline';

export interface ProviderHealth {
  id: string;
  name: string;
  category: 'custody' | 'liquidity' | 'market_data' | 'kyt_indexer' | 'kyc_sanctions';
  status: ProviderConnectionStatus;
  requiredPhase: string;
  details: string;
  lastCheckedAt: string | null;
}

export interface ReconciliationRun {
  id: string;
  scope:
    | 'ledger_vs_balances'
    | 'company_inventory_vs_movements'
    | 'customer_balances_vs_ledger'
    | 'ledger_vs_custody'
    | 'trades_vs_venue';
  assetSymbol: string | null;
  expectedTotal: number;
  observedTotal: number;
  discrepancy: number;
  status: 'matched' | 'mismatch' | 'unconfigured';
  details: string;
  createdAt: string;
}

export interface PriceQuoteRecord {
  id: string;
  userId: string;
  quoteKind: 'spot' | 'convert';
  pairSymbol: string | null;
  side: 'buy' | 'sell' | 'convert';
  fromAsset: string;
  toAsset: string;
  fromAmount: number;
  estimatedToAmount: number;
  rawMarketPrice: number;
  executionRate: number;
  spreadBps: number;
  feeRate: number;
  feeAsset: string;
  estimatedFeeAmount: number;
  sourceName: string;
  status: 'ACTIVE' | 'CONSUMED' | 'EXPIRED';
  expiresAt: string;
  createdAt: string;
}

export interface ConversionRecord {
  id: string;
  userId: string;
  fromAsset: string;
  toAsset: string;
  fromAmount: number;
  toAmount: number;
  rawRate: number;
  executionRate: number;
  spreadBps: number;
  feeAsset: string;
  feeAmount: number;
  quoteId: string | null;
  idempotencyKey: string;
  createdAt: string;
}

export interface CompanyInventoryItem {
  id: string;
  assetSymbol: string;
  availableAmount: number;
  reservedAmount: number;
  committedAmount: number;
  minThreshold: number;
  tradingEnabled: boolean;
  updatedAt: string;
}

export interface ReferralSettings {
  isEnabled: boolean;
  rewardAsset: string;
  rewardAmount: number;
  qualifyingEvent: 'REGISTRATION';
  updatedAt: string;
}

export type ReferralStatus = 'qualified' | 'rewarded' | 'disabled' | 'ineligible' | 'flagged';
export type ReferralRewardStatus = 'CREDITED' | 'SKIPPED_DISABLED' | 'HELD_REVIEW' | 'CANCELLED';

export interface ReferralRecord {
  id: string;
  inviterUserId: string;
  inviterPublicUserId?: string;
  inviterEmail?: string;
  inviterName?: string;
  inviteeUserId: string;
  inviteePublicUserId?: string;
  inviteeEmail?: string;
  inviteeName?: string;
  referralCodeUsed: string;
  qualifyingEvent: 'REGISTRATION';
  status: ReferralStatus;
  suspiciousFlag: boolean;
  suspiciousReason: string | null;
  registrationIp: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
  rewardId?: string | null;
  rewardAsset?: string | null;
  rewardAmount?: number | null;
  rewardStatus?: ReferralRewardStatus | null;
  ledgerTxId?: string | null;
}

export interface ReferralRewardRecord {
  id: string;
  referralId: string;
  beneficiaryUserId: string;
  assetSymbol: string;
  amount: number;
  status: ReferralRewardStatus;
  ledgerTxId: string | null;
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReferralStats {
  totalInvited: number;
  rewardedCount: number;
  flaggedCount: number;
  totalEarned: number;
  rewardAsset: string;
}

export interface ReferralMePayload {
  referralCode: string;
  referralLink: string;
  settings: ReferralSettings;
  stats: ReferralStats;
  referrals: ReferralRecord[];
  rewards: ReferralRewardRecord[];
}

export interface AdminReferralsPayload {
  settings: ReferralSettings;
  referrals: ReferralRecord[];
  summary: {
    totalReferrals: number;
    rewardedCount: number;
    flaggedCount: number;
    disabledCount: number;
    ineligibleCount: number;
    totalCreditedAmount: number;
  };
}

export type ManualPurchaseOrderStatus =
  | 'PENDING_PAYMENT'
  | 'PAYMENT_SUBMITTED'
  | 'UNDER_REVIEW'
  | 'APPROVED'
  | 'REJECTED'
  | 'COMPLETED'
  | 'CANCELLED';

export interface ReceivingAddressAuditEvent {
  action: 'created' | 'updated' | 'activated' | 'disabled';
  actorUserId: string;
  actorLabel: string;
  note: string;
  createdAt: string;
}

export interface ReceivingAddress {
  id: string;
  assetSymbol: string;
  networkCode: string;
  address: string;
  memoOrTag: string | null;
  label: string;
  isActive: boolean;
  assignedBy: string;
  assignedByLabel: string;
  createdAt: string;
  updatedAt: string;
  auditHistory: ReceivingAddressAuditEvent[];
}

export interface ManualPurchaseVerificationChecklist {
  txHashChecked: boolean;
  addressMatched: boolean;
  networkMatched: boolean;
  amountVerified: boolean;
  duplicateClear: boolean;
}

export interface ManualPurchaseOrderReviewEvent {
  id: string;
  fromStatus: ManualPurchaseOrderStatus | null;
  toStatus: ManualPurchaseOrderStatus;
  actorUserId: string;
  actorLabel: string;
  actorRole: AppRole;
  remark: string;
  createdAt: string;
}

export interface ManualPurchaseOrder {
  id: string;
  orderRef: string;
  userId: string;
  pairSymbol: string;
  baseAsset: string;
  quoteAsset: string;
  side: 'buy';
  orderType: 'MARKET' | 'LIMIT';
  requestedQuoteAmount: number;
  limitPrice: number | null;
  referencePrice: number;
  feeRate: number;
  estimatedFeeUsdt: number;
  estimatedCryptoAmount: number;
  totalPaymentAmount: number;
  paymentAsset: string;
  receivingNetwork: string;
  receivingAddressId: string;
  receivingAddress: string;
  receivingMemoOrTag: string | null;
  paymentTxHash: string | null;
  actualAmountSent: number | null;
  paymentNote: string | null;
  paymentSubmittedAt: string | null;
  status: ManualPurchaseOrderStatus;
  verificationChecklist: ManualPurchaseVerificationChecklist;
  finalCryptoAmount: number | null;
  finalFeeUsdt: number | null;
  adminRemark: string | null;
  rejectionReason: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  fulfilledBy: string | null;
  fulfilledAt: string | null;
  creditedTxId: string | null;
  idempotencyKey: string;
  version: number;
  reviewHistory: ManualPurchaseOrderReviewEvent[];
  createdAt: string;
  updatedAt: string;
}
