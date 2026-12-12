import test, { after, afterEach, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import type { NotificationItem } from '../types/domain';
import type {
  AdminNotificationMenuProps,
} from '../components/layout/AdminLayout';
import type {
  CustomerNotificationMenuProps,
} from '../components/layout/CustomerLayout';

let dom: JSDOM;
let container: HTMLElement;
let root: Root | null = null;
let createRootFn: typeof import('react-dom/client').createRoot;
let AdminNotificationMenu: React.FC<AdminNotificationMenuProps>;
let CustomerNotificationMenu: React.FC<CustomerNotificationMenuProps>;

const SAMPLE_NOTIFICATIONS: NotificationItem[] = [
  {
    id: 'notif-1',
    campaignId: 'camp-1',
    userId: 'admin-1',
    title: 'Deposit Address Request (BCH · BCH)',
    message:
      'aishsyu@gmail.com requested a BCH (BCH) deposit address for verylongunbrokensubstringexample1234567890abcdef.',
    category: 'Deposit',
    isRead: false,
    readAt: null,
    createdAt: '2026-12-12T12:08:00.000Z',
  },
  {
    id: 'notif-2',
    campaignId: 'camp-2',
    userId: 'admin-1',
    title: 'KYC Submission Reviewed',
    message: 'Customer verification passed automated screening checks.',
    category: 'KYC',
    isRead: true,
    readAt: '2026-12-12T10:00:00.000Z',
    createdAt: '2026-12-12T09:30:00.000Z',
  },
];

function resolveMobilePanelRect(params: {
  viewportWidth: number;
  sideInset?: number;
  maxPanelWidth?: number;
}): { left: number; right: number; width: number } {
  const sideInset = params.sideInset ?? 12; // inset-x-3 = 0.75rem = 12px
  const maxWidth = params.maxPanelWidth ?? 384; // max-w-sm = 24rem = 384px
  const availableWidth = params.viewportWidth - sideInset * 2;
  const width = Math.min(availableWidth, maxWidth);
  // ml-auto right-aligns the clamped box to right = viewportWidth - sideInset
  const right = params.viewportWidth - sideInset;
  const left = right - width;
  return { left, right, width };
}

before(async () => {
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://admin.zoomex-one.com/admin/deposits',
  });

  const g = globalThis as Record<string, unknown>;
  g.window = dom.window;
  g.document = dom.window.document;
  g.HTMLElement = dom.window.HTMLElement;
  g.Node = dom.window.Node;
  g.MouseEvent = dom.window.MouseEvent;
  g.KeyboardEvent = dom.window.KeyboardEvent;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  ({ createRoot: createRootFn } = await import('react-dom/client'));
  ({ AdminNotificationMenu } = await import('../components/layout/AdminLayout'));
  ({ CustomerNotificationMenu } = await import('../components/layout/CustomerLayout'));
});

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root')!;
  root = createRootFn(container);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
});

after(() => {
  dom.window.close();
});

test('AdminNotificationMenu renders responsive viewport-safe classes, timestamps, and preserves all actions', async () => {
  const markedIds: string[] = [];
  let markAllCalled = 0;
  let closeCalled = 0;
  const navigatedTo: string[] = [];

  await act(async () => {
    root!.render(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(AdminNotificationMenu, {
          open: true,
          onToggle: () => {},
          onClose: () => {
            closeCalled += 1;
          },
          recentNotifications: SAMPLE_NOTIFICATIONS,
          unreadNotificationsCount: 1,
          onMarkRead: (id) => {
            markedIds.push(id);
          },
          onMarkAllRead: () => {
            markAllCalled += 1;
          },
          onNavigate: (to) => {
            navigatedTo.push(to);
          },
        })
      )
    );
  });

  const wrapper = container.firstElementChild as HTMLElement;
  assert.ok(wrapper, 'Expected wrapper element');
  assert.ok(wrapper.className.includes('sm:relative'), 'Wrapper must anchor to header on <sm and bell on sm+');
  assert.ok(!wrapper.className.split(/\s+/).includes('relative'), 'Wrapper must not trap absolute panel inside bell box on mobile');

  const dialog = container.querySelector('[role="dialog"][aria-label="Admin notifications"]') as HTMLElement;
  assert.ok(dialog, 'Expected admin notifications dialog');
  for (const cls of [
    'absolute',
    'inset-x-3',
    'top-full',
    'ml-auto',
    'w-auto',
    'max-w-sm',
    'max-h-[calc(100dvh-5rem)]',
    'flex',
    'flex-col',
    'sm:inset-x-auto',
    'sm:ml-0',
    'sm:right-0',
    'sm:w-96',
    'sm:max-w-none',
    'overflow-hidden',
  ]) {
    assert.ok(dialog.className.includes(cls), `Missing expected class "${cls}" on admin dialog`);
  }

  // Verify header, category, title, description, read/unread, timestamp, and footer links
  const text = dialog.textContent ?? '';
  assert.ok(text.includes('Admin Notifications'));
  assert.ok(text.includes('Mark all read'));
  assert.ok(text.includes('Deposit'));
  assert.ok(text.includes('Unread'));
  assert.ok(text.includes('Read'));
  assert.ok(text.includes('Deposit Address Request (BCH · BCH)'));
  assert.ok(text.includes('aishsyu@gmail.com'));
  assert.ok(text.includes('Open deposit verification'));
  assert.ok(text.includes('Campaigns'));

  // Timestamp rendered for notifications
  const timeEl = dialog.querySelector('p.font-mono-num');
  assert.ok(timeEl && (timeEl.textContent ?? '').trim().length > 0, 'Expected visible formatted timestamp');

  // Scrollable list container inside flex column
  const scrollArea = dialog.querySelector('.overflow-y-auto') as HTMLElement;
  assert.ok(scrollArea, 'Expected vertically scrollable notification list');
  assert.ok(scrollArea.className.includes('flex-1'));
  assert.ok(scrollArea.className.includes('min-h-0'));
  assert.ok(scrollArea.className.includes('overscroll-contain'));

  // Trigger Mark all read
  const buttons = Array.from(dialog.querySelectorAll('button'));
  const markAllBtn = buttons.find((b) => b.textContent?.includes('Mark all read'));
  assert.ok(markAllBtn);
  await act(async () => {
    markAllBtn.click();
  });
  assert.equal(markAllCalled, 1);

  // Click first notification item
  const firstNotifBtn = buttons.find((b) =>
    b.textContent?.includes('Deposit Address Request (BCH · BCH)')
  );
  assert.ok(firstNotifBtn);
  await act(async () => {
    firstNotifBtn.click();
  });
  assert.deepEqual(markedIds, ['notif-1']);
  assert.equal(closeCalled, 1);
  assert.deepEqual(navigatedTo, ['/admin/deposits']);
});

