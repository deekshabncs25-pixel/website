require('dotenv').config();
const express = require('express'), mysql = require('mysql2/promise'), jwt = require('jsonwebtoken');
const multer = require('multer'), crypto = require('crypto'), path = require('path');
const nodemailer = require('nodemailer'), { PDFDocument, StandardFonts, rgb } = require('pdf-lib');

const app = express();
app.use(express.json({ limit: '8mb' })); // QR codes and payment screenshots arrive as data URLs
app.use(express.static(path.join(__dirname, 'public'))); // index.html lives in ./public

const pool = mysql.createPool({
  host: process.env.DB_HOST, user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, database: process.env.DB_NAME,
  waitForConnections: true, connectionLimit: 10, dateStrings: true
});

// Same hashing the app and the SQL seed use. For production, switch to bcrypt.
const sha = s => crypto.createHash('sha256').update('cc:' + s).digest('hex');
const sign = p => jwt.sign(p, process.env.JWT_SECRET, { expiresIn: '8h' });
const auth = role => (req, res, next) => {
  try {
    const t = (req.headers.authorization || '').replace('Bearer ', '');
    const p = jwt.verify(t, process.env.JWT_SECRET);
    if (role && p.role !== role) return res.status(403).json({ error: 'Not allowed' });
    req.user = p; next();
  } catch { res.status(401).json({ error: 'Please log in again' }); }
};
const wrap = fn => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(500).json({ error: 'Server error' }); });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const mail = s => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s || '');
const isImg = s => typeof s === 'string' && /^data:image\/(png|jpe?g|webp);base64,/.test(s);
const img = b => (b ? b.toString() : null); // BLOB -> data URL string
const newRegId = () => 'CC-2026-' + crypto.randomBytes(6).toString('hex').toUpperCase();

/* ---------- AUTH ---------- */
app.post('/api/signup', wrap(async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || name.length < 2) return res.status(400).json({ error: 'Enter your full name.' });
  if (!mail(email)) return res.status(400).json({ error: 'Enter a valid email.' });
  if (!password || password.length < 8) return res.status(400).json({ error: 'Password needs at least 8 characters.' });
  const [dup] = await pool.query('SELECT id FROM students WHERE email=?', [email.toLowerCase()]);
  if (dup.length) return res.status(409).json({ error: 'This email already has an account.' });
  const [r] = await pool.query('INSERT INTO students (name,email,password_hash) VALUES (?,?,?)', [name, email.toLowerCase(), sha(password)]);
  res.json({ token: sign({ role: 'student', id: r.insertId }), name });
}));

app.post('/api/login', wrap(async (req, res) => {
  const { email, password } = req.body;
  const [rows] = await pool.query('SELECT id,name FROM students WHERE email=? AND password_hash=?', [(email || '').toLowerCase(), sha(password || '')]);
  if (!rows.length) return res.status(401).json({ error: 'Email or password is incorrect.' });
  res.json({ token: sign({ role: 'student', id: rows[0].id }), name: rows[0].name });
}));

app.post('/api/admin/login', wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT id FROM admins WHERE username=? AND password_hash=?', [req.body.username || 'admin', sha(req.body.password || '')]);
  if (!rows.length) return res.status(401).json({ error: 'Incorrect admin password.' });
  res.json({ token: sign({ role: 'admin', id: rows[0].id }) });
}));

/* ---------- STUDENT PROFILE ---------- */
app.get('/api/me', auth('student'), wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT id,name,email,usn,dept,year,phone,skills,bio,profile_pic FROM students WHERE id=?', [req.user.id]);
  const u = rows[0]; u.pic = img(u.profile_pic); delete u.profile_pic;
  res.json(u);
}));

app.put('/api/me', auth('student'), wrap(async (req, res) => {
  const { name, usn, dept, year, phone, skills, bio } = req.body;
  await pool.query('UPDATE students SET name=?,usn=?,dept=?,year=?,phone=?,skills=?,bio=? WHERE id=?',
    [name, usn, dept, year || null, phone, skills, bio, req.user.id]);
  res.json({ ok: true });
}));

app.put('/api/me/pic', auth('student'), wrap(async (req, res) => {
  if (!isImg(req.body.pic)) return res.status(400).json({ error: 'Upload a PNG or JPG image.' });
  await pool.query('UPDATE students SET profile_pic=? WHERE id=?', [req.body.pic, req.user.id]);
  res.json({ ok: true });
}));

