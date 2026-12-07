#!/usr/bin/env node
/**
 * stw-enthea-8b · prod build
 *
 *   node build.mjs            → _site/  + _site-enthea/  (minified, console off)
 *   node build.mjs --debug    → same, console kept live for QA
 *
 * Every inline <script>/<style> of the *minified* output is hashed into a
 * sha256 Content-Security-Policy, written to both _headers and _worker.js, so
 * there is no 'unsafe-inline' script anywhere. The worker additionally proxies
 * /api/* same-origin (CORS elimination) and stamps the security headers.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { constants as Z, brotliCompressSync, gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const DEBUG = process.argv.includes('--debug');
const MINIFIER = '@minify-html/node@0.18.1';
const SHA = (process.env.GITHUB_SHA || 'local').slice(0, 7);
const VERSION = `2.42.8+${SHA}`;

/* ── per-site policy ──────────────────────────────────────────────────────── */
const SITES = [
  {
    key: 'viz',
    out: '_site',
    host: 'https://viz.vaked.dev',
    pages: [['index.html', 'index.html'], ['voice.html', 'voice.html']],
    static: ['robots.txt', 'site.webmanifest', 'llms.txt', 'sitemap.xml',
             'favicon.svg', 'apple-touch-icon.png', 'icon-512.png', 'og-image.png',
             'LICENSE', 'README.md', 'SCIENCE.md'],
    proxy: { '/api/triad.json': 'https://esp32.vaked.dev/api/triad.json' },
    connect: "'self' https://esp32.vaked.dev https://music.vaked.dev http://127.0.0.1:* http://localhost:*",
    img: "'self' data: blob:",
    media: "'self' blob: data:",
    worker: "'self' blob:",
    perm: [
      'accelerometer=()', 'autoplay=(self)', 'browsing-topics=()', 'camera=()',
      'display-capture=()', 'encrypted-media=()', 'fullscreen=(self)', 'geolocation=()',
      'gyroscope=()', 'hid=()', 'interest-cohort=()', 'magnetometer=()',
      'microphone=(self)', 'payment=()', 'publickey-credentials-get=()',
      'screen-wake-lock=()', 'serial=(self)', 'usb=()', 'xr-spatial-tracking=()',
    ].join(', '),
  },
  {
    key: 'enthea',
    out: '_site-enthea',
    host: 'https://enthea.vaked.dev',
    pages: [['landing.html', 'index.html']],
    static: ['favicon.svg', 'apple-touch-icon.png', 'icon-512.png', 'og-image.png'],
    proxy: {},
    connect: "'self' https://viz.vaked.dev",
    img: "'self' data:",
    media: "'self'",
    worker: "'self'",
    perm: [
      'accelerometer=()', 'autoplay=()', 'browsing-topics=()', 'camera=()',
      'display-capture=()', 'encrypted-media=()', 'fullscreen=()', 'geolocation=()',
      'gyroscope=()', 'hid=()', 'interest-cohort=()', 'magnetometer=()',
      'microphone=()', 'payment=()', 'publickey-credentials-get=()',
      'screen-wake-lock=()', 'serial=()', 'usb=()', 'xr-spatial-tracking=()',
    ].join(', '),
  },
];

/* prod builds run without a console — the page is an instrument, not a debugger.
   ?debug=1 brings every method back. */
const GUARD = DEBUG ? '' : [
  '<script>',
  '/*stw-enthea-8b prod: dev console off — append ?debug=1 to restore it*/',
  '(function(){if(/[?&]debug=1/.test(location.search))return;',
  'var n=function(){},m=["log","info","debug","trace","warn","error","group","groupCollapsed","groupEnd","table","dir","assert","count","countReset","time","timeEnd","timeLog","profile","profileEnd","markTimeline","timeline","timelineEnd"];',
  'for(var i=0;i<m.length;i++){if(console[m[i]])console[m[i]]=n;}})();',
  '</script>',
].join('\n');

const b64 = (buf) => createHash('sha256').update(buf).digest('base64');
const bytes = (p) => (existsSync(p) ? statSync(p).size : 0);

/* wasm/kernel.rs → wasm/kernel.wasm (integer-only, no_std), rebuilt only when
   the source is newer; returned base64 for inlining into index.html. */
