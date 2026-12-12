import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  disableWebPushNotifications,
  enableWebPushNotifications,
  formatPushStatusLabel,
  isValidVapidPublicKey,
  IOS_HOMESCREEN_NOTIFICATION_MESSAGE,
  resolvePushState,
  shouldShowIosHomeScreenHint,
  unsubscribePushBestEffortOnLogout,
  urlBase64ToUint8Array,
  type BrowserPushEnv,
  type PushSubscriptionLike,
} from './webPushClient';

function createFakeSubscription(endpoint = 'https://fcm.googleapis.com/fcm/send/test-1'): PushSubscriptionLike & {
  unsubscribed: boolean;
} {
  const sub = {
    endpoint,
    unsubscribed: false,
    toJSON: () => ({
      endpoint,
      keys: {
        p256dh: 'BOr7TestPublicKeyPayloadValue1234567890abcdefghijklmnopqrstuvwxyz',
        auth: 'AuthSecretValue123456',
      },
    }),
    unsubscribe: async () => {
      sub.unsubscribed = true;
      return true;
    },
  };
  return sub;
}

function createFakeBrowserEnv(options?: {
  permission?: NotificationPermission;
  requestPermissionResult?: NotificationPermission;
  existingSub?: PushSubscriptionLike | null;
  newSub?: PushSubscriptionLike;
  userAgent?: string;
  standalone?: boolean;
  missingPushManager?: boolean;
  onRequestPermission?: () => void;
}): {
  env: BrowserPushEnv;
  getSubscribedCalls: () => number;
  getPermissionRequested: () => boolean;
} {
  let permission: NotificationPermission = options?.permission ?? 'default';
  let currentSub: PushSubscriptionLike | null = options?.existingSub ?? null;
  let subscribeCalls = 0;
  let permissionRequested = false;

  const registration = {
    pushManager: {
      getSubscription: async () => currentSub,
      subscribe: async () => {
        subscribeCalls += 1;
        currentSub = options?.newSub ?? createFakeSubscription();
        return currentSub;
      },
    },
  };

  const env: BrowserPushEnv = {
    windowObj: options?.missingPushManager
      ? { isSecureContext: true }
      : {
          isSecureContext: true,
          PushManager: function PushManager() {},
          matchMedia: () => ({ matches: Boolean(options?.standalone) }),
        },
    navigatorObj: {
      userAgent: options?.userAgent ?? 'Mozilla/5.0 Chrome/126.0.0.0',
      standalone: options?.standalone,
      serviceWorker: options?.missingPushManager
        ? undefined
        : {
            register: async () => registration,
            getRegistration: async () => registration,
            ready: Promise.resolve(registration),
          },
    },
    notificationObj: {
      get permission() {
        return permission;
      },
      requestPermission: async () => {
        permissionRequested = true;
        options?.onRequestPermission?.();
        permission = options?.requestPermissionResult ?? 'granted';
        return permission;
      },
    },
  };

  return {
    env,
    getSubscribedCalls: () => subscribeCalls,
    getPermissionRequested: () => permissionRequested,
  };
}

test('UI states map accurately to On, Off, Blocked by browser, and Not supported', async () => {
  const active = createFakeBrowserEnv({
    permission: 'granted',
    existingSub: createFakeSubscription(),
  });
  const sOn = await resolvePushState(active.env);
  assert.equal(sOn.status, 'on');
  assert.equal(formatPushStatusLabel(sOn.status), 'On');
  assert.equal(active.getPermissionRequested(), false);

  const off = createFakeBrowserEnv({ permission: 'default', existingSub: null });
  const sOff = await resolvePushState(off.env);
  assert.equal(sOff.status, 'off');
  assert.equal(formatPushStatusLabel(sOff.status), 'Off');
  assert.equal(off.getPermissionRequested(), false);

  const blocked = createFakeBrowserEnv({ permission: 'denied', existingSub: null });
  const sBlocked = await resolvePushState(blocked.env);
  assert.equal(sBlocked.status, 'blocked');
  assert.equal(formatPushStatusLabel(sBlocked.status), 'Blocked by browser');

  const unsupported = createFakeBrowserEnv({ missingPushManager: true });
  const sUnsupported = await resolvePushState(unsupported.env);
  assert.equal(sUnsupported.status, 'not_supported');
  assert.equal(formatPushStatusLabel(sUnsupported.status), 'Not supported');
});

test('iPhone non-standalone shows exact Home Screen guidance and hides it once standalone', async () => {
  const iphoneBrowser = createFakeBrowserEnv({
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
    standalone: false,
    missingPushManager: true,
  });
  const stateBrowser = await resolvePushState(iphoneBrowser.env);
  assert.equal(stateBrowser.iosInstallRequired, true);
  assert.equal(stateBrowser.status, 'not_supported');
  assert.equal(
    IOS_HOMESCREEN_NOTIFICATION_MESSAGE,
    'Add this site to your Home Screen to get notifications.'
  );

  const iphoneStandalone = createFakeBrowserEnv({
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
    standalone: true,
  });
  assert.equal(shouldShowIosHomeScreenHint(iphoneStandalone.env), false);
});