app.post('/api/me/password', auth('student'), wrap(async (req, res) => {
  const { current, password } = req.body;
  if (!password || password.length < 8) return res.status(400).json({ error: 'New password needs at least 8 characters.' });
  const [r] = await pool.query('SELECT id FROM students WHERE id=? AND password_hash=?', [req.user.id, sha(current || '')]);
  if (!r.length) return res.status(400).json({ error: 'Current password is incorrect.' });
  await pool.query('UPDATE students SET password_hash=? WHERE id=?', [sha(password), req.user.id]);
  res.json({ ok: true });
}));

/* ---------- UTSAV ANNOUNCEMENTS ---------- */
app.get('/api/announcements', auth(), wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT id,title,body,created_at FROM utsav_announcements ORDER BY created_at DESC, id DESC');
  res.json(rows);
}));

app.post('/api/admin/announcements', auth('admin'), wrap(async (req, res) => {
  const { title, body } = req.body;
  if (!title || title.trim().length < 3 || !body || body.trim().length < 5) return res.status(400).json({ error: 'Enter a title and a message.' });
  await pool.query('INSERT INTO utsav_announcements (title,body) VALUES (?,?)', [title.trim(), body.trim()]);
  res.json({ ok: true });
}));

app.delete('/api/admin/announcements/:id', auth('admin'), wrap(async (req, res) => {
  await pool.query('DELETE FROM utsav_announcements WHERE id=?', [req.params.id]);
  res.json({ ok: true });
}));

/* ---------- TEAMS ---------- */
app.get('/api/teams', auth('student'), wrap(async (req, res) => {
  const [teams] = await pool.query(`SELECT t.id,t.event_id AS eid,t.name,t.skills_needed AS skills,t.leader_id,s.name AS leader,s.dept,s.year
    FROM teams t JOIN students s ON s.id=t.leader_id ORDER BY t.id DESC`);
  const [mem] = await pool.query('SELECT tm.team_id,tm.student_id,s.name FROM team_members tm JOIN students s ON s.id=tm.student_id');
  const [rq] = await pool.query('SELECT q.id,q.team_id,q.student_id,q.status,s.name FROM team_requests q JOIN students s ON s.id=q.student_id');
  res.json(teams.map(t => {
    const own = t.leader_id === req.user.id, ms = mem.filter(m => m.team_id === t.id), rs = rq.filter(q => q.team_id === t.id);
    const my = rs.find(q => q.student_id === req.user.id);
    return { id: t.id, eid: t.eid, name: t.name, skills: t.skills || 'Open', leader: t.leader, dept: t.dept || '-', year: t.year || '-',
      members: ms.map(m => m.name), own, me: ms.some(m => m.student_id === req.user.id), myreq: my ? my.status : null,
      reqs: own ? rs.map(q => ({ id: q.id, n: q.name, s: q.status })) : [] };
  }));
}));

app.post('/api/teams', auth('student'), wrap(async (req, res) => {
  const { event_id, name, skills_needed } = req.body;
  if (!name || name.length < 2) return res.status(400).json({ error: 'Enter a team name.' });
  const [r] = await pool.query('INSERT INTO teams (event_id,name,leader_id,skills_needed) VALUES (?,?,?,?)', [event_id, name, req.user.id, skills_needed || 'Open']);
  await pool.query('INSERT INTO team_members (team_id,student_id) VALUES (?,?)', [r.insertId, req.user.id]);
  res.json({ id: r.insertId });
}));

app.post('/api/teams/:id/join', auth('student'), wrap(async (req, res) => {
  const [m] = await pool.query('SELECT 1 FROM team_members WHERE team_id=? AND student_id=?', [req.params.id, req.user.id]);
  if (m.length) return res.status(409).json({ error: 'You are already in this team.' });
  try { await pool.query('INSERT INTO team_requests (team_id,student_id) VALUES (?,?)', [req.params.id, req.user.id]); }
  catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Request already sent.' }); throw e; }
  res.json({ ok: true });
}));

