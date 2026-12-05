'use strict';
// Device telemetry upload: Lambda@Edge origin-request handler for POST /telemetry.
// The device sends one JSON document; each section it holds is stored in a private S3 bucket as
//   <boardid>/<type>/latest.json        the newest copy
//   <boardid>/<type>/<UTC time>.json    history (tagged so a lifecycle rule expires it)
// Only boards with a marker object <boardid>/enabled are accepted. Contents are untrusted input:
// anyone who knows an enabled board ID can post to it. docs: TELEMETRY.md
const crypto = require('node:crypto');

const BUCKET = 'tedder-device-telemetry';
const BUCKET_REGION = 'us-west-2';
const MAX_BODY_BYTES = 32 * 1024;
const MAX_LOG_CHARS = 8 * 1024;
const MAX_AIRPORTS = 200;
const KINDS = ['map', 'glass'];
const S3_TIMEOUT_MS = 4000;
const ALLOW_TTL_MS = 10 * 60 * 1000;
const DENY_TTL_MS = 60 * 1000;
const ALLOW_CACHE_MAX = 1000;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// One validator per section type. Anything not listed here is ignored.
const SECTIONS = {
  airports: (v) => Array.isArray(v) && v.length <= MAX_AIRPORTS &&
    v.every((a) => typeof a === 'string' && /^[A-Za-z0-9_-]{1,12}$/.test(a)),
  config: isObject,
  status: isObject,
  crash: isObject,
  log: (v) => typeof v === 'string' && v.length <= MAX_LOG_CHARS,
};

// Returns { doc, types } or { error }.
function parseDocument(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { return { error: 'not JSON' }; }
  if (!isObject(doc)) return { error: 'not a JSON object' };
  if (doc.v !== 1) return { error: 'unknown format version' };
  if (!KINDS.includes(doc.kind)) return { error: 'unknown kind' };
  if (typeof doc.boardid !== 'string' || !/^[0-9a-f]{12}$/.test(doc.boardid)) return { error: 'bad boardid' };
  if (typeof doc.fw !== 'string' || !/^[0-9A-Za-z._-]{1,32}$/.test(doc.fw)) return { error: 'bad fw' };
  if (typeof doc.reason !== 'string' || !/^[a-z]{1,16}$/.test(doc.reason)) return { error: 'bad reason' };
  const types = Object.keys(SECTIONS).filter((t) => doc[t] !== undefined);
  if (!types.length) return { error: 'no sections' };
  const bad = types.find((t) => !SECTIONS[t](doc[t]));
  if (bad) return { error: `bad section: ${bad}` };
  return { doc, types };
}

// AWS Signature Version 4 for an S3 request (no SDK: it costs cold-start time and memory).
// `key` must need no URI encoding.
function s3Request({ method, key, body = '', headers = {}, creds, now }) {
  const hmac = (k, data) => crypto.createHmac('sha256', k).update(data).digest();
  const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const host = `${BUCKET}.s3.${BUCKET_REGION}.amazonaws.com`;
  const hdrs = { ...headers, host, 'x-amz-content-sha256': sha(body), 'x-amz-date': amzDate };
  if (creds.sessionToken) hdrs['x-amz-security-token'] = creds.sessionToken;
  const names = Object.keys(hdrs).sort();
  const signed = names.join(';');
  const canonical = [method, `/${key}`, '', names.map((n) => `${n}:${hdrs[n]}\n`).join(''), signed,
    hdrs['x-amz-content-sha256']].join('\n');
  const scope = `${dateStamp}/${BUCKET_REGION}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha(canonical)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac('AWS4' + creds.secretAccessKey, dateStamp), BUCKET_REGION), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', signingKey).update(toSign).digest('hex');
  hdrs.authorization = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
  delete hdrs.host;  // fetch sets Host itself
  return { url: `https://${host}/${key}`, init: { method, headers: hdrs, body: method === 'PUT' ? body : undefined } };
}

async function s3(args) {
  const { url, init } = s3Request(args);
  const resp = await fetch(url, { ...init, signal: AbortSignal.timeout(S3_TIMEOUT_MS) });
  const text = await resp.text();
  return { ok: resp.ok, status: resp.status, text };
}

const allowCache = new Map();  // boardid -> { ok, until }

// True/false for known/unknown board; throws when S3 can't say.
async function boardEnabled(boardid, creds, now) {
  const hit = allowCache.get(boardid);
  if (hit && hit.until > now.getTime()) return hit.ok;
  const r = await s3({ method: 'HEAD', key: `${boardid}/enabled`, creds, now });
  // Without s3:ListBucket a missing object reads as 403
  if (!r.ok && r.status !== 403 && r.status !== 404) throw new Error(`marker check: HTTP ${r.status}`);
  if (allowCache.size >= ALLOW_CACHE_MAX) allowCache.clear();
  allowCache.set(boardid, { ok: r.ok, until: now.getTime() + (r.ok ? ALLOW_TTL_MS : DENY_TTL_MS) });
  return r.ok;
}

async function store(doc, types, ip, creds, now) {
  const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const puts = [];
  for (const type of types) {
    const body = JSON.stringify({
      v: doc.v, kind: doc.kind, boardid: doc.boardid, fw: doc.fw, reason: doc.reason,
      received: now.toISOString(), ip, [type]: doc[type],
    });
    for (const name of ['latest', stamp]) {
      const headers = { 'content-type': 'application/json' };
      if (name !== 'latest') headers['x-amz-tagging'] = 'retention=history';
      puts.push(s3({ method: 'PUT', key: `${doc.boardid}/${type}/${name}.json`, body, headers, creds, now })
        .then((r) => { if (!r.ok) throw new Error(`put ${type}: HTTP ${r.status} ${r.text.slice(0, 300)}`); }));
    }
  }
  await Promise.all(puts);
}

const reply = (status, statusDescription, body = '') => ({
  status: String(status),
  statusDescription,
  headers: {
    'content-type': [{ key: 'Content-Type', value: 'text/plain; charset=utf-8' }],
    'cache-control': [{ key: 'Cache-Control', value: 'no-store' }],
  },
  body,
});

exports.handler = async (event) => {
  const request = event.Records[0].cf.request;
  if (request.method !== 'POST') return reply(405, 'Method Not Allowed', 'POST only\n');
  const b = request.body || {};
  const raw = Buffer.from(b.data || '', b.encoding === 'base64' ? 'base64' : 'utf8');
  if (b.inputTruncated || raw.length > MAX_BODY_BYTES) return reply(413, 'Payload Too Large', 'too large\n');
  const { doc, types, error } = parseDocument(raw.toString('utf8'));
  if (error) return reply(400, 'Bad Request', `${error}\n`);

  const creds = {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    sessionToken: process.env.AWS_SESSION_TOKEN,
  };
  const now = new Date();
  try {
    if (!await boardEnabled(doc.boardid, creds, now)) return reply(403, 'Forbidden', 'unknown board\n');
    await store(doc, types, request.clientIp || '', creds, now);
  } catch (err) {
    console.error(JSON.stringify({ event: 'telemetry_store_error', boardid: doc.boardid, error: err.message }));
    return reply(502, 'Bad Gateway', 'storage failed\n');
  }
  console.log(JSON.stringify({ event: 'telemetry', boardid: doc.boardid, fw: doc.fw, reason: doc.reason, types, bytes: raw.length }));
  return reply(204, 'No Content');
};

exports._test = { parseDocument, s3Request, allowCache, MAX_BODY_BYTES };
