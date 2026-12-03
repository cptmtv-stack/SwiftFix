// CTU SwiftFix backend. Needs Node.js 22.13 or newer. No npm packages required.
// Run:  node server.js   then open http://localhost:3000
const http = require('http'), fs = require('fs'), path = require('path');
const { DatabaseSync } = require('node:sqlite');
const PORT = process.env.PORT || 3000;
const db = new DatabaseSync(path.join(__dirname, 'swiftfix.db'));

// ---------- Database schema (standard SQL, easy to move to MySQL later) ----------
db.exec(`
CREATE TABLE IF NOT EXISTS concerns(
  num INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,                       -- tracking number, e.g. FL-006
  title TEXT NOT NULL, location TEXT NOT NULL,
  reporter TEXT NOT NULL, reporter_id TEXT,
  details TEXT NOT NULL,
  status INTEGER NOT NULL DEFAULT 0 CHECK(status IN (0,1,2)),  -- 0 Pending, 1 In Progress, 2 Resolved
  urgent INTEGER NOT NULL DEFAULT 0 CHECK(urgent IN (0,1)),
  photo TEXT,                                    -- JPG/PNG stored as a data URL
  mine INTEGER NOT NULL DEFAULT 0,               -- 1 = submitted from the reporter account
  reported_on TEXT, submitted_at TEXT, progress_at TEXT, resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS profiles(
  role TEXT PRIMARY KEY CHECK(role IN ('student','staff')),
  name TEXT DEFAULT '', student_id TEXT DEFAULT '', email TEXT DEFAULT '',
  phone TEXT DEFAULT '', course TEXT DEFAULT '', campus TEXT DEFAULT '',
  notify_site INTEGER DEFAULT 1, notify_email INTEGER DEFAULT 1
);
CREATE TABLE IF NOT EXISTS notifications(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reporter_id TEXT NOT NULL,                     -- ID of the person who reported the concern
  concern_id TEXT NOT NULL, status INTEGER NOT NULL,
  message TEXT NOT NULL, created_at TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0
);`);

// Each browser/device gets its own profile and its own "My reports" (identified by a random device ID).
db.exec(`CREATE TABLE IF NOT EXISTS device_profiles(
  device_id TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('student','staff')),
  name TEXT DEFAULT '', student_id TEXT DEFAULT '', email TEXT DEFAULT '',
  phone TEXT DEFAULT '', course TEXT DEFAULT '', campus TEXT DEFAULT '',
  notify_site INTEGER DEFAULT 1, notify_email INTEGER DEFAULT 1,
  PRIMARY KEY(device_id, role)
);`);
if (!db.prepare('PRAGMA table_info(concerns)').all().some(c => c.name === 'owner')) db.exec('ALTER TABLE concerns ADD COLUMN owner TEXT');