app.post('/api/team-requests/:id/respond', auth('student'), wrap(async (req, res) => {
  const [r] = await pool.query('SELECT q.team_id,q.student_id FROM team_requests q JOIN teams t ON t.id=q.team_id WHERE q.id=? AND t.leader_id=?', [req.params.id, req.user.id]);
  if (!r.length) return res.status(404).json({ error: 'Request not found.' });
  await pool.query('UPDATE team_requests SET status=? WHERE id=?', [req.body.accept ? 'accepted' : 'rejected', req.params.id]);
  if (req.body.accept) await pool.query('INSERT IGNORE INTO team_members (team_id,student_id) VALUES (?,?)', [r[0].team_id, r[0].student_id]);
  res.json({ ok: true });
}));

/* ---------- EVENTS ---------- */
app.get('/api/events', wrap(async (req, res) => {
  const [rows] = await pool.query(`
    SELECT e.*, c.name AS category, cl.name AS club,
           e.capacity - (SELECT COUNT(*) FROM registrations r WHERE r.event_id=e.id) AS seats_left,
           EXISTS(SELECT 1 FROM certificate_templates ct WHERE ct.event_id=e.id) AS has_template
    FROM events e JOIN categories c ON c.id=e.category_id JOIN clubs cl ON cl.id=e.club_id
    ORDER BY e.event_date`);
  res.json(rows.map(r => { const qr = img(r.payment_qr); delete r.payment_qr; return { ...r, qr }; }));
}));

app.post('/api/admin/events', auth('admin'), wrap(async (req, res) => {
  const b = req.body, fee = +b.fee || 0;
  if (!b.title || !b.event_date || !b.start_time || !b.end_time || !b.venue) return res.status(400).json({ error: 'Fill all required fields.' });
  if (!b.description || b.description.trim().length < 20) return res.status(400).json({ error: 'Event description is required (at least 20 characters).' });
  if (fee > 0 && !isImg(b.qr)) return res.status(400).json({ error: 'Upload the payment QR code for this paid event.' });
  const [r] = await pool.query(
    `INSERT INTO events (title,category_id,club_id,event_date,start_time,end_time,venue,fee,team_size,capacity,icon,description,payment_qr,created_by_admin,is_utsav,activity_points,points_by_proctor)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [b.title, b.category_id, b.club_id, b.event_date, b.start_time, b.end_time, b.venue, fee, b.team_size || 1, b.capacity || 100, b.icon || '🎉', b.description.trim(), isImg(b.qr) ? b.qr : null, req.user.id, b.is_utsav ? 1 : 0, b.points_by_proctor ? 0 : Math.max(0, parseInt(b.activity_points) || 0), b.points_by_proctor ? 1 : 0]);
  res.json({ id: r.insertId });
}));

app.put('/api/admin/events/:id/points', auth('admin'), wrap(async (req, res) => {
  const byProctor = !!req.body.by_proctor;
  const p = byProctor ? 0 : parseInt(req.body.points);
  if (!(p >= 0 && p <= 1000)) return res.status(400).json({ error: 'Enter activity points between 0 and 1000.' });
  await pool.query('UPDATE events SET activity_points=?, points_by_proctor=? WHERE id=?', [p, byProctor ? 1 : 0, req.params.id]);
  res.json({ ok: true });
}));

app.delete('/api/admin/events/:id', auth('admin'), wrap(async (req, res) => {
  await pool.query('DELETE FROM events WHERE id=?', [req.params.id]);
  res.json({ ok: true });
}));

/* ---------- REGISTRATIONS ---------- */
app.post('/api/registrations', auth('student'), wrap(async (req, res) => {
  const b = req.body;
  if (!b.participant_name || !b.usn || !b.dept || !mail(b.email)) return res.status(400).json({ error: 'Fill in name, USN, department and a valid email.' });
  const [ev] = await pool.query('SELECT fee,capacity FROM events WHERE id=?', [b.event_id]);
  if (!ev.length) return res.status(404).json({ error: 'Event not found.' });
  const paid = ev[0].fee > 0;
  if (paid && (!b.transaction_id || b.transaction_id.length < 6)) return res.status(400).json({ error: 'Enter the transaction ID.' });
  if (paid && !isImg(b.screenshot)) return res.status(400).json({ error: 'Upload your payment screenshot.' });
  const [[{ n }]] = await pool.query('SELECT COUNT(*) n FROM registrations WHERE event_id=?', [b.event_id]);
  if (n >= ev[0].capacity) return res.status(409).json({ error: 'No seats left.' });
  const id = newRegId(), pay = paid ? 'Pending' : 'Not required';
  try {
    await pool.query(
      `INSERT INTO registrations (id,student_id,event_id,participant_name,usn,dept,email,team_name,transaction_id,payment_screenshot,payment_status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [id, req.user.id, b.event_id, b.participant_name, b.usn, b.dept, b.email, b.team_name || null, b.transaction_id || null, paid ? b.screenshot : null, pay]);
    for (const m of b.members || [])
      await pool.query('INSERT INTO registration_members (registration_id,name,usn,email) VALUES (?,?,?,?)', [id, m.name, m.usn, m.email]);
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'You are already registered for this event.' });
    throw e;
  }
  res.json({ id, payment_status: pay });
}));

