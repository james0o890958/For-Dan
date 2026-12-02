import React, { useEffect, useState } from 'react';
import { AdminLayout } from '../../components/layout/AdminLayout';
import { EmptyState, SearchInput } from '../../components/ui/CommonPrimitives';
import { useAppState } from '../../context/AppStateContext';
import { formatQty } from '../../utils/tradingMath';

const formatAmount = (value: number, maxDecimals = 4) =>
  formatQty(Number.isFinite(value) ? Number(value.toFixed(maxDecimals)) : 0);

const formatDateTime = (iso: string) => new Date(iso).toLocaleString();

export const AdminReferralsPage: React.FC = () => {
  const {
    adminReferrals,
    referralSettings,
    assets,
    refreshAdminReferrals,
    updateReferralSettings,
    decideReferral,
  } = useAppState();

  const settings = adminReferrals?.settings ?? referralSettings;
  const [isEnabled, setIsEnabled] = useState<boolean>(settings?.isEnabled ?? true);
  const [rewardAsset, setRewardAsset] = useState<string>(settings?.rewardAsset ?? 'USDT');
  const [rewardAmount, setRewardAmount] = useState<string>(
    String(settings?.rewardAmount ?? 10)
  );
  const [savingSettings, setSavingSettings] = useState(false);

  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    if (settings) {
      setIsEnabled(settings.isEnabled);
      setRewardAsset(settings.rewardAsset);
      setRewardAmount(String(settings.rewardAmount));
    }
  }, [settings?.isEnabled, settings?.rewardAsset, settings?.rewardAmount]);

  useEffect(() => {
    void refreshAdminReferrals({ status: statusFilter, q: searchQuery });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter]);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    const numericAmount = Number(rewardAmount);
    if (!Number.isFinite(numericAmount) || numericAmount < 0) {
      setFeedback({ ok: false, message: 'Enter a valid non-negative reward amount.' });
      return;
    }
    setSavingSettings(true);
    const res = await updateReferralSettings({
      isEnabled,
      rewardAsset: rewardAsset.trim().toUpperCase(),
      rewardAmount: numericAmount,
    });
    setSavingSettings(false);
    setFeedback(res);
  };

  const handleDecision = async (
    referralId: string,
    action: 'approve_reward' | 'mark_ineligible'
  ) => {
    setSubmittingId(referralId);
    const res = await decideReferral(
      referralId,
      action,
      reviewNotes[referralId]?.trim() || undefined
    );
    setSubmittingId(null);
    setFeedback(res);
    if (res.ok) {
      await refreshAdminReferrals({ status: statusFilter, q: searchQuery });
    }
  };

  const summary = adminReferrals?.summary ?? {
    totalReferrals: 0,
    rewardedCount: 0,
    flaggedCount: 0,
    disabledCount: 0,
    ineligibleCount: 0,
    totalCreditedAmount: 0,
  };
  const rows = adminReferrals?.referrals ?? [];

  return (
    <AdminLayout title="Referral Program & Anti-Abuse">
      <div className="space-y-5">
        {feedback && (
          <div
            role="status"
            className={`rounded-xl border px-4 py-3 text-xs font-medium ${
              feedback.ok
                ? 'border-[#10C478]/40 bg-[#10C478]/10 text-[#10C478]'
                : 'border-[#F0525E]/40 bg-[#F0525E]/10 text-[#F0525E]'
            }`}
          >
            {feedback.message}
          </div>
        )}

        {/* Summary KPIs */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div className="rounded-xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-4">
            <p className="text-xs text-[#686D76] dark:text-[#7E828A]">Total Referrals</p>
            <p className="mt-1 font-mono-num text-xl font-bold">{summary.totalReferrals}</p>
          </div>
          <div className="rounded-xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-4">
            <p className="text-xs text-[#686D76] dark:text-[#7E828A]">Rewarded</p>
            <p className="mt-1 font-mono-num text-xl font-bold text-[#10C478]">
              {summary.rewardedCount}
            </p>
          </div>
          <div className="rounded-xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-4">
            <p className="text-xs text-[#686D76] dark:text-[#7E828A]">Flagged / Held Review</p>
            <p className="mt-1 font-mono-num text-xl font-bold text-[#D97706]">
              {summary.flaggedCount}
            </p>
          </div>
          <div className="rounded-xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-4">
            <p className="text-xs text-[#686D76] dark:text-[#7E828A]">Total Credited</p>
            <p className="mt-1 font-mono-num text-xl font-bold">
              {formatAmount(summary.totalCreditedAmount, 4)} {settings?.rewardAsset ?? 'USDT'}
            </p>
          </div>
        </div>

        {/* Settings Card */}
        <section className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
            <div>
              <h2 className="text-sm font-semibold">Referral Program Settings</h2>
              <p className="text-xs text-[#686D76] dark:text-[#7E828A]">
                Qualifying event is fixed to verified customer REGISTRATION.
              </p>
            </div>
            <span
              className={`text-xs font-semibold px-2.5 py-1 rounded ${
                isEnabled
                  ? 'bg-[#10C478]/15 text-[#10C478]'
                  : 'bg-[#D97706]/15 text-[#D97706]'
              }`}
            >
              {isEnabled ? 'Program Active' : 'Program Paused'}
            </span>
          </div>

          <form onSubmit={handleSaveSettings} className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-end">
            <label className="flex items-center gap-2.5 h-10 px-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#24262E] text-xs font-medium cursor-pointer">
              <input
                type="checkbox"
                checked={isEnabled}
                onChange={(e) => setIsEnabled(e.target.checked)}
                className="w-4 h-4 accent-[#004AE2]"
              />
              <span>Enable Referral Rewards</span>
            </label>

            <div>
              <label className="block text-xs font-medium mb-1">Reward Asset</label>
              <select
                value={rewardAsset}
                onChange={(e) => setRewardAsset(e.target.value)}
                className="w-full h-10 px-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#24262E] text-xs"
              >
                {assets.map((a) => (
                  <option key={a.id} value={a.symbol}>
                    {a.symbol} ({a.name})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium mb-1">Reward Amount</label>
              <input
                type="number"
                step="any"
                min="0"
                value={rewardAmount}
                onChange={(e) => setRewardAmount(e.target.value)}
                className="w-full h-10 px-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#24262E] font-mono-num text-xs"
              />
            </div>

            <button
              type="submit"
              disabled={savingSettings}
              className="h-10 px-4 rounded-full bg-[#004AE2] text-white text-xs font-semibold hover:bg-[#003ec0] disabled:opacity-60"
            >
              {savingSettings ? 'Saving...' : 'Save Program Settings'}
            </button>
          </form>
        </section>

        {/* Filter Bar + Referrals Table */}
        <section className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] overflow-hidden">
          <div className="p-4 border-b border-[#E2E4E9] dark:border-[#22242A] flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {(['ALL', 'flagged', 'rewarded', 'qualified', 'disabled', 'ineligible'] as const).map(
                (st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setStatusFilter(st)}
                    className={`px-3 py-1.5 rounded-full text-xs font-semibold transition-colors ${
                      statusFilter === st
                        ? 'bg-[#004AE2] text-white'
                        : 'bg-[#F4F5F7] dark:bg-[#242528] text-[#686D76] dark:text-[#9CA0A8]'
                    }`}
                  >
                    {st === 'ALL' ? 'All' : st.charAt(0).toUpperCase() + st.slice(1)}
                  </button>
                )
              )}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void refreshAdminReferrals({ status: statusFilter, q: searchQuery });
              }}
              className="flex items-center gap-2 w-full sm:w-auto"
            >
              <SearchInput
                value={searchQuery}
                onChange={setSearchQuery}
                placeholder="Search code, email, or IP"
                className="w-full sm:w-64"
              />
              <button
                type="submit"
                className="px-3.5 py-2 rounded-lg bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold shrink-0"
              >
                Filter
              </button>
            </form>
          </div>

          {rows.length === 0 ? (
            <div className="p-6">
              <EmptyState
                title="No matching referral records"
                description="Referrals and flagged registrations will appear here as new users register."
              />
            </div>
          ) : (
            <div className="divide-y divide-[#E2E4E9] dark:divide-[#22242A]">
              {rows.map((ref) => (
                <div key={ref.id} className="p-4 space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1 text-xs">
                      <p className="font-semibold">
                        Inviter: {ref.inviterName || 'Unknown'} ({ref.inviterPublicUserId || '—'})
                        <span className="text-[#686D76] dark:text-[#7E828A] font-normal">
                          {' '}
                          · {ref.inviterEmail || ''}
                        </span>
                      </p>
                      <p>
                        Invitee: {ref.inviteeName || 'Unknown'} ({ref.inviteePublicUserId || '—'})
                        <span className="text-[#686D76] dark:text-[#7E828A]">
                          {' '}
                          · {ref.inviteeEmail || ''}
                        </span>
                      </p>
                      <p className="text-[11px] text-[#686D76] dark:text-[#7E828A]">
                        Code: <span className="font-mono-num font-semibold">{ref.referralCodeUsed}</span>
                        {' · '}Registration IP:{' '}
                        <span className="font-mono-num">{ref.registrationIp || 'Not captured'}</span>
                        {' · '}
                        {formatDateTime(ref.createdAt)}
                      </p>
                      {ref.suspiciousReason && (
                        <p className="text-[11px] font-medium text-[#D97706]">
                          Anti-abuse flag: {ref.suspiciousReason}
                        </p>
                      )}
                    </div>

                    <div className="text-right space-y-1">
                      <span
                        className={`inline-block text-xs font-semibold uppercase ${
                          ref.status === 'rewarded'
                            ? 'text-[#10C478]'
                            : ref.status === 'flagged'
                              ? 'text-[#D97706]'
                              : ref.status === 'ineligible'
                                ? 'text-[#F0525E]'
                                : 'text-[#686D76] dark:text-[#9CA0A8]'
                        }`}
                      >
                        {ref.status}
                      </span>
                      {ref.rewardAmount !== null && ref.rewardAmount !== undefined && (
                        <p className="font-mono-num text-xs">
                          {formatAmount(ref.rewardAmount, 4)} {ref.rewardAsset} ({ref.rewardStatus})
                        </p>
                      )}
                    </div>
                  </div>

                  {(ref.status === 'flagged' ||
                    ref.status === 'qualified' ||
                    ref.rewardStatus === 'HELD_REVIEW') && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <input
                        type="text"
                        value={reviewNotes[ref.id] ?? ''}
                        onChange={(e) =>
                          setReviewNotes((prev) => ({ ...prev, [ref.id]: e.target.value }))
                        }
                        placeholder="Optional compliance/review note"
                        className="flex-1 min-w-[200px] h-9 px-3 rounded-lg bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#24262E] text-xs"
                      />
                      <button
                        type="button"
                        disabled={submittingId === ref.id}
                        onClick={() => {
                          void handleDecision(ref.id, 'approve_reward');
                        }}
                        className="px-3.5 py-2 rounded-lg bg-[#10C478] text-white text-xs font-semibold hover:opacity-90 disabled:opacity-50"
                      >
                        Approve Reward
                      </button>
                      <button
                        type="button"
                        disabled={submittingId === ref.id}
                        onClick={() => {
                          void handleDecision(ref.id, 'mark_ineligible');
                        }}
                        className="px-3.5 py-2 rounded-lg bg-[#F0525E] text-white text-xs font-semibold hover:opacity-90 disabled:opacity-50"
                      >
                        Mark Ineligible
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </AdminLayout>
  );
};
