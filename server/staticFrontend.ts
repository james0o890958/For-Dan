import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import path from 'path';
import { applyNoStoreHeaders } from './middleware/security';

const HASHED_VITE_ASSET_REGEX =
  /^\/assets\/[^/]+[-.][A-Za-z0-9_-]{8,}\.(?:js|mjs|css|map|woff2?|ttf|otf|eot|svg|png|jpe?g|webp|avif|gif|ico|wasm|json)$/i;

export const STATIC_CACHE_HEADERS = {
  html: 'no-cache, must-revalidate',
  hashedAsset: 'public, max-age=31536000, immutable',
  unhashedPublicAsset: 'public, max-age=3600',
} as const;

export function isApiRequestPath(reqPath: string): boolean {
  return reqPath === '/api' || reqPath.startsWith('/api/');
}

export function isContentHashedViteAsset(urlPath: string): boolean {
  const cleanPath = urlPath.split('?')[0]?.trim() || '';
  if (!cleanPath.startsWith('/assets/')) return false;
  if (cleanPath.startsWith('/assets/aistudio/')) return false;
  return HASHED_VITE_ASSET_REGEX.test(cleanPath);
}

export function resolveStaticCacheControl(relativeUrlPath: string): string {
  const normalized = relativeUrlPath.startsWith('/') ? relativeUrlPath : `/${relativeUrlPath}`;
  if (normalized === '/index.html' || normalized === '/sw.js') {
    return STATIC_CACHE_HEADERS.html;
  }
  if (isContentHashedViteAsset(normalized)) {
    return STATIC_CACHE_HEADERS.hashedAsset;
  }
  return STATIC_CACHE_HEADERS.unhashedPublicAsset;
}

export function mountStaticFrontend(app: Express, distDir: string): void {
  const resolvedDistDir = path.resolve(distDir);
  const indexHtmlPath = path.join(resolvedDistDir, 'index.html');

  const staticMiddleware = express.static(resolvedDistDir, {
    etag: true,
    lastModified: true,
    index: 'index.html',
    setHeaders: (res: Response, filePath: string) => {
      if (res.getHeader('set-cookie') !== undefined) {
        applyNoStoreHeaders(res);
        return;
      }
      const relativePosix = '/' + path.relative(resolvedDistDir, filePath).split(path.sep).join('/');
      res.setHeader('Cache-Control', resolveStaticCacheControl(relativePosix));
    },
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (isApiRequestPath(req.path)) {
      next();
      return;
    }
    staticMiddleware(req, res, next);
  });

  app.get('*', (req: Request, res: Response, next: NextFunction) => {
    if (isApiRequestPath(req.path)) {
      next();
      return;
    }
    if (res.getHeader('set-cookie') !== undefined) {
      applyNoStoreHeaders(res);
    } else {
      res.setHeader('Cache-Control', STATIC_CACHE_HEADERS.html);
    }
    res.sendFile(indexHtmlPath);
  });
}
