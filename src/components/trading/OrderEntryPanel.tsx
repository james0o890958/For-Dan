import React from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpDown } from 'lucide-react';
import type { Asset, ReceivingAddress, TradingPair, TradeSide } from '../../types/domain';
import type { ManualPurchaseQuote } from '../../utils/manualPurchaseEngine';
import { formatMarketPriceDisplay } from '../../utils/overviewModel';
import { formatCryptoPrice, formatQty, formatUsdt } from '../../utils/tradingMath';
import type { OrderEntryType, TradingOrderEvaluation } from '../../utils/tradingWorkspace';

export type TradingTicketMode = 'buy' | 'sell' | 'convert';
export type BuySettlementMethod = 'instant' | 'external';

interface OrderEntryPanelProps {
  ticketMode: TradingTicketMode;
  buyMethod: BuySettlementMethod;
  activePair: TradingPair;
  enabledAssets: Asset[];
  side: TradeSide;
  orderType: OrderEntryType;
  priceInput: string;
  quantityInput: string;
  totalInput: string;
  bookPriceApplied: number | null;
  effectiveMarketPrice: number;
  isAuthenticated: boolean;
  accountStatus: string;
  availableUsdt: number;
  reservedUsdt: number;
  availableBase: number;
  reservedBase: number;
  evaluation: TradingOrderEvaluation;
  activeReceivingAddresses?: ReceivingAddress[];
  selectedReceivingAddressId?: string;
  manualPurchaseQuote?: ManualPurchaseQuote;
  // Convert state
  convertFromAsset: string;
  convertToAsset: string;
  convertAmountInput: string;
  convertAvailableFrom: number;
  convertEstimatedRate: number | null;
  convertEstimatedTo: number | null;
  quoteLoading: boolean;
  submitting: boolean;
  feedback: { ok: boolean; text: string } | null;
  onChangeTicketMode: (mode: TradingTicketMode) => void;
  onChangeBuyMethod: (method: BuySettlementMethod) => void;
  onChangeOrderType: (orderType: OrderEntryType) => void;
  onChangePrice: (value: string) => void;
  onFillMarketPrice: () => void;
  onResetBookPrice: () => void;
  onChangeQuantity: (value: string) => void;
  onChangeTotal: (value: string) => void;
  onApplyPercentage: (pct: number) => void;
  onSelectReceivingAddress?: (id: string) => void;
  onChangeConvertFromAsset: (symbol: string) => void;
  onChangeConvertToAsset: (symbol: string) => void;
  onSwapConvertAssets: () => void;
  onChangeConvertAmount: (value: string) => void;
  onApplyConvertPercentage: (pct: number) => void;
  onOpenPreview: () => void;
}

const EXTERNAL_ORDER_TYPES: Array<{ id: OrderEntryType; label: string }> = [
  { id: 'market', label: 'Market' },
  { id: 'limit', label: 'Limit' },
];

