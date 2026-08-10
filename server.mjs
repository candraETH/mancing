import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

try { process.loadEnvFile(); } catch {}

const TOKEN = process.env.NOTION_TOKEN;
const DB_ID = process.env.NOTION_DB;
const PORT = process.env.PORT || 3000;
const HTML_FILE = fileURLToPath(new URL('./peserta.html', import.meta.url));

if (!TOKEN || !DB_ID) {
  console.error('Set NOTION_TOKEN dan NOTION_DB dulu, contoh:');
  console.error('  $env:NOTION_TOKEN="..."');
  console.error('  $env:NOTION_DB="3b6aea36-2dc9-81ae-bd98-f259dfb0020a"');
  process.exit(1);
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
  if (p.type === 'title' || p.type === 'rich_text') return p[p.type].map(t => t.plain_text).join('');
  return null;
};

const parsePage = page => ({
  pageId: page.id,
  no: val(page.properties, 'No'),
  nama: val(page.properties, 'Nama'),
  desa: val(page.properties, 'Desa / Wilayah'),
  nominasi: val(page.properties, 'Nominasi (kg)'),
});

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function propsOf({ no, nama, desa, nominasi }) {
  return {
    No: { number: no },
    Nama: { title: [{ text: { content: String(nama) } }] },
    'Desa / Wilayah': { rich_text: [{ text: { content: String(desa) } }] },
    'Nominasi (kg)': nominasi == null ? { number: null } : { number: Number(nominasi) },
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

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, `http://${req.headers.host}`);

    if (u.pathname === '/api/peserta' && req.method === 'GET') {
      const pages = await getAllPages();
      return json(res, 200, pages.map(parsePage));
    }

    if (u.pathname === '/api/peserta' && req.method === 'POST') {
      const body = await readBody(req);
      const created = await notion('/pages', {
        method: 'POST',
        body: { parent: { type: 'database_id', database_id: DB_ID }, properties: propsOf(body) },
      });
      return json(res, 201, { pageId: created.id, no: body.no, nama: body.nama, desa: body.desa, nominasi: body.nominasi });
    }

    if (u.pathname === '/api/peserta' && req.method === 'PUT') {
      const body = await readBody(req);
      const hit = await findPageByNo(body.no);
      if (!hit) return json(res, 404, { error: 'not found' });
      await notion(`/pages/${hit.id}`, { method: 'PATCH', body: { properties: propsOf(body) } });
      return json(res, 200, { ok: true });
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
      const file = fileURLToPath(new URL(`.${u.pathname}`, import.meta.url));
      const ext = file.split('.').pop().toLowerCase();
      const mime = {
        jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
        gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon',
      }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime });
      return res.end(await readFile(file));
    }

    if (u.pathname === '/' || u.pathname === '/peserta.html') {
      const html = await readFile(HTML_FILE);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    return json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    return json(res, 500, { error: String((e && e.message) || e) });
  }
});

server.listen(PORT, () => console.log(`Server jalan di http://localhost:${PORT}`));
