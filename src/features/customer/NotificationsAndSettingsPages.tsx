import React from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  Bell,
  BookOpen,
  CheckCheck,
  Globe,
  KeyRound,
  Lock,
  ReceiptText,
  ShieldCheck,
  User,
  UserCheck,
} from 'lucide-react';
import { CustomerLayout } from '../../components/layout/CustomerLayout';
import {
  AccountStatusLabel,
  EmptyState,
  KycStatusLabel,
  LanguageModal,
} from '../../components/ui/CommonPrimitives';
import { useEffect, useState } from 'react';
import { useAppState } from '../../context/AppStateContext';
import {
  disableWebPushNotifications,
  enableWebPushNotifications,
  formatPushStatusLabel,
  IOS_HOMESCREEN_NOTIFICATION_MESSAGE,
  resolvePushState,
  type PushStateSnapshot,
} from '../../utils/webPushClient';
import type { NotificationItem } from '../../types/domain';

export const NotificationsPage: React.FC = () => {
  const {
    currentProfile,
    currentUserNotifications,
    markNotificationRead,
    markAllNotificationsRead,
  } = useAppState();
  const [filter, setFilter] = useState<'all' | 'unread'>('all');
  const [selected, setSelected] = useState<NotificationItem | null>(null);

  if (!currentProfile) {
    return (
      <CustomerLayout title="Notifications">
        <EmptyState
          title="Sign in to view notifications"
          description="Security alerts, deposit confirmations, withdrawal updates, and compliance notices appear here."
          action={
            <Link
              to="/login"
              className="inline-flex px-5 py-2.5 rounded-full bg-[#004AE2] text-white text-sm font-semibold"
            >
              Sign in
            </Link>
          }
        />
      </CustomerLayout>
    );
  }

  const list =
    filter === 'unread'
      ? currentUserNotifications.filter((n) => !n.isRead)
      : currentUserNotifications;

  return (
    <CustomerLayout title="Notifications">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setFilter('all')}
              className={`px-3.5 py-2 rounded-full text-xs font-medium ${
                filter === 'all'
                  ? 'bg-[#004AE2] text-white'
                  : 'bg-[#E8EAEE] dark:bg-[#242528] text-[#686D76] dark:text-[#9CA0A8]'
              }`}
            >
              All ({currentUserNotifications.length})
            </button>
            <button
              type="button"
              onClick={() => setFilter('unread')}
              className={`px-3.5 py-2 rounded-full text-xs font-medium ${
                filter === 'unread'
                  ? 'bg-[#004AE2] text-white'
                  : 'bg-[#E8EAEE] dark:bg-[#242528] text-[#686D76] dark:text-[#9CA0A8]'
              }`}
            >
              Unread ({currentUserNotifications.filter((n) => !n.isRead).length})
            </button>
          </div>

          <button
            type="button"
            onClick={() => void markAllNotificationsRead()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-[#E8EAEE] dark:bg-[#242528] text-xs font-medium hover:opacity-90"
          >
            <CheckCheck className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Mark all read</span>
          </button>
        </div>

        {list.length === 0 ? (
          <EmptyState
            title="No notifications"
            description="Account updates and compliance messages will appear in this inbox."
          />
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <div className="lg:col-span-6 rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] divide-y divide-[#E2E4E9] dark:divide-[#1E1F23]">
              {list.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    void markNotificationRead(item.id);
                    setSelected({ ...item, isRead: true });
                  }}
                  className={`w-full text-left p-4 hover:bg-[#F4F5F7] dark:hover:bg-[#1A1B20] transition-colors ${
                    selected?.id === item.id ? 'bg-[#F4F5F7] dark:bg-[#1A1B20]' : ''
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[#004AE2] dark:text-[#60A5FA]">
                      {item.category}
                    </span>
                    <span className="text-[11px] text-[#686D76] dark:text-[#7E828A]">
                      {item.isRead ? 'Read' : 'Unread'}
                    </span>
                  </div>
                  <p className="mt-1 text-sm font-semibold">{item.title}</p>
                  <p className="mt-1 text-xs text-[#686D76] dark:text-[#7E828A] line-clamp-2">
                    {item.message}
                  </p>
                  <p className="mt-2 text-[11px] font-mono-num text-[#686D76] dark:text-[#7E828A]">
                    {new Date(item.createdAt).toLocaleString()}
                  </p>
                </button>
              ))}
            </div>

            <div className="lg:col-span-6 rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-5">
              {selected ? (
                <div className="space-y-3">
                  <div className="flex items-center justify-between text-xs text-[#686D76] dark:text-[#7E828A]">
                    <span>{selected.category}</span>
                    <span className="font-mono-num">
                      {new Date(selected.createdAt).toLocaleString()}
                    </span>
                  </div>
                  <h2 className="text-lg font-semibold">{selected.title}</h2>
                  <p className="text-sm text-[#4B5059] dark:text-[#C5C8D0] leading-relaxed">
                    {selected.message}
                  </p>
                </div>
              ) : (
                <p className="text-xs text-[#686D76] dark:text-[#7E828A]">
                  Select a notification to read the full message and update its read status.
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </CustomerLayout>
  );
};

export const SettingsPage: React.FC = () => {
  const {
    currentProfile,
    language,
    setLanguage,
    theme,
    toggleTheme,
    updateCustomerProfile,
    setupTwoFactor,
    verifyTwoFactorSetup,
    disableTwoFactor,
    logout,
    updatePassword,
    isAdmin,
  } = useAppState();
  const navigate = useNavigate();

  const [fullName, setFullName] = useState(currentProfile?.fullName ?? '');
  const [phone, setPhone] = useState(currentProfile?.phone ?? '');
  const [langOpen, setLangOpen] = useState(false);
  const [profileMsg, setProfileMsg] = useState<string | null>(null);
  const [twoFaMsg, setTwoFaMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [totpSetup, setTotpSetup] = useState<{
    manualEntryKey: string;
    otpauthUri: string;
    qrCodeDataUrl: string;
  } | null>(null);
  const [totpVerifyCode, setTotpVerifyCode] = useState('');
  const [totpBusy, setTotpBusy] = useState(false);
  const [showDisableTotp, setShowDisableTotp] = useState(false);
  const [disableTotpPassword, setDisableTotpPassword] = useState('');
  const [disableTotpCode, setDisableTotpCode] = useState('');

  const [currentPwd, setCurrentPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [pwdMsg, setPwdMsg] = useState<string | null>(null);
  const [pushState, setPushState] = useState<PushStateSnapshot>({
    supported: false,
    permission: 'unsupported',
    subscribed: false,
    status: 'not_supported',
    endpoint: null,
    iosInstallRequired: false,
  });
  const [pushBusy, setPushBusy] = useState(false);
  const [pushMsg, setPushMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    void resolvePushState().then((snapshot) => {
      if (active) setPushState(snapshot);
    });
    return () => {
      active = false;
    };
  }, [currentProfile?.id]);

  if (!currentProfile) {
    return (
      <CustomerLayout title="Settings">
        <EmptyState
          title="Sign in to view settings"
          description="Manage your personal information, Two-Factor Authentication, and security controls."
          action={
            <Link
              to="/login"
              className="inline-flex px-5 py-2.5 rounded-full bg-[#004AE2] text-white text-sm font-semibold"
            >
              Sign in
            </Link>
          }
        />
      </CustomerLayout>
    );
  }

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await updateCustomerProfile({
      fullName,
      phone,
      preferredLanguage: language,
    });
    setProfileMsg(res.message);
  };

  const handlePasswordChange = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentPwd || newPwd.length < 8) {
      setPwdMsg('Enter your current password and a new password (min 8 characters).');
      return;
    }
    const res = await updatePassword(currentPwd, newPwd);
    if (res.ok) {
      setCurrentPwd('');
      setNewPwd('');
    }
    setPwdMsg(res.message);
  };

  return (
    <CustomerLayout title="Profile & Settings">
      <div className="max-w-3xl space-y-6">
        <section className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-5 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <div className="w-14 h-14 rounded-full bg-[#E8EAEE] dark:bg-[#2C2D30] flex items-center justify-center">
              <User className="w-7 h-7 text-[#686D76] dark:text-[#9CA0A8]" aria-hidden="true" />
            </div>
            <div>
              <p className="text-base font-bold">
                {currentProfile.fullName}{' '}
                <span className="text-xs font-normal text-[#686D76] dark:text-[#7E828A]">
                  (Member)
                </span>
              </p>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[#686D76] dark:text-[#7E828A]">
                <span className="font-mono-num">ID: {currentProfile.publicUserId}</span>
                <span aria-hidden="true">·</span>
                <KycStatusLabel status={currentProfile.kycStatus} />
                <span aria-hidden="true">·</span>
                <AccountStatusLabel status={currentProfile.accountStatus} />
              </div>
            </div>
          </div>

          {isAdmin && (
            <Link
              to="/admin"
              className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-[#004AE2] text-white text-xs font-semibold"
            >
              <ShieldCheck className="w-4 h-4" />
              <span>Admin Console</span>
            </Link>
          )}
        </section>

        {/* Quick Links & Security Controls */}
        <section className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-5 space-y-5">
          <div>
            <h2 className="text-sm font-semibold mb-3">Account Services</h2>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
              <Link
                to="/transactions"
                className="p-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] flex flex-col items-center gap-2 hover:opacity-90"
              >
                <ReceiptText className="w-5 h-5" />
                <span className="text-xs">Ledger History</span>
              </Link>
              <Link
                to="/kyc"
                className="p-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] flex flex-col items-center gap-2 hover:opacity-90"
              >
                <UserCheck className="w-5 h-5" />
                <span className="text-xs">Verify Identity</span>
              </Link>
              <Link
                to="/notifications"
                className="p-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] flex flex-col items-center gap-2 hover:opacity-90"
              >
                <Bell className="w-5 h-5" />
                <span className="text-xs">Notifications</span>
              </Link>
              <button
                type="button"
                onClick={() => setLangOpen(true)}
                className="p-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] flex flex-col items-center gap-2 hover:opacity-90"
              >
                <Globe className="w-5 h-5" />
                <span className="text-xs">Language ({language})</span>
              </button>
            </div>
          </div>

          <div className="pt-4 border-t border-[#E2E4E9] dark:border-[#22242A] space-y-4">
            <h2 className="text-sm font-semibold">Security &amp; Preferences</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <button
                type="button"
                onClick={toggleTheme}
                className="p-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] flex items-center justify-between"
              >
                <span>Appearance</span>
                <span className="font-semibold capitalize">{theme} mode</span>
              </button>
              <Link
                to="/markets"
                className="p-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] flex items-center gap-2"
              >
                <BookOpen className="w-4 h-4 shrink-0" />
                <span>Market Overview</span>
              </Link>
            </div>

            {/* Browser Push Notifications */}
            <div className="rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Bell className="w-4 h-4 shrink-0 text-[#004AE2] dark:text-[#60A5FA]" />
                  <div>
                    <p className="text-xs font-semibold">Push Notifications</p>
                    <p className="text-[11px] text-[#686D76] dark:text-[#7E828A]">
                      {pushState.status === 'on'
                        ? 'Real-time account and transaction alerts are active on this device.'
                        : pushState.status === 'blocked'
                          ? 'Notifications are blocked in your browser settings. Allow notifications for this site to turn them on.'
                          : pushState.iosInstallRequired
                            ? IOS_HOMESCREEN_NOTIFICATION_MESSAGE
                            : pushState.status === 'not_supported'
                              ? 'Web push notifications are not supported in this browser.'
                              : 'Get instant alerts on this device when account, deposit, withdrawal, or trade updates happen.'}
                    </p>
                  </div>
                </div>
                <span
                  className={`text-xs font-semibold ${
                    pushState.status === 'on'
                      ? 'text-[#10C478]'
                      : pushState.status === 'blocked'
                        ? 'text-[#F0525E]'
                        : 'text-[#686D76] dark:text-[#9CA0A8]'
                  }`}
                >
                  {formatPushStatusLabel(pushState.status)}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  disabled={
                    pushBusy ||
                    pushState.status === 'blocked' ||
                    pushState.status === 'not_supported'
                  }
                  onClick={async () => {
                    setPushBusy(true);
                    setPushMsg(null);
                    const result =
                      pushState.status === 'on'
                        ? await disableWebPushNotifications()
                        : await enableWebPushNotifications();
                    const refreshed = await resolvePushState();
                    setPushState(refreshed);
                    setPushBusy(false);
                    setPushMsg({ ok: result.ok, text: result.message });
                  }}
                  className={`px-4 h-9 rounded-full text-xs font-semibold disabled:opacity-55 ${
                    pushState.status === 'on'
                      ? 'bg-[#E8EAEE] dark:bg-[#242528] text-[#111214] dark:text-[#F4F5F7]'
                      : 'bg-[#004AE2] text-white hover:bg-[#003ec0]'
                  }`}
                >
                  {pushBusy
                    ? 'Updating...'
                    : pushState.status === 'on'
                      ? 'Turn off notifications'
                      : pushState.status === 'blocked'
                        ? 'Blocked by browser'
                        : pushState.status === 'not_supported'
                          ? 'Not supported'
                          : 'Turn on notifications'}
                </button>
              </div>

              {pushMsg && (
                <p
                  role="status"
                  className={`text-xs font-medium ${
                    pushMsg.ok ? 'text-[#10C478]' : 'text-[#F0525E]'
                  }`}
                >
                  {pushMsg.text}
                </p>
              )}
            </div>

            {/* Optional Authenticator App (TOTP) */}
            <div className="rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <KeyRound className="w-4 h-4 shrink-0 text-[#004AE2] dark:text-[#60A5FA]" />
                  <div>
                    <p className="text-xs font-semibold">
                      Optional Authenticator App (2FA)
                    </p>
                    <p className="text-[11px] text-[#686D76] dark:text-[#7E828A]">
                      {currentProfile.twoFactorEnabled
                        ? 'Authenticator protection is active for withdrawal confirmations.'
                        : 'Optional: you are not required to install an authenticator app. Without it, withdrawals use your account password and Dual-Control admin review.'}
                    </p>
                  </div>
                </div>
                <span
                  className={`text-xs font-semibold ${
                    currentProfile.twoFactorEnabled
                      ? 'text-[#10C478]'
                      : 'text-[#686D76] dark:text-[#9CA0A8]'
                  }`}
                >
                  {currentProfile.twoFactorEnabled ? 'Enabled' : 'Optional · Not Enabled'}
                </span>
              </div>

              {!currentProfile.twoFactorEnabled && !totpSetup && (
                <button
                  type="button"
                  disabled={totpBusy}
                  onClick={async () => {
                    setTotpBusy(true);
                    setTwoFaMsg(null);
                    const res = await setupTwoFactor();
                    setTotpBusy(false);
                    if (!res.ok || !res.setup) {
                      setTwoFaMsg({ ok: false, text: res.message });
                      return;
                    }
                    setTotpSetup(res.setup);
                    setTwoFaMsg({ ok: true, text: res.message });
                  }}
                  className="px-4 h-9 rounded-full bg-[#004AE2] text-white text-xs font-semibold hover:bg-[#003ec0] disabled:opacity-55"
                >
                  {totpBusy ? 'Generating Setup Key...' : 'Set Up Authenticator App (Optional)'}
                </button>
              )}

              {!currentProfile.twoFactorEnabled && totpSetup && (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setTotpBusy(true);
                    setTwoFaMsg(null);
                    const res = await verifyTwoFactorSetup(totpVerifyCode);
                    setTotpBusy(false);
                    setTwoFaMsg({ ok: res.ok, text: res.message });
                    if (res.ok) {
                      setTotpSetup(null);
                      setTotpVerifyCode('');
                    }
                  }}
                  className="space-y-3 pt-2 border-t border-[#E2E4E9] dark:border-[#22242A]"
                >
                  <div className="flex flex-col sm:flex-row gap-4 items-start">
                    <img
                      src={totpSetup.qrCodeDataUrl}
                      alt="Authenticator QR Code"
                      className="w-36 h-36 rounded-xl bg-white p-2 border border-[#E2E4E9]"
                    />
                    <div className="space-y-2 text-xs">
                      <p className="text-[#686D76] dark:text-[#9CA0A8]">
                        Scan this QR code with any standard TOTP authenticator app, or enter the setup key manually:
                      </p>
                      <p className="font-mono-num font-semibold break-all px-3 py-2 rounded-lg bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A]">
                        {totpSetup.manualEntryKey}
                      </p>
                      <div>
                        <label htmlFor="totp-verify-code" className="block text-xs font-medium mb-1">
                          Enter 6-Digit Authenticator Code to Activate
                        </label>
                        <input
                          id="totp-verify-code"
                          type="text"
                          inputMode="numeric"
                          maxLength={6}
                          value={totpVerifyCode}
                          onChange={(e) =>
                            setTotpVerifyCode(e.target.value.replace(/\D/g, '').slice(0, 6))
                          }
                          placeholder="000000"
                          className="w-40 h-10 px-3 rounded-xl bg-white dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] font-mono-num text-sm tracking-[0.2em] text-center"
                        />
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="submit"
                      disabled={totpBusy || totpVerifyCode.length !== 6}
                      className="px-4 h-9 rounded-full bg-[#004AE2] text-white text-xs font-semibold hover:bg-[#003ec0] disabled:opacity-55"
                    >
                      {totpBusy ? 'Verifying...' : 'Verify & Activate 2FA'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setTotpSetup(null);
                        setTotpVerifyCode('');
                        setTwoFaMsg(null);
                      }}
                      className="px-4 h-9 rounded-full bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold"
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              )}

              {currentProfile.twoFactorEnabled && !showDisableTotp && (
                <button
                  type="button"
                  onClick={() => {
                    setShowDisableTotp(true);
                    setTwoFaMsg(null);
                  }}
                  className="px-4 h-9 rounded-full bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold hover:opacity-90"
                >
                  Disable Authenticator App
                </button>
              )}

              {currentProfile.twoFactorEnabled && showDisableTotp && (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setTotpBusy(true);
                    setTwoFaMsg(null);
                    const res = await disableTwoFactor(disableTotpPassword, disableTotpCode);
                    setTotpBusy(false);
                    setTwoFaMsg({ ok: res.ok, text: res.message });
                    if (res.ok) {
                      setShowDisableTotp(false);
                      setDisableTotpPassword('');
                      setDisableTotpCode('');
                    }
                  }}
                  className="space-y-3 pt-2 border-t border-[#E2E4E9] dark:border-[#22242A]"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="disable-totp-pwd" className="block text-xs font-medium mb-1">
                        Current Password
                      </label>
                      <input
                        id="disable-totp-pwd"
                        type="password"
                        value={disableTotpPassword}
                        onChange={(e) => setDisableTotpPassword(e.target.value)}
                        required
                        className="w-full h-10 px-3 rounded-xl bg-white dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm"
                      />
                    </div>
                    <div>
                      <label htmlFor="disable-totp-code" className="block text-xs font-medium mb-1">
                        Current 6-Digit Authenticator Code
                      </label>
                      <input
                        id="disable-totp-code"
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        value={disableTotpCode}
                        onChange={(e) =>
                          setDisableTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))
                        }
                        placeholder="000000"
                        required
                        className="w-full h-10 px-3 rounded-xl bg-white dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] font-mono-num text-sm"
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="submit"
                      disabled={totpBusy || !disableTotpPassword || disableTotpCode.length !== 6}
                      className="px-4 h-9 rounded-full bg-[#F0525E] text-white text-xs font-semibold disabled:opacity-55"
                    >
                      {totpBusy ? 'Disabling...' : 'Confirm Disable 2FA'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowDisableTotp(false);
                        setDisableTotpPassword('');
                        setDisableTotpCode('');
                      }}
                      className="px-4 h-9 rounded-full bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold"
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              )}

              {twoFaMsg && (
                <p
                  role="status"
                  className={`text-xs font-medium ${
                    twoFaMsg.ok ? 'text-[#10C478]' : 'text-[#F0525E]'
                  }`}
                >
                  {twoFaMsg.text}
                </p>
              )}
            </div>
          </div>
        </section>

        {/* Personal Information & Password Forms */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          <form
            onSubmit={handleSaveProfile}
            className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-5 space-y-4"
          >
            <h2 className="text-sm font-semibold">Personal Information</h2>
            <div>
              <label htmlFor="prof-email" className="block text-xs font-medium mb-1">
                Email
              </label>
              <input
                id="prof-email"
                type="email"
                value={currentProfile.email}
                disabled
                className="w-full h-10 px-3 rounded-xl bg-[#E8EAEE] dark:bg-[#1C1D22] text-xs text-[#686D76] dark:text-[#7E828A]"
              />
            </div>
            <div>
              <label htmlFor="prof-name" className="block text-xs font-medium mb-1">
                Full Name
              </label>
              <input
                id="prof-name"
                type="text"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                className="w-full h-10 px-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm"
              />
            </div>
            <div>
              <label htmlFor="prof-phone" className="block text-xs font-medium mb-1">
                Mobile Number
              </label>
              <input
                id="prof-phone"
                type="tel"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                className="w-full h-10 px-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm"
              />
            </div>
            {profileMsg && <p className="text-xs text-[#10C478]">{profileMsg}</p>}
            <button
              type="submit"
              className="px-5 h-10 rounded-full bg-[#004AE2] text-white text-xs font-semibold"
            >
              Save Changes
            </button>
          </form>

          <form
            onSubmit={handlePasswordChange}
            className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-5 space-y-4"
          >
            <h2 className="text-sm font-semibold flex items-center gap-2">
              <Lock className="w-4 h-4" />
              <span>Modify Login Password</span>
            </h2>
            <div>
              <label htmlFor="cur-pwd" className="block text-xs font-medium mb-1">
                Current Password
              </label>
              <input
                id="cur-pwd"
                type="password"
                value={currentPwd}
                onChange={(e) => setCurrentPwd(e.target.value)}
                className="w-full h-10 px-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm"
              />
            </div>
            <div>
              <label htmlFor="new-pwd" className="block text-xs font-medium mb-1">
                New Password (min 8 characters)
              </label>
              <input
                id="new-pwd"
                type="password"
                value={newPwd}
                onChange={(e) => setNewPwd(e.target.value)}
                className="w-full h-10 px-3 rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm"
              />
            </div>
            {pwdMsg && <p className="text-xs text-[#D97706]">{pwdMsg}</p>}
            <button
              type="submit"
              className="px-5 h-10 rounded-full bg-[#E8EAEE] dark:bg-[#2C2D30] text-xs font-semibold"
            >
              Update Password
            </button>
          </form>
        </div>

        <button
          type="button"
          onClick={async () => {
            await logout();
            navigate('/login');
          }}
          className="w-full h-12 rounded-full bg-[#E8EAEE] dark:bg-[#2C2D30] text-sm font-semibold hover:opacity-90"
        >
          Log out
        </button>
      </div>

      <LanguageModal
        open={langOpen}
        selected={language}
        onSelect={setLanguage}
        onClose={() => setLangOpen(false)}
      />
    </CustomerLayout>
  );
};
