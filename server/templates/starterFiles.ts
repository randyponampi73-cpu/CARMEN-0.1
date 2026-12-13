/**
 * Local starter template file bundles verified to run in Carmen's preview & sandbox
 * (`server/runtime/preview.ts` and `server/runtime/backendRuntime.ts`) with zero runtime GitHub fetches.
 */

export const REACT_VITE_TS_FILES: Record<string, string> = {
  'index.html': `<!doctype html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>React + Vite + TypeScript</title>
</head>
<body class="bg-neutral-950 text-neutral-100 antialiased">
  <div id="root"></div>
  <script type="module" src="/src/main.tsx"></script>
</body>
</html>
`,
  'src/main.tsx': `import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
`,
  'src/index.css': `@import "tailwindcss";
`,
  'src/App.tsx': `import { useState } from 'react';
import { Layers, Plus, RotateCcw } from 'lucide-react';

interface FeatureItem {
  id: number;
  title: string;
  done: boolean;
}

const INITIAL_ITEMS: FeatureItem[] = [
  { id: 1, title: 'Siapkan komponen React modular', done: true },
  { id: 2, title: 'Sesuaikan tata letak Tailwind CSS', done: false },
  { id: 3, title: 'Hubungkan ke endpoint ./api/* bila perlu', done: false },
];

export default function App() {
  const [items, setItems] = useState<FeatureItem[]>(INITIAL_ITEMS);
  const [draft, setDraft] = useState('');

  function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    const clean = draft.trim();
    if (!clean) return;
    setItems((prev) => [...prev, { id: Date.now(), title: clean, done: false }]);
    setDraft('');
  }

  function toggleItem(id: number) {
    setItems((prev) => prev.map((item) => (item.id === id ? { ...item, done: !item.done } : item)));
  }

  return (
    <main className="min-h-screen bg-neutral-950 text-neutral-100 px-6 py-12">
      <div className="mx-auto max-w-2xl space-y-6">
        <header className="flex items-center justify-between border-b border-neutral-800 pb-4">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-rose-600/20 text-rose-400">
              <Layers className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-xl font-semibold tracking-tight">React + Vite + TypeScript</h1>
              <p className="text-xs text-neutral-400">Starter lokal siap pratinjau di CARMEN</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setItems(INITIAL_ITEMS)}
            className="inline-flex items-center gap-1.5 rounded-md border border-neutral-800 px-3 py-1.5 text-xs text-neutral-300 hover:border-neutral-600"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Reset
          </button>
        </header>

        <form onSubmit={handleAdd} className="flex gap-2">
          <input
            type="text"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Tambah item baru..."
            className="flex-1 rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2 text-sm text-neutral-100 placeholder:text-neutral-500 focus:border-rose-500 focus:outline-none"
          />
          <button
            type="submit"
            className="inline-flex items-center gap-1.5 rounded-md bg-rose-600 px-4 py-2 text-sm font-medium text-white hover:bg-rose-500"
          >
            <Plus className="h-4 w-4" />
            Tambah
          </button>
        </form>

        <ul className="divide-y divide-neutral-800 rounded-lg border border-neutral-800 bg-neutral-900/60">
          {items.map((item) => (
            <li key={item.id} className="flex items-center justify-between px-4 py-3 text-sm">
              <label className="flex items-center gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={item.done}
                  onChange={() => toggleItem(item.id)}
                  className="h-4 w-4 accent-rose-600"
                />
                <span className={item.done ? 'line-through text-neutral-500' : 'text-neutral-100'}>
                  {item.title}
                </span>
              </label>
            </li>
          ))}
        </ul>
      </div>
    </main>
  );
}
`,
  'vite.config.ts': `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
});
`,
  'tsconfig.json': JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        jsx: 'react-jsx',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ['src'],
    },
    null,
    2
  ),
  'package.json': JSON.stringify(
    {
      name: 'carmen-react-vite-ts',
      version: '1.0.0',
      private: true,
      type: 'module',
      scripts: {
        dev: 'vite',
        build: 'vite build',
        preview: 'vite preview',
      },
      dependencies: {
        react: '^19.0.1',
        'react-dom': '^19.0.1',
        'lucide-react': '^0.546.0',
      },
      devDependencies: {
        '@tailwindcss/vite': '^4.3.3',
        '@vitejs/plugin-react': '^6.1.1',
        tailwindcss: '^4.3.3',
        typescript: '^6.0.3',
        vite: '^8.3.0',
      },
    },
    null,
    2
  ),
};

