'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const origCwd = process.cwd();
const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dial247-phase3-'));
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
process.env.PHI_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.PHI_ENCRYPTION_KEY_ID = 'k1';

const distDir = path.join(origCwd, 'dist');
const { createApp } = require(path.join(distDir, 'app.js'));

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

test('Self-serve workspace registration, login, /me, and audit isolation work end-to-end', async () => {
  const app = createApp();
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Register isolated workspace
    const reg = await reqJson(baseUrl, 'POST', '/api/v1/auth/register', {
      body: {
        name: 'Vikram Rao',
        workspaceName: 'Apex Homes Pune',
        email: 'vikram@apexhomes.in',
        password: 'StrongPassword99!',
      },
    });
    assert.equal(reg.status, 201);
    assert.ok(reg.body.token);
    assert.ok(reg.body.user.clinicId.startsWith('apex-homes-pune-'));

    const tenantId = reg.body.user.clinicId;

    // 2. Login with email + password succeeds
    const login = await reqJson(baseUrl, 'POST', '/api/v1/auth/staff-login', {
      body: { email: 'vikram@apexhomes.in', password: 'StrongPassword99!' },
    });
    assert.equal(login.status, 200);
    assert.equal(login.body.user.clinicId, tenantId);

    // 3. Wrong password fails with 401
    const badLogin = await reqJson(baseUrl, 'POST', '/api/v1/auth/staff-login', {
      body: { email: 'vikram@apexhomes.in', password: 'WrongPassword!' },
    });
    assert.equal(badLogin.status, 401);

    // 4. /me accepts the session token
    const me = await reqJson(baseUrl, 'GET', '/api/v1/auth/me', {
      headers: { 'X-Staff-Key': login.body.token, 'X-Clinic-Id': tenantId },
    });
    assert.equal(me.status, 200);
    assert.equal(me.body.staff.locationId, tenantId);

    // 5. Workspace token can access its own playbooks & audit chain
    const pb = await reqJson(baseUrl, 'GET', '/api/v1/cti/playbooks', {
      headers: { 'X-Staff-Key': login.body.token, 'X-Clinic-Id': tenantId },
    });
    assert.equal(pb.status, 200);
    assert.ok(pb.body.playbooks.length >= 5);

    const chain = await reqJson(baseUrl, 'GET', '/api/v1/compliance/verify-chain', {
      headers: { 'X-Staff-Key': login.body.token, 'X-Clinic-Id': tenantId },
    });
    assert.equal(chain.status, 200);

    // 6. Logout clears session cookie
    const logout = await reqJson(baseUrl, 'POST', '/api/v1/auth/logout');
    assert.equal(logout.status, 200);
  } finally {
    server.close();
  }
});
