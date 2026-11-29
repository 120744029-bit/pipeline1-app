// ============================================================
//              cloud-functions/api/work.js —— EdgeOne 版本
// ============================================================
import { neon } from '@neondatabase/serverless';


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

export async function onRequest(context) {
    const { request } = context;
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
        return new Response(null, {
            status: 200,
            headers: {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type, X-App-Token, Authorization'
            }
        });
    }

    let body = {};
    if (request.method === 'POST' || request.method === 'PUT' || request.method === 'DELETE') {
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
//              以下是你原来的业务逻辑，一行都不用改
// ============================================================
async function originalHandler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-App-Token, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { action } = req.query;
  if (!_checkApp(req, res)) return;
  if (['report-clear', 'report-delete'].indexOf(action) !== -1 && !_needAdmin(req, res)) return;

  try {
    const sql = neon(process.env.DATABASE_URL);

    if (action === 'init') {
      await sql`
        CREATE TABLE IF NOT EXISTS work_teams (
          id SERIAL PRIMARY KEY,
          area TEXT NOT NULL,
          fitter TEXT DEFAULT '',
          welder TEXT DEFAULT '',
          helper TEXT DEFAULT '',
          sort_order INT DEFAULT 0,
          created_at TIMESTAMPTZ DEFAULT NOW()
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS work_records (
          id SERIAL PRIMARY KEY,
          team_id INT NOT NULL REFERENCES work_teams(id) ON DELETE CASCADE,
          work_date DATE NOT NULL,
          unit TEXT NOT NULL,
          quantity NUMERIC DEFAULT 0,
          note TEXT DEFAULT '',
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW(),
          UNIQUE(team_id, work_date, unit)
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS work_columns (
          id SERIAL PRIMARY KEY,
          col_key TEXT UNIQUE NOT NULL,
          col_name TEXT NOT NULL,
          sort_order INT DEFAULT 0,
          created_at TIMESTAMPTZ DEFAULT NOW()
        )
      `;

      const defaults = [
        ['管道安装寸数', '管道安装寸数', 1],
        ['管道预制寸数', '管道预制寸数', 2],
        ['支架安装个数', '支架安装个数', 3],
        ['支架安装重量', '支架安装重量', 4],
        ['阀门安装台数', '阀门安装台数', 5]
      ];
      for (const [k, n, o] of defaults) {
        await sql`
          INSERT INTO work_columns (col_key, col_name, sort_order)
          VALUES (${k}, ${n}, ${o})
          ON CONFLICT (col_key) DO NOTHING
        `;
      }

      await sql`CREATE INDEX IF NOT EXISTS idx_work_records_date ON work_records(work_date)`;
      await sql`CREATE INDEX IF NOT EXISTS idx_work_records_team ON work_records(team_id)`;

      const tables = await sql`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public'
        ORDER BY table_name
      `;
      const cols = await sql`
        SELECT id, col_key, col_name, sort_order
        FROM work_columns ORDER BY sort_order
      `;
      return res.status(200).json({
        success: true,
        message: '工作量表初始化完成',
        tables: tables.map(t => t.table_name),
        columns: cols
      });
    }

    if (action === 'latest-date-get') {
      const rows = await sql`
        SELECT MAX(work_date)::text AS latest_date FROM work_records
      `;
      const latest = (rows[0] && rows[0].latest_date) || '';
      return res.status(200).json({ success: true, date: latest });
    }

    if (action === 'latest-records-get') {
      const dateRows = await sql`
        SELECT MAX(work_date)::text AS latest_date FROM work_records
      `;
      let latest = (dateRows[0] && dateRows[0].latest_date) || '';

      if (!latest) {
        latest = new Date().toISOString().slice(0, 10);
        return res.status(200).json({
          success: true,
          date: latest,
          records: []
        });
      }

      const rows = await sql`
        SELECT id, team_id, work_date, unit, quantity, note
        FROM work_records
        WHERE work_date = ${latest}
        ORDER BY team_id ASC, unit ASC
      `;

      return res.status(200).json({
        success: true,
        date: latest,
        records: rows
      });
    }

    if (action === 'teams-get') {
      const rows = await sql`
        SELECT id, area, fitter, welder, helper, sort_order
        FROM work_teams
        ORDER BY sort_order ASC, id ASC
      `;
      return res.status(200).json({ success: true, data: rows });
    }

    if (action === 'teams-add') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      const { area, fitter, welder, helper, sort_order } = req.body || {};
      if (!area) return res.status(400).json({ error: 'area required' });

      const r = await sql`
        INSERT INTO work_teams (area, fitter, welder, helper, sort_order)
        VALUES (${area}, ${fitter || ''}, ${welder || ''}, ${helper || ''}, ${sort_order || 0})
        RETURNING id, area, fitter, welder, helper, sort_order
      `;
      return res.status(200).json({ success: true, data: r[0] });
    }

    if (action === 'teams-update') {
      if (req.method !== 'POST' && req.method !== 'PUT')
        return res.status(405).json({ error: 'Method not allowed' });
      const { id, area, fitter, welder, helper } = req.body || {};
      if (!id) return res.status(400).json({ error: 'id required' });

      const r = await sql`
        UPDATE work_teams
        SET area = ${area},
            fitter = ${fitter || ''},
            welder = ${welder || ''},
            helper = ${helper || ''}
        WHERE id = ${id}
        RETURNING id, area, fitter, welder, helper, sort_order
      `;
      if (r.length === 0) return res.status(404).json({ error: 'Team not found' });
      return res.status(200).json({ success: true, data: r[0] });
    }

    if (action === 'teams-delete') {
      if (req.method !== 'DELETE') return res.status(405).json({ error: 'Method not allowed' });
      const { id } = req.query;
      if (!id) return res.status(400).json({ error: 'id required' });

      await sql`DELETE FROM work_teams WHERE id = ${id}`;
      return res.status(200).json({ success: true, message: '已删除班组及其所有工作量记录' });
    }

    if (action === 'records-get') {
      const { date, from, to, teamId } = req.query;
      let rows;

      if (date && teamId) {
        rows = await sql`
          SELECT id, team_id, work_date, unit, quantity, note
          FROM work_records
          WHERE work_date = ${date} AND team_id = ${teamId}
          ORDER BY team_id ASC, unit ASC
        `;
      } else if (date) {
        rows = await sql`
          SELECT id, team_id, work_date, unit, quantity, note
          FROM work_records
          WHERE work_date = ${date}
          ORDER BY team_id ASC, unit ASC
        `;
      } else if (from && to && teamId) {
        rows = await sql`
          SELECT id, team_id, work_date, unit, quantity, note
          FROM work_records
          WHERE work_date >= ${from} AND work_date <= ${to} AND team_id = ${teamId}
          ORDER BY work_date ASC, team_id ASC, unit ASC
        `;
      } else if (from && to) {
        rows = await sql`
          SELECT id, team_id, work_date, unit, quantity, note
          FROM work_records
          WHERE work_date >= ${from} AND work_date <= ${to}
          ORDER BY work_date ASC, team_id ASC, unit ASC
        `;
      } else {
        rows = await sql`
          SELECT id, team_id, work_date, unit, quantity, note
          FROM work_records
          ORDER BY work_date ASC, team_id ASC, unit ASC
        `;
      }
      return res.status(200).json({ success: true, data: rows });
    }

    if (action === 'records-range-summary') {
      const { from, to } = req.query;
      if (!from || !to) return res.status(400).json({ error: 'from, to required' });

      const teams = await sql`
        SELECT id, area, fitter, welder, helper
        FROM work_teams
        ORDER BY sort_order ASC, id ASC
      `;

      const columns = await sql`
        SELECT id, col_key, col_name, sort_order
        FROM work_columns
        ORDER BY sort_order ASC, id ASC
      `;

      const records = await sql`
        SELECT team_id, unit, SUM(quantity) AS quantity
        FROM work_records
        WHERE work_date >= ${from} AND work_date <= ${to}
        GROUP BY team_id, unit
        ORDER BY team_id ASC, unit ASC
      `;

      return res.status(200).json({
        success: true,
        data: { teams, columns, records }
      });
    }

    if (action === 'records-save') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      const { team_id, work_date, unit, quantity, note } = req.body || {};
      if (!team_id || !work_date || !unit) {
        return res.status(400).json({ error: 'team_id, work_date, unit required' });
      }

      const r = await sql`
        INSERT INTO work_records (team_id, work_date, unit, quantity, note)
        VALUES (${team_id}, ${work_date}, ${unit}, ${quantity || 0}, ${note || ''})
        ON CONFLICT (team_id, work_date, unit)
        DO UPDATE SET quantity = EXCLUDED.quantity,
                      note = EXCLUDED.note,
                      updated_at = NOW()
        RETURNING id, team_id, work_date, unit, quantity, note
      `;
      return res.status(200).json({ success: true, data: r[0] });
    }

    if (action === 'records-batch') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      const { records } = req.body || {};
      if (!Array.isArray(records) || records.length === 0) {
        return res.status(400).json({ error: 'records array required' });
      }

      let saved = 0;
      for (const r of records) {
        if (!r.team_id || !r.work_date || !r.unit) continue;
        await sql`
          INSERT INTO work_records (team_id, work_date, unit, quantity, note)
          VALUES (${r.team_id}, ${r.work_date}, ${r.unit}, ${r.quantity || 0}, ${r.note || ''})
          ON CONFLICT (team_id, work_date, unit)
          DO UPDATE SET quantity = EXCLUDED.quantity,
                        note = EXCLUDED.note,
                        updated_at = NOW()
        `;
        saved++;
      }
      return res.status(200).json({ success: true, saved });
    }

    if (action === 'records-delete') {
      if (req.method !== 'DELETE') return res.status(405).json({ error: 'Method not allowed' });
      const { id, date } = req.query;

      if (id) {
        await sql`DELETE FROM work_records WHERE id = ${id}`;
        return res.status(200).json({ success: true, message: '已删除该记录' });
      }
      if (date) {
        const r = await sql`DELETE FROM work_records WHERE work_date = ${date} RETURNING id`;
        return res.status(200).json({
          success: true,
          deleted: r.length,
          message: '已删除 ' + r.length + ' 条 ' + date + ' 的记录'
        });
      }
      return res.status(400).json({ error: 'id or date required' });
    }

    if (action === 'columns-get') {
      const rows = await sql`
        SELECT id, col_key, col_name, sort_order
        FROM work_columns
        ORDER BY sort_order ASC, id ASC
      `;
      return res.status(200).json({ success: true, data: rows });
    }

    if (action === 'columns-update') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      const { id, col_name } = req.body || {};
      if (!id || !col_name) return res.status(400).json({ error: 'id, col_name required' });

      const old = await sql`SELECT col_key FROM work_columns WHERE id = ${id}`;
      if (old.length === 0) return res.status(404).json({ error: 'Column not found' });
      const oldKey = old[0].col_key;

      await sql`UPDATE work_columns SET col_name = ${col_name} WHERE id = ${id}`;
      if (oldKey !== col_name) {
        await sql`UPDATE work_records SET unit = ${col_name} WHERE unit = ${oldKey}`;
        await sql`UPDATE work_columns SET col_key = ${col_name} WHERE id = ${id}`;
      }
      return res.status(200).json({ success: true });
    }

    if (action === 'columns-add') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      const { col_name } = req.body || {};
      if (!col_name) return res.status(400).json({ error: 'col_name required' });

      const maxOrder = await sql`SELECT COALESCE(MAX(sort_order), 0) AS m FROM work_columns`;
      const nextOrder = (maxOrder[0].m || 0) + 1;

      const r = await sql`
        INSERT INTO work_columns (col_key, col_name, sort_order)
        VALUES (${col_name}, ${col_name}, ${nextOrder})
        ON CONFLICT (col_key) DO NOTHING
        RETURNING id, col_key, col_name, sort_order
      `;
      if (r.length === 0) return res.status(400).json({ error: '列名已存在' });
      return res.status(200).json({ success: true, data: r[0] });
    }

    if (action === 'columns-delete') {
      if (req.method !== 'DELETE') return res.status(405).json({ error: 'Method not allowed' });
      const { id } = req.query;
      if (!id) return res.status(400).json({ error: 'id required' });

      const old = await sql`SELECT col_key FROM work_columns WHERE id = ${id}`;
      if (old.length === 0) return res.status(404).json({ error: 'Column not found' });
      const oldKey = old[0].col_key;

      await sql`DELETE FROM work_columns WHERE id = ${id}`;
      await sql`DELETE FROM work_records WHERE unit = ${oldKey}`;
      return res.status(200).json({ success: true, message: '列及其数据已删除' });
    }

    if (action === 'report-save') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      // 报工作量需要登录普通账号（游客不可报）
      const role = _role(req);
      if (!role) return res.status(403).json({ success: false, message: '报工作量需要登录账号' });
      const { report_date, area, fitter, welder, helper, submitter, totalNote, rows, summary } = req.body || {};
      // 明细或总备注至少有一项即可（干了别的活只填备注也能上传）
      if (!report_date || !Array.isArray(rows) || (!rows.length && !String(totalNote || '').trim())) {
        return res.status(400).json({ error: 'report_date and rows/totalNote required' });
      }
      await sql`
        CREATE TABLE IF NOT EXISTS weld_reports (
          id SERIAL PRIMARY KEY,
          report_date DATE NOT NULL,
          fitter TEXT DEFAULT '',
          welder TEXT DEFAULT '',
          helper TEXT DEFAULT '',
          submitter TEXT DEFAULT '',
          rows JSONB DEFAULT '[]',
          created_at TIMESTAMPTZ DEFAULT NOW()
        )
      `;
      await sql`ALTER TABLE weld_reports ADD COLUMN IF NOT EXISTS area TEXT DEFAULT ''`;
      await sql`ALTER TABLE weld_reports ADD COLUMN IF NOT EXISTS total_note TEXT DEFAULT ''`;
      await sql`ALTER TABLE weld_reports ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ`;
      await sql`ALTER TABLE weld_reports ADD COLUMN IF NOT EXISTS summary JSONB DEFAULT '{}'::jsonb`;
      await sql`CREATE INDEX IF NOT EXISTS idx_weld_reports_date ON weld_reports(report_date)`;
      // 同一天 + 同一提交人 → 覆盖（upsert），避免重复报表
      const old = submitter
        ? await sql`SELECT id FROM weld_reports WHERE report_date = ${report_date} AND submitter = ${submitter} ORDER BY id DESC LIMIT 1`
        : [];
      let r;
      if (old.length) {
        r = await sql`
          UPDATE weld_reports SET area = ${area || ''}, fitter = ${fitter || ''}, welder = ${welder || ''},
            helper = ${helper || ''}, total_note = ${totalNote || ''}, rows = ${JSON.stringify(rows)}::jsonb,
            summary = ${JSON.stringify(summary || {})}::jsonb, updated_at = NOW()
          WHERE id = ${old[0].id} RETURNING id, report_date, updated_at
        `;
        return res.status(200).json({ success: true, updated: true, item: r[0], saved: rows.length });
      }
      r = await sql`
        INSERT INTO weld_reports (report_date, area, fitter, welder, helper, submitter, total_note, rows, summary)
        VALUES (${report_date}, ${area || ''}, ${fitter || ''}, ${welder || ''}, ${helper || ''},
                ${submitter || ''}, ${totalNote || ''}, ${JSON.stringify(rows)}::jsonb, ${JSON.stringify(summary || {})}::jsonb)
        RETURNING id, report_date, created_at
      `;
      return res.status(200).json({ success: true, updated: false, item: r[0], saved: rows.length });
    }

    if (action === 'report-list') {
      const { from, to, limit } = req.query;
      const lim = Math.min(parseInt(limit || '200', 10) || 200, 1000);
      let list;
      if (from && to) {
        list = await sql`
          SELECT id, report_date, area, fitter, welder, helper, submitter, total_note, rows, summary, created_at, updated_at
          FROM weld_reports WHERE report_date BETWEEN ${from} AND ${to}
          ORDER BY created_at DESC LIMIT ${lim}
        `;
      } else {
        list = await sql`
          SELECT id, report_date, area, fitter, welder, helper, submitter, total_note, rows, summary, created_at, updated_at
          FROM weld_reports ORDER BY created_at DESC LIMIT ${lim}
        `;
      }
      return res.status(200).json({ success: true, data: list });
    }


    if (action === 'report-clear') {
      // 清除指定日期的报表（后台静态库归档后使用），需要管理员权限
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      const { date, confirm } = req.body || {};
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'valid date required' });
      if (confirm !== 'CLEAR') return res.status(400).json({ error: 'confirm=CLEAR required' });
      await sql`
        CREATE TABLE IF NOT EXISTS weld_reports (
          id SERIAL PRIMARY KEY,
          report_date DATE NOT NULL,
          fitter TEXT DEFAULT '',
          welder TEXT DEFAULT '',
          helper TEXT DEFAULT '',
          submitter TEXT DEFAULT '',
          rows JSONB DEFAULT '[]',
          created_at TIMESTAMPTZ DEFAULT NOW()
        )
      `;
      const r = await sql`DELETE FROM weld_reports WHERE report_date = ${date} RETURNING id`;
      return res.status(200).json({ success: true, deleted: r.length, date: date });
    }


    if (action === 'report-delete') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      const { id, confirm } = req.body || {};
      if (!id || confirm !== 'DELETE') return res.status(400).json({ error: 'id and confirm=DELETE required' });
      await sql`
        CREATE TABLE IF NOT EXISTS weld_reports (
          id SERIAL PRIMARY KEY,
          report_date DATE NOT NULL,
          fitter TEXT DEFAULT '',
          welder TEXT DEFAULT '',
          helper TEXT DEFAULT '',
          submitter TEXT DEFAULT '',
          rows JSONB DEFAULT '[]',
          created_at TIMESTAMPTZ DEFAULT NOW()
        )
      `;
      const r = await sql`DELETE FROM weld_reports WHERE id = ${id} RETURNING id`;
      return res.status(200).json({ success: true, deleted: r.length, id: id });
    }

    return res.status(400).json({ error: 'Unknown action: ' + action });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}
