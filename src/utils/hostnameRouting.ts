export type FrontendHostMode = 'main' | 'admin' | 'preview';

export interface FrontendHostConfig {
  mainDomain: string;
  adminDomain: string;
  mainOrigin: string;
  adminOrigin: string;
}

export const DEFAULT_MAIN_DOMAIN = 'zoomex-one.com';
export const DEFAULT_ADMIN_DOMAIN = 'admin.zoomex-one.com';

export function normalizeFrontendHostname(rawHost?: string | null): string | null {
  if (!rawHost) return null;
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return null;
  const withoutPort = trimmed.startsWith('[')
    ? trimmed.slice(0, trimmed.indexOf(']') + 1 || trimmed.length)
    : trimmed.split(':')[0] ?? trimmed;
  return withoutPort.replace(/\.+$/, '') || null;
}

function normalizeFrontendOrigin(rawOrigin?: string | null): string | null {
  if (!rawOrigin) return null;
  const trimmed = rawOrigin.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function getFrontendHostConfig(): FrontendHostConfig {
  const viteEnv =
    (typeof import.meta !== 'undefined' &&
      (import.meta as unknown as { env?: Record<string, string | undefined> }).env) ||
    {};

  const mainDomain = normalizeFrontendHostname(viteEnv.VITE_MAIN_DOMAIN) ?? DEFAULT_MAIN_DOMAIN;
  const adminDomain = normalizeFrontendHostname(viteEnv.VITE_ADMIN_DOMAIN) ?? DEFAULT_ADMIN_DOMAIN;
  const mainOrigin = normalizeFrontendOrigin(viteEnv.VITE_MAIN_ORIGIN) ?? `https://${mainDomain}`;
  const adminOrigin =
    normalizeFrontendOrigin(viteEnv.VITE_ADMIN_ORIGIN) ?? `https://${adminDomain}`;

  return {
    mainDomain,
    adminDomain,
    mainOrigin,
    adminOrigin,
  };
}

export function classifyFrontendHostname(
  hostname: string | null | undefined,
  config: FrontendHostConfig = getFrontendHostConfig()
): FrontendHostMode {
  const normalized = normalizeFrontendHostname(hostname);
  if (!normalized) return 'preview';
  if (normalized === config.adminDomain) return 'admin';
  if (normalized === config.mainDomain || normalized === `www.${config.mainDomain}`) {
    return 'main';
  }
  return 'preview';
}

export function getCurrentFrontendHostMode(): FrontendHostMode {
  if (typeof window === 'undefined' || !window.location?.hostname) {
    return 'preview';
  }
  return classifyFrontendHostname(window.location.hostname);
}

export function resolveTrustedRedirectUrl(
  candidateUrl: string | null | undefined,
  fallbackOrigin: string
): string | null {
  if (!candidateUrl) return null;
  try {
    const parsed = new URL(candidateUrl);
    const allowed = new URL(fallbackOrigin);
    if (parsed.origin.toLowerCase() !== allowed.origin.toLowerCase()) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function buildAdminPortalRedirectUrl(
  pathname: string,
  search = '',
  config: FrontendHostConfig = getFrontendHostConfig()
): string {
  if (pathname === '/admin' || pathname.startsWith('/admin/')) {
    return `${config.adminOrigin}${pathname}${search}`;
  }
  return `${config.adminOrigin}/login`;
}
