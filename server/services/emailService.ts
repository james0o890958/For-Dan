import { getEnvConfig } from '../config';

export interface EmailSendPayload {
  to: string;
  subject: string;
  html: string;
  text: string;
  category: string;
}

export interface EmailSendResult {
  ok: boolean;
  id?: string | null;
  error?: string;
}

export type EmailTransportFn = (payload: EmailSendPayload) => Promise<EmailSendResult>;

let activeTestTransport: EmailTransportFn | null = null;

export function setEmailTransportForTests(transport: EmailTransportFn | null): void {
  activeTestTransport = transport;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderBrandedLayout(params: {
  preheader: string;
  heading: string;
  greetingName?: string | null;
  bodyHtml: string;
  footerNote?: string;
}): string {
  const safeGreeting = params.greetingName ? `Hello ${escapeHtml(params.greetingName)},` : 'Hello,';
  const footerText =
    params.footerNote ??
    'This automated security and account message was sent by Zoomex (zoomex-one.com). Never share verification codes or passwords with anyone.';

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>${escapeHtml(params.heading)}</title>
  </head>
  <body style="margin:0;padding:0;background-color:#0b1220;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
    <span style="display:none!important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;">${escapeHtml(params.preheader)}</span>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:24px 12px;background-color:#0b1220;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#111b2e;border:1px solid #1e293b;border-radius:12px;overflow:hidden;">
            <tr>
              <td style="padding:20px 24px;border-bottom:1px solid #1e293b;background-color:#0f172a;">
                <span style="font-size:18px;font-weight:700;letter-spacing:0.04em;color:#f59e0b;">ZOOMEX</span>
                <span style="font-size:12px;color:#94a3b8;margin-left:8px;">zoomex-one.com</span>
              </td>
            </tr>
            <tr>
              <td style="padding:24px;">
                <h1 style="margin:0 0 12px;font-size:20px;line-height:1.3;color:#f8fafc;">${escapeHtml(params.heading)}</h1>
                <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#cbd5e1;">${safeGreeting}</p>
                ${params.bodyHtml}
              </td>
            </tr>
            <tr>
              <td style="padding:16px 24px;border-top:1px solid #1e293b;background-color:#0f172a;">
                <p style="margin:0;font-size:12px;line-height:1.5;color:#64748b;">${escapeHtml(footerText)}</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

export async function sendEmailViaResend(
  payload: EmailSendPayload,
  transportOverride?: EmailTransportFn
): Promise<EmailSendResult> {
  if (transportOverride) {
    return transportOverride(payload);
  }
  if (activeTestTransport) {
    return activeTestTransport(payload);
  }

  const { resendApiKey, resendFromEmail } = getEnvConfig();
  if (!resendApiKey) {
    console.warn(`Transactional email skipped (${payload.category}): RESEND_API_KEY is not configured.`);
    return {
      ok: false,
      error: 'RESEND_API_KEY is not configured.',
    };
  }

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: resendFromEmail,
        to: [payload.to],
        subject: payload.subject,
        html: payload.html,
        text: payload.text,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      let errMsg = `Resend API returned HTTP ${response.status}`;
      try {
        const parsed = (await response.json()) as { message?: string; name?: string };
        if (parsed?.message) {
          errMsg = `${errMsg}: ${parsed.message}`;
        }
      } catch {
        // Ignore unparseable error response
      }
      console.warn(`Resend email delivery failed (${payload.category}): ${errMsg}`);
      return { ok: false, error: errMsg };
    }

    const data = (await response.json().catch(() => ({}))) as { id?: string };
    return { ok: true, id: data.id ?? null };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Network error';
    console.warn(`Resend email request error (${payload.category}): ${message}`);
    return { ok: false, error: message };
  }
}

export async function sendTransactionalEmailBestEffort(
  category: string,
  fn: () => Promise<EmailSendResult>
): Promise<EmailSendResult> {
  try {
    return await fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown delivery error';
    console.warn(`Non-blocking transactional email failure (${category}): ${message}`);
    return { ok: false, error: message };
  }
}

