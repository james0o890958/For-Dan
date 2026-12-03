import React, { useEffect } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AppStateProvider, useAppState } from './context/AppStateContext';
import {
  buildAdminPortalRedirectUrl,
  getCurrentFrontendHostMode,
  getFrontendHostConfig,
} from './utils/hostnameRouting';
import { LandingPage } from './features/public/LandingPage';
import { HandbookPage } from './features/public/HandbookPage';
import {
  ForgotPasswordPage,
  LoginPage,
  RegisterPage,
} from './features/auth/AuthPages';
import { DashboardPage } from './features/customer/DashboardPage';
import { MarketsPage } from './features/customer/MarketsPage';
import { MarketDetailPage } from './features/customer/MarketDetailPage';
import { TradingPage } from './features/customer/TradingPage';
import { WalletPage } from './features/customer/WalletPage';
import { AssetWalletDetailPage } from './features/customer/AssetWalletDetailPage';
import { PortfolioPage } from './features/customer/PortfolioPage';
import { TransactionsPage } from './features/customer/TransactionsPage';
import { KycPage } from './features/customer/KycPage';
import {
  NotificationsPage,
  SettingsPage,
} from './features/customer/NotificationsAndSettingsPages';
import { ReferralsPage } from './features/customer/ReferralsPage';
import { AdminDashboardPage } from './features/admin/AdminDashboardPage';
import { AdminCustomersPage } from './features/admin/AdminCustomersPage';
import { AdminKycPage } from './features/admin/AdminKycPage';
import { AdminDepositsPage } from './features/admin/AdminDepositsPage';
import { AdminWithdrawalsPage } from './features/admin/AdminWithdrawalsPage';
import { AdminAdjustmentsPage } from './features/admin/AdminAdjustmentsPage';
import {
  AdminAssetsPage,
  AdminMarketSettingsPage,
  AdminPairsPage,
} from './features/admin/AdminCatalogPages';
import {
  AdminTradesPage,
  AdminTransactionsPage,
} from './features/admin/AdminLedgerPages';
import { AdminNotificationsPage } from './features/admin/AdminNotificationsPage';
import { AdminSecurityPage } from './features/admin/AdminSecurityPage';
import {
  AdminAuditLogsPage,
  AdminRolesPage,
} from './features/admin/AdminGovernancePages';
import { AdminReferralsPage } from './features/admin/AdminReferralsPage';

const ExternalRedirectView: React.FC<{ targetUrl: string; message: string }> = ({
  targetUrl,
  message,
}) => {
  useEffect(() => {
    window.location.replace(targetUrl);
  }, [targetUrl]);

  return (
    <div className="min-h-screen bg-[#F4F5F7] dark:bg-[#0B0C0E] text-[#111214] dark:text-[#F4F5F7] flex items-center justify-center p-4">
      <div className="max-w-md w-full rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-6 text-center space-y-3">
        <p className="text-sm font-medium">{message}</p>
        <a
          href={targetUrl}
          className="inline-flex items-center justify-center px-5 py-2.5 rounded-full bg-[#004AE2] text-white text-xs font-semibold"
        >
          Continue
        </a>
      </div>
    </div>
  );
};

const AdminSessionLoadingView: React.FC = () => (
  <div className="min-h-screen bg-[#F4F5F7] dark:bg-[#0B0C0E] text-[#111214] dark:text-[#F4F5F7] flex items-center justify-center p-4">
    <div className="rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] px-6 py-4 text-sm font-medium">
      Verifying administrator session...
    </div>
  </div>
);

const AdminHostDeniedView: React.FC = () => {
  const { logout } = useAppState();
  const { mainOrigin } = getFrontendHostConfig();

  return (
    <div className="min-h-screen bg-[#F4F5F7] dark:bg-[#0B0C0E] text-[#111214] dark:text-[#F4F5F7] flex items-center justify-center p-4">
      <div className="max-w-md w-full rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-6 text-center space-y-4">
        <h1 className="text-lg font-semibold">Administrator Access Required</h1>
        <p className="text-sm text-[#686D76] dark:text-[#7E828A]">
          Customer accounts cannot access the administration portal. Sign out and use an authorized administrator account, or return to the customer platform.
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <button
            type="button"
            onClick={async () => {
              await logout();
            }}
            className="px-5 py-2.5 rounded-full bg-[#004AE2] text-white text-sm font-semibold"
          >
            Sign in as Admin
          </button>
          <a
            href={mainOrigin}
            className="px-5 py-2.5 rounded-full bg-[#E8EAEE] dark:bg-[#242528] text-sm font-medium"
          >
            Customer Portal
          </a>
        </div>
      </div>
    </div>
  );
};

const AdminRoutesOnly: React.FC = () => (
  <Routes>
    <Route path="/admin" element={<AdminDashboardPage />} />
    <Route path="/admin/customers" element={<AdminCustomersPage />} />
    <Route path="/admin/kyc" element={<AdminKycPage />} />
    <Route path="/admin/deposits" element={<AdminDepositsPage />} />
    <Route path="/admin/withdrawals" element={<AdminWithdrawalsPage />} />
    <Route path="/admin/adjustments" element={<AdminAdjustmentsPage />} />
    <Route path="/admin/assets" element={<AdminAssetsPage />} />
    <Route path="/admin/pairs" element={<AdminPairsPage />} />
    <Route path="/admin/market-settings" element={<AdminMarketSettingsPage />} />
    <Route path="/admin/trades" element={<AdminTradesPage />} />
    <Route path="/admin/transactions" element={<AdminTransactionsPage />} />
    <Route path="/admin/notifications" element={<AdminNotificationsPage />} />
    <Route path="/admin/referrals" element={<AdminReferralsPage />} />
    <Route path="/admin/admins" element={<AdminRolesPage />} />
    <Route path="/admin/audit-logs" element={<AdminAuditLogsPage />} />
    <Route path="/admin/security" element={<AdminSecurityPage />} />
    <Route path="*" element={<Navigate to="/admin" replace />} />
  </Routes>
);

