import React, { useEffect, useState } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { ChevronDown, ChevronLeft, Eye, EyeOff } from 'lucide-react';
import { useAppState } from '../../context/AppStateContext';
import { LanguageModal } from '../../components/ui/CommonPrimitives';
import {
  getCurrentFrontendHostMode,
  getFrontendHostConfig,
  resolveTrustedRedirectUrl,
} from '../../utils/hostnameRouting';

const AuthShell: React.FC<{
  bannerTitle: string;
  children: React.ReactNode;
}> = ({ bannerTitle, children }) => {
  const { language, setLanguage } = useAppState();
  const [langOpen, setLangOpen] = useState(false);
  const navigate = useNavigate();

  return (
    <div className="min-h-screen bg-[#F4F5F7] dark:bg-[#0B0C0E] text-[#111214] dark:text-[#F4F5F7] flex flex-col">
      <header className="max-w-lg w-full mx-auto px-4 pt-4 pb-2 flex items-center justify-between">
        <button
          type="button"
          onClick={() => navigate(-1)}
          aria-label="Go back"
          className="p-2 -ml-2 rounded-full hover:bg-[#E8EAEE] dark:hover:bg-[#242528] min-h-[44px] min-w-[44px] flex items-center justify-center"
        >
          <ChevronLeft className="w-5 h-5" />
        </button>
        <button
          type="button"
          onClick={() => setLangOpen(true)}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-[#E8EAEE] dark:bg-[#242528] text-xs font-medium min-h-[36px]"
        >
          <span>{language}</span>
          <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
      </header>

      <main className="flex-1 flex items-start sm:items-center justify-center px-4 py-4">
        <div className="w-full max-w-md rounded-2xl bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] overflow-hidden">
          <div className="relative h-28 px-6 flex items-center bg-gradient-to-r from-[#092867] via-[#133A8A] to-[#2F2E7E] text-white">
            <h1 className="text-2xl font-bold tracking-tight">{bannerTitle}</h1>
          </div>
          <div className="p-6">{children}</div>
        </div>
      </main>

      <LanguageModal
        open={langOpen}
        selected={language}
        onSelect={setLanguage}
        onClose={() => setLangOpen(false)}
      />
    </div>
  );
};

export const LoginPage: React.FC<{ adminHost?: boolean }> = ({ adminHost }) => {
  const { login, verifyEmailCode, resendVerificationCode } = useAppState();
  const navigate = useNavigate();
  const hostMode = getCurrentFrontendHostMode();
  const isAdminHost = adminHost ?? hostMode === 'admin';

  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [remember, setRemember] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [redirectingTo, setRedirectingTo] = useState<string | null>(null);

  const [verificationEmail, setVerificationEmail] = useState<string | null>(null);
  const [verificationCode, setVerificationCode] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [resending, setResending] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);

  useEffect(() => {
    if (!redirectingTo) return;
    window.location.replace(redirectingTo);
  }, [redirectingTo]);

  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const timer = window.setInterval(() => {
      setCooldownSeconds((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSeconds]);

  const navigateAfterAuth = (role?: string) => {
    const resolved = role ?? 'customer';
    const isAdminAccount =
      resolved === 'super_admin' ||
      resolved === 'operations_admin' ||
      resolved === 'finance_admin' ||
      resolved === 'compliance_admin';
    navigate(isAdminAccount ? '/admin' : '/overview');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setNotice(null);
    const res = await login(identifier, password);
    setSubmitting(false);
    if (!res.ok) {
      if (res.redirectUrl) {
        const safeUrl = resolveTrustedRedirectUrl(
          res.redirectUrl,
          getFrontendHostConfig().adminOrigin
        );
        if (safeUrl) {
          setRedirectingTo(safeUrl);
          return;
        }
      }
      if (res.code === 'EMAIL_VERIFICATION_REQUIRED' || res.requiresEmailVerification) {
        setVerificationEmail(res.email || (identifier.includes('@') ? identifier.trim().toLowerCase() : ''));
        setError(res.message);
        return;
      }
      setError(res.message);
      return;
    }
    navigateAfterAuth(res.role);
  };

  const handleVerifyInlineCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!verificationEmail) {
      setError('Enter your registered email address to verify your account.');
      return;
    }
    setVerifying(true);
    setError(null);
    setNotice(null);
    const res = await verifyEmailCode(verificationEmail, verificationCode);
    setVerifying(false);
    if (!res.ok) {
      if (res.redirectUrl) {
        const safeUrl = resolveTrustedRedirectUrl(
          res.redirectUrl,
          getFrontendHostConfig().adminOrigin
        );
        if (safeUrl) {
          setRedirectingTo(safeUrl);
          return;
        }
      }
      setError(res.message);
      return;
    }
    navigateAfterAuth(res.role);
  };

  const handleResendInlineCode = async () => {
    if (!verificationEmail || cooldownSeconds > 0) return;
    setResending(true);
    setError(null);
    setNotice(null);
    const res = await resendVerificationCode(verificationEmail);
    setResending(false);
    if (!res.ok) {
      if (res.retryAfterSeconds) {
        setCooldownSeconds(res.retryAfterSeconds);
      }
      setError(res.message);
      return;
    }
    setCooldownSeconds(res.resendCooldownSeconds ?? 60);
    setNotice(res.message);
  };

  if (verificationEmail !== null) {
    return (
      <AuthShell bannerTitle="Verify Email Address">
        <form onSubmit={handleVerifyInlineCode} className="space-y-4">
          <p className="text-xs text-[#686D76] dark:text-[#9CA0A8] leading-relaxed">
            Your email address must be verified before signing in. Enter the 6-digit verification code sent to{' '}
            <span className="font-semibold text-[#111214] dark:text-white">
              {verificationEmail || 'your email'}
            </span>
            .
          </p>

          <div>
            <label htmlFor="login-verify-email" className="block text-sm font-medium mb-1.5">
              Registered Email
            </label>
            <input
              id="login-verify-email"
              type="email"
              value={verificationEmail}
              onChange={(e) => setVerificationEmail(e.target.value)}
              placeholder="name@example.com"
              className="w-full h-12 px-4 rounded-xl bg-[#F4F5F7] dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm focus:outline-none focus:border-[#004AE2]"
            />
          </div>

          <div>
            <label htmlFor="login-verify-code" className="block text-sm font-medium mb-1.5">
              6-Digit Verification Code
            </label>
            <input
              id="login-verify-code"
              type="text"
              inputMode="numeric"
              maxLength={6}
              value={verificationCode}
              onChange={(e) => setVerificationCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="000000"
              autoComplete="one-time-code"
              className="w-full h-12 px-4 rounded-xl bg-[#F4F5F7] dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] font-mono-num text-base tracking-[0.25em] text-center focus:outline-none focus:border-[#004AE2]"
            />
          </div>

          {error && (
            <p role="alert" className="text-xs font-medium text-[#F0525E]">
              {error}
            </p>
          )}
          {notice && (
            <p role="status" className="text-xs font-medium text-[#10C478]">
              {notice}
            </p>
          )}

          <button
            type="submit"
            disabled={verifying || verificationCode.length !== 6}
            className="w-full h-12 rounded-full bg-[#004AE2] text-white text-sm font-semibold hover:bg-[#003ec0] disabled:opacity-60"
          >
            {verifying ? 'Verifying...' : 'Verify Email & Sign In'}
          </button>

          <button
            type="button"
            disabled={resending || cooldownSeconds > 0 || !verificationEmail.trim()}
            onClick={() => void handleResendInlineCode()}
            className="w-full h-11 rounded-full bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold hover:opacity-90 disabled:opacity-55"
          >
            {resending
              ? 'Sending New Code...'
              : cooldownSeconds > 0
                ? `Resend Code (${cooldownSeconds}s)`
                : 'Resend 6-Digit Code'}
          </button>

          <div className="text-center pt-1">
            <button
              type="button"
              onClick={() => {
                setVerificationEmail(null);
                setVerificationCode('');
                setError(null);
                setNotice(null);
              }}
              className="text-xs font-medium hover:underline"
            >
              Use different credentials
            </button>
          </div>
        </form>
      </AuthShell>
    );
  }

  return (
    <AuthShell bannerTitle={isAdminHost ? 'Admin Sign In' : 'Sign in'}>
      <form onSubmit={handleSubmit} className="space-y-4">
        {isAdminHost && (
          <p className="text-xs text-[#686D76] dark:text-[#9CA0A8] leading-relaxed">
            Authorized administrators only. Ordinary customer accounts cannot access this portal.
          </p>
        )}
        <div>
          <label htmlFor="login-identifier" className="block text-sm font-medium mb-1.5">
            Account email, phone, or User ID
          </label>
          <input
            id="login-identifier"
            type="text"
            value={identifier}
            onChange={(e) => setIdentifier(e.target.value)}
            placeholder="Enter email, phone, or User ID"
            autoComplete="username"
            className="w-full h-12 px-4 rounded-xl bg-[#F4F5F7] dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm focus:outline-none focus:border-[#004AE2]"
          />
        </div>

        <div>
          <label htmlFor="login-password" className="block text-sm font-medium mb-1.5">
            Password
          </label>
          <div className="relative flex items-center">
            <input
              id="login-password"
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter password"
              autoComplete="current-password"
              className="w-full h-12 pl-4 pr-12 rounded-xl bg-[#F4F5F7] dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm focus:outline-none focus:border-[#004AE2]"
            />
            <button
              type="button"
              onClick={() => setShowPassword((prev) => !prev)}
              aria-label={showPassword ? 'Hide password' : 'Show password'}
              className="absolute right-2 p-2 text-[#686D76] dark:text-[#7E828A] hover:text-[#111214] dark:hover:text-white"
            >
              {showPassword ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />}
            </button>
          </div>
        </div>

        {error && (
          <p role="alert" className="text-xs font-medium text-[#F0525E]">
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={submitting}
          className="w-full h-12 rounded-full bg-[#004AE2] text-white text-sm font-semibold hover:bg-[#003ec0] transition-colors disabled:opacity-60"
        >
          {submitting ? 'Signing in...' : 'Sign in'}
        </button>

        <label className="flex items-center gap-2.5 text-xs text-[#686D76] dark:text-[#9CA0A8] cursor-pointer">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
            className="w-4 h-4 rounded accent-[#004AE2]"
          />
          <span>Remember this device</span>
        </label>

        {redirectingTo && (
          <p role="status" className="text-xs font-medium text-[#004AE2] dark:text-[#60A5FA]">
            Administrator accounts sign in on the admin domain. Redirecting to{' '}
            <a href={redirectingTo} className="underline">
              {redirectingTo}
            </a>
            ...
          </p>
        )}

        {!isAdminHost && (
          <Link
            to="/register"
            className="w-full h-12 rounded-full border border-[#111214]/40 dark:border-white/80 flex items-center justify-center text-sm font-semibold hover:bg-[#F4F5F7] dark:hover:bg-white/5"
          >
            Create New Account
          </Link>
        )}

        <div className="text-center pt-1">
          <Link to="/forgot-password" className="text-sm font-medium hover:underline">
            Forgot password?
          </Link>
        </div>
      </form>
    </AuthShell>
  );
};

export const RegisterPage: React.FC = () => {
  const { register, verifyEmailCode, resendVerificationCode, language } = useAppState();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const hostMode = getCurrentFrontendHostMode();

  if (hostMode === 'admin') {
    return <Navigate to="/login" replace />;
  }

  const [mode, setMode] = useState<'email' | 'mobile'>('email');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [referralCode, setReferralCode] = useState(() => (searchParams.get('ref') ?? '').trim().toUpperCase());
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [pendingEmail, setPendingEmail] = useState<string | null>(null);
  const [otpCode, setOtpCode] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [resending, setResending] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);

  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const timer = window.setInterval(() => {
      setCooldownSeconds((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSeconds]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fullName.trim() || !email.trim() || !password) {
      setError('Please complete all required fields.');
      return;
    }
    if (mode === 'mobile' && !phone.trim()) {
      setError('Please enter your mobile number in international E.164 format (e.g. +15550102030).');
      return;
    }
    if (password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    setSubmitting(true);
    setError(null);
    setNotice(null);
    const res = await register({
      fullName,
      email,
      phone: phone.trim() || undefined,
      password,
      preferredLanguage: language,
      referralCode: referralCode.trim() || undefined,
    });
    setSubmitting(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    if (res.requiresEmailVerification) {
      setPendingEmail(res.email || email.trim().toLowerCase());
      setCooldownSeconds(res.resendCooldownSeconds ?? 60);
      setNotice(res.message);
      return;
    }
    navigate('/overview');
  };

  const handleVerifyRegistration = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingEmail) return;
    setVerifying(true);
    setError(null);
    setNotice(null);
    const res = await verifyEmailCode(pendingEmail, otpCode);
    setVerifying(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    navigate('/overview');
  };

  const handleResendRegistrationCode = async () => {
    if (!pendingEmail || cooldownSeconds > 0) return;
    setResending(true);
    setError(null);
    setNotice(null);
    const res = await resendVerificationCode(pendingEmail);
    setResending(false);
    if (!res.ok) {
      if (res.retryAfterSeconds) {
        setCooldownSeconds(res.retryAfterSeconds);
      }
      setError(res.message);
      return;
    }
    setCooldownSeconds(res.resendCooldownSeconds ?? 60);
    setNotice(res.message);
  };

  if (pendingEmail) {
    return (
      <AuthShell bannerTitle="Verify Your Email">
        <form onSubmit={handleVerifyRegistration} className="space-y-4">
          <p className="text-xs text-[#686D76] dark:text-[#9CA0A8] leading-relaxed">
            Enter the 6-digit verification code sent to{' '}
            <span className="font-semibold text-[#111214] dark:text-white">{pendingEmail}</span>.
            Codes expire after 15 minutes and can only be used once.
          </p>

          <div>
            <label htmlFor="reg-verify-code" className="block text-sm font-medium mb-1.5">
              6-Digit Verification Code
            </label>
            <input
              id="reg-verify-code"
              type="text"
              inputMode="numeric"
              maxLength={6}
              value={otpCode}
              onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="000000"
              autoComplete="one-time-code"
              className="w-full h-12 px-4 rounded-xl bg-[#F4F5F7] dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] font-mono-num text-base tracking-[0.25em] text-center focus:outline-none focus:border-[#004AE2]"
            />
          </div>

          {error && (
            <p role="alert" className="text-xs font-medium text-[#F0525E]">
              {error}
            </p>
          )}
          {notice && (
            <p role="status" className="text-xs font-medium text-[#10C478]">
              {notice}
            </p>
          )}

          <button
            type="submit"
            disabled={verifying || otpCode.length !== 6}
            className="w-full h-12 rounded-full bg-[#004AE2] text-white text-sm font-semibold hover:bg-[#003ec0] disabled:opacity-60"
          >
            {verifying ? 'Verifying...' : 'Verify Email & Continue'}
          </button>

          <button
            type="button"
            disabled={resending || cooldownSeconds > 0}
            onClick={() => void handleResendRegistrationCode()}
            className="w-full h-11 rounded-full bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold hover:opacity-90 disabled:opacity-55"
          >
            {resending
              ? 'Sending New Code...'
              : cooldownSeconds > 0
                ? `Resend Code (${cooldownSeconds}s)`
                : 'Resend 6-Digit Code'}
          </button>

          <div className="text-center pt-1">
            <Link to="/login" className="text-xs font-medium hover:underline">
              Back to sign in
            </Link>
          </div>
        </form>
      </AuthShell>
    );
  }

  return (
    <AuthShell bannerTitle="Create New Account">
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="grid grid-cols-2 p-1 rounded-full bg-[#E8EAEE] dark:bg-[#242528]">
          <button
            type="button"
            onClick={() => setMode('mobile')}
            className={`py-2 rounded-full text-xs font-semibold transition-colors ${
              mode === 'mobile'
                ? 'bg-white dark:bg-[#0B0C0E] text-[#111214] dark:text-white'
                : 'text-[#686D76] dark:text-[#7E828A]'
            }`}
          >
            Mobile
          </button>
          <button
            type="button"
            onClick={() => setMode('email')}
            className={`py-2 rounded-full text-xs font-semibold transition-colors ${
              mode === 'email'
                ? 'bg-white dark:bg-[#0B0C0E] text-[#111214] dark:text-white'
                : 'text-[#686D76] dark:text-[#7E828A]'
            }`}
          >
            Email
          </button>
        </div>

        <div>
          <label htmlFor="reg-fullname" className="block text-sm font-medium mb-1.5">
            Legal Full Name
          </label>
          <input
            id="reg-fullname"
            type="text"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            placeholder="Enter your legal full name"
            className="w-full h-12 px-4 rounded-xl bg-[#F4F5F7] dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm focus:outline-none focus:border-[#004AE2]"
          />
        </div>

        <div>
          <label htmlFor="reg-email" className="block text-sm font-medium mb-1.5">
            Email
          </label>
          <input
            id="reg-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="name@example.com"
            autoComplete="email"
            className="w-full h-12 px-4 rounded-xl bg-[#F4F5F7] dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm focus:outline-none focus:border-[#004AE2]"
          />
        </div>

        <div>
          <label htmlFor="reg-phone" className="block text-sm font-medium mb-1.5">
            Mobile Number ({mode === 'mobile' ? 'Required E.164' : 'Optional E.164'})
          </label>
          <input
            id="reg-phone"
            type="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="+1 555 010 2030"
            autoComplete="tel"
            className="w-full h-12 px-4 rounded-xl bg-[#F4F5F7] dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm focus:outline-none focus:border-[#004AE2]"
          />
        </div>

        <div>
          <label htmlFor="reg-password" className="block text-sm font-medium mb-1.5">
            Password (min 8 characters)
          </label>
          <div className="relative flex items-center">
            <input
              id="reg-password"
              type={showPwd ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Create a strong password"
              autoComplete="new-password"
              className="w-full h-12 pl-4 pr-12 rounded-xl bg-[#F4F5F7] dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm focus:outline-none focus:border-[#004AE2]"
            />
            <button
              type="button"
              onClick={() => setShowPwd((p) => !p)}
              aria-label={showPwd ? 'Hide password' : 'Show password'}
              className="absolute right-2 p-2 text-[#686D76]"
            >
              {showPwd ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />}
            </button>
          </div>
        </div>

        <div>
          <label htmlFor="reg-confirm" className="block text-sm font-medium mb-1.5">
            Confirm password
          </label>
          <input
            id="reg-confirm"
            type={showPwd ? 'text' : 'password'}
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            placeholder="Confirm password"
            autoComplete="new-password"
            className="w-full h-12 px-4 rounded-xl bg-[#F4F5F7] dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm focus:outline-none focus:border-[#004AE2]"
          />
        </div>

        <div>
          <label htmlFor="reg-ref" className="block text-sm font-medium mb-1.5">
            Referral Code (Optional)
          </label>
          <input
            id="reg-ref"
            type="text"
            value={referralCode}
            onChange={(e) => setReferralCode(e.target.value.toUpperCase())}
            placeholder="Enter invitation code if referred"
            className="w-full h-12 px-4 rounded-xl bg-[#F4F5F7] dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] font-mono-num text-sm uppercase focus:outline-none focus:border-[#004AE2]"
          />
        </div>

        {error && (
          <p role="alert" className="text-xs font-medium text-[#F0525E]">
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={submitting}
          className="w-full h-12 rounded-full bg-[#004AE2] text-white text-sm font-semibold hover:bg-[#003ec0] disabled:opacity-60"
        >
          {submitting ? 'Creating Account...' : 'Create New Account'}
        </button>

        <p className="text-center text-xs text-[#686D76] dark:text-[#7E828A]">
          New accounts start with 0.00 available and 0.00 reserved balances across all assets. Email verification is required before signing in, and identity verification (KYC) is required before submitting withdrawals.
        </p>

        <div className="text-center pt-1">
          <Link to="/login" className="text-sm font-medium hover:underline">
            Already have an account? Sign in
          </Link>
        </div>
      </form>
    </AuthShell>
  );
};

export const ForgotPasswordPage: React.FC = () => {
  const { recoverPassword, verifyRecoveryCode, resetRecoveredPassword } = useAppState();
  const [step, setStep] = useState<'request' | 'verify' | 'reset' | 'done'>('request');
  const [account, setAccount] = useState('');
  const [code, setCode] = useState('');
  const [recoveryToken, setRecoveryToken] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const timer = window.setInterval(() => {
      setCooldownSeconds((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSeconds]);

  const handleRequestCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!account.trim()) {
      setError('Enter your account email, phone, or User ID.');
      return;
    }
    setSubmitting(true);
    setError(null);
    setNotice(null);
    const res = await recoverPassword(account);
    setSubmitting(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setNotice(res.message);
    setCooldownSeconds(res.resendCooldownSeconds ?? 60);
    setStep('verify');
  };

  const handleResendRecovery = async () => {
    if (cooldownSeconds > 0 || !account.trim()) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    const res = await recoverPassword(account);
    setSubmitting(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setCooldownSeconds(res.resendCooldownSeconds ?? 60);
    setNotice(res.message);
  };

  const handleVerifyCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^\d{6}$/.test(code.trim())) {
      setError('Enter the 6-digit password recovery code sent to your email.');
      return;
    }
    setSubmitting(true);
    setError(null);
    setNotice(null);
    const res = await verifyRecoveryCode(account, code);
    setSubmitting(false);
    if (!res.ok || !res.recoveryToken) {
      setError(res.message);
      return;
    }
    setRecoveryToken(res.recoveryToken);
    setNotice(res.message);
    setStep('reset');
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword.length < 8) {
      setError('New password must be at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    setSubmitting(true);
    setError(null);
    setNotice(null);
    const res = await resetRecoveredPassword(recoveryToken, newPassword);
    setSubmitting(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setRecoveryToken('');
    setNewPassword('');
    setConfirmPassword('');
    setCode('');
    setNotice(res.message);
    setStep('done');
  };

  return (
    <AuthShell bannerTitle="Account Recovery">
      {step === 'request' && (
        <form onSubmit={handleRequestCode} className="space-y-4">
          <p className="text-xs text-[#686D76] dark:text-[#9CA0A8] leading-relaxed">
            Enter your registered account email, phone number, or User ID. If an active account matches, we will send a single-use 6-digit recovery code to your email address.
          </p>
          <div>
            <label htmlFor="fp-account" className="block text-sm font-medium mb-1.5">
              Account email, phone, or User ID
            </label>
            <input
              id="fp-account"
              type="text"
              value={account}
              onChange={(e) => setAccount(e.target.value)}
              placeholder="Enter account email, phone, or User ID"
              className="w-full h-12 px-4 rounded-xl bg-[#F4F5F7] dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm focus:outline-none focus:border-[#004AE2]"
            />
          </div>

          {error && (
            <p role="alert" className="text-xs font-medium text-[#F0525E]">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full h-12 rounded-full bg-[#004AE2] text-white text-sm font-semibold hover:bg-[#003ec0] disabled:opacity-60"
          >
            {submitting ? 'Sending Recovery Code...' : 'Send 6-Digit Recovery Code'}
          </button>

          <div className="text-center pt-1">
            <Link to="/login" className="text-sm font-medium hover:underline">
              Back to sign in
            </Link>
          </div>
        </form>
      )}

      {step === 'verify' && (
        <form onSubmit={handleVerifyCode} className="space-y-4">
          {notice && (
            <p role="status" className="text-xs font-medium text-[#10C478] leading-relaxed">
              {notice}
            </p>
          )}
          <div>
            <label htmlFor="fp-code" className="block text-sm font-medium mb-1.5">
              6-Digit Recovery Code
            </label>
            <input
              id="fp-code"
              type="text"
              inputMode="numeric"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="000000"
              autoComplete="one-time-code"
              className="w-full h-12 px-4 rounded-xl bg-[#F4F5F7] dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] font-mono-num text-base tracking-[0.25em] text-center focus:outline-none focus:border-[#004AE2]"
            />
          </div>

          {error && (
            <p role="alert" className="text-xs font-medium text-[#F0525E]">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting || code.length !== 6}
            className="w-full h-12 rounded-full bg-[#004AE2] text-white text-sm font-semibold hover:bg-[#003ec0] disabled:opacity-60"
          >
            {submitting ? 'Verifying Code...' : 'Verify Recovery Code'}
          </button>

          <button
            type="button"
            disabled={submitting || cooldownSeconds > 0}
            onClick={() => void handleResendRecovery()}
            className="w-full h-11 rounded-full bg-[#E8EAEE] dark:bg-[#242528] text-xs font-semibold hover:opacity-90 disabled:opacity-55"
          >
            {cooldownSeconds > 0
              ? `Resend Recovery Code (${cooldownSeconds}s)`
              : 'Resend 6-Digit Recovery Code'}
          </button>

          <div className="flex items-center justify-between text-xs pt-1">
            <button
              type="button"
              onClick={() => {
                setStep('request');
                setCode('');
                setError(null);
                setNotice(null);
              }}
              className="font-medium hover:underline"
            >
              Change account
            </button>
            <Link to="/login" className="font-medium hover:underline">
              Back to sign in
            </Link>
          </div>
        </form>
      )}

      {step === 'reset' && (
        <form onSubmit={handleResetPassword} className="space-y-4">
          {notice && (
            <p role="status" className="text-xs font-medium text-[#10C478]">
              {notice}
            </p>
          )}
          <div>
            <label htmlFor="fp-new-pwd" className="block text-sm font-medium mb-1.5">
              New Password (min 8 characters)
            </label>
            <div className="relative flex items-center">
              <input
                id="fp-new-pwd"
                type={showPwd ? 'text' : 'password'}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Enter new password"
                autoComplete="new-password"
                className="w-full h-12 pl-4 pr-12 rounded-xl bg-[#F4F5F7] dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm focus:outline-none focus:border-[#004AE2]"
              />
              <button
                type="button"
                onClick={() => setShowPwd((p) => !p)}
                aria-label={showPwd ? 'Hide password' : 'Show password'}
                className="absolute right-2 p-2 text-[#686D76]"
              >
                {showPwd ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <div>
            <label htmlFor="fp-confirm-pwd" className="block text-sm font-medium mb-1.5">
              Confirm New Password
            </label>
            <input
              id="fp-confirm-pwd"
              type={showPwd ? 'text' : 'password'}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              placeholder="Confirm new password"
              autoComplete="new-password"
              className="w-full h-12 px-4 rounded-xl bg-[#F4F5F7] dark:bg-[#141518] border border-[#D4D7DF] dark:border-[#2B2C32] text-sm focus:outline-none focus:border-[#004AE2]"
            />
          </div>

          {error && (
            <p role="alert" className="text-xs font-medium text-[#F0525E]">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full h-12 rounded-full bg-[#004AE2] text-white text-sm font-semibold hover:bg-[#003ec0] disabled:opacity-60"
          >
            {submitting ? 'Updating Password...' : 'Set New Password'}
          </button>
        </form>
      )}

      {step === 'done' && (
        <div className="space-y-4 text-center">
          <p role="status" className="text-sm font-medium text-[#10C478]">
            {notice || 'Password reset successfully.'}
          </p>
          <Link
            to="/login"
            className="w-full h-12 rounded-full bg-[#004AE2] text-white text-sm font-semibold hover:bg-[#003ec0] flex items-center justify-center"
          >
            Sign in with New Password
          </Link>
        </div>
      )}
    </AuthShell>
  );
};
