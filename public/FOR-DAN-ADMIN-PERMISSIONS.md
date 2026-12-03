# For-Dan Administrator Permissions Matrix & Access Control Policy

**Platform Version:** 1.0.0  
**Target Domain:** `admin.zoomex-one.com`  

---

## 1. Administrative Role Architecture

Per platform design and security requirements, all four administrative roles possess identical, full administrative permissions to ensure seamless cross-functional treasury, compliance, operations, and super-admin execution:
1. **`super_admin`**: Full platform oversight and configuration.
2. **`finance_admin`**: Treasury, wallet adjustments, and withdrawal approvals.
3. **`operations_admin`**: User management, deposit address assignment, and asset catalog control.
4. **`compliance_admin`**: KYC approvals, security audit logs, and account suspensions.

---

## 2. Permission Matrix Table

| Administrative Module / Action | `super_admin` | `finance_admin` | `operations_admin` | `compliance_admin` |
|---------------------------------|---------------|-----------------|---------------------|--------------------|
| **Admin Portal Login (`admin.zoomex-one.com`)** | Allowed | Allowed | Allowed | Allowed |
| **Customer Search & View Profile** | Allowed | Allowed | Allowed | Allowed |
| **Assign Deposit Addresses** | Allowed | Allowed | Allowed | Allowed |
| **Adjust Wallet Balances** | Allowed | Allowed | Allowed | Allowed |
| **Approve / Reject Withdrawals** | Allowed | Allowed | Allowed | Allowed |
| **Approve / Reject KYC Submissions** | Allowed | Allowed | Allowed | Allowed |
| **Suspend / Activate User Accounts** | Allowed | Allowed | Allowed | Allowed |
| **Manage Admin Roles (`user_roles`)** | Allowed | Allowed | Allowed | Allowed |
| **Manage Asset Catalog** | Allowed | Allowed | Allowed | Allowed |
| **Inspect Ledger & Accounting** | Allowed | Allowed | Allowed | Allowed |
| **View Security Audit Logs** | Allowed | Allowed | Allowed | Allowed |

---

## 3. Security & Access Control Enforcement
- **Hostname Isolation**: Requests to `/api/admin/*` made through the main customer domain (`zoomex-one.com`) are rejected with `403 Forbidden` and redirected to the admin login.
- **Customer Rejection**: Ordinary customer accounts attempting to authenticate on `admin.zoomex-one.com` receive a `403 Forbidden` response.
- **Audit Trail**: Every administrative action records an immutable entry in `public.admin_audit_logs`.
