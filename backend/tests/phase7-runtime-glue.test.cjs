'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const origCwd = process.cwd();
const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dial247-p7-'));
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
delete process.env.MSG91_AUTH_KEY;
delete process.env.DLT_SMS_WEBHOOK_URL;

const distDir = path.join(origCwd, 'dist');
const { createApp } = require(path.join(distDir, 'app.js'));
const { createStaffSessionToken } = require(path.join(distDir, 'middleware', 'auth.middleware.js'));
const { dltSmsService } = require(path.join(distDir, 'services', 'messaging', 'dlt-sms.service.js'));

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

test('Phase 7: WS ticket never leaks internal secret, internal IVR routes are auth-gated, and DLT SMS falls back safely', async () => {
  const app = createApp();
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const token = createStaffSessionToken('P7 Staff', { role: 'admin', clinicId: 'tenant-p7' }).token;
  const staffHeaders = { 'X-Staff-Key': token, 'X-Clinic-Id': 'tenant-p7' };
  const internalHeaders = { 'X-Dial247-Internal-Secret': process.env.DIAL247_INTERNAL_SECRET };

  try {
    // 1. Browser WS ticket is HMAC-signed and never exposes DIAL247_INTERNAL_SECRET
    const tkRes = await reqJson(baseUrl, 'POST', '/api/v1/cti/ws-ticket', { headers: staffHeaders });
    assert.equal(tkRes.status, 200);
    assert.equal(tkRes.body.tenantId, 'tenant-p7');
    assert.ok(tkRes.body.ticket.includes('.'));
    assert.equal(tkRes.body.wsUrl.includes(process.env.DIAL247_INTERNAL_SECRET), false, 'Internal secret leaked in WS URL!');

    // 2. Verify ticket signature matches HMAC-SHA256(DIAL247_INTERNAL_SECRET, payload)
    const [payloadB64, sig] = tkRes.body.ticket.split('.');
    const expectedSig = crypto
      .createHmac('sha256', process.env.DIAL247_INTERNAL_SECRET)
      .update(payloadB64)
      .digest('hex');
    assert.equal(sig, expectedSig);

    // 3. Internal IVR endpoints reject unauthenticated access
    const noAuthIvr = await reqJson(baseUrl, 'GET', '/api/v1/cti/ivr/internal?tenant_id=tenant-p7');
    assert.ok(noAuthIvr.status === 401 || noAuthIvr.status === 403);

    // 4. Internal IVR resolve works with X-Dial247-Internal-Secret
    const ivrRes = await reqJson(baseUrl, 'POST', '/api/v1/cti/ivr/resolve', {
      headers: internalHeaders,
      body: { tenantId: 'tenant-p7', digit: '1' },
    });
    assert.equal(ivrRes.status, 200);
    assert.equal(ivrRes.body.option.action, 'sales_queue');
    assert.ok(ivrRes.body.assignedAgent.phone);

    // 5. DLT SMS service returns sandbox fallback with DLT metadata when gateway unconfigured
    const smsRes = await dltSmsService.sendDltSms({
      toPhone: '9876543210',
      message: 'Namaste! Following up from Dial247.',
      entityId: '110100001111',
      header: 'DIALIN',
      templateId: '110700002222',
    });
    assert.equal(smsRes.sent, false);
    assert.equal(smsRes.provider, 'sandbox');
    assert.equal(smsRes.dltMeta.templateId, '110700002222');
  } finally {
    server.close();
  }
});
