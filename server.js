const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const QRCode = require('qrcode');
const { db, DATA, REMOTE } = require('./db');

const PORT = process.env.PORT || 3000;
const ah = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(e => { console.error(e); if (!res.headersSent) res.status(500).json({ error: 'خطأ في الخادم' }); });

const DEFAULT_WA = 'مرحبًا {name} 👋\nتم قبول تسجيلك في دورة «{course}» من جمعية مكاتب السياحة والسفر في سورية ✅\n📅 الموعد: {date}\n🔗 رابط الدورة (Google Meet):\n{link}\nنتمنى لك الفائدة.';
const DEFAULT_REMIND = 'مرحبًا {name} 👋\nتذكير بدورة «{course}» من جمعية مكاتب السياحة والسفر في سورية.\n📅 الموعد: {date}\n🔗 رابط الدخول:\n{link}\nننتظرك!';
const logAct = (req, action, detail = '') => db.run('INSERT INTO logs(user_id,action,detail) VALUES(?,?,?)', req.user ? req.user.id : null, action, String(detail || '').slice(0, 300));
const getSet = async k => ((await db.get('SELECT value FROM settings WHERE key=?', k)) || {}).value || '';
const setSet = (k, v) => db.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, v);

function hash(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function verify(pw, stored) {
  const [salt, h] = stored.split(':');
  const x = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(x, Buffer.from(h, 'hex'));
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json());
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (r, f, cb) => cb(null, /^image\/(png|jpe?g|webp|gif)$/.test(f.mimetype))
});
async function saveFile(f) {
  const name = crypto.randomBytes(8).toString('hex') + (path.extname(f.originalname).toLowerCase().replace(/[^.a-z0-9]/g, '') || '.img');
  await db.run('INSERT INTO files(name,mime,data) VALUES(?,?,?)', name, f.mimetype, f.buffer);
  return name;
}

app.get('/health', ah(async (req, res) => { await db.get('SELECT 1 x'); res.json({ ok: true, t: Date.now() }); }));

// ---- auth ----
function cookies(req) {
  const o = {};
  (req.headers.cookie || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1));
  });
  return o;
}
app.use(ah(async (req, res, next) => {
  const t = cookies(req).sid;
  req.user = t ? await db.get('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?', t, Date.now()) : null;
  next();
}));
const need = (req, res, next) => req.user ? next() : res.status(401).json({ error: 'سجّل الدخول أولًا' });
const needAdmin = (req, res, next) => req.user && req.user.role === 'admin' ? next() : res.status(403).json({ error: 'للأدمن فقط' });

async function login(req, res, userId) {
  const t = crypto.randomBytes(32).toString('hex');
  await db.run('INSERT INTO sessions VALUES(?,?,?)', t, userId, Date.now() + 30 * 864e5);
  res.setHeader('Set-Cookie', `sid=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}${req.secure ? '; Secure' : ''}`);
}
const pub = u => u && ({ id: u.id, username: u.username, role: u.role, full_name: u.full_name });

const tries = new Map();
function limited(ip) {
  const now = Date.now();
  const a = (tries.get(ip) || []).filter(t => now - t < 15 * 60e3);
  tries.set(ip, a);
  return a.length >= 10;
}

