import { exchangeApi } from '../services/exchangeApi';

export type PushUiStatus = 'on' | 'off' | 'blocked' | 'not_supported';

export interface SerializedPushSubscription {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface PushSubscriptionLike {
  endpoint: string;
  toJSON(): {
    endpoint?: string;
    keys?: {
      p256dh?: string;
      auth?: string;
    };
  };
  unsubscribe(): Promise<boolean>;
}

export interface ServiceWorkerRegistrationLike {
  pushManager: {
    getSubscription(): Promise<PushSubscriptionLike | null>;
    subscribe(options: {
      userVisibleOnly: boolean;
      applicationServerKey: BufferSource | string;
    }): Promise<PushSubscriptionLike>;
  };
}

export interface BrowserPushEnv {
  windowObj?: {
    isSecureContext?: boolean;
    PushManager?: unknown;
    matchMedia?: (query: string) => { matches: boolean };
  } | null;
  navigatorObj?: {
    userAgent?: string;
    standalone?: boolean;
    serviceWorker?: {
      register: (scriptURL: string, options?: { scope?: string }) => Promise<ServiceWorkerRegistrationLike>;
      getRegistration: (clientURL?: string) => Promise<ServiceWorkerRegistrationLike | undefined>;
      ready?: Promise<ServiceWorkerRegistrationLike>;
    };
  } | null;
  notificationObj?: {
    permission?: NotificationPermission;
    requestPermission?: () => Promise<NotificationPermission>;
  } | null;
}

export interface PushStateSnapshot {
  supported: boolean;
  permission: NotificationPermission | 'unsupported';
  subscribed: boolean;
  status: PushUiStatus;
  endpoint: string | null;
  iosInstallRequired: boolean;
}

export interface PushActionResult {
  ok: boolean;
  status: PushUiStatus;
  message: string;
  endpoint?: string | null;
}

export const IOS_HOMESCREEN_NOTIFICATION_MESSAGE =
  'Add this site to your Home Screen to get notifications.';

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData =
    typeof atob === 'function'
      ? atob(base64)
      : Buffer.from(base64, 'base64').toString('binary');
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function isValidVapidPublicKey(rawKey: unknown): boolean {
  if (typeof rawKey !== 'string') return false;
  const trimmed = rawKey.trim();
  if (!trimmed || /[\r\n\0\s]/.test(trimmed)) return false;
  if (!/^[A-Za-z0-9_-]+=*$/.test(trimmed)) return false;

  try {
    const padding = '='.repeat((4 - (trimmed.length % 4)) % 4);
    const base64 = (trimmed + padding).replace(/-/g, '+').replace(/_/g, '/');
    let bytes: Uint8Array;
    if (typeof atob === 'function') {
      const binary = atob(base64);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
    } else if (typeof Buffer !== 'undefined') {
      bytes = new Uint8Array(Buffer.from(base64, 'base64'));
    } else {
      return false;
    }

    if (bytes.length !== 65 || bytes[0] !== 0x04) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function getEnvRefs(env?: BrowserPushEnv) {
  const windowObj =
    env?.windowObj !== undefined
      ? env.windowObj
      : typeof window !== 'undefined'
        ? (window as unknown as BrowserPushEnv['windowObj'])
        : null;
  const navigatorObj =
    env?.navigatorObj !== undefined
      ? env.navigatorObj
      : typeof navigator !== 'undefined'
        ? (navigator as unknown as BrowserPushEnv['navigatorObj'])
        : null;
  const notificationObj =
    env?.notificationObj !== undefined
      ? env.notificationObj
      : typeof Notification !== 'undefined'
        ? Notification
        : null;

  return { windowObj, navigatorObj, notificationObj };
}

export function isIosDevice(env?: BrowserPushEnv): boolean {
  const { navigatorObj } = getEnvRefs(env);
  const ua = navigatorObj?.userAgent ?? '';
  return /iphone|ipad|ipod/i.test(ua);
}

export function isStandaloneDisplayMode(env?: BrowserPushEnv): boolean {
  const { windowObj, navigatorObj } = getEnvRefs(env);
  if (navigatorObj?.standalone === true) return true;
  try {
    return windowObj?.matchMedia?.('(display-mode: standalone)')?.matches === true;
  } catch {
    return false;
  }
}

export function shouldShowIosHomeScreenHint(env?: BrowserPushEnv): boolean {
  return isIosDevice(env) && !isStandaloneDisplayMode(env);
}

export function isPushSupported(env?: BrowserPushEnv): boolean {
  const { windowObj, navigatorObj, notificationObj } = getEnvRefs(env);
  if (!windowObj || !navigatorObj || !notificationObj) return false;
  if (windowObj.isSecureContext === false) return false;
  if (!navigatorObj.serviceWorker) return false;
  if (!('PushManager' in windowObj) || !windowObj.PushManager) return false;
  return typeof notificationObj.requestPermission === 'function';
}

export function getCurrentPushOrigin(env?: BrowserPushEnv): string {
  const { windowObj } = getEnvRefs(env);
  if (windowObj && 'location' in windowObj && windowObj.location && typeof (windowObj.location as { origin?: string }).origin === 'string') {
    return (windowObj.location as { origin: string }).origin;
  }
  if (typeof window !== 'undefined' && window.location && window.location.origin) {
    return window.location.origin;
  }
  return '';
}


export function formatPushStatusLabel(status: PushUiStatus): string {
  switch (status) {
    case 'on':
      return 'On';
    case 'blocked':
      return 'Blocked by browser';
    case 'not_supported':
      return 'Not supported';
    case 'off':
    default:
      return 'Off';
  }
}

export function serializePushSubscription(
  subscription: PushSubscriptionLike
): SerializedPushSubscription | null {
  const json = subscription.toJSON();
  const endpoint = (json.endpoint ?? subscription.endpoint ?? '').trim();
  const p256dh = json.keys?.p256dh?.trim() ?? '';
  const auth = json.keys?.auth?.trim() ?? '';
  if (!endpoint || !p256dh || !auth) return null;
  return {
    endpoint,
    keys: { p256dh, auth },
  };
}

export async function resolvePushState(env?: BrowserPushEnv): Promise<PushStateSnapshot> {
  const iosInstallRequired = shouldShowIosHomeScreenHint(env);
  const supported = isPushSupported(env);
  const { navigatorObj, notificationObj } = getEnvRefs(env);

  if (!supported || !notificationObj || !navigatorObj?.serviceWorker) {
    return {
      supported: false,
      permission: notificationObj?.permission ?? 'unsupported',
      subscribed: false,
      status: 'not_supported',
      endpoint: null,
      iosInstallRequired,
    };
  }

  const permission = notificationObj.permission ?? 'default';
  if (permission === 'denied') {
    return {
      supported: true,
      permission: 'denied',
      subscribed: false,
      status: 'blocked',
      endpoint: null,
      iosInstallRequired,
    };
  }

  try {
    const registration =
      (await navigatorObj.serviceWorker.getRegistration('/')) ??
      (await navigatorObj.serviceWorker.getRegistration());
    const subscription = registration ? await registration.pushManager.getSubscription() : null;
    if (permission === 'granted' && subscription) {
      return {
        supported: true,
        permission,
        subscribed: true,
        status: 'on',
        endpoint: subscription.endpoint || null,
        iosInstallRequired,
      };
    }
  } catch {
    // Fall back to off state if service worker lookup fails
  }

  return {
    supported: true,
    permission,
    subscribed: false,
    status: 'off',
    endpoint: null,
    iosInstallRequired,
  };
}

export async function enableWebPushNotifications(deps?: {
  env?: BrowserPushEnv;
  getPublicKeyFn?: () => Promise<{ ok: boolean; status?: number; message: string; data?: { publicKey: string } }>;
  subscribeApiFn?: (
    subscription: SerializedPushSubscription
  ) => Promise<{ ok: boolean; status?: number; message: string }>;
}): Promise<PushActionResult> {
  const env = deps?.env;
  if (!isPushSupported(env)) {
    return {
      ok: false,
      status: 'not_supported',
      message: shouldShowIosHomeScreenHint(env)
        ? IOS_HOMESCREEN_NOTIFICATION_MESSAGE
        : 'Web push notifications are not supported on this browser.',
    };
  }

  const { navigatorObj, notificationObj } = getEnvRefs(env);
  if (!navigatorObj?.serviceWorker || !notificationObj?.requestPermission) {
    return {
      ok: false,
      status: 'not_supported',
      message: 'Web push notifications are not supported on this browser.',
    };
  }

  let permission: NotificationPermission = notificationObj.permission ?? 'default';
  if (permission !== 'granted') {
    permission = await notificationObj.requestPermission();
  }

  if (permission === 'denied') {
    return {
      ok: false,
      status: 'blocked',
      message: 'Notifications are blocked by your browser settings.',
    };
  }

  if (permission !== 'granted') {
    return {
      ok: false,
      status: 'off',
      message: 'Notification permission was not granted.',
    };
  }

  const getPublicKeyFn = deps?.getPublicKeyFn ?? (() => exchangeApi.getPushPublicKey());
  const subscribeApiFn = deps?.subscribeApiFn ?? ((sub) => exchangeApi.subscribePush(sub));

  let createdNewSubscription = false;
  let subscription: PushSubscriptionLike | null = null;

  try {
    const registered = await navigatorObj.serviceWorker.register('/sw.js', { scope: '/' });
    const registration = navigatorObj.serviceWorker.ready
      ? await navigatorObj.serviceWorker.ready.catch(() => registered)
      : registered;

    subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      const keyRes = await getPublicKeyFn();
      if (!keyRes.ok || !keyRes.data?.publicKey || !isValidVapidPublicKey(keyRes.data.publicKey)) {
        return {
          ok: false,
          status: 'off',
          message: keyRes.message || 'Server VAPID public key is missing or invalid.',
        };
      }
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(keyRes.data.publicKey),
      });
      createdNewSubscription = true;
    }

    const serialized = serializePushSubscription(subscription);
    if (!serialized) {
      if (createdNewSubscription) {
        await subscription.unsubscribe().catch(() => false);
      }
      return {
        ok: false,
        status: 'off',
        message: 'Browser returned an incomplete push subscription.',
      };
    }

    const apiRes = await subscribeApiFn(serialized);
    if (!apiRes.ok) {
      if (createdNewSubscription) {
        await subscription.unsubscribe().catch(() => false);
      }
      return {
        ok: false,
        status: 'off',
        message: apiRes.message || 'Unable to save notification subscription.',
      };
    }

    return {
      ok: true,
      status: 'on',
      endpoint: serialized.endpoint,
      message: 'Push notifications are turned on for this device.',
    };
  } catch (err) {
    if (createdNewSubscription && subscription) {
      await subscription.unsubscribe().catch(() => false);
    }
    return {
      ok: false,
      status: 'off',
      message:
        err instanceof Error && err.message
          ? err.message
          : 'Unable to enable push notifications on this browser.',
    };
  }
}