export async function sendVerificationCodeEmail(
  params: {
    to: string;
    fullName?: string | null;
    code: string;
    expiresMinutes?: number;
  },
  transportOverride?: EmailTransportFn
): Promise<EmailSendResult> {
  const expiresMinutes = params.expiresMinutes ?? 15;
  const safeCode = escapeHtml(params.code);
  const subject = 'Verify your Zoomex email address';
  const html = renderBrandedLayout({
    preheader: `Your Zoomex 6-digit verification code is valid for ${expiresMinutes} minutes.`,
    heading: 'Email Verification Code',
    greetingName: params.fullName,
    bodyHtml: `
      <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#cbd5e1;">
        Enter the following 6-digit verification code to verify your email address and activate your Zoomex session. This code expires in ${expiresMinutes} minutes and can only be used once.
      </p>
      <div style="margin:20px 0;padding:16px;text-align:center;background-color:#0f172a;border:1px solid #334155;border-radius:8px;">
        <span style="font-size:28px;font-weight:700;letter-spacing:8px;color:#f59e0b;font-family:monospace;">${safeCode}</span>
      </div>
      <p style="margin:0;font-size:13px;line-height:1.6;color:#94a3b8;">
        If you did not create a Zoomex account, you can safely ignore this message. Zoomex staff will never ask you for this code.
      </p>
    `,
  });
  const text = `Zoomex Email Verification\n\nEnter this 6-digit verification code to verify your email address: ${params.code}\n\nThis code expires in ${expiresMinutes} minutes and can only be used once. If you did not register on zoomex-one.com, ignore this email.`;

  return sendEmailViaResend(
    {
      to: params.to,
      subject,
      html,
      text,
      category: 'email_verification_code',
    },
    transportOverride
  );
}

export async function sendPasswordRecoveryCodeEmail(
  params: {
    to: string;
    fullName?: string | null;
    code: string;
    expiresMinutes?: number;
  },
  transportOverride?: EmailTransportFn
): Promise<EmailSendResult> {
  const expiresMinutes = params.expiresMinutes ?? 15;
  const safeCode = escapeHtml(params.code);
  const subject = 'Your Zoomex password recovery code';
  const html = renderBrandedLayout({
    preheader: `Use your 6-digit recovery code within ${expiresMinutes} minutes to reset your password.`,
    heading: 'Password Recovery Code',
    greetingName: params.fullName,
    bodyHtml: `
      <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#cbd5e1;">
        We received a request to reset your Zoomex account password. Enter this 6-digit recovery code in the application to continue. This code expires in ${expiresMinutes} minutes and is single-use.
      </p>
      <div style="margin:20px 0;padding:16px;text-align:center;background-color:#0f172a;border:1px solid #334155;border-radius:8px;">
        <span style="font-size:28px;font-weight:700;letter-spacing:8px;color:#f59e0b;font-family:monospace;">${safeCode}</span>
      </div>
      <p style="margin:0;font-size:13px;line-height:1.6;color:#94a3b8;">
        If you did not request a password reset, no changes have been made to your account. We recommend reviewing your account security settings.
      </p>
    `,
  });
  const text = `Zoomex Password Recovery\n\nYour 6-digit password recovery code is: ${params.code}\n\nThis code expires in ${expiresMinutes} minutes and can only be used once. If you did not request this reset, ignore this email.`;

  return sendEmailViaResend(
    {
      to: params.to,
      subject,
      html,
      text,
      category: 'password_recovery_code',
    },
    transportOverride
  );
}