export const STATIC_HTML_FILES: Record<string, string> = {
  'index.html': `<!doctype html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Halaman Web Statis — CARMEN</title>
  <link rel="stylesheet" href="./styles.css" />
</head>
<body>
  <header class="site-header">
    <div class="container header-inner">
      <strong class="brand">Studio Web</strong>
      <nav aria-label="Navigasi utama" class="nav-links">
        <a href="#fitur">Fitur</a>
        <a href="#ringkasan">Ringkasan</a>
        <a href="#kontak">Kontak</a>
      </nav>
    </div>
  </header>

  <main class="container">
    <section class="hero">
      <p class="eyebrow">HTML · CSS · JavaScript Statis</p>
      <h1>Bangun halaman web cepat tanpa framework berat</h1>
      <p class="lead">
        Template statis murni yang langsung berjalan di pratinjau CARMEN tanpa proses instalasi paket.
      </p>
      <div class="actions">
        <button type="button" id="cta-btn" class="btn-primary">Coba Interaksi</button>
        <span id="cta-status" class="status-text" role="status" aria-live="polite"></span>
      </div>
    </section>

    <section id="fitur" class="grid">
      <article class="card">
        <h2>Ringan &amp; Cepat</h2>
        <p>Nol dependensi eksternal sehingga waktu muat instan di desktop maupun seluler.</p>
      </article>
      <article class="card">
        <h2>Responsif</h2>
        <p>Tata letak CSS Grid dan variabel tema yang mudah dikustomisasi sesuai merek.</p>
      </article>
      <article class="card" id="ringkasan">
        <h2>Siap Ekspor</h2>
        <p>File statis bersih yang dapat langsung di-deploy ke layanan hosting statis mana pun.</p>
      </article>
    </section>

    <section id="kontak" class="contact-card">
      <h2>Kirim Pesan Singkat</h2>
      <form id="contact-form" class="contact-form">
        <label>
          <span>Nama</span>
          <input id="contact-name" type="text" required maxlength="80" placeholder="Nama Anda" />
        </label>
        <label>
          <span>Pesan</span>
          <textarea id="contact-msg" rows="3" required maxlength="400" placeholder="Tulis pesan..."></textarea>
        </label>
        <button type="submit" class="btn-primary">Kirim</button>
        <p id="form-feedback" class="status-text" role="status" aria-live="polite"></p>
      </form>
    </section>
  </main>

  <script src="./app.js" defer></script>
</body>
</html>
`,
  'styles.css': `:root {
  --bg: #0e0f11;
  --surface: #15171b;
  --border: #262930;
  --text: #eceef2;
  --muted: #9aa0aa;
  --accent: #c8324b;
}

* {
  box-sizing: border-box;
  margin: 0;
  padding: 0;
}

body {
  font-family: system-ui, -apple-system, sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.6;
}

.container {
  max-width: 960px;
  margin: 0 auto;
  padding: 0 20px;
}

.site-header {
  border-bottom: 1px solid var(--border);
  background: rgba(14, 15, 17, 0.9);
  position: sticky;
  top: 0;
}

.header-inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 58px;
}

.brand {
  font-size: 16px;
}

.nav-links {
  display: flex;
  gap: 18px;
}

.nav-links a {
  color: var(--muted);
  text-decoration: none;
  font-size: 14px;
}

.nav-links a:hover {
  color: var(--text);
}

.hero {
  padding: 56px 0 36px;
}

.eyebrow {
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--accent);
  margin-bottom: 10px;
}

.hero h1 {
  font-size: clamp(26px, 4vw, 40px);
  line-height: 1.2;
  max-width: 22ch;
}

.lead {
  color: var(--muted);
  margin-top: 12px;
  max-width: 56ch;
}

.actions {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-top: 22px;
  flex-wrap: wrap;
}

.btn-primary {
  background: var(--accent);
  color: #fff;
  border: none;
  border-radius: 8px;
  padding: 10px 18px;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
}

.status-text {
  font-size: 13px;
  color: var(--muted);
}

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 16px;
  margin-bottom: 32px;
}

.card,
.contact-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 20px;
}

.card h2,
.contact-card h2 {
  font-size: 16px;
  margin-bottom: 8px;
}

.card p {
  color: var(--muted);
  font-size: 14px;
}

.contact-card {
  margin-bottom: 48px;
}

.contact-form {
  display: grid;
  gap: 12px;
  margin-top: 12px;
}

.contact-form label {
  display: grid;
  gap: 6px;
  font-size: 13px;
  color: var(--muted);
}

.contact-form input,
.contact-form textarea {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 8px 10px;
  color: var(--text);
  font: inherit;
}
`,
  'app.js': `let clicks = 0;

const ctaBtn = document.getElementById('cta-btn');
const ctaStatus = document.getElementById('cta-status');
if (ctaBtn && ctaStatus) {
  ctaBtn.addEventListener('click', () => {
    clicks += 1;
    ctaStatus.textContent = 'Tombol diklik ' + clicks + ' kali.';
  });
}

const form = document.getElementById('contact-form');
const nameInput = document.getElementById('contact-name');
const msgInput = document.getElementById('contact-msg');
const feedback = document.getElementById('form-feedback');

if (form && nameInput && msgInput && feedback) {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = nameInput.value.trim();
    const message = msgInput.value.trim();
    if (!name || !message) {
      feedback.textContent = 'Mohon isi nama dan pesan terlebih dahulu.';
      return;
    }
    feedback.textContent = 'Terima kasih, ' + name + '. Pesan Anda dicatat secara lokal.';
    form.reset();
  });
}
`,
};

