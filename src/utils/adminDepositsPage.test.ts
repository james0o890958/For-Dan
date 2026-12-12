import test, { after, afterEach, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import type { NetworkConfig, Profile } from '../types/domain';
import type { AdminDepositsWorkspaceProps } from '../features/admin/AdminDepositsPage';

type AssignPayload = Parameters<AdminDepositsWorkspaceProps['assignDepositAddress']>[0];

let dom: JSDOM;
let container: HTMLElement;
let root: Root | null = null;
let createRootFn: typeof import('react-dom/client').createRoot;
let AdminDepositsWorkspace: React.FC<AdminDepositsWorkspaceProps>;

const BASE_NETWORKS: NetworkConfig[] = [
  {
    id: 'net-btc',
    code: 'BTC',
    name: 'Bitcoin Network',
    assetSymbol: 'BTC',
    requiredConfirmations: 2,
    minDeposit: 0.0005,
    minWithdrawal: 0.001,
    networkFee: 0.0002,
    platformFee: 0,
    addressPattern: '^(bc1|[13])[a-zA-HJ-NP-Z0-9]{25,62}$',
    memoRequired: false,
    isDepositEnabled: true,
    isWithdrawalEnabled: true,
    updatedAt: '2026-12-01T00:00:00Z',
  },
  {
    id: 'net-usdt-erc20',
    code: 'ERC-20',
    name: 'Ethereum (ERC-20)',
    assetSymbol: 'USDT',
    requiredConfirmations: 12,
    minDeposit: 10,
    minWithdrawal: 20,
    networkFee: 4,
    platformFee: 0,
    addressPattern: '^0x[a-fA-F0-9]{40}$',
    memoRequired: false,
    isDepositEnabled: true,
    isWithdrawalEnabled: true,
    updatedAt: '2026-12-01T00:00:00Z',
  },
  {
    id: 'net-usdt-trc20',
    code: 'TRC-20',
    name: 'TRON (TRC-20)',
    assetSymbol: 'USDT',
    requiredConfirmations: 20,
    minDeposit: 10,
    minWithdrawal: 20,
    networkFee: 1,
    platformFee: 0,
    addressPattern: '^T[1-9A-HJ-NP-Za-km-z]{33}$',
    memoRequired: false,
    isDepositEnabled: true,
    isWithdrawalEnabled: true,
    updatedAt: '2026-12-01T00:00:00Z',
  },
];

const TEST_PROFILE: Profile = {
  id: 'user-1',
  publicUserId: '100001',
  email: 'customer@example.com',
  fullName: 'Test Customer',
  phone: null,
  twoFactorEnabled: false,
  accountStatus: 'active',
  kycStatus: 'approved',
  preferredLanguage: 'en',
  referralCode: null,
  createdAt: '2026-12-01T00:00:00Z',
};

function makeProps(
  overrides: Partial<AdminDepositsWorkspaceProps> = {}
): AdminDepositsWorkspaceProps {
  return {
    deposits: [],
    networks: BASE_NETWORKS,
    ledgerTransactions: [],
    profiles: [TEST_PROFILE],
    depositAddresses: [],
    receivingAddresses: [],
    manualPurchaseOrders: [],
    confirmDepositFinality: async () => ({ ok: true, message: 'ok' }),
    reviewDeposit: async () => ({ ok: true, message: 'ok' }),
    updateNetworkConfig: async () => ({ ok: true, message: 'ok' }),
    assignDepositAddress: async () => ({ ok: true, message: 'Assigned deposit address.' }),
    saveReceivingAddress: async () => ({ ok: true, message: 'ok' }),
    toggleReceivingAddressStatus: async () => ({ ok: true, message: 'ok' }),
    ...overrides,
  };
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(
    dom.window.HTMLSelectElement.prototype,
    'value'
  );
  descriptor?.set?.call(select, value);
  select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(
    dom.window.HTMLInputElement.prototype,
    'value'
  );
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

async function openAddressesTab(): Promise<void> {
  const buttons = Array.from(container.querySelectorAll('button'));
  const tabButton = buttons.find((b) =>
    b.textContent?.includes('Deposit & Receiving Addresses')
  );
  assert.ok(tabButton, 'Deposit & Receiving Addresses tab button should exist');
  await act(async () => {
    tabButton.click();
  });
}

before(async () => {
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://admin.example.com/admin/deposits',
  });
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    InputEvent: dom.window.InputEvent,
    MouseEvent: dom.window.MouseEvent,
  });

  const reactDomClient = await import('react-dom/client');
  createRootFn = reactDomClient.createRoot;
  const mod = await import('../features/admin/AdminDepositsPage');
  AdminDepositsWorkspace = mod.AdminDepositsWorkspace;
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