// ---- helpers ----
const isFree = c => { const s = String(c || '').trim(); return !s || /^0+([.,]0+)?$/.test(s) || /مجان/.test(s); };
function waPhone(p) {
  let d = String(p || '').replace(/[^\d]/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0')) d = '963' + d.slice(1);
  return d;
}
function fmtDate(s) {
  if (!s) return 'سيُعلن لاحقًا';
  const d = new Date(s);
  return isNaN(d) ? s : d.toLocaleString('ar-SY-u-nu-latn', { dateStyle: 'full', timeStyle: 'short' });
}
async function regInfo(id) {
  const r = await db.get('SELECT u.full_name,c.title FROM registrations g JOIN users u ON u.id=g.user_id JOIN courses c ON c.id=g.course_id WHERE g.id=?', id);
  return r ? r.full_name + ' — ' + r.title : '#' + id;
}
async function waFor(regId, kind = 'wa_template') {
  const r = await db.get(`SELECT u.full_name,u.phone,c.title,c.starts_at,c.meet_link FROM registrations g
    JOIN users u ON u.id=g.user_id JOIN courses c ON c.id=g.course_id WHERE g.id=?`, regId);
  if (!r) return null;
  const tpl = (await getSet(kind)) || (kind === 'wa_template' ? DEFAULT_WA : DEFAULT_REMIND);
  const text = tpl.replace(/\{name\}/g, r.full_name).replace(/\{course\}/g, r.title)
    .replace(/\{date\}/g, fmtDate(r.starts_at)).replace(/\{link\}/g, r.meet_link || 'سيصلك لاحقًا');
  return 'https://wa.me/' + waPhone(r.phone) + '?text=' + encodeURIComponent(text);
}

// ---- accounts ----
const FIELDS = ['full_name', 'phone', 'job_title', 'years_experience', 'certificates', 'workplace', 'workplace_address'];
function checkAll(b) {
  for (const f of FIELDS) if (!String(b[f] ?? '').trim()) return 'يرجى تعبئة جميع الخانات، لا يمكن ترك أي خانة فارغة';
  if (!/^\d{1,2}$/.test(String(b.years_experience).trim())) return 'عدد سنوات الخبرة يجب أن يكون رقمًا';
  if (String(b.phone).replace(/\D/g, '').length < 9) return 'رقم الهاتف غير صحيح';
  return null;
}

app.post('/api/register', ah(async (req, res) => {
  const b = req.body || {};
  if (!String(b.username || '').trim() || !b.password || b.password.length < 6) return res.status(400).json({ error: 'اسم المستخدم وكلمة مرور (6 أحرف على الأقل) مطلوبان' });
  const bad = checkAll(b);
  if (bad) return res.status(400).json({ error: bad });
  if (await db.get('SELECT 1 x FROM users WHERE username=?', b.username.trim())) return res.status(400).json({ error: 'اسم المستخدم مستخدم' });
  const vals = FIELDS.map(f => String(b[f]).trim());
  const r = await db.run(`INSERT INTO users(username,pass_hash,${FIELDS.join(',')}) VALUES(?,?,${FIELDS.map(() => '?').join(',')})`, b.username.trim(), hash(b.password), ...vals);
  await login(req, res, r.lastInsertRowid);
  res.json({ ok: true });
}));

app.post('/api/login', ah(async (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: 'محاولات كثيرة، حاول بعد قليل' });
  const { username, password } = req.body || {};
  const u = await db.get('SELECT * FROM users WHERE username=?', String(username || '').trim());
  if (!u || !verify(String(password || ''), u.pass_hash)) {
    tries.get(req.ip).push(Date.now());
    return res.status(400).json({ error: 'بيانات الدخول غير صحيحة' });
  }
  await login(req, res, u.id);
  if (u.role === 'admin') { req.user = u; await logAct(req, 'تسجيل دخول أدمن'); }
  res.json({ ok: true, user: pub(u) });
}));

app.post('/api/logout', ah(async (req, res) => {
  await db.run('DELETE FROM sessions WHERE token=?', cookies(req).sid || '');
  res.setHeader('Set-Cookie', 'sid=; Path=/; Max-Age=0');
  res.json({ ok: true });
}));

app.get('/api/me', ah(async (req, res) => {
  const pending = req.user && req.user.role === 'admin' ? (await db.get("SELECT COUNT(*) n FROM registrations WHERE status='pending'")).n : 0;
  res.json({ user: pub(req.user), pending });
}));

