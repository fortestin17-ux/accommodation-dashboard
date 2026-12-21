// Builds the deployable site into dist/ and writes dist/env.js (window.__ENV) from build-time
// environment variables. Only the files listed below are published (no audit notes, SQL or scripts).
// Cloudflare Pages: build command `npm run build`, output directory `dist`; set SUPABASE_URL and
// SUPABASE_ANON_KEY separately for Preview and Production. The anon key is public by design
// (data is protected by RLS); never put the service_role key here.
// Local: `SUPABASE_URL=… SUPABASE_ANON_KEY=… npm run build`, then serve dist/ over http.
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';

const PUBLISH = ['index.html', 'supabaseClient.js', 'demo-client.js', 'assets', 'lang', 'book', 'login-themes', 'dash-backgrounds', 'vendor'];

const env = {
  SUPABASE_URL: process.env.SUPABASE_URL || '',
  SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY || '',
  SUPABASE_SCHEMA: process.env.SUPABASE_SCHEMA || 'accommodation',
};

// Refuse to publish a server-only key: new-style secret keys (sb_secret_…) or a legacy JWT
// whose payload says role=service_role.
function isServerKey(key) {
  if (/^sb_secret_/.test(key)) return true;
  const payload = key.split('.')[1];
  if (!payload) return false;
  try { return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).role === 'service_role'; }
  catch { return false; }
}
if (isServerKey(env.SUPABASE_ANON_KEY)) {
  console.error('build: SUPABASE_ANON_KEY is a server-only (service_role / secret) key — refusing to publish it.');
  process.exit(1);
}
if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
  const seen = Object.keys(process.env).filter((k) => /supa/i.test(k));
  const where = process.env.CF_PAGES ? `Cloudflare Pages, branch ${process.env.CF_PAGES_BRANCH || '?'}` : 'local';
  console.warn(`build: SUPABASE_URL / SUPABASE_ANON_KEY not set (${where}) — the site will run in browser-only demo mode.`);
  console.warn(`build: Supabase-related variables visible to this build: ${seen.length ? seen.join(', ') : 'none'}`);
}

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });
for (const p of PUBLISH) cpSync(p, `dist/${p}`, { recursive: true });
writeFileSync('dist/env.js', `window.__ENV = ${JSON.stringify(env, null, 2)};\n`);
console.log(`build: dist/ written (${env.SUPABASE_URL ? new URL(env.SUPABASE_URL).host : 'no project'}, schema ${env.SUPABASE_SCHEMA})`);
