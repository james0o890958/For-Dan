import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { CustomerLayout } from '../../components/layout/CustomerLayout';
import { MarketPairHeader } from '../../components/trading/MarketPairHeader';
import { ManualPurchasePaymentModal } from '../../components/trading/ManualPurchasePaymentModal';
import {
  OrderEntryPanel,
  type BuySettlementMethod,
  type TradingTicketMode,
} from '../../components/trading/OrderEntryPanel';
import { OrderPreviewModal } from '../../components/trading/OrderPreviewModal';
import { EmptyState } from '../../components/ui/CommonPrimitives';
import { OrderBook } from '../../components/ui/OrderBook';
import { PriceChart } from '../../components/ui/PriceChart';
import { TradeHistoryPanel } from '../../components/ui/TradeHistoryPanel';
import { useAppState } from '../../context/AppStateContext';
import type { MarketPrice, PriceQuoteRecord, TradeSide } from '../../types/domain';
import { calculateManualPurchaseQuote } from '../../utils/manualPurchaseEngine';
import { roundAmount } from '../../utils/tradingMath';
import {
  computeAllocationShortcut,
  evaluateTradingOrder,
  formatEditablePrice,
  syncQuantityFromTotal,
  syncTotalFromQuantity,
  type OrderEntryType,
} from '../../utils/tradingWorkspace';

interface TradeRouteState {
  selectedPair?: string;
  side?: TradeSide;
  mode?: TradingTicketMode;
}

