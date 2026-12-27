// ============================================================
//        cloud-functions/api/kv.js —— Upstash Redis 统一入口
//        整合：备注 + 阀门 + 清库
//        用法：/api/kv?action=save-note | get-notes | ...
// ============================================================
import https from 'https';
import { URL } from 'url';


// ---------- 统一鉴权：应用凭据 + JWT 角色 ----------
import crypto from 'crypto';
const APP_TOKEN = 'pd-app-f174c8613578189b';
const JWT_SECRET = 'fd68a9a239318fb25324d8c076512413e3de66a4fccb9374bf192a5d206beb12';
function _tok(req) {
  let t = (req.headers && req.headers.authorization) || '';
  t = t.replace(/^Bearer\s+/i, '');
  return t || (req.query && req.query._token) || '';
}
function _role(req) {
  const tok = _tok(req);
  if (!tok) return '';
  const p = String(tok).split('.');
  if (p.length !== 3) return '';
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(p[0] + '.' + p[1]).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(p[2]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return '';
  try {
    const pl = JSON.parse(Buffer.from(p[1], 'base64url').toString());
    if (!pl.exp || pl.exp < Date.now()) return '';
    return pl.role || '';
  } catch (e) { return ''; }
}
function _checkApp(req, res) {
  const t = (req.headers && req.headers['x-app-token']) || req.query.token || '';
  if (t !== APP_TOKEN) { res.status(401).json({ success: false, message: '未授权的应用' }); return false; }
  return true;
}
function _needAdmin(req, res) {
  const r = _role(req);
  if (r !== 'owner' && r !== 'admin') { res.status(403).json({ success: false, message: '需要管理员权限' }); return false; }
  return true;
}

// ---------- 通用请求封装 ----------
function httpsReq(method, url, headers, body) {
    return new Promise((resolve, reject) => {
        const parsedUrl = new URL(url);
        const options = {
            hostname: parsedUrl.hostname,
            port: 443,
            path: parsedUrl.pathname + parsedUrl.search,
            method: method,
            headers: headers
        };
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve({ status: res.statusCode, body: data }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}
const httpsGet = (url, headers) => httpsReq('GET', url, headers);
const httpsPost = (url, headers, body) => httpsReq('POST', url, headers, body);

// ---------- 环境变量 ----------
function getKvEnv() {
    const url = process.env.KV_REST_API_URL;
    const token = process.env.KV_REST_API_TOKEN;
    if (!url || !token) throw new Error('环境变量未设置');
    return { url, token };
}

// ============================================================
//              EdgeOne 入口（必须叫 onRequest）
// ============================================================
export async function onRequest(context) {
    const { request } = context;
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
        return new Response(null, {
            status: 200,
            headers: {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type, X-App-Token, Authorization'
            }
        });
    }

    let body = {};
    if (request.method === 'POST') {
        try { body = await request.json(); } catch (e) { body = {}; }
    }

    const req = {
        method: request.method,
        query: Object.fromEntries(url.searchParams.entries()),
        body: body,
        headers: Object.fromEntries(request.headers.entries())
    };

    let _responseData = null;
    let _responseStatus = 200;
    const res = {
        setHeader: () => {},
        status: (code) => { _responseStatus = code; return res; },
        json: (data) => { _responseData = data; return res; },
        end: () => { return res; }
    };

    await originalHandler(req, res);

    return new Response(_responseData !== null ? JSON.stringify(_responseData) : '', {
        status: _responseStatus,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*'
        }
    });
}

// ============================================================
//              以下是你原来的业务逻辑，一行都不改
// ============================================================
async function originalHandler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-App-Token, Authorization');
    if (req.method === 'OPTIONS') return res.status(200).end();

    const { action } = req.query;
  if (!_checkApp(req, res)) return;
  // 点口备注：普通用户可写「未点 + 非空备注」，其余点口写入/撤销仍需管理员
  if (['save-commission', 'delete-commission'].indexOf(action) !== -1) {
    const _b = req.body || {};
    const _noteOnly = action === 'save-commission' && _b.status === '未点' && typeof _b.note === 'string' && _b.note.trim() !== '';
    if (!_noteOnly && !_needAdmin(req, res)) return;
  }
  // 返修：游客只能写「已返修」，其余状态（返修已点/退回未返修）需管理员
  if (action === 'save-repair') {
    const rst = (req.body && req.body.status) || '';
    if (rst !== '已返修' && !_needAdmin(req, res)) return;
  }
  if (action === 'delete-repair' && !_needAdmin(req, res)) return;

    try {
        const { url: UPSTASH_URL, token: UPSTASH_TOKEN } = getKvEnv();
        const authHeaders = { 'Authorization': `Bearer ${UPSTASH_TOKEN}` };

        // ============================================================
        // 备注相关
        // ============================================================
        if (action === 'save-note') {
            if (req.method !== 'POST') return res.status(405).json({ success: false, message: '仅支持 POST' });
            const { bracketId, pipeNo, note, timestamp, user } = req.body || {};
            if (!bracketId || !pipeNo) return res.status(400).json({ success: false, message: '支架号和管线号不能为空' });

            // 空 note → 删除该支架+管线所有备注
            if (!note || note.trim() === '') {
                const prefix = `备注_${bracketId}_${pipeNo}`;
                const keysRes = await httpsGet(`${UPSTASH_URL}/keys/${encodeURIComponent(prefix + '*')}`, authHeaders);
                let matchKeys = [];
                try {
                    const keysData = JSON.parse(keysRes.body);
                    if (keysData && keysData.result && Array.isArray(keysData.result)) matchKeys = keysData.result;
                } catch (e) {}

                let deleted = 0;
                for (const k of matchKeys) {
                    try {
                        await httpsGet(`${UPSTASH_URL}/del/${encodeURIComponent(k)}`, authHeaders);
                        deleted++;
                    } catch (e) {}
                }
                return res.status(200).json({ success: true, message: '已删除 ' + deleted + ' 条备注', deleted });
            }

            // 正常保存
            const now = Date.now();
            const key = `备注_${bracketId}_${pipeNo}_${now}`;
            const data = { bracketId, pipeNo, note, user: user || '', time: timestamp || new Date().toLocaleString() };
            const saveRes = await httpsPost(
                `${UPSTASH_URL}/set/${encodeURIComponent(key)}`,
                { ...authHeaders, 'Content-Type': 'application/json' },
                JSON.stringify(JSON.stringify(data))
            );
            return res.status(200).json({ success: saveRes.status === 200, message: '备注已保存', key });
        }

        if (action === 'get-notes') {
            const { bracketId } = req.query;
            const pattern = bracketId ? `备注_${bracketId}_*` : '备注_*';
            const keysRes = await httpsGet(`${UPSTASH_URL}/keys/${encodeURIComponent(pattern)}`, authHeaders);
            const keysData = JSON.parse(keysRes.body);
            const allKeys = (keysData.result && Array.isArray(keysData.result)) ? keysData.result : [];
            if (allKeys.length === 0) return res.status(200).json({});

            const result = {};
            const BATCH = 100;
            for (let i = 0; i < allKeys.length; i += BATCH) {
                const batchKeys = allKeys.slice(i, i + BATCH);
                const mgetUrl = `${UPSTASH_URL}/mget/${batchKeys.map(k => encodeURIComponent(k)).join('/')}`;
                const mgetRes = await httpsGet(mgetUrl, authHeaders);
                const mgetData = JSON.parse(mgetRes.body);
                const values = (mgetData.result && Array.isArray(mgetData.result)) ? mgetData.result : [];

                batchKeys.forEach((key, idx) => {
                    let item = values[idx];
                    if (item === null || item === undefined) return;
                    try {
                        if (typeof item === 'string') item = JSON.parse(item);
                        if (typeof item === 'string') item = JSON.parse(item);
                    } catch (e) { return; }
                    if (!item) return;
                    const realKey = item.bracketId + '_' + item.pipeNo;
                    if (!result[realKey]) result[realKey] = { bracketId: item.bracketId, pipeNo: item.pipeNo, notes: [] };

                    if (item.note !== undefined) {
                        result[realKey].notes.push({ note: item.note, time: item.time || '', user: item.user || '' });
                    } else if (item.notes && Array.isArray(item.notes)) {
                        result[realKey].notes = result[realKey].notes.concat(
                            item.notes.map(n => ({ note: n.note, time: n.time || '', user: n.user || '' }))
                        );
                    }
                });
            }
            return res.status(200).json(result);
        }

        if (action === 'delete-note') {
            let { key, bracketId, pipeNo } = req.query;
            if (key) {
                if (!key.startsWith('备注_')) key = '备注_' + key;
                await httpsGet(`${UPSTASH_URL}/del/${encodeURIComponent(key)}`, authHeaders);
                return res.status(200).json({ success: true, message: '已删除', key });
            }
            if (!bracketId || !pipeNo) return res.status(400).json({ success: false, message: 'key 或 bracketId+pipeNo 至少一个' });

            const prefix = `备注_${bracketId}_${pipeNo}`;
            const keysRes = await httpsGet(`${UPSTASH_URL}/keys/${encodeURIComponent(prefix + '*')}`, authHeaders);
            const keysData = JSON.parse(keysRes.body);
            const allKeys = (keysData && Array.isArray(keysData.result)) ? keysData.result : [];
            if (allKeys.indexOf(prefix) === -1) allKeys.push(prefix);

            let deleted = 0;
            for (const k of allKeys) {
                try { await httpsGet(`${UPSTASH_URL}/del/${encodeURIComponent(k)}`, authHeaders); deleted++; } catch (e) {}
            }
            return res.status(200).json({ success: true, message: '已删除 ' + deleted + ' 条备注', deleted });
        }

        // ============================================================
        // 阀门相关
        // ============================================================
        if (action === 'save-valve') {
            if (req.method !== 'POST') return res.status(405).json({ success: false, message: '仅支持 POST' });
            const { valveTag, weldNo1, weldNo2, serialNo, timestamp, user } = req.body || {};
            if (!valveTag) return res.status(400).json({ success: false, message: '阀门位号不能为空' });

            const key = `阀门_${valveTag}`;
            const data = { valveTag, weldNo1: weldNo1 || '', weldNo2: weldNo2 || '', serialNo: serialNo || '', user: user || '', updateTime: timestamp || new Date().toLocaleString() };
            const saveRes = await httpsPost(
                `${UPSTASH_URL}/set/${encodeURIComponent(key)}`,
                { ...authHeaders, 'Content-Type': 'application/json' },
                JSON.stringify(JSON.stringify(data))
            );
            return res.status(200).json({ success: saveRes.status === 200, message: '阀门数据已保存', key });
        }

        if (action === 'get-valves') {
            const keysRes = await httpsGet(`${UPSTASH_URL}/keys/${encodeURIComponent('阀门_*')}`, authHeaders);
            const keysData = JSON.parse(keysRes.body);
            const allKeys = (keysData.result && Array.isArray(keysData.result)) ? keysData.result : [];
            if (allKeys.length === 0) return res.status(200).json({ success: true, total: 0, data: [] });

            const results = await Promise.all(allKeys.map(async (key) => {
                try {
                    const valRes = await httpsGet(`${UPSTASH_URL}/get/${encodeURIComponent(key)}`, authHeaders);
                    const valData = JSON.parse(valRes.body);
                    if (valData && valData.result) {
                        let item = valData.result;
                        if (typeof item === 'string') item = JSON.parse(item);
                        if (typeof item === 'string') item = JSON.parse(item);
                        if (item && item.valveTag) {
                            return { key, valveTag: item.valveTag, weldNo1: item.weldNo1 || '', weldNo2: item.weldNo2 || '', serialNo: item.serialNo || '', user: item.user || '', updateTime: item.updateTime || '' };
                        }
                    }
                } catch (e) {}
                return null;
            }));
            const valid = results.filter(x => x !== null);
            return res.status(200).json({ success: true, total: valid.length, data: valid });
        }

        if (action === 'delete-valve') {
            if (req.query.all === '1') {
                const keysRes = await httpsGet(`${UPSTASH_URL}/keys/${encodeURIComponent('阀门_*')}`, authHeaders);
                const keysData = JSON.parse(keysRes.body);
                const allKeys = (keysData.result && Array.isArray(keysData.result)) ? keysData.result : [];
                let deleted = 0;
                for (const k of allKeys) {
                    try { await httpsGet(`${UPSTASH_URL}/del/${encodeURIComponent(k)}`, authHeaders); deleted++; } catch (e) {}
                }
                return res.status(200).json({ success: true, message: '已清空 ' + deleted + ' 条阀门录入', deleted });
            }
            let { key } = req.query;
            if (!key) return res.status(400).json({ success: false, message: 'key 不能为空' });
            if (!key.startsWith('阀门_')) key = `阀门_${key}`;
            await httpsGet(`${UPSTASH_URL}/del/${encodeURIComponent(key)}`, authHeaders);
            return res.status(200).json({ success: true, message: '已删除', key });
        }

        // ============================================================
        // 委托单点口状态（动态库）：管理员可写，读不限
        // key = 点口_<id>；id 由 图纸号|管线号|焊口号|直径|焊工号|日期 组成
        // ============================================================
        if (action === 'save-commission') {
            if (req.method !== 'POST') return res.status(405).json({ success: false, message: '仅支持 POST' });
            const { id, status, date, user, note } = req.body || {};
            if (!id) return res.status(400).json({ success: false, message: '缺少 id' });
            if (status !== '已点' && status !== '未点') return res.status(400).json({ success: false, message: '状态只能是 已点/未点' });
            const key = `点口_${id}`;
            const noteText = typeof note === 'string' ? note.trim() : '';
            if (status === '未点' && !noteText) {
                await httpsGet(`${UPSTASH_URL}/del/${encodeURIComponent(key)}`, authHeaders);
                return res.status(200).json({ success: true, message: '已撤销点口' });
            }
            const data = { id, status, date: status === '已点' ? (date || new Date().toISOString().slice(0, 10)) : '', user: user || '', note: noteText, time: Date.now() };
            const saveRes = await httpsPost(
                `${UPSTASH_URL}/set/${encodeURIComponent(key)}`,
                { ...authHeaders, 'Content-Type': 'application/json' },
                JSON.stringify(JSON.stringify(data))
            );
            return res.status(200).json({ success: saveRes.status === 200, message: noteText ? '备注已写入' : '点口状态已写入' });
        }

        if (action === 'get-commission') {
            const keysRes = await httpsGet(`${UPSTASH_URL}/keys/${encodeURIComponent('点口_*')}`, authHeaders);
            let keys = [];
            try { const j = JSON.parse(keysRes.body); if (j && Array.isArray(j.result)) keys = j.result; } catch (e) {}
            const result = {};
            const BATCH = 100;
            for (let i = 0; i < keys.length; i += BATCH) {
                const batch = keys.slice(i, i + BATCH);
                const mgetRes = await httpsGet(`${UPSTASH_URL}/mget/${batch.map(k => encodeURIComponent(k)).join('/')}`, authHeaders);
                let vals = [];
                try { const j = JSON.parse(mgetRes.body); if (j && Array.isArray(j.result)) vals = j.result; } catch (e) {}
                batch.forEach((k, idx) => {
                    let v = vals[idx];
                    if (v == null) return;
                    try { if (typeof v === 'string') v = JSON.parse(v); if (typeof v === 'string') v = JSON.parse(v); } catch (e) { return; }
                    if (v && v.id) result[v.id] = { '状态': v.status || '已点', '日期': v.date || '', user: v.user || '', note: v.note || '' };
                });
            }
            return res.status(200).json({ success: true, data: result });
        }

        if (action === 'delete-commission') {
            const { id } = req.query;
            if (!id) return res.status(400).json({ success: false, message: '缺少 id' });
            await httpsGet(`${UPSTASH_URL}/del/${encodeURIComponent('点口_' + id)}`, authHeaders);
            return res.status(200).json({ success: true, message: '已删除点口记录' });
        }

        // ============================================================
        // 返修状态（动态库）：游客可写「已返修」，其余状态需管理员
        // key = 返修_<id>；历史 = [{状态,日期,user}]
        // ============================================================
        if (action === 'save-repair') {
            if (req.method !== 'POST') return res.status(405).json({ success: false, message: '仅支持 POST' });
            const { id, status, date, user, history } = req.body || {};
            if (!id) return res.status(400).json({ success: false, message: '缺少 id' });
            if (['未返修', '已返修', '返修已点'].indexOf(status) === -1) return res.status(400).json({ success: false, message: '状态只能是 未返修/已返修/返修已点' });
            const today = new Date().toISOString().slice(0, 10);
            let hist = Array.isArray(history) ? history.slice(-19) : [];
            const last = hist[hist.length - 1];
            if (!last || last['状态'] !== status || last['日期'] !== (date || today)) {
                hist.push({ '状态': status, '日期': date || today, user: user || '' });
            }
            const data = { id, status, date: date || today, user: user || '', history: hist, time: Date.now() };
            const saveRes = await httpsPost(
                `${UPSTASH_URL}/set/${encodeURIComponent('返修_' + id)}`,
                { ...authHeaders, 'Content-Type': 'application/json' },
                JSON.stringify(JSON.stringify(data))
            );
            return res.status(200).json({ success: saveRes.status === 200, message: '返修状态已写入' });
        }

        if (action === 'get-repair') {
            const keysRes = await httpsGet(`${UPSTASH_URL}/keys/${encodeURIComponent('返修_*')}`, authHeaders);
            let keys = [];
            try { const j = JSON.parse(keysRes.body); if (j && Array.isArray(j.result)) keys = j.result; } catch (e) {}
            const result = {};
            const BATCH = 100;
            for (let i = 0; i < keys.length; i += BATCH) {
                const batch = keys.slice(i, i + BATCH);
                const mgetRes = await httpsGet(`${UPSTASH_URL}/mget/${batch.map(k => encodeURIComponent(k)).join('/')}`, authHeaders);
                let vals = [];
                try { const j = JSON.parse(mgetRes.body); if (j && Array.isArray(j.result)) vals = j.result; } catch (e) {}
                batch.forEach((k, idx) => {
                    let v = vals[idx];
                    if (v == null) return;
                    try { if (typeof v === 'string') v = JSON.parse(v); if (typeof v === 'string') v = JSON.parse(v); } catch (e) { return; }
                    if (v && v.id) result[v.id] = { '状态': v.status || '', '日期': v.date || '', user: v.user || '', '历史': Array.isArray(v.history) ? v.history : [] };
                });
            }
            return res.status(200).json({ success: true, data: result });
        }

        if (action === 'delete-repair') {
            const { id } = req.query;
            if (!id) return res.status(400).json({ success: false, message: '缺少 id' });
            await httpsGet(`${UPSTASH_URL}/del/${encodeURIComponent('返修_' + id)}`, authHeaders);
            return res.status(200).json({ success: true, message: '已删除返修记录' });
        }

        if (action === 'clear-commission') {
            if (req.method !== 'POST') return res.status(405).json({ success: false, message: '仅支持 POST' });
            const { confirm } = req.body || {};
            if (confirm !== 'CLEAR') return res.status(400).json({ success: false, message: '缺少确认参数 confirm=CLEAR' });
            let deleted = 0;
            for (const prefix of ['点口_', '返修_']) {
                const keysRes = await httpsGet(`${UPSTASH_URL}/keys/${encodeURIComponent(prefix + '*')}`, authHeaders);
                let keys = [];
                try { const j = JSON.parse(keysRes.body); if (j && Array.isArray(j.result)) keys = j.result; } catch (e) {}
                for (const k of keys) {
                    try { await httpsGet(`${UPSTASH_URL}/del/${encodeURIComponent(k)}`, authHeaders); deleted++; } catch (e) {}
                }
            }
            return res.status(200).json({ success: true, message: '已清除动态库', deleted });
        }

        // ============================================================
        // 清空整库
        // ============================================================
        if (action === 'flush-db') {
            if (req.method !== 'POST') return res.status(405).json({ success: false, message: '仅支持 POST' });
            const { confirm } = req.body || {};
            if (confirm !== 'FLUSH') return res.status(400).json({ success: false, message: '缺少确认参数 confirm=FLUSH' });

            const flushRes = await httpsPost(`${UPSTASH_URL}/flushdb`, { ...authHeaders, 'Content-Type': 'application/json' }, '');
            let ok = false;
            try {
                const data = JSON.parse(flushRes.body);
                ok = data && data.result === 'OK';
            } catch (e) { ok = flushRes.status === 200; }
            return res.status(200).json({ success: ok, message: ok ? '已清空整个 Redis 库' : '清空失败', status: flushRes.status });
        }

        return res.status(400).json({ success: false, message: '未知 action: ' + action });

    } catch (error) {
        console.error('KV 操作失败:', error);
        return res.status(500).json({ success: false, message: '服务器错误: ' + error.message });
    }
}