app.get('/api/registrations/mine', auth('student'), wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT r.id,r.event_id,r.participant_name,r.usn,r.dept,r.email,r.team_name,r.transaction_id,r.payment_status,
            r.attended,r.checked_in_at,r.registered_at,(f.id IS NOT NULL) AS feedback_given
     FROM registrations r LEFT JOIN feedback f ON f.registration_id=r.id
     WHERE r.student_id=? ORDER BY r.registered_at DESC`, [req.user.id]);
  const [members] = await pool.query('SELECT registration_id,name,usn,email FROM registration_members');
  rows.forEach(r => { r.members = members.filter(m => m.registration_id === r.id); });
  res.json(rows);
}));

app.post('/api/registrations/:id/checkin', auth('student'), wrap(async (req, res) => {
  await pool.query('UPDATE registrations SET attended=TRUE, checked_in_at=NOW() WHERE id=? AND student_id=?', [req.params.id, req.user.id]);
  res.json({ ok: true });
}));

// Admin: full details including payment screenshot, team members and feedback
app.get('/api/admin/registrations', auth('admin'), wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT r.*, e.title, e.fee, s.phone, f.rating, f.comments
     FROM registrations r JOIN events e ON e.id=r.event_id JOIN students s ON s.id=r.student_id
     LEFT JOIN feedback f ON f.registration_id=r.id ORDER BY r.registered_at DESC`);
  const [members] = await pool.query('SELECT registration_id,name,usn,email FROM registration_members');
  rows.forEach(r => { r.payment_screenshot = img(r.payment_screenshot); r.members = members.filter(m => m.registration_id === r.id); });
  res.json(rows);
}));

app.patch('/api/admin/registrations/:id', auth('admin'), wrap(async (req, res) => {
  if (req.body.payment_status === 'Verified') {
    const [[r]] = await pool.query('SELECT payment_screenshot FROM registrations WHERE id=?', [req.params.id]);
    if (!r || !r.payment_screenshot) return res.status(400).json({ error: 'Cannot verify without a payment screenshot.' });
    await pool.query("UPDATE registrations SET payment_status='Verified' WHERE id=?", [req.params.id]);
  }
  if (req.body.attended) await pool.query('UPDATE registrations SET attended=TRUE, checked_in_at=NOW() WHERE id=?', [req.params.id]);
  res.json({ ok: true });
}));

/* ---------- STUDENTS (admin) ---------- */
app.get('/api/admin/students', auth('admin'), wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT id,name,email,usn,dept,year,phone FROM students ORDER BY name');
  res.json(rows);
}));

app.put('/api/admin/students/:id', auth('admin'), wrap(async (req, res) => {
  const { name, usn, dept, year, phone } = req.body;
  await pool.query('UPDATE students SET name=?,usn=?,dept=?,year=?,phone=? WHERE id=?', [name, usn, dept, year || null, phone, req.params.id]);
  res.json({ ok: true });
}));

/* ---------- FEEDBACK ---------- */
app.post('/api/feedback', auth('student'), wrap(async (req, res) => {
  const { registration_id, rating, comments } = req.body;
  if (!(rating >= 1 && rating <= 5)) return res.status(400).json({ error: 'Choose a rating from 1 to 5.' });
  if (!comments || comments.trim().length < 10) return res.status(400).json({ error: 'Please write at least 10 characters.' });
  const [r] = await pool.query('SELECT attended FROM registrations WHERE id=? AND student_id=?', [registration_id, req.user.id]);
  if (!r.length) return res.status(404).json({ error: 'Registration not found.' });
  if (!r[0].attended) return res.status(400).json({ error: 'Feedback opens after you attend the event.' });
  try { await pool.query('INSERT INTO feedback (registration_id,rating,comments) VALUES (?,?,?)', [registration_id, rating, comments.trim()]); }
  catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Feedback already submitted.' }); throw e; }
  res.json({ ok: true });
}));

