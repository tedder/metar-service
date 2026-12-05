'use strict';

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { handler, _test } = require('./telemetry');

const BOARD = '0123456789ab';
const doc = (extra = {}) => ({ v: 1, kind: 'map', boardid: BOARD, fw: '0.6.0', reason: 'boot', airports: ['KPDX', 'OFF'], ...extra });
const event = (body, { method = 'POST', truncated = false } = {}) => ({ Records: [{ cf: { request: {
  method, uri: '/telemetry', clientIp: '192.0.2.1',
  body: { encoding: 'base64', inputTruncated: truncated, data: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)).toString('base64') },
} } }] });

let calls, realFetch, markerStatus, putStatus;
beforeEach(() => {
  calls = []; markerStatus = 200; putStatus = 200;
  _test.allowCache.clear();
  realFetch = global.fetch;
  global.fetch = async (url, init) => {
    calls.push({ url, ...init });
    const status = init.method === 'HEAD' ? markerStatus : putStatus;
    return { ok: status < 300, status, text: async () => '' };
  };
  process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE';
  process.env.AWS_SECRET_ACCESS_KEY = 'secret';
});
afterEach(() => { global.fetch = realFetch; });

const puts = () => calls.filter((c) => c.method === 'PUT');

describe('telemetry handler', () => {
  test('stores latest and history under boardid/type', async () => {
    const r = await handler(event(doc({ log: 'W (1) x: y\n' })));
    assert.equal(r.status, '204');
    const keys = puts().map((c) => new URL(c.url).pathname).sort();
    assert.equal(keys.length, 4);
    assert.ok(keys.includes(`/${BOARD}/airports/latest.json`));
    assert.ok(keys.includes(`/${BOARD}/log/latest.json`));
    assert.match(keys[0], new RegExp(`^/${BOARD}/airports/\\d{8}T\\d{6}Z\\.json$`));
  });

  test('only history objects are tagged; stored body holds just its own section', async () => {
    await handler(event(doc({ status: { up: 1 } })));
    for (const c of puts()) {
      assert.equal(c.headers['x-amz-tagging'], c.url.endsWith('latest.json') ? undefined : 'retention=history');
      const saved = JSON.parse(c.body);
      const type = new URL(c.url).pathname.split('/')[2];
      assert.ok(saved[type]);
      assert.equal(saved.ip, '192.0.2.1');
      assert.equal(type === 'airports' ? saved.status : saved.airports, undefined);
    }
  });

  test('unknown board: 403 and nothing written', async () => {
    markerStatus = 403;
    assert.equal((await handler(event(doc()))).status, '403');
    assert.equal(puts().length, 0);
  });

  test('marker check is cached', async () => {
    await handler(event(doc()));
    await handler(event(doc()));
    assert.equal(calls.filter((c) => c.method === 'HEAD').length, 1);
  });

  test('S3 trouble: 502, and not cached as unknown', async () => {
    markerStatus = 500;
    assert.equal((await handler(event(doc()))).status, '502');
    markerStatus = 200;
    assert.equal((await handler(event(doc()))).status, '204');
    putStatus = 500;
    assert.equal((await handler(event(doc()))).status, '502');
  });

  test('rejects GET, truncated, oversized and non-JSON bodies without touching S3', async () => {
    assert.equal((await handler(event(doc(), { method: 'GET' }))).status, '405');
    assert.equal((await handler(event(doc(), { truncated: true }))).status, '413');
    assert.equal((await handler(event('x'.repeat(_test.MAX_BODY_BYTES + 1)))).status, '413');
    assert.equal((await handler(event('{'))).status, '400');
    assert.equal(calls.length, 0);
  });
});

describe('parseDocument', () => {
  const err = (d) => _test.parseDocument(JSON.stringify(d)).error;
  test('accepts a full document', () => {
    const r = _test.parseDocument(JSON.stringify(doc({ config: {}, status: {}, crash: {}, log: '' })));
    assert.deepEqual(r.types.sort(), ['airports', 'config', 'crash', 'log', 'status']);
  });
  test('boardid cannot escape its prefix', () => {
    for (const boardid of ['../etc', '0123456789AB', '0123456789a', 'a/b', 5]) assert.equal(err(doc({ boardid })), 'bad boardid');
  });
  test('bad fields', () => {
    assert.ok(err([]));
    assert.ok(err(doc({ v: 2 })));
    assert.ok(err(doc({ kind: 'toaster' })));
    assert.ok(err(doc({ fw: 'a b' })));
    assert.ok(err(doc({ reason: 'Boot!' })));
    assert.ok(err({ v: 1, kind: 'map', boardid: BOARD, fw: '1', reason: 'boot' }));
    assert.equal(err(doc({ airports: Array(201).fill('KPDX') })), 'bad section: airports');
    assert.equal(err(doc({ log: 'x'.repeat(9000) })), 'bad section: log');
    assert.equal(err(doc({ config: [] })), 'bad section: config');
  });
});

test('s3Request signs and keeps secrets out of the URL', () => {
  const r = _test.s3Request({ method: 'PUT', key: `${BOARD}/log/latest.json`, body: '{}',
    creds: { accessKeyId: 'AKID', secretAccessKey: 'shh', sessionToken: 'tok' }, now: new Date('2026-12-04T00:00:00Z') });
  assert.match(r.init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKID\/20261204\/us-west-2\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
  assert.ok(!r.url.includes('shh'));
});
