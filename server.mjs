import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

try { process.loadEnvFile(); } catch {}

const TOKEN = process.env.NOTION_TOKEN;
const DB_ID = process.env.NOTION_DB;
const PORT = process.env.PORT || 3000;
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
let ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';
const ENV_FILE = fileURLToPath(new URL('./.env', import.meta.url));

const HERE = path.dirname(fileURLToPath(import.meta.url));

function firstExisting(...candidates) {
  for (const c of candidates) {
    try {
      if (existsSync(c)) return c;
    } catch {}
  }
  return candidates[0];
}

const HTML_FILE = firstExisting(
  path.join(HERE, 'peserta.html'),
  path.join(HERE, '..', 'peserta.html'),
  path.join(process.cwd(), 'peserta.html'),
  path.join(process.cwd(), '..', 'peserta.html'),
);
const INDEX_FILE = firstExisting(
  path.join(HERE, 'index.html'),
  path.join(HERE, '..', 'index.html'),
  path.join(process.cwd(), 'index.html'),
  path.join(process.cwd(), '..', 'index.html'),
);
const LOGIN_FILE = firstExisting(
  path.join(HERE, 'login.html'),
  path.join(HERE, '..', 'login.html'),
  path.join(process.cwd(), 'login.html'),
  path.join(process.cwd(), '..', 'login.html'),
);

const ASSET_ROOTS = [
  path.join(HERE, 'asset'),
  path.join(HERE, '..', 'asset'),
  path.join(process.cwd(), 'asset'),
  path.join(process.cwd(), '..', 'asset'),
];
function assetPath(urlPath) {
  const rel = urlPath.replace(/^\/asset\//, '');
  for (const root of ASSET_ROOTS) {
    const p = path.join(root, rel);
    try {
      if (existsSync(p)) return p;
    } catch {}
  }
  return path.join(ASSET_ROOTS[0], rel);
}

if (!TOKEN || !DB_ID) {
  console.error('Set NOTION_TOKEN dan NOTION_DB dulu, contoh:');
  console.error('  $env:NOTION_TOKEN="..."');
  console.error('  $env:NOTION_DB="3b6aea36-2dc9-81ae-bd98-f259dfb0020a"');
  process.exit(1);
}

let SESSION_SECRET = process.env.SESSION_SECRET || `peka-${ADMIN_PASS}-${TOKEN}`;
function SESSION_SECRET_REFRESH() {
  SESSION_SECRET = process.env.SESSION_SECRET || `peka-${ADMIN_PASS}-${TOKEN}`;
}
const SESSION_COOKIE = 'peka_session';

function hashPass(p) {
  return createHash('sha256').update(String(p)).digest('hex');
}

function getSessionToken(req) {
  const cookie = req.headers.cookie || '';
  const m = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
  return m ? m[1] : null;
}

function signToken(user) {
  const payload = Buffer.from(JSON.stringify({ u: user, exp: Date.now() + 24 * 3600 * 1000 })).toString('base64url');
  const sig = createHash('sha256').update(`${payload}.${SESSION_SECRET}`).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  if (!token) return null;
  try {
    const [payload, sig] = token.split('.');
    const expected = createHash('sha256').update(`${payload}.${SESSION_SECRET}`).digest('base64url');
    if (sig !== expected) return null;
    const d = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!d.exp || d.exp < Date.now()) return null;
    return d;
  } catch {
    return null;
  }
}

function isAuthed(req) {
  return !!verifyToken(getSessionToken(req));
}

