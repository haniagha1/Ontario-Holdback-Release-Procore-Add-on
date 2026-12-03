// Builds the self-contained pages in dist/ from src/pages/*.html.
// Same behaviour as scripts/build.ps1, but runs anywhere Node 18+ is installed.
//
// Each page pulls in shared files with one-line directives, which this script replaces with the file contents:
//   <!-- @css path -->         -> <style>…</style>
//   <!-- @js path -->          -> <script>…</script>
//   <!-- @text id path -->     -> <script type="text/plain" id="id">…</script>   (code kept as text, e.g. the bookmark)
//   <!-- @base64 id path -->   -> <script type="text/plain" id="id">base64…</script>   (binary, e.g. the Word template)
// Paths are relative to the repository root. The output pages work when opened straight from disk.
//
// Usage:  npm run build      (or: node scripts/build.mjs)
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'src', 'pages');
const dist = join(root, 'dist');
mkdirSync(dist, { recursive: true });

const directive = /^[ \t]*<!--\s*@(?<kind>css|js|text|base64)\s+(?:(?<id>[\w-]+)\s+)?(?<path>[^\s]+)\s*-->[ \t]*\r?$/gm;

function sourcePath(rel) {
  const path = join(root, rel);
  if (!existsSync(path)) throw new Error(`Missing include: ${rel}`);
  return path;
}

const readText = (path) => readFileSync(path, 'utf8').replace(/^﻿/, '');

for (const name of readdirSync(src).filter((f) => f.toLowerCase().endsWith('.html'))) {
  const html = readText(join(src, name));
  const out = html.replace(directive, (...args) => {
    const { kind, id, path: rel } = args.at(-1);
    const path = sourcePath(rel);
    if (kind === 'base64') {
      return `<script type="text/plain" id="${id}">${readFileSync(path).toString('base64')}</script>`;
    }
    const body = readText(path).trimEnd();
    if (kind !== 'css' && body.includes('</script')) throw new Error(`${rel} contains '</script>' and can't be inlined`);
    if (kind === 'css') return `<style>/* ${rel} */\n${body}\n</style>`;
    if (kind === 'js') return `<script>/* ${rel} */\n${body}\n</script>`;
    return `<script type="text/plain" id="${id}">${body}</script>`;
  });
  if (/<!--\s*@(css|js|text|base64)\b/.test(out)) throw new Error(`Unresolved directive in ${name}`);
  const target = join(dist, name);
  writeFileSync(target, out, 'utf8');
  console.log(`Built dist/${name} (${Math.round(statSync(target).size / 1024).toLocaleString()} KB)`);
}

// Site icons and the link-preview image (src/public) are copied as they are.
const pub = join(root, 'src', 'public');
for (const name of existsSync(pub) ? readdirSync(pub) : []) {
  writeFileSync(join(dist, name), readFileSync(join(pub, name)));
  console.log(`Copied dist/${name}`);
}
