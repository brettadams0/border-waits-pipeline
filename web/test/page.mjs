// Page checks in Chromium, offline and deterministic: node web/test/page.mjs <data-dir>
//   <data-dir> holds an export (manifest.json, status.json, ...), served at /border-waits-pipeline/data/v1/.
//   It must be exported within minutes of its newest poll, as the pipeline's and CI's exports are: the
//   test's "now" is ten minutes after the export, and a "live" badge is expected at that moment.
// Every fault is injected by intercepting the page's own requests; nothing real is broken and the
// clock is the test's. The SQL console needs DuckDB-Wasm from the network: see sql.mjs.
import fs from 'node:fs'; import path from 'node:path';
// Screenshots for review (CI uploads them): SHOTS names the folder.
const SHOTS = process.env.SHOTS || ''; if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const shot = (p, name, opts = {}) => SHOTS ? p.screenshot({ path: path.join(SHOTS, `${name}.png`), ...opts }) : null;
import { serve, launch, out, summary, LIVE, SAVED, json, stamp } from './serve.mjs';

const dataDir = path.resolve(process.argv[2]);
const manifest0 = JSON.parse(fs.readFileSync(path.join(dataDir, 'manifest.json')));
const summary0 = JSON.parse(fs.readFileSync(path.join(dataDir, manifest0.files.summary.url)));
const clone = (o) => JSON.parse(JSON.stringify(o));
const T0 = Date.parse(manifest0.generated_at) + 10 * 60000;   // "now": ten minutes after the export
const MIN = 60000;
const srv = serve(dataDir);
const b = await launch();

// Opens the page with the test's clock and any intercepted requests; collects errors and requests.
async function open(width, { routes = {}, now = T0, height = 844, reducedMotion, query = '' } = {}) {
  const ctx = await b.newContext({ viewport: { width, height }, reducedMotion });
  const p = await ctx.newPage();
  p.errors = []; p.reqs = [];
  p.on('console', (m) => m.type() === 'error' && !/404|Failed to load resource|net::ERR/.test(m.text()) && p.errors.push(m.text()));
  p.on('pageerror', (e) => p.errors.push(`uncaught: ${e.message}`));
  p.on('request', (r) => p.reqs.push(r.url()));
  await p.clock.install({ time: new Date(now) });
  for (const [glob, handler] of Object.entries(routes)) await p.route(glob, handler);
  await p.goto(srv.url + query, { waitUntil: 'domcontentloaded' });
  p.settle = () => p.waitForFunction(() => document.getElementById('now').getAttribute('aria-busy') === 'false', null, { timeout: 15000 });
  p.state = () => p.evaluate(() => ({
    note: document.getElementById('data-note').textContent, badge: document.getElementById('live-badge').textContent,
    retry: !document.getElementById('retry').hidden, saved: !document.getElementById('use-saved').hidden,
    sql: !document.getElementById('sql-load').disabled, sw: document.documentElement.scrollWidth,
    rows: document.querySelectorAll('#now-table tbody tr th[scope="row"]').length }));
  // the text of a reading: crossing index, 'To Canada' | 'To the US', lane index
  p.reading = (crossing, direction, lane) => p.evaluate(([c, d, l]) => {
    const row = [...document.querySelectorAll('#now-table tbody')][c] && [...document.querySelectorAll('#now-table tbody')][c].querySelectorAll('tr');
    const tr = row && [...row].find((r) => r.querySelector('th[scope="row"]')?.textContent.startsWith(d));
    const td = tr && tr.querySelectorAll('td')[l];
    return td ? { text: [...td.children].map((e) => e.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' '), cls: td.className, meter: (() => { const w = td.querySelector('.meter')?.style.getPropertyValue('--w'); return w ? `--w:${w}` : ''; })() } : null;
  }, [crossing, direction, lane]);
  return p;
}
// Serves a modified export: manifest and summary are passed through `change`, status through `status`.
const live = (change = () => {}, status) => {
  const m = clone(manifest0), s = clone(summary0);
  change(m, s);
  return {
    [LIVE + 'manifest.json']: (r) => r.fulfill(json(m)),
    [LIVE + manifest0.files.summary.url]: (r) => r.fulfill(json(s)),
    ...(status === undefined ? {} : { [LIVE + 'status.json']: (r) => status === null ? r.fulfill({ status: 404 }) : r.fulfill(json(status)) }),
  };
};
const series = (s) => { const r = s.latest[0]; return (x) => x.crossing_id === r.crossing_id; };