const HostAwareRoutes: React.FC = () => {
  const { currentProfile, isAdmin, authLoading } = useAppState();
  const location = useLocation();
  const hostMode = getCurrentFrontendHostMode();
  const hostConfig = getFrontendHostConfig();

  if (hostMode === 'admin') {
    if (authLoading) {
      return <AdminSessionLoadingView />;
    }

    if (!currentProfile) {
      return (
        <Routes>
          <Route path="/register" element={<Navigate to="/login" replace />} />
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/login" element={<LoginPage adminHost />} />
          <Route path="*" element={<LoginPage adminHost />} />
        </Routes>
      );
    }

    if (!isAdmin) {
      return <AdminHostDeniedView />;
    }

    return <AdminRoutesOnly />;
  }

  if (hostMode === 'main') {
    const isAdminRoute =
      location.pathname === '/admin' || location.pathname.startsWith('/admin/');
    if (isAdminRoute || (currentProfile && isAdmin)) {
      const targetUrl = buildAdminPortalRedirectUrl(
        location.pathname,
        location.search,
        hostConfig
      );
      return (
        <ExternalRedirectView
          targetUrl={targetUrl}
          message="Administrators access the platform via the dedicated administration domain..."
        />
      );
    }

    return (
      <Routes>
        {/* Public */}
        <Route path="/" element={<LandingPage />} />
        <Route path="/handbook" element={<HandbookPage />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />

        {/* Customer */}
        <Route path="/overview" element={<DashboardPage />} />
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/markets" element={<MarketsPage />} />
        <Route path="/markets/:symbol" element={<MarketDetailPage />} />
        <Route path="/trade" element={<TradingPage />} />
        <Route path="/wallets" element={<WalletPage mode="wallets" />} />
        <Route path="/wallets/:symbol" element={<AssetWalletDetailPage />} />
        <Route path="/wallet" element={<WalletPage mode="wallets" />} />
        <Route path="/deposit" element={<WalletPage mode="deposit" />} />
        <Route path="/withdraw" element={<WalletPage mode="withdraw" />} />
        <Route path="/portfolio" element={<PortfolioPage />} />
        <Route path="/transactions" element={<TransactionsPage />} />
        <Route path="/kyc" element={<KycPage />} />
        <Route path="/referrals" element={<ReferralsPage />} />
        <Route path="/notifications" element={<NotificationsPage />} />
        <Route path="/settings" element={<SettingsPage />} />

        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    );
  }

  return (
    <Routes>
      {/* Public */}
      <Route path="/" element={<LandingPage />} />
      <Route path="/handbook" element={<HandbookPage />} />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />

      {/* Customer */}
      <Route path="/overview" element={<DashboardPage />} />
      <Route path="/dashboard" element={<DashboardPage />} />
      <Route path="/markets" element={<MarketsPage />} />
      <Route path="/markets/:symbol" element={<MarketDetailPage />} />
      <Route path="/trade" element={<TradingPage />} />
      <Route path="/wallets" element={<WalletPage mode="wallets" />} />
      <Route path="/wallets/:symbol" element={<AssetWalletDetailPage />} />
      <Route path="/wallet" element={<WalletPage mode="wallets" />} />
      <Route path="/deposit" element={<WalletPage mode="deposit" />} />
      <Route path="/withdraw" element={<WalletPage mode="withdraw" />} />
      <Route path="/portfolio" element={<PortfolioPage />} />
      <Route path="/transactions" element={<TransactionsPage />} />
      <Route path="/kyc" element={<KycPage />} />
      <Route path="/referrals" element={<ReferralsPage />} />
      <Route path="/notifications" element={<NotificationsPage />} />
      <Route path="/settings" element={<SettingsPage />} />

      {/* Admin */}
      <Route path="/admin" element={<AdminDashboardPage />} />
      <Route path="/admin/customers" element={<AdminCustomersPage />} />
      <Route path="/admin/kyc" element={<AdminKycPage />} />
      <Route path="/admin/deposits" element={<AdminDepositsPage />} />
      <Route path="/admin/withdrawals" element={<AdminWithdrawalsPage />} />
      <Route path="/admin/adjustments" element={<AdminAdjustmentsPage />} />
      <Route path="/admin/assets" element={<AdminAssetsPage />} />
      <Route path="/admin/pairs" element={<AdminPairsPage />} />
      <Route path="/admin/market-settings" element={<AdminMarketSettingsPage />} />
      <Route path="/admin/trades" element={<AdminTradesPage />} />
      <Route path="/admin/transactions" element={<AdminTransactionsPage />} />
      <Route path="/admin/notifications" element={<AdminNotificationsPage />} />
      <Route path="/admin/referrals" element={<AdminReferralsPage />} />
      <Route path="/admin/admins" element={<AdminRolesPage />} />
      <Route path="/admin/audit-logs" element={<AdminAuditLogsPage />} />
      <Route path="/admin/security" element={<AdminSecurityPage />} />

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
};

export default function App() {
  return (
    <AppStateProvider>
      <BrowserRouter>
        <HostAwareRoutes />
      </BrowserRouter>
    </AppStateProvider>
  );
}
