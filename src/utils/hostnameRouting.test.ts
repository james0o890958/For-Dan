import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAdminPortalRedirectUrl,
  classifyFrontendHostname,
  normalizeFrontendHostname,
  resolveTrustedRedirectUrl,
  type FrontendHostConfig,
} from './hostnameRouting';

const TEST_CONFIG: FrontendHostConfig = {
  mainDomain: 'zoomex-one.com',
  adminDomain: 'admin.zoomex-one.com',
  mainOrigin: 'https://zoomex-one.com',
  adminOrigin: 'https://admin.zoomex-one.com',
};

test('classifyFrontendHostname identifies main, admin, and preview hostnames', () => {
  assert.equal(classifyFrontendHostname('zoomex-one.com', TEST_CONFIG), 'main');
  assert.equal(classifyFrontendHostname('ZOOMEX-ONE.COM', TEST_CONFIG), 'main');
  assert.equal(classifyFrontendHostname('www.zoomex-one.com', TEST_CONFIG), 'main');
  assert.equal(classifyFrontendHostname('zoomex-one.com:8080', TEST_CONFIG), 'main');

  assert.equal(classifyFrontendHostname('admin.zoomex-one.com', TEST_CONFIG), 'admin');
  assert.equal(classifyFrontendHostname('ADMIN.ZOOMEX-ONE.COM.', TEST_CONFIG), 'admin');

  assert.equal(classifyFrontendHostname('localhost', TEST_CONFIG), 'preview');
  assert.equal(classifyFrontendHostname('127.0.0.1', TEST_CONFIG), 'preview');
  assert.equal(classifyFrontendHostname('my-app.up.railway.app', TEST_CONFIG), 'preview');
  assert.equal(classifyFrontendHostname(null, TEST_CONFIG), 'preview');
});

test('normalizeFrontendHostname strips ports, trailing dots, and casing', () => {
  assert.equal(normalizeFrontendHostname(' Admin.Zoomex-One.com:443. '), 'admin.zoomex-one.com');
  assert.equal(normalizeFrontendHostname('[::1]:3000'), '[::1]');
  assert.equal(normalizeFrontendHostname(''), null);
});

test('resolveTrustedRedirectUrl prevents open redirects to untrusted origins', () => {
  assert.equal(
    resolveTrustedRedirectUrl('https://admin.zoomex-one.com/login', TEST_CONFIG.adminOrigin),
    'https://admin.zoomex-one.com/login'
  );
  assert.equal(
    resolveTrustedRedirectUrl('https://evil.example.com/login', TEST_CONFIG.adminOrigin),
    null
  );
  assert.equal(
    resolveTrustedRedirectUrl('javascript:alert(1)', TEST_CONFIG.adminOrigin),
    null
  );
});

test('buildAdminPortalRedirectUrl preserves /admin subpaths and falls back to /login', () => {
  assert.equal(
    buildAdminPortalRedirectUrl('/admin', '', TEST_CONFIG),
    'https://admin.zoomex-one.com/admin'
  );
  assert.equal(
    buildAdminPortalRedirectUrl('/admin/kyc', '?tab=pending', TEST_CONFIG),
    'https://admin.zoomex-one.com/admin/kyc?tab=pending'
  );
  assert.equal(
    buildAdminPortalRedirectUrl('/overview', '', TEST_CONFIG),
    'https://admin.zoomex-one.com/login'
  );
});
