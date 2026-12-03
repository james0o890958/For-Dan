# For-Dan Cryptocurrency Exchange Platform: Complete Operations Manual

**Platform Version:** 1.0.0 (Production)  
**Target Domain:** `zoomex-one.com` (Customer Portal) & `admin.zoomex-one.com` (Administrative Portal)  
**Document Classification:** Confidential & Proprietary Platform Operations Handbook  

---

## Table of Contents

1. [Executive Summary & Platform Architecture](#1-executive-summary--platform-architecture)
2. [Customer Operations Manual](#2-customer-operations-manual)
   - 2.1 Registration & Email Verification
   - 2.2 Login, Password Recovery & Security
   - 2.3 Profile Management & KYC Verification
   - 2.4 Wallet Management & Asset Catalog
   - 2.5 Crypto Deposits & QR Code Scanning
   - 2.6 Withdrawals & Two-Factor Authentication (2FA)
   - 2.7 Spot Trading (Buy, Sell & Order Books)
   - 2.8 Instant Conversion & Pricing Quotes
   - 2.9 Transaction History & Ledger Inspection
3. [Administrator Operations Manual](#3-administrator-operations-manual)
   - 3.1 Admin Portal Navigation & Hostname Security
   - 3.2 Customer Search & User Management
   - 3.3 Deposit Address Assignment & Treasury Management
   - 3.4 Wallet Balance Adjustments & Auditing
   - 3.5 Deposit & Withdrawal Review Workflows
   - 3.6 KYC Approval & Rejection Processing
   - 3.7 Account Suspension & Lifecycle Management
   - 3.8 Role Management & Administrative Assignments
   - 3.9 Asset Management & Catalog Configuration
   - 3.10 Ledger, Transaction & Reconciliation Inspection
   - 3.11 Security Monitoring & Admin Audit Logs
4. [Roles & Permissions Matrix](#4-roles--permissions-matrix)
5. [Technical Architecture & Behind-the-Scenes Workflow](#5-technical-architecture--behind-the-scenes-workflow)
6. [Feature Inventory & Implementation Status](#6-feature-inventory--implementation-status)

---

## 1. Executive Summary & Platform Architecture

For-Dan is an enterprise-grade, dual-hostname cryptocurrency exchange platform engineered with strict security isolation between customer operations and administrative control.

### Hostname Separation & Security Rules
- **Customer Portal (`zoomex-one.com`)**: Serves regular retail and institutional customers. Handles market discovery, spot trading, conversions, deposits, withdrawals, and account settings.
- **Admin Portal (`admin.zoomex-one.com`)**: Serves platform administrators exclusively. Any attempt to access `/api/admin/*` or administrative views from the customer domain is strictly intercepted and rejected with a `403 Forbidden` response. Ordinary customer accounts attempting to authenticate on the admin hostname are rejected. Registration is permanently disabled on the admin hostname.

---

## 2. Customer Operations Manual

### 2.1 Registration & Email Verification
- **Where to Start**: Navigate to `https://zoomex-one.com/register`.
- **Menu/Dashboard**: Public authentication portal.
- **Click-by-Click Instructions**:
  1. Enter your active email address in the Email field.
  2. Enter a secure password (minimum 8 characters, including upper/lowercase and symbols).
  3. Enter your full legal name.
  4. (Optional) Enter a referrer code if referred by another user.
  5. Click **Create Account**.
- **Post-Submission**: The system provisions a Supabase Auth identity, generates a unique public user ID and referral code, initializes zero-balance wallets across all enabled catalog assets (`USDT`, `BTC`, `ETH`, `XRP`, `LTC`, `BCH`, `TRX`, `SOL`), and sends an automated verification email.
- **Errors & Solutions**:
  - *Email already registered*: Use the password recovery flow instead.
  - *Weak password*: Ensure password meets complexity requirements.

### 2.2 Login, Password Recovery & Security
- **Login Flow**: Navigate to `https://zoomex-one.com/login`, enter credentials, and receive an authenticated session JWT stored securely in host-only cookies.
- **Password Recovery**: Click "Forgot Password" on the login screen, enter your registered email, and follow the secure reset link sent to your inbox.

### 2.3 Profile Management & KYC Verification
- **Profile Settings**: Access via Dashboard > Account > Profile. Update display name, preferred language, and configure Two-Factor Authentication (TOTP).
- **KYC Submission**: Access via Dashboard > Verification (KYC). Submit legal details and identity verification documents. Statuses progress through `not_submitted` -> `pending` -> `approved` / `rejected`.

### 2.4 Wallet Management & Asset Catalog
- Access via Dashboard > Wallets. View total portfolio valuation in USDT, available balances, and reserved/locked balances for open orders.

### 2.5 Crypto Deposits
- Access via Dashboard > Wallets > Deposit. Select asset (e.g., USDT), view the designated deposit address and QR code, and transfer funds from an external wallet.

### 2.6 Withdrawals
- Access via Dashboard > Wallets > Withdrawal. Specify destination address, amount, and complete 2FA verification. Withdrawals are queued for operations review.

### 2.7 Spot Trading
- Access via Dashboard > Markets / Trade. View real-time order books, price charts, depth graphs, and execute Market or Limit buy/sell orders.

### 2.8 Instant Conversion
- Access via Dashboard > Convert. Instantly swap between catalog assets using live real-time price quotes.

### 2.9 Transaction History
- Access via Dashboard > History. View comprehensive logs of all deposits, withdrawals, trades, conversions, and ledger entries.

---

## 3. Administrator Operations Manual

### 3.1 Admin Portal Navigation
- Access via `https://admin.zoomex-one.com/login`. Authenticate with administrator credentials (`super_admin`, `finance_admin`, `operations_admin`, or `compliance_admin`).

### 3.2 Customer Search & User Management
- Navigate to Admin > Users. Search customers by email or public user ID. View full account snapshot, KYC status, and wallet balances.

### 3.3 Deposit Address Assignment & Treasury Management
- Navigate to Admin > Treasury & Addresses. Manage receiving addresses and assign dedicated deposit gateways.

### 3.4 Wallet Balance Adjustments
- Navigate to Admin > Users > Select User > Adjust Balances. Modify available or reserved balances with mandatory audit logging.

### 3.5 Deposit & Withdrawal Review Workflows
- Navigate to Admin > Withdrawals / Deposits. Inspect pending transfers and click **Approve** or **Reject**.

### 3.6 KYC Approval & Rejection
- Navigate to Admin > KYC. Review submitted documents and approve or reject KYC verification.

### 3.7 Account Suspension
- Navigate to Admin > Users > Actions > Suspend / Activate. Immediately toggle user trading and withdrawal privileges.

### 3.8 Role Management
- Navigate to Admin > Roles. Assign or revoke administrative roles (`super_admin`, `finance_admin`, `operations_admin`, `compliance_admin`).

### 3.9 Asset Management
- Navigate to Admin > Assets. Enable or disable trading pairs and catalog assets.

### 3.10 Ledger & Reconciliation Inspection
- Navigate to Admin > Ledger & Accounting. Inspect double-entry ledger entries and verify platform reconciliation.

### 3.11 Security Monitoring
- Navigate to Admin > Security Audit Logs. Review tamper-evident administrative action logs and security events.

---

## 4. Roles & Permissions Matrix

| Capability / Module | Customer | Operations Admin | Compliance Admin | Finance Admin | Super Admin |
|---------------------|----------|------------------|------------------|--------------|-------------|
| Customer Trading & Wallets | Yes (Own) | No | No | No | No |
| Admin Portal Login (`admin.zoomex-one.com`) | No (403) | Yes | Yes | Yes | Yes |
| User Search & Account Inspection | No | Yes | Yes | Yes | Yes |
| Withdrawal / Deposit Approvals | No | Yes | Yes | Yes | Yes |
| KYC Approval / Rejection | No | Yes | Yes | Yes | Yes |
| Balance Adjustments & Treasury | No | Yes | Yes | Yes | Yes |
| Role Management & Assignments | No | Yes | Yes | Yes | Yes |
| Security Audit Log Inspection | No | Yes | Yes | Yes | Yes |

---

## 5. Technical Architecture & Behind-the-Scenes Workflow
- **Frontend**: React 19 SPA communicating with Express backend via secure REST API routes.
- **Backend**: Node.js & Express with strict middleware enforcing hostname separation (`resolveRequestHostContext`), CSRF protection, and JWT verification.
- **Database**: PostgreSQL with robust foreign-key constraints, double-entry ledger accounting, and transactional isolation.

---

## 6. Feature Inventory & Implementation Status
- **Fully Implemented**: Authentication, Hostname Separation, Spot Trading, Wallets, Deposits, Withdrawals, KYC Workflows, Admin Dashboard, Ledger Accounting, Security Auditing.
- **Manual Operations**: Deposit verification, fiat treasury funding, manual purchase orders.
- **Unavailable**: Decentralized Web3 injected wallet connectors (platform uses custodial exchange wallets).