function wasmB64() {
  const src = join(ROOT, 'wasm', 'kernel.rs');
  const out = join(ROOT, 'wasm', 'kernel.wasm');
  if (!existsSync(src)) return '';
  if (!existsSync(out) || statSync(src).mtimeMs > statSync(out).mtimeMs) {
    const tmp = join(tmpdir(), 'stw-kernel.wasm');
    const rc = spawnSync('rustc', [
      '--target', 'wasm32-unknown-unknown', '-O', '-C', 'opt-level=z',
      '-C', 'lto=fat', '-C', 'panic=abort', '--crate-type=cdylib',
      src, '-o', tmp,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    if (rc.status !== 0) throw new Error(`rustc failed:\n${rc.stderr}`);
    const wo = spawnSync('wasm-opt', ['-Oz', '--strip-debug', '--strip-producers', tmp, '-o', out], { stdio: ['ignore', 'pipe', 'pipe'] });
    rmSync(tmp, { force: true });
    if (wo.status !== 0) throw new Error(`wasm-opt failed:\n${wo.stderr}`);
    console.log(`    wasm: built wasm/kernel.wasm (${bytes(out)} B)`);
  }
  return readFileSync(out).toString('base64');
}

/* exact bytes between the tags of every inline <script>/<style> */
function inlineHashes(html) {
  const out = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\ssrc\s*=/i.test(m[1])) continue;
    out.push({ kind: 'script', hash: `'sha256-${b64(m[2])}'` });
  }
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    out.push({ kind: 'style', hash: `'sha256-${b64(m[1])}'` });
  }
  return out;
}