export const TradingPage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const routeState = (location.state as TradeRouteState | null) ?? null;

  const queryPair = searchParams.get('pair');
  const querySide = searchParams.get('side');
  const queryMode = searchParams.get('mode');
  const initialPair = (queryPair || routeState?.selectedPair || 'BTC/USDT').toUpperCase();
  const initialSide: TradeSide =
    querySide === 'sell' || (!querySide && routeState?.side === 'sell') ? 'sell' : 'buy';
  const initialTicketMode: TradingTicketMode =
    queryMode === 'convert' || routeState?.mode === 'convert'
      ? 'convert'
      : initialSide;

  const {
    currentProfile,
    tradingPairs,
    assets,
    networks,
    activeReceivingAddresses,
    marketPrices,
    marketSettings,
    marketLoading,
    marketFeedIsCached,
    marketFeedError,
    refreshMarketTickers,
    watchlist,
    toggleWatchlist,
    isWatchlisted,
    currentUserBalances,
    currentUserOrders,
    currentUserManualPurchaseOrders,
    currentUserTrades,
    currentUserConversions,
    requestTradeQuote,
    executeTradeQuote,
    createManualPurchaseOrder,
    submitManualPurchasePaymentDetails,
    cancelManualPurchaseOrder,
  } = useAppState();

  const enabledAssets = useMemo(
    () =>
      assets
        .filter((a) => a.isEnabled)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [assets]
  );

  const enabledPairs = useMemo(
    () =>
      tradingPairs.filter((p) => {
        const baseAsset = assets.find((a) => a.symbol === p.baseAsset);
        const quoteAsset = assets.find((a) => a.symbol === p.quoteAsset);
        return p.isEnabled && baseAsset?.isEnabled && quoteAsset?.isEnabled;
      }),
    [tradingPairs, assets]
  );

  const [selectedPairSymbol, setSelectedPairSymbol] = useState<string>(initialPair);
  const [ticketMode, setTicketMode] = useState<TradingTicketMode>(initialTicketMode);
  const [buyMethod, setBuyMethod] = useState<BuySettlementMethod>('instant');
  const [orderType, setOrderType] = useState<OrderEntryType>('market');
  const [priceInput, setPriceInput] = useState<string>('');
  const [quantityInput, setQuantityInput] = useState<string>('');
  const [totalInput, setTotalInput] = useState<string>('');
  const [lastEditedField, setLastEditedField] = useState<'quantity' | 'total'>('quantity');
  const [bookPriceApplied, setBookPriceApplied] = useState<number | null>(null);
  const [selectedReceivingAddressId, setSelectedReceivingAddressId] = useState<string>(
    activeReceivingAddresses[0]?.id ?? ''
  );

  // Convert state
  const [convertFromAsset, setConvertFromAsset] = useState<string>('USDT');
  const [convertToAsset, setConvertToAsset] = useState<string>('BTC');
  const [convertAmountInput, setConvertAmountInput] = useState<string>('');

  // Quote & modal state
  const [previewOpen, setPreviewOpen] = useState<boolean>(false);
  const [previewMode, setPreviewMode] = useState<'instant_quote' | 'external_buy'>('instant_quote');
  const [activeQuote, setActiveQuote] = useState<PriceQuoteRecord | null>(null);
  const [quoteIdempotencyKey, setQuoteIdempotencyKey] = useState<string>('');
  const [quoteLoading, setQuoteLoading] = useState<boolean>(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [activeManualOrderId, setActiveManualOrderId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const side: TradeSide = ticketMode === 'sell' ? 'sell' : 'buy';
  const effectiveOrderType: OrderEntryType =
    ticketMode === 'buy' && buyMethod === 'external' ? orderType : 'market';

  const priceSourceRef = useRef<'none' | 'live' | 'user'>('none');
  const prevPairRef = useRef<string>(initialPair);

  useEffect(() => {
    if (activeReceivingAddresses.length === 0) {
      if (selectedReceivingAddressId !== '') setSelectedReceivingAddressId('');
      return;
    }
    const stillValid = activeReceivingAddresses.some((a) => a.id === selectedReceivingAddressId);
    if (!stillValid) {
      setSelectedReceivingAddressId(activeReceivingAddresses[0].id);
    }
  }, [activeReceivingAddresses, selectedReceivingAddressId]);

  useEffect(() => {
    const targetPair = searchParams.get('pair') || routeState?.selectedPair;
    if (targetPair) {
      setSelectedPairSymbol(targetPair.toUpperCase());
    }
    const targetMode = searchParams.get('mode') || routeState?.mode;
    const targetSide = searchParams.get('side') || routeState?.side;
    if (targetMode === 'convert') {
      setTicketMode('convert');
    } else if (targetSide === 'buy' || targetSide === 'sell') {
      setTicketMode(targetSide);
    }
  }, [searchParams, routeState]);

  // Keep convert asset choices synced with enabled assets
  useEffect(() => {
    if (enabledAssets.length < 2) return;
    if (!enabledAssets.some((a) => a.symbol === convertFromAsset)) {
      setConvertFromAsset(enabledAssets[0].symbol);
    }
    if (
      !enabledAssets.some((a) => a.symbol === convertToAsset) ||
      convertToAsset === convertFromAsset
    ) {
      const nextTo = enabledAssets.find((a) => a.symbol !== convertFromAsset);
      if (nextTo) setConvertToAsset(nextTo.symbol);
    }
  }, [enabledAssets, convertFromAsset, convertToAsset]);

  const activePair =
    enabledPairs.find((p) => p.symbol === selectedPairSymbol) ?? enabledPairs[0] ?? null;

  const activeMarket: MarketPrice | undefined = activePair
    ? marketPrices.find((m) => m.symbol === activePair.symbol) ?? {
        symbol: activePair.symbol,
        price: 0,
        change24hPct: 0,
        high24h: 0,
        low24h: 0,
        volume24h: 0,
        dataStatus: 'unavailable',
        updatedAt: '',
        candles: [],
      }
    : undefined;

  const hasLiveMarketQuote = Boolean(activeMarket && activeMarket.price > 0);
  const effectiveMarketPrice = hasLiveMarketQuote ? activeMarket!.price : 0;

  useEffect(() => {
    if (!activePair) return;
    if (prevPairRef.current !== activePair.symbol) {
      prevPairRef.current = activePair.symbol;
      priceSourceRef.current = hasLiveMarketQuote ? 'live' : 'none';
      setBookPriceApplied(null);
      setQuantityInput('');
      setTotalInput('');
      setFeedback(null);
      setPriceInput(effectiveMarketPrice > 0 ? formatEditablePrice(effectiveMarketPrice) : '');
      return;
    }

    if (hasLiveMarketQuote && priceSourceRef.current === 'none') {
      priceSourceRef.current = 'live';
      setPriceInput(formatEditablePrice(activeMarket!.price));
    }
  }, [activePair, activeMarket, hasLiveMarketQuote, effectiveMarketPrice]);

  // Indicative cross rate for Convert tab using live prices only
  const { convertEstimatedRate, convertEstimatedTo } = useMemo(() => {
    const getUsdtPrice = (sym: string): number | null => {
      if (sym === 'USDT') return 1;
      const m = marketPrices.find((item) => item.symbol === `${sym}/USDT`);
      return m && m.price > 0 ? m.price : null;
    };
    const fromUsdt = getUsdtPrice(convertFromAsset);
    const toUsdt = getUsdtPrice(convertToAsset);
    if (!fromUsdt || !toUsdt || toUsdt <= 0) {
      return { convertEstimatedRate: null, convertEstimatedTo: null };
    }
    const rate = fromUsdt / toUsdt;
    const amt = Number(convertAmountInput);
    const est = Number.isFinite(amt) && amt > 0 ? roundAmount(amt * rate * 0.997, 8) : null;
    return { convertEstimatedRate: rate, convertEstimatedTo: est };
  }, [marketPrices, convertFromAsset, convertToAsset, convertAmountInput]);

  if (!activePair || !activeMarket) {
    return (
      <CustomerLayout title="Trading">
        <EmptyState
          title="No active trading pairs"
          description="All trading pairs are currently disabled by an administrator."
        />
      </CustomerLayout>
    );
  }

  const baseAssetMeta = assets.find((a) => a.symbol === activePair.baseAsset);
  const quoteAssetMeta = assets.find((a) => a.symbol === activePair.quoteAsset);

  const usdtBalanceRow = currentUserBalances.find((b) => b.assetSymbol === 'USDT');
  const usdtBalance = usdtBalanceRow?.available ?? 0;
  const usdtReserved = usdtBalanceRow?.reserved ?? 0;
  const baseBalanceRow = currentUserBalances.find((b) => b.assetSymbol === activePair.baseAsset);
  const baseBalance = baseBalanceRow?.available ?? 0;
  const baseReserved = baseBalanceRow?.reserved ?? 0;
  const convertAvailableFrom =
    currentUserBalances.find((b) => b.assetSymbol === convertFromAsset)?.available ?? 0;

  const evaluation = evaluateTradingOrder({
    side,
    orderType: effectiveOrderType,
    stopPriceInput: '',
    priceInput,
    quantityInput,
    totalInput,
    lastEditedField,
    marketPrice: activeMarket.price,
    referencePrice: 0,
    feeRate: activePair.feeRate,
    minOrderUsdt: activePair.minOrderUsdt,
    availableUsdt: usdtBalance,
    availableBase: baseBalance,
    dataStatus: marketSettings.providerStatus,
    isAuthenticated: Boolean(currentProfile),
    accountStatus: currentProfile?.accountStatus ?? 'active',
    kycStatus: currentProfile?.kycStatus ?? 'not_submitted',
    pairEnabled: activePair.isEnabled,
    assetEnabled: Boolean(baseAssetMeta?.isEnabled && quoteAssetMeta?.isEnabled),
    baseAsset: activePair.baseAsset,
  });

  const selectedReceivingAddress = activeReceivingAddresses.find(
    (a) => a.id === selectedReceivingAddressId
  );
  const selectedPaymentNetwork = selectedReceivingAddress
    ? networks.find(
        (n) =>
          n.assetSymbol === selectedReceivingAddress.assetSymbol &&
          n.code === selectedReceivingAddress.networkCode
      )
    : undefined;

  const requestedManualQuoteAmount =
    lastEditedField === 'total' && Number(totalInput) > 0
      ? Number(totalInput)
      : evaluation.mathValid && evaluation.quoteGrossUsdt > 0
        ? evaluation.quoteGrossUsdt
        : 0;

  const manualPurchaseQuote = calculateManualPurchaseQuote({
    side,
    orderType: effectiveOrderType === 'limit' ? 'LIMIT' : 'MARKET',
    pair: activePair,
    baseAsset: baseAssetMeta,
    quoteAsset: quoteAssetMeta,
    requestedQuoteAmount: requestedManualQuoteAmount,
    limitPrice: effectiveOrderType === 'limit' ? Number(priceInput) : null,
    referenceMarketPrice: effectiveMarketPrice,
    accountStatus: currentProfile?.accountStatus ?? 'active',
    kycStatus: currentProfile?.kycStatus ?? 'not_submitted',
    receivingAddress: selectedReceivingAddress,
    networkConfig: selectedPaymentNetwork,
  });

  const activeManualOrder = activeManualOrderId
    ? currentUserManualPurchaseOrders.find((o) => o.id === activeManualOrderId) ?? null
    : null;

  const handleSelectPair = (nextPair: string) => {
    setSelectedPairSymbol(nextPair);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('pair', nextPair);
        return next;
      },
      { replace: true }
    );
  };

  const handleChangeTicketMode = (nextMode: TradingTicketMode) => {
    setTicketMode(nextMode);
    setFeedback(null);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (nextMode === 'convert') {
          next.set('mode', 'convert');
          next.delete('side');
        } else {
          next.delete('mode');
          next.set('side', nextMode);
        }
        return next;
      },
      { replace: true }
    );
  };

  const handleChangeBuyMethod = (nextMethod: BuySettlementMethod) => {
    setBuyMethod(nextMethod);
    setFeedback(null);
    if (nextMethod === 'instant') {
      setOrderType('market');
      syncWithPrice(effectiveMarketPrice);
    }
  };

  const syncWithPrice = (nextUnitPrice: number, fieldPreference = lastEditedField) => {
    if (nextUnitPrice <= 0) return;
    if (fieldPreference === 'quantity' && quantityInput.trim() !== '') {
      const qty = Number(quantityInput);
      const synced = syncTotalFromQuantity({ quantity: qty, unitPrice: nextUnitPrice });
      setTotalInput(synced.totalStr);
    } else if (fieldPreference === 'total' && totalInput.trim() !== '') {
      const total = Number(totalInput);
      const synced = syncQuantityFromTotal({ totalUsdt: total, unitPrice: nextUnitPrice });
      setQuantityInput(synced.quantityStr);
    }
  };

  const handleChangeOrderType = (nextType: OrderEntryType) => {
    setOrderType(nextType);
    setFeedback(null);
    if (nextType === 'market') {
      syncWithPrice(effectiveMarketPrice);
    } else {
      const currentParsed = Number(priceInput);
      const priceToUse =
        Number.isFinite(currentParsed) && currentParsed > 0
          ? currentParsed
          : effectiveMarketPrice;
      if ((!Number.isFinite(currentParsed) || currentParsed <= 0) && effectiveMarketPrice > 0) {
        priceSourceRef.current = 'live';
        setPriceInput(formatEditablePrice(effectiveMarketPrice));
      }
      syncWithPrice(priceToUse);
    }
  };

  const handleChangePrice = (raw: string) => {
    priceSourceRef.current = 'user';
    setBookPriceApplied(null);
    setPriceInput(raw);
    if (feedback) setFeedback(null);
    const parsedPrice = Number(raw);
    if (Number.isFinite(parsedPrice) && parsedPrice > 0) {
      syncWithPrice(parsedPrice);
    }
  };

  const handleFillMarketPrice = () => {
    if (effectiveMarketPrice <= 0) return;
    priceSourceRef.current = 'live';
    setBookPriceApplied(null);
    setPriceInput(formatEditablePrice(effectiveMarketPrice));
    syncWithPrice(effectiveMarketPrice);
  };

  const handleResetBookPrice = () => {
    setBookPriceApplied(null);
    if (effectiveMarketPrice > 0) {
      priceSourceRef.current = 'live';
      setPriceInput(formatEditablePrice(effectiveMarketPrice));
      syncWithPrice(effectiveMarketPrice);
    }
  };

  const handleSelectOrderBookPrice = (price: number, suggestedSide: TradeSide) => {
    priceSourceRef.current = 'user';
    setBookPriceApplied(price);
    setTicketMode(suggestedSide);
    if (suggestedSide === 'buy' && buyMethod === 'external') {
      setOrderType('limit');
    }
    setPriceInput(formatEditablePrice(price));
    syncWithPrice(price);
    setFeedback(null);
  };

  const handleChangeQuantity = (raw: string) => {
    setLastEditedField('quantity');
    setQuantityInput(raw);
    if (feedback) setFeedback(null);
    if (raw.trim() === '') {
      setTotalInput('');
      return;
    }
    const qty = Number(raw);
    const unitPrice =
      effectiveOrderType === 'market'
        ? effectiveMarketPrice
        : Number(priceInput) > 0
          ? Number(priceInput)
          : effectiveMarketPrice;
    const synced = syncTotalFromQuantity({ quantity: qty, unitPrice });
    setTotalInput(synced.totalStr);
  };

  const handleChangeTotal = (raw: string) => {
    setLastEditedField('total');
    setTotalInput(raw);
    if (feedback) setFeedback(null);
    if (raw.trim() === '') {
      setQuantityInput('');
      return;
    }
    const totalUsdt = Number(raw);
    const unitPrice =
      effectiveOrderType === 'market'
        ? effectiveMarketPrice
        : Number(priceInput) > 0
          ? Number(priceInput)
          : effectiveMarketPrice;
    const synced = syncQuantityFromTotal({ totalUsdt, unitPrice });
    setQuantityInput(synced.quantityStr);
  };

  const handleApplyPercentage = (pct: number) => {
    const unitPrice =
      evaluation.effectivePrice > 0 ? evaluation.effectivePrice : effectiveMarketPrice;
    const res = computeAllocationShortcut({
      side,
      pct,
      effectivePrice: unitPrice,
      availableUsdt: usdtBalance,
      availableBase: baseBalance,
    });
    if (!res.hasBalance) return;
    setLastEditedField(side === 'buy' ? 'total' : 'quantity');
    setQuantityInput(res.quantityStr);
    setTotalInput(res.totalStr);
    setFeedback(null);
  };

  const handleApplyConvertPercentage = (pct: number) => {
    if (convertAvailableFrom <= 0) return;
    const raw = roundAmount(convertAvailableFrom * pct, 6);
    setConvertAmountInput(raw > 0 ? String(raw) : '');
    setFeedback(null);
  };

  const handleSwapConvertAssets = () => {
    setConvertFromAsset(convertToAsset);
    setConvertToAsset(convertFromAsset);
    setFeedback(null);
  };

  const fetchServerQuote = async () => {
    setQuoteLoading(true);
    setQuoteError(null);
    const isConvert = ticketMode === 'convert';
    const res = await requestTradeQuote(
      isConvert
        ? {
            kind: 'convert',
            fromAsset: convertFromAsset,
            toAsset: convertToAsset,
            amount: Number(convertAmountInput),
          }
        : {
            kind: side,
            pairSymbol: activePair.symbol,
            amount: evaluation.submitAmountInput,
          }
    );
    setQuoteLoading(false);
    if (!res.ok || !res.quote) {
      setActiveQuote(null);
      setQuoteError(res.message);
      return;
    }
    setActiveQuote(res.quote);
    setQuoteIdempotencyKey(`exec-${res.quote.id}`);
  };

  const handleOpenPreview = () => {
    setFeedback(null);
    if (ticketMode === 'buy' && buyMethod === 'external') {
      setPreviewMode('external_buy');
      setPreviewOpen(true);
      return;
    }
    setPreviewMode('instant_quote');
    setActiveQuote(null);
    setQuoteError(null);
    setPreviewOpen(true);
    void fetchServerQuote();
  };

  const handleConfirmInstantQuote = async () => {
    if (!activeQuote) return;
    setSubmitting(true);
    const res = await executeTradeQuote({
      quoteId: activeQuote.id,
      amount: activeQuote.fromAmount,
      idempotencyKey: quoteIdempotencyKey || `exec-${activeQuote.id}`,
    });
    setSubmitting(false);
    if (!res.ok) {
      setQuoteError(res.message);
      return;
    }
    setPreviewOpen(false);
    setActiveQuote(null);
    setFeedback({ ok: true, text: res.message });
    if (ticketMode === 'convert') {
      setConvertAmountInput('');
    } else {
      setQuantityInput('');
      setTotalInput('');
    }
  };

  const handleConfirmManualPurchase = async () => {
    if (!currentProfile) {
      setFeedback({ ok: false, text: 'Sign in to create a purchase order.' });
      setPreviewOpen(false);
      return;
    }
    if (!manualPurchaseQuote.valid || !selectedReceivingAddress) {
      setFeedback({
        ok: false,
        text: manualPurchaseQuote.error || 'Select an active payment receiving address.',
      });
      return;
    }
    setSubmitting(true);
    const res = await createManualPurchaseOrder({
      pairSymbol: activePair.symbol,
      orderType: effectiveOrderType === 'limit' ? 'LIMIT' : 'MARKET',
      requestedQuoteAmount: manualPurchaseQuote.requestedQuoteAmount,
      limitPrice: effectiveOrderType === 'limit' ? manualPurchaseQuote.limitPrice : null,
      receivingAddressId: selectedReceivingAddress.id,
    });
    setSubmitting(false);
    setPreviewOpen(false);
    setFeedback({ ok: res.ok, text: res.message });
    if (res.ok && res.order) {
      setQuantityInput('');
      setTotalInput('');
      setActiveManualOrderId(res.order.id);
    }
  };

  return (
    <CustomerLayout title="Trading">
      <div className="space-y-4">
        <MarketPairHeader
          activePair={activePair}
          activeMarket={activeMarket}
          baseAssetMeta={baseAssetMeta}
          quoteAssetMeta={quoteAssetMeta}
          pairs={tradingPairs}
          marketPrices={marketPrices}
          assets={assets}
          watchlist={watchlist}
          isWatchlisted={isWatchlisted(activePair.symbol)}
          providerStatus={marketSettings.providerStatus}
          marketLoading={marketLoading}
          marketFeedIsCached={marketFeedIsCached}
          marketFeedError={marketFeedError}
          onSelectPair={handleSelectPair}
          onToggleWatchlist={toggleWatchlist}
          onRefreshMarket={() => void refreshMarketTickers()}
        />

        {/* Core Terminal Grid: Chart + Order Book + Order Entry */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-12 gap-4 items-start">
          <div className="md:col-span-2 lg:col-span-6">
            <PriceChart
              symbol={activePair.symbol}
              candles={activeMarket.candles}
              currentPrice={activeMarket.price}
              changePct={activeMarket.change24hPct}
              allowIllustrativeFallback={false}
              fallbackReferencePrice={0}
              fallbackChangePct={0}
            />
          </div>

          <div className="md:col-span-1 lg:col-span-3">
            <OrderBook
              symbol={activePair.symbol}
              currentPrice={activeMarket.price}
              onSelectPrice={handleSelectOrderBookPrice}
            />
          </div>

          <div className="md:col-span-1 lg:col-span-3">
            <OrderEntryPanel
              ticketMode={ticketMode}
              buyMethod={buyMethod}
              activePair={activePair}
              enabledAssets={enabledAssets}
              side={side}
              orderType={effectiveOrderType}
              priceInput={priceInput}
              quantityInput={quantityInput}
              totalInput={totalInput}
              bookPriceApplied={bookPriceApplied}
              effectiveMarketPrice={effectiveMarketPrice}
              isAuthenticated={Boolean(currentProfile)}
              accountStatus={currentProfile?.accountStatus ?? 'active'}
              availableUsdt={usdtBalance}
              reservedUsdt={usdtReserved}
              availableBase={baseBalance}
              reservedBase={baseReserved}
              evaluation={evaluation}
              activeReceivingAddresses={activeReceivingAddresses}
              selectedReceivingAddressId={selectedReceivingAddressId}
              manualPurchaseQuote={manualPurchaseQuote}
              convertFromAsset={convertFromAsset}
              convertToAsset={convertToAsset}
              convertAmountInput={convertAmountInput}
              convertAvailableFrom={convertAvailableFrom}
              convertEstimatedRate={convertEstimatedRate}
              convertEstimatedTo={convertEstimatedTo}
              quoteLoading={quoteLoading}
              submitting={submitting}
              feedback={feedback}
              onChangeTicketMode={handleChangeTicketMode}
              onChangeBuyMethod={handleChangeBuyMethod}
              onChangeOrderType={handleChangeOrderType}
              onChangePrice={handleChangePrice}
              onFillMarketPrice={handleFillMarketPrice}
              onResetBookPrice={handleResetBookPrice}
              onChangeQuantity={handleChangeQuantity}
              onChangeTotal={handleChangeTotal}
              onApplyPercentage={handleApplyPercentage}
              onSelectReceivingAddress={setSelectedReceivingAddressId}
              onChangeConvertFromAsset={(sym) => {
                setConvertFromAsset(sym);
                if (sym === convertToAsset) {
                  const fallback = enabledAssets.find((a) => a.symbol !== sym);
                  if (fallback) setConvertToAsset(fallback.symbol);
                }
                setFeedback(null);
              }}
              onChangeConvertToAsset={(sym) => {
                setConvertToAsset(sym);
                setFeedback(null);
              }}
              onSwapConvertAssets={handleSwapConvertAssets}
              onChangeConvertAmount={(val) => {
                setConvertAmountInput(val);
                if (feedback) setFeedback(null);
              }}
              onApplyConvertPercentage={handleApplyConvertPercentage}
              onOpenPreview={handleOpenPreview}
            />
          </div>
        </div>

        {/* Bottom Workspace */}
        <TradeHistoryPanel
          symbol={activePair.symbol}
          showAccountTabs={true}
          userTrades={currentUserTrades}
          userOrders={currentUserOrders}
          userManualOrders={currentUserManualPurchaseOrders}
          userConversions={currentUserConversions}
          isAuthenticated={Boolean(currentProfile)}
          onSelectPrice={handleSelectOrderBookPrice}
          onInspectManualOrder={(order) => setActiveManualOrderId(order.id)}
        />
      </div>

      <OrderPreviewModal
        open={previewOpen}
        mode={previewMode}
        pair={activePair}
        evaluation={evaluation}
        activeQuote={activeQuote}
        quoteError={quoteError}
        quoteLoading={quoteLoading}
        manualPurchaseQuote={manualPurchaseQuote}
        selectedReceivingAddress={selectedReceivingAddress}
        submitting={submitting}
        onRefreshQuote={() => void fetchServerQuote()}
        onConfirmQuote={() => void handleConfirmInstantQuote()}
        onConfirmManualPurchase={() => void handleConfirmManualPurchase()}
        onClose={() => setPreviewOpen(false)}
      />

      <ManualPurchasePaymentModal
        open={Boolean(activeManualOrder)}
        order={activeManualOrder}
        onSubmitPayment={async (input) => await submitManualPurchasePaymentDetails(input)}
        onCancelOrder={async (orderId) =>
          await cancelManualPurchaseOrder(orderId, 'Cancelled by customer prior to payment.')
        }
        onClose={() => setActiveManualOrderId(null)}
      />
    </CustomerLayout>
  );
};