export const VANILLA_VITE_TS_FILES: Record<string, string> = {
  'index.html': `<!doctype html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Vanilla TypeScript + Vite</title>
</head>
<body>
  <div id="app"></div>
  <script type="module" src="/src/main.ts"></script>
</body>
</html>
`,
  'src/style.css': `:root {
  --bg: #0e0f11;
  --surface: #15171b;
  --border: #262930;
  --text: #eceef2;
  --muted: #9aa0aa;
  --accent: #c8324b;
}

* {
  box-sizing: border-box;
  margin: 0;
  padding: 0;
}

body {
  font-family: system-ui, -apple-system, sans-serif;
  background: var(--bg);
  color: var(--text);
  padding: 32px 20px;
}

.panel {
  max-width: 560px;
  margin: 0 auto;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 24px;
}

.panel h1 {
  font-size: 20px;
  margin-bottom: 8px;
}

.panel p {
  font-size: 14px;
  color: var(--muted);
  margin-bottom: 18px;
}

.counter-row {
  display: flex;
  align-items: center;
  gap: 12px;
}

button {
  background: var(--accent);
  color: #fff;
  border: none;
  border-radius: 6px;
  padding: 8px 16px;
  font-size: 14px;
  cursor: pointer;
}
`,
  'src/main.ts': `import './style.css';

interface AppState {
  count: number;
}

const state: AppState = { count: 0 };

function render(root: HTMLElement): void {
  root.replaceChildren();

  const panel = document.createElement('section');
  panel.className = 'panel';

  const heading = document.createElement('h1');
  heading.textContent = 'Vanilla TypeScript + Vite';

  const subtitle = document.createElement('p');
  subtitle.textContent = 'Starter TypeScript murni tanpa framework UI, siap dikembangkan di CARMEN.';

  const row = document.createElement('div');
  row.className = 'counter-row';

  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Tambah Hitungan';

  const output = document.createElement('span');
  output.textContent = \`Hitungan: \${state.count}\`;

  button.addEventListener('click', () => {
    state.count += 1;
    output.textContent = \`Hitungan: \${state.count}\`;
  });

  row.append(button, output);
  panel.append(heading, subtitle, row);
  root.append(panel);
}

const mount = document.getElementById('app');
if (mount) {
  render(mount);
}
`,
  'vite.config.ts': `import { defineConfig } from 'vite';

export default defineConfig({});
`,
  'tsconfig.json': JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ['src'],
    },
    null,
    2
  ),
  'package.json': JSON.stringify(
    {
      name: 'carmen-vanilla-vite-ts',
      version: '1.0.0',
      private: true,
      type: 'module',
      scripts: {
        dev: 'vite',
        build: 'vite build',
        preview: 'vite preview',
      },
      devDependencies: {
        typescript: '^6.0.3',
        vite: '^8.3.0',
      },
    },
    null,
    2
  ),
};

