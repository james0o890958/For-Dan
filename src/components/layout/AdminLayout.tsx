import React, { useEffect, useRef, useState } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import {
  Activity,
  ArrowLeftRight,
  ArrowUpRight,
  Bell,
  CheckCheck,
  Coins,
  FileCheck2,
  Gift,
  History,
  Landmark,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  Radio,
  ReceiptText,
  Scale,
  ShieldCheck,
  Sliders,
  Sun,
  UserCog,
  Users,
  X,
} from 'lucide-react';
import { useAppState } from '../../context/AppStateContext';
import type { NotificationItem } from '../../types/domain';
import { exchangeService } from '../../services/platformService';
import { getCurrentFrontendHostMode, getFrontendHostConfig } from '../../utils/hostnameRouting';

const ADMIN_NAV = [
  { to: '/admin', label: 'Admin Dashboard', icon: LayoutDashboard, end: true },
  { to: '/admin/customers', label: 'Customers', icon: Users },
  { to: '/admin/kyc', label: 'KYC Management', icon: FileCheck2 },
  { to: '/admin/deposits', label: 'Deposits', icon: Landmark },
  { to: '/admin/withdrawals', label: 'Withdrawals', icon: ArrowUpRight },
  { to: '/admin/adjustments', label: 'Ledger Adjustments', icon: Scale },
  { to: '/admin/assets', label: 'Assets', icon: Coins },
  { to: '/admin/pairs', label: 'Trading Pairs', icon: Sliders },
  { to: '/admin/market-settings', label: 'Market Settings', icon: Radio },
  { to: '/admin/trades', label: 'Orders & Trades', icon: ArrowLeftRight },
  { to: '/admin/transactions', label: 'Transactions', icon: ReceiptText },
  { to: '/admin/notifications', label: 'Notifications', icon: Bell },
  { to: '/admin/referrals', label: 'Referrals', icon: Gift },
  { to: '/admin/admins', label: 'Admin Roles', icon: UserCog },
  { to: '/admin/audit-logs', label: 'Audit Logs', icon: History },
  { to: '/admin/security', label: 'Security & Login Activity', icon: ShieldCheck },
];

function formatNotificationTimestamp(iso?: string | null): string {
  if (!iso) return '';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return '';
  return parsed.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export interface AdminNotificationMenuProps {
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  recentNotifications: NotificationItem[];
  unreadNotificationsCount: number;
  onMarkRead: (id: string) => void | Promise<void>;
  onMarkAllRead: () => void | Promise<void>;
  onNavigate: (to: string) => void;
  containerRef?: React.RefObject<HTMLDivElement | null>;
}

export const AdminNotificationMenu: React.FC<AdminNotificationMenuProps> = ({
  open,
  onToggle,
  onClose,
  recentNotifications,
  unreadNotificationsCount,
  onMarkRead,
  onMarkAllRead,
  onNavigate,
  containerRef,
}) => (
  <div ref={containerRef} className="sm:relative">
    <button
      type="button"
      onClick={onToggle}
      aria-label="Open admin notifications"
      aria-expanded={open}
      className="relative p-2 rounded-full hover:bg-[#E8EAEE] dark:hover:bg-[#242528] min-h-[40px] min-w-[40px] flex items-center justify-center"
    >
      <Bell className="w-5 h-5" />
      {unreadNotificationsCount > 0 && (
        <span className="absolute top-1 right-1 min-w-[16px] h-4 px-1 rounded bg-[#F0525E] text-white text-[10px] font-mono-num font-bold flex items-center justify-center">
          {unreadNotificationsCount}
        </span>
      )}
    </button>

    {open && (
      <div
        role="dialog"
        aria-label="Admin notifications"
        className="absolute inset-x-3 top-full mt-1.5 ml-auto w-auto max-w-sm max-h-[calc(100dvh-5rem)] flex flex-col sm:inset-x-auto sm:ml-0 sm:right-0 sm:w-96 sm:max-w-none rounded-xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#2A2C34] shadow-xl z-50 overflow-hidden"
      >
        <div className="px-4 py-3 border-b border-[#E2E4E9] dark:border-[#22242A] flex items-center justify-between gap-2 shrink-0 min-w-0">
          <span className="text-xs font-semibold truncate">Admin Notifications</span>
          {unreadNotificationsCount > 0 && (
            <button
              type="button"
              onClick={() => {
                void onMarkAllRead();
              }}
              className="inline-flex items-center gap-1 shrink-0 whitespace-nowrap text-[11px] font-medium text-[#004AE2] dark:text-[#60A5FA] hover:underline"
            >
              <CheckCheck className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Mark all read</span>
            </button>
          )}
        </div>

        <div className="flex-1 min-h-0 max-h-72 overflow-y-auto overscroll-contain divide-y divide-[#E2E4E9] dark:divide-[#1E2026]">
          {recentNotifications.length === 0 ? (
            <div className="p-4 text-xs text-[#686D76] dark:text-[#7E828A]">
              No notifications recorded yet.
            </div>
          ) : (
            recentNotifications.map((item) => {
              const formattedTime = formatNotificationTimestamp(item.createdAt);
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    void onMarkRead(item.id);
                    onClose();
                    onNavigate(
                      item.category === 'Deposit'
                        ? '/admin/deposits'
                        : '/admin/notifications'
                    );
                  }}
                  className="w-full text-left px-4 py-3 hover:bg-[#F4F5F7] dark:hover:bg-[#1A1C21] transition-colors min-w-0"
                >
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <span className="text-[11px] font-semibold text-[#004AE2] dark:text-[#60A5FA] truncate">
                      {item.category}
                    </span>
                    <span className="text-[11px] text-[#686D76] dark:text-[#7E828A] shrink-0 whitespace-nowrap">
                      {item.isRead ? 'Read' : 'Unread'}
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs font-semibold break-words [overflow-wrap:anywhere]">
                    {item.title}
                  </p>
                  <p className="mt-0.5 text-[11px] text-[#686D76] dark:text-[#7E828A] line-clamp-2 break-words [overflow-wrap:anywhere]">
                    {item.message}
                  </p>
                  {formattedTime && (
                    <p className="mt-1 text-[10px] font-mono-num text-[#686D76] dark:text-[#7E828A] truncate">
                      {formattedTime}
                    </p>
                  )}
                </button>
              );
            })
          )}
        </div>

        <div className="px-4 py-2.5 bg-[#F4F5F7] dark:bg-[#101114] border-t border-[#E2E4E9] dark:border-[#22242A] flex items-center justify-between gap-3 text-xs shrink-0 min-w-0">
          <Link
            to="/admin/deposits"
            onClick={onClose}
            className="font-medium text-[#004AE2] dark:text-[#60A5FA] hover:underline truncate"
          >
            Open deposit verification
          </Link>
          <Link
            to="/admin/notifications"
            onClick={onClose}
            className="font-medium text-[#686D76] dark:text-[#9CA0A8] hover:underline shrink-0 whitespace-nowrap"
          >
            Campaigns
          </Link>
        </div>
      </div>
    )}
  </div>
);