app.get('/api/profile', need, (req, res) => { const { pass_hash, ...u } = req.user; res.json(u); });
app.put('/api/profile', need, ah(async (req, res) => {
  const b = req.body || {};
  if (req.user.role !== 'admin') {
    const bad = checkAll(b);
    if (bad) return res.status(400).json({ error: bad });
  }
  const vals = FIELDS.map(f => b[f] == null ? null : String(b[f]).trim());
  await db.run(`UPDATE users SET ${FIELDS.map(f => f + '=?').join(',')} WHERE id=?`, ...vals, req.user.id);
  if (b.password) {
    if (b.password.length < 6) return res.status(400).json({ error: 'كلمة المرور قصيرة' });
    await db.run('UPDATE users SET pass_hash=? WHERE id=?', hash(b.password), req.user.id);
  }
  res.json({ ok: true });
}));

// ---- settings (شام كاش) ----
app.get('/api/settings', need, ah(async (req, res) => {
  const admin = req.user.role === 'admin';
  res.json({
    sham_account: await getSet('sham_account'), sham_name: await getSet('sham_name'),
    sham_note: await getSet('sham_note'), sham_qr: await getSet('sham_qr'),
    wa_template: admin ? ((await getSet('wa_template')) || DEFAULT_WA) : undefined,
    reminder_template: admin ? ((await getSet('reminder_template')) || DEFAULT_REMIND) : undefined
  });
}));
app.put('/api/admin/settings', needAdmin, upload.single('sham_qr'), ah(async (req, res) => {
  for (const k of ['sham_account', 'sham_name', 'sham_note', 'wa_template', 'reminder_template']) if (req.body[k] != null) await setSet(k, String(req.body[k]).trim());
  if (req.file) await setSet('sham_qr', await saveFile(req.file));
  await logAct(req, 'تعديل الإعدادات');
  res.json({ ok: true });
}));

// ---- courses ----
app.get('/api/courses', need, ah(async (req, res) => {
  const u = req.user.id;
  const rows = await db.all(`
    SELECT c.*,
    (SELECT COUNT(*) FROM registrations r WHERE r.course_id=c.id AND r.status='approved') AS registered,
    (SELECT status FROM registrations r WHERE r.course_id=c.id AND r.user_id=?) AS my_status,
    (SELECT admin_note FROM registrations r WHERE r.course_id=c.id AND r.user_id=?) AS my_note,
    (SELECT attended FROM registrations r WHERE r.course_id=c.id AND r.user_id=?) AS my_attended,
    (SELECT cert_code FROM registrations r WHERE r.course_id=c.id AND r.user_id=?) AS my_cert,
    (SELECT rating FROM registrations r WHERE r.course_id=c.id AND r.user_id=?) AS my_rating,
    (SELECT ROUND(AVG(rating),1) FROM registrations r WHERE r.course_id=c.id AND r.rating IS NOT NULL) AS avg_rating,
    (SELECT COUNT(rating) FROM registrations r WHERE r.course_id=c.id) AS rating_count
    FROM courses c ORDER BY c.starts_at DESC, c.id DESC`, u, u, u, u, u);
  res.json(rows.map(c => {
    const o = { ...c, free: isFree(c.cost) };
    if (req.user.role !== 'admin' && c.my_status !== 'approved') o.meet_link = null;
    return o;
  }));
}));

