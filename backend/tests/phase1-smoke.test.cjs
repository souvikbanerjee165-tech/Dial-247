'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// Run in an isolated temp cwd so tests never pollute backend/data/ or conflict across runs
const origCwd = process.cwd();
const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dial247-smoke-'));
process.chdir(tmpCwd);
process.on('exit', () => {
  try {
    process.chdir(origCwd);
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  } catch {}
});

// Isolate test secrets & env before importing compiled dist modules
process.env.NODE_ENV = 'test';
process.env.ADMIN_API_KEY = crypto.randomBytes(32).toString('hex');
process.env.STAFF_API_KEY = crypto.randomBytes(32).toString('hex');
process.env.DIAL247_INTERNAL_SECRET = crypto.randomBytes(24).toString('hex');
process.env.PHI_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.PHI_ENCRYPTION_KEY_ID = 'k1';

const distDir = path.join(origCwd, 'dist');
const { normalizeIndiaPhoneE164, isWithinTraiCallingWindow } = require(path.join(distDir, 'routes', 'cti.routes.js'));
const { ctiStoreService } = require(path.join(distDir, 'services', 'cti', 'cti-store.service.js'));
const { createApp } = require(path.join(distDir, 'app.js'));
const { createStaffSessionToken } = require(path.join(distDir, 'middleware', 'auth.middleware.js'));

function requestJson(baseUrl, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, baseUrl);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      url,
      {
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode, body: json, raw });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('India E.164 normalization defaults 10-digit numbers to +91', () => {
  assert.equal(normalizeIndiaPhoneE164('9876543210'), '+919876543210');
  assert.equal(normalizeIndiaPhoneE164('09876543210'), '+919876543210');
  assert.equal(normalizeIndiaPhoneE164('919876543210'), '+919876543210');
  assert.equal(normalizeIndiaPhoneE164('+91 98765 43210'), '+919876543210');
  assert.equal(normalizeIndiaPhoneE164('+14155550199'), '+14155550199');
  assert.equal(normalizeIndiaPhoneE164(''), '');
});

test('TRAI IST calling window enforces 09:00-21:00 IST', () => {
  // 04:30 UTC == 10:00 IST (allowed)
  assert.equal(isWithinTraiCallingWindow(new Date('2026-12-19T04:30:00Z')).allowed, true);
  // 16:30 UTC == 22:00 IST (blocked)
  assert.equal(isWithinTraiCallingWindow(new Date('2026-12-19T16:30:00Z')).allowed, false);
  // 03:29 UTC == 08:59 IST (blocked)
  assert.equal(isWithinTraiCallingWindow(new Date('2026-12-19T03:29:00Z')).allowed, false);
  // 15:29 UTC == 20:59 IST (allowed)
  assert.equal(isWithinTraiCallingWindow(new Date('2026-12-19T15:29:00Z')).allowed, true);
});

test('CRM integration secrets are encrypted at rest and masked values do not overwrite them', async () => {
  const tenantId = 'smoke-crypto-tenant';
  const secretVal = 'super_secret_zoho_token_98765';
  await ctiStoreService.saveIntegration(tenantId, 'zoho', {
    enabled: true,
    config: { clientId: '1000.TEST', clientSecret: secretVal },
  });

  // Attempting to save a masked placeholder must preserve the original secret
  await ctiStoreService.saveIntegration(tenantId, 'zoho', {
    enabled: true,
    config: { clientId: '1000.TEST', clientSecret: 'sup••••765' },
  });

  const loaded = ctiStoreService.getIntegration(tenantId, 'zoho');
  assert.equal(loaded.config.clientSecret, secretVal);

  // Flush and verify on-disk file exists, is encrypted, and does NOT contain plaintext secret
  const storeFile = path.resolve(process.cwd(), 'data', 'dial247_integrations.json');
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(fs.existsSync(storeFile), true, 'Expected dial247_integrations.json to be persisted');
  const rawDisk = fs.readFileSync(storeFile, 'utf8');
  assert.equal(rawDisk.includes(secretVal), false, 'Plaintext CRM secret leaked to disk!');
  assert.equal(rawDisk.includes('enc:'), true, 'Expected encrypted ciphertext marker on disk');
});

