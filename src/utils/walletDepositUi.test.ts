import test, { after, afterEach, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import type { DepositAddress, NetworkConfig } from '../types/domain';
import type { WalletDepositTabProps } from '../features/customer/WalletPage';
import { getDepositNetworkGuidance } from './depositGuidance';

let dom: JSDOM;
let container: HTMLElement;
let root: Root | null = null;
let createRootFn: typeof import('react-dom/client').createRoot;
let WalletDepositTab: React.FC<WalletDepositTabProps>;

const TEST_NETWORKS: NetworkConfig[] = [
  {
    id: 'net-btc',
    code: 'BTC',
    name: 'Bitcoin Network',
    assetSymbol: 'BTC',
    requiredConfirmations: 3,
    minDeposit: 0.0005,
    minWithdrawal: 0.001,
    networkFee: 0.00015,
    platformFee: 0,
    addressPattern: '^(bc1|[13])[a-zA-HJ-NP-Z0-9]{25,62}$',
    memoRequired: false,
    isDepositEnabled: true,
    isWithdrawalEnabled: true,
    updatedAt: '2026-12-01T00:00:00Z',
  },
  {
    id: 'net-eth',
    code: 'ETH',
    name: 'Ethereum Mainnet',
    assetSymbol: 'ETH',
    requiredConfirmations: 12,
    minDeposit: 0.01,
    minWithdrawal: 0.02,
    networkFee: 0.002,
    platformFee: 0,
    addressPattern: '^0x[a-fA-F0-9]{40}$',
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
    minDeposit: 25,
    minWithdrawal: 50,
    networkFee: 4.5,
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
  {
    id: 'net-xrp',
    code: 'XRP',
    name: 'XRP Ledger',
    assetSymbol: 'XRP',
    requiredConfirmations: 1,
    minDeposit: 10,
    minWithdrawal: 20,
    networkFee: 0.25,
    platformFee: 0,
    addressPattern: '^r[1-9A-HJ-NP-Za-km-z]{24,34}$',
    memoRequired: true,
    isDepositEnabled: true,
    isWithdrawalEnabled: true,
    updatedAt: '2026-12-01T00:00:00Z',
  },
];

const TEST_ADDRESSES: DepositAddress[] = [
  {
    id: 'addr-btc',
    userId: 'user-1',
    assetSymbol: 'BTC',
    networkCode: 'BTC',
    custodyVaultId: 'vault-btc-1',
    address: 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh',
    memoOrTag: null,
    createdAt: '2026-12-01T00:00:00Z',
  },
  {
    id: 'addr-usdt-trc20',
    userId: 'user-1',
    assetSymbol: 'USDT',
    networkCode: 'TRC-20',
    custodyVaultId: 'vault-usdt-trc20-1',
    address: 'TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE',
    memoOrTag: null,
    createdAt: '2026-12-01T00:00:00Z',
  },
  {
    id: 'addr-xrp',
    userId: 'user-1',
    assetSymbol: 'XRP',
    networkCode: 'XRP',
    custodyVaultId: 'vault-xrp-1',
    address: 'rDsbeomae4FXwgQTJp9Rs64Qg9vDiTCdBv',
    memoOrTag: '987654321',
    createdAt: '2026-12-01T00:00:00Z',
  },
];

function makeProps(overrides: Partial<WalletDepositTabProps> = {}): WalletDepositTabProps {
  return {
    accountStatus: 'active',
    networks: TEST_NETWORKS,
    depositAddresses: [],
    deposits: [],
    requestDepositAddress: async () => ({ ok: true, message: 'Address requested.' }),
    submitDeposit: async () => ({
      ok: true,
      message: 'Deposit submitted successfully and queued for admin verification.',
    }),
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

before(async () => {
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://app.example.com/deposit',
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
  const mod = await import('../features/customer/WalletPage');
  WalletDepositTab = mod.WalletDepositTab;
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

test('getDepositNetworkGuidance returns accurate asset and network instructions for BTC, ETH, USDT, and XRP', () => {
  const btc = getDepositNetworkGuidance(TEST_NETWORKS[0], 'BTC', 'BTC');
  assert.match(btc.sendOnlyInstruction, /Bitcoin \(BTC\) on the Bitcoin Network/);
  assert.match(btc.minimumDepositNote, /0\.0005 BTC/);
  assert.match(btc.reviewNotice, /3 network confirmations and manual review/);

  const eth = getDepositNetworkGuidance(TEST_NETWORKS[1], 'ETH', 'ETH');
  assert.match(eth.sendOnlyInstruction, /Ether \(ETH\) on Ethereum Mainnet/);

  const usdtTrc20 = getDepositNetworkGuidance(TEST_NETWORKS[3], 'USDT', 'TRC-20');
  assert.match(usdtTrc20.sendOnlyInstruction, /TRON \(TRC-20\)/);
  assert.match(usdtTrc20.sendOnlyInstruction, /Do not send USDT over Ethereum \(ERC-20\)/);

  const xrp = getDepositNetworkGuidance(TEST_NETWORKS[4], 'XRP', 'XRP');
  assert.match(xrp.memoInstruction, /Destination Tag \/ Memo is required/);
});

test('unassigned deposit state renders plain-English request copy, Request My Deposit Address button, and updated empty history state', async () => {
  const requested: Array<{ assetSymbol: string; networkCode: string }> = [];
  await act(async () => {
    root!.render(
      React.createElement(
        WalletDepositTab,
        makeProps({
          requestDepositAddress: async (payload) => {
            requested.push(payload);
            return { ok: true, message: 'Request noted.' };
          },
        })
      )
    );
  });

  const text = container.textContent ?? '';
  assert.equal(text.includes('Assign Custody Deposit Address'), false);
  assert.equal(text.includes('No blockchain deposits detected for this account yet.'), false);
  assert.ok(text.includes('Request My Deposit Address'));
  assert.ok(text.includes('You need an assigned personal deposit address before sending'));
  assert.ok(
    text.includes(
      'You haven’t submitted any deposits for verification yet. Your submitted deposits will appear here.'
    )
  );

  const requestBtn = Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('Request My Deposit Address')
  );
  assert.ok(requestBtn);

  await act(async () => {
    requestBtn.click();
  });

  assert.deepEqual(requested, [{ assetSymbol: 'BTC', networkCode: 'BTC' }]);
});

test('assigned BTC deposit state displays Your Personal Deposit Address, hides request button, supports copy, uses neutral placeholder, and submits Deposit', async () => {
  const copiedTexts: string[] = [];
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (val: string) => {
        copiedTexts.push(val);
      },
    },
  });

  const submissions: Array<{
    assetSymbol: string;
    networkCode: string;
    amount: number;
    txHash: string;
  }> = [];

  await act(async () => {
    root!.render(
      React.createElement(
        WalletDepositTab,
        makeProps({
          depositAddresses: TEST_ADDRESSES,
          initialAsset: 'BTC',
          submitDeposit: async (payload) => {
            submissions.push(payload);
            return { ok: true, message: 'Deposit submitted.' };
          },
        })
      )
    );
  });

  const text = container.textContent ?? '';
  assert.ok(text.includes('Your Personal Deposit Address'));
  assert.ok(text.includes('BTC · Bitcoin Network (BTC)'));
  assert.ok(text.includes('bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh'));
  assert.equal(text.includes('Request My Deposit Address'), false);
  assert.equal(text.includes('Assign Custody Deposit Address'), false);
  assert.equal(text.includes('Transaction Hash (TxID)'), false);
  assert.ok(text.includes('Transaction ID'));
  assert.ok(
    text.includes(
      'After sending your crypto, open your sending wallet or exchange, find the transaction in your history and copy its Transaction ID (TxID) here.'
    )
  );
  assert.ok(text.includes('reviewed and verified by our team before your wallet balance is credited'));

  const txInput = container.querySelector('#dep-tx') as HTMLInputElement;
  assert.equal(txInput.placeholder.includes('0x'), false);
  assert.equal(txInput.placeholder, 'Paste your transaction ID');

  const copyBtn = container.querySelector('button[aria-label="Copy deposit address"]') as HTMLButtonElement;
  assert.ok(copyBtn);
  await act(async () => {
    copyBtn.click();
  });
  assert.deepEqual(copiedTexts, ['bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh']);
  assert.ok(copyBtn.textContent?.includes('Copied'));

  const amtInput = container.querySelector('#dep-amt') as HTMLInputElement;
  const submitBtn = Array.from(container.querySelectorAll('button')).find(
    (b) => b.getAttribute('type') === 'submit'
  );
  assert.equal(submitBtn?.textContent?.trim(), 'Submit Deposit');

  await act(async () => {
    setInputValue(amtInput, '0.025');
    setInputValue(txInput, '4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b');
  });
  const form = txInput.closest('form') as HTMLFormElement;
  await act(async () => {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });

  assert.deepEqual(submissions, [
    {
      assetSymbol: 'BTC',
      networkCode: 'BTC',
      amount: 0.025,
      txHash: '4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b',
    },
  ]);

  // Switch to USDT (TRC-20) and XRP (with memo copy) to verify multi-asset & network switching
  const assetSelect = container.querySelector('#dep-asset') as HTMLSelectElement;
  const networkSelect = container.querySelector('#dep-network') as HTMLSelectElement;

  await act(async () => {
    setSelectValue(assetSelect, 'USDT');
  });
  // First USDT network in TEST_NETWORKS is ERC-20 (unassigned in TEST_ADDRESSES), switching to TRC-20 shows assigned address
  assert.equal(networkSelect.value, 'ERC-20');
  assert.ok(container.textContent?.includes('Request My Deposit Address'));

  await act(async () => {
    setSelectValue(networkSelect, 'TRC-20');
  });
  assert.ok(container.textContent?.includes('Your Personal Deposit Address'));
  assert.ok(container.textContent?.includes('TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE'));

  await act(async () => {
    setSelectValue(assetSelect, 'XRP');
  });
  assert.equal(networkSelect.value, 'XRP');
  assert.ok(container.textContent?.includes('987654321'));
  const copyTagBtn = container.querySelector('button[aria-label="Copy destination tag"]') as HTMLButtonElement;
  assert.ok(copyTagBtn);
  await act(async () => {
    copyTagBtn.click();
  });
  assert.equal(copiedTexts[copiedTexts.length - 1], '987654321');
});

test('pending deposit address request renders Pending status, disables duplicate submission, and transitions live when assigned', async () => {
  await act(async () => {
    root!.render(
      React.createElement(
        WalletDepositTab,
        makeProps({
          initialAsset: 'BTC',
          depositAddresses: [],
          depositAddressRequests: [
            {
              id: 'req-btc-1',
              userId: 'user-1',
              assetSymbol: 'BTC',
              networkCode: 'BTC',
              status: 'PENDING',
              assignedAddressId: null,
              fulfilledBy: null,
              fulfilledAt: null,
              createdAt: '2026-12-12T01:00:00Z',
              updatedAt: '2026-12-12T01:00:00Z',
            },
          ],
        })
      )
    );
  });

  const pendingStatus = container.querySelector('[data-testid="deposit-address-request-status"]');
  assert.equal(pendingStatus?.textContent?.trim(), 'Pending');
  assert.ok(
    container.textContent?.includes(
      'Your deposit address request has been sent. We’ll notify you when your address is ready.'
    )
  );
  const pendingBtn = Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('Request Pending')
  ) as HTMLButtonElement;
  assert.ok(pendingBtn);
  assert.equal(pendingBtn.disabled, true);

  // Simulate real-time arrival of assigned BTC deposit address (no reload)
  await act(async () => {
    root!.render(
      React.createElement(
        WalletDepositTab,
        makeProps({
          initialAsset: 'BTC',
          depositAddresses: [TEST_ADDRESSES[0]],
          depositAddressRequests: [
            {
              id: 'req-btc-1',
              userId: 'user-1',
              assetSymbol: 'BTC',
              networkCode: 'BTC',
              status: 'FULFILLED',
              assignedAddressId: TEST_ADDRESSES[0].id,
              fulfilledBy: 'admin-1',
              fulfilledAt: '2026-12-12T01:05:00Z',
              createdAt: '2026-12-12T01:00:00Z',
              updatedAt: '2026-12-12T01:05:00Z',
            },
          ],
        })
      )
    );
  });

  assert.ok(container.textContent?.includes('Your Personal Deposit Address'));
  assert.ok(container.textContent?.includes('bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh'));
  assert.ok(container.textContent?.includes('Submit Deposit Details'));
  assert.equal(container.textContent?.includes('Request Pending'), false);

  // Scoped strictly by asset + network: switching to USDT ERC-20 does not show BTC address
  const assetSelect = container.querySelector('#dep-asset') as HTMLSelectElement;
  await act(async () => {
    setSelectValue(assetSelect, 'USDT');
  });
  assert.equal(container.textContent?.includes('bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh'), false);
  assert.ok(container.textContent?.includes('Request My Deposit Address'));
});

