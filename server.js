// CTU SwiftFix backend.
// - With TURSO_DATABASE_URL and TURSO_AUTH_TOKEN set (Render): data is stored in the Turso cloud database.
// - Without them (your laptop): data is stored in a local file, swiftfix.db (needs Node.js 22.13 or newer).
const http = require('http'), fs = require('fs'), path = require('path');
const crypto = require('crypto');
const PORT = process.env.PORT || 3000;

// ---------- Maintenance passcode ----------
// Set MAINTENANCE_PASSCODE in the hosting settings (Render > Environment). Without it, a weak default is used.
const PASS = process.env.MAINTENANCE_PASSCODE || 'maintenance';
if (!process.env.MAINTENANCE_PASSCODE) console.warn('WARNING: MAINTENANCE_PASSCODE is not set, so the default passcode "maintenance" is in use. Set your own before sharing the site.');
const SECRET = crypto.createHash('sha256').update('swiftfix-token:' + PASS).digest();   // changing the passcode invalidates old tokens
const TTL = 8 * 3600 * 1000;                                                              // a login lasts 8 hours
const sign = exp => crypto.createHmac('sha256', SECRET).update(String(exp)).digest('base64url');
const makeToken = () => { const exp = Date.now() + TTL; return { token: exp + '.' + sign(exp), expires: exp }; };
const validToken = req => {
  const h = req.headers['authorization'] || '', t = h.startsWith('Bearer ') ? h.slice(7) : '';
  const [exp, sig] = t.split('.');
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  const good = sign(exp);
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
};
const sha = x => crypto.createHash('sha256').update(String(x)).digest();
const fails = new Map();   // ip -> { n: wrong attempts, t: window start }


// ---------- Database connection (same SQL either way) ----------
let q;
if (process.env.TURSO_DATABASE_URL) {
  const { createClient } = require('@libsql/client');
  const c = createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
  q = {
    async all(sql, args = []) { const r = await c.execute({ sql, args }); return r.rows.map(row => Object.fromEntries(r.columns.map((n, i) => [n, row[i]]))); },
    async run(sql, args = []) { const r = await c.execute({ sql, args }); return { changes: r.rowsAffected }; },
    async batch(list) { await c.batch(list.map(([sql, args = []]) => ({ sql, args })), 'write'); },
  };
  console.log('Database: Turso cloud');
} else {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(__dirname, 'swiftfix.db'));
  q = {
    async all(sql, args = []) { return db.prepare(sql).all(...args); },
    async run(sql, args = []) { return { changes: Number(db.prepare(sql).run(...args).changes) }; },
    async batch(list) { db.exec('BEGIN'); try { for (const [sql, args = []] of list) db.prepare(sql).run(...args); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } },
  };
  console.log('Database: local file swiftfix.db');
}
const one = async (sql, args) => (await q.all(sql, args))[0];

