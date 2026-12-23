// Offline checks on the self-hosted DuckDB-Wasm and the page's Content-Security-Policy: node web/test/vendor.mjs
// web/vendor/duckdb/manifest.json records each file's sha256 and the npm tarballs it came from; this re-hashes
// the files against it. scripts/vendor-duckdb/build.mjs --check (network) rebuilds them from those tarballs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { web, out, summary } from './serve.mjs';

const dir = path.join(web, 'vendor/duckdb');
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const PUBLISHED = { '@duckdb/duckdb-wasm@1.32.0': 'sha512-IewXTNYEjsZCPE9weUWgtjGxUlMRo7qhX0GF6tq/KjK8bnY+RAl4cyUdYUfcdzbyb4b9ZxPC+FOsCcxgaKFWMg==' };

const listed = Object.keys(manifest.files).sort();
const present = fs.readdirSync(dir, { recursive: true }).map((f) => f.replaceAll('\\', '/')).filter((f) => f !== 'manifest.json' && fs.statSync(path.join(dir, f)).isFile()).sort();
out('vendor: the directory holds exactly the files in its manifest', JSON.stringify(listed) === JSON.stringify(present), { listed, present });
const bad = listed.filter((f) => !fs.existsSync(path.join(dir, f)) || sha256(path.join(dir, f)) !== manifest.files[f].sha256
  || fs.statSync(path.join(dir, f)).size !== manifest.files[f].bytes);
out('vendor: every file matches its recorded sha256 and size', bad.length === 0, bad);
out('vendor: DuckDB-Wasm 1.32.0 came from the tarball published on npm (dist.integrity)',
  manifest.duckdb_wasm === '1.32.0' && Object.entries(PUBLISHED).every(([k, v]) => manifest.tarballs[k]?.integrity === v), manifest.tarballs);
out('vendor: the worker and the .wasm are copied unchanged from that tarball',
  ['duckdb-browser-eh.worker.js', 'duckdb-eh.wasm'].every((f) => manifest.files[f]?.from === `@duckdb/duckdb-wasm@1.32.0/dist/${f}`), manifest.files);
const EXT = ['parquet', 'icu'].map((n) => `extensions/v1.4.3/wasm_eh/${n}.duckdb_extension.wasm`);
out('vendor: the Parquet and ICU extensions are DuckDB v1.4.3\'s from extensions.duckdb.org',
  EXT.every((f) => manifest.files[f]?.from === `https://extensions.duckdb.org/${f.slice('extensions/'.length)}`), EXT.map((f) => manifest.files[f]));
out('vendor: every file is under GitHub\'s 100 MB limit', listed.every((f) => manifest.files[f].bytes < 100e6));

const sql = fs.readFileSync(path.join(web, 'sql-console.js'), 'utf8');
const used = [...sql.matchAll(/VENDOR \+ '([^']+)'/g)].map((m) => m[1]).sort();
out('console: loads DuckDB only from vendor/duckdb/, files that are in the manifest',
  used.length === 3 && used.every((f) => listed.includes(f)) && !/https?:\/\//.test(sql.replace(/^\s*\/\/.*$/gm, '')), used);
out('console: points DuckDB\'s extension repository at vendor/duckdb/extensions/', /set custom_extension_repository = '\$\{VENDOR\}extensions'/.test(sql));
out('console: starts its worker from a URL, not a blob: (the CSP has no blob:)', /new Worker\(bundle\.mainWorker\)/.test(sql) && !/createObjectURL|new Blob/.test(sql));

const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1] ?? '';
const d = Object.fromEntries(csp.split(';').map((x) => x.trim().split(/\s+/)).filter((x) => x[0]).map(([k, ...v]) => [k, v]));
out('csp: the page has a policy, right after <meta charset>', /<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy"/.test(html), csp);
out('csp: no unsafe-inline, unsafe-eval, blob: or data: anywhere', csp !== '' && !/unsafe-inline|unsafe-eval|blob:|data:/.test(csp), csp);
out('csp: scripts, workers, connections, styles and fonts are same-origin only',
  ['script-src', 'worker-src', 'connect-src', 'style-src', 'font-src', 'default-src'].every((k) => JSON.stringify(d[k]) === `["'self'"]`), d);
out('csp: no plugins, no <base>, no form posts', JSON.stringify(d['object-src']) === `["'none'"]` && JSON.stringify(d['base-uri']) === `["'self'"]` && JSON.stringify(d['form-action']) === `["'none'"]`, d);
const inline = ['index.html', 'app.js', 'sql-console.js'].filter((f) => /style="|<style|\son[a-z]+="|<script>/.test(fs.readFileSync(path.join(web, f), 'utf8')));
out('csp: no inline style attributes, <style>, inline handlers or inline scripts in the page or its markup strings', inline.length === 0, inline);
summary();