const SEED = [{"id":"FL-002","n":"Faulty lights","l":"Room 201","by":"Frances Marie Aleo","st":0,"r":"October 03, 2026","a":"Oct 03 · 8:40 AM","x":"Lights flicker and turn off during class."},{"id":"FL-001","n":"Leaking roof","l":"Admin Office","by":"Matthew Vinz Garbo","st":1,"r":"October 01, 2026","a":"Oct 01 · 9:12 AM","b":"Oct 02 · 10:00 AM","x":"Water actively dripping from the ceiling. Ceiling tile is soaked"},{"id":"FL-000","n":"Exposed wires","l":"Room 202 , Grnd Fl","by":"Trisha Alberio","st":2,"r":"September 28, 2026","a":"Sep 28 · 2:05 PM","b":"Sep 29 · 9:00 AM","c":"Sep 30 · 3:30 PM","x":"Wires are hanging out of the wall near the outlet."},{"id":"FL-004","n":"Leaking faucet","l":"Room 101, 2F","by":"Grexious Fegow","st":0,"r":"October 04, 2026","a":"Oct 04 · 10:20 AM","x":"Water drips nonstop that lead to running faucet even when trying to turn it off."},{"id":"FL-005","n":"Broken chair","l":"Faculty room, 2F","by":"Iyar Avenidow","st":2,"r":"October 01, 2026","a":"Oct 01 · 1:15 PM","b":"Oct 02 · 8:30 AM","c":"Oct 03 · 11:00 AM","x":"Chair leg is broken and unsafe to sit on."},{"id":"FL-003","n":"Damaged door","l":"Library entrance","by":"Marlott Bayding","st":1,"r":"October 02, 2026","a":"Oct 02 · 3:10 PM","b":"Oct 03 · 9:45 AM","x":"Door hinge is loose and the door will not close."}];
function seed() {
  db.exec("DELETE FROM concerns; DELETE FROM profiles; DELETE FROM notifications; DELETE FROM device_profiles; DELETE FROM sqlite_sequence WHERE name='concerns';");
  const ins = db.prepare('INSERT INTO concerns(num,id,title,location,reporter,details,status,reported_on,submitted_at,progress_at,resolved_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  for (const c of SEED) ins.run(parseInt(c.id.slice(3), 10), c.id, c.n, c.l, c.by, c.x, c.st, c.r, c.a || null, c.b || null, c.c || null);
  for (const r of ['student', 'staff']) db.prepare('INSERT INTO profiles(role) VALUES(?)').run(r);
}
if (!db.prepare('SELECT COUNT(*) AS n FROM profiles').get().n) seed();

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
  const dev = /^[A-Za-z0-9-]{8,64}$/.test(hd) ? hd : 'anonymous';
  if (m === 'GET' && url === '/api/data') {
    const concerns = db.prepare('SELECT num,id,title,location,reporter,reporter_id,details,status,urgent,photo,reported_on,submitted_at,progress_at,resolved_at, CASE WHEN owner=? THEN 1 ELSE 0 END AS mine FROM concerns ORDER BY num DESC').all(dev);
    const profiles = {};
    for (const p of db.prepare('SELECT * FROM device_profiles WHERE device_id=?').all(dev)) profiles[p.role] = p;
    return send(res, 200, { concerns, profiles });
  }
  if (m === 'POST' && url === '/api/reset') { seed(); return send(res, 200, { ok: true }); }
  const b = await readBody(req);

  if (m === 'POST' && url === '/api/concerns') {
    if (!str(b.title, 200) || !b.title.trim() || !str(b.location, 300) || !b.location.trim() || !str(b.reporter, 200) || !b.reporter.trim() || !str(b.details, 5000) || !b.details.trim())
      return send(res, 400, { error: 'title, location, reporter and details are required' });
    if (b.photo && !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(b.photo)) return send(res, 400, { error: 'photo must be a JPG or PNG' });
    const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='concerns'").get();
    const num = (seq ? seq.seq : -1) + 1, id = 'FL-' + String(num).padStart(3, '0');
    db.prepare('INSERT INTO concerns(num,id,title,location,reporter,reporter_id,details,status,urgent,photo,mine,reported_on,submitted_at) VALUES(?,?,?,?,?,?,?,0,?,?,?,?,?)')
      .run(num, id, b.title.trim(), b.location.trim(), b.reporter.trim(), String(b.reporter_id || '').slice(0, 50), b.details.trim(), b.urgent ? 1 : 0, b.photo || null, b.mine ? 1 : 0, String(b.reported_on || ''), String(b.submitted_at || ''));
    if (b.mine) db.prepare('UPDATE concerns SET owner=? WHERE id=?').run(dev, id);
    return send(res, 201, db.prepare('SELECT * FROM concerns WHERE id=?').get(id));
  }

  let mt = url.match(/^\/api\/concerns\/(FL-\d+)$/);
  if (mt && m === 'PATCH') {
    const ok = { status: v => [0, 1, 2].includes(v), urgent: v => v === 0 || v === 1, progress_at: v => v === null || str(v, 60), resolved_at: v => v === null || str(v, 60) };
    const sets = [], vals = [];
    for (const k in ok) if (k in b) { if (!ok[k](b[k])) return send(res, 400, { error: 'invalid ' + k }); sets.push(k + '=?'); vals.push(b[k]); }
    if (!sets.length) return send(res, 400, { error: 'nothing to update' });
    const old = db.prepare('SELECT * FROM concerns WHERE id=?').get(mt[1]);
    if (!old) return send(res, 404, { error: 'not found' });
    db.prepare('UPDATE concerns SET ' + sets.join(',') + ' WHERE id=?').run(...vals, mt[1]);
    if ('status' in b && b.status !== old.status && old.reporter_id) {   // status changed -> notify the reporter
      const txt = ['was set back to Pending', 'is now In Progress', 'has been resolved'][b.status];
      db.prepare('INSERT INTO notifications(reporter_id,concern_id,status,message,created_at) VALUES(?,?,?,?,?)')
        .run(old.reporter_id, old.id, b.status, `${old.title} (${old.id}) ${txt}.`, new Date().toISOString());
    }
    return send(res, 200, db.prepare('SELECT * FROM concerns WHERE id=?').get(mt[1]));
  }
  if (mt && m === 'DELETE') {
    db.prepare('DELETE FROM notifications WHERE concern_id=?').run(mt[1]);
    const r = db.prepare('DELETE FROM concerns WHERE id=?').run(mt[1]);
    return r.changes ? send(res, 200, { ok: true }) : send(res, 404, { error: 'not found' });
  }

  mt = url.match(/^\/api\/notifications\/([^/]+?)(\/read)?$/);
  if (mt) {
    const rid = decodeURIComponent(mt[1]);
    if (m === 'GET' && !mt[2]) return send(res, 200, db.prepare('SELECT * FROM notifications WHERE reporter_id=? ORDER BY id DESC LIMIT 50').all(rid));
    if (m === 'POST' && mt[2]) {
      if (Number.isInteger(b.id)) db.prepare('UPDATE notifications SET is_read=1 WHERE reporter_id=? AND id=?').run(rid, b.id);
      else db.prepare('UPDATE notifications SET is_read=1 WHERE reporter_id=?').run(rid);
      return send(res, 200, { ok: true });
    }
  }

  mt = url.match(/^\/api\/profiles\/(student|staff)$/);
  if (mt && m === 'PUT') {
    for (const k of ['name', 'student_id', 'email', 'phone', 'course', 'campus']) if (!str(b[k] ?? '', 200)) return send(res, 400, { error: 'invalid ' + k });
    db.prepare(`INSERT INTO device_profiles(device_id,role,name,student_id,email,phone,course,campus,notify_site,notify_email) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(device_id,role) DO UPDATE SET name=excluded.name,student_id=excluded.student_id,email=excluded.email,phone=excluded.phone,course=excluded.course,campus=excluded.campus,notify_site=excluded.notify_site,notify_email=excluded.notify_email`)
      .run(dev, mt[1], b.name ?? '', b.student_id ?? '', b.email ?? '', b.phone ?? '', b.course ?? '', b.campus ?? '', b.notify_site ? 1 : 0, b.notify_email ? 1 : 0);
    return send(res, 200, { ok: true });
  }
  send(res, 404, { error: 'unknown endpoint' });
}

// ---------- Server (serves the website and the API) ----------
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