test('Express routes enforce auth and tenant isolation', async () => {
  const app = createApp();
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Status is public and India-scoped
    const statusRes = await requestJson(baseUrl, 'GET', '/api/v1/cti/status');
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.product, 'Dial247');
    assert.equal(statusRes.body.region, 'IN');

    // 2. Knowledge query now requires auth
    const kbNoAuth = await requestJson(baseUrl, 'POST', '/api/v1/knowledge/query', {
      body: { query: 'pricing' },
    });
    assert.ok(kbNoAuth.status === 401 || kbNoAuth.status === 403, `Expected 401/403, got ${kbNoAuth.status}`);

    // 3. CTI logs POST without auth or internal secret is rejected
    const logsNoAuth = await requestJson(baseUrl, 'POST', '/api/v1/cti/logs', {
      body: { tenantId: 't1', fromNumber: '9876543210', toNumber: '9876543211' },
    });
    assert.ok(logsNoAuth.status === 401 || logsNoAuth.status === 403, `Expected 401/403, got ${logsNoAuth.status}`);

    // 4. Raw ADMIN_API_KEY without tenant context is rejected (no silent 'default' fallback)
    const missingTenant = await requestJson(baseUrl, 'GET', '/api/v1/cti/logs', {
      headers: { 'X-Staff-Key': process.env.ADMIN_API_KEY },
    });
    assert.equal(missingTenant.status, 403);
    assert.equal(missingTenant.body.error, 'TenantContextRequired');

    // 5. Raw STAFF_API_KEY cannot spoof an arbitrary tenant
    const spoofTenant = await requestJson(baseUrl, 'GET', '/api/v1/integrations', {
      headers: {
        'X-Staff-Key': process.env.STAFF_API_KEY,
        'X-Clinic-Id': 'smoke-tenant-a',
      },
    });
    assert.equal(spoofTenant.status, 403);

    // 6. Signed staff session token scoped to Tenant A works (also tests X-Staff-Api-Key compat)
    const tokenA = createStaffSessionToken('Alice', { role: 'staff', clinicId: 'smoke-tenant-a' }).token;
    const withTenantA = await requestJson(baseUrl, 'GET', '/api/v1/integrations', {
      headers: {
        'X-Staff-Api-Key': tokenA,
        'X-Clinic-Id': 'smoke-tenant-a',
      },
    });
    assert.equal(withTenantA.status, 200);
    assert.equal(Array.isArray(withTenantA.body.integrations), true);

    // 7. Token A cannot access Tenant B
    const crossTenant = await requestJson(baseUrl, 'GET', '/api/v1/integrations', {
      headers: {
        'X-Staff-Key': tokenA,
        'X-Clinic-Id': 'smoke-tenant-b',
      },
    });
    assert.equal(crossTenant.status, 403);

    // 8. Internal service secret can post a call log with explicit tenantId
    const internalLog = await requestJson(baseUrl, 'POST', '/api/v1/cti/logs', {
      headers: { 'X-Dial247-Internal-Secret': process.env.DIAL247_INTERNAL_SECRET },
      body: {
        id: 'smoke_call_1',
        tenantId: 'smoke-tenant-a',
        direction: 'inbound',
        fromNumber: '9876543210',
        toNumber: '8045678900',
        status: 'completed',
        durationSec: 12,
      },
    });
    assert.equal(internalLog.status, 201);
    assert.equal(internalLog.body.log.fromNumber, '+919876543210');

    // 9. Tenant B cannot see Tenant A's call log
    const tokenB = createStaffSessionToken('Bob', { role: 'staff', clinicId: 'smoke-tenant-b' }).token;
    const tenantBLogs = await requestJson(baseUrl, 'GET', '/api/v1/cti/logs', {
      headers: {
        'X-Staff-Key': tokenB,
        'X-Clinic-Id': 'smoke-tenant-b',
      },
    });
    assert.equal(tenantBLogs.status, 200);
    assert.equal(
      tenantBLogs.body.logs.some((l) => l.id === 'smoke_call_1'),
      false,
      'Cross-tenant call log leaked!'
    );
  } finally {
    server.close();
  }
});