export async function sendLoginSecurityAlertEmail(
  params: {
    to: string;
    fullName?: string | null;
    ipAddress?: string | null;
    locationLabel?: string | null;
    deviceLabel?: string | null;
    timestampIso?: string;
  },
  transportOverride?: EmailTransportFn
): Promise<EmailSendResult> {
  const when = params.timestampIso ?? new Date().toISOString();
  const ip = params.ipAddress || 'Unavailable';
  const loc = params.locationLabel || 'Unavailable';
  const device = params.deviceLabel || 'Web session';
  const subject = 'New sign-in to your Zoomex account';

  const html = renderBrandedLayout({
    preheader: `New sign-in detected on your Zoomex account at ${when}.`,
    heading: 'Security Alert: New Account Sign-In',
    greetingName: params.fullName,
    bodyHtml: `
      <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#cbd5e1;">
        A sign-in to your Zoomex account was completed successfully.
      </p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="8" style="margin-bottom:16px;background-color:#0f172a;border:1px solid #1e293b;border-radius:8px;font-size:13px;color:#cbd5e1;">
        <tr><td style="color:#94a3b8;width:120px;">Time (UTC)</td><td>${escapeHtml(when)}</td></tr>
        <tr><td style="color:#94a3b8;">IP Address</td><td>${escapeHtml(ip)}</td></tr>
        <tr><td style="color:#94a3b8;">Location</td><td>${escapeHtml(loc)}</td></tr>
        <tr><td style="color:#94a3b8;">Client</td><td>${escapeHtml(device)}</td></tr>
      </table>
      <p style="margin:0;font-size:13px;line-height:1.6;color:#94a3b8;">
        If this was not you, update your password immediately and contact platform support.
      </p>
    `,
  });
  const text = `New sign-in to your Zoomex account\nTime: ${when}\nIP: ${ip}\nLocation: ${loc}\nClient: ${device}\n\nIf this was not you, reset your password immediately.`;

  return sendEmailViaResend(
    {
      to: params.to,
      subject,
      html,
      text,
      category: 'login_security_alert',
    },
    transportOverride
  );
}

export async function sendPasswordChangedAlertEmail(
  params: {
    to: string;
    fullName?: string | null;
    viaRecovery?: boolean;
    timestampIso?: string;
  },
  transportOverride?: EmailTransportFn
): Promise<EmailSendResult> {
  const when = params.timestampIso ?? new Date().toISOString();
  const method = params.viaRecovery ? 'password recovery verification' : 'account security settings';
  const subject = 'Your Zoomex password was changed';
  const html = renderBrandedLayout({
    preheader: 'Your Zoomex account password has been updated.',
    heading: 'Security Alert: Password Updated',
    greetingName: params.fullName,
    bodyHtml: `
      <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#cbd5e1;">
        Your Zoomex account password was changed via ${escapeHtml(method)} on ${escapeHtml(when)}.
      </p>
      <p style="margin:0;font-size:13px;line-height:1.6;color:#94a3b8;">
        If you did not authorize this change, contact Zoomex support immediately to freeze your account.
      </p>
    `,
  });
  const text = `Your Zoomex account password was changed via ${method} on ${when}. If you did not authorize this change, contact support immediately.`;

  return sendEmailViaResend(
    {
      to: params.to,
      subject,
      html,
      text,
      category: 'password_changed_alert',
    },
    transportOverride
  );
}

export async function sendTotpSecurityAlertEmail(
  params: {
    to: string;
    fullName?: string | null;
    enabled: boolean;
    timestampIso?: string;
  },
  transportOverride?: EmailTransportFn
): Promise<EmailSendResult> {
  const when = params.timestampIso ?? new Date().toISOString();
  const actionLabel = params.enabled ? 'enabled' : 'disabled';
  const subject = `Authenticator 2FA ${actionLabel} on your Zoomex account`;
  const html = renderBrandedLayout({
    preheader: `Two-factor authenticator app protection has been ${actionLabel}.`,
    heading: `Authenticator App ${params.enabled ? 'Enabled' : 'Disabled'}`,
    greetingName: params.fullName,
    bodyHtml: `
      <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#cbd5e1;">
        Optional authenticator app two-factor protection (TOTP) was ${escapeHtml(actionLabel)} on your Zoomex account on ${escapeHtml(when)}.
      </p>
      <p style="margin:0;font-size:13px;line-height:1.6;color:#94a3b8;">
        If you did not perform this security change, reset your password and notify support immediately.
      </p>
    `,
  });
  const text = `Optional authenticator app 2FA was ${actionLabel} on your Zoomex account on ${when}. If you did not perform this change, reset your password immediately.`;

  return sendEmailViaResend(
    {
      to: params.to,
      subject,
      html,
      text,
      category: 'totp_security_alert',
    },
    transportOverride
  );
}