export async function disableWebPushNotifications(deps?: {
  env?: BrowserPushEnv;
  unsubscribeApiFn?: (
    endpoint: string
  ) => Promise<{ ok: boolean; status?: number; message: string }>;
}): Promise<PushActionResult> {
  const { navigatorObj } = getEnvRefs(deps?.env);
  if (!navigatorObj?.serviceWorker) {
    return {
      ok: false,
      status: 'not_supported',
      message: 'Web push notifications are not supported on this browser.',
    };
  }

  const unsubscribeApiFn = deps?.unsubscribeApiFn ?? ((endpoint) => exchangeApi.unsubscribePush(endpoint));

  try {
    const registration =
      (await navigatorObj.serviceWorker.getRegistration('/')) ??
      (await navigatorObj.serviceWorker.getRegistration());
    const subscription = registration ? await registration.pushManager.getSubscription() : null;
    if (!subscription) {
      return {
        ok: true,
        status: 'off',
        endpoint: null,
        message: 'Push notifications are turned off on this device.',
      };
    }

    const endpoint = subscription.endpoint;
    await subscription.unsubscribe().catch(() => false);
    if (endpoint) {
      const apiRes = await unsubscribeApiFn(endpoint);
      if (!apiRes.ok) {
        return {
          ok: false,
          status: 'off',
          endpoint: null,
          message: apiRes.message || 'Turned off on this browser, though server cleanup failed.',
        };
      }
    }

    return {
      ok: true,
      status: 'off',
      endpoint: null,
      message: 'Push notifications turned off for this device.',
    };
  } catch {
    return {
      ok: false,
      status: 'off',
      endpoint: null,
      message: 'Unable to disable push notifications cleanly.',
    };
  }
}

export async function unsubscribePushBestEffortOnLogout(deps?: {
  env?: BrowserPushEnv;
  unsubscribeApiFn?: (endpoint: string) => Promise<unknown>;
  timeoutMs?: number;
}): Promise<void> {
  const { navigatorObj } = getEnvRefs(deps?.env);
  if (!navigatorObj?.serviceWorker) return;

  const timeoutMs = deps?.timeoutMs ?? 500;
  const unsubscribeApiFn =
    deps?.unsubscribeApiFn ??
    ((endpoint: string) => exchangeApi.unsubscribePush(endpoint));

  const cleanup = async () => {
    try {
      const registration =
        (await navigatorObj.serviceWorker!.getRegistration('/')) ??
        (await navigatorObj.serviceWorker!.getRegistration());
      if (!registration?.pushManager) return;

      const subscription = await registration.pushManager.getSubscription();
      if (!subscription) return;

      const endpoint = subscription.endpoint;
      await subscription.unsubscribe().catch(() => false);
      if (endpoint) {
        await Promise.resolve(unsubscribeApiFn(endpoint)).catch(() => undefined);
      }
    } catch {
      // Best-effort only: logout must never fail or reject because of push cleanup
    }
  };

  await Promise.race([
    cleanup(),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}