async function spotsLeft(c) {
  if (!c.capacity) return true;
  return (await db.get("SELECT COUNT(*) n FROM registrations WHERE course_id=? AND status='approved'", c.id)).n < c.capacity;
}
app.post('/api/courses/:id/join', need, ah(async (req, res) => {
  const c = await db.get('SELECT * FROM courses WHERE id=?', req.params.id);
  if (!c) return res.status(404).json({ error: 'غير موجودة' });
  if (!isFree(c.cost)) return res.status(400).json({ error: 'هذه الدورة مدفوعة، يلزم التحويل أولًا' });
  if (!(await spotsLeft(c))) return res.status(400).json({ error: 'اكتمل العدد' });
  await db.run("INSERT OR IGNORE INTO registrations(course_id,user_id,status,approved_at) VALUES(?,?, 'approved', CURRENT_TIMESTAMP)", c.id, req.user.id);
  res.json({ ok: true });
}));
app.post('/api/courses/:id/pay', need, upload.single('proof'), ah(async (req, res) => {
  const c = await db.get('SELECT * FROM courses WHERE id=?', req.params.id);
  if (!c) return res.status(404).json({ error: 'غير موجودة' });
  const ref = String(req.body.payment_ref || '').trim();
  if (!ref) return res.status(400).json({ error: 'اكتب رقم عملية التحويل' });
  if (!req.file) return res.status(400).json({ error: 'أرفق صورة إشعار التحويل' });
  if (!(await spotsLeft(c))) return res.status(400).json({ error: 'اكتمل العدد' });
  const ex = await db.get('SELECT * FROM registrations WHERE course_id=? AND user_id=?', c.id, req.user.id);
  if (ex && ex.status === 'approved') return res.status(400).json({ error: 'أنت مسجّل بالفعل' });
  if (ex && ex.status === 'pending') return res.status(400).json({ error: 'طلبك قيد المراجعة' });
  const f = await saveFile(req.file);
  if (ex) await db.run("UPDATE registrations SET status='pending',payment_ref=?,proof=?,admin_note=NULL WHERE id=?", ref, f, ex.id);
  else await db.run("INSERT INTO registrations(course_id,user_id,status,payment_ref,proof) VALUES(?,?, 'pending', ?, ?)", c.id, req.user.id, ref, f);
  res.json({ ok: true });
}));
app.delete('/api/courses/:id/join', need, ah(async (req, res) => {
  const c = await db.get('SELECT * FROM courses WHERE id=?', req.params.id);
  const r = await db.get('SELECT * FROM registrations WHERE course_id=? AND user_id=?', req.params.id, req.user.id);
  if (!r || !c) return res.json({ ok: true });
  if (r.status === 'approved' && !isFree(c.cost)) return res.status(400).json({ error: 'الدورة مدفوعة، تواصل مع الجمعية لإلغاء التسجيل' });
  await db.run('DELETE FROM registrations WHERE id=?', r.id);
  res.json({ ok: true });
}));

// ---- admin: courses ----
const courseBody = req => { const b = req.body; return [b.title, b.description, b.starts_at, b.cost, b.meet_link, b.capacity ? Number(b.capacity) : null]; };
app.post('/api/admin/courses', needAdmin, upload.single('image'), ah(async (req, res) => {
  if (!req.body.title) return res.status(400).json({ error: 'العنوان مطلوب' });
  const img = req.file ? await saveFile(req.file) : null;
  const r = await db.run('INSERT INTO courses(title,description,starts_at,cost,meet_link,capacity,image) VALUES(?,?,?,?,?,?,?)', ...courseBody(req), img);
  await logAct(req, 'إضافة دورة', req.body.title);
  res.json({ ok: true, id: r.lastInsertRowid });
}));
app.put('/api/admin/courses/:id', needAdmin, upload.single('image'), ah(async (req, res) => {
  await db.run('UPDATE courses SET title=?,description=?,starts_at=?,cost=?,meet_link=?,capacity=? WHERE id=?', ...courseBody(req), req.params.id);
  if (req.file) await db.run('UPDATE courses SET image=? WHERE id=?', await saveFile(req.file), req.params.id);
  await logAct(req, 'تعديل دورة', req.body.title);
  res.json({ ok: true });
}));
app.delete('/api/admin/courses/:id', needAdmin, ah(async (req, res) => {
  const cc = await db.get('SELECT title FROM courses WHERE id=?', req.params.id);
  await logAct(req, 'حذف دورة', cc && cc.title);
  await db.run('DELETE FROM registrations WHERE course_id=?', req.params.id);
  await db.run('DELETE FROM courses WHERE id=?', req.params.id);
  res.json({ ok: true });
}));

const REG_SQL = `SELECT r.id AS reg_id,r.attended,r.cert_code,r.rating,u.id,u.username,u.full_name,u.phone,
  u.job_title,u.years_experience,u.certificates,u.workplace,u.workplace_address,r.payment_ref,r.created_at AS registered_at
  FROM registrations r JOIN users u ON u.id=r.user_id WHERE r.course_id=? AND r.status='approved' ORDER BY r.created_at`;
