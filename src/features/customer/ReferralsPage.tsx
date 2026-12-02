import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import QRCode from 'qrcode';
import { Check, Copy, Gift, Link2, ShieldAlert, Users } from 'lucide-react';
import { CustomerLayout } from '../../components/layout/CustomerLayout';
import { EmptyState } from '../../components/ui/CommonPrimitives';
import { useAppState } from '../../context/AppStateContext';
import { formatQty } from '../../utils/tradingMath';

const formatAmount = (value: number, maxDecimals = 4) =>
  formatQty(Number.isFinite(value) ? Number(value.toFixed(maxDecimals)) : 0);

const formatDateTime = (iso: string) => new Date(iso).toLocaleString();

function buildQrSvgPath(value: string): { size: number; pathData: string } | null {
  if (!value) return null;
  try {
    const qr = QRCode.create(value, { errorCorrectionLevel: 'M' });
    const modules = qr.modules;
    const size = modules.size;
    const parts: string[] = [];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (modules.get(x, y)) {
          parts.push(`M${x},${y}h1v1h-1z`);
        }
      }
    }
    return { size, pathData: parts.join('') };
  } catch {
    return null;
  }
}

export const ReferralsPage: React.FC = () => {
  const { currentProfile, referralMe, referralSettings, refreshAccountData } = useAppState();
  const [copiedField, setCopiedField] = useState<'code' | 'link' | null>(null);

  useEffect(() => {
    if (currentProfile && !referralMe) {
      void refreshAccountData();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProfile?.id]);

  const code = referralMe?.referralCode || currentProfile?.referralCode || '';
  const origin =
    typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
  const referralLink = code
    ? origin
      ? `${origin}/register?ref=${encodeURIComponent(code)}`
      : referralMe?.referralLink || `/register?ref=${encodeURIComponent(code)}`
    : '';

  const qrSvg = useMemo(() => buildQrSvgPath(referralLink), [referralLink]);
  const settings = referralMe?.settings ?? referralSettings;

  const handleCopy = async (kind: 'code' | 'link', text: string) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(kind);
      window.setTimeout(() => setCopiedField(null), 2000);
    } catch {
      // Clipboard API unavailable
    }
  };

  if (!currentProfile) {
    return (
      <CustomerLayout
        title="Referral Program"
        subtitle="Invite new users with your personal code and earn platform rewards upon verified registration."
      >
        <EmptyState
          title="Sign in to access your referral link"
          description="Every registered account receives a unique invitation code, QR code, and transparent reward history."
          action={
            <div className="flex flex-wrap justify-center gap-3">
              <Link
                to="/login"
                className="px-5 py-2.5 rounded-full bg-[#004AE2] text-white text-sm font-semibold"
              >
                Sign in
              </Link>
              <Link
                to="/register"
                className="px-5 py-2.5 rounded-full bg-[#E8EAEE] dark:bg-[#242528] text-sm font-medium"
              >
                Create Account
              </Link>
            </div>
          }
        />
      </CustomerLayout>
    );
  }

  const stats = referralMe?.stats ?? {
    totalInvited: 0,
    rewardedCount: 0,
    flaggedCount: 0,
    totalEarned: 0,
    rewardAsset: settings?.rewardAsset ?? 'USDT',
  };
  const referrals = referralMe?.referrals ?? [];
  const rewards = referralMe?.rewards ?? [];

  return (
    <CustomerLayout
      title="Referrals & Rewards"
      subtitle="Share your personal referral link or QR code. Rewards are credited directly to your internal wallet ledger."
    >
      {/* Rule Banner */}
      <div
        className={`rounded-xl border px-4 py-3.5 text-xs flex flex-wrap items-center justify-between gap-3 ${
          settings?.isEnabled !== false
            ? 'border-[#004AE2]/30 bg-[#004AE2]/5 dark:bg-[#004AE2]/10 text-[#111214] dark:text-[#F4F5F7]'
            : 'border-[#D97706]/40 bg-[#D97706]/10 text-[#111214] dark:text-[#F4F5F7]'
        }`}
      >
        <div className="flex items-start gap-2.5">
          <Gift className="w-4 h-4 text-[#004AE2] dark:text-[#60A5FA] shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold">
              {settings?.isEnabled === false
                ? 'Referral Rewards Currently Paused'
                : `Earn ${formatAmount(settings?.rewardAmount ?? 10, 4)} ${settings?.rewardAsset ?? 'USDT'} per qualified registration`}
            </p>
            <p className="text-[#686D76] dark:text-[#9CA0A8] mt-0.5">
              Qualifying rule: New user signs up with your referral code (REGISTRATION event). Automated checks prevent self-referrals, duplicate accounts, and registration bursts.
            </p>
          </div>
        </div>
        <span className="font-mono-num text-[11px] font-semibold px-2.5 py-1 rounded bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#24262E]">
          Rule: {settings?.qualifyingEvent ?? 'REGISTRATION'}
        </span>
      </div>

      {/* Share Card + QR */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <section className="lg:col-span-2 rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">Your Personal Invitation Details</h2>
            <span className="text-xs text-[#686D76] dark:text-[#7E828A]">
              User ID: <span className="font-mono-num font-semibold">{currentProfile.publicUserId}</span>
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-4">
              <p className="text-[11px] uppercase tracking-wider text-[#686D76] dark:text-[#7E828A]">
                Referral Code
              </p>
              <div className="mt-2 flex items-center justify-between gap-2">
                <span className="font-mono-num text-lg font-bold tracking-wider">
                  {code || 'Generating...'}
                </span>
                <button
                  type="button"
                  disabled={!code}
                  onClick={() => {
                    void handleCopy('code', code);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#004AE2] text-white text-xs font-semibold hover:bg-[#003ec0] disabled:opacity-50"
                >
                  {copiedField === 'code' ? (
                    <>
                      <Check className="w-3.5 h-3.5" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copy Code</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            <div className="rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-4">
              <p className="text-[11px] uppercase tracking-wider text-[#686D76] dark:text-[#7E828A]">
                Invitation Link
              </p>
              <div className="mt-2 flex items-center justify-between gap-2">
                <span className="text-xs font-mono-num truncate text-[#4B5059] dark:text-[#C4C7CE]">
                  {referralLink || 'Unavailable'}
                </span>
                <button
                  type="button"
                  disabled={!referralLink}
                  onClick={() => {
                    void handleCopy('link', referralLink);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold hover:opacity-90 shrink-0 disabled:opacity-50"
                >
                  {copiedField === 'link' ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-[#10C478]" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Link2 className="w-3.5 h-3.5" />
                      <span>Copy Link</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>

          {/* KPI Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1">
            <div className="rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-3">
              <p className="text-[11px] text-[#686D76] dark:text-[#7E828A]">Total Invited</p>
              <p className="mt-1 font-mono-num text-lg font-bold">{stats.totalInvited}</p>
            </div>
            <div className="rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-3">
              <p className="text-[11px] text-[#686D76] dark:text-[#7E828A]">Rewarded</p>
              <p className="mt-1 font-mono-num text-lg font-bold text-[#10C478]">
                {stats.rewardedCount}
              </p>
            </div>
            <div className="rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-3">
              <p className="text-[11px] text-[#686D76] dark:text-[#7E828A]">Under Review</p>
              <p className="mt-1 font-mono-num text-lg font-bold text-[#D97706]">
                {stats.flaggedCount}
              </p>
            </div>
            <div className="rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-3">
              <p className="text-[11px] text-[#686D76] dark:text-[#7E828A]">Total Earned</p>
              <p className="mt-1 font-mono-num text-lg font-bold">
                {formatAmount(stats.totalEarned, 4)} {stats.rewardAsset}
              </p>
            </div>
          </div>
        </section>

        {/* Declarative React SVG QR Code */}
        <section className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-5 flex flex-col items-center justify-center text-center">
          <p className="text-xs font-semibold mb-3">Scan to Register with Referral</p>
          {qrSvg ? (
            <div className="p-3 rounded-xl bg-white border border-[#E2E4E9]">
              <svg
                viewBox={`-2 -2 ${qrSvg.size + 4} ${qrSvg.size + 4}`}
                className="w-40 h-40"
                role="img"
                aria-label="Referral invitation QR code"
              >
                <rect
                  x={-2}
                  y={-2}
                  width={qrSvg.size + 4}
                  height={qrSvg.size + 4}
                  fill="#FFFFFF"
                />
                <path d={qrSvg.pathData} fill="#111214" />
              </svg>
            </div>
          ) : (
            <div className="w-40 h-40 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] flex items-center justify-center text-xs text-[#686D76]">
              QR unavailable
            </div>
          )}
          <p className="mt-3 text-[11px] text-[#686D76] dark:text-[#7E828A] max-w-[220px]">
            Opens registration with referral code pre-filled.
          </p>
        </section>
      </div>

      {/* Invited Users & Reward History */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] overflow-hidden">
          <div className="px-5 py-3.5 border-b border-[#E2E4E9] dark:border-[#22242A] flex items-center gap-2">
            <Users className="w-4 h-4 text-[#004AE2]" />
            <h2 className="text-sm font-semibold">Invited Accounts ({referrals.length})</h2>
          </div>
          {referrals.length === 0 ? (
            <div className="p-5">
              <EmptyState
                title="No referrals recorded yet"
                description="Share your code or invitation link to invite new users."
              />
            </div>
          ) : (
            <div className="divide-y divide-[#E2E4E9] dark:divide-[#22242A]">
              {referrals.map((ref) => (
                <div key={ref.id} className="px-5 py-3.5 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold truncate">
                      {ref.inviteeName || ref.inviteeEmail || `User ${ref.inviteePublicUserId ?? ''}`}
                    </p>
                    <p className="text-[11px] text-[#686D76] dark:text-[#7E828A]">
                      {ref.inviteePublicUserId ? `ID ${ref.inviteePublicUserId} · ` : ''}
                      {formatDateTime(ref.createdAt)}
                    </p>
                    {ref.suspiciousReason && (
                      <p className="mt-1 text-[11px] text-[#D97706] flex items-center gap-1">
                        <ShieldAlert className="w-3 h-3 shrink-0" />
                        <span>{ref.suspiciousReason}</span>
                      </p>
                    )}
                  </div>
                  <span
                    className={`text-xs font-semibold uppercase whitespace-nowrap ${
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
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] overflow-hidden">
          <div className="px-5 py-3.5 border-b border-[#E2E4E9] dark:border-[#22242A] flex items-center gap-2">
            <Gift className="w-4 h-4 text-[#10C478]" />
            <h2 className="text-sm font-semibold">Reward Credits ({rewards.length})</h2>
          </div>
          {rewards.length === 0 ? (
            <div className="p-5">
              <EmptyState
                title="No referral rewards yet"
                description="Credited registration bonuses and held rewards will appear here."
              />
            </div>
          ) : (
            <div className="divide-y divide-[#E2E4E9] dark:divide-[#22242A]">
              {rewards.map((rw) => (
                <div key={rw.id} className="px-5 py-3.5 flex items-center justify-between gap-3">
                  <div>
                    <p className="font-mono-num text-xs font-semibold">
                      +{formatAmount(rw.amount, 6)} {rw.assetSymbol}
                    </p>
                    <p className="text-[11px] text-[#686D76] dark:text-[#7E828A]">
                      {formatDateTime(rw.createdAt)}
                      {rw.ledgerTxId ? ` · Ledger ${rw.ledgerTxId.slice(0, 8)}` : ''}
                    </p>
                  </div>
                  <span
                    className={`text-xs font-semibold whitespace-nowrap ${
                      rw.status === 'CREDITED'
                        ? 'text-[#10C478]'
                        : rw.status === 'HELD_REVIEW'
                          ? 'text-[#D97706]'
                          : 'text-[#686D76] dark:text-[#9CA0A8]'
                    }`}
                  >
                    {rw.status}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </CustomerLayout>
  );
};
