'use strict';
require('express-async-errors');

const express = require('express'),
  fs = require('fs'),
  path = require('path'),
  crypto = require('crypto');
const {
  q,
  tx,
  now,
  hashPw,
  checkPw,
  log,
  getSetting,
  setSetting,
  ROOT,
  DATA,
  init,
  ON_VERCEL
} = require('./lib/db');
const {
  RES,
  ROLES,
  SETTING_KEYS
} = require('./lib/schema');
const {
  VErr,
  cleanItem,
  searchText,
  cleanSettings,
  str,
  flat
} = require('./lib/validate');
// Uploads: with BLOB_READ_WRITE_TOKEN (Vercel Blob) files go straight from the browser to Blob storage;
// without it (local dev / own server) files are stored on disk in UP.
const BLOB = !!process.env.BLOB_READ_WRITE_TOKEN, BLOB_RE = /^https:\/\/[\w-]+\.public\.blob\.vercel-storage\.com\/[\w\/.%~+-]+$/;
const PUB = path.join(ROOT, 'public');
const UP = process.env.PE_UPLOADS || (ON_VERCEL ? '/tmp/pe-uploads' : path.join(ROOT, 'uploads')), TMP = path.join(DATA, 'tmp');
if (!BLOB) { try { [UP, TMP].forEach(d => fs.mkdirSync(d, { recursive: true })); } catch { } }
let readyP = null;
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
// Open /api/health on the deployed dashboard to see which settings are missing (shows only yes/no, never the values).
const cleanMsg = e => String((e && e.message) || e).replace(/[a-z]+:\/\/\S+/gi, '[url]').slice(0, 300);
app.get('/api/health', async (req, res) => {
  const has = k => !!process.env[k];
  let ok = true, error = null;
  try { await readyP; } catch (e) { ok = false; error = cleanMsg(e); }
  res.set('Cache-Control', 'no-store').status(ok ? 200 : 503).json({
    ok, error, vercel: ON_VERCEL,
    env: Object.fromEntries(['TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'PE_ADMIN_EMAIL', 'PE_ADMIN_PASSWORD', 'PE_SITE_ORIGIN', 'BLOB_READ_WRITE_TOKEN', 'CRON_SECRET'].map(k => [k, has(k)]))
  });
});
app.use((req, res, next) => (readyP || Promise.reject(new Error('not booted'))).then(() => next(), e => {
  console.error('request blocked, boot failed:', e && e.message);
  if (req.path.startsWith('/api')) return res.status(503).json({ error: 'Dashboard is not set up yet: ' + cleanMsg(e) + ' (open /api/health for details)' });
  next(e);
}));
// The public website can live on another domain: list it in PE_SITE_ORIGIN (comma separated, e.g. https://pixelelectro.com,https://www.pixelelectro.com)
const SITE_ORIGINS = (process.env.PE_SITE_ORIGIN || '').split(',').map(x => x.trim().replace(/\/$/, '')).filter(Boolean),
  SITE_URL = process.env.PE_SITE_URL || SITE_ORIGINS[0] || '/';
app.use('/api/public', (req, res, next) => {
  const o = req.get('Origin');
  if (o && SITE_ORIGINS.includes(o)) {
    res.set({
      'Access-Control-Allow-Origin': o,
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '600',
      Vary: 'Origin'
    });
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'SAMEORIGIN'
  });
  next();
});
app.use(express.json({
  limit: '2mb'
}));

// ---------- helpers ----------
const parseCookies = h => Object.fromEntries(String(h || '').split(';').map(c => c.trim().split('=')).filter(c => c[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const limit = async (key, max, ms) => { const t = Date.now();
  await q.run('DELETE FROM rate WHERE t<?', t - 3600e3 * 2);
  const n = (await q.get('SELECT COUNT(*) n FROM rate WHERE k=? AND t>?', key, t - ms)).n; if (n >= max) return false;
  await q.run('INSERT INTO rate(k,t) VALUES(?,?)', key, t); return true; };
const wrap = fn => (req, res, next) => {
  try {
    const r = fn(req, res, next);
    if (r && r.catch) r.catch(next);
  } catch (e) {
    next(e);
  }
};
const sessionUser = async req => {
  const t = parseCookies(req.headers.cookie).pe_sid;
  if (!t) return null;
  const s = await q.get('SELECT s.expires, u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?', t);
  if (!s || s.expires < Date.now() || !s.active) return null;
  const {
    expires,
    pass,
    ...u
  } = s;
  u.perms = JSON.parse(u.perms || '[]');
  return u;
};
const auth = async (req, res, next) => {
  const u = await sessionUser(req);
  if (!u) return res.status(401).json({
    error: 'Please sign in'
  });
  if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'pe') return res.status(403).json({
    error: 'Bad request origin'
  });
  req.user = u;
  next();
};
const canRes = (u, r) => u.role === 'super' || u.role === 'content' && ROLES.content.resources.includes(r) || u.role === 'editor' && u.perms.includes(r);
const canSetting = (u, k, w) => u.role === 'super' || u.role === 'content' && ROLES.content.settings.includes(k) || !w && k === 'site';
const superOnly = (req, res, next) => req.user.role === 'super' ? next() : res.status(403).json({
  error: 'Not allowed for your role'
});
const deny = (res, m = 'Not allowed for your role') => res.status(403).json({
  error: m
});
const toApi = r => ({
  id: r.id,
  status: r.status,
  sort: r.sort,
  featured: !!r.featured,
  langs: r.langs.split(',').filter(Boolean),
  created_at: r.created_at,
  updated_at: r.updated_at,
  ...JSON.parse(r.data)
});
const titleOf = (res, d) => {
  const t = d[RES[res].titleKey];
  return typeof t === 'object' ? t.en || t.ar : t;
};

// ---------- auth ----------
app.post('/api/login', wrap(async (req, res) => {
  const email = str(req.body.email, 200).toLowerCase(),
    ip = req.ip;
  if (!(await limit('login:' + ip, 20, 900e3)) || !(await limit('login:' + email, 8, 900e3))) return res.status(429).json({
    error: 'Too many attempts. Try again in 15 minutes.'
  });
  const u = await q.get('SELECT * FROM users WHERE email=?', email);
  if (!u || !u.active || !checkPw(String(req.body.password || ''), u.pass)) return res.status(401).json({
    error: 'Wrong email or password'
  });
  const token = crypto.randomBytes(32).toString('hex');
  await q.run('DELETE FROM sessions WHERE expires<?', Date.now());
  await q.run('INSERT INTO sessions VALUES(?,?,?)', token, u.id, Date.now() + 12 * 3600e3);
  await q.run('UPDATE users SET last_login=? WHERE id=?', now(), u.id);
  await log(u, 'login');
  res.set('Set-Cookie', `pe_sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${12 * 3600}${req.secure ? '; Secure' : ''}`);
  res.json({
    ok: true
  });
}));
app.post('/api/logout', async (req, res) => {
  const t = parseCookies(req.headers.cookie).pe_sid;
  if (t) await q.run('DELETE FROM sessions WHERE token=?', t);
  res.set('Set-Cookie', 'pe_sid=; HttpOnly; Path=/; Max-Age=0');
  res.json({
    ok: true
  });
});
app.get('/api/me', auth, (req, res) => res.json({
  user: {
    id: req.user.id,
    name: req.user.name,
    email: req.user.email,
    role: req.user.role,
    perms: req.user.perms
  },
  upload: BLOB ? 'blob' : 'chunk'
}));
app.put('/api/me/password', auth, wrap(async (req, res) => {
  const {
      current,
      next
    } = req.body,
    u = await q.get('SELECT * FROM users WHERE id=?', req.user.id);
  if (!checkPw(String(current || ''), u.pass)) throw new VErr('Current password is wrong', 'current');
  if (String(next || '').length < 10) throw new VErr('New password must be at least 10 characters', 'next');
  await q.run('UPDATE users SET pass=? WHERE id=?', hashPw(String(next)), u.id);
  await log(req.user, 'password-change');
  try {
    fs.unlinkSync(path.join(DATA, 'first-login.txt'));
  } catch {}
  res.json({
    ok: true
  });
}));
app.get('/api/schema', auth, (req, res) => {
  const out = {};
  for (const [k, d] of Object.entries(RES)) if (canRes(req.user, k) || ['services', 'projects', 'videos'].includes(k)) out[k] = {
    ...d,
    fields: d.fields.map(f => ({
      ...f,
      pattern: undefined
    })),
    editable: canRes(req.user, k)
  };
  res.json({
    resources: out,
    role: req.user.role,
    canDelete: req.user.role !== 'editor'
  });
});
app.get('/api/refs/:res', auth, async (req, res) => {
  const r = req.params.res;
  if (!['services', 'projects', 'videos'].includes(r)) return res.status(404).json({
    error: 'Not found'
  });
  res.json((await q.all('SELECT id,data,status FROM items WHERE type=? ORDER BY sort,id DESC', r)).map(x => ({
    id: x.id,
    status: x.status,
    title: titleOf(r, JSON.parse(x.data))
  })));
});

// ---------- generic CRUD ----------
const resCheck = (req, res, next) => {
  const r = req.params.res;
  if (!RES[r]) return res.status(404).json({
    error: 'Unknown section'
  });
  if (!canRes(req.user, r)) return deny(res);
  req.def = RES[r];
  next();
};
const ORDER_NEWEST = ['messages', 'testimonials'];
app.get('/api/r/:res', auth, resCheck, wrap(async (req, res) => {
  const r = req.params.res,
    per = Math.min(100, Math.max(1, +req.query.per || 20)),
    page = Math.max(1, +req.query.page || 1);
  const w = ['type=?'],
    a = [r];
  if (req.query.status && req.def.status.includes(req.query.status)) {
    w.push('status=?');
    a.push(req.query.status);
  }
  if (req.query.cat) {
    w.push('cat=?');
    a.push(str(req.query.cat, 40));
  }
  if (req.query.featured === '1') w.push('featured=1');
  if (req.query.search) {
    w.push("q LIKE ? ESCAPE '\\'");
    a.push('%' + str(req.query.search, 80).toLowerCase().replace(/[\\%_]/g, c => '\\' + c) + '%');
  }
  const where = w.join(' AND '),
    order = ORDER_NEWEST.includes(r) ? 'created_at DESC, id DESC' : 'sort ASC, id DESC';
  const total = (await q.get(`SELECT COUNT(*) n FROM items WHERE ${where}`, ...a)).n;
  const items = (await q.all(`SELECT * FROM items WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`, ...a, per, (page - 1) * per)).map(toApi);
  const counts = Object.fromEntries((await q.all('SELECT status, COUNT(*) n FROM items WHERE type=? GROUP BY status', r)).map(x => [x.status, x.n]));
  res.json({
    items,
    total,
    page,
    per,
    counts
  });
}));
app.get('/api/r/:res/:id', auth, resCheck, wrap(async (req, res) => {
  const x = await q.get('SELECT * FROM items WHERE id=? AND type=?', +req.params.id, req.params.res);
  if (!x) return res.status(404).json({
    error: 'Not found'
  });
  res.json(toApi(x));
}));
const meta = (req, def, body, old) => {
  let status = body.status ?? old?.status ?? (def.status.includes('draft') ? 'draft' : def.status[0]);
  if (!def.status.includes(status)) throw new VErr('Invalid status', 'status');
  if (req.user.role === 'editor' && status === 'published') throw new VErr('Editors can save drafts only. A Content Manager publishes.', 'status');
  const langs = def.lang ? (Array.isArray(body.langs) ? body.langs : old ? old.langs.split(',') : ['en', 'ar']).filter(l => l === 'en' || l === 'ar') : ['en', 'ar'];
  if (def.lang && !langs.length) throw new VErr('Pick at least one language', 'langs');
  return {
    status,
    langs: langs.join(','),
    featured: def.hasFeatured === false ? 0 : body.featured ?? !!old?.featured ? 1 : 0
  };
};
const uniqueSlug = async (slug, id) => {
  if (await q.get("SELECT 1 x FROM items WHERE type='pages' AND id<>? AND json_extract(data,'$.slug')=?", id || 0, slug)) throw new VErr('This slug is already used', 'slug');
};
app.post('/api/r/:res', auth, resCheck, wrap(async (req, res) => {
  const r = req.params.res,
    def = req.def;
  if (def.noCreate) return deny(res, 'Items of this section are created by the website');
  const data = await cleanItem(r, req.body),
    m = meta(req, def, req.body);
  if (r === 'pages') await uniqueSlug(data.slug);
  const sort = (await q.get('SELECT COALESCE(MAX(sort),0)+1 n FROM items WHERE type=?', r)).n,
    t = now();
  const info = await q.run('INSERT INTO items(type,status,sort,featured,cat,langs,data,q,created_at,updated_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)', r, m.status, sort, m.featured, def.cat ? data[def.cat] : null, m.langs, JSON.stringify(data), searchText(r, data), t, t, req.user.id);
  await log(req.user, 'create', r, info.lastInsertRowid, titleOf(r, data));
  res.status(201).json(toApi(await q.get('SELECT * FROM items WHERE id=?', info.lastInsertRowid)));
}));
app.put('/api/r/:res/:id', auth, resCheck, wrap(async (req, res) => {
  const r = req.params.res,
    def = req.def,
    old = await q.get('SELECT * FROM items WHERE id=? AND type=?', +req.params.id, r);
  if (!old) return res.status(404).json({
    error: 'Not found'
  });
  if (def.readonlyFields) {
    const st = req.body.status;
    if (!def.status.includes(st)) throw new VErr('Invalid status', 'status');
    await q.run('UPDATE items SET status=?, updated_at=? WHERE id=?', st, now(), old.id);
    await log(req.user, 'status:' + st, r, old.id, titleOf(r, JSON.parse(old.data)));
    return res.json(toApi(await q.get('SELECT * FROM items WHERE id=?', old.id)));
  }
  const data = await cleanItem(r, req.body),
    m = meta(req, def, req.body, old);
  if (r === 'pages') await uniqueSlug(data.slug, old.id);
  await q.run('UPDATE items SET status=?,featured=?,cat=?,langs=?,data=?,q=?,updated_at=? WHERE id=?', m.status, m.featured, def.cat ? data[def.cat] : null, m.langs, JSON.stringify(data), searchText(r, data), now(), old.id);
  await log(req.user, 'update', r, old.id, titleOf(r, data));
  res.json(toApi(await q.get('SELECT * FROM items WHERE id=?', old.id)));
}));
app.patch('/api/r/:res/:id', auth, resCheck, wrap(async (req, res) => {
  // quick status / featured toggles
  const r = req.params.res,
    def = req.def,
    old = await q.get('SELECT * FROM items WHERE id=? AND type=?', +req.params.id, r);
  if (!old) return res.status(404).json({
    error: 'Not found'
  });
  const m = meta(req, def, {
    status: req.body.status,
    featured: req.body.featured,
    langs: req.body.langs
  }, old);
  await q.run('UPDATE items SET status=?,featured=?,langs=?,updated_at=? WHERE id=?', m.status, m.featured, m.langs, now(), old.id);
  await log(req.user, 'status:' + m.status, r, old.id, titleOf(r, JSON.parse(old.data)));
  res.json(toApi(await q.get('SELECT * FROM items WHERE id=?', old.id)));
}));
app.post('/api/r/:res/:id/duplicate', auth, resCheck, wrap(async (req, res) => {
  const r = req.params.res,
    def = req.def,
    old = await q.get('SELECT * FROM items WHERE id=? AND type=?', +req.params.id, r);
  if (!old || def.noCreate) return res.status(404).json({
    error: 'Not found'
  });
  const d = JSON.parse(old.data),
    tk = def.titleKey;
  if (d[tk] && typeof d[tk] === 'object') d[tk] = {
    en: d[tk].en ? d[tk].en + ' (copy)' : '',
    ar: d[tk].ar ? d[tk].ar + ' (نسخة)' : ''
  };
  if (r === 'pages') {
    let n = 1,
      s;
    do {
      s = d.slug + '-copy' + (n > 1 ? n : '');
      n++;
    } while (await q.get("SELECT 1 x FROM items WHERE type='pages' AND json_extract(data,'$.slug')=?", s));
    d.slug = s;
  }
  const sort = (await q.get('SELECT COALESCE(MAX(sort),0)+1 n FROM items WHERE type=?', r)).n,
    t = now();
  const info = await q.run('INSERT INTO items(type,status,sort,featured,cat,langs,data,q,created_at,updated_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)', r, def.status.includes('draft') ? 'draft' : 'hidden', sort, 0, old.cat, old.langs, JSON.stringify(d), searchText(r, d), t, t, req.user.id);
  await log(req.user, 'duplicate', r, info.lastInsertRowid, titleOf(r, d));
  res.status(201).json(toApi(await q.get('SELECT * FROM items WHERE id=?', info.lastInsertRowid)));
}));
app.post('/api/r/:res/reorder', auth, resCheck, wrap(async (req, res) => {
  const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger);
  if (!ids.length || ids.length > 500) throw new VErr('Nothing to reorder');
  await tx(async () => { for (let i = 0; i < ids.length; i++) await q.run('UPDATE items SET sort=? WHERE id=? AND type=?', i + 1, ids[i], req.params.res); });
  await log(req.user, 'reorder', req.params.res);
  res.json({
    ok: true
  });
}));
const stripRef = async (type, id) => {
  // when an item disappears, remove it from every list/ref that points at it
  for (const [rk, rd] of Object.entries(RES)) for (const f of rd.fields) if (f.to === type) {
    for (const row of await q.all("SELECT id,data FROM items WHERE type=? AND data LIKE ?", rk, '%' + id + '%')) {
      const d = JSON.parse(row.data);
      let ch = false;
      if (f.t === 'ref' && d[f.k] === id) {
        d[f.k] = null;
        ch = true;
      }
      if (f.t === 'reflist' && Array.isArray(d[f.k]) && d[f.k].includes(id)) {
        d[f.k] = d[f.k].filter(x => x !== id);
        ch = true;
      }
      if (ch) await q.run('UPDATE items SET data=? WHERE id=?', JSON.stringify(d), row.id);
    }
  }
  if (type === 'services' || type === 'projects') {
    const h = await getSetting('home');
    let ch = false;
    if (type === 'services' && Array.isArray(h.featuredServices)) {
      h.featuredServices = h.featuredServices.filter(x => x !== id);
      ch = true;
    }
    if (type === 'projects' && h.featuredProjects && Array.isArray(h.featuredProjects.ids)) {
      h.featuredProjects.ids = h.featuredProjects.ids.filter(x => x !== id);
      ch = true;
    }
    if (ch) await setSetting('home', h);
  }
};
app.delete('/api/r/:res/:id', auth, resCheck, wrap(async (req, res) => {
  if (req.user.role === 'editor') return deny(res);
  const r = req.params.res,
    old = await q.get('SELECT * FROM items WHERE id=? AND type=?', +req.params.id, r);
  if (!old) return res.status(404).json({
    error: 'Not found'
  });
  await tx(async () => {
    await q.run('DELETE FROM items WHERE id=?', old.id);
    await stripRef(r, old.id);
  });
  await log(req.user, 'delete', r, old.id, titleOf(r, JSON.parse(old.data)));
  res.json({
    ok: true
  });
}));

// ---------- settings (home / about / site) ----------
app.get('/api/settings/:key', auth, async (req, res) => {
  const k = req.params.key;
  if (!SETTING_KEYS.includes(k)) return res.status(404).json({
    error: 'Not found'
  });
  if (!canSetting(req.user, k, false)) return deny(res);
  res.json(await getSetting(k));
});
app.put('/api/settings/:key', auth, wrap(async (req, res) => {
  const k = req.params.key;
  if (!SETTING_KEYS.includes(k)) return res.status(404).json({
    error: 'Not found'
  });
  if (!canSetting(req.user, k, true)) return deny(res);
  await setSetting(k, await cleanSettings(k, req.body));
  await log(req.user, 'update-settings', 'settings', null, k);
  res.json(await getSetting(k));
}));

// ---------- media: chunked, resumable, validated by real file signature ----------
const sniff = b => {
  const h = b.subarray(0, 16);
  if (h[0] === 0xFF && h[1] === 0xD8 && h[2] === 0xFF) return ['jpg', 'image/jpeg', 'image'];
  if (h.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return ['png', 'image/png', 'image'];
  if (h.subarray(0, 4).toString() === 'GIF8') return ['gif', 'image/gif', 'image'];
  if (h.subarray(0, 4).toString() === 'RIFF' && h.subarray(8, 12).toString() === 'WEBP') return ['webp', 'image/webp', 'image'];
  if (h.subarray(4, 8).toString() === 'ftyp') return ['mp4', 'video/mp4', 'video'];
  if (h.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex'))) return ['webm', 'video/webm', 'video'];
  if (h.subarray(0, 4).toString() === '%PDF') return ['pdf', 'application/pdf', 'file'];
  if (h.subarray(0, 4).equals(Buffer.from('00000100', 'hex'))) return ['ico', 'image/x-icon', 'image'];
  return null;
};
const limits = async () => {
  const s = await getSetting('site');
  return {
    image: (+s.maxImageMB || 15) * 1048576,
    video: (+s.maxVideoMB || 500) * 1048576,
    file: 25 * 1048576
  };
};
const canUpload = u => u.role === 'super' || u.role === 'content' || u.role === 'editor';
const upMeta = id => {
  if (!/^[a-f0-9]{24}$/.test(id)) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(TMP, id, 'meta.json')));
  } catch {
    return null;
  }
};
// ---- Vercel Blob mode: the browser uploads directly to Blob storage, the server only authorises and then validates what arrived
app.post('/api/blob/token', auth, async (req, res) => {
  if (!BLOB) return res.status(404).json({ error: 'Blob storage is not configured' });
  const { handleUpload } = require('@vercel/blob/client'), lim = await limits();
  try {
    const out = await handleUpload({ body: req.body, request: req,
      onBeforeGenerateToken: async (pathname, payload) => { if (payload !== 'pe') throw new Error('Bad request'); return { allowedContentTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/x-icon', 'image/vnd.microsoft.icon', 'video/mp4', 'video/webm', 'application/pdf'], maximumSizeInBytes: Math.max(lim.image, lim.video, lim.file), addRandomSuffix: true, tokenPayload: String(req.user.id) }; } });
    res.json(out);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/blob/register', auth, wrap(async (req, res) => {
  if (!BLOB) return res.status(404).json({ error: 'Blob storage is not configured' });
  const { del } = require('@vercel/blob'), url = String(req.body.url || ''), name = String(req.body.name || 'file');
  if (!BLOB_RE.test(url)) throw new VErr('Invalid file address');
  const bad = async m => { try { await del(url); } catch { } throw new VErr(m); };
  const r = await fetch(url, { headers: { Range: 'bytes=0-15' } });
  if (!r.ok && r.status !== 206) await bad('Upload not found, please retry');
  const first = Buffer.from(await r.arrayBuffer()), kind = sniff(first);
  if (!kind) await bad('Unsupported file type');
  const total = +(String(r.headers.get('content-range') || '').split('/')[1] || r.headers.get('content-length') || 0), lim = await limits();
  if (!total || total > lim[kind[2]]) await bad(`Too large for a ${kind[2]} (max ${Math.round(lim[kind[2]] / 1048576)} MB)`);
  if (await q.get('SELECT 1 x FROM media WHERE url=?', url)) return res.status(200).json(await q.get('SELECT * FROM media WHERE url=?', url));
  const base = name.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N} _.-]/gu, '').slice(0, 100) || 'file';
  const info = await q.run('INSERT INTO media(name,url,kind,mime,size,created_at,created_by) VALUES(?,?,?,?,?,?,?)', base + '.' + kind[0], url, kind[2], kind[1], total, now(), req.user.id);
  await log(req.user, 'upload', 'media', info.lastInsertRowid, base);
  res.status(201).json(await q.get('SELECT * FROM media WHERE id=?', info.lastInsertRowid));
}));
app.post('/api/upload', auth, wrap(async (req, res) => {
  const size = Number(req.body.size),
    name = str(req.body.name, 180) || 'file',
    total = Math.ceil(size / CHUNK);
  if (!Number.isFinite(size) || size < 16) throw new VErr('Empty or invalid file');
  if (size > (await limits()).video) throw new VErr(`File is larger than the allowed ${Math.round((await limits()).video / 1048576)} MB`);
  const id = crypto.randomBytes(12).toString('hex');
  fs.mkdirSync(path.join(TMP, id));
  fs.writeFileSync(path.join(TMP, id, 'meta.json'), JSON.stringify({
    name,
    size,
    total,
    user: req.user.id,
    got: []
  }));
  res.json({
    id,
    chunk: CHUNK,
    total
  });
}));
const CHUNK = 4 * 1048576;
app.get('/api/upload/:id', auth, (req, res) => {
  const m = upMeta(req.params.id);
  if (!m || m.user !== req.user.id) return res.status(404).json({
    error: 'Unknown upload'
  });
  res.json({
    got: m.got,
    total: m.total
  });
});
app.put('/api/upload/:id/:i', auth, express.raw({
  type: () => true,
  limit: '5mb'
}), wrap((req, res) => {
  const m = upMeta(req.params.id),
    i = +req.params.i;
  if (!m || m.user !== req.user.id) return res.status(404).json({
    error: 'Unknown upload'
  });
  if (!Number.isInteger(i) || i < 0 || i >= m.total || !Buffer.isBuffer(req.body) || !req.body.length) throw new VErr('Bad chunk');
  const expect = i === m.total - 1 ? m.size - CHUNK * (m.total - 1) : CHUNK;
  if (req.body.length !== expect) throw new VErr('Chunk size mismatch');
  if (i === 0 && !sniff(req.body)) throw new VErr('Unsupported file type. Allowed: JPG, PNG, WebP, GIF, ICO, MP4, WebM, PDF');
  fs.writeFileSync(path.join(TMP, req.params.id, 'c' + i), req.body);
  if (!m.got.includes(i)) m.got.push(i);
  fs.writeFileSync(path.join(TMP, req.params.id, 'meta.json'), JSON.stringify(m));
  res.json({
    ok: true,
    got: m.got.length
  });
}));
app.post('/api/upload/:id/complete', auth, wrap(async (req, res) => {
  const id = req.params.id,
    m = upMeta(id);
  if (!m || m.user !== req.user.id) return res.status(404).json({
    error: 'Unknown upload'
  });
  for (let i = 0; i < m.total; i++) if (!fs.existsSync(path.join(TMP, id, 'c' + i))) throw new VErr('Upload incomplete: missing part ' + (i + 1));
  const first = fs.readFileSync(path.join(TMP, id, 'c0')),
    kind = sniff(first);
  if (!kind) throw new VErr('Unsupported file type');
  if (m.size > (await limits())[kind[2]]) {
    fs.rmSync(path.join(TMP, id), {
      recursive: true,
      force: true
    });
    throw new VErr(`Too large for a ${kind[2]} (max ${Math.round((await limits())[kind[2]] / 1048576)} MB)`);
  }
  const d = new Date(),
    dir = path.join(UP, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'));
  fs.mkdirSync(dir, {
    recursive: true
  });
  const fname = crypto.randomBytes(9).toString('hex') + '.' + kind[0],
    out = path.join(dir, fname),
    fd = fs.openSync(out, 'w');
  try {
    for (let i = 0; i < m.total; i++) fs.writeSync(fd, fs.readFileSync(path.join(TMP, id, 'c' + i)));
  } finally {
    fs.closeSync(fd);
  }
  if (fs.statSync(out).size !== m.size) {
    fs.unlinkSync(out);
    throw new VErr('File size mismatch, please retry');
  }
  fs.rmSync(path.join(TMP, id), {
    recursive: true,
    force: true
  });
  const url = `/uploads/${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${fname}`,
    base = m.name.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N} _.-]/gu, '').slice(0, 100) || 'file';
  const info = await q.run('INSERT INTO media(name,url,kind,mime,size,created_at,created_by) VALUES(?,?,?,?,?,?,?)', base + '.' + kind[0], url, kind[2], kind[1], m.size, now(), req.user.id);
  await log(req.user, 'upload', 'media', info.lastInsertRowid, base);
  res.status(201).json(await q.get('SELECT * FROM media WHERE id=?', info.lastInsertRowid));
}));
app.delete('/api/upload/:id', auth, (req, res) => {
  const m = upMeta(req.params.id);
  if (m && m.user === req.user.id) fs.rmSync(path.join(TMP, req.params.id), {
    recursive: true,
    force: true
  });
  res.json({
    ok: true
  });
});
const usageOf = async url => {
  const out = [],
    like = '%' + url + '%';
  for (const r of await q.all('SELECT id,type,data FROM items WHERE data LIKE ?', like)) {
    const d = JSON.parse(r.data);
    out.push({
      res: r.type,
      id: r.id,
      title: titleOf(r.type, d) || '#' + r.id
    });
  }
  for (const k of SETTING_KEYS) if (JSON.stringify(await getSetting(k)).includes(url)) out.push({
    res: 'settings',
    id: k,
    title: k
  });
  return out;
};
app.get('/api/media', auth, wrap(async (req, res) => {
  if (!canUpload(req.user)) return deny(res);
  const per = Math.min(100, +req.query.per || 30),
    page = Math.max(1, +req.query.page || 1),
    w = ['1=1'],
    a = [];
  if (['image', 'video', 'file'].includes(req.query.kind)) {
    w.push('kind=?');
    a.push(req.query.kind);
  }
  if (req.query.search) {
    w.push("name LIKE ? ESCAPE '\\'");
    a.push('%' + str(req.query.search, 80).replace(/[\\%_]/g, c => '\\' + c) + '%');
  }
  const total = (await q.get(`SELECT COUNT(*) n FROM media WHERE ${w.join(' AND ')}`, ...a)).n;
  const items = await Promise.all((await q.all(`SELECT * FROM media WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`, ...a, per, (page - 1) * per)).map(async m => ({
    ...m,
    used: (await usageOf(m.url)).length
  })));
  res.json({
    items,
    total,
    page,
    per
  });
}));
app.get('/api/media/:id/usage', auth, async (req, res) => {
  const m = await q.get('SELECT * FROM media WHERE id=?', +req.params.id);
  if (!m) return res.status(404).json({
    error: 'Not found'
  });
  res.json(await usageOf(m.url));
});
app.patch('/api/media/:id', auth, wrap(async (req, res) => {
  const m = await q.get('SELECT * FROM media WHERE id=?', +req.params.id);
  if (!m) return res.status(404).json({
    error: 'Not found'
  });
  const name = str(req.body.name, 120).replace(/[^\p{L}\p{N} _.-]/gu, '');
  if (!name) throw new VErr('Name required', 'name');
  await q.run('UPDATE media SET name=? WHERE id=?', name, m.id);
  await log(req.user, 'rename', 'media', m.id, name);
  res.json({
    ...m,
    name
  });
}));
app.delete('/api/media/:id', auth, wrap(async (req, res) => {
  if (req.user.role === 'editor') return deny(res);
  const m = await q.get('SELECT * FROM media WHERE id=?', +req.params.id);
  if (!m) return res.status(404).json({
    error: 'Not found'
  });
  const used = await usageOf(m.url);
  if (used.length && req.query.force !== '1') return res.status(409).json({
    error: 'This file is still used on the website',
    usage: used
  });
  await tx(async () => {
    if (used.length) {
      // detach everywhere first
      for (const r of await q.all('SELECT id,data FROM items WHERE data LIKE ?', '%' + m.url + '%')) {
        const d = JSON.parse(JSON.stringify(JSON.parse(r.data), (k, v) => v === m.url ? '' : v));
        const clean = x => Array.isArray(x) ? x.filter(i => i !== '').map(clean) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([a, b]) => [a, clean(b)])) : x;
        await q.run('UPDATE items SET data=? WHERE id=?', JSON.stringify(clean(d)), r.id);
      }
      for (const k of SETTING_KEYS) {
        const s = JSON.stringify(await getSetting(k));
        if (s.includes(m.url)) await setSetting(k, JSON.parse(s.split(JSON.stringify(m.url)).join('""')));
      }
    }
    await q.run('DELETE FROM media WHERE id=?', m.id);
  });
  if (BLOB_RE.test(m.url)) { try { await require('@vercel/blob').del(m.url); } catch (e) { console.error('blob delete failed', e.message); } }
  else if (m.url.startsWith('/uploads/seed/')) { /* bundled design file: nothing to delete */ }
  else { try { fs.unlinkSync(path.join(UP, m.url.replace(/^\/uploads\//, ''))); } catch {} }
  await log(req.user, 'delete', 'media', m.id, m.name);
  res.json({
    ok: true,
    detached: used.length
  });
}));

// ---------- overview, activity, users, backups ----------
app.get('/api/stats', auth, wrap(async (req, res) => {
  const c = async (t, s) => (await q.get(`SELECT COUNT(*) n FROM items WHERE type=?${s ? ' AND status=?' : ''}`, ...(s ? [t, s] : [t]))).n,
    recent = async (t, n = 5) => (await q.all('SELECT * FROM items WHERE type=? ORDER BY updated_at DESC LIMIT ?', t, n)).map(toApi);
  res.json({
    projects: await c('projects'),
    published: await c('projects', 'published'),
    drafts: await c('projects', 'draft'),
    videos: await c('videos'),
    images: (await q.get("SELECT COUNT(*) n FROM media WHERE kind='image'")).n,
    services: await c('services'),
    clients: await c('clients'),
    messages: await c('messages'),
    newMessages: await c('messages', 'new'),
    recentProjects: await recent('projects'),
    recentVideos: await recent('videos'),
    recentServices: await recent('services'),
    latestMessages: (await q.all("SELECT * FROM items WHERE type='messages' ORDER BY created_at DESC LIMIT 5")).map(toApi),
    changes: await q.all('SELECT * FROM activity ORDER BY id DESC LIMIT 8'),
    maintenance: (await getSetting('site')).status === 'maintenance'
  });
}));
app.get('/api/activity', auth, superOnly, async (req, res) => {
  const per = 30,
    page = Math.max(1, +req.query.page || 1);
  res.json({
    items: await q.all('SELECT * FROM activity ORDER BY id DESC LIMIT ? OFFSET ?', per, (page - 1) * per),
    total: (await q.get('SELECT COUNT(*) n FROM activity')).n,
    per,
    page
  });
});
const userOut = u => ({
  id: u.id,
  name: u.name,
  email: u.email,
  role: u.role,
  perms: JSON.parse(u.perms),
  active: !!u.active,
  last_login: u.last_login
});
app.get('/api/users', auth, superOnly, async (req, res) => res.json((await q.all('SELECT * FROM users ORDER BY id')).map(userOut)));
const cleanUser = (b, partial) => {
  const o = {};
  if (!partial || 'name' in b) {
    o.name = str(b.name, 80);
    if (!o.name) throw new VErr('Name required', 'name');
  }
  if (!partial || 'email' in b) {
    o.email = str(b.email, 200).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(o.email)) throw new VErr('Invalid email', 'email');
  }
  if (!partial || 'role' in b) {
    o.role = str(b.role, 20);
    if (!ROLES[o.role]) throw new VErr('Invalid role', 'role');
  }
  if ('perms' in b) o.perms = (Array.isArray(b.perms) ? b.perms : []).filter(p => RES[p] && p !== 'messages');
  if ('active' in b) o.active = b.active ? 1 : 0;
  if (b.password) {
    if (String(b.password).length < 10) throw new VErr('Password must be at least 10 characters', 'password');
    o.pass = hashPw(String(b.password));
  } else if (!partial) throw new VErr('Password required', 'password');
  return o;
};
app.post('/api/users', auth, superOnly, wrap(async (req, res) => {
  const o = cleanUser(req.body, false);
  if (await q.get('SELECT 1 x FROM users WHERE email=?', o.email)) throw new VErr('Email already used', 'email');
  const i = await q.run('INSERT INTO users(name,email,role,perms,pass,active,created_at) VALUES(?,?,?,?,?,1,?)', o.name, o.email, o.role, JSON.stringify(o.perms || ['projects', 'videos']), o.pass, now());
  await log(req.user, 'create', 'users', i.lastInsertRowid, o.email);
  res.status(201).json(userOut(await q.get('SELECT * FROM users WHERE id=?', i.lastInsertRowid)));
}));
app.put('/api/users/:id', auth, superOnly, wrap(async (req, res) => {
  const id = +req.params.id,
    u = await q.get('SELECT * FROM users WHERE id=?', id);
  if (!u) return res.status(404).json({
    error: 'Not found'
  });
  const o = cleanUser(req.body, true);
  if (o.email && (await q.get('SELECT 1 x FROM users WHERE email=? AND id<>?', o.email, id))) throw new VErr('Email already used', 'email');
  const nextRole = o.role || u.role,
    nextActive = 'active' in o ? o.active : u.active;
  if (u.role === 'super' && (nextRole !== 'super' || !nextActive) && (await q.get("SELECT COUNT(*) n FROM users WHERE role='super' AND active=1")).n < 2) throw new VErr('At least one active Super Admin is required');
  const m = {
    ...u,
    ...o,
    perms: JSON.stringify(o.perms ?? JSON.parse(u.perms))
  };
  await q.run('UPDATE users SET name=?,email=?,role=?,perms=?,pass=?,active=? WHERE id=?', m.name, m.email, m.role, m.perms, m.pass, m.active, id);
  if (o.pass || o.active === 0) await q.run('DELETE FROM sessions WHERE user_id=?', id);
  await log(req.user, 'update', 'users', id, m.email);
  res.json(userOut(await q.get('SELECT * FROM users WHERE id=?', id)));
}));
app.delete('/api/users/:id', auth, superOnly, wrap(async (req, res) => {
  const id = +req.params.id,
    u = await q.get('SELECT * FROM users WHERE id=?', id);
  if (!u) return res.status(404).json({
    error: 'Not found'
  });
  if (id === req.user.id) throw new VErr('You cannot delete your own account');
  if (u.role === 'super' && (await q.get("SELECT COUNT(*) n FROM users WHERE role='super' AND active=1")).n < 2) throw new VErr('At least one active Super Admin is required');
  await q.run('DELETE FROM users WHERE id=?', id);
  await log(req.user, 'delete', 'users', id, u.email);
  res.json({
    ok: true
  });
}));
// Backups are JSON snapshots kept inside the database (last 14). Works on any host, including Vercel.
const makeBackup = async by => {
  const f = 'cms-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
  const dump = { app: 'pixelelectro-cms', at: now(), items: await q.all('SELECT * FROM items'), media: await q.all('SELECT * FROM media'), settings: await q.all('SELECT * FROM settings'), users: (await q.all('SELECT id,name,email,role,perms,active,created_at FROM users')) };
  const data = JSON.stringify(dump);
  await q.run('INSERT INTO backups(name,created_at,by_user,size,data) VALUES(?,?,?,?,?)', f, now(), by ? by.email : 'system', data.length, data);
  await q.run('DELETE FROM backups WHERE id NOT IN (SELECT id FROM backups ORDER BY id DESC LIMIT 14)');
  await log(by, 'backup', 'system', null, f);
  return f;
};
app.get('/api/backups', auth, superOnly, async (req, res) => res.json((await q.all('SELECT name,size FROM backups ORDER BY id DESC')).map(x => ({ name: x.name, size: x.size }))));
app.post('/api/backups', auth, superOnly, wrap(async (req, res) => res.status(201).json({ name: await makeBackup(req.user) })));
app.get('/api/backups/:name', auth, superOnly, async (req, res) => {
  const n = req.params.name, b = /^cms-[\w-]+\.json$/.test(n) && await q.get('SELECT data FROM backups WHERE name=?', n);
  if (!b) return res.status(404).json({ error: 'Not found' });
  res.set({ 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="${n}"` }).send(b.data);
});
// daily backup on Vercel (see vercel.json "crons"); set CRON_SECRET in the project settings
app.get('/api/cron/backup', async (req, res) => {
  if (!process.env.CRON_SECRET || req.get('authorization') !== 'Bearer ' + process.env.CRON_SECRET) return res.status(401).json({ error: 'Unauthorised' });
  res.json({ ok: true, name: await makeBackup(null) });
});
app.get('/api/preview/:res/:id', auth, resCheck, async (req, res) => {
  const x = await q.get('SELECT * FROM items WHERE id=? AND type=?', +req.params.id, req.params.res);
  x ? res.json(toApi(x)) : res.status(404).json({
    error: 'Not found'
  });
});

// ---------- public API used by the website ----------
const pubItems = async t => (await q.all("SELECT * FROM items WHERE type=? AND status IN ('published','visible') ORDER BY sort,id DESC", t)).map(toApi);
app.get('/api/public/content', async (req, res) => {
  const site = await getSetting('site');
  const {
    maxImageMB,
    maxVideoMB,
    ...pubSite
  } = site;
  res.set('Cache-Control', 'no-cache');
  res.json({
    site: pubSite,
    home: await getSetting('home'),
    about: await getSetting('about'),
    texts: await getSetting('texts'),
    services: await pubItems('services'),
    projects: await pubItems('projects'),
    videos: await pubItems('videos'),
    clients: await pubItems('clients'),
    testimonials: await pubItems('testimonials'),
    faqs: await pubItems('faqs'),
    layouts: (await q.all("SELECT * FROM items WHERE type='layouts' AND status='published'")).map(lyRow),
    pages: (await pubItems('pages')).map(p => ({
      id: p.id,
      slug: p.slug,
      title: p.title,
      langs: p.langs
    }))
  });
});
app.post('/api/public/contact', wrap(async (req, res) => {
  if (req.body.website) return res.json({
    ok: true
  }); // honeypot
  if (!(await limit('contact:' + req.ip, 5, 3600e3))) return res.status(429).json({
    error: 'Too many messages. Please try again later.'
  });
  const data = await cleanItem('messages', req.body),
    t = now();
  const i = await q.run("INSERT INTO items(type,status,sort,data,q,created_at,updated_at) VALUES('messages','new',0,?,?,?,?)", JSON.stringify(data), searchText('messages', data), t, t);
  await log(null, 'message', 'messages', i.lastInsertRowid, data.name);
  res.status(201).json({
    ok: true
  });
}));


// ---------- analytics (no IP, no cookies: random per-tab session id) ----------
const devOf = ua => /ipad|tablet/i.test(ua || '') ? 'tablet' : /mobi|android|iphone/i.test(ua || '') ? 'mobile' : 'desktop';
app.post('/api/public/track', wrap(async (req, res) => {
  const b = req.body || {};
  const kind = ['view', 'project', 'click'].includes(b.k) ? b.k : null;
  if (!kind) return res.status(204).end();
  if (!(await limit('track:' + req.ip, 400, 3600e3))) return res.status(204).end();
  const ref = String(b.ref ?? '').replace(/[^\w.:-]/g, '').slice(0, 40),
    lang = b.lang === 'ar' ? 'ar' : 'en',
    sid = String(b.sid ?? '').replace(/[^a-z0-9]/gi, '').slice(0, 32),
    day = new Date().toISOString().slice(0, 10);
  if (kind !== 'view' && !ref) return res.status(204).end();
  await q.run('INSERT INTO events(day,kind,ref,lang,dev,sid) VALUES(?,?,?,?,?,?)', day, kind, ref, lang, devOf(req.headers['user-agent']), sid);
  res.status(204).end();
}));
app.get('/api/analytics', auth, wrap(async (req, res) => {
  const range = [7, 30, 90].includes(+req.query.range) ? +req.query.range : 30;
  const D = 864e5, today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z').getTime();
  const iso = t => new Date(t).toISOString().slice(0, 10);
  const from = iso(today - (range - 1) * D), pFrom = iso(today - (2 * range - 1) * D), pTo = iso(today - range * D);
  const per = await q.all("SELECT day, kind, COUNT(*) n, COUNT(DISTINCT sid) u FROM events WHERE day>=? GROUP BY day, kind", pFrom);
  const by = {};
  for (const r of per) (by[r.day] ||= {})[r.kind] = r;
  const days = [];
  for (let i = range - 1; i >= 0; i--) {
    const d = iso(today - i * D), e = by[d] || {};
    days.push({ d, views: e.view?.n || 0, visitors: e.view?.u || 0, clicks: e.click?.n || 0, projects: e.project?.n || 0 });
  }
  const tot = async (a, b2) => {
    const g = k => q.get('SELECT COUNT(*) n, COUNT(DISTINCT sid) u FROM events WHERE kind=? AND day>=? AND day<=?', k, a, b2);
    const [v, c, p] = await Promise.all([g('view'), g('click'), g('project')]);
    return { views: v.n, visitors: v.u, clicks: c.n, projects: p.n };
  };
  const [cur, prev] = await Promise.all([tot(from, iso(today)), tot(pFrom, pTo)]);
  const topRaw = await q.all("SELECT ref, COUNT(*) n FROM events WHERE kind='project' AND day>=? GROUP BY ref ORDER BY n DESC LIMIT 8", from);
  const top = [];
  for (const r of topRaw) {
    const it = /^\d+$/.test(r.ref) ? await q.get("SELECT data FROM items WHERE type='projects' AND id=?", +r.ref) : null;
    let title = null; try { title = it ? JSON.parse(it.data).title : null; } catch { }
    top.push({ ref: r.ref, n: r.n, title: title || { en: 'Project ' + r.ref, ar: 'مشروع ' + r.ref } });
  }
  const clicks = await q.all("SELECT ref, COUNT(*) n FROM events WHERE kind='click' AND day>=? GROUP BY ref ORDER BY n DESC LIMIT 10", from);
  const langs = await q.all("SELECT lang k, COUNT(*) n FROM events WHERE kind='view' AND day>=? GROUP BY lang", from);
  const devs = await q.all("SELECT dev k, COUNT(*) n FROM events WHERE kind='view' AND day>=? GROUP BY dev", from);
  q.run('DELETE FROM events WHERE day<?', iso(today - 400 * D)).catch(() => { });
  res.json({ range, days, cur, prev, top, clicks, langs, devs });
}));


// ---------- site builder (layouts) ----------
const builderPage = o => {
  const json = JSON.stringify(o.doc).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, ' ');
  const lang = ['en', 'ar'].includes(o.lang) ? o.lang : 'en';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(o.name)}</title><style>html,body{margin:0}body{font-family:Archivo,Alexandria,system-ui,sans-serif;-webkit-font-smoothing:antialiased}</style></head><body><script src="/admin/render.js"></script><script type="application/json" id="d">${json}</script><script>(function(){var d=JSON.parse(document.getElementById('d').textContent),l=(new URLSearchParams(location.search).get('lang')||'${lang}')=='ar'?'ar':'en';document.documentElement.lang=l;document.body.append(PEB.page(d,{lang:l,api:''}))})()</script></body></html>`;
};

const { cleanLayout, cleanMeta } = require('./lib/layout');
const builderOk = (req, res, next) => (req.user.role === 'super' || req.user.role === 'content') ? next() : deny(res);
const lyRow = r => { const d = JSON.parse(r.data); return { id: r.id, status: r.status, name: d.name, slug: d.slug, isHome: !!d.isHome, updated_at: r.updated_at, ...(d.doc ? { doc: d.doc } : {}) }; };
app.get('/api/builder/pages', auth, builderOk, wrap(async (req, res) => {
  res.json((await q.all("SELECT id,status,data,updated_at FROM items WHERE type='layouts' ORDER BY updated_at DESC")).map(r => { const o = lyRow(r); delete o.doc; return o; }));
}));
app.get('/api/builder/pages/:id', auth, builderOk, wrap(async (req, res) => {
  const r = await q.get("SELECT * FROM items WHERE type='layouts' AND id=?", +req.params.id); if (!r) return res.status(404).json({ error: 'Not found' }); res.json(lyRow(r));
}));
const saveLy = async (req, res, id) => {
  const meta = cleanMeta(req.body), doc = cleanLayout(req.body.doc), status = req.body.status === 'published' ? 'published' : 'draft', t = now();
  if (JSON.stringify(doc).length > 900e3) return res.status(422).json({ error: 'Page is too large' });
  const clash = await q.get("SELECT id FROM items WHERE type='layouts' AND id<>? AND json_extract(data,'$.slug')=?", id || 0, meta.slug);
  if (clash) return res.status(422).json({ error: 'This page address is already used', field: 'slug' });
  const data = JSON.stringify({ ...meta, doc });
  if (meta.isHome && status === 'published') for (const r of await q.all("SELECT id,data FROM items WHERE type='layouts' AND id<>?", id || 0)) { const d = JSON.parse(r.data); if (d.isHome) { d.isHome = false; await q.run('UPDATE items SET data=? WHERE id=?', JSON.stringify(d), r.id); } }
  if (id) { await q.run('UPDATE items SET status=?,data=?,q=?,updated_at=? WHERE id=?', status, data, meta.name, t, id); await log(req.user, 'update', 'layouts', id, meta.name); return res.json({ id, status, ...meta, updated_at: t }); }
  const i = await q.run("INSERT INTO items(type,status,sort,data,q,created_at,updated_at) VALUES('layouts',?,0,?,?,?,?)", status, data, meta.name, t, t);
  await log(req.user, 'create', 'layouts', i.lastInsertRowid, meta.name); res.status(201).json({ id: Number(i.lastInsertRowid), status, ...meta, updated_at: t });
};
app.post('/api/builder/pages', auth, builderOk, wrap((req, res) => saveLy(req, res, 0)));
app.put('/api/builder/pages/:id', auth, builderOk, wrap(async (req, res) => { if (!(await q.get("SELECT id FROM items WHERE type='layouts' AND id=?", +req.params.id))) return res.status(404).json({ error: 'Not found' }); return saveLy(req, res, +req.params.id); }));
app.delete('/api/builder/pages/:id', auth, builderOk, wrap(async (req, res) => { await q.run("DELETE FROM items WHERE type='layouts' AND id=?", +req.params.id); await log(req.user, 'delete', 'layouts', +req.params.id, ''); res.json({ ok: true }); }));
app.get('/api/public/layout/:slug', wrap(async (req, res) => {
  const r = await q.get("SELECT * FROM items WHERE type='layouts' AND status='published' AND json_extract(data,'$.slug')=?", String(req.params.slug).slice(0, 60)); if (!r) return res.status(404).json({ error: 'Not found' }); res.json(lyRow(r));
}));
app.get('/s/:slug', wrap(async (req, res) => {
  const r = await q.get("SELECT * FROM items WHERE type='layouts' AND json_extract(data,'$.slug')=?", String(req.params.slug).slice(0, 60));
  if (!r || (r.status !== 'published' && !(await isAdmin(req)))) return res.status(404).type('text').send('Not found');
  const o = lyRow(r); res.type('html').send(builderPage(o));
}));

// ---------- pages, site, dashboard static ----------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
})[c]);
const isAdmin = async req => !!(await sessionUser(req));
const maintenancePage = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>PixelElectro</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:linear-gradient(135deg,#0a86c2,#474b9f);color:#fff;font:600 1.4rem system-ui;text-align:center;padding:24px"><div>PixelElectro<br><small style="font-weight:400;opacity:.85">We'll be back shortly. · سنعود قريبًا</small></div>`;
app.use(async (req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/admin') || req.path.startsWith('/uploads')) return next();
  if ((await getSetting('site')).status === 'maintenance' && !(await isAdmin(req))) return res.status(503).type('html').send(maintenancePage);
  next();
});
app.get('/p/:slug', wrap(async (req, res) => {
  const row = await q.get("SELECT * FROM items WHERE type='pages' AND json_extract(data,'$.slug')=?", req.params.slug);
  if (!row) return res.status(404).send('Not found');
  if (row.status !== 'published' && !(req.query.preview && (await isAdmin(req)))) return res.status(404).send('Not found');
  const p = toApi(row),
    L = req.query.lang === 'ar' || !req.query.lang && false ? 'ar' : 'en',
    site = await getSetting('site'),
    pick = o => o && (o[L] || o.en || o.ar) || '';
  const secs = (p.sections || []).filter(s => s.visible !== false).map(s => s.type === 'heading' ? `<h2>${esc(pick(s.text))}</h2>` : s.type === 'text' ? `<p>${esc(pick(s.text)).replace(/\n/g, '<br>')}</p>` : s.type === 'image' && s.media ? `<img src="${esc(s.media)}" alt="${esc(pick(s.text))}" loading="lazy">` : s.type === 'video' && s.media ? `<video src="${esc(s.media)}" controls preload="none" playsinline></video>` : s.type === 'button' ? `<a class="btn" href="${esc(s.link || '#')}">${esc(pick(s.text))}</a>` : '').join('\n');
  res.set('Content-Security-Policy', "default-src 'self'; img-src 'self' data: https:; media-src 'self' https:; style-src 'self' 'unsafe-inline'; font-src 'self'").type('html').send(`<!doctype html><html lang="${L}" dir="${L === 'ar' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(pick(p.title))} · ${esc(site.company || 'PixelElectro')}</title><meta name="description" content="${esc(pick(p.desc))}">
<style>@font-face{font-family:Archivo;src:url(/fonts/archivo-latin-wdth-normal.woff2);font-weight:100 900}@font-face{font-family:Alexandria;src:url(/admin/fonts/alexandria-arabic-wght-normal.woff2);font-weight:100 900}
:root{color-scheme:dark}body{margin:0;background:#070b1c;color:#eef4ff;font:400 1.1rem/1.8 Archivo,Alexandria,system-ui,sans-serif}header{display:flex;justify-content:space-between;align-items:center;padding:20px max(20px,5vw)}header a{color:#eef4ff;text-decoration:none;font-weight:700}
main{max-width:860px;margin:0 auto;padding:40px max(20px,5vw) 120px;display:grid;gap:26px}h1{font-size:clamp(2.2rem,6vw,4rem);line-height:1.1;margin:0}h2{margin:18px 0 0;font-size:1.8rem}p{margin:0;color:#b9c6e3}img,video{max-width:100%;border-radius:18px;display:block}.btn{justify-self:start;background:linear-gradient(135deg,#0a86c2,#474b9f);color:#fff;padding:14px 28px;border-radius:99px;text-decoration:none;font-weight:700}</style></head><body>
<header><a href="${esc(SITE_URL)}">← ${esc(site.company || 'PixelElectro')}</a><a href="?lang=${L === 'ar' ? 'en' : 'ar'}${req.query.preview ? '&preview=1' : ''}">${L === 'ar' ? 'English' : 'العربية'}</a></header>
<main><h1>${esc(pick(p.title))}</h1>${p.desc && pick(p.desc) ? `<p>${esc(pick(p.desc))}</p>` : ''}${p.image ? `<img src="${esc(p.image)}" alt="">` : ''}${secs}</main></body></html>`);
}));
app.use('/uploads', express.static(path.join(PUB, 'uploads'), { maxAge: '30d', index: false, dotfiles: 'deny' }));
app.use('/uploads', express.static(UP, {
  maxAge: '30d',
  immutable: true,
  index: false,
  dotfiles: 'deny',
  setHeaders: r => r.set('Content-Security-Policy', "sandbox; default-src 'none'")
}));
app.use('/admin', express.static(path.join(PUB, 'admin'), {
  index: 'index.html',
  maxAge: 0
}));
if (fs.existsSync(path.join(ROOT, 'site', 'index.html'))) app.use(express.static(path.join(ROOT, 'site'), {
  index: 'index.html',
  maxAge: '1h'
}));else app.get('/', (req, res) => res.redirect('/admin/'));
app.use('/api', (req, res) => res.status(404).json({
  error: 'Not found'
}));
app.use((err, req, res, next) => {
  if (err instanceof VErr) return res.status(err.status).json({
    error: err.message,
    field: err.field
  });
  if (err.type === 'entity.parse.failed') return res.status(400).json({
    error: 'Invalid JSON'
  });
  if (err.type === 'entity.too.large') return res.status(413).json({
    error: 'Request too large'
  });
  console.error(err);
  res.status(500).json({
    error: 'Server error'
  });
});

// ---------- boot ----------
async function bootstrap() {
  if (!(await q.get('SELECT 1 x FROM users LIMIT 1'))) {
    if (ON_VERCEL && !process.env.PE_ADMIN_PASSWORD) throw new Error('Set PE_ADMIN_EMAIL and PE_ADMIN_PASSWORD in the Vercel project settings, then redeploy.');
    const email = (process.env.PE_ADMIN_EMAIL || 'admin@pixelelectro.com').toLowerCase(),
      pw = process.env.PE_ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
    if (process.env.PE_ADMIN_PASSWORD && pw.length < 10) throw new Error('PE_ADMIN_PASSWORD must be at least 10 characters.');
    await q.run("INSERT INTO users(name,email,role,perms,pass,created_at) VALUES('Super Admin',?,'super','[]',?,?)", email, hashPw(pw), now());
    if (!process.env.PE_ADMIN_PASSWORD) {
      try { fs.writeFileSync(path.join(DATA, 'first-login.txt'), `Email: ${email}\nPassword: ${pw}\n(Change it from the dashboard; this file is deleted automatically after that.)\n`); } catch { }
      console.log(`\n  First login → ${email} / ${pw}\n`);
    }
  }
  if (!BLOB) for (const d of fs.existsSync(TMP) ? fs.readdirSync(TMP) : []) {
    const p = path.join(TMP, d);
    if (Date.now() - fs.statSync(p).mtimeMs > 24 * 3600e3) fs.rmSync(p, { recursive: true, force: true });
  }
}
readyP = (async () => {
  await init(); await bootstrap();
  if (!process.env.PE_NO_SEED) { try { if (await require('./seed').seed()) console.log('  Loaded the current website content into the dashboard.'); } catch (e) { console.error('seed failed:', e.message); } }
})();
readyP.catch(e => console.error('boot failed:', e.message));
if (require.main === module) {
  const port = +process.env.PORT || 3000;
  readyP.then(() => {
    const s = app.listen(port, () => console.log(`PixelElectro CMS → http://localhost:${port}  (dashboard: /admin)`));
    s.requestTimeout = 0;
    setInterval(() => makeBackup(null).catch(e => console.error('backup failed', e.message)), 24 * 3600e3).unref();
    makeBackup(null).catch(() => { });
  }, () => process.exit(1));
}
module.exports = {
  app,
  makeBackup
};