async function notion(path, { method = 'GET', body } = {}) {
  const res = await fetch(`https://api.notion.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Notion-Version': '2022-06-28',
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { msg = await res.text(); } catch {}
    throw new Error(msg);
  }
  return res.status === 204 ? null : res.json();
}

async function getAllPages() {
  const out = [];
  let cursor;
  do {
    const r = await notion(`/databases/${DB_ID}/query`, {
      method: 'POST',
      body: { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) },
    });
    out.push(...r.results);
    cursor = r.has_more ? r.next_cursor : null;
  } while (cursor);
  return out;
}

const val = (props, name) => {
  const p = props[name];
  if (!p) return null;
  if (p.type === 'number') return p.number;
  if (p.type === 'checkbox') return p.checkbox;
  if (p.type === 'title' || p.type === 'rich_text') return p[p.type].map(t => t.plain_text).join('');
  return null;
};

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // tanpa 0,O,1,I biar mudah dibaca

function ticketCode(pageId, no) {
  const hash = createHash('sha256').update(pageId).digest('hex');
  let out = '';
  for (let i = 0; i < 9; i++) out += ALPHABET[parseInt(hash.slice(i * 2, i * 2 + 2), 16) % ALPHABET.length];
  const n = String(Number(no) || 0).padStart(4, '0');
  return `PEKA-${n}-${out.slice(0, 3)}-${out.slice(3, 6)}-${out.slice(6, 9)}`;
}

async function ensureTicketCode(page) {
  const stored = val(page.properties, 'Kode Tiket');
  if (stored) return stored;
  const code = ticketCode(page.id, val(page.properties, 'No'));
  await notion(`/pages/${page.id}`, {
    method: 'PATCH',
    body: { properties: { 'Kode Tiket': { rich_text: [{ text: { content: code } }] } } },
  });
  return code;
}

const parsePage = (page, kode) => ({
  pageId: page.id,
  no: val(page.properties, 'No'),
  nama: val(page.properties, 'Nama'),
  desa: val(page.properties, 'Desa / Wilayah'),
  nominasi: val(page.properties, 'Nominasi (kg)'),
  checked: !!val(page.properties, 'Check In'),
  kode,
});

const sortByNo = rows => rows.sort((a, b) => (Number(a.no) || 0) - (Number(b.no) || 0));

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function propsOf({ no, nama, desa, nominasi, kode }) {
  return {
    No: { number: no },
    Nama: { title: [{ text: { content: String(nama) } }] },
    'Desa / Wilayah': { rich_text: [{ text: { content: String(desa) } }] },
    'Nominasi (kg)': nominasi == null ? { number: null } : { number: Number(nominasi) },
    'Kode Tiket': { rich_text: [{ text: { content: String(kode || '') } }] },
  };
}
async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}

async function findPageByNo(no) {
  const pages = await getAllPages();
  return pages.find(p => parsePage(p).no === Number(no));
}

export default async function handler(req, res) {
  try {
    const u = new URL(req.url, `http://${req.headers.host}`);

    if (u.pathname === '/api/login' && req.method === 'POST') {
      const body = await readBody(req);
      if (String(body.username||'') === ADMIN_USER && hashPass(body.password) === hashPass(ADMIN_PASS)) {
        const token = signToken(ADMIN_USER);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Set-Cookie': `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; Max-Age=86400; SameSite=Lax`,
        });
        return res.end(JSON.stringify({ ok: true }));
      }
      return json(res, 401, { error: 'username atau password salah' });
    }

    if (u.pathname === '/api/logout' && req.method === 'POST') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; Path=/; Max-Age=0`,
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    if (u.pathname === '/api/password' && req.method === 'POST') {
      if (!isAuthed(req)) return json(res, 401, { error: 'unauthorized' });
      const body = await readBody(req);
      if (hashPass(body.oldPassword) !== hashPass(ADMIN_PASS)) return json(res, 400, { error: 'password lama salah' });
      const np = String(body.newPassword || '');
      if (np.length < 6) return json(res, 400, { error: 'password baru minimal 6 karakter' });
      if (process.env.VERCEL) {
        ADMIN_PASS = np;
        SESSION_SECRET_REFRESH();
        return json(res, 200, { ok: true, note: 'tersimpan sementara di memori' });
      }
      try {
        let env = await readFile(ENV_FILE, 'utf8');
        const re = /^ADMIN_PASS=.*$/m;
        env = re.test(env) ? env.replace(re, `ADMIN_PASS=${np}`) : `${env}\nADMIN_PASS=${np}`;
        await writeFile(ENV_FILE, env, 'utf8');
      } catch {
        return json(res, 500, { error: 'gagal menyimpan password' });
      }
      ADMIN_PASS = np;
      SESSION_SECRET_REFRESH();
      return json(res, 200, { ok: true });
    }

    if (u.pathname === '/api/peserta' && req.method === 'GET') {
      const pages = await getAllPages();
      const out = [];
      for (const p of pages) {
        const kode = await ensureTicketCode(p);
        out.push(parsePage(p, kode));
      }
      return json(res, 200, sortByNo(out));
    }

    if (u.pathname === '/api/tiket' && req.method === 'GET') {
      const code = String(u.searchParams.get('kode') || '').trim().toUpperCase();
      if (!code) return json(res, 400, { error: 'kode kosong' });
      const pages = await getAllPages();
      for (const p of pages) {
        const stored = val(p.properties, 'Kode Tiket');
        if (stored && stored.trim().toUpperCase() === code) {
          return json(res, 200, parsePage(p, stored));
        }
      }
      return json(res, 404, { error: 'kode tidak ditemukan' });
    }

    // Semua API yang mengubah data wajib login admin
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE' || (req.method === 'PATCH' && u.pathname.includes('/checkin'))) {
      if (!isAuthed(req)) return json(res, 401, { error: 'unauthorized' });
    }

    if (u.pathname === '/api/peserta' && req.method === 'POST') {
      const body = await readBody(req);
      const created = await notion('/pages', {
        method: 'POST',
        body: {
          parent: { type: 'database_id', database_id: DB_ID },
          properties: propsOf({ ...body, kode: '' }),
        },
      });
      const kode = ticketCode(created.id, body.no);
      await notion(`/pages/${created.id}`, {
        method: 'PATCH',
        body: { properties: { 'Kode Tiket': { rich_text: [{ text: { content: kode } }] } } },
      });
      return json(res, 201, { pageId: created.id, no: body.no, nama: body.nama, desa: body.desa, nominasi: body.nominasi, kode });
    }

    if (u.pathname === '/api/peserta' && req.method === 'PUT') {
      const body = await readBody(req);
      const hit = await findPageByNo(body.no);
      if (!hit) return json(res, 404, { error: 'not found' });
      await notion(`/pages/${hit.id}`, { method: 'PATCH', body: { properties: propsOf(body) } });
      return json(res, 200, { ok: true });
    }

    if (u.pathname.startsWith('/api/peserta/') && u.pathname.endsWith('/checkin') && req.method === 'PATCH') {
      const no = u.pathname.split('/')[3];
      const body = await readBody(req);
      const hit = await findPageByNo(no);
      if (!hit) return json(res, 404, { error: 'not found' });
      await notion(`/pages/${hit.id}`, {
        method: 'PATCH',
        body: { properties: { 'Check In': { checkbox: !!body.checked } } },
      });
      return json(res, 200, { ok: true, checked: !!body.checked });
    }

    if (u.pathname === '/api/peserta' && req.method === 'DELETE') {
      const no = u.searchParams.get('no');
      if (no === null) {
        const pages = await getAllPages();
        for (const p of pages) {
          await notion(`/pages/${p.id}`, { method: 'PATCH', body: { archived: true } });
        }
        return json(res, 200, { ok: true, deleted: pages.length });
      }
      const hit = await findPageByNo(no);
      if (!hit) return json(res, 404, { error: 'not found' });
      await notion(`/pages/${hit.id}`, { method: 'PATCH', body: { archived: true } });
      return json(res, 200, { ok: true });
    }

    if (u.pathname.startsWith('/asset/')) {
      const file = assetPath(u.pathname);
      const ext = file.split('.').pop().toLowerCase();
      const mime = {
        jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
        gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon',
      }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime });
      return res.end(await readFile(file));
    }

    if (u.pathname === '/') {
      const html = await readFile(INDEX_FILE);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    if (u.pathname === '/admin' || u.pathname === '/peserta.html') {
      if (!isAuthed(req)) {
        res.writeHead(302, { Location: '/login' });
        return res.end();
      }
      const html = await readFile(HTML_FILE);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    if (u.pathname === '/login') {
      const html = await readFile(LOGIN_FILE);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    return json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    return json(res, 500, { error: String((e && e.message) || e) });
  }
}

if (!process.env.VERCEL) {
  http.createServer(handler).listen(PORT, () => console.log(`Server jalan di http://localhost:${PORT}`));
}