test('enableWebPushNotifications requests permission only on toggle click and posts to POST /api/push/subscribe', async () => {
  const fake = createFakeBrowserEnv({ permission: 'default', requestPermissionResult: 'granted' });
  const posted: unknown[] = [];

  const result = await enableWebPushNotifications({
    env: fake.env,
    getPublicKeyFn: async () => {
      const validBuf = Buffer.alloc(65);
      validBuf[0] = 0x04;
      return {
        ok: true,
        message: 'ok',
        data: { publicKey: validBuf.toString('base64url') },
      };
    },
    subscribeApiFn: async (subscription) => {
      posted.push(subscription);
      return { ok: true, message: 'ok' };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 'on');
  assert.equal(fake.getPermissionRequested(), true);
  assert.equal(fake.getSubscribedCalls(), 1);
  assert.equal(posted.length, 1);

  // If user denies permission, never subscribes or calls backend
  const deniedFake = createFakeBrowserEnv({ permission: 'default', requestPermissionResult: 'denied' });
  const deniedResult = await enableWebPushNotifications({
    env: deniedFake.env,
    getPublicKeyFn: async () => {
      throw new Error('Should not fetch public key when permission is denied');
    },
    subscribeApiFn: async () => {
      throw new Error('Should not subscribe when permission is denied');
    },
  });
  assert.equal(deniedResult.ok, false);
  assert.equal(deniedResult.status, 'blocked');
});

test('disableWebPushNotifications unsubscribes browser and invokes DELETE /api/push/subscribe', async () => {
  const sub = createFakeSubscription('https://fcm.googleapis.com/fcm/send/device-disable');
  const fake = createFakeBrowserEnv({ permission: 'granted', existingSub: sub });
  const deletedEndpoints: string[] = [];

  const res = await disableWebPushNotifications({
    env: fake.env,
    unsubscribeApiFn: async (endpoint) => {
      deletedEndpoints.push(endpoint);
      return { ok: true, message: 'removed' };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, 'off');
  assert.equal(sub.unsubscribed, true);
  assert.deepEqual(deletedEndpoints, ['https://fcm.googleapis.com/fcm/send/device-disable']);
});

test('13: Logout cleanup is best-effort, calls DELETE /api/push/subscribe, and never blocks or fails on errors/hangs', async () => {
  const sub = createFakeSubscription('https://fcm.googleapis.com/fcm/send/device-logout');
  const fake = createFakeBrowserEnv({ permission: 'granted', existingSub: sub });
  const deletedEndpoints: string[] = [];

  // Failing DELETE must resolve cleanly without throwing
  await unsubscribePushBestEffortOnLogout({
    env: fake.env,
    unsubscribeApiFn: async (endpoint) => {
      deletedEndpoints.push(endpoint);
      throw new Error('NETWORK_DOWN');
    },
    timeoutMs: 200,
  });
  assert.equal(sub.unsubscribed, true);
  assert.deepEqual(deletedEndpoints, ['https://fcm.googleapis.com/fcm/send/device-logout']);

  // Hanging DELETE must resolve cleanly at timeoutMs without hanging logout
  const subHanging = createFakeSubscription('https://fcm.googleapis.com/fcm/send/device-hang');
  const fakeHanging = createFakeBrowserEnv({ permission: 'granted', existingSub: subHanging });
  const started = Date.now();
  await unsubscribePushBestEffortOnLogout({
    env: fakeHanging.env,
    unsubscribeApiFn: () => new Promise(() => undefined),
    timeoutMs: 40,
  });
  assert.ok(Date.now() - started < 500, 'Hanging DELETE must never delay logout beyond bounded timeout');
});

test('urlBase64ToUint8Array decodes VAPID base64url key cleanly and public sw.js validates click URLs', async () => {
  const validKeyBuf = Buffer.alloc(65);
  validKeyBuf[0] = 0x04;
  const sampleKey = validKeyBuf.toString('base64url');
  const bytes = urlBase64ToUint8Array(sampleKey);
  assert.equal(bytes.length, 65);
  assert.equal(bytes[0], 0x04);

  const swSource = await fs.readFile(path.resolve(process.cwd(), 'public', 'sw.js'), 'utf8');
  assert.match(swSource, /addEventListener\('push'/);
  assert.match(swSource, /addEventListener\('notificationclick'/);
  assert.match(swSource, /resolved\.origin !== self\.location\.origin/);
  assert.doesNotMatch(swSource, /addEventListener\('fetch'/);
});

test('isValidVapidPublicKey validates valid, malformed, missing, and incorrect key lengths correctly', () => {
  // Valid 65-byte uncompressed P-256 public key starting with 0x04
  const validBuf = Buffer.alloc(65);
  validBuf[0] = 0x04;
  const validKey = validBuf.toString('base64url');
  assert.equal(isValidVapidPublicKey(validKey), true);

  // Missing keys
  assert.equal(isValidVapidPublicKey(''), false);
  assert.equal(isValidVapidPublicKey(null), false);
  assert.equal(isValidVapidPublicKey(undefined), false);
  assert.equal(isValidVapidPublicKey('   '), false);

  // Malformed keys (invalid base64 / special chars)
  assert.equal(isValidVapidPublicKey('invalid!!!key'), false);

  // Incorrect key lengths & formatting
  const shortBuf = Buffer.alloc(32);
  shortBuf[0] = 0x04;
  assert.equal(isValidVapidPublicKey(shortBuf.toString('base64url')), false);

  const buf64 = Buffer.alloc(64);
  buf64[0] = 0x04;
  assert.equal(isValidVapidPublicKey(buf64.toString('base64url')), false);

  const wrongStartBuf = Buffer.alloc(65);
  wrongStartBuf[0] = 0x02; // compressed key prefix instead of 0x04
  assert.equal(isValidVapidPublicKey(wrongStartBuf.toString('base64url')), false);
});

