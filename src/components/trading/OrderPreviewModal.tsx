import React, { useEffect, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import type { PriceQuoteRecord, ReceivingAddress, TradingPair } from '../../types/domain';
import {
  MANUAL_PURCHASE_INTERNAL_LEDGER_DISCLOSURE,
  type ManualPurchaseQuote,
} from '../../utils/manualPurchaseEngine';
import { formatMarketPriceDisplay } from '../../utils/overviewModel';
import { formatCryptoPrice, formatQty, formatUsdt } from '../../utils/tradingMath';
import type { TradingOrderEvaluation } from '../../utils/tradingWorkspace';

interface OrderPreviewModalProps {
  open: boolean;
  mode: 'instant_quote' | 'external_buy';
  pair: TradingPair;
  evaluation: TradingOrderEvaluation;
  activeQuote: PriceQuoteRecord | null;
  quoteError: string | null;
  quoteLoading: boolean;
  manualPurchaseQuote?: ManualPurchaseQuote;
  selectedReceivingAddress?: ReceivingAddress;
  submitting: boolean;
  onRefreshQuote: () => void;
  onConfirmQuote: () => void;
  onConfirmManualPurchase?: () => void;
  onClose: () => void;
}

export const OrderPreviewModal: React.FC<OrderPreviewModalProps> = ({
  open,
  mode,
  pair,
  evaluation,
  activeQuote,
  quoteError,
  quoteLoading,
  manualPurchaseQuote,
  selectedReceivingAddress,
  submitting,
  onRefreshQuote,
  onConfirmQuote,
  onConfirmManualPurchase,
  onClose,
}) => {
  const [secondsLeft, setSecondsLeft] = useState<number>(0);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !activeQuote) {
      setSecondsLeft(0);
      return;
    }
    const updateCountdown = () => {
      const ms = new Date(activeQuote.expiresAt).getTime() - Date.now();
      setSecondsLeft(Math.max(0, Math.ceil(ms / 1000)));
    };
    updateCountdown();
    const timer = window.setInterval(updateCountdown, 500);
    return () => window.clearInterval(timer);
  }, [open, activeQuote]);

  if (!open) return null;

  const isExternalBuy = mode === 'external_buy';
  const isConvertQuote = !isExternalBuy && activeQuote?.quoteKind === 'convert';
  const quoteExpired = Boolean(activeQuote && secondsLeft <= 0);

  const titleText = isExternalBuy
    ? `External Crypto Purchase Preview · ${pair.symbol}`
    : isConvertQuote && activeQuote
      ? `Convert Preview · ${activeQuote.fromAsset} → ${activeQuote.toAsset}`
      : `Instant Execution Preview · ${pair.symbol}`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="order-preview-title"
      data-testid="order-preview-modal"
    >
      <div className="w-full max-w-lg rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#24252C] p-6 space-y-4 max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2
              id="order-preview-title"
              className="text-base font-semibold text-[#111214] dark:text-[#F4F5F7]"
            >
              {titleText}
            </h2>
            <p className="mt-0.5 text-xs text-[#686D76] dark:text-[#9CA0A8]">
              {isExternalBuy
                ? 'Review payment total, estimated crypto received, fee, and payment network before generating payment instructions.'
                : 'Review your locked server quote, spread, fee, and balance impact before confirming settlement.'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close order preview"
            className="p-1.5 rounded-lg text-[#686D76] hover:text-[#111214] dark:hover:text-white shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {isExternalBuy ? (
          <>
            <dl className="rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-4 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-4">
                <dt className="text-[#686D76] dark:text-[#7E828A]">Trading Pair</dt>
                <dd className="font-semibold text-[#111214] dark:text-[#F4F5F7]">{pair.symbol}</dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-[#686D76] dark:text-[#7E828A]">Order Side</dt>
                <dd className="font-semibold text-[#10C478]">Buy {pair.baseAsset}</dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-[#686D76] dark:text-[#7E828A]">Order Type</dt>
                <dd className="font-semibold text-[#111214] dark:text-[#F4F5F7]">
                  {evaluation.orderType === 'limit' ? 'Limit Purchase' : 'Market Purchase'}
                </dd>
              </div>
              {selectedReceivingAddress && (
                <div className="flex items-center justify-between gap-4">
                  <dt className="text-[#686D76] dark:text-[#7E828A]">Payment Network</dt>
                  <dd className="font-semibold text-[#004AE2] dark:text-[#60A5FA]">
                    {selectedReceivingAddress.assetSymbol} ({selectedReceivingAddress.networkCode})
                  </dd>
                </div>
              )}
              <div className="flex items-center justify-between gap-4">
                <dt className="text-[#686D76] dark:text-[#7E828A]">
                  {evaluation.orderType === 'market' ? 'Market Price' : 'Limit Price'}
                </dt>
                <dd className="font-mono-num font-semibold text-[#111214] dark:text-[#F4F5F7]">
                  {formatMarketPriceDisplay(
                    manualPurchaseQuote?.valid
                      ? manualPurchaseQuote.effectivePrice
                      : evaluation.effectivePrice
                  )}{' '}
                  USDT
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-[#686D76] dark:text-[#7E828A]">Total Payment Amount</dt>
                <dd className="font-mono-num font-semibold text-[#111214] dark:text-[#F4F5F7]">
                  {formatUsdt(
                    manualPurchaseQuote?.valid
                      ? manualPurchaseQuote.totalPaymentAmount
                      : evaluation.quoteGrossUsdt
                  )}{' '}
                  USDT
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-[#686D76] dark:text-[#7E828A]">
                  Estimated Fee ({(pair.feeRate * 100).toFixed(2)}%)
                </dt>
                <dd className="font-mono-num font-semibold text-[#111214] dark:text-[#F4F5F7]">
                  {formatUsdt(
                    manualPurchaseQuote?.valid
                      ? manualPurchaseQuote.estimatedFeeUsdt
                      : evaluation.feeUsdt
                  )}{' '}
                  USDT
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-[#686D76] dark:text-[#7E828A]">Est. Crypto Received</dt>
                <dd className="font-mono-num font-semibold text-[#10C478]">
                  {formatQty(
                    manualPurchaseQuote?.valid
                      ? manualPurchaseQuote.estimatedCryptoAmount
                      : evaluation.netReceiveBase
                  )}{' '}
                  {pair.baseAsset}
                </dd>
              </div>
            </dl>

            {manualPurchaseQuote && !manualPurchaseQuote.valid && manualPurchaseQuote.error && (
              <div
                data-testid="preview-blocking-errors"
                className="rounded-xl bg-[#FEF2F2] dark:bg-[#2A1416] border border-[#F0525E]/35 p-3.5 space-y-1 text-xs text-[#B91C1C] dark:text-[#FCA5A5]"
              >
                <p className="font-semibold">Purchase Request Blocked</p>
                <p>{manualPurchaseQuote.error}</p>
              </div>
            )}

            <div className="rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-3.5 space-y-1.5 text-xs text-[#4B5059] dark:text-[#9CA0A8]">
              <p className="font-semibold text-[#111214] dark:text-[#F4F5F7]">
                Manual Settlement & Ledger Disclosure
              </p>
              <p>{MANUAL_PURCHASE_INTERNAL_LEDGER_DISCLOSURE}</p>
            </div>

            <div className="flex items-center justify-end gap-3 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2.5 rounded-lg text-xs sm:text-sm font-medium bg-[#E8EAEE] dark:bg-[#242528] text-[#111214] dark:text-[#F4F5F7] hover:opacity-90 whitespace-nowrap"
              >
                Close Preview
              </button>
              <button
                type="button"
                data-testid="confirm-manual-purchase-button"
                disabled={!manualPurchaseQuote?.valid || submitting}
                onClick={onConfirmManualPurchase}
                className="px-5 py-2.5 rounded-lg text-xs sm:text-sm font-semibold text-white bg-[#10C478] whitespace-nowrap transition-opacity disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {submitting ? 'Creating Order...' : 'Create Order & View Payment Address'}
              </button>
            </div>
          </>
        ) : (
          /* INSTANT SERVER QUOTE PREVIEW (BUY / SELL / CONVERT) */
          <>
            {quoteLoading && !activeQuote ? (
              <div className="py-10 text-center text-xs text-[#686D76] dark:text-[#7E828A]">
                Fetching authoritative live quote...
              </div>
            ) : quoteError ? (
              <div
                data-testid="preview-blocking-errors"
                className="rounded-xl bg-[#FEF2F2] dark:bg-[#2A1416] border border-[#F0525E]/35 p-4 space-y-2 text-xs text-[#B91C1C] dark:text-[#FCA5A5]"
              >
                <p className="font-semibold">Unable to Lock Quote</p>
                <p>{quoteError}</p>
              </div>
            ) : activeQuote ? (
              <>
                <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] text-xs">
                  <span className="text-[#686D76] dark:text-[#9CA0A8]">
                    Quote Status:{' '}
                    <strong className={quoteExpired ? 'text-[#F0525E]' : 'text-[#10C478]'}>
                      {quoteExpired ? 'Expired' : `Locked (${secondsLeft}s remaining)`}
                    </strong>
                  </span>
                  <button
                    type="button"
                    onClick={onRefreshQuote}
                    disabled={quoteLoading || submitting}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-[#004AE2] dark:text-[#60A5FA] hover:underline disabled:opacity-45"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${quoteLoading ? 'animate-spin' : ''}`} />
                    Refresh Quote
                  </button>
                </div>

                <dl className="rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-4 space-y-2 text-xs">
                  {activeQuote.pairSymbol && (
                    <div className="flex items-center justify-between gap-4">
                      <dt className="text-[#686D76] dark:text-[#7E828A]">Trading Pair</dt>
                      <dd className="font-semibold text-[#111214] dark:text-[#F4F5F7]">
                        {activeQuote.pairSymbol} ({activeQuote.side.toUpperCase()})
                      </dd>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-[#686D76] dark:text-[#7E828A]">You Pay</dt>
                    <dd className="font-mono-num font-semibold text-[#111214] dark:text-[#F4F5F7]">
                      {formatQty(activeQuote.fromAmount, 8)} {activeQuote.fromAsset}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-[#686D76] dark:text-[#7E828A]">Live Market Rate</dt>
                    <dd className="font-mono-num text-[#686D76] dark:text-[#9CA0A8]">
                      {isConvertQuote
                        ? `1 ${activeQuote.fromAsset} = ${formatCryptoPrice(activeQuote.rawMarketPrice)} ${activeQuote.toAsset}`
                        : `${formatMarketPriceDisplay(activeQuote.rawMarketPrice)} USDT`}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-[#686D76] dark:text-[#7E828A]">
                      Execution Rate (Spread {activeQuote.spreadBps} bps)
                    </dt>
                    <dd className="font-mono-num font-semibold text-[#111214] dark:text-[#F4F5F7]">
                      {isConvertQuote
                        ? `1 ${activeQuote.fromAsset} = ${formatCryptoPrice(activeQuote.executionRate)} ${activeQuote.toAsset}`
                        : `${formatMarketPriceDisplay(activeQuote.executionRate)} USDT`}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-[#686D76] dark:text-[#7E828A]">
                      Platform Fee ({(activeQuote.feeRate * 100).toFixed(2)}%)
                    </dt>
                    <dd className="font-mono-num font-semibold text-[#111214] dark:text-[#F4F5F7]">
                      {formatQty(activeQuote.estimatedFeeAmount, 8)} {activeQuote.feeAsset}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-4 pt-2 border-t border-[#E2E4E9] dark:border-[#22242A]">
                    <dt className="font-semibold text-[#111214] dark:text-[#F4F5F7]">
                      Estimated Net Receive
                    </dt>
                    <dd className="font-mono-num font-semibold text-[#10C478]">
                      +{formatQty(activeQuote.estimatedToAmount, 8)} {activeQuote.toAsset}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-[#686D76] dark:text-[#7E828A]">Price Feed Source</dt>
                    <dd className="text-[#686D76] dark:text-[#9CA0A8]">{activeQuote.sourceName}</dd>
                  </div>
                </dl>
              </>
            ) : null}

            <div className="flex items-center justify-end gap-3 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2.5 rounded-lg text-xs sm:text-sm font-medium bg-[#E8EAEE] dark:bg-[#242528] text-[#111214] dark:text-[#F4F5F7] hover:opacity-90 whitespace-nowrap"
              >
                Cancel
              </button>
              {quoteExpired ? (
                <button
                  type="button"
                  onClick={onRefreshQuote}
                  disabled={quoteLoading}
                  className="px-5 py-2.5 rounded-lg text-xs sm:text-sm font-semibold text-white bg-[#004AE2] whitespace-nowrap disabled:opacity-45"
                >
                  {quoteLoading ? 'Refreshing...' : 'Request Fresh Quote'}
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="confirm-order-submit-button"
                  disabled={!activeQuote || quoteExpired || quoteLoading || submitting || Boolean(quoteError)}
                  onClick={onConfirmQuote}
                  className={`px-5 py-2.5 rounded-lg text-xs sm:text-sm font-semibold text-white whitespace-nowrap transition-opacity disabled:opacity-45 disabled:cursor-not-allowed ${
                    activeQuote?.side === 'sell'
                      ? 'bg-[#F0525E]'
                      : activeQuote?.quoteKind === 'convert'
                        ? 'bg-[#004AE2]'
                        : 'bg-[#10C478]'
                  }`}
                >
                  {submitting
                    ? 'Settling...'
                    : isConvertQuote
                      ? `Confirm Convert (${activeQuote?.fromAsset} → ${activeQuote?.toAsset})`
                      : `Confirm Instant ${activeQuote?.side === 'sell' ? 'Sell' : 'Buy'}`}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
};