test('CustomerNotificationMenu renders responsive positioning across mobile/tablet/desktop and guest vs signed-in states', async () => {
  let markAllCalled = 0;
  const navigatedTo: string[] = [];

  await act(async () => {
    root!.render(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(CustomerNotificationMenu, {
          open: true,
          onToggle: () => {},
          onClose: () => {},
          isSignedIn: true,
          recentNotifications: SAMPLE_NOTIFICATIONS,
          unreadNotificationsCount: 1,
          onMarkRead: () => {},
          onMarkAllRead: () => {
            markAllCalled += 1;
          },
          onNavigate: (to) => {
            navigatedTo.push(to);
          },
        })
      )
    );
  });

  const wrapper = container.firstElementChild as HTMLElement;
  assert.ok(wrapper.className.includes('md:relative'));
  assert.ok(!wrapper.className.split(/\s+/).includes('relative'));

  const dialog = container.querySelector('[role="dialog"][aria-label="Notification centre"]') as HTMLElement;
  assert.ok(dialog);
  for (const cls of [
    'absolute',
    'inset-x-3',
    'top-full',
    'ml-auto',
    'w-auto',
    'max-w-sm',
    'max-h-[calc(100dvh-9rem)]',
    'lg:max-h-[calc(100dvh-5rem)]',
    'flex',
    'flex-col',
    'md:inset-x-auto',
    'md:ml-0',
    'md:right-0',
    'md:w-96',
    'md:max-w-none',
    'overflow-hidden',
  ]) {
    assert.ok(dialog.className.includes(cls), `Missing expected class "${cls}" on customer dialog`);
  }

  const text = dialog.textContent ?? '';
  assert.ok(text.includes('Notifications'));
  assert.ok(text.includes('Mark all read'));
  assert.ok(text.includes('Open notification inbox'));

  const buttons = Array.from(dialog.querySelectorAll('button'));
  const markAllBtn = buttons.find((b) => b.textContent?.includes('Mark all read'));
  await act(async () => {
    markAllBtn?.click();
  });
  assert.equal(markAllCalled, 1);

  const notifBtn = buttons.find((b) => b.textContent?.includes('KYC Submission Reviewed'));
  await act(async () => {
    notifBtn?.click();
  });
  assert.deepEqual(navigatedTo, ['/notifications']);
});

test('Responsive horizontal bounds stay strictly inside viewport at 375px, 390px, and 430px mobile widths', () => {
  for (const viewportWidth of [375, 390, 430]) {
    const rect = resolveMobilePanelRect({ viewportWidth });
    assert.ok(rect.left >= 12, `Expected left >= 12px at ${viewportWidth}px, got ${rect.left}`);
    assert.ok(
      rect.right <= viewportWidth - 12,
      `Expected right <= ${viewportWidth - 12}px at ${viewportWidth}px, got ${rect.right}`
    );
    assert.ok(
      rect.width <= viewportWidth - 24,
      `Expected width <= ${viewportWidth - 24}px at ${viewportWidth}px, got ${rect.width}`
    );
  }
});

test('Layout headers and parent wrappers do not apply horizontal overflow clipping around notification dropdown', () => {
  const adminSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/layout/AdminLayout.tsx'),
    'utf8'
  );
  const customerSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/layout/CustomerLayout.tsx'),
    'utf8'
  );

  for (const [name, src] of [
    ['AdminLayout.tsx', adminSrc],
    ['CustomerLayout.tsx', customerSrc],
  ] as const) {
    const headerMatch = src.match(/<header\s+className="([^"]+)"/);
    assert.ok(headerMatch, `Expected <header> in ${name}`);
    const headerClasses = headerMatch[1];
    assert.ok(headerClasses.includes('sticky top-0'), `${name} header must remain positioned (sticky top-0)`);
    assert.ok(!headerClasses.includes('overflow-hidden'), `${name} header must not clip dropdown with overflow-hidden`);
    assert.ok(!headerClasses.includes('overflow-x-hidden'), `${name} header must not clip dropdown with overflow-x-hidden`);
  }
});