export const NODE_API_POSTGRES_FILES: Record<string, string> = {
  'schema.sql': `CREATE TABLE IF NOT EXISTS items (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO items (name, status)
SELECT 'Contoh item pertama', 'active'
WHERE NOT EXISTS (SELECT 1 FROM items);`,
  'server/index.ts': `import http from 'node:http';
import { Pool } from 'pg';

const port = Number(process.env.PORT || 3001);
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 10_000,
});

async function ensureSchema(): Promise<void> {
  if (!process.env.DATABASE_URL) return;
  await pool.query(\`CREATE TABLE IF NOT EXISTS items (
    id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )\`);
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > 64 * 1024) {
      throw new Error('Payload melebihi batas 64 KB');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const method = (req.method || 'GET').toUpperCase();

  if (method === 'GET' && (url.pathname === '/api/health' || url.pathname === '/health')) {
    return sendJson(res, 200, { ok: true, runtime: 'node:http+postgresql' });
  }

  try {
    if (method === 'GET' && url.pathname === '/api/items') {
      const { rows } = await pool.query('SELECT id, name, status, created_at FROM items ORDER BY id DESC');
      return sendJson(res, 200, { rows });
    }

    if (method === 'POST' && url.pathname === '/api/items') {
      const body = await readJsonBody(req);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 160) {
        return sendJson(res, 400, { error: 'Field "name" wajib diisi (1-160 karakter).' });
      }
      const status = body.status === 'done' ? 'done' : 'active';
      const { rows } = await pool.query(
        'INSERT INTO items (name, status) VALUES ($1, $2) RETURNING id, name, status, created_at',
        [name, status]
      );
      return sendJson(res, 201, rows[0]);
    }

    const itemMatch = url.pathname.match(/^\\/api\\/items\\/(\\d+)$/);
    if (itemMatch) {
      const id = Number(itemMatch[1]);
      if (method === 'DELETE') {
        await pool.query('DELETE FROM items WHERE id = $1', [id]);
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        const status = body.status === 'done' ? 'done' : 'active';
        await pool.query('UPDATE items SET status = $1 WHERE id = $2', [status, id]);
        return sendJson(res, 200, { ok: true });
      }
    }
  } catch {
    return sendJson(res, 500, { error: 'Gagal memproses permintaan PostgreSQL.' });
  }

  return sendJson(res, 404, { error: 'Endpoint tidak ditemukan.' });
});

const host = process.env.HOST || '127.0.0.1';
void ensureSchema().catch((err) => console.error('Schema init error:', err));
server.listen(port, host, () => {
  console.log(\`Node API listening on http://\${host}:\${port}\`);
});
`,
  'index.html': `<!doctype html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Node REST API + PostgreSQL</title>
  <style>
    :root { --bg:#0E0F11; --surface:#15171B; --border:#262930; --text:#ECEEF2; --muted:#9AA0AA; --accent:#C8324B; }
    * { box-sizing:border-box; margin:0; padding:0; }
    body { font-family: system-ui, sans-serif; background: var(--bg); color: var(--text); padding: 24px; }
    .wrap { max-width: 680px; margin: 0 auto; display: grid; gap: 16px; }
    header { display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--border); padding-bottom:12px; }
    .badge { font-size:12px; color:var(--muted); }
    form { display:flex; gap:8px; }
    input { flex:1; background:var(--surface); border:1px solid var(--border); color:var(--text); border-radius:6px; padding:8px 12px; }
    button { background:var(--accent); color:#fff; border:none; border-radius:6px; padding:8px 14px; cursor:pointer; }
    ul { list-style:none; background:var(--surface); border:1px solid var(--border); border-radius:8px; overflow:hidden; }
    li { display:flex; justify-content:space-between; align-items:center; padding:10px 14px; border-bottom:1px solid var(--border); font-size:14px; }
    li:last-child { border-bottom:none; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>Node REST API + PostgreSQL</h1>
      <span id="health" class="badge">Memeriksa /api/health...</span>
    </header>
    <form id="item-form">
      <input id="item-name" type="text" placeholder="Tambah item ke PostgreSQL..." required maxlength="160" />
      <button type="submit">Simpan</button>
    </form>
    <ul id="item-list"></ul>
  </div>
  <script>
    function escapeHtml(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }
    async function refresh() {
      const [hRes, lRes] = await Promise.all([fetch('./api/health'), fetch('./api/items')]);
      const healthEl = document.getElementById('health');
      healthEl.textContent = hRes.ok ? 'API sehat (/api/health OK)' : 'API tidak merespons';
      const data = await lRes.json();
      const rows = data.rows || [];
      const list = document.getElementById('item-list');
      if (!rows.length) {
        list.innerHTML = '<li><span>Belum ada data.</span></li>';
        return;
      }
      list.innerHTML = rows.map(r => '<li><span>' + escapeHtml(r.name) + '</span><span class="badge">' + escapeHtml(r.status) + '</span></li>').join('');
    }
    document.getElementById('item-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = document.getElementById('item-name');
      if (!input.value.trim()) return;
      await fetch('./api/items', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ name: input.value.trim() }) });
      input.value = '';
      await refresh();
    });
    refresh();
  </script>
</body>
</html>
`,
  'package.json': JSON.stringify(
    {
      name: 'carmen-node-api-postgres',
      version: '1.0.0',
      private: true,
      type: 'module',
      scripts: {
        start: 'node server/index.ts',
      },
      dependencies: {
        pg: '^8.16.0',
      },
    },
    null,
    2
  ),
};