app.get('/api/admin/feedback', auth('admin'), wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT f.*, r.participant_name, e.title FROM feedback f JOIN registrations r ON r.id=f.registration_id JOIN events e ON e.id=r.event_id ORDER BY f.submitted_at DESC`);
  res.json(rows);
}));

/* ---------- CERTIFICATE TEMPLATES: generate + email ---------- */
const mailer = process.env.MAIL_USER && process.env.MAIL_PASS
  ? nodemailer.createTransport({ service: 'gmail', auth: { user: process.env.MAIL_USER, pass: process.env.MAIL_PASS } }) : null;

// <makePdf>
async function makePdf(tpl, name) {
  const src = tpl.image.toString();
  const bytes = Buffer.from(src.split(',')[1], 'base64');
  const doc = await PDFDocument.create();
  const img = /^data:image\/png/.test(src) ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
  const page = doc.addPage([img.width, img.height]);
  page.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const ok = ch => { try { font.encodeText(ch); return true; } catch { return false; } };
  const safe = [...String(name)].map(c => (ok(c) ? c : '?')).join('');
  let size = (Number(tpl.font_size) / 100) * img.height;
  const maxW = img.width * 0.8;
  let w = font.widthOfTextAtSize(safe, size);
  if (w > maxW) { size *= maxW / w; w = maxW; }
  const h = String(tpl.color || '#111111').replace('#', '');
  const col = rgb(parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255);
  page.drawText(safe, {
    x: (Number(tpl.name_x) / 100) * img.width - w / 2,
    y: img.height - (Number(tpl.name_y) / 100) * img.height - size * 0.35,
    size, font, color: col
  });
  return Buffer.from(await doc.save());
}
// </makePdf>

app.get('/api/admin/events/:id/template', auth('admin'), wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM certificate_templates WHERE event_id=?', [req.params.id]);
  if (!rows.length) return res.json(null);
  const t = rows[0];
  res.json({ image: t.image.toString(), x: +t.name_x, y: +t.name_y, size: +t.font_size, color: t.color });
}));

app.put('/api/admin/events/:id/template', auth('admin'), wrap(async (req, res) => {
  const { image, x, y, size, color } = req.body;
  if (!/^data:image\/(png|jpeg);base64,/.test(image || '')) return res.status(400).json({ error: 'Upload a PNG or JPG template.' });
  if (!(x >= 0 && x <= 100 && y >= 0 && y <= 100 && size >= 1 && size <= 30)) return res.status(400).json({ error: 'Invalid name position or size.' });
  if (!/^#[0-9a-fA-F]{6}$/.test(color || '')) return res.status(400).json({ error: 'Invalid colour.' });
  await pool.query(
    `INSERT INTO certificate_templates (event_id,image,name_x,name_y,font_size,color) VALUES (?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE image=VALUES(image),name_x=VALUES(name_x),name_y=VALUES(name_y),font_size=VALUES(font_size),color=VALUES(color)`,
    [req.params.id, image, x, y, size, color]);
  res.json({ ok: true });
}));

// Generate a certificate PDF per eligible participant (attended + feedback given), save it, and email it
app.post('/api/admin/events/:id/issue', auth('admin'), wrap(async (req, res) => {
  const [[tpl]] = await pool.query('SELECT * FROM certificate_templates WHERE event_id=?', [req.params.id]);
  if (!tpl) return res.status(400).json({ error: 'Upload a certificate template for this event first.' });
  const [[ev]] = await pool.query('SELECT title FROM events WHERE id=?', [req.params.id]);
  const ids = Array.isArray(req.body.registration_ids) && req.body.registration_ids.length ? req.body.registration_ids : null;
  const [rows] = await pool.query(
    `SELECT r.id, r.participant_name, r.email, (r.attended AND f.id IS NOT NULL) AS eligible
     FROM registrations r LEFT JOIN feedback f ON f.registration_id=r.id
     WHERE r.event_id=? ${ids ? 'AND r.id IN (?)' : ''}`, ids ? [req.params.id, ids] : [req.params.id]);
  let sent = 0, failed = 0, skipped = 0, errorSample = null;
  for (const r of rows) {
    if (!r.eligible) { skipped++; continue; }
    const pdf = await makePdf(tpl, r.participant_name);
    const fileName = `Certificate - ${r.participant_name.replace(/[^\w\- ]/g, '')}.pdf`;
    await pool.query('DELETE FROM certificates WHERE registration_id=?', [r.id]);
    const [ins] = await pool.query(
      'INSERT INTO certificates (registration_id,file_name,mime_type,file_data,uploaded_by) VALUES (?,?,?,?,?)',
      [r.id, fileName, 'application/pdf', pdf, req.user.id]);
    try {
      if (!mailer) throw new Error('MAIL_USER / MAIL_PASS are not set in .env');
      if (!mail(r.email)) throw new Error('No valid email for ' + r.participant_name);
      await mailer.sendMail({
        from: `Campus Connect <${process.env.MAIL_USER}>`, to: r.email,
        subject: `Your certificate for ${ev.title}`,
        text: `Hello ${r.participant_name},\n\nThank you for participating in ${ev.title}. Your certificate is attached.\n\nCampus Connect`,
        attachments: [{ filename: fileName, content: pdf, contentType: 'application/pdf' }]
      });
      await pool.query('UPDATE certificates SET emailed_at=NOW() WHERE id=?', [ins.insertId]);
      sent++;
    } catch (e) { failed++; errorSample = errorSample || e.message; console.error('Mail error:', e.message); }
  }
  res.json({ sent, failed, skipped, errorSample });
}));

/* ---------- CERTIFICATES ---------- */
app.post('/api/admin/certificates', auth('admin'), upload.single('file'), wrap(async (req, res) => {
  const f = req.file;
  if (!f || !/^(image\/(png|jpeg)|application\/pdf)$/.test(f.mimetype)) return res.status(400).json({ error: 'Upload a PNG, JPG or PDF.' });
  const [fbk] = await pool.query('SELECT id FROM feedback WHERE registration_id=?', [req.body.registration_id]);
  if (!fbk.length) return res.status(400).json({ error: 'The student has not submitted feedback yet.' });
  await pool.query('INSERT INTO certificates (registration_id,file_name,mime_type,file_data,uploaded_by) VALUES (?,?,?,?,?)',
    [req.body.registration_id, f.originalname, f.mimetype, f.buffer, req.user.id]);
  res.json({ ok: true });
}));

app.get('/api/admin/certificates', auth('admin'), wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT c.id,c.registration_id,r.event_id,c.file_name,c.mime_type,c.uploaded_at,r.participant_name,e.title
     FROM certificates c JOIN registrations r ON r.id=c.registration_id JOIN events e ON e.id=r.event_id ORDER BY c.uploaded_at DESC`);
  res.json(rows);
}));