app.get('/api/admin/courses/:id/registrants', needAdmin, ah(async (req, res) => res.json(await db.all(REG_SQL, req.params.id))));
const csvCell = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
function toCsv(rows) {
  if (!rows.length) return '﻿';
  const k = Object.keys(rows[0]);
  return '﻿' + [k.join(','), ...rows.map(r => k.map(x => csvCell(r[x])).join(','))].join('\r\n');
}
app.get('/api/admin/courses/:id/registrants.csv', needAdmin, ah(async (req, res) => {
  res.type('text/csv; charset=utf-8').attachment('registrants.csv').send(toCsv(await db.all(REG_SQL, req.params.id)));
}));

// ---- admin: طلبات الدفع ----
app.get('/api/admin/payments', needAdmin, ah(async (req, res) => {
  res.json(await db.all(`SELECT g.id,g.status,g.payment_ref,g.proof,g.admin_note,g.created_at,g.approved_at,
    c.title AS course_title,c.cost,
    u.id AS user_id,u.full_name,u.phone,u.job_title,u.years_experience,u.certificates,u.workplace,u.workplace_address
    FROM registrations g JOIN users u ON u.id=g.user_id JOIN courses c ON c.id=g.course_id
    WHERE g.status=? AND g.payment_ref IS NOT NULL ORDER BY g.created_at DESC`, req.query.status || 'pending'));
}));
app.post('/api/admin/registrations/:id/approve', needAdmin, ah(async (req, res) => {
  const g = await db.get('SELECT * FROM registrations WHERE id=?', req.params.id);
  if (!g) return res.status(404).json({ error: 'غير موجود' });
  await db.run("UPDATE registrations SET status='approved',approved_by=?,approved_at=CURRENT_TIMESTAMP,admin_note=NULL WHERE id=?", req.user.id, g.id);
  await logAct(req, 'قبول طلب دفع', await regInfo(g.id));
  res.json({ ok: true, wa: await waFor(g.id) });
}));
app.get('/api/admin/registrations/:id/wa', needAdmin, ah(async (req, res) => res.json({ wa: await waFor(req.params.id) })));
app.post('/api/admin/registrations/:id/reject', needAdmin, ah(async (req, res) => {
  await logAct(req, 'رفض طلب دفع', await regInfo(req.params.id));
  await db.run("UPDATE registrations SET status='rejected',admin_note=? WHERE id=?", String((req.body || {}).note || 'لم يتم التحقق من التحويل').trim(), req.params.id);
  res.json({ ok: true });
}));

// ---- admin: members ----
const MEMBER_COLS = 'username,full_name,phone,job_title,years_experience,certificates,workplace,workplace_address,created_at';
app.get('/api/admin/members', needAdmin, ah(async (req, res) => {
  const q = '%' + (req.query.q || '') + '%';
  res.json(await db.all(`SELECT id,${MEMBER_COLS} FROM users WHERE role='member'
    AND (full_name LIKE ? OR phone LIKE ? OR username LIKE ? OR workplace LIKE ?) ORDER BY id DESC`, q, q, q, q));
}));
app.get('/api/admin/members.csv', needAdmin, ah(async (req, res) => {
  res.type('text/csv; charset=utf-8').attachment('members.csv').send(toCsv(await db.all(`SELECT ${MEMBER_COLS} FROM users WHERE role='member'`)));
}));
app.post('/api/admin/members/:id/reset-password', needAdmin, ah(async (req, res) => {
  const mm = await db.get('SELECT full_name FROM users WHERE id=?', req.params.id);
  await logAct(req, 'إعادة تعيين كلمة مرور', mm && mm.full_name);
  const pw = crypto.randomBytes(4).toString('hex');
  await db.run('UPDATE users SET pass_hash=? WHERE id=? AND role=?', hash(pw), req.params.id, 'member');
  await db.run('DELETE FROM sessions WHERE user_id=?', req.params.id);
  res.json({ password: pw });
}));
app.delete('/api/admin/members/:id', needAdmin, ah(async (req, res) => {
  const dm = await db.get('SELECT full_name FROM users WHERE id=?', req.params.id);
  await logAct(req, 'حذف عضو', dm && dm.full_name);
  await db.run('DELETE FROM registrations WHERE user_id=?', req.params.id);
  await db.run("DELETE FROM users WHERE id=? AND role='member'", req.params.id);
  res.json({ ok: true });
}));

