import type { NetworkConfig } from '../types/domain';

export interface DepositNetworkGuidance {
  assetLabel: string;
  networkLabel: string;
  sendOnlyInstruction: string;
  minimumDepositNote: string;
  memoInstruction: string;
  reviewNotice: string;
}

export function getDepositNetworkGuidance(
  network: NetworkConfig | undefined,
  assetSymbol: string,
  networkCode: string
): DepositNetworkGuidance {
  const asset = (network?.assetSymbol || assetSymbol || '').trim().toUpperCase();
  const code = (network?.code || networkCode || '').trim();
  const networkName = network?.name || code || 'Selected Network';
  const networkLabel = code && networkName !== code ? `${networkName} (${code})` : networkName;
  const normalizedKey = `${asset}:${code.toUpperCase()}`;

  let sendOnlyInstruction: string;
  switch (normalizedKey) {
    case 'BTC:BTC':
      sendOnlyInstruction =
        'Send only Bitcoin (BTC) on the Bitcoin Network to this address. Do not send Wrapped BTC (WBTC), Bitcoin Cash (BCH), or tokens from other networks.';
      break;
    case 'ETH:ETH':
      sendOnlyInstruction =
        'Send only Ether (ETH) on Ethereum Mainnet to this address. Do not send transfers from Layer-2 networks or other blockchains unless specifically supported.';
      break;
    case 'USDT:TRC-20':
      sendOnlyInstruction =
        'Send only Tether (USDT) on the TRON (TRC-20) network to this address. Do not send USDT over Ethereum (ERC-20) or any other network.';
      break;
    case 'USDT:ERC-20':
      sendOnlyInstruction =
        'Send only Tether (USDT) on the Ethereum (ERC-20) network to this address. Do not send USDT over TRON (TRC-20) or any other network.';
      break;
    case 'XRP:XRP':
      sendOnlyInstruction =
        'Send only XRP on the XRP Ledger to this address, and be sure to include any required Destination Tag.';
      break;
    case 'LTC:LTC':
      sendOnlyInstruction =
        'Send only Litecoin (LTC) on the Litecoin Network to this address. Do not send BTC or other assets.';
      break;
    case 'BCH:BCH':
      sendOnlyInstruction =
        'Send only Bitcoin Cash (BCH) on the Bitcoin Cash network to this address. Do not send BTC to a Bitcoin Cash address.';
      break;
    case 'TRX:TRX':
      sendOnlyInstruction =
        'Send only TRON (TRX) on TRON Mainnet to this address. Do not send assets from other networks.';
      break;
    case 'SOL:SOL':
      sendOnlyInstruction =
        'Send only Solana (SOL) on Solana Mainnet to this address. Do not send assets from other networks.';
      break;
    default:
      sendOnlyInstruction = `Send only ${asset} on the ${networkLabel} network to this address. Sending a different asset or using the wrong network can cause permanent loss of funds.`;
      break;
  }

  const minDepositText =
    network !== undefined
      ? `Minimum deposit is ${network.minDeposit} ${asset}. Transfers below this amount cannot be credited.`
      : `Confirm the minimum deposit amount for ${asset} before sending.`;

  const memoInstruction = network?.memoRequired
    ? `A Destination Tag / Memo is required for ${asset} on ${networkLabel}. Always include the exact tag shown with your address when sending.`
    : `No Destination Tag / Memo is required for ${networkLabel} unless one is specifically shown with your assigned address.`;

  const confirmationsText =
    network && network.requiredConfirmations > 0
      ? `Requires ${network.requiredConfirmations} network confirmation${network.requiredConfirmations === 1 ? '' : 's'} and manual review before your wallet balance is credited.`
      : 'Deposits are reviewed and verified by our team before your wallet balance is credited.';

  return {
    assetLabel: asset,
    networkLabel,
    sendOnlyInstruction,
    minimumDepositNote: minDepositText,
    memoInstruction,
    reviewNotice: confirmationsText,
  };
}
