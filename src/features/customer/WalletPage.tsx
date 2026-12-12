import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  Copy,
  Eye,
  EyeOff,
  ReceiptText,
  ShieldAlert,
} from 'lucide-react';
import { CustomerLayout } from '../../components/layout/CustomerLayout';
import {
  ChangeBadge,
  CoinAvatar,
  DepositStatusLabel,
  EmptyState,
  SearchInput,
  WithdrawalStatusLabel,
} from '../../components/ui/CommonPrimitives';
import { useAppState, type ActionResult } from '../../context/AppStateContext';
import type {
  AccountStatus,
  DepositAddress,
  DepositAddressRequest,
  DepositRecord,
  NetworkConfig,
} from '../../types/domain';
import { getDepositNetworkGuidance } from '../../utils/depositGuidance';
import { previewWithdrawal } from '../../utils/exchangeEngine';
import { filterAndSortWalletAssets } from '../../utils/walletWorkspace';
import { formatQty, formatUsdt, roundAmount } from '../../utils/tradingMath';

export interface WalletDepositTabProps {
  accountStatus: AccountStatus;
  networks: NetworkConfig[];
  depositAddresses: DepositAddress[];
  depositAddressRequests?: DepositAddressRequest[];
  deposits: DepositRecord[];
  initialAsset?: string;
  requestDepositAddress: (payload: {
    assetSymbol: string;
    networkCode: string;
  }) => Promise<ActionResult>;
  submitDeposit: (payload: {
    assetSymbol: string;
    networkCode: string;
    amount: number;
    txHash: string;
  }) => Promise<ActionResult>;
}

