'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const origCwd = process.cwd();
const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dial247-p9-'));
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
const { recordingStorageService } = require(path.join(distDir, 'services', 'cti', 'recording-storage.service.js'));

function reqRaw(baseUrl, method, urlPath, { headers = {}, body } = {}) {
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
          resolve({ status: res.statusCode, headers: res.headers, body: json, raw });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('Phase 9: recording storage sanitizes paths and GST tax invoice HTML is tenant-isolated', async () => {
  const stored = await recordingStorageService.storeAudioBuffer(
    'tenant/../../evil',
    'call_../../99',
    Buffer.from('ID3AUDIO'),
    'mp3'
  );
  assert.equal(stored.backend, 'local_disk');
  assert.equal(stored.storagePath.includes('..'), false);

  const app = createApp();
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const tokA = createStaffSessionToken('Admin A', { role: 'admin', clinicId: 'tenant-p9-a' }).token;
  const hdrA = { 'X-Staff-Key': tokA, 'X-Clinic-Id': 'tenant-p9-a' };
  const tokB = createStaffSessionToken('Admin B', { role: 'admin', clinicId: 'tenant-p9-b' }).token;
  const hdrB = { 'X-Staff-Key': tokB, 'X-Clinic-Id': 'tenant-p9-b' };

  try {
    const order = await reqRaw(baseUrl, 'POST', '/api/v1/india-billing/orders', { headers: hdrA });
    assert.equal(order.status, 201);
    const invId = order.body.invoice.id;

    // Tenant A gets printable GST HTML invoice with SAC 998314
    const htmlOk = await reqRaw(baseUrl, 'GET', `/api/v1/india-billing/invoices/${invId}/html`, { headers: hdrA });
    assert.equal(htmlOk.status, 200);
    assert.ok(htmlOk.raw.includes('SAC 998314'));
    assert.ok(htmlOk.raw.includes(order.body.invoice.invoiceNumber));

    // Tenant B gets 404 (cannot view Tenant A invoice)
    const htmlDenied = await reqRaw(baseUrl, 'GET', `/api/v1/india-billing/invoices/${invId}/html`, { headers: hdrB });
    assert.equal(htmlDenied.status, 404);
  } finally {
    server.close();
  }
});