export const OrderEntryPanel: React.FC<OrderEntryPanelProps> = ({
  ticketMode,
  buyMethod,
  activePair,
  enabledAssets,
  side,
  orderType,
  priceInput,
  quantityInput,
  totalInput,
  bookPriceApplied,
  effectiveMarketPrice,
  isAuthenticated,
  accountStatus,
  availableUsdt,
  reservedUsdt,
  availableBase,
  reservedBase,
  evaluation,
  activeReceivingAddresses = [],
  selectedReceivingAddressId = '',
  manualPurchaseQuote,
  convertFromAsset,
  convertToAsset,
  convertAmountInput,
  convertAvailableFrom,
  convertEstimatedRate,
  convertEstimatedTo,
  quoteLoading,
  submitting,
  feedback,
  onChangeTicketMode,
  onChangeBuyMethod,
  onChangeOrderType,
  onChangePrice,
  onFillMarketPrice,
  onResetBookPrice,
  onChangeQuantity,
  onChangeTotal,
  onApplyPercentage,
  onSelectReceivingAddress,
  onChangeConvertFromAsset,
  onChangeConvertToAsset,
  onSwapConvertAssets,
  onChangeConvertAmount,
  onApplyConvertPercentage,
  onOpenPreview,
}) => {
  const isConvert = ticketMode === 'convert';
  const isExternalBuy = ticketMode === 'buy' && buyMethod === 'external';
  const isInstantSpot = !isConvert && !isExternalBuy;

  const activeSideBalance = side === 'buy' ? availableUsdt : availableBase;
  const activeSideReserved = side === 'buy' ? reservedUsdt : reservedBase;
  const allocationDisabled =
    !isAuthenticated || activeSideBalance <= 0 || evaluation.effectivePrice <= 0;

  const parsedConvertAmount = Number(convertAmountInput);
  const convertAmountValid =
    Number.isFinite(parsedConvertAmount) && parsedConvertAmount > 0;
  const convertInsufficientBalance =
    isAuthenticated && convertAmountValid && parsedConvertAmount > convertAvailableFrom;
  const convertAccountBlocked = isAuthenticated && accountStatus !== 'active';
  const convertSameAsset = convertFromAsset === convertToAsset;
  const convertCanSubmit =
    isAuthenticated &&
    !convertAccountBlocked &&
    !convertSameAsset &&
    convertAmountValid &&
    !convertInsufficientBalance;

  const sideEnabled =
    side === 'buy' ? activePair.buyEnabled !== false : activePair.sellEnabled !== false;
  const spreadBps =
    side === 'buy' ? (activePair.buySpreadBps ?? 25) : (activePair.sellSpreadBps ?? 25);

  const convertToOptions = enabledAssets.filter((a) => a.symbol !== convertFromAsset);

  return (
    <section
      data-testid="order-entry-panel"
      aria-label="Order Entry"
      className="rounded-xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-4 space-y-3.5"
    >
      {/* Buy / Sell / Convert Top Segmented Bar */}
      <div
        className="grid grid-cols-3 p-1 rounded-lg bg-[#E8EAEE] dark:bg-[#242528]"
        role="tablist"
        aria-label="Trading action"
      >
        <button
          type="button"
          role="tab"
          aria-selected={ticketMode === 'buy'}
          onClick={() => onChangeTicketMode('buy')}
          className={`py-2 rounded-md text-xs font-semibold transition-colors whitespace-nowrap ${
            ticketMode === 'buy'
              ? 'bg-[#10C478] text-white'
              : 'text-[#686D76] dark:text-[#9CA0A8] hover:text-[#111214] dark:hover:text-white'
          }`}
        >
          Buy
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={ticketMode === 'sell'}
          onClick={() => onChangeTicketMode('sell')}
          className={`py-2 rounded-md text-xs font-semibold transition-colors whitespace-nowrap ${
            ticketMode === 'sell'
              ? 'bg-[#F0525E] text-white'
              : 'text-[#686D76] dark:text-[#9CA0A8] hover:text-[#111214] dark:hover:text-white'
          }`}
        >
          Sell
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={ticketMode === 'convert'}
          onClick={() => onChangeTicketMode('convert')}
          className={`py-2 rounded-md text-xs font-semibold transition-colors whitespace-nowrap ${
            ticketMode === 'convert'
              ? 'bg-[#004AE2] text-white'
              : 'text-[#686D76] dark:text-[#9CA0A8] hover:text-[#111214] dark:hover:text-white'
          }`}
        >
          Convert
        </button>
      </div>

      {isConvert ? (
        /* CONVERT MODE */
        <div className="space-y-3" data-testid="convert-order-form">
          <div className="rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] px-3 py-2 text-[11px] text-[#686D76] dark:text-[#9CA0A8]">
            Instant swap between wallet assets at a live quoted rate settled atomically against platform inventory.
          </div>

          {/* From Asset */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="convert-from-asset" className="font-medium">
                From Asset
              </label>
              <span className="text-[#686D76] dark:text-[#7E828A] font-mono-num">
                Avail: {isAuthenticated ? `${formatQty(convertAvailableFrom, 6)} ${convertFromAsset}` : 'Sign in'}
              </span>
            </div>
            <select
              id="convert-from-asset"
              value={convertFromAsset}
              onChange={(e) => onChangeConvertFromAsset(e.target.value)}
              className="w-full h-10 px-3 rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm font-semibold focus:outline-none focus:border-[#004AE2]"
            >
              {enabledAssets.map((a) => (
                <option key={a.symbol} value={a.symbol}>
                  {a.symbol} — {a.name}
                </option>
              ))}
            </select>
          </div>

          {/* Swap Direction Button */}
          <div className="flex justify-center -my-1">
            <button
              type="button"
              onClick={onSwapConvertAssets}
              aria-label="Swap convert assets"
              className="p-2 rounded-lg bg-[#E8EAEE] dark:bg-[#242528] text-[#111214] dark:text-[#F4F5F7] hover:opacity-90 transition-opacity"
            >
              <ArrowUpDown className="w-4 h-4" />
            </button>
          </div>

          {/* To Asset */}
          <div className="space-y-1.5">
            <label htmlFor="convert-to-asset" className="block text-xs font-medium">
              To Asset
            </label>
            <select
              id="convert-to-asset"
              value={convertToAsset}
              onChange={(e) => onChangeConvertToAsset(e.target.value)}
              className="w-full h-10 px-3 rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm font-semibold focus:outline-none focus:border-[#004AE2]"
            >
              {convertToOptions.map((a) => (
                <option key={a.symbol} value={a.symbol}>
                  {a.symbol} — {a.name}
                </option>
              ))}
            </select>
          </div>

          {/* Spend Amount */}
          <div>
            <label htmlFor="convert-amount" className="block text-xs font-medium mb-1">
              Amount ({convertFromAsset})
            </label>
            <div className="relative flex items-center">
              <input
                id="convert-amount"
                type="number"
                step="any"
                min="0"
                value={convertAmountInput}
                onChange={(e) => onChangeConvertAmount(e.target.value)}
                placeholder="0.0000"
                className="w-full h-10 pl-3 pr-16 rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] font-mono-num text-sm focus:outline-none focus:border-[#004AE2]"
              />
              <span className="absolute right-3 text-xs font-semibold text-[#686D76] dark:text-[#7E828A]">
                {convertFromAsset}
              </span>
            </div>
          </div>

          {/* Percentage Shortcuts */}
          <div className="grid grid-cols-4 gap-1.5">
            {[0.25, 0.5, 0.75, 1].map((pct) => (
              <button
                key={pct}
                type="button"
                disabled={!isAuthenticated || convertAvailableFrom <= 0}
                onClick={() => onApplyConvertPercentage(pct)}
                className="py-1.5 rounded-md bg-[#E8EAEE] dark:bg-[#242528] text-xs font-mono-num font-medium text-[#111214] dark:text-[#F4F5F7] hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {pct * 100}%
              </button>
            ))}
          </div>

          {/* Live Cross-Rate Preview */}
          <dl className="rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-3 space-y-1.5 text-xs">
            <div className="flex justify-between gap-2">
              <dt className="text-[#686D76] dark:text-[#7E828A]">Indicative Rate</dt>
              <dd className="font-mono-num font-semibold text-[#111214] dark:text-[#F4F5F7]">
                {convertEstimatedRate !== null
                  ? `1 ${convertFromAsset} ≈ ${formatCryptoPrice(convertEstimatedRate)} ${convertToAsset}`
                  : 'Quoted on preview'}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-[#686D76] dark:text-[#7E828A]">Est. Receive ({convertToAsset})</dt>
              <dd className="font-mono-num font-semibold text-[#10C478]">
                {convertEstimatedTo !== null && convertAmountValid
                  ? `~${formatQty(convertEstimatedTo, 6)} ${convertToAsset}`
                  : '—'}
              </dd>
            </div>
          </dl>

          {convertAccountBlocked && (
            <p role="alert" className="text-xs font-medium text-[#F0525E]">
              Account is {accountStatus}. Trading is disabled.
            </p>
          )}
          {convertInsufficientBalance && (
            <p role="alert" className="text-xs font-medium text-[#F0525E]">
              Insufficient available {convertFromAsset} balance.
            </p>
          )}

          {feedback && (
            <p
              role="status"
              data-testid="order-submission-feedback"
              className={`text-xs font-medium ${feedback.ok ? 'text-[#10C478]' : 'text-[#F0525E]'}`}
            >
              {feedback.text}
            </p>
          )}

          <button
            type="button"
            data-testid="review-convert-button"
            disabled={quoteLoading || submitting || !convertCanSubmit}
            onClick={onOpenPreview}
            className="w-full h-11 rounded-lg text-sm font-semibold text-white bg-[#004AE2] transition-opacity disabled:opacity-45 disabled:cursor-not-allowed"
          >
            {quoteLoading
              ? 'Locking Live Quote...'
              : `Get Quote · ${convertFromAsset} → ${convertToAsset}`}
          </button>

          {!isAuthenticated && (
            <div className="pt-1 text-center">
              <Link
                to="/login"
                className="text-xs font-semibold text-[#004AE2] dark:text-[#60A5FA] hover:underline"
              >
                Sign in to convert assets
              </Link>
            </div>
          )}
        </div>
      ) : (
        /* BUY / SELL MODE */
        <>
          {/* Settlement Method Selector on BUY */}
          {ticketMode === 'buy' && (
            <div
              className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A]"
              role="group"
              aria-label="Buy execution method"
            >
              <button
                type="button"
                onClick={() => onChangeBuyMethod('instant')}
                aria-pressed={buyMethod === 'instant'}
                className={`py-1.5 px-2 rounded-md text-xs font-semibold whitespace-nowrap transition-colors ${
                  buyMethod === 'instant'
                    ? 'bg-white dark:bg-[#1E2026] text-[#111214] dark:text-white shadow-xs'
                    : 'text-[#686D76] dark:text-[#9CA0A8] hover:text-[#111214] dark:hover:text-white'
                }`}
              >
                Instant Wallet
              </button>
              <button
                type="button"
                onClick={() => onChangeBuyMethod('external')}
                aria-pressed={buyMethod === 'external'}
                className={`py-1.5 px-2 rounded-md text-xs font-semibold whitespace-nowrap transition-colors ${
                  buyMethod === 'external'
                    ? 'bg-white dark:bg-[#1E2026] text-[#111214] dark:text-white shadow-xs'
                    : 'text-[#686D76] dark:text-[#9CA0A8] hover:text-[#111214] dark:hover:text-white'
                }`}
              >
                External Transfer
              </button>
            </div>
          )}

          {/* Order Type Tabs (External Buy supports Market/Limit; Instant Wallet uses Market Quote) */}
          {isExternalBuy ? (
            <div
              className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A]"
              role="tablist"
              aria-label="Order type"
            >
              {EXTERNAL_ORDER_TYPES.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={orderType === tab.id}
                  onClick={() => onChangeOrderType(tab.id)}
                  className={`py-1.5 px-2 rounded-md text-xs font-semibold whitespace-nowrap transition-colors ${
                    orderType === tab.id
                      ? 'bg-white dark:bg-[#1E2026] text-[#111214] dark:text-white shadow-xs'
                      : 'text-[#686D76] dark:text-[#9CA0A8] hover:text-[#111214] dark:hover:text-white'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          ) : (
            <div className="flex items-center justify-between text-[11px] px-2.5 py-1.5 rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] text-[#686D76] dark:text-[#9CA0A8]">
              <span>Instant Market Execution</span>
              <span className="font-mono-num">Spread {spreadBps} bps · Fee {(activePair.feeRate * 100).toFixed(2)}%</span>
            </div>
          )}

          {/* Order Book Price Applied Note (External Limit) */}
          {bookPriceApplied !== null && isExternalBuy && orderType === 'limit' && (
            <div
              data-testid="selected-book-price-note"
              className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] text-[11px]"
            >
              <span className="text-[#4B5059] dark:text-[#9CA0A8]">
                Order book price applied:{' '}
                <strong className="font-mono-num text-[#111214] dark:text-[#F4F5F7]">
                  {formatMarketPriceDisplay(bookPriceApplied)} USDT
                </strong>
              </span>
              <button
                type="button"
                onClick={onResetBookPrice}
                aria-label="Reset book reference price"
                className="text-[#004AE2] dark:text-[#60A5FA] font-semibold hover:underline shrink-0"
              >
                Reset
              </button>
            </div>
          )}

          {/* Available & Reserved Balances */}
          <div className="space-y-1 text-xs text-[#686D76] dark:text-[#7E828A]">
            <div className="flex items-center justify-between gap-2">
              <span>Available</span>
              <span className="font-mono-num font-semibold text-[#111214] dark:text-[#F4F5F7]">
                {isAuthenticated
                  ? side === 'buy'
                    ? `${formatUsdt(availableUsdt)} USDT`
                    : `${formatQty(availableBase)} ${activePair.baseAsset}`
                  : '0.00 (Sign in)'}
              </span>
            </div>
            {isAuthenticated && (
              <div className="flex items-center justify-between gap-2">
                <span>Reserved</span>
                <span className="font-mono-num">
                  {side === 'buy'
                    ? `${formatUsdt(reservedUsdt)} USDT`
                    : `${formatQty(reservedBase)} ${activePair.baseAsset}`}
                </span>
              </div>
            )}
          </div>

          {/* Limit Price or Market Price */}
          {isExternalBuy && orderType === 'limit' ? (
            <div>
              <div className="flex items-center justify-between mb-1">
                <label htmlFor="order-limit-price" className="text-xs font-medium">
                  Limit Price
                </label>
                <button
                  type="button"
                  onClick={onFillMarketPrice}
                  disabled={effectiveMarketPrice <= 0}
                  className="text-[11px] font-semibold text-[#004AE2] dark:text-[#60A5FA] hover:underline disabled:opacity-45"
                >
                  Use Last
                </button>
              </div>
              <div className="relative flex items-center">
                <input
                  id="order-limit-price"
                  type="number"
                  step="any"
                  min="0"
                  value={priceInput}
                  onChange={(e) => onChangePrice(e.target.value)}
                  placeholder="0.00"
                  className="w-full h-10 pl-3 pr-14 rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] font-mono-num text-sm focus:outline-none focus:border-[#004AE2]"
                />
                <span className="absolute right-3 text-xs font-semibold text-[#686D76] dark:text-[#7E828A]">
                  USDT
                </span>
              </div>
            </div>
          ) : (
            <div>
              <div className="flex items-center justify-between text-xs mb-1">
                <span className="font-medium">Market Price</span>
                <span className="text-[11px] text-[#686D76] dark:text-[#7E828A]">
                  Live feed
                </span>
              </div>
              <div
                data-testid="market-order-price-display"
                className="h-10 px-3 rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] flex items-center justify-between text-xs font-mono-num"
              >
                <span className="text-[#111214] dark:text-[#F4F5F7] font-semibold">
                  {effectiveMarketPrice > 0
                    ? `${formatMarketPriceDisplay(effectiveMarketPrice)}`
                    : 'Feed Offline'}
                </span>
                <span className="text-[#686D76] dark:text-[#7E828A] font-sans font-semibold">USDT</span>
              </div>
            </div>
          )}

          {/* Base Quantity Input */}
          <div>
            <label htmlFor="order-quantity" className="block text-xs font-medium mb-1">
              Quantity ({activePair.baseAsset})
            </label>
            <div className="relative flex items-center">
              <input
                id="order-quantity"
                type="number"
                step="any"
                min="0"
                value={quantityInput}
                onChange={(e) => onChangeQuantity(e.target.value)}
                placeholder="0.0000"
                className="w-full h-10 pl-3 pr-16 rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] font-mono-num text-sm focus:outline-none focus:border-[#004AE2]"
              />
              <span className="absolute right-3 text-xs font-semibold text-[#686D76] dark:text-[#7E828A]">
                {activePair.baseAsset}
              </span>
            </div>
          </div>

          {/* Quote Total Input */}
          <div>
            <label htmlFor="order-total" className="block text-xs font-medium mb-1">
              Total ({activePair.quoteAsset})
            </label>
            <div className="relative flex items-center">
              <input
                id="order-total"
                type="number"
                step="any"
                min="0"
                value={totalInput}
                onChange={(e) => onChangeTotal(e.target.value)}
                placeholder="0.00"
                className="w-full h-10 pl-3 pr-14 rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] font-mono-num text-sm focus:outline-none focus:border-[#004AE2]"
              />
              <span className="absolute right-3 text-xs font-semibold text-[#686D76] dark:text-[#7E828A]">
                {activePair.quoteAsset}
              </span>
            </div>
          </div>

          {/* Allocation Percentage Shortcuts */}
          <div>
            <div className="grid grid-cols-4 gap-1.5">
              {[0.25, 0.5, 0.75, 1].map((pct) => (
                <button
                  key={pct}
                  type="button"
                  disabled={allocationDisabled}
                  onClick={() => onApplyPercentage(pct)}
                  title={
                    allocationDisabled
                      ? 'Available balance required for allocation shortcuts'
                      : `Allocate ${pct * 100}% of available ${side === 'buy' ? 'USDT' : activePair.baseAsset}`
                  }
                  className="py-1.5 rounded-md bg-[#E8EAEE] dark:bg-[#242528] text-xs font-mono-num font-medium text-[#111214] dark:text-[#F4F5F7] hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  {pct * 100}%
                </button>
              ))}
            </div>
            {allocationDisabled && (
              <p className="mt-1 text-[11px] text-[#686D76] dark:text-[#7E828A]">
                {isAuthenticated
                  ? `Zero available ${side === 'buy' ? 'USDT' : activePair.baseAsset} balance (${formatUsdt(activeSideReserved)} reserved).`
                  : 'Sign in with a funded balance to enable % allocation shortcuts.'}
              </p>
            )}
          </div>

          {/* Summary Metrics */}
          <dl className="rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-3 space-y-1.5 text-xs">
            <div className="flex justify-between gap-2">
              <dt className="text-[#686D76] dark:text-[#7E828A]">Order Price</dt>
              <dd className="font-mono-num font-semibold text-[#111214] dark:text-[#F4F5F7]">
                {evaluation.effectivePrice > 0
                  ? `${formatMarketPriceDisplay(evaluation.effectivePrice)} USDT`
                  : '—'}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-[#686D76] dark:text-[#7E828A]">
                Est. Fee ({(activePair.feeRate * 100).toFixed(2)}%)
              </dt>
              <dd className="font-mono-num font-semibold text-[#111214] dark:text-[#F4F5F7]">
                {evaluation.mathValid ? `${formatUsdt(evaluation.feeUsdt)} USDT` : '0.00 USDT'}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-[#686D76] dark:text-[#7E828A]">
                {side === 'buy' ? `Est. Receive (${activePair.baseAsset})` : 'Est. Net Total'}
              </dt>
              <dd className="font-mono-num font-semibold text-[#111214] dark:text-[#F4F5F7]">
                {evaluation.mathValid
                  ? side === 'buy'
                    ? `${formatQty(evaluation.netReceiveBase)} ${activePair.baseAsset}`
                    : `${formatUsdt(evaluation.netUsdt)} USDT`
                  : '—'}
              </dd>
            </div>
            {isInstantSpot && (
              <div className="flex justify-between gap-2 pt-1.5 border-t border-[#E2E4E9] dark:border-[#22242A]">
                <dt className="text-[#686D76] dark:text-[#7E828A]">Est. Balance After</dt>
                <dd className="font-mono-num font-semibold text-[#111214] dark:text-[#F4F5F7]">
                  {evaluation.balancePreview.afterAssetText}
                </dd>
              </div>
            )}
          </dl>

          {/* External Transfer Network Selector (External Buy Only) */}
          {isExternalBuy && (
            <div
              data-testid="manual-purchase-network-box"
              className="rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-3 space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <label htmlFor="mpo-network-select" className="font-semibold text-[#111214] dark:text-[#F4F5F7]">
                  Payment Transfer Network
                </label>
                <span className="text-[#686D76] dark:text-[#7E828A]">Admin-Verified</span>
              </div>
              {activeReceivingAddresses.length === 0 ? (
                <p className="text-[11px] text-[#D97706]">
                  No active receiving address configured by an administrator yet.
                </p>
              ) : (
                <select
                  id="mpo-network-select"
                  data-testid="mpo-network-select"
                  value={selectedReceivingAddressId}
                  onChange={(e) => onSelectReceivingAddress?.(e.target.value)}
                  className="w-full h-9 px-2.5 rounded-md bg-white dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] text-xs font-medium"
                >
                  {activeReceivingAddresses.map((addr) => (
                    <option key={addr.id} value={addr.id}>
                      {addr.assetSymbol} ({addr.networkCode}) · {addr.label}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          {!sideEnabled && (
            <p role="alert" className="text-xs font-medium text-[#F0525E]">
              {side === 'buy' ? 'Buying' : 'Selling'} is temporarily disabled for {activePair.symbol}.
            </p>
          )}

          {/* Inline Validation Message */}
          {isExternalBuy && manualPurchaseQuote
            ? !manualPurchaseQuote.valid &&
              manualPurchaseQuote.error &&
              (quantityInput.trim() !== '' || totalInput.trim() !== '' || !isAuthenticated) && (
                <p role="alert" data-testid="order-validation-alert" className="text-xs font-medium text-[#F0525E]">
                  {manualPurchaseQuote.error}
                </p>
              )
            : evaluation.primaryValidationError && (
                <p role="alert" data-testid="order-validation-alert" className="text-xs font-medium text-[#F0525E]">
                  {evaluation.primaryValidationError}
                </p>
              )}

          {/* Submission Result Feedback */}
          {feedback && (
            <p
              role="status"
              data-testid="order-submission-feedback"
              className={`text-xs font-medium ${feedback.ok ? 'text-[#10C478]' : 'text-[#F0525E]'}`}
            >
              {feedback.text}
            </p>
          )}

          {/* Primary Preview CTA */}
          <button
            type="button"
            data-testid="review-order-button"
            disabled={
              quoteLoading ||
              submitting ||
              !sideEnabled ||
              (isExternalBuy ? !evaluation.mathValid : !evaluation.canSubmitOrder)
            }
            onClick={onOpenPreview}
            className={`w-full h-11 rounded-lg text-sm font-semibold text-white transition-opacity disabled:opacity-45 disabled:cursor-not-allowed ${
              side === 'buy' ? 'bg-[#10C478]' : 'bg-[#F0525E]'
            }`}
          >
            {quoteLoading
              ? 'Locking Live Quote...'
              : isExternalBuy
                ? `Review External Purchase (${activePair.baseAsset})`
                : `Get Instant Quote · ${side === 'buy' ? 'Buy' : 'Sell'} ${activePair.baseAsset}`}
          </button>

          {!isAuthenticated && (
            <div className="pt-1 text-center">
              <Link
                to="/login"
                className="text-xs font-semibold text-[#004AE2] dark:text-[#60A5FA] hover:underline"
              >
                Sign in to submit orders
              </Link>
            </div>
          )}
        </>
      )}
    </section>
  );
};