// ---------- Schema (standard SQL) ----------
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS concerns(
    num INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL, location TEXT NOT NULL, reporter TEXT NOT NULL, reporter_id TEXT, details TEXT NOT NULL,
    status INTEGER NOT NULL DEFAULT 0 CHECK(status IN (0,1,2)),
    urgent INTEGER NOT NULL DEFAULT 0 CHECK(urgent IN (0,1)),
    photo TEXT, owner TEXT,
    reported_on TEXT, submitted_at TEXT, progress_at TEXT, resolved_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS notifications(
    id INTEGER PRIMARY KEY AUTOINCREMENT, reporter_id TEXT NOT NULL, concern_id TEXT NOT NULL, status INTEGER NOT NULL,
    message TEXT NOT NULL, created_at TEXT NOT NULL, is_read INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS device_profiles(
    device_id TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('student','staff')),
    name TEXT DEFAULT '', student_id TEXT DEFAULT '', email TEXT DEFAULT '', phone TEXT DEFAULT '',
    course TEXT DEFAULT '', campus TEXT DEFAULT '', notify_site INTEGER DEFAULT 1, notify_email INTEGER DEFAULT 1,
    PRIMARY KEY(device_id, role))`,
];
const SEED = [{"id":"FL-002","n":"Faulty lights","l":"Room 201","by":"Frances Marie Aleo","st":0,"r":"October 03, 2026","a":"Oct 03 · 8:40 AM","x":"Lights flicker and turn off during class."},{"id":"FL-001","n":"Leaking roof","l":"Admin Office","by":"Matthew Vinz Garbo","st":1,"r":"October 01, 2026","a":"Oct 01 · 9:12 AM","b":"Oct 02 · 10:00 AM","x":"Water actively dripping from the ceiling. Ceiling tile is soaked"},{"id":"FL-000","n":"Exposed wires","l":"Room 202 , Grnd Fl","by":"Trisha Alberio","st":2,"r":"September 28, 2026","a":"Sep 28 · 2:05 PM","b":"Sep 29 · 9:00 AM","c":"Sep 30 · 3:30 PM","x":"Wires are hanging out of the wall near the outlet."},{"id":"FL-004","n":"Leaking faucet","l":"Room 101, 2F","by":"Grexious Fegow","st":0,"r":"October 04, 2026","a":"Oct 04 · 10:20 AM","x":"Water drips nonstop that lead to running faucet even when trying to turn it off."},{"id":"FL-005","n":"Broken chair","l":"Faculty room, 2F","by":"Iyar Avenidow","st":2,"r":"October 01, 2026","a":"Oct 01 · 1:15 PM","b":"Oct 02 · 8:30 AM","c":"Oct 03 · 11:00 AM","x":"Chair leg is broken and unsafe to sit on."},{"id":"FL-003","n":"Damaged door","l":"Library entrance","by":"Marlott Bayding","st":1,"r":"October 02, 2026","a":"Oct 02 · 3:10 PM","b":"Oct 03 · 9:45 AM","x":"Door hinge is loose and the door will not close."}];
async function seed() {
  const st = [['DELETE FROM concerns'], ['DELETE FROM notifications'], ['DELETE FROM device_profiles'], ["DELETE FROM sqlite_sequence WHERE name='concerns'"]];
  for (const c of SEED) st.push(['INSERT INTO concerns(num,id,title,location,reporter,details,status,reported_on,submitted_at,progress_at,resolved_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    [parseInt(c.id.slice(3), 10), c.id, c.n, c.l, c.by, c.x, c.st, c.r, c.a || null, c.b || null, c.c || null]]);
  await q.batch(st);
}
async function init() {
  await q.batch(SCHEMA.map(s => [s]));
  if (!(await q.all('PRAGMA table_info(concerns)')).some(c => c.name === 'owner')) await q.run('ALTER TABLE concerns ADD COLUMN owner TEXT');
  if (!(await one("SELECT COUNT(*) AS n FROM sqlite_sequence WHERE name='concerns'")).n) await seed();   // first run only
}

// ---------- Helpers ----------
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readBody = req => new Promise((ok, no) => {
  let d = '', n = 0;
  req.on('data', c => { n += c.length; if (n > 10e6) { no(new Error('Request too large')); req.destroy(); } else d += c; });
  req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch (e) { no(e); } });
});
const str = (v, max = 5000) => typeof v === 'string' && v.length <= max;
const FILES = { '/': 'index.html', '/index.html': 'index.html', '/style.css': 'style.css', '/script.js': 'script.js' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

// ---------- API ----------
async function api(req, res, url) {
  const m = req.method;
  const hd = req.headers['x-device-id'] || '';
  const dev = /^[A-Za-z0-9-]{8,64}$/.test(hd) ? hd : 'anonymous';   // each browser/device has its own profile and "My reports"

  if (m === 'GET' && url === '/api/data') {
    const staff = validToken(req);   // only the maintenance office (valid passcode login) may see every report
    const cols = 'num,id,title,location,reporter,reporter_id,details,status,urgent,photo,reported_on,submitted_at,progress_at,resolved_at, CASE WHEN owner=? THEN 1 ELSE 0 END AS mine';
    const concerns = staff ? await q.all(`SELECT ${cols}, p.email AS c_email, p.phone AS c_phone, p.course AS c_course, p.campus AS c_campus FROM concerns c LEFT JOIN device_profiles p ON p.device_id = c.owner AND p.role = 'student' ORDER BY num DESC`, [dev])
                           : await q.all(`SELECT ${cols} FROM concerns WHERE owner=? ORDER BY num DESC`, [dev, dev]);
    const stats = [0, 0, 0];   // campus-wide totals only (no report details)
    for (const r of await q.all('SELECT status, COUNT(*) AS n FROM concerns GROUP BY status')) stats[r.status] = Number(r.n);
    const profiles = {};
    for (const p of await q.all('SELECT * FROM device_profiles WHERE device_id=?', [dev])) profiles[p.role] = p;
    return send(res, 200, { concerns, profiles, stats });
  }

  if (m === 'POST' && url === '/api/staff/login') {   // check the maintenance passcode (5 wrong tries, then a 15 minute wait)
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').pop().trim();
    const f = fails.get(ip) || { n: 0, t: Date.now() };
    if (Date.now() - f.t > 15 * 60 * 1000) { f.n = 0; f.t = Date.now(); }
    if (f.n >= 5) return send(res, 429, { error: 'Too many wrong attempts. Please wait 15 minutes and try again.' });
    const lb = await readBody(req);
    if (typeof lb.passcode === 'string' && crypto.timingSafeEqual(sha(lb.passcode), sha(PASS))) { fails.delete(ip); return send(res, 200, makeToken()); }
    f.n++; fails.set(ip, f);
    return send(res, 401, { error: 'Incorrect passcode.' + (f.n >= 5 ? ' Too many wrong attempts, please wait 15 minutes.' : '') });
  }
  const b = await readBody(req);

  if (m === 'POST' && url === '/api/concerns') {
    if (!str(b.title, 200) || !b.title.trim() || !str(b.location, 300) || !b.location.trim() || !str(b.reporter, 200) || !b.reporter.trim() || !str(b.details, 5000) || !b.details.trim())
      return send(res, 400, { error: 'title, location, reporter and details are required' });
    if (b.photo && !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(b.photo)) return send(res, 400, { error: 'photo must be a JPG or PNG' });
    // Tracking numbers are recycled: a new report takes the smallest number that is not currently in use.
    for (let attempt = 0; ; attempt++) {
      const used = new Set((await q.all('SELECT num FROM concerns')).map(r => Number(r.num)));
      let num = 0; while (used.has(num)) num++;
      const id = 'FL-' + String(num).padStart(3, '0');
      try {
      await q.run('INSERT INTO concerns(num,id,title,location,reporter,reporter_id,details,status,urgent,photo,owner,reported_on,submitted_at) VALUES(?,?,?,?,?,?,?,0,?,?,?,?,?)',
        [num, id, b.title.trim(), b.location.trim(), b.reporter.trim(), String(b.reporter_id || '').slice(0, 50), b.details.trim(), b.urgent ? 1 : 0, b.photo || null, b.mine ? dev : null, String(b.reported_on || ''), String(b.submitted_at || '')]);
        return send(res, 201, { id });
      } catch (e) { if (attempt >= 2) throw e; }   // another report took the number at the same moment: try again
    }
  }

  let mt = url.match(/^\/api\/concerns\/(FL-\d+)$/);
  if (mt && m === 'PATCH') {
    if (!validToken(req)) return send(res, 401, { error: 'Maintenance passcode required' });
    const ok = { status: v => [0, 1, 2].includes(v), urgent: v => v === 0 || v === 1, progress_at: v => v === null || str(v, 60), resolved_at: v => v === null || str(v, 60) };
    const sets = [], vals = [];
    for (const k in ok) if (k in b) { if (!ok[k](b[k])) return send(res, 400, { error: 'invalid ' + k }); sets.push(k + '=?'); vals.push(b[k]); }
    if (!sets.length) return send(res, 400, { error: 'nothing to update' });
    const old = await one('SELECT id,title,status,reporter_id FROM concerns WHERE id=?', [mt[1]]);
    if (!old) return send(res, 404, { error: 'not found' });
    await q.run('UPDATE concerns SET ' + sets.join(',') + ' WHERE id=?', [...vals, mt[1]]);
    if ('status' in b && b.status !== old.status && old.reporter_id) {   // status changed -> notify the reporter
      const txt = ['was set back to Pending', 'is now In Progress', 'has been resolved'][b.status];
      await q.run('INSERT INTO notifications(reporter_id,concern_id,status,message,created_at) VALUES(?,?,?,?,?)',
        [old.reporter_id, old.id, b.status, `${old.title} (${old.id}) ${txt}.`, new Date().toISOString()]);
    }
    return send(res, 200, { ok: true, id: old.id });
  }
  if (mt && m === 'DELETE') {
    const row = await one('SELECT owner FROM concerns WHERE id=?', [mt[1]]);
    if (!row) return send(res, 404, { error: 'not found' });
    const isOwner = !!row.owner && row.owner === dev;   // a reporter may delete only their own report; the maintenance office (passcode login) may delete any
    if (!isOwner && !validToken(req)) return send(res, req.headers['authorization'] ? 401 : 403, { error: 'You can only delete your own reports' });
    await q.run('DELETE FROM notifications WHERE concern_id=?', [mt[1]]);
    const r = await q.run('DELETE FROM concerns WHERE id=?', [mt[1]]);
    return r.changes ? send(res, 200, { ok: true }) : send(res, 404, { error: 'not found' });
  }

  mt = url.match(/^\/api\/notifications\/([^/]+?)(\/read)?$/);
  if (mt) {
    const rid = decodeURIComponent(mt[1]);
    const own = await one("SELECT student_id FROM device_profiles WHERE device_id=? AND role='student'", [dev]);
    if (!own || own.student_id !== rid) return send(res, 200, m === 'GET' ? [] : { ok: true });   // a device only reads its own notifications
    if (m === 'GET' && !mt[2]) return send(res, 200, await q.all('SELECT * FROM notifications WHERE reporter_id=? ORDER BY id DESC LIMIT 50', [rid]));
    if (m === 'POST' && mt[2]) {
      if (Number.isInteger(b.id)) await q.run('UPDATE notifications SET is_read=1 WHERE reporter_id=? AND id=?', [rid, b.id]);
      else await q.run('UPDATE notifications SET is_read=1 WHERE reporter_id=?', [rid]);
      return send(res, 200, { ok: true });
    }
  }

  mt = url.match(/^\/api\/profiles\/(student|staff)$/);
  if (mt && m === 'PUT') {
    if (mt[1] === 'staff' && !validToken(req)) return send(res, 401, { error: 'Maintenance passcode required' });
    for (const k of ['name', 'student_id', 'email', 'phone', 'course', 'campus']) if (!str(b[k] ?? '', 200)) return send(res, 400, { error: 'invalid ' + k });
    await q.run(`INSERT INTO device_profiles(device_id,role,name,student_id,email,phone,course,campus,notify_site,notify_email) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(device_id,role) DO UPDATE SET name=excluded.name,student_id=excluded.student_id,email=excluded.email,phone=excluded.phone,course=excluded.course,campus=excluded.campus,notify_site=excluded.notify_site,notify_email=excluded.notify_email`,
      [dev, mt[1], b.name ?? '', b.student_id ?? '', b.email ?? '', b.phone ?? '', b.course ?? '', b.campus ?? '', b.notify_site ? 1 : 0, b.notify_email ? 1 : 0]);
    return send(res, 200, { ok: true });
  }
  send(res, 404, { error: 'unknown endpoint' });
}

// ---------- Server (serves the website and the API) ----------
init().then(() => {
  http.createServer(async (req, res) => {
    const url = req.url.split('?')[0];
    try {
      if (url.startsWith('/api/')) return await api(req, res, url);
      const f = FILES[url];
      if (!f) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] });
      res.end(fs.readFileSync(path.join(__dirname, f)));
    } catch (e) {
      console.error(e);
      send(res, 400, { error: e.message });
    }
  }).listen(PORT, () => console.log('CTU SwiftFix running at http://localhost:' + PORT));
}).catch(e => { console.error('Could not start the database:', e); process.exit(1); });
