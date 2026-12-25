import React, { useMemo, useState } from 'react';
import { AdminLayout } from '../../components/layout/AdminLayout';
import {
  ConfirmDialog,
  EmptyState,
  WithdrawalStatusLabel,
} from '../../components/ui/CommonPrimitives';
import { useAppState } from '../../context/AppStateContext';
import type { WithdrawalRequest } from '../../types/domain';
import { formatQty } from '../../utils/tradingMath';

export const AdminWithdrawalsPage: React.FC = () => {
  const {
    withdrawals,
    profiles,
    reviewWithdrawal,
    refundFailedWithdrawal,
  } = useAppState();

  const [tab, setTab] = useState<'history' | 'queue'>('history');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busyWithdrawalId, setBusyWithdrawalId] = useState<string | null>(null);
  const [confirmApproveWithdrawal, setConfirmApproveWithdrawal] =
    useState<WithdrawalRequest | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const profileMap = useMemo(() => new Map(profiles.map((p) => [p.id, p])), [profiles]);

  const activeQueue = useMemo(
    () =>
      withdrawals.filter(
        (w) =>
          w.status === 'REQUESTED' ||
          w.status === 'RISK_REVIEW' ||
          w.status === 'PENDING_ADMIN_APPROVAL' ||
          w.status === 'APPROVED' ||
          w.status === 'PROCESSING' ||
          w.status === 'BROADCAST' ||
          w.status === 'CONFIRMING' ||
          w.status === 'FAILED'
      ),
    [withdrawals]
  );

  const terminalHistory = useMemo(
    () =>
      withdrawals.filter(
        (w) =>
          w.status === 'COMPLETED' ||
          w.status === 'REJECTED' ||
          w.status === 'CANCELLED' ||
          w.status === 'REFUNDED'
      ),
    [withdrawals]
  );

  return (
    <AdminLayout title="Withdrawal Records">
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setTab('history')}
              className={`px-4 py-2 rounded-full text-xs font-semibold ${
                tab === 'history'
                  ? 'bg-[#004AE2] text-white'
                  : 'bg-[#E8EAEE] dark:bg-[#242528] text-[#686D76] dark:text-[#9CA0A8]'
              }`}
            >
              Processed &amp; Historical ({terminalHistory.length})
            </button>
            {activeQueue.length > 0 && (
              <button
                type="button"
                onClick={() => setTab('queue')}
                className={`px-4 py-2 rounded-full text-xs font-semibold ${
                  tab === 'queue'
                    ? 'bg-[#004AE2] text-white'
                    : 'bg-[#E8EAEE] dark:bg-[#242528] text-[#686D76] dark:text-[#9CA0A8]'
                }`}
              >
                Legacy Pending Records ({activeQueue.length})
              </button>
            )}
          </div>

          {feedback && (
            <p
              role="status"
              className={`text-xs font-medium ${feedback.ok ? 'text-[#10C478]' : 'text-[#F0525E]'}`}
            >
              {feedback.text}
            </p>
          )}
        </div>

        {tab === 'queue' ? (
          activeQueue.length === 0 ? (
            <EmptyState
              title="No legacy pending withdrawals"
              description="Customer withdrawals are processed automatically against available customer balance and company inventory."
            />
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {activeQueue.map((w) => {
                const customer = profileMap.get(w.userId);
                return (
                  <div
                    key={w.id}
                    className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-5 space-y-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <p className="text-sm font-bold">{customer?.fullName ?? 'Customer'}</p>
                        <p className="text-xs text-[#686D76] dark:text-[#7E828A]">
                          {customer?.email} ·{' '}
                          <span className="font-mono-num">ID {customer?.publicUserId}</span>
                        </p>
                      </div>
                      <div className="text-right">
                        <p className="text-base font-bold font-mono-num">
                          {formatQty(w.grossAmount)} {w.assetSymbol}
                        </p>
                        <WithdrawalStatusLabel status={w.status} />
                      </div>
                    </div>

                    <dl className="grid grid-cols-2 gap-3 text-xs rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] p-3">
                      <div>
                        <dt className="text-[#686D76] dark:text-[#7E828A]">Network</dt>
                        <dd className="font-medium mt-0.5">{w.networkCode}</dd>
                      </div>
                      <div>
                        <dt className="text-[#686D76] dark:text-[#7E828A]">Net Amount</dt>
                        <dd className="font-mono-num font-semibold mt-0.5">
                          {formatQty(w.netAmount)} {w.assetSymbol}
                        </dd>
                      </div>
                      <div className="col-span-2">
                        <dt className="text-[#686D76] dark:text-[#7E828A]">Destination</dt>
                        <dd className="font-mono-num break-all mt-0.5">
                          {w.destinationAddress}
                          {w.memoOrTag ? ` (Tag: ${w.memoOrTag})` : ''}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[#686D76] dark:text-[#7E828A]">Risk Level</dt>
                        <dd
                          className={`font-semibold uppercase mt-0.5 ${
                            w.riskLevel === 'high'
                              ? 'text-[#F0525E]'
                              : w.riskLevel === 'medium'
                                ? 'text-[#D97706]'
                                : 'text-[#10C478]'
                          }`}
                        >
                          {w.riskLevel}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[#686D76] dark:text-[#7E828A]">Security Verification</dt>
                        <dd
                          className={`font-semibold mt-0.5 ${
                            w.twoFactorVerified ? 'text-[#10C478]' : 'text-[#D97706]'
                          }`}
                        >
                          {w.twoFactorVerified ? '2FA Verified' : 'Password only (2FA not verified)'}
                        </dd>
                      </div>
                    </dl>

                    {w.approvals.length > 0 && (
                      <div className="rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] p-3 space-y-2 text-xs">
                        <p className="font-semibold text-[#686D76] dark:text-[#9CA0A8]">
                          Prior Approval History ({w.approvals.length})
                        </p>
                        <ul className="space-y-1.5">
                          {w.approvals.map((a, idx) => (
                            <li
                              key={`${w.id}-app-${idx}`}
                              className="flex items-start justify-between gap-2 text-[11px]"
                            >
                              <div className="min-w-0">
                                <span className="font-semibold">{a.adminLabel}</span>{' '}
                                <span
                                  className={
                                    a.decision === 'approved'
                                      ? 'text-[#10C478] font-medium'
                                      : 'text-[#F0525E] font-medium'
                                  }
                                >
                                  ({a.decision})
                                </span>
                                {a.note && (
                                  <p className="text-[#686D76] dark:text-[#7E828A] break-words">
                                    {a.note}
                                  </p>
                                )}
                              </div>
                              <span className="font-mono-num text-[#686D76] dark:text-[#7E828A] whitespace-nowrap">
                                {new Date(a.createdAt).toLocaleString()}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {w.status === 'PENDING_ADMIN_APPROVAL' && (() => {
                      const requiresElevatedConfirm =
                        !w.twoFactorVerified ||
                        w.riskLevel === 'high' ||
                        w.requiredApprovals === 2;
                      return (
                        <>
                          {requiresElevatedConfirm && (
                            <div
                              role="alert"
                              className="rounded-xl border border-[#D97706]/40 bg-[#D97706]/10 p-3 text-xs text-[#92400E] dark:text-[#FCD34D] space-y-1"
                            >
                              <p className="font-semibold">
                                Single-Admin Elevated-Risk Review
                              </p>
                              <p>
                                {!w.twoFactorVerified
                                  ? '2FA was not verified for this withdrawal (password-only fallback). '
                                  : ''}
                                {w.requiredApprovals === 2
                                  ? 'This legacy record previously required two separate administrators. '
                                  : ''}
                                Verify the destination address, amount, and customer identity before approving. This action is logged in the audit trail.
                              </p>
                            </div>
                          )}
                          <div>
                            <label
                              htmlFor={`wd-note-${w.id}`}
                              className="block text-xs font-medium mb-1"
                            >
                              Review / Rejection Note (required if rejecting)
                            </label>
                            <input
                              id={`wd-note-${w.id}`}
                              type="text"
                              value={notes[w.id] ?? ''}
                              onChange={(e) =>
                                setNotes((prev) => ({ ...prev, [w.id]: e.target.value }))
                              }
                              placeholder="Optional approval note, or required reason to reject"
                              className="w-full h-10 px-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] text-xs"
                            />
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <button
                              type="button"
                              disabled={busyWithdrawalId === w.id}
                              onClick={async () => {
                                if (requiresElevatedConfirm) {
                                  setConfirmApproveWithdrawal(w);
                                  return;
                                }
                                setBusyWithdrawalId(w.id);
                                try {
                                  const res = await reviewWithdrawal(
                                    w.id,
                                    'approved',
                                    notes[w.id] ?? ''
                                  );
                                  setFeedback({ ok: res.ok, text: res.message });
                                } finally {
                                  setBusyWithdrawalId(null);
                                }
                              }}
                              className="w-full h-10 rounded-full bg-[#10C478] text-white text-xs font-semibold hover:opacity-95 disabled:opacity-45 disabled:cursor-not-allowed"
                            >
                              Approve Withdrawal
                            </button>
                            <button
                              type="button"
                              disabled={busyWithdrawalId === w.id}
                              onClick={async () => {
                                setBusyWithdrawalId(w.id);
                                try {
                                  const res = await reviewWithdrawal(
                                    w.id,
                                    'rejected',
                                    notes[w.id] ?? ''
                                  );
                                  setFeedback({ ok: res.ok, text: res.message });
                                } finally {
                                  setBusyWithdrawalId(null);
                                }
                              }}
                              className="w-full h-10 rounded-full bg-[#F0525E] text-white text-xs font-semibold hover:opacity-95 disabled:opacity-45 disabled:cursor-not-allowed"
                            >
                              Reject &amp; Release Reserved Funds
                            </button>
                          </div>
                        </>
                      );
                    })()}

                    {(w.status === 'APPROVED' || w.status === 'FAILED' || w.status === 'PROCESSING') && (
                      <button
                        type="button"
                        disabled={busyWithdrawalId === w.id}
                        onClick={async () => {
                          setBusyWithdrawalId(w.id);
                          try {
                            const res = await refundFailedWithdrawal(
                              w.id,
                              'Returned legacy reserved funds to customer available balance'
                            );
                            setFeedback({ ok: res.ok, text: res.message });
                          } finally {
                            setBusyWithdrawalId(null);
                          }
                        }}
                        className="w-full h-10 rounded-full bg-[#D97706] text-white text-xs font-semibold disabled:opacity-45 disabled:cursor-not-allowed"
                      >
                        Refund Reserved Balance
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )
        ) : terminalHistory.length === 0 ? (
          <EmptyState
            title="No completed or closed withdrawals"
            description="Automatically processed internal withdrawals and historical records appear here."
          />
        ) : (
          <div className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs sm:text-sm">
                <thead>
                  <tr className="bg-[#E8EAEE] dark:bg-[#262629] text-left text-xs text-[#686D76] dark:text-[#7E828A]">
                    <th className="py-3 px-4 font-medium">Customer</th>
                    <th className="py-3 px-4 font-medium">Asset / Network</th>
                    <th className="py-3 px-4 font-medium">Destination</th>
                    <th className="py-3 px-4 font-medium text-right">Gross</th>
                    <th className="py-3 px-4 font-medium text-right">Net Amount</th>
                    <th className="py-3 px-4 font-medium">Status</th>
                    <th className="py-3 px-4 font-medium">Processing</th>
                    <th className="py-3 px-4 font-medium">Updated</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E2E4E9] dark:divide-[#1E1F23]">
                  {terminalHistory.map((w) => {
                    const customer = profileMap.get(w.userId);
                    const processingNote =
                      w.status === 'COMPLETED'
                        ? w.txHash
                          ? `Historical (${w.txHash.slice(0, 10)}...)`
                          : 'Processed internally'
                        : w.rejectionReason || w.failureReason || w.status;
                    return (
                      <tr key={w.id}>
                        <td className="py-3 px-4">
                          <p className="font-semibold">{customer?.fullName}</p>
                          <p className="text-[11px] font-mono-num text-[#686D76] dark:text-[#7E828A]">
                            ID {customer?.publicUserId}
                          </p>
                        </td>
                        <td className="py-3 px-4 text-xs">
                          {w.assetSymbol} ({w.networkCode})
                        </td>
                        <td className="py-3 px-4 font-mono-num text-xs truncate max-w-[160px]">
                          {w.destinationAddress}
                        </td>
                        <td className="py-3 px-4 text-right font-mono-num">
                          {formatQty(w.grossAmount)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono-num font-semibold">
                          {formatQty(w.netAmount)}
                        </td>
                        <td className="py-3 px-4">
                          <WithdrawalStatusLabel status={w.status} />
                        </td>
                        <td className="py-3 px-4 text-xs text-[#686D76] dark:text-[#9CA0A8] max-w-[180px] truncate">
                          {processingNote}
                        </td>
                        <td className="py-3 px-4 font-mono-num text-xs text-[#686D76] dark:text-[#7E828A]">
                          {new Date(w.updatedAt).toLocaleString()}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {confirmApproveWithdrawal && (() => {
        const w = confirmApproveWithdrawal;
        const customer = profileMap.get(w.userId);
        return (
          <ConfirmDialog
            open={true}
            title="Confirm Single-Admin Withdrawal Approval"
            description="Dual control previously applied to this record to protect against missing 2FA or high-value payouts. Confirm you have verified the customer identity, amount, and destination address before approving."
            details={[
              {
                label: 'Customer',
                value: `${customer?.fullName ?? 'Customer'} (ID ${customer?.publicUserId ?? w.userId})`,
              },
              {
                label: 'Gross / Net Amount',
                value: `${formatQty(w.grossAmount)} ${w.assetSymbol} / ${formatQty(w.netAmount)} ${w.assetSymbol}`,
              },
              {
                label: 'Network',
                value: w.networkCode,
              },
              {
                label: 'Destination',
                value: `${w.destinationAddress}${w.memoOrTag ? ` (Tag: ${w.memoOrTag})` : ''}`,
              },
              {
                label: 'Risk Level',
                value: w.riskLevel.toUpperCase(),
              },
              {
                label: '2FA Verification',
                value: w.twoFactorVerified ? 'Verified' : 'NOT verified (password fallback)',
              },
              {
                label: 'Legacy Required Approvals',
                value: String(w.requiredApprovals),
              },
            ]}
            confirmLabel="Confirm & Approve Withdrawal"
            confirmTone="danger"
            confirmDisabled={busyWithdrawalId === w.id}
            onCancel={() => setConfirmApproveWithdrawal(null)}
            onConfirm={async () => {
              setBusyWithdrawalId(w.id);
              try {
                const res = await reviewWithdrawal(
                  w.id,
                  'approved',
                  notes[w.id] ?? ''
                );
                setFeedback({ ok: res.ok, text: res.message });
              } finally {
                setBusyWithdrawalId(null);
                setConfirmApproveWithdrawal(null);
              }
            }}
          />
        );
      })()}
    </AdminLayout>
  );
};
