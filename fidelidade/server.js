// Servidor do Cartão Fidelidade — sem dependências, só Node.js 16+
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data'), PUB = path.join(__dirname, 'public');
fs.mkdirSync(DATA, { recursive: true });
const F = { cfg: path.join(DATA, 'config.json'), cus: path.join(DATA, 'clientes.json'), pen: path.join(DATA, 'pendentes.json') };
const DEF = { name: 'Açaí da Casa', total: 10, reward: '1 açaí grátis', cooldown: 4, pin: '1234', staffPin: '0000', logo: '', publicUrl: '' };

const load = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
let lastBackup = 0;
function save(f, o) {
  const t = f + '.tmp';
  fs.writeFileSync(t, JSON.stringify(o, null, 2));
  fs.renameSync(t, f);                                  // gravação segura (não corrompe se faltar luz)
  if (f === F.cus && Date.now() - lastBackup > 3600000) { // backup automático a cada 1h de uso
    lastBackup = Date.now();
    try { fs.copyFileSync(f, path.join(DATA, 'clientes.backup.json')); } catch (e) {}
  }
}
let cfg = { ...DEF, ...load(F.cfg, {}) };
let cus = load(F.cus, {});
let pending = load(F.pen, {});          // pedidos aguardando o atendente
const decided = new Map();              // id -> resposta (fica 15 min para o cliente ler)
save(F.cfg, cfg); save(F.cus, cus); save(F.pen, pending);
const EXPIRA = 15 * 60000;
function sweep() {
  const now = Date.now(); let ch = false;
  for (const id in pending) if (now - pending[id].ts > EXPIRA) { delete pending[id]; ch = true; }
  for (const [id, d] of decided) if (now - d.ts > EXPIRA) decided.delete(id);
  if (ch) save(F.pen, pending);
}

const pub = () => ({ name: cfg.name, total: cfg.total, reward: cfg.reward, cooldown: cfg.cooldown, logo: cfg.logo, publicUrl: cfg.publicUrl });
const sessions = new Map();   // token -> expira
const tries = new Map();      // ip -> {n, until}
const hits = new Map();       // ip -> {n, t}
const ipOf = r => String(r.headers['x-forwarded-for'] || r.socket.remoteAddress || '').split(',')[0].trim();
let gFail = { n: 0, t: 0 };   // limite global de senhas erradas (protege mesmo se o IP for falsificado)
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const body = req => new Promise((ok, no) => {
  let s = ''; req.on('data', d => { s += d; if (s.length > 2e6) { req.destroy(); no(new Error('grande')); } });
  req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { no(e); } });
});
const roleOf = r => { const t = r.headers['x-token']; const e = t && sessions.get(t); return e && e.exp > Date.now() ? e.role : null; };

