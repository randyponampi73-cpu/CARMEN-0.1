import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';

const ROOT_DIR = process.cwd();
const OUT_FILE = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT_DIR, 'carmen-source-release.zip');

const EXCLUDED_ROOT_DIRS = new Set([
  'data',
  'docs',
  'artifacts',
  'backups',
  'build',
  'coverage',
  'dist',
]);

const EXCLUDED_ANYWHERE_DIRS = new Set([
  'node_modules',
  '.git',
  '.playwright-cli',
  '.aistudio',
  '.cache',
]);

function isExcludedRelPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (norm === 'public/assets/aistudio' || norm.startsWith('public/assets/aistudio/')) return true;
  const parts = norm.split('/');
  if (EXCLUDED_ROOT_DIRS.has(parts[0] || '')) return true;
  if (parts.some((p) => EXCLUDED_ANYWHERE_DIRS.has(p))) return true;
  const base = parts[parts.length - 1] || '';
  const lower = base.toLowerCase();
  if (
    lower === 'bun.lock' ||
    lower === 'bun.lockb' ||
    lower === '.ds_store' ||
    lower === 'thumbs.db' ||
    lower === '.npmrc' ||
    lower === '.netrc' ||
    lower === '.pypirc' ||
    lower === '.htpasswd' ||
    lower === '.yarnrc' ||
    lower === '.yarnrc.yml' ||
    lower === 'credentials.json' ||
    /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/.test(lower) ||
    /service[-_]?account.*\.json$/.test(lower)
  ) {
    return true;
  }
  if (lower === '.env' || (lower.startsWith('.env.') && lower !== '.env.example')) return true;
  if (/\.(db|db-wal|db-shm|wal|shm|sqlite|sqlite3|dump|zip|apk|aab|jks|keystore|p12|pfx|pem|key|log|tmp|bak)$/i.test(lower)) return true;
  return false;
}

async function main(): Promise<void> {
  const zip = new JSZip();
  let fileCount = 0;

  const walk = (dir: string, prefix: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (isExcludedRelPath(rel)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile()) {
        zip.file(rel, fs.readFileSync(full));
        fileCount += 1;
      }
    }
  };

  walk(ROOT_DIR, '');
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } });
  fs.writeFileSync(OUT_FILE, buf);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

  console.log(
    JSON.stringify(
      {
        archive: OUT_FILE,
        files: fileCount,
        sizeBytes: buf.length,
        sha256,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