// ---- الحضور والشهادات والتذكير والتقييم ----
app.post('/api/admin/registrations/:id/attend', needAdmin, ah(async (req, res) => {
  const on = (req.body || {}).attended ? 1 : 0;
  await db.run("UPDATE registrations SET attended=?, cert_code=CASE WHEN ?=0 THEN NULL ELSE cert_code END, cert_issued_at=CASE WHEN ?=0 THEN NULL ELSE cert_issued_at END WHERE id=? AND status='approved'", on, on, on, req.params.id);
  await logAct(req, on ? 'تسجيل حضور' : 'إلغاء حضور', await regInfo(req.params.id));
  res.json({ ok: true });
}));
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
async function newCode() {
  for (;;) {
    let c = 'SATTA-';
    for (let i = 0; i < 8; i++) c += ALPHA[crypto.randomInt(ALPHA.length)];
    if (!(await db.get('SELECT 1 x FROM registrations WHERE cert_code=?', c))) return c;
  }
}
app.post('/api/admin/courses/:id/issue-certs', needAdmin, ah(async (req, res) => {
  const rows = await db.all("SELECT id FROM registrations WHERE course_id=? AND status='approved' AND attended=1 AND cert_code IS NULL", req.params.id);
  for (const r of rows) await db.run('UPDATE registrations SET cert_code=?, cert_issued_at=CURRENT_TIMESTAMP WHERE id=?', await newCode(), r.id);
  const c = await db.get('SELECT title FROM courses WHERE id=?', req.params.id);
  await logAct(req, 'إصدار شهادات', (c ? c.title : '') + ' (' + rows.length + ')');
  res.json({ ok: true, issued: rows.length });
}));
app.get('/api/admin/registrations/:id/remind', needAdmin, ah(async (req, res) => {
  await logAct(req, 'تذكير بدورة', await regInfo(req.params.id));
  res.json({ wa: await waFor(req.params.id, 'reminder_template') });
}));
app.post('/api/courses/:id/rate', need, ah(async (req, res) => {
  const r = await db.get("SELECT * FROM registrations WHERE course_id=? AND user_id=? AND status='approved'", req.params.id, req.user.id);
  if (!r || !r.attended) return res.status(400).json({ error: 'يمكن التقييم بعد حضور الدورة فقط' });
  const n = parseInt((req.body || {}).rating, 10);
  if (!(n >= 1 && n <= 5)) return res.status(400).json({ error: 'اختر تقييمًا من 1 إلى 5' });
  await db.run('UPDATE registrations SET rating=?, review=?, rated_at=CURRENT_TIMESTAMP WHERE id=?', n, String((req.body || {}).review || '').trim().slice(0, 500), r.id);
  res.json({ ok: true });
}));
app.get('/api/admin/courses/:id/ratings', needAdmin, ah(async (req, res) => {
  res.json(await db.all('SELECT u.full_name,r.rating,r.review,r.rated_at FROM registrations r JOIN users u ON u.id=r.user_id WHERE r.course_id=? AND r.rating IS NOT NULL ORDER BY r.rated_at DESC', req.params.id));
}));

