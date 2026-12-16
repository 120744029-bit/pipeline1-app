// ============================================================
//  cloud-functions/api/checkin.js —— 打卡照片代理（网页版用）
//  网页端无法直传 S3（s3.cloud.ru 不支持浏览器 CORS 预检），
//  由本函数服务端 SigV4 签名转发 PUT/DELETE。
//  必须携带应用凭据 + 登录 JWT，双重校验。
// ============================================================
import crypto from 'crypto';
import { verifyToken } from './auth.js';

const APP_TOKEN = process.env.APP_API_TOKEN || 'pd-app-f174c8613578189b';
const S3_HOST = 's3.cloud.ru';
const S3_REGION = 'ru-central-1';
const S3_BUCKET = 'pipeline-checkin-001';
const S3_AK = process.env.CK_S3_AK || '86326236-2484-42f9-9659-505120034b25:c0d993a83c3da2f149c954b6152514db';
const S3_SK = process.env.CK_S3_SK || '31e3c9123effcd4a40308a8b53361b01';

const MAX_B64 = 2 * 1024 * 1024; // base64 上限约 2MB（实际约 109KB）

function hmac(key, msg) { return crypto.createHmac('sha256', key).update(msg).digest(); }
function sha256hex(s) { return crypto.createHash('sha256').update(s, 'binary').digest('hex'); }
function sha256bin(s) { return crypto.createHash('sha256').update(s, 'binary').digest(); }
function binToHex(buf) { return buf.toString('hex'); }

function checkKey(key) {
  if (typeof key !== 'string') return false;
  if (key.indexOf('checkin/') !== 0) return false;
  if (key.indexOf('..') !== -1 || key.indexOf('\\') !== -1 || key.indexOf('\0') !== -1) return false;
  return key.length <= 260;
}

// SigV4 服务端签名请求。method: PUT / DELETE
async function s3Request(method, key, bodyBuf) {
  const amzIso = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzIso.slice(0, 8);
  const payloadHash = sha256hex(bodyBuf ? bodyBuf.toString('binary') : '');
  const names = ['host', 'x-amz-content-sha256', 'x-amz-date'];
  const hv = { host: S3_HOST, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzIso };
  const canonicalHeaders = names.map(n => n + ':' + hv[n] + '\n').join('');
  const signedHeaders = names.join(';');
  const pathEnc = '/' + S3_BUCKET + '/' + key.split('/').map(encodeURIComponent).join('/');
  const canonicalRequest = [method, pathEnc, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = day + '/' + S3_REGION + '/s3/aws4_request';
  const sts = ['AWS4-HMAC-SHA256', amzIso, scope, sha256hex(canonicalRequest)].join('\n');
  let k = hmac('AWS4' + S3_SK, day);
  k = hmac(k, S3_REGION); k = hmac(k, 's3'); k = hmac(k, 'aws4_request');
  const sig = binToHex(hmac(k, sts));
  const auth = 'AWS4-HMAC-SHA256 Credential=' + S3_AK + '/' + scope +
    ', SignedHeaders=' + signedHeaders + ', Signature=' + sig;
  const headers = {
    'Host': S3_HOST,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzIso,
    'Authorization': auth
  };
  if (bodyBuf) headers['Content-Type'] = 'image/jpeg';
  const res = await fetch('https://' + S3_HOST + pathEnc, {
    method: method,
    headers: headers,
    body: bodyBuf || undefined
  });
  return res;
}

// ============================================================
//              EdgeOne 入口（与 auth.js 同样的包装）
// ============================================================
export async function onRequest(context) {
  const { request } = context;
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 200,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-App-Token, Authorization'
      }
    });
  }
  let body = {};
  if (request.method === 'POST') {
    try { body = await request.json(); } catch (e) { body = {}; }
  }
  const url = new URL(request.url);
  const req = {
    query: Object.fromEntries(url.searchParams.entries()),
    body: body,
    headers: Object.fromEntries(request.headers.entries())
  };
  let _data = null, _status = 200;
  const res = {
    status: (c) => { _status = c; return res; },
    json: (d) => { _data = d; return res; }
  };
  await handler(req, res);
  return new Response(_data !== null ? JSON.stringify(_data) : '', {
    status: _status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' }
  });
}

// ============================================================
//              业务处理
// ============================================================
export async function handler(req, res) {
  const appTok = (req.headers && req.headers['x-app-token']) || req.query.token || '';
  if (appTok !== APP_TOKEN) return res.status(401).json({ success: false, message: '未授权的应用' });

  const me = verifyToken(((req.headers.authorization || '')).replace(/^Bearer\s+/i, ''));
  if (!me) return res.status(401).json({ success: false, message: '登录已过期，请重新登录' });

  const action = req.query.action || (req.body && req.body.action) || '';
  const key = (req.body && req.body.key) || '';

  if (action === 'upload') {
    const data = (req.body && req.body.data) || '';
    if (!checkKey(key)) return res.status(400).json({ success: false, message: 'key 非法' });
    if (!data || data.length > MAX_B64) return res.status(400).json({ success: false, message: '照片数据为空或超出大小限制' });
    const bin = Buffer.from(data, 'base64');
    if (!bin.length) return res.status(400).json({ success: false, message: '照片数据无效' });
    try {
      const r = await s3Request('PUT', key, bin);
      if (r.status >= 200 && r.status < 300) return res.status(200).json({ success: true });
      const t = await r.text().catch(() => '');
      return res.status(502).json({ success: false, message: 'S3 ' + r.status + ' ' + String(t).slice(0, 150) });
    } catch (e) {
      return res.status(502).json({ success: false, message: '上传失败：' + e.message });
    }
  }

  if (action === 'delete') {
    if (!checkKey(key)) return res.status(400).json({ success: false, message: 'key 非法' });
    try {
      const r = await s3Request('DELETE', key, null);
      const ok = (r.status >= 200 && r.status < 300) || r.status === 404;
      return res.status(ok ? 200 : 502).json({ success: ok, message: ok ? '' : 'S3 ' + r.status });
    } catch (e) {
      return res.status(502).json({ success: false, message: '删除失败：' + e.message });
    }
  }

  return res.status(400).json({ success: false, message: 'Unknown action: ' + action });
}