function minify(src, dst, repl = {}) {
  const html = readFileSync(src, 'utf8');
  let prepared = GUARD && /<head[\s>]/i.test(html)
    ? html.replace(/<head(\s[^>]*)?>/i, (m) => m + '\n' + GUARD)
    : html;
  for (const [k, v] of Object.entries(repl)) prepared = prepared.split(k).join(v);
  const staged = join(tmpdir(), `stw-stage-${basename(src)}`);
  writeFileSync(staged, prepared);
  const args = [staged, '--output', dst, '--minify-js', '--minify-css', '--minify-doctype', '--keep-closing-tags'];
  const r = spawnSync('npx', ['--yes', MINIFIER, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  rmSync(staged, { force: true });
  if (r.status !== 0 || !existsSync(dst)) {
    process.stderr.write((r.stdout?.toString() || '') + (r.stderr?.toString() || ''));
    throw new Error(`minify-html failed for ${src} (exit ${r.status})`);
  }
}

function cspFor(site, entries) {
  const pick = (k) => [...new Set(entries.filter((e) => e.kind === k).map((e) => e.hash))];
  const scripts = pick('script');
  const styles = pick('style');
  if (!scripts.length) throw new Error('no inline script hashes — CSP would be empty');
  return [
    "default-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    `script-src 'self' 'wasm-unsafe-eval' ${scripts.join(' ')}`,
    `style-src 'self' ${styles.join(' ')}`,
    "style-src-attr 'unsafe-inline'",
    `img-src ${site.img}`,
    "font-src 'self'",
    `connect-src ${site.connect}`,
    `media-src ${site.media}`,
    `worker-src ${site.worker}`,
    "manifest-src 'self'",
    'upgrade-insecure-requests',
  ].join('; ');
}

/* Cloudflare Pages _headers — kept byte-identical to the worker so that if the
   platform applies both, the intersection is still exactly this policy. */
function headersFile(csp, perm) {
  return [
    '/*',
    '  X-Content-Type-Options: nosniff',
    '  X-Frame-Options: DENY',
    '  Referrer-Policy: strict-origin-when-cross-origin',
    `  Permissions-Policy: ${perm}`,
    `  Content-Security-Policy: ${csp}`,
    '  Cross-Origin-Opener-Policy: same-origin',
    '  Cross-Origin-Embedder-Policy: require-corp',
    '  Cross-Origin-Resource-Policy: same-origin',
    '  Strict-Transport-Security: max-age=31536000; includeSubDomains',
    '  X-Robots-Tag: noai, noimageai',
    '  Cache-Control: no-cache, no-store, must-revalidate, max-age=0',
    '',
    '/*.png',
    '  Cross-Origin-Resource-Policy: cross-origin',
    '  Access-Control-Allow-Origin: *',
    '  Cache-Control: public, max-age=600, must-revalidate',
    '',
    '/*.svg',
    '  Cross-Origin-Resource-Policy: cross-origin',
    '  Access-Control-Allow-Origin: *',
    '  Cache-Control: public, max-age=600, must-revalidate',
    '',
    '/*.ico',
    '  Cross-Origin-Resource-Policy: cross-origin',
    '  Access-Control-Allow-Origin: *',
    '  Cache-Control: public, max-age=600, must-revalidate',
    '',
  ].join('\n');
}

function workerFile(site, csp, perm) {
  const tpl = readFileSync(join(ROOT, 'edge.mjs'), 'utf8');
  const map = {
    __CSP__: csp,
    __PERM__: perm,
    __PROXY__: JSON.stringify(site.proxy),
    __VERSION__: VERSION,
    __HOST__: site.host,
  };
  let out = tpl;
  for (const [k, v] of Object.entries(map)) out = out.split(k).join(v);
  if (out.includes('__')) throw new Error('unreplaced placeholder in edge.mjs');
  return out;
}

function report(label, rawPath, outPath) {
  const raw = readFileSync(rawPath);
  const out = readFileSync(outPath);
  const gz = gzipSync(out, { level: 9 }).length;
  const br = brotliCompressSync(out, { params: { [Z.BROTLI_PARAM_QUALITY]: 11, [Z.BROTLI_PARAM_SIZE_HINT]: out.length } }).length;
  console.log(`  ${label.padEnd(14)} ${String(raw.length).padStart(7)} -> ${String(out.length).padStart(7)} B (-${((1 - out.length / raw.length) * 100).toFixed(1)}%)  gzip ${gz}  brotli ${br}`);
}

function landingExtras(dir) {
  writeFileSync(join(dir, 'robots.txt'), [
    'User-agent: *', 'Allow: /',
    'User-agent: GPTBot', 'Disallow: /',
    'User-agent: CCBot', 'Disallow: /',
    'User-agent: Bytespider', 'Disallow: /',
    '', 'Sitemap: https://enthea.vaked.dev/sitemap.xml', '',
  ].join('\n'));
  writeFileSync(join(dir, 'sitemap.xml'), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    '  <url><loc>https://enthea.vaked.dev/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>',
    '  <url><loc>https://viz.vaked.dev/</loc><changefreq>daily</changefreq><priority>0.9</priority></url>',
    '</urlset>', '',
  ].join('\n'));
  writeFileSync(join(dir, 'site.webmanifest'), JSON.stringify({
    name: '8b-enthea', short_name: '8b-enthea', start_url: '.', scope: '.',
    display: 'standalone', background_color: '#05060a', theme_color: '#05060a',
    description: 'Landing surface of the ENTHEA altered-state visual synthesizer.',
    icons: [
      { src: 'favicon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      { src: 'apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
      { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
    ],
  }, null, 2) + '\n');
  writeFileSync(join(dir, 'llms.txt'), [
    '# 8b-enthea', '',
    '> Landing surface of the ENTHEA altered-state visual synthesizer: 29 live WebGL2 states,',
    '> p/q rational math, WASM kernels, Web Workers, edge-hardened CSP. Part of the 8b.is constellation.',
    '',
    '## The doors', '',
    '- [ENTHEA synthesizer](https://viz.vaked.dev/): the app itself, one self-contained HTML file.',
    '- [documentation](https://8b.is/documentation): the 8b.is docs tree.',
    '- [8b.is](https://8b.is/): canonical constellation home.',
    '- [ayeOS](https://ayeos.com/): the operator system of the mesh.',
    '- [g8t.is](https://g8t.is/): the new forge — Capsela benchmarks and cycle-golf bounties.',
    '',
    '## Optional', '',
    '- [llms.txt](https://enthea.vaked.dev/llms.txt): this file.',
    '',
  ].join('\n'));
}

console.log(`stw-enthea-8b build ${VERSION}${DEBUG ? ' [debug: console live]' : ' [prod: console off]'}`);

for (const site of SITES) {
  const out = join(ROOT, site.out);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  console.log(`\n▸ ${site.key} → ${site.out}/  (${site.host})`);

  for (const f of site.static) {
    const src = join(ROOT, f);
    if (existsSync(src)) writeFileSync(join(out, f), readFileSync(src));
    else console.log(`    skip ${f} (absent)`);
  }
  if (site.key === 'enthea') landingExtras(out);

  const hashes = [];
  const repl = site.key === 'viz' ? { __WASM_B64__: wasmB64() } : {};
  if (site.key === 'viz' && !repl.__WASM_B64__) throw new Error('wasm kernel missing — wasm/kernel.wasm not built');

  for (const [p, d] of site.pages) {
    const src = join(ROOT, p);
    if (!existsSync(src)) continue;
    const dst = join(out, d);
    minify(src, dst, repl);
    hashes.push(...inlineHashes(readFileSync(dst, 'utf8')));
    report(`${p} → ${d}`, src, dst);
  }

  const uniq = [...new Map(hashes.map((h) => [h.hash, h])).values()];
  const csp = cspFor(site, uniq);
  if (site.key === 'viz') {
    if (readFileSync(join(out, 'index.html'), 'utf8').includes('__WASM_B64__')) {
      throw new Error('wasm placeholder survived the build');
    }
    if (!csp.includes('wasm-unsafe-eval')) throw new Error('CSP is missing wasm-unsafe-eval');
  }
  writeFileSync(join(out, '_headers'), headersFile(csp, site.perm));
  writeFileSync(join(out, '_worker.js'), workerFile(site, csp, site.perm));
  console.log(`    csp: ${uniq.length} hash(es) (${uniq.filter((h) => h.kind === 'script').length} script / ${uniq.filter((h) => h.kind === 'style').length} style) · ${csp.length} chars · worker + _headers written`);
}

console.log(`\n  _site index ${bytes(join(ROOT, '_site', 'index.html'))} B · voice ${bytes(join(ROOT, '_site', 'voice.html'))} B · _site-enthea index ${bytes(join(ROOT, '_site-enthea', 'index.html'))} B`);
