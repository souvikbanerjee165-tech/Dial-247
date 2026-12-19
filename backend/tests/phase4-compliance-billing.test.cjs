'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const origCwd = process.cwd();
const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dial247-phase4-'));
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
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_dial247_verify';

const distDir = path.join(origCwd, 'dist');
const { createApp } = require(path.join(distDir, 'app.js'));
const { createStaffSessionToken } = require(path.join(distDir, 'middleware', 'auth.middleware.js'));
const { computeGstBreakdown, verifyRazorpaySignature } = require(path.join(distDir, 'services', 'billing', 'india-billing.service.js'));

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

test('GST 18% splits CGST+SGST intra-state and IGST inter-state', () => {
  const intra = computeGstBreakdown(10000, '27', '27');
  assert.equal(intra.cgstInr, 900);
  assert.equal(intra.sgstInr, 900);
  assert.equal(intra.igstInr, 0);
  assert.equal(intra.totalInr, 11800);

  const inter = computeGstBreakdown(10000, '29', '27');
  assert.equal(inter.cgstInr, 0);
  assert.equal(inter.sgstInr, 0);
  assert.equal(inter.igstInr, 1800);
  assert.equal(inter.totalInr, 11800);
});

test('Razorpay HMAC-SHA256 payment verification passes valid signatures and rejects tampered ones', () => {
  const orderId = 'order_test_123';
  const paymentId = 'pay_test_456';
  const secret = process.env.RAZORPAY_KEY_SECRET;
  const sig = crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');

  assert.equal(verifyRazorpaySignature(orderId, paymentId, sig, secret), true);
  assert.equal(verifyRazorpaySignature(orderId, paymentId, 'bad' + sig.slice(3), secret), false);
});

test('DND scrubbing blocks promotional dials, DPDP export/erasure are tenant-isolated, and INR billing invoices work', async () => {
  const app = createApp();
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const tokenA = createStaffSessionToken('Admin A', { role: 'admin', clinicId: 'tenant-p4-a' }).token;
  const headersA = { 'X-Staff-Key': tokenA, 'X-Clinic-Id': 'tenant-p4-a' };

  const tokenB = createStaffSessionToken('Admin B', { role: 'admin', clinicId: 'tenant-p4-b' }).token;
  const headersB = { 'X-Staff-Key': tokenB, 'X-Clinic-Id': 'tenant-p4-b' };

  try {
    // 1. Add number to Tenant A DND list
    const addRes = await reqJson(baseUrl, 'POST', '/api/v1/cti/dnd', {
      headers: headersA,
      body: { phone: '9876543210', reason: 'NCPR registered' },
    });
    assert.equal(addRes.status, 201);

    // 2. Promotional dial to DND number is blocked with 403 DndSuppressed
    const blocked = await reqJson(baseUrl, 'POST', '/api/v1/cti/dial', {
      headers: headersA,
      body: { toNumber: '9876543210', isTransactional: false },
    });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error, 'DndSuppressed');

    // 3. Bulk import DND list
    const imp = await reqJson(baseUrl, 'POST', '/api/v1/cti/dnd/import', {
      headers: headersA,
      body: { phones: ['9123456789', '9988776655', 'invalid'] },
    });
    assert.equal(imp.status, 200);
    assert.equal(imp.body.imported, 2);

    // 4. Create a call log for Tenant A, verify Tenant B DPDP export sees 0 calls
    await reqJson(baseUrl, 'POST', '/api/v1/cti/logs', {
      headers: { 'X-Dial247-Internal-Secret': process.env.DIAL247_INTERNAL_SECRET },
      body: {
        id: 'dpdp_call_1',
        tenantId: 'tenant-p4-a',
        direction: 'outbound',
        fromNumber: '8045678900',
        toNumber: '9123456789',
        durationSec: 600, // 10 minutes
        status: 'completed',
      },
    });

    const expB = await reqJson(baseUrl, 'POST', '/api/v1/cti/dpdp/export', {
      headers: headersB,
      body: { phone: '9123456789' },
    });
    assert.equal(expB.body.data.callCount, 0);

    // 5. Tenant A DPDP export finds the call, then erases it
    const expA = await reqJson(baseUrl, 'POST', '/api/v1/cti/dpdp/export', {
      headers: headersA,
      body: { phone: '9123456789' },
    });
    assert.equal(expA.body.data.callCount, 1);

    const eraseA = await reqJson(baseUrl, 'POST', '/api/v1/cti/dpdp/erase', {
      headers: headersA,
      body: { phone: '9123456789' },
    });
    assert.equal(eraseA.body.result.deletedCalls, 1);

    // 6. INR Billing profile + GST invoice + Razorpay order + verify signature
    await reqJson(baseUrl, 'PUT', '/api/v1/india-billing/profile', {
      headers: headersA,
      body: { planId: 'growth', stateCode: '29', gstin: '29ABCDE1234F1Z5', legalName: 'Acme Bangalore Pvt Ltd' },
    });

    const orderRes = await reqJson(baseUrl, 'POST', '/api/v1/india-billing/orders', { headers: headersA });
    assert.equal(orderRes.status, 201);
    assert.equal(orderRes.body.invoice.baseAmountInr, 14999);
    assert.ok(orderRes.body.invoice.igstInr > 0); // inter-state KA vs MH

    const rzpOrderId = orderRes.body.invoice.razorpayOrderId;
    const payId = 'pay_smoke_789';
    const goodSig = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${rzpOrderId}|${payId}`)
      .digest('hex');

    const verRes = await reqJson(baseUrl, 'POST', '/api/v1/india-billing/verify', {
      headers: headersA,
      body: { orderId: rzpOrderId, paymentId: payId, signature: goodSig },
    });
    assert.equal(verRes.status, 200);
    assert.equal(verRes.body.invoice.status, 'paid');
  } finally {
    server.close();
  }
});