// شهادة: عامة للتحقق (اسم + دورة فقط)
app.get('/api/cert/:code', ah(async (req, res) => {
  const r = await db.get(`SELECT g.cert_code,g.cert_issued_at,u.full_name,c.title,c.starts_at FROM registrations g
    JOIN users u ON u.id=g.user_id JOIN courses c ON c.id=g.course_id WHERE g.cert_code=?`, String(req.params.code).trim().toUpperCase());
  if (!r) return res.json({ valid: false });
  res.json({ valid: true, code: r.cert_code, name: r.full_name, course: r.title, starts_at: r.starts_at, issued: r.cert_issued_at });
}));
app.get('/api/cert/:code/qr.svg', ah(async (req, res) => {
  const url = req.protocol + '://' + req.get('host') + '/verify.html?code=' + encodeURIComponent(req.params.code);
  res.type('image/svg+xml').send(await QRCode.toString(url, { type: 'svg', margin: 0, color: { dark: '#0f2a1e', light: '#0000' } }));
}));

// ---- إحصائيات ----
app.get('/api/admin/stats', needAdmin, ah(async (req, res) => {
  const one = (sql) => db.get(sql);
  const [courses, members, new30, approved, pending, certs, avg, by_city, by_month] = await Promise.all([
    db.all(`SELECT c.id,c.title,c.cost,
      COALESCE(SUM(r.status='approved'),0) ok, COALESCE(SUM(r.status='pending'),0) pend,
      COALESCE(SUM(r.attended=1),0) att, ROUND(AVG(r.rating),1) avg, COUNT(r.rating) rc
      FROM courses c LEFT JOIN registrations r ON r.course_id=c.id GROUP BY c.id ORDER BY ok DESC`),
    one("SELECT COUNT(*) n FROM users WHERE role='member'"),
    one("SELECT COUNT(*) n FROM users WHERE role='member' AND created_at>=datetime('now','-30 days')"),
    one("SELECT COUNT(*) n FROM registrations WHERE status='approved'"),
    one("SELECT COUNT(*) n FROM registrations WHERE status='pending'"),
    one('SELECT COUNT(*) n FROM registrations WHERE cert_code IS NOT NULL'),
    one('SELECT ROUND(AVG(rating),1) a FROM registrations WHERE rating IS NOT NULL'),
    db.all("SELECT job_title,COUNT(*) n FROM users WHERE role='member' GROUP BY job_title ORDER BY n DESC LIMIT 8"),
    db.all("SELECT strftime('%Y-%m',created_at) m,COUNT(*) n FROM registrations WHERE status='approved' GROUP BY m ORDER BY m DESC LIMIT 6")
  ]);
  const revenue = {};
  courses.forEach(c => {
    c.free = isFree(c.cost);
    const price = parseFloat(String(c.cost).replace(/,/g, '').replace(/[^\d.]/g, ''));
    const unit = String(c.cost).replace(/[\d.,\s]/g, '') || '';
    c.revenue = c.free || isNaN(price) ? 0 : price * c.ok;
    c.unit = unit;
    if (c.revenue) revenue[unit || 'وحدة'] = (revenue[unit || 'وحدة'] || 0) + c.revenue;
  });
  res.json({ members: members.n, new30: new30.n, courses: courses.length, approved: approved.n, pending: pending.n, certs: certs.n,
    avg_rating: avg.a, by_job: by_city, by_month: by_month.reverse(), revenue, course_stats: courses });
}));

// ---- سجل العمليات + النسخ الاحتياطي ----
app.get('/api/admin/logs', needAdmin, ah(async (req, res) => {
  res.json(await db.all('SELECT l.id,l.action,l.detail,l.created_at,u.full_name FROM logs l LEFT JOIN users u ON u.id=l.user_id ORDER BY l.id DESC LIMIT 300'));
}));
const TABLES = ['users', 'courses', 'registrations', 'logs', 'settings', 'files'];
async function dump() {
  const t = {};
  for (const n of TABLES) t[n] = (await db.all('SELECT * FROM ' + n)).map(r => { if (r.data) r.data = Buffer.from(r.data).toString('base64'); return r; });
  return { version: 1, at: new Date().toISOString(), tables: t };
}
app.get('/api/admin/backup', needAdmin, ah(async (req, res) => {
  await logAct(req, 'تنزيل نسخة احتياطية');
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(await dump())));
  res.setHeader('Content-Type', 'application/gzip');
  res.setHeader('Content-Disposition', `attachment; filename="satta-backup-${new Date().toISOString().slice(0, 10)}.json.gz"`);
  res.send(gz);
}));

