// Rebuilds web/vendor/duckdb/ from the npm releases pinned in package-lock.json, so the SQL console
// loads DuckDB-Wasm from this site instead of a CDN.
//
//   npm ci --prefix scripts/vendor-duckdb               # npm checks every tarball against the lockfile's integrity
//   node scripts/vendor-duckdb/build.mjs                # write web/vendor/duckdb/
//   node scripts/vendor-duckdb/build.mjs --check        # rebuild in a temporary directory; fail unless it is identical
//
// The worker and the .wasm module are copied byte for byte from the @duckdb/duckdb-wasm tarball.
// duckdb-browser.mjs imports apache-arrow by bare name, which a browser can't resolve, so it is bundled
// with its imports by the pinned esbuild. manifest.json records each file's sha256 and where it came from;
// web/test/vendor.mjs re-checks those hashes offline.
import { build, version as esbuildVersion } from 'esbuild';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const target = path.resolve(here, '../../web/vendor/duckdb');
const check = process.argv.includes('--check');
const out = check ? fs.mkdtempSync(path.join(os.tmpdir(), 'vendor-duckdb-')) : target;
const mods = path.join(here, 'node_modules');
const lock = JSON.parse(fs.readFileSync(path.join(here, 'package-lock.json'), 'utf8'));
const pkg = (name) => lock.packages[`node_modules/${name}`];
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const DUCKDB = '@duckdb/duckdb-wasm';
const duck = pkg(DUCKDB);
if (duck.version !== '1.32.0') throw Error(`expected ${DUCKDB} 1.32.0 in the lockfile, found ${duck.version}`);
for (const name of [DUCKDB, 'apache-arrow', 'esbuild']) {
  const installed = JSON.parse(fs.readFileSync(path.join(mods, name, 'package.json'), 'utf8')).version;
  if (installed !== pkg(name).version) throw Error(`node_modules has ${name} ${installed}, the lockfile pins ${pkg(name).version}: run npm ci`);
}

if (!check) fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

const files = {};
const record = (name, from) => { const buf = fs.readFileSync(path.join(out, name)); files[name] = { sha256: sha256(buf), bytes: buf.length, from }; };

// Byte-for-byte copies: the EH ("exception handling") worker and module, which every current browser runs.
for (const f of ['duckdb-browser-eh.worker.js', 'duckdb-eh.wasm']) {
  fs.copyFileSync(path.join(mods, DUCKDB, 'dist', f), path.join(out, f));
  record(f, `${DUCKDB}@${duck.version}/dist/${f}`);
}

// The ESM entry, bundled with apache-arrow and its dependencies.
const res = await build({
  entryPoints: [path.join(mods, DUCKDB, 'dist/duckdb-browser.mjs')],
  outfile: path.join(out, 'duckdb-browser.mjs'),
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', minify: true,
  legalComments: 'none', sourcemap: false, metafile: true, logLevel: 'warning', absWorkingDir: here,
});
const bundled = [...new Set(Object.keys(res.metafile.inputs).map((p) => {
  const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(p);
  return m && m[1];
}).filter(Boolean))].sort();
record('duckdb-browser.mjs', `${DUCKDB}@${duck.version}/dist/duckdb-browser.mjs bundled by esbuild ${esbuildVersion} with ${bundled.filter((n) => n !== DUCKDB).join(', ')}`);

// Licence texts of everything in these files.
const licences = bundled.map((name) => {
  const dir = path.join(mods, name);
  const texts = fs.readdirSync(dir).filter((f) => /^(licen[cs]e|notice)/i.test(f)).sort();
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const head = `${name}@${pkg(name).version} (${meta.license})`;
  if (!meta.license) throw Error(`${name} declares no licence`);
  // @duckdb/duckdb-wasm's tarball carries no licence file; its package.json declares MIT.
  if (!texts.length) return `${head}\n\nThe npm package includes no licence file. Its package.json declares ${meta.license}; the text is at ${String(meta.repository?.url ?? meta.homepage).replace(/^git\+/, '').replace(/\.git$/, '')}/blob/main/LICENSE`;
  return `${head}\n\n` + texts.map((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim()).join('\n\n');
});
fs.writeFileSync(path.join(out, 'THIRD_PARTY_LICENSES.txt'),
  'Third-party code in this directory, with each package\'s licence and notice files as published on npm.\n\n' +
  licences.join('\n\n' + '-'.repeat(72) + '\n\n') + '\n');
record('THIRD_PARTY_LICENSES.txt', 'licence and notice files of the packages above');

const manifest = {
  about: 'DuckDB-Wasm for the SQL console, served from this site. Rebuilt by scripts/vendor-duckdb/build.mjs; checked by web/test/vendor.mjs.',
  duckdb_wasm: duck.version,
  // What npm verified each tarball against (dist.integrity). The two copied files come straight from the first.
  tarballs: Object.fromEntries(bundled.map((name) => [`${name}@${pkg(name).version}`, { resolved: pkg(name).resolved, integrity: pkg(name).integrity }])),
  files,
};
fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

// The tarball npm installed must be the one published as 1.32.0.
const PUBLISHED = 'sha512-IewXTNYEjsZCPE9weUWgtjGxUlMRo7qhX0GF6tq/KjK8bnY+RAl4cyUdYUfcdzbyb4b9ZxPC+FOsCcxgaKFWMg==';
if (duck.integrity !== PUBLISHED) throw Error(`lockfile integrity for ${DUCKDB} is ${duck.integrity}, not the published ${PUBLISHED}`);

if (check) {
  const want = fs.readdirSync(out).sort(), have = fs.existsSync(target) ? fs.readdirSync(target).sort() : [];
  const diff = [...new Set([...want, ...have])].filter((f) => !want.includes(f) || !have.includes(f)
    || sha256(fs.readFileSync(path.join(out, f))) !== sha256(fs.readFileSync(path.join(target, f))));
  fs.rmSync(out, { recursive: true, force: true });
  if (diff.length) { console.error(`web/vendor/duckdb/ differs from a fresh build: ${diff.join(', ')}`); process.exit(1); }
  console.log(`web/vendor/duckdb/ matches a fresh build from ${Object.keys(manifest.tarballs).join(', ')}`);
} else {
  console.log(`wrote ${Object.keys(files).length + 1} files to web/vendor/duckdb/ (${bundled.join(', ')})`);
}