test('switching from USDT/ERC-20 to BTC/BTC updates network state and submits BTC/BTC without stale ERC-20', async () => {
  const submittedPayloads: AssignPayload[] = [];
  const props = makeProps({
    assignDepositAddress: async (payload) => {
      submittedPayloads.push(payload);
      return { ok: true, message: 'Deposit address assigned.' };
    },
  });

  await act(async () => {
    root!.render(React.createElement(AdminDepositsWorkspace, props));
  });
  await openAddressesTab();

  const assetSelect = container.querySelector('#admin-ast') as HTMLSelectElement;
  const networkSelect = container.querySelector('#admin-net') as HTMLSelectElement;
  const addressInput = container.querySelector('#admin-addr') as HTMLInputElement;
  const assignForm = addressInput.closest('form') as HTMLFormElement;

  assert.equal(assetSelect.value, 'USDT');
  assert.equal(networkSelect.value, 'ERC-20');

  await act(async () => {
    setSelectValue(assetSelect, 'BTC');
  });

  assert.equal(assetSelect.value, 'BTC');
  assert.equal(networkSelect.value, 'BTC');

  await act(async () => {
    setInputValue(addressInput, 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh');
  });
  await act(async () => {
    assignForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });

  assert.equal(submittedPayloads.length, 1);
  assert.deepEqual(submittedPayloads[0], {
    userId: 'user-1',
    assetSymbol: 'BTC',
    networkCode: 'BTC',
    address: 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh',
    memoOrTag: '',
  });
});

test('switching from BTC/BTC back to USDT/ERC-20 updates network state and submits USDT/ERC-20', async () => {
  const submittedPayloads: AssignPayload[] = [];
  const props = makeProps({
    assignDepositAddress: async (payload) => {
      submittedPayloads.push(payload);
      return { ok: true, message: 'Deposit address assigned.' };
    },
  });

  await act(async () => {
    root!.render(React.createElement(AdminDepositsWorkspace, props));
  });
  await openAddressesTab();

  const assetSelect = container.querySelector('#admin-ast') as HTMLSelectElement;
  const networkSelect = container.querySelector('#admin-net') as HTMLSelectElement;
  const addressInput = container.querySelector('#admin-addr') as HTMLInputElement;
  const assignForm = addressInput.closest('form') as HTMLFormElement;

  await act(async () => {
    setSelectValue(assetSelect, 'BTC');
  });
  assert.equal(assetSelect.value, 'BTC');
  assert.equal(networkSelect.value, 'BTC');

  await act(async () => {
    setSelectValue(assetSelect, 'USDT');
  });
  assert.equal(assetSelect.value, 'USDT');
  assert.equal(networkSelect.value, 'ERC-20');

  await act(async () => {
    setInputValue(addressInput, '0x71C7656EC7ab88b098defB751B7401B5f6d8976F');
  });
  await act(async () => {
    assignForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });

  assert.equal(submittedPayloads.length, 1);
  assert.deepEqual(submittedPayloads[0], {
    userId: 'user-1',
    assetSymbol: 'USDT',
    networkCode: 'ERC-20',
    address: '0x71C7656EC7ab88b098defB751B7401B5f6d8976F',
    memoOrTag: '',
  });
});

test('prevents stale network code submission after choosing TRC-20 then switching to BTC, and blocks unconfigured asset/network submission', async () => {
  const submittedPayloads: AssignPayload[] = [];
  const props = makeProps({
    assignDepositAddress: async (payload) => {
      submittedPayloads.push(payload);
      return { ok: true, message: 'Deposit address assigned.' };
    },
  });

  await act(async () => {
    root!.render(React.createElement(AdminDepositsWorkspace, props));
  });
  await openAddressesTab();

  const assetSelect = container.querySelector('#admin-ast') as HTMLSelectElement;
  const networkSelect = container.querySelector('#admin-net') as HTMLSelectElement;
  const addressInput = container.querySelector('#admin-addr') as HTMLInputElement;
  const assignForm = addressInput.closest('form') as HTMLFormElement;

  // Select TRC-20 on USDT first, then switch asset to BTC
  await act(async () => {
    setSelectValue(networkSelect, 'TRC-20');
  });
  assert.equal(networkSelect.value, 'TRC-20');

  await act(async () => {
    setSelectValue(assetSelect, 'BTC');
  });
  assert.equal(networkSelect.value, 'BTC');

  await act(async () => {
    setInputValue(addressInput, 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh');
  });
  await act(async () => {
    assignForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });

  assert.equal(submittedPayloads.length, 1);
  assert.equal(submittedPayloads[0].networkCode, 'BTC');

  // Switch to ETH (which is not present in BASE_NETWORKS) and attempt submit
  await act(async () => {
    setSelectValue(assetSelect, 'ETH');
  });
  assert.equal(assetSelect.value, 'ETH');
  assert.equal(networkSelect.value, '');

  await act(async () => {
    setInputValue(addressInput, '0x71C7656EC7ab88b098defB751B7401B5f6d8976F');
  });
  await act(async () => {
    assignForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });

  // Still only 1 valid submission; invalid ETH submission was blocked before calling assignDepositAddress
  assert.equal(submittedPayloads.length, 1);
  const statusEl = container.querySelector('[role="status"]');
  assert.ok(statusEl?.textContent?.includes('not configured for ETH'));
});

test('defensive useEffect resets addrNetworkCode when networks configuration changes and drops the selected network', async () => {
  const submittedPayloads: AssignPayload[] = [];
  const initialProps = makeProps({
    assignDepositAddress: async (payload) => {
      submittedPayloads.push(payload);
      return { ok: true, message: 'Deposit address assigned.' };
    },
  });

  await act(async () => {
    root!.render(React.createElement(AdminDepositsWorkspace, initialProps));
  });
  await openAddressesTab();

  const networkSelect = container.querySelector('#admin-net') as HTMLSelectElement;
  const addressInput = container.querySelector('#admin-addr') as HTMLInputElement;
  const assignForm = addressInput.closest('form') as HTMLFormElement;

  await act(async () => {
    setSelectValue(networkSelect, 'TRC-20');
  });
  assert.equal(networkSelect.value, 'TRC-20');

  // Re-render with TRC-20 removed from networks config
  const updatedProps = makeProps({
    networks: BASE_NETWORKS.filter((n) => n.code !== 'TRC-20'),
    assignDepositAddress: initialProps.assignDepositAddress,
  });

  await act(async () => {
    root!.render(React.createElement(AdminDepositsWorkspace, updatedProps));
  });

  assert.equal(networkSelect.value, 'ERC-20');

  await act(async () => {
    setInputValue(addressInput, '0x71C7656EC7ab88b098defB751B7401B5f6d8976F');
  });
  await act(async () => {
    assignForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });

  assert.equal(submittedPayloads.length, 1);
  assert.equal(submittedPayloads[0].assetSymbol, 'USDT');
  assert.equal(submittedPayloads[0].networkCode, 'ERC-20');
});

test('Admin Address Requests section shows customer details, pending banner, and pre-fills assignment form cleanly', async () => {
  const submittedPayloads: AssignPayload[] = [];
  const props = makeProps({
    depositAddressRequests: [
      {
        id: 'dar-1',
        userId: 'user-1',
        customerEmail: 'customer@example.com',
        customerFullName: 'Test Customer',
        customerPublicUserId: '100001',
        assetSymbol: 'BTC',
        networkCode: 'BTC',
        status: 'PENDING',
        assignedAddressId: null,
        fulfilledBy: null,
        fulfilledAt: null,
        createdAt: '2026-12-12T01:00:00Z',
        updatedAt: '2026-12-12T01:00:00Z',
      },
      {
        id: 'dar-2',
        userId: 'user-1',
        customerEmail: 'customer@example.com',
        customerFullName: 'Test Customer',
        customerPublicUserId: '100001',
        assetSymbol: 'USDT',
        networkCode: 'TRC-20',
        status: 'FULFILLED',
        assignedAddressId: 'addr-1',
        fulfilledBy: 'admin-1',
        fulfilledAt: '2026-12-11T12:00:00Z',
        createdAt: '2026-12-11T11:00:00Z',
        updatedAt: '2026-12-11T12:00:00Z',
      },
    ],
    assignDepositAddress: async (payload) => {
      submittedPayloads.push(payload);
      return { ok: true, message: 'Deposit address assigned.' };
    },
  });

  await act(async () => {
    root!.render(React.createElement(AdminDepositsWorkspace, props));
  });

  // Pending banner visible on default queue tab and opens addresses tab on click
  const banner = container.querySelector('[data-testid="pending-address-requests-banner"]');
  assert.ok(banner);
  assert.ok(banner.textContent?.includes('1 pending deposit address request'));
  const reviewBtn = Array.from(banner.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('Review Address Requests')
  ) as HTMLButtonElement;
  assert.ok(reviewBtn);
  await act(async () => {
    reviewBtn.click();
  });

  const requestsSection = container.querySelector('[data-testid="admin-address-requests"]');
  assert.ok(requestsSection);
  assert.ok(requestsSection.textContent?.includes('Test Customer'));
  assert.ok(requestsSection.textContent?.includes('customer@example.com'));
  assert.ok(requestsSection.textContent?.includes('BTC'));
  assert.ok(requestsSection.textContent?.includes('PENDING'));
  assert.ok(requestsSection.textContent?.includes('FULFILLED'));

  const assignPrefillBtn = Array.from(requestsSection.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('Assign Address')
  ) as HTMLButtonElement;
  assert.ok(assignPrefillBtn);
  await act(async () => {
    assignPrefillBtn.click();
  });

  const customerSelect = container.querySelector('#admin-cust') as HTMLSelectElement;
  const assetSelect = container.querySelector('#admin-ast') as HTMLSelectElement;
  const networkSelect = container.querySelector('#admin-net') as HTMLSelectElement;
  const addressInput = container.querySelector('#admin-addr') as HTMLInputElement;
  const assignForm = addressInput.closest('form') as HTMLFormElement;

  assert.equal(customerSelect.value, 'user-1');
  assert.equal(assetSelect.value, 'BTC');
  assert.equal(networkSelect.value, 'BTC');

  await act(async () => {
    setInputValue(addressInput, 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh');
  });
  await act(async () => {
    assignForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });

  assert.equal(submittedPayloads.length, 1);
  assert.deepEqual(submittedPayloads[0], {
    userId: 'user-1',
    assetSymbol: 'BTC',
    networkCode: 'BTC',
    address: 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh',
    memoOrTag: '',
    requestId: 'dar-1',
  });
});

