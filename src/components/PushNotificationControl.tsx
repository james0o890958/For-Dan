import React, { useEffect, useState } from 'react';
import { Bell } from 'lucide-react';
import {
  disableWebPushNotifications,
  enableWebPushNotifications,
  formatPushStatusLabel,
  getCurrentPushOrigin,
  IOS_HOMESCREEN_NOTIFICATION_MESSAGE,
  isIosDevice,
  resolvePushState,
  type PushStateSnapshot,
} from '../utils/webPushClient';

interface PushNotificationControlProps {
  scopeLabel: 'customer' | 'admin';
  userKey?: string | null;
}

export const PushNotificationControl: React.FC<PushNotificationControlProps> = ({
  scopeLabel,
  userKey,
}) => {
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
  const [iosDevice, setIosDevice] = useState(false);
  const [currentOrigin, setCurrentOrigin] = useState('');

  useEffect(() => {
    let active = true;

    const refresh = async () => {
      const [snapshot] = await Promise.all([resolvePushState()]);
      if (!active) return;
      setPushState(snapshot);
      setIosDevice(isIosDevice());
      setCurrentOrigin(getCurrentPushOrigin());
    };

    void refresh();

    const handleVisibility = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void refresh();
      }
    };
    const handleFocus = () => {
      void refresh();
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleFocus);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }

    return () => {
      active = false;
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', handleFocus);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [userKey]);

  const fallbackHost = scopeLabel === 'admin' ? 'admin.zoomex-one.com' : 'zoomex-one.com';
  const originDisplay = currentOrigin || fallbackHost;

  const descriptionText =
    pushState.status === 'on'
      ? scopeLabel === 'admin'
        ? `Real-time admin browser push alerts are active for ${originDisplay}.`
        : 'Real-time account and transaction alerts are active on this device.'
      : pushState.status === 'blocked'
        ? 'Notifications are blocked in your browser settings. Allow notifications for this site to turn them on.'
        : pushState.iosInstallRequired
          ? IOS_HOMESCREEN_NOTIFICATION_MESSAGE
          : pushState.status === 'not_supported'
            ? 'Web push notifications are not supported in this browser.'
            : scopeLabel === 'admin'
              ? `Enable alerts on ${originDisplay} to receive push notifications for new customer deposit address requests and operations updates.`
              : 'Get instant alerts on this device when account, deposit, withdrawal, or trade updates happen.';

  const handleToggle = async () => {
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
  };

  return (
    <div
      data-testid="push-notification-control"
      className="rounded-xl bg-[#F4F5F7] dark:bg-[#0B0C0E] border border-[#E2E4E9] dark:border-[#22242A] p-4 space-y-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-2.5 min-w-0 flex-1">
          <Bell className="w-4 h-4 shrink-0 mt-0.5 text-[#004AE2] dark:text-[#60A5FA]" />
          <div className="min-w-0 space-y-1">
            <p className="text-xs font-semibold">
              {scopeLabel === 'admin' ? 'Admin Browser Push Notifications' : 'Push Notifications'}
            </p>
            <p className="text-[11px] text-[#686D76] dark:text-[#7E828A] leading-relaxed">
              {descriptionText}
            </p>
            {(pushState.iosInstallRequired || iosDevice) && (
              <p className="text-[11px] text-[#4B5059] dark:text-[#9CA0A8] leading-relaxed">
                iPhone/iPad: Push permissions apply separately to each site address. Add{' '}
                <span className="font-mono-num font-semibold text-[#111214] dark:text-[#F4F5F7]">
                  {originDisplay}
                </span>{' '}
                to your Home Screen, open it from the Home Screen icon, and tap Turn on notifications here.
              </p>
            )}
            {!pushState.iosInstallRequired && !iosDevice && scopeLabel === 'admin' && (
              <p className="text-[11px] text-[#686D76] dark:text-[#7E828A]">
                Site origin:{' '}
                <span className="font-mono-num font-medium text-[#111214] dark:text-[#F4F5F7]">
                  {originDisplay}
                </span>
              </p>
            )}
          </div>
        </div>
        <span
          data-testid="push-notification-status"
          className={`text-xs font-semibold shrink-0 ${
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
          onClick={() => void handleToggle()}
          className={`px-4 min-h-11 sm:min-h-9 rounded-full text-xs font-semibold disabled:opacity-55 ${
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
  );
};
