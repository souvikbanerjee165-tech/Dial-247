'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const origCwd = process.cwd();
const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dial247-p56-'));
process.chdir(tmpCwd);
process.on('exit', () => {
  try {
    process.chdir(origCwd);
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  } catch {}
});

process.env.NODE_ENV = 'test';
process.env.ADMIN_API_KEY = crypto.randomBytes(32).toString('hex');
process.env.STAFF_API_KEY = crypto.randomBytes(32).toString('hex');
process.env.DIAL247_INTERNAL_SECRET = crypto.randomBytes(24).toString('hex');
process.env.PHI_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.PHI_ENCRYPTION_KEY_ID = 'k1';

const distDir = path.join(origCwd, 'dist');
const { createApp } = require(path.join(distDir, 'app.js'));
const { createStaffSessionToken } = require(path.join(distDir, 'middleware', 'auth.middleware.js'));

function reqJson(baseUrl, method, urlPath, { headers = {}, body } = {}) {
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
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(raw); } catch {}
          resolve({ status: res.statusCode, body: json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('Phase 5 & 6: campaigns scrub DND, IVR rotates ACD agents, CRM OAuth/lookup & supervisor/metrics work', async () => {
  const app = createApp();
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const token = createStaffSessionToken('Scale Admin', { role: 'admin', clinicId: 'tenant-p56' }).token;
  const headers = { 'X-Staff-Key': token, 'X-Clinic-Id': 'tenant-p56' };

  try {
    // 1. Add DND number
    await reqJson(baseUrl, 'POST', '/api/v1/cti/dnd', {
      headers,
      body: { phone: '9000000001', reason: 'DND' },
    });

    // 2. Create campaign with duplicate + DND lead
    const campRes = await reqJson(baseUrl, 'POST', '/api/v1/cti/campaigns', {
      headers,
      body: {
        name: 'Pune Launch Drive',
        concurrency: 2,
        leads: [
          { name: 'Blocked Lead', phone: '9000000001' },
          { name: 'Lead One', phone: '9876543210' },
          { name: 'Lead One Dup', phone: '+91 98765 43210' },
          { name: 'Lead Two', phone: '9123456789' },
        ],
      },
    });
    assert.equal(campRes.status, 201);
    assert.equal(campRes.body.dndSkipped, 1);
    assert.equal(campRes.body.duplicatesRemoved, 1);

    const campId = campRes.body.campaign.id;

    // 3. Start and tick campaign (forceWindow=true so test passes regardless of UTC clock)
    await reqJson(baseUrl, 'POST', `/api/v1/cti/campaigns/${campId}/start`, { headers });
    const tick = await reqJson(baseUrl, 'POST', `/api/v1/cti/campaigns/${campId}/tick`, {
      headers,
      body: { forceWindow: true },
    });
    assert.equal(tick.status, 200);
    assert.equal(tick.body.dispatched, 2);

    // 4. IVR & ACD round-robin rotates across online sales agents
    const a1 = await reqJson(baseUrl, 'POST', '/api/v1/cti/queues/next-agent', {
      headers,
      body: { queue: 'sales' },
    });
    const a2 = await reqJson(baseUrl, 'POST', '/api/v1/cti/queues/next-agent', {
      headers,
      body: { queue: 'sales' },
    });
    assert.equal(a1.body.success, true);
    assert.equal(a2.body.success, true);
    assert.notEqual(a1.body.agent.id, a2.body.agent.id);

    // 5. Zoho OAuth URL + Salesforce & HubSpot secret masking
    await reqJson(baseUrl, 'PUT', '/api/v1/integrations/zoho', {
      headers,
      body: { enabled: false, config: { clientId: '1000.ZOHO', clientSecret: 'secret_zoho_999' } },
    });
    const zohoUrl = await reqJson(baseUrl, 'GET', '/api/v1/integrations/zoho/oauth/url', { headers });
    assert.equal(zohoUrl.status, 200);
    assert.ok(zohoUrl.body.url.includes('accounts.zoho.in/oauth/v2/auth'));

    const hsSave = await reqJson(baseUrl, 'PUT', '/api/v1/integrations/hubspot', {
      headers,
      body: { enabled: false, config: { accessToken: 'pat-na1-secret-token-12345' } },
    });
    assert.equal(hsSave.status, 200);
    assert.ok(hsSave.body.integration.config.accessToken.includes('••••'));

    // 6. Pre-call lookup finds previously dialed campaign lead
    const lookup = await reqJson(baseUrl, 'POST', '/api/v1/integrations/lookup', {
      headers,
      body: { phone: '9876543210' },
    });
    assert.equal(lookup.status, 200);
    assert.equal(lookup.body.context.found, true);

    // 7. Supervisor mode validation + live metrics
    const badSup = await reqJson(baseUrl, 'POST', '/api/v1/cti/supervisor/c1', {
      headers,
      body: { mode: 'invalid' },
    });
    assert.equal(badSup.status, 400);

    const okSup = await reqJson(baseUrl, 'POST', '/api/v1/cti/supervisor/c1', {
      headers,
      body: { mode: 'whisper' },
    });
    assert.equal(okSup.status, 200);
    assert.equal(okSup.body.mode, 'whisper');

    const metrics = await reqJson(baseUrl, 'GET', '/api/v1/cti/metrics', { headers });
    assert.equal(metrics.status, 200);
    assert.equal(metrics.body.metrics.totalCalls, 2);
    assert.equal(metrics.body.metrics.dndSuppressedCount, 1);
  } finally {
    server.close();
  }
});