app.delete('/api/admin/certificates/:id', auth('admin'), wrap(async (req, res) => {
  await pool.query('DELETE FROM certificates WHERE id=?', [req.params.id]);
  res.json({ ok: true });
}));

// Student sees certificates only for registrations where feedback was given
app.get('/api/certificates/mine', auth('student'), wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT c.id,c.registration_id,r.event_id,r.participant_name,c.file_name,c.mime_type,e.title FROM certificates c
     JOIN registrations r ON r.id=c.registration_id JOIN events e ON e.id=r.event_id
     JOIN feedback f ON f.registration_id=r.id WHERE r.student_id=?`, [req.user.id]);
  res.json(rows);
}));

app.get('/api/certificates/:id/file', auth(), wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT c.file_name,c.mime_type,c.file_data,r.student_id FROM certificates c JOIN registrations r ON r.id=c.registration_id WHERE c.id=?`, [req.params.id]);
  if (!rows.length || (req.user.role === 'student' && rows[0].student_id !== req.user.id)) return res.status(404).json({ error: 'Not found' });
  res.set('Content-Type', rows[0].mime_type);
  res.set('Content-Disposition', `attachment; filename="${rows[0].file_name.replace(/"/g, '')}"`);
  res.send(rows[0].file_data);
}));

app.listen(process.env.PORT || 3000, () => console.log('Campus Connect running on http://localhost:' + (process.env.PORT || 3000)));