// صور الدورات عامة؛ إيصالات الدفع للأدمن فقط
app.get('/uploads/:f', ah(async (req, res, next) => {
  const f = path.basename(req.params.f);
  const isProof = await db.get('SELECT 1 x FROM registrations WHERE proof=?', f);
  if (isProof && !(req.user && req.user.role === 'admin')) return res.status(403).end();
  const r = await db.get('SELECT mime,data FROM files WHERE name=?', f);
  if (!r) return next();
  res.setHeader('Content-Type', r.mime || 'application/octet-stream');
  res.setHeader('Cache-Control', isProof ? 'private, max-age=3600' : 'public, max-age=86400');
  res.send(Buffer.from(r.data));
}));
// الملفات العامة: تعمل سواء كانت داخل مجلد public أو في نفس مستوى server.js
const WEB = ['index.html', 'cert.html', 'verify.html', 'logo.jpg'];
const webDir = fs.existsSync(path.join(__dirname, 'public', 'index.html')) ? path.join(__dirname, 'public') : __dirname;
app.get(['/', ...WEB.map(f => '/' + f)], (req, res) => res.sendFile(path.join(webDir, req.path === '/' ? 'index.html' : req.path.slice(1))));

// ---- تشغيل ----
async function start() {
  await db.init();
  await db.run('DELETE FROM sessions WHERE expires<?', Date.now());
  if (!(await db.get("SELECT 1 x FROM users WHERE role='admin'"))) {
    const pw = process.env.ADMIN_PASS || crypto.randomBytes(5).toString('hex');
    const u = process.env.ADMIN_USER || 'admin';
    await db.run('INSERT INTO users(username,pass_hash,role,full_name) VALUES(?,?,?,?)', u, hash(pw), 'admin', 'مدير الجمعية');
    console.log('\n=== حساب الأدمن الأول ===\nاسم المستخدم:', u, '\nكلمة المرور:', pw, '\n(غيّرها بعد أول دخول)\n');
  }
  // نسخة قديمة: نقل الصور المحفوظة على القرص إلى القاعدة
  const up = path.join(DATA, 'uploads');
  if (!REMOTE && fs.existsSync(up)) {
    const mimes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
    for (const f of fs.readdirSync(up)) {
      if (await db.get('SELECT 1 x FROM files WHERE name=?', f)) continue;
      await db.run('INSERT INTO files(name,mime,data) VALUES(?,?,?)', f, mimes[path.extname(f).toLowerCase()] || 'application/octet-stream', fs.readFileSync(path.join(up, f)));
    }
  }
  // نسخة يومية محلية (عند استخدام ملف SQLite)
  if (db.backup) {
    const dir = path.join(DATA, 'backups'); fs.mkdirSync(dir, { recursive: true });
    const auto = () => {
      const f = path.join(dir, 'satta-' + new Date().toISOString().slice(0, 10) + '.db');
      if (fs.existsSync(f)) return;
      db.backup(f).then(() => fs.readdirSync(dir).filter(x => x.endsWith('.db')).sort().slice(0, -14).forEach(x => fs.unlink(path.join(dir, x), () => {}))).catch(e => console.log('backup failed', e.message));
    };
    auto(); setInterval(auto, 6 * 3600e3);
  }
  app.listen(PORT, () => console.log(`SATTA running on port ${PORT} — قاعدة البيانات: ${REMOTE ? 'Turso (سحابية)' : 'ملف محلي في ' + DATA}`));
  const SELF = process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL;
  if (SELF) {
    const url = SELF.replace(/\/$/, '') + '/health';
    setInterval(() => fetch(url).then(r => console.log('keepalive', r.status)).catch(e => console.log('keepalive failed', e.message)), 5 * 60 * 1000);
    console.log('keepalive ->', url);
  }
}
start().catch(e => { console.error('فشل التشغيل:', e); process.exit(1); });
