// Barbearia Júnior — servidor de agendamento (sem dependências externas, Node 22+)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'barbearia.db');
const PUBLIC_DIR = path.join(__dirname, 'public');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS services(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS bookings(
  id INTEGER PRIMARY KEY, service_id INTEGER, service_name TEXT NOT NULL, price INTEGER NOT NULL,
  date TEXT NOT NULL, time TEXT NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendente', code TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS ux_slot ON bookings(date, time) WHERE status <> 'cancelado';
CREATE TABLE IF NOT EXISTS blocks(id INTEGER PRIMARY KEY, date TEXT NOT NULL, time TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

const DEFAULT_SERVICES = [
  ['Corte Social', 25], ['Degradê', 25], ['Navalhado', 25], ['Barba', 12], ['Pigmentação', 20],
  ['Corte + Luzes', 70], ['Corte + Nevou', 120], ['Corte + Barba + Sobrancelha', 40],
  ['Corte + Sobrancelha + Bigode ou Cavanhaque', 35], ['Sobrancelha', 10],
];
if (db.prepare('SELECT COUNT(*) c FROM services').get().c === 0) {
  const ins = db.prepare('INSERT INTO services(name, price, sort) VALUES (?,?,?)');
  DEFAULT_SERVICES.forEach(([n, p], i) => ins.run(n, p, i));
}
const DEFAULT_SETTINGS = { open_days: '[1,2,3,4,5,6]', open: '08:00', close: '19:00', slot: '45', days_ahead: '30' };
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
  db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES (?,?)').run(k, v);
}

// ---------- utilidades ----------
const getSettings = () => {
  const s = {};
  for (const r of db.prepare('SELECT key, value FROM settings').all()) s[r.key] = r.value;
  return { open_days: JSON.parse(s.open_days), open: s.open, close: s.close, slot: +s.slot, days_ahead: +s.days_ahead };
};
const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const toHHMM = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(d + 'T12:00:00Z'));
const isTime = (t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
const weekday = (d) => new Date(d + 'T12:00:00Z').getUTCDay();
// Brasil (Fortaleza) = UTC-3, sem horário de verão
const nowBR = () => new Date(Date.now() - 3 * 3600 * 1000);
const todayBR = () => nowBR().toISOString().slice(0, 10);
const minutesNowBR = () => nowBR().getUTCHours() * 60 + nowBR().getUTCMinutes();

function allSlots(s) {
  const out = [];
  for (let m = toMin(s.open); m + s.slot <= toMin(s.close); m += s.slot) out.push(toHHMM(m));
  return out;
}
function slotsFor(date) {
  const s = getSettings();
  const today = todayBR();
  if (date < today) return { open: false, slots: [] };
  const limit = new Date(Date.parse(today + 'T12:00:00Z') + s.days_ahead * 86400000).toISOString().slice(0, 10);
  if (date > limit) return { open: false, slots: [] };
  if (!s.open_days.includes(weekday(date))) return { open: false, slots: [] };
  const blocks = db.prepare('SELECT time FROM blocks WHERE date = ?').all(date);
  if (blocks.some((b) => b.time === null)) return { open: false, slots: [] };
  const blocked = new Set(blocks.map((b) => b.time));
  const taken = new Set(db.prepare("SELECT time FROM bookings WHERE date = ? AND status <> 'cancelado'").all(date).map((r) => r.time));
  const nowMin = minutesNowBR();
  const slots = allSlots(s).map((time) => ({
    time,
    available: !blocked.has(time) && !taken.has(time) && !(date === today && toMin(time) <= nowMin),
  }));
  return { open: true, slots };
}

const sha = (x) => crypto.createHash('sha256').update(x).digest();
const sign = (x) => crypto.createHmac('sha256', SECRET).update(x).digest('hex');
const makeToken = () => { const exp = Date.now() + 12 * 3600 * 1000; return exp + '.' + sign(String(exp)); };
function validToken(t) {
  if (!t) return false;
  const [exp, sig] = t.split('.');
  if (!exp || !sig || +exp < Date.now()) return false;
  const good = sign(exp);
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}
const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, v.join('=')]));
const isAdmin = (req) => validToken(cookies(req).adm);

const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now); hits.set(key, arr);
  return arr.length > max;
}
const ip = (req) => (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

const send = (res, code, obj, headers = {}) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
};
const readBody = (req) => new Promise((resolve, reject) => {
  let d = ''; req.on('data', (c) => { d += c; if (d.length > 1e5) { req.destroy(); reject(new Error('grande')); } });
  req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { reject(new Error('json')); } });
});
const cleanPhone = (p) => String(p || '').replace(/\D/g, '');

