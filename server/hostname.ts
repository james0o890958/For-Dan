import type { Request } from 'express';
import { normalizeAppOrigin, stripSurroundingQuotes } from './config';

export type HostMode = 'main' | 'admin' | 'preview';

export interface HostDomainConfig {
  mainDomain: string;
  adminDomain: string;
  mainOrigin: string;
  adminOrigin: string;
}

export interface RequestHostContext {
  hostname: string | null;
  hostWithPort: string | null;
  protocol: 'http' | 'https';
  mode: HostMode;
  canonicalOrigin: string | null;
  mainOrigin: string;
  adminOrigin: string;
}

declare global {
  namespace Express {
    interface Request {
      hostContext?: RequestHostContext;
    }
  }
}

export const DEFAULT_MAIN_DOMAIN = 'zoomex-one.com';
export const DEFAULT_ADMIN_DOMAIN = 'admin.zoomex-one.com';

export function normalizeHostname(rawHost?: string | null): string | null {
  const { value } = stripSurroundingQuotes(rawHost ?? undefined);
  if (!value) return null;
  const firstEntry = value.split(',')[0]?.trim().toLowerCase();
  if (!firstEntry) return null;

  // Strip port safely for IPv6 bracketed hosts and standard hostnames
  let withoutPort = firstEntry;
  if (firstEntry.startsWith('[')) {
    const closeIdx = firstEntry.indexOf(']');
    if (closeIdx > 0) {
      withoutPort = firstEntry.slice(0, closeIdx + 1);
    }
  } else {
    const colonIdx = firstEntry.indexOf(':');
    if (colonIdx > 0) {
      withoutPort = firstEntry.slice(0, colonIdx);
    }
  }

  const cleaned = withoutPort.replace(/\.+$/, '').trim();
  if (!cleaned || /[\s/\\@#?]/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

export function normalizeHostWithPort(rawHost?: string | null): string | null {
  const { value } = stripSurroundingQuotes(rawHost ?? undefined);
  if (!value) return null;
  const firstEntry = value.split(',')[0]?.trim().toLowerCase();
  if (!firstEntry || /[\s/\\@#?]/.test(firstEntry)) return null;
  return firstEntry;
}

export function getHostDomainConfigFromEnv(overrides?: Partial<HostDomainConfig>): HostDomainConfig {
  const mainDomain =
    normalizeHostname(overrides?.mainDomain ?? process.env.MAIN_DOMAIN) ?? DEFAULT_MAIN_DOMAIN;
  const adminDomain =
    normalizeHostname(overrides?.adminDomain ?? process.env.ADMIN_DOMAIN) ?? DEFAULT_ADMIN_DOMAIN;

  const mainOrigin =
    normalizeAppOrigin(overrides?.mainOrigin ?? process.env.MAIN_APP_ORIGIN) ??
    `https://${mainDomain}`;
  const adminOrigin =
    normalizeAppOrigin(overrides?.adminOrigin ?? process.env.ADMIN_APP_ORIGIN) ??
    `https://${adminDomain}`;

  return {
    mainDomain,
    adminDomain,
    mainOrigin,
    adminOrigin,
  };
}

export function classifyHostname(
  hostname: string | null | undefined,
  domainConfig: Pick<HostDomainConfig, 'mainDomain' | 'adminDomain'> = getHostDomainConfigFromEnv()
): HostMode {
  const normalized = normalizeHostname(hostname);
  if (!normalized) return 'preview';

  if (normalized === domainConfig.adminDomain) {
    return 'admin';
  }
  if (normalized === domainConfig.mainDomain || normalized === `www.${domainConfig.mainDomain}`) {
    return 'main';
  }
  return 'preview';
}

export function getEffectiveHostWithPort(
  req: Request,
  trustedProxyHops: number | false
): string | null {
  const trustProxy = trustedProxyHops !== false && trustedProxyHops > 0;
  const forwardedHost = trustProxy ? req.header('x-forwarded-host') : undefined;
  const rawHost = forwardedHost || req.header('host') || req.hostname;
  return normalizeHostWithPort(rawHost);
}

export function getEffectiveHostname(
  req: Request,
  trustedProxyHops: number | false
): string | null {
  const hostWithPort = getEffectiveHostWithPort(req, trustedProxyHops);
  return normalizeHostname(hostWithPort ?? req.hostname);
}

export function getEffectiveProtocol(
  req: Request,
  trustedProxyHops: number | false
): 'http' | 'https' {
  const trustProxy = trustedProxyHops !== false && trustedProxyHops > 0;
  if (trustProxy) {
    const forwardedProto = req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    if (forwardedProto === 'https') return 'https';
    if (forwardedProto === 'http') return 'http';
  }
  return req.secure || req.protocol === 'https' ? 'https' : 'http';
}

export function resolveRequestHostContext(
  req: Request,
  domainConfig: HostDomainConfig = getHostDomainConfigFromEnv(),
  trustedProxyHops: number | false = 1
): RequestHostContext {
  const hostWithPort = getEffectiveHostWithPort(req, trustedProxyHops);
  const hostname = normalizeHostname(hostWithPort ?? req.hostname);
  const protocol = getEffectiveProtocol(req, trustedProxyHops);
  const mode = classifyHostname(hostname, domainConfig);

  let canonicalOrigin: string | null = null;
  if (mode === 'admin') {
    canonicalOrigin = domainConfig.adminOrigin;
  } else if (mode === 'main') {
    canonicalOrigin = hostname === `www.${domainConfig.mainDomain}`
      ? `https://${hostname}`
      : domainConfig.mainOrigin;
  } else if (hostWithPort) {
    canonicalOrigin = `${protocol}://${hostWithPort}`;
  }

  return {
    hostname,
    hostWithPort,
    protocol,
    mode,
    canonicalOrigin,
    mainOrigin: domainConfig.mainOrigin,
    adminOrigin: domainConfig.adminOrigin,
  };
}