async function api(req, res, p, u) {
  const ip = ipOf(req), now = Date.now();
  sweep();
  if (p === '/api/config' && req.method === 'GET') return send(res, 200, pub());

  if (p === '/api/checkin' && req.method === 'POST') {
    const h = hits.get(ip) || { n: 0, t: now };
    if (now - h.t > 60000) { h.n = 0; h.t = now; }
    if (++h.n > 60) return send(res, 429, { error: 'Muitas tentativas. Aguarde um minuto.' });
    hits.set(ip, h);
    const b = await body(req);
    const name = String(b.name || '').trim().slice(0, 60), ph = String(b.phone || '').replace(/\D/g, '');
    if (name.length < 2 || ph.length < 10 || ph.length > 11) return send(res, 400, { error: 'Preencha nome e celular com DDD.' });
    const c = cus[ph];
    const who = c ? { name: name, stamps: c.stamps, rewards: c.rewards || 0 } : { name, stamps: 0, rewards: 0 };
    if (c && c.stamps >= cfg.total) return send(res, 200, { status: 'full', customer: who });
    if (c) {
      const wait = cfg.cooldown * 3600000 - (now - c.last);
      if (wait > 0) return send(res, 200, { status: 'wait', waitMin: Math.ceil(wait / 60000), customer: who });
    }
    let q = Object.values(pending).find(x => x.phone === ph);
    if (!q) {
      if (Object.keys(pending).length >= 200) return send(res, 429, { error: 'Muitos pedidos aguardando. Chame o atendente.' });
      q = { id: crypto.randomBytes(8).toString('hex'), name, phone: ph, ts: now };
      pending[q.id] = q;
    } else q.name = name;
    save(F.pen, pending);
    return send(res, 200, { status: 'pending', id: q.id, customer: who });
  }

  if (p === '/api/status' && req.method === 'GET') {
    const id = u.searchParams.get('id') || '';
    if (pending[id]) return send(res, 200, { status: 'pending' });
    const d = decided.get(id);
    return send(res, 200, d ? { status: d.status, complete: d.complete, customer: d.customer } : { status: 'expired' });
  }

  if (p === '/api/login' && req.method === 'POST') {
    const t = tries.get(ip) || { n: 0, until: 0 };
    if (now - gFail.t > 900000) gFail = { n: 0, t: now };
    if (gFail.n >= 30) return send(res, 429, { error: 'Muitas tentativas. Aguarde 15 minutos.' });
    if (t.until > now) return send(res, 429, { error: 'Aguarde alguns minutos e tente de novo.' });
    const b = await body(req);
    const role = same(b.pin || '', cfg.pin) ? 'admin' : same(b.pin || '', cfg.staffPin) ? 'staff' : null;
    if (!role) {
      gFail.n++;
      if (++t.n >= 5) { t.n = 0; t.until = now + 5 * 60000; }
      tries.set(ip, t); return send(res, 401, { error: 'Senha incorreta.' });
    }
    tries.delete(ip);
    const tok = crypto.randomBytes(24).toString('hex');
    sessions.set(tok, { exp: now + 12 * 3600000, role });
    return send(res, 200, { token: tok, role });
  }

  const role = roleOf(req);
  if (p.startsWith('/api/staff/')) {            // balcão: funcionário ou dono
    if (!role) return send(res, 401, { error: 'Sessão expirada.' });
    if (p === '/api/staff/pending' && req.method === 'GET')
      return send(res, 200, Object.values(pending).sort((x, y) => x.ts - y.ts)
        .map(x => ({ id: x.id, name: x.name, last4: x.phone.slice(-4), ageMin: Math.floor((now - x.ts) / 60000) })));
    if (p === '/api/staff/decide' && req.method === 'POST') {
      const b = await body(req), q = pending[b.id];
      if (!q) return send(res, 404, { error: 'Pedido já respondido ou expirado.' });
      delete pending[q.id]; save(F.pen, pending);
      if (!b.accept) { decided.set(q.id, { status: 'denied', ts: now }); return send(res, 200, { ok: true }); }
      const c = cus[q.phone] || (cus[q.phone] = { name: q.name, phone: q.phone, stamps: 0, rewards: 0, last: 0, created: now });
      c.name = q.name;
      if (c.stamps < cfg.total) { c.stamps++; c.last = now; }
      save(F.cus, cus);
      decided.set(q.id, { status: 'approved', complete: c.stamps >= cfg.total, customer: { name: c.name, stamps: c.stamps, rewards: c.rewards || 0 }, ts: now });
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'Não encontrado' });
  }

  if (!p.startsWith('/api/admin/')) return send(res, 404, { error: 'Não encontrado' });
  if (role !== 'admin') return send(res, 401, { error: 'Sessão expirada.' });

  if (p === '/api/admin/customers' && req.method === 'GET') return send(res, 200, Object.values(cus).sort((a, b) => b.last - a.last));
  if (p === '/api/admin/config' && req.method === 'GET') return send(res, 200, { ...pub(), pin: cfg.pin, staffPin: cfg.staffPin });
  if (p === '/api/admin/config' && req.method === 'PUT') {
    const b = await body(req);
    for (const k of ['pin', 'staffPin']) {
      const v = String(b[k] || '').trim();
      if (v && v.length < 6) return send(res, 400, { error: 'As senhas precisam ter pelo menos 6 caracteres.' });
    }
    if (String(b.pin || '').trim() && String(b.pin).trim() === String(b.staffPin || '').trim()) return send(res, 400, { error: 'A senha do dono e a do balcão devem ser diferentes.' });
    cfg = {
      ...cfg,
      name: String(b.name || DEF.name).slice(0, 60),
      total: Math.min(20, Math.max(3, parseInt(b.total) || 10)),
      reward: String(b.reward || DEF.reward).slice(0, 80),
      cooldown: Math.min(48, Math.max(0, Number(b.cooldown) || 0)),
      pin: String(b.pin || '').trim() || cfg.pin,
      staffPin: String(b.staffPin || '').trim() || cfg.staffPin,
      logo: typeof b.logo === 'string' && b.logo.length < 1.5e6 ? b.logo : cfg.logo,
      publicUrl: String(b.publicUrl || '').trim().slice(0, 200)
    };
    save(F.cfg, cfg); return send(res, 200, pub());
  }
  if (p === '/api/admin/customer' && req.method === 'POST') {
    const b = await body(req), c = cus[String(b.phone)];
    if (!c) return send(res, 404, { error: 'Cliente não encontrado' });
    if (b.action === 'inc') c.stamps = Math.min(cfg.total, c.stamps + 1);
    else if (b.action === 'dec') c.stamps = Math.max(0, c.stamps - 1);
    else if (b.action === 'redeem' && c.stamps >= cfg.total) { c.stamps = 0; c.rewards = (c.rewards || 0) + 1; }
    save(F.cus, cus); return send(res, 200, c);
  }
  send(res, 404, { error: 'Não encontrado' });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
http.createServer(async (req, res) => {
  try {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.startsWith('/api/')) return await api(req, res, p, new URL(req.url, 'http://x'));
    const fp = path.join(PUB, path.normalize(p === '/' ? '/index.html' : p));
    if (fp !== PUB && !fp.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(fp, (e, d) => {
      if (e) { res.writeHead(404); return res.end('Não encontrado'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' }); res.end(d);
    });
  } catch (e) { send(res, 500, { error: 'Erro no servidor' }); }
}).listen(PORT, '0.0.0.0', () => {
  console.log('\n🍇 Cartão Fidelidade rodando!');
  console.log('   Neste computador:  http://localhost:' + PORT);
  console.log('   Área do dono:      http://localhost:' + PORT + '/#admin  (senha padrão: 1234)');
  console.log('   Balcão (atendente): http://localhost:' + PORT + '/#balcao (senha padrão: 0000)');
  console.log('   Dados salvos em:   ' + DATA + '\n');
});