export async function sendKycStatusEmail(
  params: {
    to: string;
    fullName?: string | null;
    status: 'submitted' | 'approved' | 'rejected';
    reason?: string | null;
  },
  transportOverride?: EmailTransportFn
): Promise<EmailSendResult> {
  const titles: Record<'submitted' | 'approved' | 'rejected', string> = {
    submitted: 'Identity Verification Submitted',
    approved: 'Identity Verification Approved',
    rejected: 'Identity Verification Rejected',
  };
  const bodyMessages: Record<'submitted' | 'approved' | 'rejected', string> = {
    submitted:
      'Your identity verification submission has been received and queued for compliance review.',
    approved:
      'Your identity verification has been approved. Withdrawal submissions and verified customer privileges are now enabled.',
    rejected: `Your identity verification could not be approved.${params.reason ? ` Reason: ${params.reason}` : ''} You may submit an updated verification application in your account settings.`,
  };

  const subject = `Zoomex KYC Update: ${titles[params.status]}`;
  const html = renderBrandedLayout({
    preheader: titles[params.status],
    heading: titles[params.status],
    greetingName: params.fullName,
    bodyHtml: `<p style="margin:0;font-size:14px;line-height:1.6;color:#cbd5e1;">${escapeHtml(bodyMessages[params.status])}</p>`,
  });
  const text = `${titles[params.status]}\n\n${bodyMessages[params.status]}`;

  return sendEmailViaResend(
    {
      to: params.to,
      subject,
      html,
      text,
      category: `kyc_${params.status}`,
    },
    transportOverride
  );
}

export async function sendAccountStatusEmail(
  params: {
    to: string;
    fullName?: string | null;
    status: string;
  },
  transportOverride?: EmailTransportFn
): Promise<EmailSendResult> {
  const normalizedStatus = params.status.toLowerCase();
  const subject = `Zoomex Account Status Update: ${normalizedStatus.toUpperCase()}`;
  const message =
    normalizedStatus === 'active'
      ? 'Your Zoomex account status has been restored to active.'
      : `Your Zoomex account status has been updated to "${normalizedStatus}". Please contact platform administration if you need assistance.`;

  const html = renderBrandedLayout({
    preheader: message,
    heading: 'Account Status Changed',
    greetingName: params.fullName,
    bodyHtml: `<p style="margin:0;font-size:14px;line-height:1.6;color:#cbd5e1;">${escapeHtml(message)}</p>`,
  });
  const text = `Account Status Changed\n\n${message}`;

  return sendEmailViaResend(
    {
      to: params.to,
      subject,
      html,
      text,
      category: 'account_status_changed',
    },
    transportOverride
  );
}

export async function sendDepositEmail(
  params: {
    to: string;
    fullName?: string | null;
    assetSymbol: string;
    amount: string | number;
    txHash?: string | null;
    status: 'submitted' | 'credited' | 'rejected';
    reason?: string | null;
  },
  transportOverride?: EmailTransportFn
): Promise<EmailSendResult> {
  const headings: Record<'submitted' | 'credited' | 'rejected', string> = {
    submitted: 'Deposit Request Received',
    credited: 'Deposit Credited to Wallet',
    rejected: 'Deposit Request Rejected',
  };
  const summaries: Record<'submitted' | 'credited' | 'rejected', string> = {
    submitted: `Your deposit notice for ${params.amount} ${params.assetSymbol} has been recorded for settlement review.`,
    credited: `Your deposit of ${params.amount} ${params.assetSymbol} has been approved and credited to your wallet balance.`,
    rejected: `Your deposit request for ${params.amount} ${params.assetSymbol} was rejected.${params.reason ? ` Reason: ${params.reason}` : ''}`,
  };

  const subject = `Zoomex Deposit ${params.status === 'credited' ? 'Credited' : params.status === 'rejected' ? 'Rejected' : 'Received'} (${params.assetSymbol})`;
  const txLine = params.txHash
    ? `<p style="margin:12px 0 0;font-size:13px;color:#94a3b8;">Transaction Hash: ${escapeHtml(params.txHash)}</p>`
    : '';
  const html = renderBrandedLayout({
    preheader: summaries[params.status],
    heading: headings[params.status],
    greetingName: params.fullName,
    bodyHtml: `<p style="margin:0;font-size:14px;line-height:1.6;color:#cbd5e1;">${escapeHtml(summaries[params.status])}</p>${txLine}`,
  });
  const text = `${headings[params.status]}\n\n${summaries[params.status]}${params.txHash ? `\nTransaction Hash: ${params.txHash}` : ''}`;

  return sendEmailViaResend(
    {
      to: params.to,
      subject,
      html,
      text,
      category: `deposit_${params.status}`,
    },
    transportOverride
  );
}