export const AdminLayout: React.FC<{
  title: string;
  children: React.ReactNode;
}> = ({ title, children }) => {
  const {
    theme,
    toggleTheme,
    currentProfile,
    currentRole,
    isAdmin,
    logout,
    currentUserNotifications,
    unreadNotificationsCount,
    markNotificationRead,
    markAllNotificationsRead,
  } = useAppState();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const notifContainerRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const hostMode = getCurrentFrontendHostMode();
  const { mainOrigin } = getFrontendHostConfig();
  const recentNotifications = currentUserNotifications.slice(0, 6);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (
        notifOpen &&
        notifContainerRef.current &&
        !notifContainerRef.current.contains(e.target as Node)
      ) {
        setNotifOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setNotifOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [notifOpen]);

  if (!currentProfile || !isAdmin) {
    return (
      <div className="min-h-screen bg-[#F4F5F7] dark:bg-[#0B0C0E] text-[#111214] dark:text-[#F4F5F7] flex items-center justify-center p-4">
        <div className="max-w-md w-full rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] p-6 text-center">
          <h1 className="text-lg font-semibold">Administrator Access Required</h1>
          <p className="mt-2 text-sm text-[#686D76] dark:text-[#7E828A]">
            Customer accounts cannot access administrative tools. Sign in with an authorized operator account to continue.
          </p>
          <div className="mt-5 flex flex-wrap justify-center gap-3">
            <Link
              to="/login"
              className="px-5 py-2.5 rounded-full bg-[#004AE2] text-white text-sm font-semibold"
            >
              Sign in
            </Link>
            {hostMode === 'admin' ? (
              <a
                href={mainOrigin}
                className="px-5 py-2.5 rounded-full bg-[#E8EAEE] dark:bg-[#242528] text-sm font-medium"
              >
                Customer Portal
              </a>
            ) : (
              <Link
                to="/overview"
                className="px-5 py-2.5 rounded-full bg-[#E8EAEE] dark:bg-[#242528] text-sm font-medium"
              >
                Customer Dashboard
              </Link>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#F4F5F7] dark:bg-[#0B0C0E] text-[#111214] dark:text-[#F4F5F7] flex">
      {/* Desktop Admin Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:shrink-0 border-r border-[#E2E4E9] dark:border-[#22242A] bg-white dark:bg-[#111215]">
        <div className="px-5 py-5 border-b border-[#E2E4E9] dark:border-[#22242A]">
          <p className="text-sm font-semibold">Administration</p>
          <p className="mt-0.5 text-xs text-[#686D76] dark:text-[#7E828A]">
            {exchangeService.getRoleLabel(currentRole)}
          </p>
        </div>

        <nav aria-label="Admin navigation" className="flex-1 p-3 space-y-0.5 overflow-y-auto">
          {ADMIN_NAV.map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) =>
                  `flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-colors whitespace-nowrap ${
                    isActive
                      ? 'bg-[#004AE2] text-white'
                      : 'text-[#4B5059] dark:text-[#9CA0A8] hover:bg-[#F4F5F7] dark:hover:bg-[#1A1C20] hover:text-[#111214] dark:hover:text-white'
                  }`
                }
              >
                <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{item.label}</span>
              </NavLink>
            );
          })}
        </nav>

        <div className="p-3 border-t border-[#E2E4E9] dark:border-[#22242A] space-y-2">
          {hostMode === 'admin' ? (
            <a
              href={mainOrigin}
              className="flex items-center justify-center gap-2 w-full py-2.5 rounded-full bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold hover:opacity-90"
            >
              <Activity className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Customer Portal</span>
            </a>
          ) : (
            <Link
              to="/overview"
              className="flex items-center justify-center gap-2 w-full py-2.5 rounded-full bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold hover:opacity-90"
            >
              <Activity className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Customer View</span>
            </Link>
          )}
        </div>
      </aside>

      {/* Mobile Admin Drawer */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/70"
            onClick={() => setDrawerOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-72 max-w-[85vw] bg-white dark:bg-[#141518] h-full flex flex-col border-r border-[#E2E4E9] dark:border-[#22242A]">
            <div className="flex items-center justify-between px-4 py-4 border-b border-[#E2E4E9] dark:border-[#22242A]">
              <div>
                <p className="text-sm font-semibold">Administration</p>
                <p className="text-xs text-[#686D76] dark:text-[#7E828A]">
                  {exchangeService.getRoleLabel(currentRole)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close admin menu"
                className="p-2 rounded-lg"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
              {ADMIN_NAV.map((item) => {
                const Icon = item.icon;
                return (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    end={item.end}
                    onClick={() => setDrawerOpen(false)}
                    className={({ isActive }) =>
                      `flex items-center gap-3 px-3 py-3 rounded-xl text-sm font-medium ${
                        isActive
                          ? 'bg-[#004AE2] text-white'
                          : 'text-[#4B5059] dark:text-[#9CA0A8] hover:bg-[#F4F5F7] dark:hover:bg-[#1C1E24]'
                      }`
                    }
                  >
                    <Icon className="w-4 h-4" />
                    <span>{item.label}</span>
                  </NavLink>
                );
              })}
            </nav>
            <div className="p-3 border-t border-[#E2E4E9] dark:border-[#22242A] space-y-2">
              {hostMode === 'admin' ? (
                <a
                  href={mainOrigin}
                  onClick={() => setDrawerOpen(false)}
                  className="block text-center w-full py-2.5 rounded-full bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold"
                >
                  Customer Portal
                </a>
              ) : (
                <Link
                  to="/overview"
                  onClick={() => setDrawerOpen(false)}
                  className="block text-center w-full py-2.5 rounded-full bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold"
                >
                  Customer View
                </Link>
              )}
              <button
                type="button"
                onClick={async () => {
                  await logout();
                  setDrawerOpen(false);
                  navigate('/login');
                }}
                className="w-full flex items-center justify-center gap-2 py-2.5 rounded-full bg-[#242528] text-white text-xs font-semibold"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Sign out</span>
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Viewport */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="sticky top-0 z-30 h-14 px-4 lg:px-6 flex items-center justify-between gap-4 bg-[#F4F5F7]/95 dark:bg-[#0B0C0E]/95 backdrop-blur-md border-b border-[#E2E4E9] dark:border-[#1E2026]">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              aria-label="Open admin navigation"
              className="lg:hidden p-2 -ml-2 rounded-lg min-h-[44px] min-w-[44px] flex items-center justify-center"
            >
              <Menu className="w-5 h-5" />
            </button>
            <h1 className="text-base sm:text-lg font-semibold truncate">{title}</h1>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span className="hidden sm:inline-block text-xs text-[#686D76] dark:text-[#7E828A] whitespace-nowrap">
              {currentProfile.fullName} · {exchangeService.getRoleLabel(currentRole)}
            </span>

            <AdminNotificationMenu
              open={notifOpen}
              onToggle={() => setNotifOpen((prev) => !prev)}
              onClose={() => setNotifOpen(false)}
              recentNotifications={recentNotifications}
              unreadNotificationsCount={unreadNotificationsCount}
              onMarkRead={markNotificationRead}
              onMarkAllRead={markAllNotificationsRead}
              onNavigate={(to) => navigate(to)}
              containerRef={notifContainerRef}
            />

            <button
              type="button"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              className="p-2 rounded-full hover:bg-[#E8EAEE] dark:hover:bg-[#242528] min-h-[40px] min-w-[40px] flex items-center justify-center"
            >
              {theme === 'dark' ? <Sun className="w-5 h-5" /> : <Moon className="w-5 h-5" />}
            </button>
            <button
              type="button"
              onClick={async () => {
                await logout();
                navigate('/login');
              }}
              aria-label="Sign out"
              className="p-2 rounded-full hover:bg-[#E8EAEE] dark:hover:bg-[#242528] min-h-[40px] min-w-[40px] flex items-center justify-center"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </header>

        <main className="flex-1 w-full max-w-7xl mx-auto px-4 lg:px-6 py-5">{children}</main>
      </div>
    </div>
  );
};