// ---------- the page as it normally loads, at four widths (U01 before SQL, U02, D02) ----------
for (const w of [320, 390, 768, 1440]) {
  const p = await open(w);
  await p.settle();
  const g = await p.evaluate(() => {
    const svg = document.querySelector('#chart svg'), box = svg.getBoundingClientRect();
    const overflow = [...document.querySelectorAll('main *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 1 && !e.closest('.scroll')).map((e) => e.tagName + '.' + e.className).slice(0, 5);
    return { sw: document.documentElement.scrollWidth, overflow,
      scale: box.width / svg.viewBox.baseVal.width, font: parseFloat(getComputedStyle(svg.querySelector('text')).fontSize),
      heat: [...document.querySelectorAll('#heat button')].map((x) => x.querySelectorAll('.cells i').length), map: document.querySelectorAll('#map .x').length,
      runs: document.querySelectorAll('.runs i').length, how: document.querySelectorAll('#how > div b').length,
      pipe: document.getElementById('pipeline').textContent, collecting: document.getElementById('collecting').textContent, stateH: document.querySelector('.state').getBoundingClientRect().height,
      small: [...document.querySelectorAll('main button:not([hidden]), main select, main summary, main a.button')].filter((e) => e.offsetParent && e.getBoundingClientRect().height < 24).length };
  });
  const st = await p.state();
  out(`w${w}: no errors, nothing wider than the viewport`, p.errors.length === 0 && g.sw === w && g.overflow.length === 0, { errors: p.errors, sw: g.sw, overflow: g.overflow });
  out(`w${w}: live badge, no notice, 3 crossings x 2 directions, SQL button ready`, /^live last run \d+ min ago · [\d,]+ readings$/.test(st.badge) && st.note === '' && !st.retry && st.rows === 6 && st.sql, st);
  out(`w${w}: chart drawn at 1:1, so its labels are a real ${g.font}px (was 11px scaled to 3.9px at 320)`, Math.abs(g.scale - 1) < 0.01 && g.font >= 11, g);
  out(`w${w}: schematic, 12 x 24 heat grid, run strip and 4 step tiles are drawn from the data`, g.map === 3 && g.heat.length === 12 && g.heat.every((n) => n === 24) && g.runs === manifest0.cadence.recent_runs.filter((t) => Date.parse(t) >= T0 - 7 * 864e5).length && g.how === 4, g);
  out(`w${w}: pipeline summary and collecting line come from the manifest; no control under 24px`, /Last successful run: .*\(10 min ago\)/.test(g.pipe) && /^Collecting since \w/.test(g.collecting) && g.small === 0, g);
  out(`w${w}: no DuckDB file (vendor/duckdb/ or extensions.duckdb.org) before the click`, !p.reqs.some((u) => /jsdelivr|extensions\.duckdb|\/vendor\/duckdb\//.test(u)), p.reqs.filter((u) => !u.includes('127.0.0.1')));
  await p.context().close();
}

// ---------- D01: the latest reading is shown whole ----------
{
  const p = await open(390, { routes: live((m, s) => {
    const mine = s.latest.filter(series(s));
    const set = (d, l, v) => Object.assign(mine.find((r) => r.direction === d && r.lane === l), v);
    set('to_us', 'travellers', { delay_min: null, is_open: null, status_raw: 'Update Pending', source_updated_at: null });
    set('to_us', 'commercial', { delay_min: null, is_open: false, status_raw: 'Lanes Closed', source_updated_at: null });
    set('to_canada', 'travellers', { delay_min: null, is_open: null, status_raw: 'Not Applicable' });
    s.latest.splice(s.latest.indexOf(mine.find((r) => r.direction === 'to_canada' && r.lane === 'commercial')), 1);
  }) });
  await p.settle();
  const c = summary0.crossings.findIndex((x) => x.crossing_id === summary0.latest[0].crossing_id);
  const got = [await p.reading(c, 'To the US', 0), await p.reading(c, 'To the US', 1), await p.reading(c, 'To Canada', 0), await p.reading(c, 'To Canada', 1)];
  out('latest: pending, closed, not applicable and missing are words, never an older number', /^Update pending checked .+ ago/.test(got[0].text) && /^Closed checked .+ ago/.test(got[1].text)
    && /^Not applicable updated/.test(got[2].text) && /^No data not in the feed$/.test(got[3].text) && got.every((g) => !/^\d|No delay/.test(g.text)) && p.errors.length === 0, { got, errors: p.errors });
  out('latest: a lane without an estimate has an empty meter', got.every((g) => g.meter === ''), got);
  await p.context().close();
}

// ---------- D02: freshness per reading; ages move on their own; the badge is honest ----------
{
  const c0 = summary0.crossings[0].crossing_id, c1 = summary0.crossings[1].crossing_id;
  const p = await open(390, { routes: live((m, s) => {
    m.generated_at = new Date(T0 - 10 * MIN).toISOString();
    for (const r of s.latest) Object.assign(r, { delay_min: 15, is_open: true, status_raw: 'x', observed_at: stamp(T0 - 10 * MIN), source_updated_at: stamp(T0 - 30 * MIN) });
    const set = (c, d, v) => s.latest.filter((r) => r.crossing_id === c && r.direction === d).forEach((r) => Object.assign(r, v));
    set(c0, 'to_canada', { source_updated_at: stamp(T0 - 87 * MIN) });                      // an older agency update
    set(c0, 'to_us', { source_updated_at: stamp(T0 + 20 * MIN) });                          // stamped after the fetch (CBP's coming hour)
    set(c1, 'to_canada', { source_updated_at: stamp(T0 - 200 * MIN), delay_min: 90 });      // past the stale threshold
    set(c1, 'to_us', { source_updated_at: null, delay_min: null, is_open: false });         // no source time at all
  }) });
  await p.settle();
  const before = p.reqs.length;
  const a = [await p.reading(0, 'To Canada', 0), await p.reading(0, 'To the US', 0), await p.reading(1, 'To Canada', 0), await p.reading(1, 'To the US', 0)];
  out('freshness: each direction shows its own age; a future stamp counts from the fetch; no time says "checked"',
    a[0].text === '15 min updated 1 h 27 min ago' && a[1].text === '15 min updated 10 min ago' && a[2].text === '90 min updated 3 h 20 min ago · stale' && / old/.test(a[2].cls)
    && a[3].text === 'Closed checked 10 min ago' && a[2].meter === '--w:100%' && a[0].meter === '--w:25%', a);
  out('freshness: fresh export is "live"', /^live last run 10 min ago/.test((await p.state()).badge), await p.state());
  await p.clock.fastForward(3 * 60 * MIN);   // the tab stays open for three hours
  await p.waitForFunction(() => /^delayed/.test(document.getElementById('live-badge').textContent), null, { timeout: 5000 }).catch(() => {});
  const later = [await p.reading(0, 'To Canada', 0), await p.reading(0, 'To the US', 0)], st = await p.state();
  out('freshness: an open tab ages past the threshold: readings turn stale, the badge turns "delayed", nothing is refetched',
    later[0].text === '15 min updated 4 h 27 min ago · stale' && later[1].text === '15 min updated 3 h 10 min ago · stale' && /^delayed last run 3 h 10 min ago/.test(st.badge) && p.reqs.length === before, { later, st, requests: p.reqs.length - before });
  await p.context().close();

  const old = await open(390, { routes: live((m) => { m.generated_at = new Date(T0 - 300 * MIN).toISOString(); }) });
  await old.settle();
  out('freshness: an old export that "succeeded" is not live', /^delayed last run 5 h 0 min ago/.test((await old.state()).badge), await old.state());
  await old.context().close();

  const failing = await open(390, { routes: live(() => {}, { run_id: 'x-1', time: new Date(T0 - 5 * MIN).toISOString(), result: 'failure', failed_step: 'dbt build', failed_stage: 'build', collected: true, run_url: 'https://example.test/run', last_success: null }) });
  await failing.settle();
  const f = await failing.evaluate(() => [document.getElementById('live-badge').textContent, document.getElementById('pipeline').textContent]);
  out('freshness: a failed last attempt over older data says so, and that the readings were stored', /^failing the last run failed 5 min ago; data from \d+ min ago/.test(f[0]) && /failed at dbt build/.test(f[1]) && /readings were stored/.test(f[1]), f);
  await failing.context().close();
}

// ---------- F01: every way the load can go wrong ends in a state, never in half a page ----------
{
  const abort = (r) => r.abort();
  let p = await open(390, { routes: { [LIVE + '**']: abort } });
  await p.settle();
  let st = await p.state();
  out('startup: live unreachable -> saved snapshot, labelled, with a retry; SQL still offered', /^Live data couldn't be loaded \(.+\)\.$/.test(st.note) && /^snapshot readings of .*not current/.test(st.badge) && st.retry && st.rows === 6 && st.sql && p.errors.length === 0, { st, errors: p.errors });
  const now = await p.evaluate(() => [document.getElementById('now-note').textContent, document.getElementById('pipeline').textContent, document.querySelectorAll('#chart circle').length, document.querySelector('#now-table td small').textContent]);
  out('startup: snapshot readings carry their date, not "ago", and the chart has points', /^A saved snapshot: .* Not current\.$/.test(now[0]) && /A saved snapshot: readings up to/.test(now[1]) && now[2] > 0 && /\d{4}/.test(now[3]) && !/ago/.test(now[3]), now);
  await p.unroute(LIVE + '**');
  await p.click('#retry'); await p.settle();
  st = await p.state();
  out('startup: Retry reaches live data without a reload', /^live /.test(st.badge) && st.note === '' && !st.retry, st);
  await p.context().close();

  p = await open(390, { routes: { [LIVE + '**']: abort, [SAVED + '**']: abort } });
  await p.settle();
  st = await p.state();
  out('startup: live and snapshot both unreachable -> one message, a retry, no uncaught error, SQL not offered', /^Couldn't load the readings \(live data: .+; saved snapshot: .+\)\.$/.test(st.note) && st.retry && !st.sql && st.badge === 'No data loaded.' && p.errors.length === 0, { st, errors: p.errors });
  await p.unroute(LIVE + '**'); await p.unroute(SAVED + '**');
  await p.click('#retry'); await p.settle();
  out('startup: ...and Retry recovers from that too', /^live /.test((await p.state()).badge) && (await p.state()).sql, await p.state());
  await p.context().close();

  for (const [name, change, reason] of [
    ['a summary with latest: null', (m, s) => { s.latest = null; }, /unexpected summary/],
    ['an unsupported schema_version', (m) => { m.schema_version = 2; }, /unexpected schema_version 2/],
    ['a reading whose delay is text', (m, s) => { s.latest[0].delay_min = '12'; }, /unexpected latest readings/],
    ['an hour outside 0-23', (m, s) => { s.by_hour[0].local_hour = 24; }, /unexpected hourly rows/],
    ['a manifest that names a file on another host', (m) => { m.files.dim_crossing.url = 'https://example.test/x.parquet'; }, /unexpected file dim_crossing/],
    ['a manifest without the summary', (m) => { delete m.files.summary; }, /unexpected manifest/],
  ]) {
    p = await open(390, { routes: live(change) });
    await p.settle();
    st = await p.state();
    out(`startup: ${name} -> saved snapshot, with the reason`, reason.test(st.note) && /^snapshot/.test(st.badge) && st.retry && st.rows === 6 && p.errors.length === 0, { st, errors: p.errors });
    await p.context().close();
  }

  p = await open(390, { routes: { [LIVE + 'manifest.json']: (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Not found</title>' }) } });
  await p.settle();
  out('startup: a web page where JSON should be -> saved snapshot', /not JSON/.test((await p.state()).note) && p.errors.length === 0, await p.state());
  await p.context().close();

  p = await open(390, { routes: { [LIVE + 'manifest.json']: () => { /* never answers */ } } });
  await p.waitForTimeout(300);
  const waiting = await p.evaluate(() => [document.getElementById('live-badge').textContent, document.getElementById('now').getAttribute('aria-busy')]);
  await p.clock.fastForward(8100);
  await p.settle();
  st = await p.state();
  out('startup: a request that never answers is given 8 s, said to be loading meanwhile, then the snapshot is shown', waiting[0] === 'Loading the latest readings…' && waiting[1] === 'true' && /no answer in 8 s/.test(st.note) && /^snapshot/.test(st.badge), { waiting, st });
  await p.context().close();

  // a slow live feed: said to be slow at 3 s, with the snapshot one click away; a late answer is then ignored
  let answer;
  p = await open(390, { routes: { [LIVE + 'manifest.json']: (r) => { answer = () => r.fulfill(json(manifest0)); } } });
  await p.waitForTimeout(100);
  const early = await p.evaluate(() => [document.getElementById('data-note').textContent, !document.getElementById('use-saved').hidden, getComputedStyle(document.getElementById('map'), '::before').opacity]);
  await p.waitForTimeout(900);
  const skeleton = await p.evaluate(() => { const m = getComputedStyle(document.getElementById('map'), '::before'); return [m.content, +m.opacity]; });
  await p.clock.fastForward(3100);
  st = await p.state();
  out('startup: a slow live feed shows the river after 300 ms, says so at 3 s and offers the snapshot early',
    early[0] === '' && !early[1] && early[2] === '0' && skeleton[0] === '""' && skeleton[1] > 0.9 && st.note === 'Still waiting for the live feed…' && st.saved && !st.retry, { early, skeleton, st });
  await p.click('#use-saved'); await p.settle();
  answer(); await p.clock.fastForward(6000); await p.waitForTimeout(300);
  st = await p.state();
  const gone = await p.evaluate(() => getComputedStyle(document.getElementById('map'), '::before').content);
  out('startup: ...choosing it shows the snapshot, and the live answer that arrives later does not replace it',
    st.note === 'Showing the saved snapshot.' && /^snapshot/.test(st.badge) && st.retry && gone === 'none' && p.errors.length === 0, { st, gone, errors: p.errors });
  await p.context().close();

  p = await open(390, { routes: live(() => {}, null) });
  await p.settle();
  const pipe = await p.evaluate(() => document.getElementById('pipeline').textContent);
  st = await p.state();
  out('startup: status.json missing -> the live readings still show', /^live /.test(st.badge) && st.note === '' && /status not available/.test(pipe), { st, pipe });
  await p.context().close();

  p = await open(390, { routes: live((m, s) => { s.latest = []; s.by_hour = []; }) });
  await p.settle();
  st = await p.state();
  const empty = await p.evaluate(() => [document.getElementById('now-note').textContent, document.querySelector('#now-table td').textContent, document.querySelector('#chart svg').textContent.trim()]);
  out('startup: an export with no readings says so and offers the snapshot', st.note === 'The pipeline has published no readings yet.' && st.saved && !st.retry && /No readings have been published/.test(empty[0]) && /No data/.test(empty[1]) && /not enough days/.test(empty[2]) && p.errors.length === 0, { st, empty, errors: p.errors });
  await p.click('#use-saved'); await p.settle();
  st = await p.state();
  out('startup: ...and "Show the saved snapshot" does', st.note === 'Showing the saved snapshot.' && /^snapshot/.test(st.badge) && st.retry, st);
  await p.context().close();
}

// ---------- D09 / D13: the chart joins neighbours only, and its gates come from the summary ----------
{
  const key = { crossing_id: summary0.crossings[0].crossing_id, direction: 'to_us', lane: 'travellers' };
  const row = (h, days, median = 10 + h, n = days * 2) => ({ ...key, local_hour: h, n, days, valid_days: days, median_delay_min: median, p90_delay_min: median + 12 });
  const chart = async (rows, gates = {}) => {
    const p = await open(390, { routes: live((m, s) => { s.by_hour = rows; s.chart = { ...s.chart, min_days_point: 3, min_days_solid: 7, min_days_band: 14, ...gates }; }) });
    await p.settle();
    for (const [k, v] of Object.entries({ crossing: key.crossing_id, direction: key.direction, lane: key.lane })) await p.selectOption('#pick-' + k, v);
    const g = await p.evaluate(() => ({ lines: [...document.querySelectorAll('#chart polyline')].map((l) => l.getAttribute('points').trim().split(' ').length),
      solid: document.querySelectorAll('#chart circle.dot:not(.few)').length, few: document.querySelectorAll('#chart circle.few').length, gaps: document.querySelectorAll('#chart .gap').length,
      bands: document.querySelectorAll('#chart .band:not(.one)').length, single: document.querySelectorAll('#chart .band.one').length,
      text: document.querySelector('#chart svg').textContent, label: document.querySelector('#chart svg').getAttribute('aria-label'),
      table: [...document.querySelectorAll('#hour-table tbody tr')].map((r) => r.textContent), key: document.getElementById('chart-key').textContent,
      pressed: document.querySelector('#heat button[aria-pressed="true"]')?.getAttribute('aria-label'), errors: 0 }));
    g.errors = p.errors;
    await p.context().close();
    return g;
  };
  let g = await chart([row(6, 8), row(7, 8), row(8, 8), row(10, 8), row(12, 4), row(14, 15), row(15, 15), row(20, 15), row(22, 2)]);
  out('chart: only neighbouring solid hours are joined (6-7-8 and 14-15), never across the empty hour 9', JSON.stringify(g.lines) === '[3,2]' && g.solid === 7 && g.few === 1 && g.gaps === 16 && g.errors.length === 0, g);
  out('chart: the band needs its own gate, per run of neighbours; one eligible hour alone gets a bar, not a wedge', g.bands === 1 && g.single === 1, g);
  out('chart: the table and the label agree with the picture', g.label.includes('7 hours with 7 or more days of estimates, 1 with 3 to 6, 16 with too few to show')
    && g.table[9] === '9:00too few days yet00' && g.table[22] === '22:00too few days yet42' && g.table[12] === '12:0022—84' && g.table[14] === '14:0024363015' && /7 of 24 hours/.test(g.key),
    { label: g.label, rows: [g.table[9], g.table[12], g.table[14], g.table[22]], key: g.key });
  out('chart: the heat grid marks the charted series', /to the us, travellers/i.test(g.pressed || ''), g.pressed);
  g = await chart([row(13, 9)]);
  out('chart: a single hour is a point with no line', g.lines.length === 0 && g.solid === 1 && g.gaps === 23, g);
  g = await chart([]);
  out('chart: no eligible hour says so instead of drawing an empty frame', g.solid + g.few === 0 && /not enough days of estimates yet/.test(g.text) && g.errors.length === 0, g);
  g = await chart([row(6, 8, 0), row(7, 8, 0), row(8, 8, 0)]);
  out('chart: all-zero medians are drawn, on the baseline', JSON.stringify(g.lines) === '[3]' && g.solid === 3, g);
  g = await chart([row(6, 6), row(7, 6), row(8, 2)], { min_days_point: 3, min_days_solid: 6, min_days_band: 6 });
  out('chart: below, at and above a gate (2 / 6 / 6 days against 3 and 6)', g.solid === 2 && g.few === 0 && g.gaps === 22 && g.bands === 1, g);
  g = await chart([{ ...row(6, 9), median_delay_min: null, p90_delay_min: null, n: 0, valid_days: 0 }, row(7, 9)]);
  out('chart: an hour with only closed readings (no median) is a gap, not a zero', g.solid === 1 && g.gaps === 23 && /^6:00too few days yet00$/.test(g.table[6]), { g, row: g.table[6] });
}

// ---------- the heat grid drives the chart ----------
{
  const p = await open(1440, { height: 900 });
  await p.settle();
  await p.click('#heat button >> nth=5');
  const g = await p.evaluate(() => ({ pressed: [...document.querySelectorAll('#heat button')].map((x) => x.getAttribute('aria-pressed')).indexOf('true'),
    picks: ['crossing', 'direction', 'lane'].map((k) => document.getElementById('pick-' + k).value).join('|'), k: document.querySelectorAll('#heat button')[5].dataset.k }));
  out('heat grid: choosing a row charts that series', g.pressed === 5 && g.picks === g.k, g);
  await p.context().close();
}
{
  // on a phone the chart is a screen below the grid; with reduced motion the jump is instant
  const p = await open(390, { reducedMotion: 'reduce' });
  await p.settle();
  const where = () => p.evaluate(() => { const r = document.getElementById('chart').getBoundingClientRect();
    return { top: Math.round(r.top), bottom: Math.round(r.bottom), y: scrollY, focus: document.activeElement.dataset.k || document.activeElement.tagName }; });
  const before = await where();
  await p.focus('#heat button >> nth=1');
  await p.keyboard.press('Enter');
  const after = await where(), k = await p.evaluate(() => document.querySelectorAll('#heat button')[1].dataset.k);
  await p.evaluate(() => scrollBy(0, -100));
  await p.click('#heat button >> nth=10');
  const again = await where();
  out('heat grid at 390: choosing a row scrolls the chart into view, focus stays on the row',
    before.top > 844 && after.top >= 0 && after.bottom <= 844 && after.focus === k && again.bottom <= 844 && again.top >= 0, { before, after, again, k });
  await p.context().close();
}

// ---------- the chart's readout: one hour's values in words, by pointer, tap or keys ----------
{
  const key = { crossing_id: summary0.crossings[0].crossing_id, direction: 'to_us', lane: 'travellers' };
  const row = (h, days, median) => ({ ...key, local_hour: h, n: days * 2, days, valid_days: days, median_delay_min: median, p90_delay_min: median + 12 });
  const p = await open(390, { routes: live((m, s) => { s.by_hour = [row(6, 15, 8), row(7, 15, 31), row(8, 4, 12), row(9, 1, 50)]; s.chart = { ...s.chart, min_days_point: 3, min_days_solid: 7, min_days_band: 14 }; }) });
  await p.settle();
  for (const [k, v] of Object.entries({ crossing: key.crossing_id, direction: key.direction, lane: key.lane })) await p.selectOption('#pick-' + k, v);
  const read = () => p.evaluate(() => [document.getElementById('chart-read').textContent, document.querySelector('#chart circle.on')?.dataset.h]);
  const first = await read();
  await p.locator('#chart svg').scrollIntoViewIfNeeded();
  const svg = await p.locator('#chart svg').boundingBox(), x = (h) => svg.x + 30 + h / 23 * (svg.width - 42);
  await p.mouse.click(x(8) + 3, svg.y + 100);
  const tapped = await read();
  await p.mouse.click(x(9), svg.y + 100);   // too few days: the nearest drawn hour is read instead
  const gap = await read();
  await p.focus('#chart svg'); await p.keyboard.press('Home');
  const home = await read();
  await p.keyboard.press('ArrowRight');
  const right = await read();
  await p.evaluate(() => window.dispatchEvent(new Event('resize')));
  await p.setViewportSize({ width: 380, height: 844 }); await p.waitForTimeout(200);
  const kept = await read();
  out('chart readout: opens on the longest median, and pointer, tap and arrow keys read any drawn hour, as the table has it',
    first[0] === '7:00 · median 31 min · p90 43 min · 15 days (the longest median). Hover or tap the chart for other hours.' && first[1] === '7'
    && tapped[0] === '8:00 · median 12 min · 4 days.' && tapped[1] === '8' && gap[1] === '8' && home[0] === '6:00 · median 8 min · p90 20 min · 15 days.' && right[1] === '7' && kept[1] === '7' && p.errors.length === 0,
    { first, tapped, gap, home, right, kept, errors: p.errors });
  await p.context().close();
}

// ---------- C01: which crossing has the lowest reported wait? (the first screen) ----------
{
  // every compared row, featured and not, made fresh and set by crossing index within a region
  const regionIds = (s, id) => (s.compare.regions.find((g) => g.id === id) || { crossings: [] }).crossings.map((c) => c.crossing_id);
  const rowsOf = (s) => [...s.latest, ...(s.compare?.latest || [])];
  const fresh = (m, s) => {
    m.generated_at = new Date(T0 - 10 * MIN).toISOString();
    for (const r of rowsOf(s)) Object.assign(r, { delay_min: 15, is_open: true, status_raw: 'x', observed_at: stamp(T0 - 10 * MIN), source_updated_at: stamp(T0 - 30 * MIN) });
    s.usual = []; s.by_hour = [];   // no usual wait is known, so the latest estimates lead
  };
  const setOf = (s, id, i, dir, v, lane) => rowsOf(s).filter((r) => r.crossing_id === regionIds(s, id)[i] && r.direction === dir && (!lane || r.lane === lane)).forEach((r) => Object.assign(r, v));
  const read = (p) => p.evaluate(() => ({
    verdict: document.getElementById('pick-verdict').textContent, extra: document.getElementById('pick-extra').textContent,
    fresh: document.getElementById('pick-fresh').textContent, url: location.search, now: document.getElementById('pick-now').textContent, size: getComputedStyle(document.getElementById('pick-verdict')).fontSize,
    readout: document.getElementById('clock-readout').textContent,
    to: document.querySelector('#pick input[name=to]:checked')?.value, region: document.querySelector('#pick input[name=region]:checked')?.value,
    regions: [...document.querySelectorAll('#pick input[name=region]')].map((i) => i.value),
    cards: [...document.querySelectorAll('#pick-cards .card')].map((c) => ({ name: c.querySelector('h3').textContent, v: c.querySelector('.v b').textContent,
      tags: [...c.querySelectorAll('.tag')].map((t) => t.textContent), when: c.querySelector('.when').textContent, now: c.querySelector('.now')?.textContent ?? '', win: c.classList.contains('win') })),
    bottom: Math.max(...[...document.querySelectorAll('#pick-cards .card, #pick-verdict')].map((e) => e.getBoundingClientRect().bottom)),
    sw: document.documentElement.scrollWidth }));
  const names = summary0.compare.regions[0].crossings.map((c) => c.display_name);

  // the export carries both regions; the first screen at 390 x 844 shows the question, the verdict and every card
  let p = await open(390);
  await p.settle();
  let r = await read(p);
  out('pick: the export compares two regions, Windsor–Detroit and Niagara, opening on Windsor–Detroit, to Canada',
    r.regions.join() === 'windsor_detroit,niagara' && r.region === 'windsor_detroit' && r.to === 'to_canada' && r.cards.length === 3 && p.errors.length === 0, { r, errors: p.errors });
  out('pick: at 390 x 844 the verdict and all three cards are on the first screen, and nothing is wider than the phone', r.bottom <= 844 && r.sw === 390, r);
  out('pick: the three ages are kept apart, with the measured cadence', /Agency updates: .+ ago · Last collection: .+ ago · Export published: .+ ago/.test(r.fresh) && /Collected \d+ times in the last 7 days, typically .+ apart; the longest gap was .+\./.test(r.fresh), r.fresh);
  await shot(p, 'pick-390-to-canada');
  // keyboard: the checked direction takes focus with Tab, an arrow key moves the choice, and the ring shows
  await p.focus('#pick input[name=to]:checked'); await p.keyboard.press('ArrowRight');
  r = await read(p);
  const ring = await p.evaluate(() => getComputedStyle(document.querySelector('#pick input[name=to]:checked + span')).outlineStyle);
  out('pick: an arrow key switches to "To the US", the address keeps the choice, and the focus ring is visible', r.to === 'to_us' && /to=to_us/.test(r.url) && /^Latest U\.S\. CBP estimates\./.test(r.now) && ring !== 'none', { r, ring });
  await p.check('#pick input[value=niagara]');
  r = await read(p);
  out('pick: Niagara shows Peace, Queenston-Lewiston and Rainbow', r.cards.map((c) => c.name).join() === 'Peace Bridge,Queenston-Lewiston Bridge,Rainbow Bridge', r.cards);
  await shot(p, 'pick-390-niagara-to-us');
  await p.context().close();

  // a single lowest, with one crossing left out because its estimate is stale
  p = await open(390, { routes: live((m, s) => { fresh(m, s); setOf(s, 'windsor_detroit', 0, 'to_canada', { delay_min: 20 }); setOf(s, 'windsor_detroit', 1, 'to_canada', { delay_min: 5, source_updated_at: stamp(T0 - 200 * MIN) }); setOf(s, 'windsor_detroit', 2, 'to_canada', { delay_min: 10 }); }) });
  await p.settle(); r = await read(p);
  out('pick: one lowest among fresh estimates; a stale one is shown, tagged and not compared, even though it is lower',
    r.verdict === `Lowest reported wait: ${names[2]}, 10 min.` && r.extra === `${names[1]} isn't compared because its estimate is stale.`
    && r.cards[2].win && r.cards[2].tags[0] === 'lowest reported' && !r.cards[1].win && r.cards[1].tags.includes('stale') && r.cards.filter((c) => c.win).length === 1, r);
  await shot(p, 'pick-390-lowest');
  await p.context().close();

  // a tie
  p = await open(1440, { height: 900, routes: live((m, s) => { fresh(m, s); setOf(s, 'windsor_detroit', 0, 'to_canada', { delay_min: 10 }); setOf(s, 'windsor_detroit', 1, 'to_canada', { delay_min: 25 }); setOf(s, 'windsor_detroit', 2, 'to_canada', { delay_min: 10 }); }) });
  await p.settle(); r = await read(p);
  out('pick: a tie names both, and both cards are marked', r.verdict === `Tied for the lowest reported wait: ${names[0]} and ${names[2]}, 10 min each.` && r.cards.filter((c) => c.win).length === 2 && r.sw === 1440, r);
  await shot(p, 'pick-1440-tie');
  await p.context().close();

  // closed and missing: too little to compare, so no pick, and every state is a word
  p = await open(390, { routes: live((m, s) => {
    fresh(m, s);
    setOf(s, 'windsor_detroit', 0, 'to_canada', { delay_min: null, is_open: false, status_raw: 'Lanes Closed', source_updated_at: null }, 'travellers');
    const gone = regionIds(s, 'windsor_detroit')[1];
    s.latest = s.latest.filter((x) => !(x.crossing_id === gone && x.direction === 'to_canada'));
  }) });
  await p.settle(); r = await read(p);
  out('pick: with one crossing closed and one missing there is no pick, and closed and missing are words',
    r.verdict === 'No pick: only 1 of 3 crossings have a fresh estimate.' && r.cards[0].v === 'Closed' && r.cards[1].v === 'No data' && /not in the latest collection/.test(r.cards[1].when) && !r.cards.some((c) => c.win), r);
  await p.context().close();

  // an old collection: no pick, whatever the numbers say
  p = await open(390, { routes: live((m, s) => { fresh(m, s); m.generated_at = new Date(T0 - 300 * MIN).toISOString(); for (const x of rowsOf(s)) x.observed_at = stamp(T0 - 300 * MIN); }) });
  await p.settle(); r = await read(p);
  out('pick: when the last collection is over 3 hours old there is no pick', /^No pick: the last collection was 5 h 0 min ago/.test(r.verdict) && !r.cards.some((c) => c.win), r);
  await p.context().close();

  // a failed last run: the last good export is shown and said to be so
  p = await open(390, { routes: live(fresh, { run_id: 'x-1', time: new Date(T0 - 5 * MIN).toISOString(), result: 'failure', failed_step: 'dbt build', collected: true }) });
  await p.settle(); r = await read(p);
  out('pick: after a failed run, even with a recent last-good export, there is no pick and the freshness line says why',
    /^No pick: the last run failed/.test(r.verdict) && !r.cards.some((c) => c.win) && /The last run failed at dbt build, so this is the last good export\./.test(r.fresh), r);
  await p.context().close();

  // an old export over a recent collection: no pick either, as the badge says "delayed"
  p = await open(390, { routes: live((m, s) => { fresh(m, s); m.generated_at = new Date(T0 - 300 * MIN).toISOString(); }) });
  await p.settle(); r = await read(p);
  out('pick: when the export is over 3 hours old there is no pick', /^No pick: this export was published 5 h 0 min ago/.test(r.verdict) && !r.cards.some((c) => c.win), r);
  await p.context().close();

  // Niagara at 390: the winner's tag sits under its value, so the longest name keeps one line and every card fits
  p = await open(390, { query: '?region=niagara', routes: live((m, s) => { fresh(m, s); setOf(s, 'niagara', 0, 'to_canada', { delay_min: 25 }); setOf(s, 'niagara', 1, 'to_canada', { delay_min: 5 }); setOf(s, 'niagara', 2, 'to_canada', { delay_min: 15 }); }) });
  await p.settle(); r = await read(p);
  const lines = await p.evaluate(() => [...document.querySelectorAll('#pick-cards h3')].map((h) => Math.round(h.getBoundingClientRect().height / parseFloat(getComputedStyle(h).lineHeight))));
  out('pick: Niagara at 390 x 844: Queenston-Lewiston wins, every name keeps one line, and the verdict and cards are on the first screen',
    r.verdict === 'Lowest reported wait: Queenston-Lewiston Bridge, 5 min.' && lines.every((n) => n === 1) && r.bottom <= 844 && r.sw === 390, { r, lines });
  await shot(p, 'pick-390-niagara-lowest');
  await p.context().close();

  // the saved snapshot: no pick, cards tagged saved, and only the regions it carries
  p = await open(390, { routes: { [LIVE + '**']: (x) => x.abort() } });
  await p.settle(); r = await read(p);
  out('pick: on the saved snapshot there is no pick, every card says saved, and nothing claims to be current',
    /^Saved snapshot: around \d\d:00, /.test(r.verdict) && r.now === 'Saved CBSA estimates. No pick: these are saved readings, not current ones.'
    && r.cards.length === 3 && r.cards.every((c) => c.tags.includes('saved') && /^Saved: /.test(c.now) && !/ ago/.test(c.now)) && /^Saved readings from .+ nothing here is current\.$/.test(r.fresh) && r.sw === 390, r);
  await shot(p, 'pick-390-saved');
  await p.context().close();

  // the usual wait leads: for a weekday or a weekend at this local hour, and it holds however old the readings are
  const local = new Date(new Date(T0).toLocaleString('en-US', { timeZone: 'America/Toronto' })), H = local.getHours(), hh = `${String(H).padStart(2, '0')}:00`;
  const type = [0, 6].includes(local.getDay()) ? 'weekend' : 'weekday', other = type === 'weekend' ? 'weekday' : 'weekend';
  const day = (v) => Array(24).fill(v);
  // [median, highest, days] per crossing at this hour on a day like today; the other kind of day says 60 everywhere
  const usually = (s, id, dir, ...waits) => {
    s.usual = regionIds(s, id).flatMap((c, i) => [type, other].map((t) => {
      const [m, top, days] = t === type ? waits[i] : [60, 90, 9], row = { crossing_id: c, direction: dir, day_type: t, valid_days: day(days), median_delay_min: day(0), max_delay_min: day(top) };
      row.median_delay_min[H] = m;
      return row;
    }));
  };
  const allStale = (m, s) => { fresh(m, s); m.generated_at = new Date(T0 - 300 * MIN).toISOString(); for (const x of rowsOf(s)) Object.assign(x, { observed_at: stamp(T0 - 300 * MIN), source_updated_at: stamp(T0 - 310 * MIN) }); };
  const peak = (H + 5) % 24;
  p = await open(390, { routes: live((m, s) => { allStale(m, s); usually(s, 'windsor_detroit', 'to_canada', [10, 25, 6], [2.5, 20, 5], [10, 35, 9]); s.usual.find((x) => x.day_type === type).median_delay_min[peak] = 40; }) });
  await p.settle(); r = await read(p);
  out('usual: with every reading stale, the first screen at 390 x 844 still says how long the wait usually is at this hour, and when it is longest',
    r.verdict === `Around ${hh} on a ${type}, the usual wait is shortest at ${names[1]}: 2.5 min.` && r.extra === `Longest usual ${type} wait: 40 min, around ${String(peak).padStart(2, '0')}:00.`
    && r.cards.map((c) => c.v).join() === '10 min,2.5 min,10 min' && r.cards.map((c) => c.win).join() === 'false,true,false'
    && r.cards[2].when === `Usual, over 9 ${type === 'weekend' ? 'weekend days' : 'weekdays'}; highest 35 min` && r.bottom <= 844 && r.sw === 390, r);
  out('usual: the latest estimates come second, each with its age and stale tag, and are not compared when old',
    r.cards.every((c) => c.now === 'Latest: 15 min, 5 h 10 min ago stale') && /^Latest CBSA estimates\. No pick: the last collection was 5 h 0 min ago/.test(r.now), r);
  await shot(p, 'usual-390-all-stale');
  await p.context().close();

  // a tie, then no wait anywhere; fresh estimates are still compared in their own line
  p = await open(390, { routes: live((m, s) => { fresh(m, s); setOf(s, 'windsor_detroit', 1, 'to_canada', { delay_min: 5 }); usually(s, 'windsor_detroit', 'to_canada', [0, 10, 6], [0, 20, 5], [5, 35, 9]); }) });
  await p.settle(); r = await read(p);
  out('usual: a tie counts the crossings, marks both cards and fits the first screen; the lowest latest estimate is named in its own line',
    r.verdict === `Around ${hh} on a ${type}, 2 of 3 crossings usually report no delay.` && r.cards.map((c) => c.win).join() === 'true,true,false' && r.bottom <= 844
    && r.now === `Latest CBSA estimates. Lowest reported wait: ${names[1]}, 5 min.`, r);
  await p.context().close();
  p = await open(1440, { height: 900, routes: live((m, s) => { fresh(m, s); usually(s, 'windsor_detroit', 'to_canada', [0, 10, 6], [0, 20, 5], [0, 15, 9]); }) });
  await p.settle(); r = await read(p);
  out('usual: when no hour usually has a wait, the highest estimate is given instead, and no card is marked',
    r.size === '20px' && r.verdict === `Around ${hh} on a ${type}, all 3 crossings usually report no delay.` && r.extra === `Highest ${type} estimate so far: 20 min, around 00:00.` && !r.cards.some((c) => c.win), r);
  await shot(p, 'usual-1440');
  await p.context().close();

  // too few days: hourly medians over all days for the whole region, never a mix of the two; then nothing at all
  const hourly = (s, days) => regionIds(s, 'windsor_detroit').map((c, i) => ({ crossing_id: c, direction: 'to_canada', lane: 'travellers', local_hour: H, n: 9, days, valid_days: days, median_delay_min: 10 * i, p90_delay_min: 40 }));
  for (const [what, change] of [
    ['one crossing has only 2 days like today', (m, s) => { fresh(m, s); usually(s, 'windsor_detroit', 'to_canada', [5, 10, 6], [5, 20, 2], [5, 15, 9]); s.by_hour = hourly(s, 7); }],
    ['the export has no usual waits', (m, s) => { fresh(m, s); delete s.usual; s.by_hour = hourly(s, 7); }],
  ]) {
    p = await open(390, { routes: live(change) });
    await p.settle(); r = await read(p);
    out(`usual: when ${what}, every card uses the hourly median over all days and says so`,
      r.verdict === `Around ${hh}, the usual wait is shortest at ${names[0]}: no delay.` && r.extra === '' && r.cards.map((c) => c.v).join() === '0 min,10 min,20 min'
      && r.cards.every((c) => c.when === 'Usual, over 7 days') && p.errors.length === 0, { r, errors: p.errors });
    await p.context().close();
  }
  p = await open(390, { routes: live((m, s) => { fresh(m, s); usually(s, 'windsor_detroit', 'to_canada', [5, 10, 2], [5, 20, 2], [5, 15, 0]); s.by_hour = hourly(s, 2); }) });
  await p.settle(); r = await read(p);
  out('usual: with under 3 days everywhere, no usual wait is claimed and the latest estimates lead',
    r.verdict === 'All 3 crossings with a fresh estimate report 15 min.' && r.now === '' && r.readout === 'Now · latest estimates' && r.cards.every((c) => c.now === ''), r);
  await p.context().close();

  // Niagara has no hourly chart but does have a usual wait; a crossing without one says so and isn't ranked
  p = await open(390, { query: '?region=niagara', routes: live((m, s) => { allStale(m, s); usually(s, 'niagara', 'to_canada', [13, 32, 8], [4, 18, 1], [11, 26, 8]); }) });
  await p.settle(); r = await read(p);
  const nl = await p.evaluate(() => [...document.querySelectorAll('#pick-cards h3')].map((h) => Math.round(h.getBoundingClientRect().height / parseFloat(getComputedStyle(h).lineHeight))));
  out('usual: Niagara leads with it too; a crossing with 1 day says "Too few days" and is not ranked',
    r.verdict === `Around ${hh} on a ${type}, the usual wait is shortest at Rainbow Bridge: 11 min.` && r.cards[1].v === 'Too few days' && !r.cards[1].win
    && /Too few days yet for Queenston-Lewiston Bridge\.$/.test(r.extra) && nl.every((n) => n === 1) && r.bottom <= 844 && r.sw === 390, { r, nl });
  await shot(p, 'usual-390-niagara');
  await p.context().close();

  // a damaged field is refused like any other broken export
  p = await open(390, { routes: live((m, s) => { s.usual[0].median_delay_min = [1, 2]; }) });
  await p.settle(); r = await read(p);
  out('usual: a malformed field falls back to the saved snapshot', /^Saved readings from/.test(r.fresh) && p.errors.length === 0, { r, errors: p.errors });
  await p.context().close();

  // a shared address opens on its choice
  p = await open(390, { query: '?to=to_us&region=niagara' });
  await p.settle(); r = await read(p);
  out('pick: ?to=to_us&region=niagara opens on that choice', r.to === 'to_us' && r.region === 'niagara' && r.cards[0].name === 'Peace Bridge', r);
  await p.context().close();
}

// ---------- the two disclosures show a marker that turns when open (display: flex drops the native one) ----------
for (const reducedMotion of ['no-preference', 'reduce']) {
  const p = await open(1440, { height: 900, reducedMotion });
  await p.settle();
  const marks = () => p.evaluate(() => [...document.querySelectorAll('main summary')].map((s) => {
    const m = getComputedStyle(s, '::before');
    return { w: parseFloat(m.width), clip: m.clipPath !== 'none', t: m.transform, dur: m.transitionDuration };
  }));
  const closed = await marks();
  await p.click('#hours summary');
  await p.waitForTimeout(400);
  const opened = await marks();
  out(`disclosures (${reducedMotion}): each summary has a triangle, turned down when open${reducedMotion === 'reduce' ? ', with no transition' : ''}`,
    closed.length === 2 && closed.every((m) => m.w > 0 && m.clip && m.t === 'none') && opened[0].t !== 'none' && opened[1].t === 'none'
    && closed.every((m) => (reducedMotion === 'reduce') === (m.dur === '0s')), { closed, opened });
  await p.context().close();
}

// ---------- Turn the clock (24-hour slider) and road lanes ----------
{
  const byHourMap = new Map(summary0.by_hour.filter((r) => r.direction === 'to_canada' && r.lane === 'travellers').map((r) => [`${r.crossing_id}|${r.local_hour}`, r]));
  const p = await open(1440, { height: 900 });
  await p.settle();
  const readSigns = () => p.evaluate(() => ({
    val: document.getElementById('clock-slider').value,
    backHidden: document.getElementById('clock-now').hidden,
    cards: [...document.querySelectorAll('#pick-cards .card')].map((c) => ({
      name: c.querySelector('h3').textContent,
      v: c.querySelector('.v b').textContent,
      when: c.querySelector('.when').textContent,
      delayed: c.classList.contains('delayed'),
      tags: [...c.querySelectorAll('.tag')].map((t) => t.textContent),
    })),
  }));
  const setClock = (h) => p.evaluate((hour) => {
    const el = document.getElementById('clock-slider');
    el.value = String(hour);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, h);
  const fmt = (v) => Number.isInteger(v) ? String(v) : String(Math.round(v * 10) / 10);

  // Three sampled hours compared directly against summary0.by_hour
  const sampled = [8, 16, 17];
  const comparisons = [];
  for (const h of sampled) {
    await setClock(h);
    const s = await readSigns();
    const ok = !s.backHidden && summary0.crossings.every((c, i) => {
      const r = byHourMap.get(`${c.crossing_id}|${h}`);
      const card = s.cards[i];
      if (!r || r.n === 0 || r.median_delay_min == null) return card.v === 'No readings' && card.when.includes('no readings');
      const expectedV = `${fmt(r.median_delay_min)} min`;
      const expectedSample = `${String(h).padStart(2, '0')}:00 · median of ${r.n} ${r.n === 1 ? 'reading' : 'readings'}`;
      const fewOk = r.n < 5 ? card.tags.includes('few readings') : !card.tags.includes('few readings');
      return card.v === expectedV && card.when === expectedSample && card.delayed === (r.median_delay_min > 0) && fewOk;
    });
    comparisons.push({ h, ok, cards: s.cards });
  }
  out('clock: at three sampled hours (8:00, 16:00, 17:00), signs equal by_hour median and sample count', comparisons.every((c) => c.ok), comparisons);

  // Keyboard-only control on slider + Back to now
  await p.focus('#clock-slider');
  await p.keyboard.press('ArrowRight'); // 17 -> 18
  const kRight = await readSigns();
  await p.keyboard.press('Home'); // -> -1 (Now)
  const kHome = await readSigns();
  await setClock(16);
  await p.click('#clock-now');
  const back = await readSigns();
  out('clock: keyboard ArrowRight/Home and Back to now button work', kRight.val === '18' && kHome.val === '-1' && kHome.backHidden && back.val === '-1' && back.backHidden, { kRight: kRight.val, kHome: kHome.val, back: back.val });

  // Road lanes: 3 strips x 24 cells, roving tabindex (1 tab stop + arrow keys), focus preserved on Enter
  const laneInfo = await p.evaluate(() => ({
    strips: document.querySelectorAll('#lanes .lane-strip').length,
    cells: document.querySelectorAll('#lanes .lane-cell').length,
    tabStops: document.querySelectorAll('#lanes .lane-cell[tabindex="0"]').length,
  }));
  await p.focus('#lanes .lane-cell[tabindex="0"]');
  await p.keyboard.press('ArrowRight'); // row 0, hour 1
  await p.keyboard.press('ArrowDown');  // row 1, hour 1
  await p.keyboard.press('Enter');      // activates hour 1 without dropping focus
  const afterKey = await p.evaluate(() => ({
    val: document.getElementById('clock-slider').value,
    activeTag: document.activeElement?.tagName,
    activeRow: document.activeElement?.dataset?.row,
    activeH: document.activeElement?.dataset?.h,
    tabStops: document.querySelectorAll('#lanes .lane-cell[tabindex="0"]').length,
  }));
  await p.click('#lanes .lane-cell[data-h="12"] >> nth=0');
  const afterLane = await readSigns();
  out('lanes: 3 strips x 24 cells, one roving tab stop, arrow keys move and Enter keeps focus on the chosen cell',
    laneInfo.strips === 3 && laneInfo.cells === 72 && laneInfo.tabStops === 1
    && afterKey.val === '1' && afterKey.activeTag === 'BUTTON' && afterKey.activeRow === '1' && afterKey.activeH === '1' && afterKey.tabStops === 1
    && afterLane.val === '12' && !afterLane.backHidden, { laneInfo, afterKey, afterLane: afterLane.val });
  await p.context().close();

  // Finding 1: Niagara has no published hourly history -> clock and lane cells are disabled and say so, never false "No readings"
  const pNiagara = await open(1440, { height: 900, query: '?region=niagara' });
  await pNiagara.settle();
  const niagaraState = await pNiagara.evaluate(() => ({
    disabled: document.getElementById('clock-slider').disabled,
    readout: document.getElementById('clock-readout').textContent,
    lanesNote: document.getElementById('lanes-note').textContent,
    lanesAllDisabled: [...document.querySelectorAll('#lanes .lane-cell')].every((b) => b.disabled),
    values: [...document.querySelectorAll('#pick-cards .card .v b')].map((b) => b.textContent),
  }));
  out('clock: Niagara disables the clock and lane cells and says they cover Windsor–Detroit only (never false "No readings")',
    niagaraState.disabled && niagaraState.lanesAllDisabled && /covers Windsor–Detroit only/.test(niagaraState.readout)
    && /Windsor–Detroit only, not Niagara/.test(niagaraState.lanesNote) && niagaraState.values.every((v) => v !== 'No readings'), niagaraState);
  await pNiagara.context().close();

  // Lane axis labels at 1440: all 5 on one line, 18:00 and 23:00 do not overlap
  const pAxis = await open(1440, { height: 900 });
  await pAxis.settle();
  const axis = await pAxis.evaluate(() => [...document.querySelectorAll('#lanes .lane-hours span')].map((s) => {
    const r = s.getBoundingClientRect();
    return { text: s.textContent, top: Math.round(r.top), left: Math.round(r.left), right: Math.round(r.right) };
  }));
  out('lanes: 18:00 and 23:00 axis labels stay on one line with no overlap at 1440',
    axis.length === 5 && axis.every((a) => Math.abs(a.top - axis[0].top) <= 2) && axis[3].right <= axis[4].left, axis);
  await pAxis.context().close();

  // Mobile lane cells at 390 and 320: four-character medians (22.5, 12.5) and two-digit (10) fit cleanly inside their cells
  for (const w of [390, 320]) {
    const pMob = await open(w, { routes: live((m, s) => {
      const c0 = s.crossings[0].crossing_id;
      s.by_hour = s.by_hour.filter((r) => !(r.crossing_id === c0 && r.direction === 'to_canada' && r.lane === 'travellers' && (r.local_hour === 13 || r.local_hour === 14 || r.local_hour === 15)));
      s.by_hour.push(
        { crossing_id: c0, direction: 'to_canada', lane: 'travellers', local_hour: 13, n: 6, days: 6, valid_days: 6, median_delay_min: 10, p90_delay_min: 15 },
        { crossing_id: c0, direction: 'to_canada', lane: 'travellers', local_hour: 14, n: 6, days: 6, valid_days: 6, median_delay_min: 22.5, p90_delay_min: 30 },
        { crossing_id: c0, direction: 'to_canada', lane: 'travellers', local_hour: 15, n: 6, days: 6, valid_days: 6, median_delay_min: 12.5, p90_delay_min: 20 }
      );
    }) });
    await pMob.settle();
    const cells = await pMob.evaluate(() => [13, 14, 15].map((h) => {
      const b = document.querySelector(`#lanes .lane-cell[data-row="0"][data-h="${h}"]`);
      const span = b.querySelector('.lane-short');
      const r = document.createRange(); r.selectNodeContents(span);
      const textW = Math.round(r.getBoundingClientRect().width * 10) / 10;
      return { h, clientW: b.clientWidth, textW, overflow: b.scrollWidth > b.clientWidth, label: b.getAttribute('aria-label'), text: b.innerText.trim() };
    }));
    out(`lanes w${w}: 10, 22.5 and 12.5 cell text fits with margin inside cell box, exact decimals kept in label`,
      cells.every((c) => !c.overflow && c.textW <= c.clientW - 2) && /22\.5 min/.test(cells[1].label) && /12\.5 min/.test(cells[2].label), cells);
    await pMob.context().close();
  }

  // Target sizes >= 44px at 1440, 390, and 320: Heading/Region radios, footer links, and Chart row buttons
  for (const w of [1440, 390, 320]) {
    const pTgt = await open(w);
    await pTgt.settle();
    const sizes = await pTgt.evaluate(() => {
      const check = (sel) => [...document.querySelectorAll(sel)].map((el) => ({
        text: el.textContent.trim().slice(0, 30), h: Math.round(el.getBoundingClientRect().height * 10) / 10,
      }));
      return {
        radios: check('#pick-to span, #pick-region span'),
        footer: check('.ba-next-link, .ba-next-actions a'),
        heat: check('#heat button'),
      };
    });
    const bad = [...sizes.radios, ...sizes.footer, ...sizes.heat].filter((x) => x.h < 43.5);
    out(`targets w${w}: Heading/Region radios, footer links and Chart row buttons are all >= 44 px tall`,
      sizes.radios.length >= 4 && sizes.footer.length === 3 && sizes.heat.length === 12 && bad.length === 0, { bad, counts: { r: sizes.radios.length, f: sizes.footer.length, h: sizes.heat.length } });
    await pTgt.context().close();
  }

  // No-JS state: hides "Loading..." and non-working controls, keeps message and case-study link
  {
    const ctxNoJs = await b.newContext({ viewport: { width: 1440, height: 900 }, javaScriptEnabled: false });
    const pNoJs = await ctxNoJs.newPage();
    await pNoJs.goto(srv.url, { waitUntil: 'load' });
    const nojs = await pNoJs.evaluate(() => ({
      text: document.body.innerText,
      visibleControls: [...document.querySelectorAll('main input, main select, main button')].filter((e) => e.offsetParent !== null).length,
      hasLink: !!document.querySelector('.noscript-sign a[href="/projects/border-waits/"]'),
    }));
    out('no-JS: hides Loading placeholders and non-working controls while keeping message and case-study link',
      !/Loading/i.test(nojs.text) && nojs.visibleControls === 0 && nojs.hasLink && /Live readings need JavaScript/.test(nojs.text), { visibleControls: nojs.visibleControls, hasLink: nojs.hasLink });
    await ctxNoJs.close();
  }

  // Finding 4: on the saved snapshot, choosing an hour keeps the "saved" labels on every card
  const pSavedClock = await open(1440, { height: 900, routes: { [LIVE + '**']: (r) => r.abort() } });
  await pSavedClock.settle();
  await pSavedClock.evaluate(() => {
    const el = document.getElementById('clock-slider');
    el.value = '16';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const savedClock = await pSavedClock.evaluate(() => ({
    fresh: document.getElementById('pick-fresh').textContent,
    cards: [...document.querySelectorAll('#pick-cards .card')].map((c) => ({
      v: c.querySelector('.v b').textContent,
      tags: [...c.querySelectorAll('.tag')].map((t) => t.textContent),
    })),
  }));
  out('clock: on the saved snapshot, choosing an hour keeps the "saved" label on every card',
    savedClock.cards.length === 3 && savedClock.cards.every((c) => c.tags.includes('saved')) && /Saved snapshot/i.test(savedClock.fresh), savedClock);
  await pSavedClock.context().close();

  // An hour without data (missing, n=0, or median=null) says "No readings" and never shows 0 min
  const pMiss = await open(1440, { height: 900, routes: live((m, s) => {
    s.by_hour = s.by_hour.filter((r) => !(r.direction === 'to_canada' && r.lane === 'travellers' && r.local_hour === 3));
    s.by_hour.push(
      { crossing_id: s.crossings[0].crossing_id, direction: 'to_canada', lane: 'travellers', local_hour: 3, n: 0, days: 0, valid_days: 0, median_delay_min: null, p90_delay_min: null },
      { crossing_id: s.crossings[1].crossing_id, direction: 'to_canada', lane: 'travellers', local_hour: 3, n: 4, days: 2, valid_days: 2, median_delay_min: null, p90_delay_min: null }
    );
    // crossings[2] has no row at all for hour 3
  }) });
  await pMiss.settle();
  await pMiss.evaluate(() => {
    const el = document.getElementById('clock-slider');
    el.value = '3';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const miss = await pMiss.evaluate(() => [...document.querySelectorAll('#pick-cards .card')].map((c) => ({
    v: c.querySelector('.v b').textContent, when: c.querySelector('.when').textContent,
  })));
  const hatched = await pMiss.evaluate(() => [...document.querySelectorAll('#lanes .lane-cell[data-h="3"]')].every((c) => c.classList.contains('sno')));
  out('clock: hours without data (n=0, null median, or missing row) show "No readings" (never 0 min) and hatched lane cells',
    miss.length === 3 && miss.every((c) => c.v === 'No readings' && !c.v.includes('0 min')) && hatched, { miss, hatched });
  await pMiss.context().close();
}

// ---------- Growth pass: telemetry adapter, demo_start -> demo_aha, privacy choices, JSON-LD ----------
{
  // Real telemetry.js: provider is "none", default denied, Privacy choices buttons present, JSON-LD valid
  const p = await open(1440, { height: 900 });
  await p.settle();
  const meta = await p.evaluate(() => {
    const ld = JSON.parse(document.querySelector('script[type="application/ld+json"]').textContent);
    const privacy = document.querySelector('[data-privacy-choices]');
    const allowBtn = privacy?.querySelector('[data-consent-btn="granted"]');
    const declineBtn = privacy?.querySelector('[data-consent-btn="denied"]');
    return {
      hasAdapter: typeof window.baTelemetry?.track === 'function',
      enabled: window.baTelemetry?.enabled(),
      ldType: ld['@type'],
      ldUrl: ld.url,
      ldFree: ld.isAccessibleForFree,
      ldOffers: 'offers' in ld,
      buttonsHidden: !!allowBtn?.hidden && !!declineBtn?.hidden,
      status: privacy?.querySelector('[data-consent-status]')?.textContent,
      stored: window.localStorage.getItem('ba_telemetry_consent'),
      caseLink: !!document.querySelector('footer a[href="/projects/border-waits/"]'),
    };
  });
  out('growth: real telemetry adapter with provider "none" hides consent buttons, shows honest status, stores nothing, and has valid WebApplication JSON-LD',
    meta.hasAdapter && meta.enabled === false && meta.ldType === 'WebApplication' && meta.ldUrl === 'https://brettadams.ca/border-waits/'
    && meta.ldFree === true && !meta.ldOffers && meta.buttonsHidden && meta.status === 'No analytics are running on this page.'
    && meta.stored === null && meta.caseLink, meta);
  await p.context().close();

  // Verify demo_start -> demo_aha once on populated hour change (and not duplicated)
  const pSpy = await open(1440, { height: 900, routes: {
    '**/border-waits/telemetry.js': (r) => r.fulfill({
      status: 200,
      contentType: 'text/javascript',
      body: 'window.__ev = []; window.baTelemetry = { init(){}, setConsent(){}, enabled(){ return false; }, track(e, p){ window.__ev.push([e, p]); } };',
    }),
  } });
  await pSpy.settle();
  await pSpy.check('#pick input[value=to_us]');
  await pSpy.evaluate(() => {
    const el = document.getElementById('clock-slider');
    el.value = '16'; el.dispatchEvent(new Event('input', { bubbles: true }));
    el.value = '17'; el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const evs = await pSpy.evaluate(() => window.__ev);
  out('growth: switching direction and hour emits demo_start once then demo_aha (hour_read) once',
    evs.length === 2 && evs[0][0] === 'demo_start' && evs[0][1].project_id === 'border-waits'
    && evs[1][0] === 'demo_aha' && evs[1][1].project_id === 'border-waits' && evs[1][1].result === 'hour_read', evs);
  await pSpy.context().close();
}

// ---------- Load layout stability (CLS <= 0.1 at 1440 and 390, local and 1.6 Mbps throttled) ----------
for (const { w, h, throttle, scheme } of [
  { w: 1440, h: 900, throttle: false, scheme: 'light' },
  { w: 1440, h: 900, throttle: true, scheme: 'light' },
  { w: 390, h: 844, throttle: false, scheme: 'light' },
  { w: 390, h: 844, throttle: true, scheme: 'dark' },
]) {
  const ctx = await b.newContext({ viewport: { width: w, height: h }, colorScheme: scheme });
  const p = await ctx.newPage();
  await p.clock.install({ time: new Date(T0) });
  await p.addInitScript(() => {
    window.__cls = 0;
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (!e.hadRecentInput) window.__cls += e.value;
    }).observe({ type: 'layout-shift', buffered: true });
  });
  if (throttle) {
    const cdp = await ctx.newCDPSession(p);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false, latency: 150,
      downloadThroughput: Math.floor((1.6 * 1024 * 1024) / 8),
      uploadThroughput: Math.floor((750 * 1024) / 8),
    });
  }
  await p.goto(srv.url, { waitUntil: 'load' });
  await p.waitForFunction(() => document.getElementById('pick')?.getAttribute('aria-busy') === 'false', null, { timeout: 20000 });
  const r = await p.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
    return { cls: +window.__cls.toFixed(4), sw: document.documentElement.scrollWidth, iw: window.innerWidth };
  });
  out(`cls w${w} ${throttle ? '1.6Mbps' : 'local'} ${scheme}: CLS <= 0.1 with zero overflow`, r.cls <= 0.1 && r.sw === r.iw, r);
  await ctx.close();
}

await b.close(); srv.close(); summary();
