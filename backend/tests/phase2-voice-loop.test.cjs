'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const origCwd = process.cwd();
const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dial247-phase2-'));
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
// Force deterministic heuristic summarization offline
delete process.env.OPENAI_API_KEY;
delete process.env.DEEPSEEK_API_KEY;
delete process.env.GEMINI_API_KEY;

const distDir = path.join(origCwd, 'dist');
const { summarizeCallTranscript } = require(path.join(distDir, 'services', 'cti', 'call-summarizer.service.js'));
const { createApp } = require(path.join(distDir, 'app.js'));
const { createStaffSessionToken } = require(path.join(distDir, 'middleware', 'auth.middleware.js'));

function requestRaw(baseUrl, method, urlPath, { headers = {}, body } = {}) {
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
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          let json = null;
          try {
            json = JSON.parse(buf.toString('utf8'));
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body: json, buf });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('Call summarizer extracts Indian budget, sentiment, intent, and IST callback time', async () => {
  const res = await summarizeCallTranscript({
    transcript: 'Caller: Haan, interested in 3 BHK flat. Budget is around ₹75 lakh. Please call me back tomorrow at 5 PM and send brochure on WhatsApp.',
    direction: 'outbound',
    contactName: 'Rohan Sharma',
    durationSec: 95,
    agentMode: 'ai',
  });

  assert.equal(res.source, 'heuristic');
  assert.equal(res.sentiment, 'Positive');
  assert.equal(res.intent, 'Property / Site Visit');
  assert.equal(res.budgetInr, '₹75 Lakh');
  assert.ok(res.callbackTimeIst && res.callbackTimeIst.includes('5 PM'), `Unexpected callbackTimeIst: ${res.callbackTimeIst}`);
  assert.ok(res.leadScore >= 80, `Expected high leadScore, got ${res.leadScore}`);
});

test('Post-call log auto-summarizes transcript and recording endpoint enforces tenant isolation', async () => {
  const app = createApp();
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Create a fake local MP3 file inside isolated cwd
    const recDir = path.join(tmpCwd, 'data', 'cti_recordings');
    fs.mkdirSync(recDir, { recursive: true });
    const fakeMp3 = Buffer.from('ID3FAKEAUDIOBYTES');
    fs.writeFileSync(path.join(recDir, 'p2_call_1.mp3'), fakeMp3);

    // 2. Internal voice_engine posts completed call with transcript (no summary supplied)
    const logRes = await requestRaw(baseUrl, 'POST', '/api/v1/cti/logs', {
      headers: { 'X-Dial247-Internal-Secret': process.env.DIAL247_INTERNAL_SECRET },
      body: {
        id: 'p2_call_1',
        tenantId: 'tenant-alpha',
        direction: 'inbound',
        fromNumber: '9876543210',
        toNumber: '8045678900',
        contactName: 'Priya Nair',
        durationSec: 120,
        transcript: 'Caller: Yes please share pricing for annual plan, budget is ₹25k. Call back tomorrow at 11 AM.',
        status: 'completed',
      },
    });
    assert.equal(logRes.status, 201);
    assert.ok(logRes.body.log.summary.includes('Pricing & Quote'));
    assert.equal(logRes.body.log.budgetInr, '₹25k');
    assert.ok(logRes.body.log.nextAction);

    // 3. Attach recording URL via internal webhook endpoint
    const recMeta = await requestRaw(baseUrl, 'POST', '/api/v1/cti/recordings/p2_call_1', {
      headers: { 'X-Dial247-Internal-Secret': process.env.DIAL247_INTERNAL_SECRET },
      body: {
        tenantId: 'tenant-alpha',
        localFilePath: 'p2_call_1.mp3',
      },
    });
    assert.equal(recMeta.status, 200);
    assert.equal(recMeta.body.call.recordingUrl, '/api/v1/cti/recordings/p2_call_1/audio');

    // 4. Tenant Alpha CAN stream recording audio
    const alphaToken = createStaffSessionToken('Alpha Agent', { role: 'staff', clinicId: 'tenant-alpha' }).token;
    const audioOk = await requestRaw(baseUrl, 'GET', '/api/v1/cti/recordings/p2_call_1/audio', {
      headers: { 'X-Staff-Key': alphaToken, 'X-Clinic-Id': 'tenant-alpha' },
    });
    assert.equal(audioOk.status, 200);
    assert.equal(audioOk.headers['content-type'], 'audio/mpeg');
    assert.deepEqual(audioOk.buf, fakeMp3);

    // 5. Tenant Beta CANNOT access Tenant Alpha's recording
    const betaToken = createStaffSessionToken('Beta Agent', { role: 'staff', clinicId: 'tenant-beta' }).token;
    const audioDenied = await requestRaw(baseUrl, 'GET', '/api/v1/cti/recordings/p2_call_1/audio', {
      headers: { 'X-Staff-Key': betaToken, 'X-Clinic-Id': 'tenant-beta' },
    });
    assert.equal(audioDenied.status, 403);
    assert.equal(audioDenied.body.error, 'CrossTenantForbidden');
  } finally {
    server.close();
  }
});