export async function sendWithdrawalEmail(
  params: {
    to: string;
    fullName?: string | null;
    assetSymbol: string;
    amount: string | number;
    netAmount?: string | number;
    destinationAddress?: string | null;
    status: 'submitted' | 'approved' | 'rejected' | 'refunded';
    txHash?: string | null;
    reason?: string | null;
  },
  transportOverride?: EmailTransportFn
): Promise<EmailSendResult> {
  const headings: Record<'submitted' | 'approved' | 'rejected' | 'refunded', string> = {
    submitted: 'Withdrawal Request Submitted',
    approved: 'Withdrawal Approved & Completed',
    rejected: 'Withdrawal Request Rejected',
    refunded: 'Withdrawal Refunded to Wallet',
  };
  const summaries: Record<'submitted' | 'approved' | 'rejected' | 'refunded', string> = {
    submitted: `Your withdrawal request of ${params.amount} ${params.assetSymbol} has been submitted and funds are reserved pending approval.`,
    approved: `Your withdrawal of ${params.netAmount ?? params.amount} ${params.assetSymbol} has been approved and processed.`,
    rejected: `Your withdrawal request of ${params.amount} ${params.assetSymbol} was rejected and reserved funds were released to your available balance.${params.reason ? ` Reason: ${params.reason}` : ''}`,
    refunded: `Your withdrawal of ${params.amount} ${params.assetSymbol} has been refunded to your available balance.${params.reason ? ` Reason: ${params.reason}` : ''}`,
  };

  const subject = `Zoomex Withdrawal ${params.status.charAt(0).toUpperCase()}${params.status.slice(1)} (${params.assetSymbol})`;
  const detailsHtml = [
    params.destinationAddress
      ? `<p style="margin:12px 0 0;font-size:13px;color:#94a3b8;">Destination: ${escapeHtml(params.destinationAddress)}</p>`
      : '',
    params.txHash
      ? `<p style="margin:6px 0 0;font-size:13px;color:#94a3b8;">Broadcast Tx Hash: ${escapeHtml(params.txHash)}</p>`
      : '',
  ].join('');
  const html = renderBrandedLayout({
    preheader: summaries[params.status],
    heading: headings[params.status],
    greetingName: params.fullName,
    bodyHtml: `<p style="margin:0;font-size:14px;line-height:1.6;color:#cbd5e1;">${escapeHtml(summaries[params.status])}</p>${detailsHtml}`,
  });
  const text = `${headings[params.status]}\n\n${summaries[params.status]}${params.destinationAddress ? `\nDestination: ${params.destinationAddress}` : ''}${params.txHash ? `\nBroadcast Tx Hash: ${params.txHash}` : ''}`;

  return sendEmailViaResend(
    {
      to: params.to,
      subject,
      html,
      text,
      category: `withdrawal_${params.status}`,
    },
    transportOverride
  );
}

export async function sendAdminNotificationEmail(
  params: {
    to: string;
    fullName?: string | null;
    title: string;
    message: string;
    category: string;
  },
  transportOverride?: EmailTransportFn
): Promise<EmailSendResult> {
  const subject = `[Zoomex ${params.category}] ${params.title}`;
  const html = renderBrandedLayout({
    preheader: params.title,
    heading: params.title,
    greetingName: params.fullName,
    bodyHtml: `<p style="margin:0;font-size:14px;line-height:1.6;color:#cbd5e1;">${escapeHtml(params.message)}</p>`,
  });
  const text = `${params.title}\n\n${params.message}`;

  return sendEmailViaResend(
    {
      to: params.to,
      subject,
      html,
      text,
      category: 'admin_notification_campaign',
    },
    transportOverride
  );
}