export const WalletDepositTab: React.FC<WalletDepositTabProps> = ({
  accountStatus,
  networks,
  depositAddresses,
  depositAddressRequests = [],
  deposits,
  initialAsset,
  requestDepositAddress,
  submitDeposit,
}) => {
  const [depositMethod, setDepositMethod] = useState<'crypto'>('crypto');
  const depositAssets = useMemo(() => {
    const syms = Array.from(new Set(networks.map((n) => n.assetSymbol)));
    return syms.length > 0 ? syms : ['USDT', 'BTC', 'ETH', 'SOL'];
  }, [networks]);

  const resolvedInitialAsset =
    initialAsset && depositAssets.includes(initialAsset)
      ? initialAsset
      : (depositAssets[0] ?? 'USDT');

  const [depAsset, setDepAsset] = useState<string>(resolvedInitialAsset);
  const lastInitialAssetRef = useRef<string | undefined>(initialAsset);

  const depNetworks = useMemo(
    () => networks.filter((n) => n.assetSymbol === depAsset),
    [networks, depAsset]
  );
  const [depNetworkCode, setDepNetworkCode] = useState<string>(depNetworks[0]?.code ?? '');

  useEffect(() => {
    if (
      initialAsset &&
      initialAsset !== lastInitialAssetRef.current &&
      depositAssets.includes(initialAsset)
    ) {
      lastInitialAssetRef.current = initialAsset;
      setDepAsset(initialAsset);
      const match = networks.find((n) => n.assetSymbol === initialAsset);
      setDepNetworkCode(match?.code ?? '');
    }
  }, [initialAsset, depositAssets, networks]);

  useEffect(() => {
    const fallbackCode = depNetworks[0]?.code ?? '';
    if (!depNetworks.some((n) => n.code === depNetworkCode) && depNetworkCode !== fallbackCode) {
      setDepNetworkCode(fallbackCode);
    }
  }, [depNetworks, depNetworkCode]);

  const [depAmountInput, setDepAmountInput] = useState('');
  const [depTxHashInput, setDepTxHashInput] = useState('');
  const [depSubmitting, setDepSubmitting] = useState(false);
  const [depSubmitFeedback, setDepSubmitFeedback] = useState<{ ok: boolean; text: string } | null>(
    null
  );
  const [depLoading, setDepLoading] = useState(false);
  const [depFeedback, setDepFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [copiedField, setCopiedField] = useState<'address' | 'memo' | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const activeDepNetwork =
    depNetworks.find((n) => n.code === depNetworkCode) ?? depNetworks[0];
  const assignedDepositAddress = depositAddresses.find(
    (d) => d.assetSymbol === depAsset && d.networkCode === depNetworkCode
  );
  const matchingRequests = useMemo(
    () =>
      depositAddressRequests
        .filter((r) => r.assetSymbol === depAsset && r.networkCode === depNetworkCode)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [depositAddressRequests, depAsset, depNetworkCode]
  );
  const pendingAddressRequest = matchingRequests.find((r) => r.status === 'PENDING') ?? null;
  const latestAddressRequest = matchingRequests[0] ?? null;
  const guidance = getDepositNetworkGuidance(activeDepNetwork, depAsset, depNetworkCode);

  const handleCopyValue = async (text: string, field: 'address' | 'memo') => {
    setCopyError(null);
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else if (typeof document !== 'undefined') {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', '');
        textarea.className = 'sr-only';
        document.body.appendChild(textarea);
        textarea.select();
        const copied = document.execCommand?.('copy');
        document.body.removeChild(textarea);
        if (!copied) {
          throw new Error('Clipboard copy failed');
        }
      } else {
        throw new Error('Clipboard unavailable');
      }
      setCopiedField(field);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedField(null);
      }, 2000);
    } catch {
      setCopyError('Unable to copy automatically. Please select and copy manually.');
    }
  };

  const handleRequestDepositAddress = async () => {
    setDepLoading(true);
    setDepFeedback(null);
    const res = await requestDepositAddress({
      assetSymbol: depAsset,
      networkCode: depNetworkCode,
    });
    setDepLoading(false);
    setDepFeedback({ ok: res.ok, text: res.message });
  };

  const handleSubmitDepositForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (depSubmitting) return;
    setDepSubmitFeedback(null);
    setDepSubmitting(true);
    try {
      const res = await submitDeposit({
        assetSymbol: depAsset,
        networkCode: depNetworkCode,
        amount: Number(depAmountInput),
        txHash: depTxHashInput,
      });
      setDepSubmitFeedback({ ok: res.ok, text: res.message });
      if (res.ok) {
        setDepAmountInput('');
        setDepTxHashInput('');
      }
    } finally {
      setDepSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Deposit Method Selection Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        <button
          type="button"
          onClick={() => setDepositMethod('crypto')}
          className={`p-4 rounded-2xl border text-left transition-all ${
            depositMethod === 'crypto'
              ? 'bg-[#004AE2]/10 border-[#004AE2] text-[#004AE2] dark:text-[#60A5FA]'
              : 'bg-white dark:bg-[#141518] border-[#E2E4E9] dark:border-[#22242A] text-[#111214] dark:text-white hover:border-[#004AE2]/50'
          }`}
        >
          <div className="flex items-center justify-between mb-2">
            <span className="text-sm font-bold">Crypto</span>
            <span className="px-2 py-0.5 rounded-full bg-[#10C478]/15 text-[#10C478] text-[10px] font-semibold">
              Enabled
            </span>
          </div>
          <p className="text-xs text-[#686D76] dark:text-[#7E828A]">
            Send cryptocurrency to your assigned personal deposit address and submit your Transaction ID for review.
          </p>
        </button>

        {[
          { name: 'Bank Transfer', desc: 'Direct bank account rails are not connected.' },
          { name: 'ACH', desc: 'ACH bank clearing is currently unavailable.' },
          { name: 'Debit Card', desc: 'Card processing rails are currently unavailable.' },
          { name: 'Wire Transfer', desc: 'Bank wire rails are currently unavailable.' },
        ].map((rail) => (
          <div
            key={rail.name}
            className="p-4 rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] text-left opacity-70"
          >
            <div className="flex items-center justify-between mb-2">
              <span className="text-sm font-bold">{rail.name}</span>
              <span className="px-2 py-0.5 rounded bg-[#E8EAEE] dark:bg-[#242528] text-[#686D76] dark:text-[#9CA0A8] text-[10px] font-semibold">
                Unavailable
              </span>
            </div>
            <p className="text-xs text-[#686D76] dark:text-[#7E828A]">{rail.desc}</p>
          </div>
        ))}
      </div>

      <section className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold">Cryptocurrency Deposit</h2>
            <p className="text-xs text-[#686D76] dark:text-[#7E828A] mt-0.5">
              Choose your asset and network below. All deposits are reviewed by our team before your wallet balance is credited.
            </p>
          </div>
          <span className="text-xs font-medium text-[#686D76] dark:text-[#7E828A]">
            Manual Verification
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label htmlFor="dep-asset" className="block text-xs font-medium mb-1.5">
              Asset
            </label>
            <select
              id="dep-asset"
              value={depAsset}
              onChange={(e) => {
                const nextAsset = e.target.value;
                setDepAsset(nextAsset);
                const firstNet = networks.find((n) => n.assetSymbol === nextAsset);
                setDepNetworkCode(firstNet?.code ?? '');
                setDepFeedback(null);
                setDepSubmitFeedback(null);
                setCopiedField(null);
                setCopyError(null);
              }}
              className="w-full h-11 px-3.5 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm"
            >
              {depositAssets.map((sym) => (
                <option key={sym} value={sym}>
                  {sym}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="dep-network" className="block text-xs font-medium mb-1.5">
              Network
            </label>
            <select
              id="dep-network"
              value={depNetworkCode}
              onChange={(e) => {
                setDepNetworkCode(e.target.value);
                setDepFeedback(null);
                setDepSubmitFeedback(null);
                setCopiedField(null);
                setCopyError(null);
              }}
              className="w-full h-11 px-3.5 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm"
            >
              {depNetworks.map((n) => (
                <option key={n.id} value={n.code}>
                  {n.code} — {n.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        {activeDepNetwork && (
          <dl className="grid grid-cols-1 sm:grid-cols-3 gap-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-3.5 text-xs">
            <div>
              <dt className="text-[#686D76] dark:text-[#7E828A]">Required Confirmations</dt>
              <dd className="font-mono-num font-semibold mt-0.5">
                {activeDepNetwork.requiredConfirmations}{' '}
                {activeDepNetwork.requiredConfirmations === 1 ? 'confirmation' : 'confirmations'}
              </dd>
            </div>
            <div>
              <dt className="text-[#686D76] dark:text-[#7E828A]">Minimum Deposit</dt>
              <dd className="font-mono-num font-semibold mt-0.5">
                {activeDepNetwork.minDeposit} {activeDepNetwork.assetSymbol}
              </dd>
            </div>
            <div>
              <dt className="text-[#686D76] dark:text-[#7E828A]">Destination Tag / Memo</dt>
              <dd className="font-semibold mt-0.5">
                {activeDepNetwork.memoRequired ? 'Required' : 'Not Required'}
              </dd>
            </div>
          </dl>
        )}

        {activeDepNetwork && !activeDepNetwork.isDepositEnabled && (
          <p role="status" className="text-xs font-medium text-[#D97706]">
            Deposits for {depAsset} on {guidance.networkLabel} are currently disabled.
          </p>
        )}

        {assignedDepositAddress ? (
          <div className="space-y-4">
            <div className="rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#004AE2]/30 dark:border-[#60A5FA]/30 p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-[#111214] dark:text-white">
                    Your Personal Deposit Address
                  </h3>
                  <p className="text-xs font-medium text-[#004AE2] dark:text-[#60A5FA] mt-0.5">
                    {depAsset} · {guidance.networkLabel}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleCopyValue(assignedDepositAddress.address, 'address')}
                  aria-label="Copy deposit address"
                  className="inline-flex items-center gap-1.5 px-3.5 h-9 rounded-lg bg-[#004AE2] text-white text-xs font-semibold hover:bg-[#003ec0] transition-colors"
                >
                  {copiedField === 'address' ? (
                    <>
                      <Check className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Copy Address</span>
                    </>
                  )}
                </button>
              </div>

              <div className="rounded-lg bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] px-3.5 py-3">
                <p
                  data-testid="personal-deposit-address"
                  className="font-mono-num text-sm sm:text-base font-semibold break-all select-all text-[#111214] dark:text-white"
                >
                  {assignedDepositAddress.address}
                </p>
              </div>

              {assignedDepositAddress.memoOrTag && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] px-3.5 py-2.5 text-xs">
                  <div>
                    <span className="text-[#686D76] dark:text-[#7E828A]">
                      Destination Tag / Memo:{' '}
                    </span>
                    <strong className="font-mono-num text-[#111214] dark:text-white select-all">
                      {assignedDepositAddress.memoOrTag}
                    </strong>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyValue(assignedDepositAddress.memoOrTag!, 'memo')}
                    aria-label="Copy destination tag"
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold hover:opacity-90"
                  >
                    {copiedField === 'memo' ? (
                      <>
                        <Check className="w-3 h-3" aria-hidden="true" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" aria-hidden="true" />
                        <span>Copy Tag</span>
                      </>
                    )}
                  </button>
                </div>
              )}

              {copyError && (
                <p role="status" className="text-xs text-[#F0525E]">
                  {copyError}
                </p>
              )}

              <ul className="space-y-1 text-xs text-[#686D76] dark:text-[#9CA0A8] list-disc pl-4 pt-1">
                <li>{guidance.sendOnlyInstruction}</li>
                <li>{guidance.minimumDepositNote}</li>
                <li>{guidance.memoInstruction}</li>
                <li>{guidance.reviewNotice}</li>
              </ul>
            </div>

            {/* Customer Deposit Submission Form */}
            <form onSubmit={handleSubmitDepositForm} className="space-y-3 pt-2">
              <div>
                <h3 className="text-sm font-semibold">Submit Deposit Details</h3>
                <p className="text-xs text-[#686D76] dark:text-[#7E828A] mt-1">
                  After sending your crypto, open your sending wallet or exchange, find the transaction in your history and copy its Transaction ID (TxID) here.
                </p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="dep-amt" className="block text-xs font-medium mb-1">
                    Amount ({depAsset})
                  </label>
                  <input
                    id="dep-amt"
                    type="number"
                    step="any"
                    min={activeDepNetwork?.minDeposit ?? 1}
                    value={depAmountInput}
                    onChange={(e) => setDepAmountInput(e.target.value)}
                    placeholder="Enter deposit amount"
                    required
                    className="w-full h-10 px-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] font-mono-num text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="dep-tx" className="block text-xs font-medium mb-1">
                    Transaction ID
                  </label>
                  <input
                    id="dep-tx"
                    type="text"
                    value={depTxHashInput}
                    onChange={(e) => setDepTxHashInput(e.target.value)}
                    placeholder="Paste your transaction ID"
                    required
                    className="w-full h-10 px-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] font-mono-num text-xs"
                  />
                </div>
              </div>
              <p className="text-xs text-[#686D76] dark:text-[#7E828A]">
                Deposits are reviewed and verified by our team before your wallet balance is credited.
              </p>
              <button
                type="submit"
                disabled={depSubmitting}
                className="px-5 h-10 rounded-full bg-[#004AE2] text-white text-xs font-semibold hover:bg-[#003ec0] disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {depSubmitting ? 'Submitting...' : 'Submit Deposit'}
              </button>
              {depSubmitFeedback && (
                <p
                  role="status"
                  className={`text-xs font-medium ${
                    depSubmitFeedback.ok ? 'text-[#10C478]' : 'text-[#F0525E]'
                  }`}
                >
                  {depSubmitFeedback.text}
                </p>
              )}
            </form>
          </div>
        ) : (
          <div className="rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-[#111214] dark:text-white">
                Personal Deposit Address Required
              </h3>
              {pendingAddressRequest ? (
                <span
                  data-testid="deposit-address-request-status"
                  className="px-2.5 py-0.5 rounded bg-[#D97706]/15 text-[#D97706] text-[11px] font-semibold uppercase tracking-wide"
                >
                  Pending
                </span>
              ) : latestAddressRequest?.status === 'CANCELLED' ? (
                <span
                  data-testid="deposit-address-request-status"
                  className="px-2.5 py-0.5 rounded bg-[#E8EAEE] dark:bg-[#242528] text-[#686D76] dark:text-[#9CA0A8] text-[11px] font-semibold uppercase tracking-wide"
                >
                  Cancelled
                </span>
              ) : null}
            </div>
            {pendingAddressRequest ? (
              <div className="space-y-2">
                <p role="status" className="text-xs font-medium text-[#10C478]">
                  Your deposit address request has been sent. We’ll notify you when your address is ready.
                </p>
                <p className="text-[11px] text-[#686D76] dark:text-[#7E828A]">
                  Asset &amp; Network: <strong className="text-[#111214] dark:text-white">{depAsset} · {guidance.networkLabel}</strong> · Requested{' '}
                  {new Date(pendingAddressRequest.createdAt).toLocaleString()}
                </p>
              </div>
            ) : latestAddressRequest?.status === 'CANCELLED' ? (
              <div className="space-y-2">
                <p role="status" className="text-xs font-medium text-[#F0525E]">
                  Your previous deposit address request was cancelled{latestAddressRequest.cancelReason ? `: ${latestAddressRequest.cancelReason}` : '.'} You can request a new personal address below.
                </p>
                <p className="text-[11px] text-[#686D76] dark:text-[#7E828A]">
                  Asset &amp; Network: <strong className="text-[#111214] dark:text-white">{depAsset} · {guidance.networkLabel}</strong>
                </p>
              </div>
            ) : (
              <p className="text-xs text-[#686D76] dark:text-[#7E828A] leading-relaxed">
                You need an assigned personal deposit address before sending {depAsset} on{' '}
                {guidance.networkLabel}. Request your deposit address below, or contact support if it
                has not been assigned to your account yet.
              </p>
            )}
            <button
              type="button"
              disabled={
                depLoading ||
                Boolean(pendingAddressRequest) ||
                accountStatus !== 'active' ||
                !activeDepNetwork?.isDepositEnabled
              }
              onClick={handleRequestDepositAddress}
              className="px-6 h-11 rounded-full bg-[#004AE2] text-white text-xs font-semibold hover:bg-[#003ec0] disabled:opacity-45 disabled:cursor-not-allowed"
            >
              {depLoading
                ? 'Requesting...'
                : pendingAddressRequest
                  ? 'Request Pending'
                  : 'Request My Deposit Address'}
            </button>
          </div>
        )}

        {!assignedDepositAddress && depFeedback && (!pendingAddressRequest || !depFeedback.ok) && (
          <p
            role="status"
            className={`text-xs font-medium ${
              depFeedback.ok ? 'text-[#10C478]' : 'text-[#F0525E]'
            }`}
          >
            {depFeedback.text}
          </p>
        )}
      </section>

      {/* Deposit History */}
      <section className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-6 space-y-3">
        <div>
          <h2 className="text-base font-semibold">Deposit Verification History</h2>
          <p className="text-xs text-[#686D76] dark:text-[#7E828A] mt-0.5">
            Submitted deposits are reviewed before your wallet balance is credited.
          </p>
        </div>
        {deposits.length === 0 ? (
          <p className="text-xs text-[#686D76] dark:text-[#7E828A]">
            You haven’t submitted any deposits for verification yet. Your submitted deposits will appear here.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[#686D76] dark:text-[#7E828A] border-b border-[#E2E4E9] dark:border-[#22242A]">
                  <th className="py-2 pr-3 font-medium">Asset / Network</th>
                  <th className="py-2 pr-3 font-medium">Transaction ID</th>
                  <th className="py-2 pr-3 font-medium text-right">Amount</th>
                  <th className="py-2 pr-3 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E4E9] dark:divide-[#1E1F23]">
                {deposits.map((d) => (
                  <tr key={d.id}>
                    <td className="py-2.5 pr-3 font-medium whitespace-nowrap">
                      {d.assetSymbol} ({d.networkCode})
                    </td>
                    <td className="py-2.5 pr-3 font-mono-num truncate max-w-[160px]">
                      {d.txHash}
                    </td>
                    <td className="py-2.5 pr-3 text-right font-mono-num font-semibold">
                      {formatQty(d.amount)}
                    </td>
                    <td className="py-2.5 pr-3">
                      <DepositStatusLabel status={d.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};

export const WalletPage: React.FC<{
  mode?: 'wallets' | 'deposit' | 'withdraw';
}> = ({ mode = 'wallets' }) => {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialTab =
    mode === 'withdraw'
      ? 'withdraw'
      : mode === 'deposit'
        ? 'deposit'
        : searchParams.get('tab') === 'withdraw'
          ? 'withdraw'
          : searchParams.get('tab') === 'deposit'
            ? 'deposit'
            : 'wallets';

  const pageTitle =
    mode === 'deposit' ? 'Deposit' : mode === 'withdraw' ? 'Withdraw' : 'Wallets';

  const {
    currentProfile,
    currentUserBalances,
    currentUserDepositAddresses,
    currentUserDepositAddressRequests,
    currentUserDeposits,
    currentUserWithdrawals,
    networks,
    marketPrices,
    assets,
    hideBalances,
    toggleHideBalances,
    requestDepositAddress,
    submitDeposit,
    requestWithdrawal,
    cancelWithdrawal,
  } = useAppState();

  const [activeTab, setActiveTab] = useState<'wallets' | 'deposit' | 'withdraw'>(initialTab);
  const [assetSearchQuery, setAssetSearchQuery] = useState('');
  const [hideZeroBalances, setHideZeroBalances] = useState(false);
  const [sortField, setSortField] = useState<'symbol' | 'value' | 'change'>('value');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');

  useEffect(() => {
    if (mode === 'withdraw') {
      setActiveTab('withdraw');
    } else if (mode === 'deposit') {
      setActiveTab('deposit');
    } else {
      const tabParam = searchParams.get('tab');
      if (tabParam === 'withdraw' || tabParam === 'deposit' || tabParam === 'wallets') {
        setActiveTab(tabParam);
      }
    }
  }, [mode, searchParams]);

  const switchTab = (tab: 'wallets' | 'deposit' | 'withdraw') => {
    setActiveTab(tab);
    setSearchParams(tab === 'wallets' ? {} : { tab });
  };

  const urlAsset = searchParams.get('asset')?.toUpperCase();

  // Withdrawal state
  const withdrawalAssets = useMemo(() => {
    const syms = Array.from(new Set(networks.map((n) => n.assetSymbol)));
    return syms.length > 0 ? syms : ['USDT', 'BTC', 'ETH', 'SOL'];
  }, [networks]);
  const initialWdAsset =
    urlAsset && withdrawalAssets.includes(urlAsset) ? urlAsset : (withdrawalAssets[0] ?? 'USDT');
  const [wdAsset, setWdAsset] = useState<string>(initialWdAsset);
  useEffect(() => {
    if (urlAsset && withdrawalAssets.includes(urlAsset)) {
      setWdAsset(urlAsset);
    }
  }, [urlAsset, withdrawalAssets]);

  const wdNetworks = useMemo(
    () => networks.filter((n) => n.assetSymbol === wdAsset),
    [networks, wdAsset]
  );
  const [wdNetworkCode, setWdNetworkCode] = useState<string>(wdNetworks[0]?.code ?? 'TRC-20');
  useEffect(() => {
    if (!wdNetworks.some((n) => n.code === wdNetworkCode)) {
      setWdNetworkCode(wdNetworks[0]?.code ?? '');
    }
  }, [wdNetworks, wdNetworkCode]);

  const [wdDestinationAddress, setWdDestinationAddress] = useState('');
  const [wdMemoOrTag, setWdMemoOrTag] = useState('');
  const [wdGrossAmount, setWdGrossAmount] = useState('');
  const [wdTwoFactorCode, setWdTwoFactorCode] = useState('');
  const [wdCurrentPassword, setWdCurrentPassword] = useState('');
  const [wdSubmitting, setWdSubmitting] = useState(false);
  const [wdCancellingId, setWdCancellingId] = useState<string | null>(null);
  const [wdFeedback, setWdFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const walletRows = useMemo(
    () =>
      filterAndSortWalletAssets({
        balances: currentUserBalances,
        assets,
        marketPrices,
        searchQuery: assetSearchQuery,
        hideZeroBalances,
        sortField,
        sortDirection,
      }),
    [currentUserBalances, assets, marketPrices, assetSearchQuery, hideZeroBalances, sortField, sortDirection]
  );

  const totalUsdtValuation = useMemo(
    () => walletRows.reduce((sum, r) => sum + r.valueUsdt, 0),
    [walletRows]
  );
  const totalAvailableUsdt = useMemo(
    () =>
      currentUserBalances.reduce((sum, b) => {
        const isUsdt = b.assetSymbol === 'USDT';
        const mkt = marketPrices.find((m) => m.symbol === `${b.assetSymbol}/USDT`);
        const px = isUsdt ? 1 : mkt?.price ?? 0;
        return sum + b.available * px;
      }, 0),
    [currentUserBalances, marketPrices]
  );
  const totalReservedUsdt = useMemo(
    () =>
      currentUserBalances.reduce((sum, b) => {
        const isUsdt = b.assetSymbol === 'USDT';
        const mkt = marketPrices.find((m) => m.symbol === `${b.assetSymbol}/USDT`);
        const px = isUsdt ? 1 : mkt?.price ?? 0;
        return sum + b.reserved * px;
      }, 0),
    [currentUserBalances, marketPrices]
  );

  const activeWdNetwork =
    wdNetworks.find((n) => n.code === wdNetworkCode) ?? wdNetworks[0];
  const wdBalanceRow = currentUserBalances.find((b) => b.assetSymbol === wdAsset);
  const wdAvailable = wdBalanceRow?.available ?? 0;
  const wdReserved = wdBalanceRow?.reserved ?? 0;
  const wdMarket = marketPrices.find((m) => m.symbol === `${wdAsset}/USDT`);
  const wdQuotePreview = previewWithdrawal({
    accountStatus: currentProfile?.accountStatus ?? 'active',
    kycStatus: currentProfile?.kycStatus ?? 'not_submitted',
    twoFactorEnabled: Boolean(currentProfile?.twoFactorEnabled),
    twoFactorCode: wdTwoFactorCode,
    currentPassword: wdCurrentPassword,
    network: activeWdNetwork,
    destinationAddress: wdDestinationAddress,
    memoOrTag: wdMemoOrTag,
    grossAmount: Number(wdGrossAmount),
    availableBalance: wdAvailable,
    estimatedUsdtPrice: wdAsset === 'USDT' ? 1 : (wdMarket?.price ?? 0),
  });

  if (!currentProfile) {
    return (
      <CustomerLayout
        title={pageTitle}
        subtitle="Authenticate to inspect custody vaults and segregated account balances"
      >
        <EmptyState
          title={`Sign in to access ${pageTitle}`}
          description="Deposit addresses and wallet management require an authenticated account."
          action={
            <div className="flex flex-wrap items-center justify-center gap-3">
              <Link
                to="/login"
                className="inline-flex px-5 py-2.5 rounded-lg bg-[#004AE2] text-white text-sm font-semibold hover:bg-[#003ec0]"
              >
                Sign in
              </Link>
              <Link
                to="/overview"
                className="inline-flex px-5 py-2.5 rounded-lg bg-[#E8EAEE] dark:bg-[#242528] text-sm font-medium"
              >
                Back to Overview
              </Link>
            </div>
          }
        />
      </CustomerLayout>
    );
  }

  const handleSubmitWithdrawal = async (e: React.FormEvent) => {
    e.preventDefault();
    setWdFeedback(null);
    setWdSubmitting(true);
    const res = await requestWithdrawal({
      assetSymbol: wdAsset,
      networkCode: wdNetworkCode,
      destinationAddress: wdDestinationAddress,
      memoOrTag: wdMemoOrTag.trim() || undefined,
      grossAmount: Number(wdGrossAmount),
      twoFactorCode: currentProfile.twoFactorEnabled ? wdTwoFactorCode : undefined,
      currentPassword: !currentProfile.twoFactorEnabled ? wdCurrentPassword : undefined,
    });
    setWdSubmitting(false);
    setWdFeedback({ ok: res.ok, text: res.message });
    if (res.ok) {
      setWdDestinationAddress('');
      setWdMemoOrTag('');
      setWdGrossAmount('');
      setWdTwoFactorCode('');
      setWdCurrentPassword('');
    }
  };

  const handleCancelWithdrawal = async (withdrawalId: string) => {
    setWdCancellingId(withdrawalId);
    setWdFeedback(null);
    const res = await cancelWithdrawal(withdrawalId);
    setWdCancellingId(null);
    setWdFeedback({ ok: res.ok, text: res.message });
  };

  return (
    <CustomerLayout title={pageTitle}>
      <div className="space-y-6">
        {/* Top Valuation Banner & Mode Tabs */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-center">
          <div className="lg:col-span-7 rounded-2xl bg-[#004AE2] text-white p-6 shadow-md">
            <div className="flex items-center justify-between">
              <span className="text-sm text-blue-100 font-medium">Total Wallet Valuation</span>
              <button
                type="button"
                onClick={toggleHideBalances}
                aria-label={hideBalances ? 'Show balances' : 'Hide balances'}
                className="p-1.5 rounded-full hover:bg-white/15 transition-colors"
              >
                {hideBalances ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
              </button>
            </div>
            <p className="mt-3 text-3xl sm:text-4xl font-bold font-mono-num">
              {hideBalances ? '•••••• USDT' : `${formatUsdt(totalUsdtValuation)} USDT`}
            </p>
            <div className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-xs text-blue-100/90 font-mono-num">
              <span>
                Available: {hideBalances ? '••••' : formatUsdt(totalAvailableUsdt)} USDT
              </span>
              <span>
                Reserved: {hideBalances ? '••••' : formatUsdt(totalReservedUsdt)} USDT
              </span>
              <span>
                Assets: {walletRows.filter((r) => r.hasBalance).length} held ({walletRows.length} total)
              </span>
            </div>
          </div>

          <div className="lg:col-span-5 flex flex-col sm:flex-row gap-3">
            <button
              type="button"
              onClick={() => switchTab('wallets')}
              className={`flex-1 h-14 rounded-2xl text-sm font-semibold flex items-center justify-center gap-2 transition-colors border ${
                activeTab === 'wallets'
                  ? 'bg-white dark:bg-[#1C1E24] border-[#004AE2] text-[#004AE2] dark:text-[#60A5FA]'
                  : 'bg-white dark:bg-[#141518] border-[#E2E4E9] dark:border-[#22242A] text-[#111214] dark:text-white'
              }`}
            >
              <ReceiptText className="w-4 h-4" />
              <span>Asset Wallets</span>
            </button>
            <button
              type="button"
              onClick={() => switchTab('deposit')}
              className={`flex-1 h-14 rounded-2xl text-sm font-semibold flex items-center justify-center gap-2 transition-colors border ${
                activeTab === 'deposit'
                  ? 'bg-white dark:bg-[#1C1E24] border-[#004AE2] text-[#004AE2] dark:text-[#60A5FA]'
                  : 'bg-white dark:bg-[#141518] border-[#E2E4E9] dark:border-[#22242A] text-[#111214] dark:text-white'
              }`}
            >
              <ArrowDownToLine className="w-4 h-4" />
              <span>Deposit</span>
            </button>
            <button
              type="button"
              onClick={() => switchTab('withdraw')}
              className={`flex-1 h-14 rounded-2xl text-sm font-semibold flex items-center justify-center gap-2 transition-colors border ${
                activeTab === 'withdraw'
                  ? 'bg-white dark:bg-[#1C1E24] border-[#004AE2] text-[#004AE2] dark:text-[#60A5FA]'
                  : 'bg-white dark:bg-[#141518] border-[#E2E4E9] dark:border-[#22242A] text-[#111214] dark:text-white'
              }`}
            >
              <ArrowUpFromLine className="w-4 h-4" />
              <span>Withdraw</span>
            </button>
          </div>
        </div>

        {/* Tab 1: Asset Wallets Overview */}
        {activeTab === 'wallets' && (
          <div className="space-y-4">
            <div className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="w-full sm:w-80">
                  <SearchInput
                    value={assetSearchQuery}
                    onChange={setAssetSearchQuery}
                    placeholder="Search asset symbol or name..."
                    ariaLabel="Search assets"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex items-center gap-2 text-xs font-medium cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={hideZeroBalances}
                      onChange={(e) => setHideZeroBalances(e.target.checked)}
                      className="rounded border-[#D4D7DF] dark:border-[#2B2C32] text-[#004AE2] focus:ring-[#004AE2]"
                    />
                    <span>Hide zero balances</span>
                  </label>

                  <select
                    value={`${sortField}-${sortDirection}`}
                    onChange={(e) => {
                      const [f, d] = e.target.value.split('-') as [
                        'symbol' | 'value' | 'change',
                        'asc' | 'desc'
                      ];
                      setSortField(f);
                      setSortDirection(d);
                    }}
                    className="px-3 py-2 rounded-lg bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold focus:outline-none"
                    aria-label="Sort assets"
                  >
                    <option value="value-desc">Highest Valuation</option>
                    <option value="value-asc">Lowest Valuation</option>
                    <option value="symbol-asc">Symbol (A-Z)</option>
                    <option value="change-desc">Top 24H Gainers</option>
                  </select>
                </div>
              </div>

              {/* Asset Table / Cards */}
              <div className="overflow-x-auto">
                <table className="w-full text-xs sm:text-sm">
                  <thead>
                    <tr className="border-b border-[#E2E4E9] dark:border-[#22242A] text-left text-xs text-[#686D76] dark:text-[#7E828A]">
                      <th className="py-3 px-3 font-medium">Asset</th>
                      <th className="py-3 px-3 font-medium text-right">Available</th>
                      <th className="py-3 px-3 font-medium text-right">Reserved</th>
                      <th className="py-3 px-3 font-medium text-right">Total Balance</th>
                      <th className="py-3 px-3 font-medium text-right">Est. Value (USDT)</th>
                      <th className="py-3 px-3 font-medium text-right">24H Change</th>
                      <th className="py-3 px-3 font-medium text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E2E4E9] dark:divide-[#1E1F23]">
                    {walletRows.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="py-12 text-center text-xs text-[#686D76] dark:text-[#7E828A]">
                          No assets match your search filter.
                        </td>
                      </tr>
                    ) : (
                      walletRows.map((r) => {
                        const pairSymbol = `${r.symbol}/USDT`;
                        return (
                          <tr key={r.symbol} className="hover:bg-[#F4F5F7] dark:hover:bg-[#1A1B20] transition-colors">
                            <td className="py-3.5 px-3">
                              <Link
                                to={`/wallets/${encodeURIComponent(r.symbol)}`}
                                className="flex items-center gap-3 group"
                              >
                                <CoinAvatar symbol={r.symbol} color={r.badgeColor} size="sm" />
                                <div>
                                  <p className="font-semibold group-hover:text-[#004AE2] dark:group-hover:text-[#60A5FA]">
                                    {r.symbol}
                                  </p>
                                  <p className="text-[11px] text-[#686D76] dark:text-[#7E828A]">
                                    {r.name}
                                  </p>
                                </div>
                              </Link>
                            </td>
                            <td className="py-3.5 px-3 text-right font-mono-num font-semibold">
                              {hideBalances ? '••••' : formatQty(r.available)}
                            </td>
                            <td className="py-3.5 px-3 text-right font-mono-num text-[#686D76] dark:text-[#7E828A]">
                              {hideBalances ? '••••' : formatQty(r.reserved)}
                            </td>
                            <td className="py-3.5 px-3 text-right font-mono-num font-semibold">
                              {hideBalances ? '••••' : formatQty(r.total)}
                            </td>
                            <td className="py-3.5 px-3 text-right font-mono-num font-semibold">
                              {hideBalances ? '••••' : `${formatUsdt(r.valueUsdt)}`}
                            </td>
                            <td className="py-3.5 px-3 text-right font-mono-num">
                              {r.symbol === 'USDT' ? (
                                <span className="text-[#686D76] dark:text-[#7E828A]">0.00%</span>
                              ) : (
                                <ChangeBadge
                                  changePct={r.change24hPct}
                                  variant="text"
                                  unavailable={r.isReferencePrice && r.priceUsdt <= 0}
                                />
                              )}
                            </td>
                            <td className="py-3.5 px-3 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5">
                                <Link
                                  to={`/deposit?asset=${encodeURIComponent(r.symbol)}`}
                                  className="px-2.5 py-1 rounded bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold hover:opacity-90"
                                >
                                  Deposit
                                </Link>
                                <Link
                                  to={`/withdraw?asset=${encodeURIComponent(r.symbol)}`}
                                  className="px-2.5 py-1 rounded bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold hover:opacity-90"
                                >
                                  Withdraw
                                </Link>
                                {r.symbol !== 'USDT' && (
                                  <Link
                                    to={`/trade?pair=${encodeURIComponent(pairSymbol)}`}
                                    className="px-2.5 py-1 rounded bg-[#004AE2] text-white text-xs font-semibold hover:bg-[#003ec0]"
                                  >
                                    Trade
                                  </Link>
                                )}
                                <Link
                                  to={`/wallets/${encodeURIComponent(r.symbol)}`}
                                  className="px-2.5 py-1 rounded bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold hover:opacity-90"
                                >
                                  Details
                                </Link>
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Quick Record Navigation */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-4 flex items-center justify-between">
                <div>
                  <p className="text-xs text-[#686D76] dark:text-[#7E828A]">Deposit History</p>
                  <p className="text-lg font-bold font-mono-num mt-1">{currentUserDeposits.length}</p>
                </div>
                <button
                  type="button"
                  onClick={() => switchTab('deposit')}
                  className="px-3 py-2 rounded-xl bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold"
                >
                  View Deposits
                </button>
              </div>
              <div className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-4 flex items-center justify-between">
                <div>
                  <p className="text-xs text-[#686D76] dark:text-[#7E828A]">Withdrawal Requests</p>
                  <p className="text-lg font-bold font-mono-num mt-1">{currentUserWithdrawals.length}</p>
                </div>
                <button
                  type="button"
                  onClick={() => switchTab('withdraw')}
                  className="px-3 py-2 rounded-xl bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold"
                >
                  View Withdrawals
                </button>
              </div>
              <div className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-4 flex items-center justify-between">
                <div>
                  <p className="text-xs text-[#686D76] dark:text-[#7E828A]">Immutable Ledger</p>
                  <p className="text-lg font-bold font-mono-num mt-1">Audited</p>
                </div>
                <Link
                  to="/transactions"
                  className="px-3 py-2 rounded-xl bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold"
                >
                  Audit Trail
                </Link>
              </div>
            </div>
          </div>
        )}

        {/* Tab 2: Deposit Experience */}
        {activeTab === 'deposit' && (
          <WalletDepositTab
            accountStatus={currentProfile.accountStatus}
            networks={networks}
            depositAddresses={currentUserDepositAddresses}
            depositAddressRequests={currentUserDepositAddressRequests}
            deposits={currentUserDeposits}
            initialAsset={urlAsset}
            requestDepositAddress={requestDepositAddress}
            submitDeposit={submitDeposit}
          />
        )}

        {/* Tab 3: Withdrawal Request & Operations Review */}
        {activeTab === 'withdraw' && (
          <div className="space-y-6">
            <section className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-semibold">Cryptocurrency Withdrawal Request</h2>
                  <p className="text-xs text-[#686D76] dark:text-[#7E828A] mt-0.5">
                    Valid withdrawals are verified against your security controls, available balance, and platform liquidity and processed automatically.
                  </p>
                </div>
                <span className="text-xs font-mono-num text-[#686D76] dark:text-[#7E828A]">
                  Avail: {formatQty(wdAvailable)} {wdAsset} · Reserved: {formatQty(wdReserved)} {wdAsset}
                </span>
              </div>

              {currentProfile.kycStatus !== 'approved' && (
                <div
                  role="alert"
                  className="p-4 rounded-xl bg-[#FEF3C7]/40 dark:bg-[#D97706]/15 border border-[#D97706]/40 flex items-start gap-3"
                >
                  <ShieldAlert className="w-5 h-5 text-[#D97706] shrink-0 mt-0.5" />
                  <div className="space-y-1.5 text-xs">
                    <p className="font-semibold text-[#111214] dark:text-[#F4F5F7]">
                      KYC Verification Required Before Withdrawal Submission
                    </p>
                    <p className="text-[#686D76] dark:text-[#9CA0A8]">
                      Approved KYC verification is required (current status:{' '}
                      <span className="font-semibold capitalize">{currentProfile.kycStatus.replace('_', ' ')}</span>).{' '}
                      <Link to="/kyc" className="font-semibold text-[#004AE2] dark:text-[#60A5FA] hover:underline">
                        Complete KYC &rarr;
                      </Link>
                    </p>
                  </div>
                </div>
              )}

              <form onSubmit={handleSubmitWithdrawal} className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="wd-asset" className="block text-xs font-medium mb-1.5">
                      Asset
                    </label>
                    <select
                      id="wd-asset"
                      value={wdAsset}
                      onChange={(e) => {
                        setWdAsset(e.target.value);
                        setWdFeedback(null);
                      }}
                      className="w-full h-11 px-3.5 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm"
                    >
                      {withdrawalAssets.map((sym) => (
                        <option key={sym} value={sym}>
                          {sym}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label htmlFor="wd-network" className="block text-xs font-medium mb-1.5">
                      Network
                    </label>
                    <select
                      id="wd-network"
                      value={wdNetworkCode}
                      onChange={(e) => {
                        setWdNetworkCode(e.target.value);
                        setWdFeedback(null);
                      }}
                      className="w-full h-11 px-3.5 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm"
                    >
                      {wdNetworks.map((n) => (
                        <option key={n.id} value={n.code}>
                          {n.code} — {n.name} {!n.isWithdrawalEnabled ? '(Disabled)' : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {activeWdNetwork && (
                  <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-3.5 text-xs">
                    <div>
                      <dt className="text-[#686D76] dark:text-[#7E828A]">Minimum</dt>
                      <dd className="font-mono-num font-semibold mt-0.5">
                        {activeWdNetwork.minWithdrawal} {activeWdNetwork.assetSymbol}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[#686D76] dark:text-[#7E828A]">Network Fee</dt>
                      <dd className="font-mono-num font-semibold mt-0.5">
                        {activeWdNetwork.networkFee} {activeWdNetwork.assetSymbol}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[#686D76] dark:text-[#7E828A]">Platform Fee</dt>
                      <dd className="font-mono-num font-semibold mt-0.5">
                        {activeWdNetwork.platformFee} {activeWdNetwork.assetSymbol}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[#686D76] dark:text-[#7E828A]">Memo / Tag</dt>
                      <dd className="font-semibold mt-0.5">
                        {activeWdNetwork.memoRequired ? 'Required' : 'Optional'}
                      </dd>
                    </div>
                  </dl>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="wd-dest" className="block text-xs font-medium mb-1.5">
                      Destination Address
                    </label>
                    <input
                      id="wd-dest"
                      type="text"
                      value={wdDestinationAddress}
                      onChange={(e) => setWdDestinationAddress(e.target.value)}
                      placeholder={`Enter ${wdNetworkCode} destination address`}
                      required
                      className="w-full h-11 px-3.5 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] font-mono-num text-xs focus:outline-none focus:border-[#004AE2]"
                    />
                  </div>
                  <div>
                    <label htmlFor="wd-memo" className="block text-xs font-medium mb-1.5">
                      Destination Tag / Memo {activeWdNetwork?.memoRequired ? '(Required)' : '(Optional)'}
                    </label>
                    <input
                      id="wd-memo"
                      type="text"
                      value={wdMemoOrTag}
                      onChange={(e) => setWdMemoOrTag(e.target.value)}
                      required={Boolean(activeWdNetwork?.memoRequired)}
                      placeholder={activeWdNetwork?.memoRequired ? 'Required memo or tag' : 'Optional memo'}
                      className="w-full h-11 px-3.5 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] font-mono-num text-xs focus:outline-none focus:border-[#004AE2]"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label htmlFor="wd-amount" className="text-xs font-medium">
                        Withdrawal Gross Amount ({wdAsset})
                      </label>
                      <button
                        type="button"
                        disabled={wdAvailable <= 0}
                        onClick={() => setWdGrossAmount(String(wdAvailable))}
                        className="text-[11px] font-semibold text-[#004AE2] dark:text-[#60A5FA] hover:underline disabled:opacity-45"
                      >
                        Max ({formatQty(wdAvailable)})
                      </button>
                    </div>
                    <input
                      id="wd-amount"
                      type="number"
                      step="any"
                      min="0"
                      value={wdGrossAmount}
                      onChange={(e) => setWdGrossAmount(e.target.value)}
                      placeholder="0.00"
                      required
                      className="w-full h-11 px-3.5 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] font-mono-num text-sm focus:outline-none focus:border-[#004AE2]"
                    />
                  </div>

                  {currentProfile.twoFactorEnabled ? (
                    <div>
                      <label htmlFor="wd-2fa" className="block text-xs font-medium mb-1.5">
                        Authenticator 2FA Code (6 digits)
                      </label>
                      <input
                        id="wd-2fa"
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        value={wdTwoFactorCode}
                        onChange={(e) =>
                          setWdTwoFactorCode(e.target.value.replace(/\D/g, '').slice(0, 6))
                        }
                        placeholder="000000"
                        required
                        className="w-full h-11 px-3.5 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] font-mono-num text-sm focus:outline-none focus:border-[#004AE2]"
                      />
                    </div>
                  ) : (
                    <div>
                      <label htmlFor="wd-pwd" className="block text-xs font-medium mb-1.5">
                        Account Password Confirmation
                      </label>
                      <input
                        id="wd-pwd"
                        type="password"
                        value={wdCurrentPassword}
                        onChange={(e) => setWdCurrentPassword(e.target.value)}
                        placeholder="Enter account password"
                        required
                        className="w-full h-11 px-3.5 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm focus:outline-none focus:border-[#004AE2]"
                      />
                      <p className="mt-1 text-[11px] text-[#686D76] dark:text-[#7E828A]">
                        Authenticator 2FA is optional. You can confirm withdrawals with your account password.{' '}
                        <Link to="/settings" className="text-[#004AE2] dark:text-[#60A5FA] hover:underline">
                          Optional 2FA setup &rarr;
                        </Link>
                      </p>
                    </div>
                  )}
                </div>

                {/* Net Payout Summary */}
                <dl className="rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-4 space-y-1.5 text-xs">
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#686D76] dark:text-[#7E828A]">Total Fee (Network + Platform)</dt>
                    <dd className="font-mono-num font-semibold">
                      {formatQty(
                        (activeWdNetwork?.networkFee ?? 0) + (activeWdNetwork?.platformFee ?? 0)
                      )}{' '}
                      {wdAsset}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#686D76] dark:text-[#7E828A]">Net Amount</dt>
                    <dd className="font-mono-num font-semibold text-[#10C478]">
                      {wdQuotePreview.valid
                        ? `${formatQty(wdQuotePreview.netReceived)} ${wdAsset}`
                        : Number(wdGrossAmount) > 0
                          ? `${formatQty(
                              Math.max(
                                0,
                                Number(wdGrossAmount) -
                                  ((activeWdNetwork?.networkFee ?? 0) +
                                    (activeWdNetwork?.platformFee ?? 0))
                              )
                            )} ${wdAsset}`
                          : '—'}
                    </dd>
                  </div>
                </dl>

                {wdFeedback &&
                  (wdFeedback.ok ? (
                    <div
                      role="status"
                      className="rounded-xl border border-[#10C478]/40 bg-[#10C478]/10 p-4 text-xs font-medium text-[#111214] dark:text-[#F4F5F7] whitespace-pre-line leading-relaxed"
                    >
                      {wdFeedback.text}
                    </div>
                  ) : (
                    <p role="status" className="text-xs font-medium text-[#F0525E]">
                      {wdFeedback.text}
                    </p>
                  ))}

                <button
                  type="submit"
                  disabled={
                    wdSubmitting ||
                    currentProfile.accountStatus !== 'active' ||
                    currentProfile.kycStatus !== 'approved' ||
                    !activeWdNetwork?.isWithdrawalEnabled
                  }
                  className="w-full sm:w-auto px-6 h-11 rounded-full bg-[#004AE2] text-white text-xs font-semibold hover:bg-[#003ec0] disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  {wdSubmitting ? 'Processing Withdrawal...' : 'Submit Withdrawal'}
                </button>
              </form>
            </section>

            {/* Withdrawal History */}
            <section className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-6 space-y-3">
              <h2 className="text-base font-semibold">Withdrawal History</h2>
              {currentUserWithdrawals.length === 0 ? (
                <p className="text-xs text-[#686D76] dark:text-[#7E828A]">
                  No withdrawal requests submitted.
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-left text-[#686D76] dark:text-[#7E828A] border-b border-[#E2E4E9] dark:border-[#22242A]">
                        <th className="py-2 pr-3 font-medium">Asset / Network</th>
                        <th className="py-2 pr-3 font-medium">Destination</th>
                        <th className="py-2 pr-3 font-medium text-right">Gross</th>
                        <th className="py-2 pr-3 font-medium text-right">Fees</th>
                        <th className="py-2 pr-3 font-medium text-right">Net Amount</th>
                        <th className="py-2 pr-3 font-medium">Status</th>
                        <th className="py-2 pr-3 font-medium">Details</th>
                        <th className="py-2 font-medium text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E2E4E9] dark:divide-[#1E1F23]">
                      {currentUserWithdrawals.map((w) => {
                        const canCancel =
                          w.status === 'REQUESTED' ||
                          w.status === 'RISK_REVIEW' ||
                          w.status === 'PENDING_ADMIN_APPROVAL';
                        const totalFees = roundAmount(w.networkFee + w.platformFee, 8);
                        return (
                          <tr key={w.id}>
                            <td className="py-2.5 pr-3 font-medium whitespace-nowrap">
                              {w.assetSymbol} ({w.networkCode})
                            </td>
                            <td className="py-2.5 pr-3 font-mono-num truncate max-w-[160px]">
                              {w.destinationAddress}
                            </td>
                            <td className="py-2.5 pr-3 text-right font-mono-num">
                              {formatQty(w.grossAmount)}
                            </td>
                            <td className="py-2.5 pr-3 text-right font-mono-num text-[#686D76] dark:text-[#9CA0A8]">
                              {formatQty(totalFees)}
                            </td>
                            <td className="py-2.5 pr-3 text-right font-mono-num font-semibold">
                              {formatQty(w.netAmount)}
                            </td>
                            <td className="py-2.5 pr-3">
                              <WithdrawalStatusLabel status={w.status} />
                            </td>
                            <td className="py-2.5 pr-3 text-[#686D76] dark:text-[#9CA0A8] max-w-[200px] truncate">
                              {w.rejectionReason ||
                                w.failureReason ||
                                (w.status === 'COMPLETED'
                                  ? w.txHash || 'Processed internally'
                                  : w.status === 'APPROVED'
                                    ? 'Approved (legacy)'
                                    : w.txHash || 'Pending')}
                            </td>
                            <td className="py-2.5 text-right whitespace-nowrap">
                              {canCancel && (
                                <button
                                  type="button"
                                  disabled={wdCancellingId === w.id}
                                  onClick={() => void handleCancelWithdrawal(w.id)}
                                  className="px-2.5 py-1 rounded bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold hover:opacity-90 disabled:opacity-45"
                                >
                                  {wdCancellingId === w.id ? 'Cancelling...' : 'Cancel'}
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </CustomerLayout>
  );
};