export const NODE_API_SQLITE_FILES = NODE_API_POSTGRES_FILES;

export const EXPRESS_API_POSTGRES_FILES: Record<string, string> = {
  'schema.sql': `CREATE TABLE IF NOT EXISTS notes (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO notes (title, body)
SELECT 'Catatan Awal Express', 'Endpoint CRUD aktif di /api/notes dan /api/health'
WHERE NOT EXISTS (SELECT 1 FROM notes);`,
  'server/index.ts': `import express from 'express';
import { Pool } from 'pg';

const port = Number(process.env.PORT || 3001);
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 10_000,
});

async function ensureSchema(): Promise<void> {
  if (!process.env.DATABASE_URL) return;
  await pool.query(\`CREATE TABLE IF NOT EXISTS notes (
    id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )\`);
}

const app = express();
app.use(express.json({ limit: '64kb' }));

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, framework: 'express', storage: 'postgresql' });
});

app.get('/api/notes', async (_req, res) => {
  const { rows } = await pool.query('SELECT id, title, body, created_at FROM notes ORDER BY id DESC');
  res.json({ rows });
});

app.post('/api/notes', async (req, res) => {
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!title || title.length > 160) {
    return res.status(400).json({ error: 'Field "title" wajib diisi (1-160 karakter).' });
  }
  const { rows } = await pool.query(
    'INSERT INTO notes (title, body) VALUES ($1, $2) RETURNING id, title, body, created_at',
    [title, body.slice(0, 2000)]
  );
  return res.status(201).json(rows[0]);
});

app.delete('/api/notes/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'ID catatan tidak valid.' });
  }
  await pool.query('DELETE FROM notes WHERE id = $1', [id]);
  return res.json({ ok: true });
});

const host = process.env.HOST || '127.0.0.1';
void ensureSchema().catch((err) => console.error('Schema init error:', err));
app.listen(port, host, () => {
  console.log(\`Express API listening on http://\${host}:\${port}\`);
});
`,
  'index.html': `<!doctype html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Express API + PostgreSQL</title>
  <style>
    :root { --bg:#0E0F11; --surface:#15171B; --border:#262930; --text:#ECEEF2; --muted:#9AA0AA; --accent:#C8324B; }
    * { box-sizing:border-box; margin:0; padding:0; }
    body { font-family: system-ui, sans-serif; background: var(--bg); color: var(--text); padding: 24px; }
    .wrap { max-width: 680px; margin: 0 auto; display: grid; gap: 16px; }
    header { display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--border); padding-bottom:12px; }
    .badge { font-size:12px; color:var(--muted); }
    form { display:grid; gap:8px; }
    input, textarea { background:var(--surface); border:1px solid var(--border); color:var(--text); border-radius:6px; padding:8px 12px; font:inherit; }
    button { background:var(--accent); color:#fff; border:none; border-radius:6px; padding:8px 14px; cursor:pointer; justify-self:start; }
    ul { list-style:none; display:grid; gap:10px; }
    li { background:var(--surface); border:1px solid var(--border); border-radius:8px; padding:12px 14px; }
    li strong { display:block; font-size:14px; margin-bottom:4px; }
    li p { font-size:13px; color:var(--muted); }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>Express API + PostgreSQL</h1>
      <span id="health" class="badge">Memeriksa /api/health...</span>
    </header>
    <form id="note-form">
      <input id="note-title" type="text" placeholder="Judul catatan..." required maxlength="160" />
      <textarea id="note-body" rows="2" placeholder="Isi catatan (opsional)..." maxlength="2000"></textarea>
      <button type="submit">Simpan Catatan</button>
    </form>
    <ul id="note-list"></ul>
  </div>
  <script>
    function escapeHtml(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }
    async function load() {
      const [hRes, nRes] = await Promise.all([fetch('./api/health'), fetch('./api/notes')]);
      document.getElementById('health').textContent = hRes.ok ? 'Express API sehat' : 'Express API tidak aktif';
      const data = await nRes.json();
      const rows = data.rows || [];
      document.getElementById('note-list').innerHTML = rows.length
        ? rows.map(n => '<li><strong>' + escapeHtml(n.title) + '</strong><p>' + escapeHtml(n.body) + '</p></li>').join('')
        : '<li><p>Belum ada catatan.</p></li>';
    }
    document.getElementById('note-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const title = document.getElementById('note-title');
      const body = document.getElementById('note-body');
      if (!title.value.trim()) return;
      await fetch('./api/notes', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ title: title.value.trim(), body: body.value.trim() }) });
      title.value = '';
      body.value = '';
      await load();
    });
    load();
  </script>
</body>
</html>
`,
  'package.json': JSON.stringify(
    {
      name: 'carmen-express-api-postgres',
      version: '1.0.0',
      private: true,
      type: 'module',
      scripts: {
        start: 'node server/index.ts',
      },
      dependencies: {
        express: '^4.21.2',
        pg: '^8.16.0',
      },
    },
    null,
    2
  ),
};

export const EXPRESS_API_SQLITE_FILES = EXPRESS_API_POSTGRES_FILES;