// ---------- rotas públicas ----------
async function publicApi(req, res, url) {
  const p = url.pathname;
  if (req.method === 'GET' && p === '/api/config') {
    return send(res, 200, {
      services: db.prepare('SELECT id, name, price FROM services WHERE active = 1 ORDER BY sort, id').all(),
      settings: getSettings(), today: todayBR(),
    });
  }
  if (req.method === 'GET' && p === '/api/slots') {
    const date = url.searchParams.get('date');
    if (!isDate(date)) return send(res, 400, { error: 'Data inválida.' });
    return send(res, 200, slotsFor(date));
  }
  if (req.method === 'POST' && p === '/api/book') {
    if (limited('book:' + ip(req), 12, 3600e3)) return send(res, 429, { error: 'Muitas tentativas. Tente novamente mais tarde.' });
    const b = await readBody(req);
    const name = String(b.name || '').trim().replace(/\s+/g, ' ');
    const phone = cleanPhone(b.phone);
    if (name.length < 2 || name.length > 60) return send(res, 400, { error: 'Informe seu nome.' });
    if (phone.length < 10 || phone.length > 13) return send(res, 400, { error: 'Informe um telefone válido com DDD.' });
    if (!isDate(b.date) || !isTime(b.time)) return send(res, 400, { error: 'Data ou horário inválido.' });
    const svc = db.prepare('SELECT * FROM services WHERE id = ? AND active = 1').get(+b.service_id);
    if (!svc) return send(res, 400, { error: 'Serviço inválido.' });
    const slot = slotsFor(b.date).slots.find((s) => s.time === b.time);
    if (!slot || !slot.available) return send(res, 409, { error: 'Esse horário não está mais disponível. Escolha outro.' });
    const code = String(crypto.randomInt(100000, 1000000));
    try {
      const r = db.prepare(`INSERT INTO bookings(service_id, service_name, price, date, time, name, phone, code, created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(svc.id, svc.name, svc.price, b.date, b.time, name, phone, code, new Date().toISOString());
      return send(res, 201, { id: Number(r.lastInsertRowid), code, service: svc.name, price: svc.price, date: b.date, time: b.time, name });
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) return send(res, 409, { error: 'Esse horário acabou de ser reservado. Escolha outro.' });
      throw e;
    }
  }
  if (req.method === 'POST' && p === '/api/cancel') {
    if (limited('cancel:' + ip(req), 10, 3600e3)) return send(res, 429, { error: 'Muitas tentativas.' });
    const b = await readBody(req);
    const row = db.prepare("SELECT id, date, time, service_name FROM bookings WHERE phone = ? AND code = ? AND status <> 'cancelado' AND date >= ? ORDER BY date, time LIMIT 1")
      .get(cleanPhone(b.phone), String(b.code || '').trim(), todayBR());
    if (!row) return send(res, 404, { error: 'Agendamento não encontrado. Confira telefone e código.' });
    db.prepare("UPDATE bookings SET status = 'cancelado' WHERE id = ?").run(row.id);
    return send(res, 200, { ok: true, date: row.date, time: row.time, service: row.service_name });
  }
  return null;
}

// ---------- rotas do painel ----------
async function adminApi(req, res, url) {
  const p = url.pathname;
  if (req.method === 'POST' && p === '/api/admin/login') {
    if (!ADMIN_PASSWORD) return send(res, 503, { error: 'Senha do painel não configurada no servidor.' });
    if (limited('login:' + ip(req), 6, 600e3)) return send(res, 429, { error: 'Muitas tentativas. Aguarde 10 minutos.' });
    const b = await readBody(req);
    const ok = crypto.timingSafeEqual(sha(String(b.password || '')), sha(ADMIN_PASSWORD));
    if (!ok) return send(res, 401, { error: 'Senha incorreta.' });
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return send(res, 200, { ok: true }, { 'Set-Cookie': `adm=${makeToken()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secure}` });
  }
  if (p === '/api/admin/logout') {
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'adm=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
  }
  if (!isAdmin(req)) return send(res, 401, { error: 'Não autorizado.' });

  if (req.method === 'GET' && p === '/api/admin/me') return send(res, 200, { ok: true, today: todayBR() });

  if (req.method === 'GET' && p === '/api/admin/bookings') {
    const from = url.searchParams.get('from'), to = url.searchParams.get('to');
    if (!isDate(from) || !isDate(to)) return send(res, 400, { error: 'Datas inválidas.' });
    return send(res, 200, {
      bookings: db.prepare('SELECT id, service_name, price, date, time, name, phone, status FROM bookings WHERE date BETWEEN ? AND ? ORDER BY date, time').all(from, to),
      blocks: db.prepare('SELECT id, date, time FROM blocks WHERE date BETWEEN ? AND ? ORDER BY date, time').all(from, to),
    });
  }
  let m = p.match(/^\/api\/admin\/bookings\/(\d+)$/);
  if (m && req.method === 'PATCH') {
    const b = await readBody(req);
    if (!['pendente', 'confirmado', 'cancelado', 'concluido'].includes(b.status)) return send(res, 400, { error: 'Status inválido.' });
    try { db.prepare('UPDATE bookings SET status = ? WHERE id = ?').run(b.status, +m[1]); }
    catch (e) { return send(res, 409, { error: 'Já existe outro agendamento ativo nesse horário.' }); }
    return send(res, 200, { ok: true });
  }
  if (req.method === 'POST' && p === '/api/admin/bookings') { // agendamento feito pelo próprio barbeiro
    const b = await readBody(req);
    const svc = db.prepare('SELECT * FROM services WHERE id = ?').get(+b.service_id);
    const name = String(b.name || '').trim();
    if (!svc || name.length < 2 || !isDate(b.date) || !isTime(b.time)) return send(res, 400, { error: 'Dados inválidos.' });
    const blocked = db.prepare('SELECT 1 FROM blocks WHERE date = ? AND (time IS NULL OR time = ?)').get(b.date, b.time);
    if (blocked) return send(res, 409, { error: 'Horário bloqueado.' });
    try {
      db.prepare(`INSERT INTO bookings(service_id, service_name, price, date, time, name, phone, status, code, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(svc.id, svc.name, svc.price, b.date, b.time, name, cleanPhone(b.phone) || '0000000000', 'confirmado', String(crypto.randomInt(100000, 1000000)), new Date().toISOString());
    } catch { return send(res, 409, { error: 'Horário já ocupado.' }); }
    return send(res, 201, { ok: true });
  }
  if (req.method === 'GET' && p === '/api/admin/clients') {
    return send(res, 200, db.prepare(`SELECT phone, MAX(name) name, COUNT(*) total,
      SUM(CASE WHEN status IN ('confirmado','concluido') THEN 1 ELSE 0 END) feitos,
      MAX(date) ultimo FROM bookings WHERE phone <> '0000000000' GROUP BY phone ORDER BY ultimo DESC`).all());
  }
  if (req.method === 'POST' && p === '/api/admin/blocks') {
    const b = await readBody(req);
    if (!isDate(b.date) || (b.time && !isTime(b.time))) return send(res, 400, { error: 'Dados inválidos.' });
    db.prepare('INSERT INTO blocks(date, time) VALUES (?,?)').run(b.date, b.time || null);
    return send(res, 201, { ok: true });
  }
  m = p.match(/^\/api\/admin\/blocks\/(\d+)$/);
  if (m && req.method === 'DELETE') { db.prepare('DELETE FROM blocks WHERE id = ?').run(+m[1]); return send(res, 200, { ok: true }); }

  if (req.method === 'GET' && p === '/api/admin/services') return send(res, 200, db.prepare('SELECT id, name, price, active FROM services ORDER BY sort, id').all());
  if (req.method === 'PUT' && p === '/api/admin/services') {
    const list = (await readBody(req)).services;
    if (!Array.isArray(list)) return send(res, 400, { error: 'Dados inválidos.' });
    let i = 0;
    for (const s of list) {
      const name = String(s.name || '').trim(), price = Math.round(Number(s.price));
      if (!name || !(price >= 0) || price > 100000) return send(res, 400, { error: 'Serviço com nome ou preço inválido.' });
      if (s.id) db.prepare('UPDATE services SET name=?, price=?, active=?, sort=? WHERE id=?').run(name, price, s.active ? 1 : 0, i, +s.id);
      else db.prepare('INSERT INTO services(name, price, active, sort) VALUES (?,?,?,?)').run(name, price, s.active ? 1 : 0, i);
      i++;
    }
    return send(res, 200, { ok: true });
  }
  if (req.method === 'GET' && p === '/api/admin/settings') return send(res, 200, getSettings());
  if (req.method === 'PUT' && p === '/api/admin/settings') {
    const b = await readBody(req);
    const days = Array.isArray(b.open_days) ? b.open_days.map(Number).filter((d) => d >= 0 && d <= 6) : null;
    if (!days || !isTime(b.open) || !isTime(b.close) || toMin(b.open) >= toMin(b.close) || !(+b.slot >= 15 && +b.slot <= 240) || !(+b.days_ahead >= 1 && +b.days_ahead <= 120))
      return send(res, 400, { error: 'Configuração inválida.' });
    const up = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
    up.run('open_days', JSON.stringify(days)); up.run('open', b.open); up.run('close', b.close); up.run('slot', String(+b.slot)); up.run('days_ahead', String(+b.days_ahead));
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'Rota não encontrada.' });
}

// ---------- arquivos estáticos ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.css': 'text/css', '.js': 'text/javascript', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  if (rel === '/admin') rel = '/admin.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Página não encontrada');
  }
  const ext = path.extname(file);
  const noindex = rel === '/admin.html' ? { 'X-Robots-Tag': 'noindex, nofollow' } : {};
  res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff', ...noindex });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      const handled = url.pathname.startsWith('/api/admin/') ? await adminApi(req, res, url) : await publicApi(req, res, url);
      if (handled === null) send(res, 404, { error: 'Rota não encontrada.' });
      return;
    }
    serveStatic(req, res, url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 400, { error: 'Requisição inválida.' });
  }
});
server.listen(PORT, () => console.log(`Barbearia Júnior no ar na porta ${PORT}` + (ADMIN_PASSWORD ? '' : ' — ATENÇÃO: defina ADMIN_PASSWORD')));
