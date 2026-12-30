// border-waits page: the static view. Everything shown comes from manifest.json, status.json and the
// summary file the manifest names, or from fallback/, a saved copy of one real export.
// DuckDB loads only on click.
const LIVE = '/border-waits-pipeline/data/v1/';
const SAVED = new URL('fallback/', import.meta.url).href;
const DEADLINE = 8000;  // ms a request may take before the page stops waiting for it
const SLOW = 3000;      // ms after which a wait for the live feed is said to be slow
const STALE = 180;      // minutes after which a reading or a run is marked stale (estimated)
const TZ = 'America/Toronto';
const DIRS = [['to_canada', 'To Canada', 'CBSA'], ['to_us', 'To the US', 'U.S. CBP']];
const LANES = ['travellers', 'commercial'];
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pad2 = (h) => String(h).padStart(2, '0');
const fmtMin = (v) => Number.isInteger(v) ? String(v) : String(Math.round(v * 10) / 10);
let D = null;           // what is on screen: { manifest, summary, status, live, base, why }
let sql = null;         // the SQL console module, once it has been asked for
let demoStarted = false, demoAha = false;

function trackEvent(event, props) {
  try { window.baTelemetry?.track(event, props); } catch { /* telemetry is optional */ }
}
function recordStart() {
  if (demoStarted) return;
  demoStarted = true;
  trackEvent('demo_start', { project_id: 'border-waits' });
}
function recordAha() {
  if (demoAha) return;
  recordStart();
  demoAha = true;
  trackEvent('demo_aha', { project_id: 'border-waits', result: 'hour_read' });
}

// DuckDB writes '2026-10-27 17:00:00+00'; Date wants '2026-10-27T17:00:00+00:00'.
const toDate = (s) => new Date(String(s).replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'));
const clock = (d, o = { dateStyle: 'medium', timeStyle: 'short' }) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, ...o }).format(d);
const span = (min) => { const m = Math.round(min); return m < 1 ? 'under a minute' : m < 60 ? `${m} min` : m < 2880 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.round(m / 1440)} days`; };
const age = (t) => (Date.now() - toDate(t)) / 6e4;
// The page's CSP (style-src 'self') refuses inline style attributes in markup, so computed sizes and positions are
// written as data-w, data-p, data-left and data-width (percentages) and applied here through the CSSOM.
const PCT = { w: '--w', p: '--p', left: 'left', width: 'width' };
const SIZED = '[data-w],[data-p],[data-left],[data-width]';
const size = (e) => { for (const [k, prop] of Object.entries(PCT)) if (k in e.dataset) e.style.setProperty(prop, `${e.dataset[k]}%`); };
new MutationObserver((list) => {
  for (const m of list) for (const n of m.addedNodes) {
    if (n.nodeType !== 1) continue;
    if (n.matches(SIZED)) size(n);
    n.querySelectorAll(SIZED).forEach(size);
  }
}).observe(document.documentElement, { childList: true, subtree: true });
const badge = (k) => k ? `<span class="badge ${esc(k)}">${esc(k)}</span>` : '';

async function get(url, cache) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), DEADLINE);
  try {
    const r = await fetch(url, { cache, signal: c.signal });
    if (!r.ok) throw Error(`HTTP ${r.status}`);
    return await r.json();
  } catch (e) {
    throw Error(e.name === 'AbortError' ? `no answer in ${DEADLINE / 1000} s` : e.name === 'SyntaxError' ? 'not JSON' : e.message);
  } finally { clearTimeout(t); }
}

// The contract (export/contract.py applies the same rules before publishing). Checked once, before
// anything is drawn: a payload that fails is not half-rendered, the saved snapshot is shown instead.
const num = (v) => typeof v === 'number' && v >= 0;
const opt = (v, f) => v == null || f(v);
const time = (v) => !isNaN(toDate(v));
const series = (r) => r && typeof r.crossing_id === 'string' && DIRS.some((d) => d[0] === r.direction) && LANES.includes(r.lane);
function check(ok, what) { if (!ok) throw Error(`unexpected ${what}`); }
function checkManifest(m) {
  check(m && m.schema_version === 1, `schema_version ${m && m.schema_version}`);
  const f = m.files;
  check(f && m.sources && time(m.generated_at) && ['summary', 'dim_crossing', 'fct_wait_readings', 'fct_wait_readings_recent'].every((k) => f[k]), 'manifest');
  // file names become table names and paths in the SQL console: relative paths and plain identifiers only
  for (const k in f) check(typeof f[k].url === 'string' && /^\w[\w.-]*(\/\w[\w.-]*)*$/.test(f[k].url) && (!f[k].url.endsWith('.parquet') || /^[a-z_][a-z0-9_]*$/.test(k)), `file ${k}`);
}
function checkSummary(s) {
  check(s && [s.crossings, s.latest, s.by_hour].every(Array.isArray), 'summary');
  check(s.crossings.every((c) => c && typeof c.crossing_id === 'string' && typeof c.display_name === 'string'), 'crossings');
  check(s.latest.every((r) => series(r) && opt(r.delay_min, num) && opt(r.is_open, (v) => typeof v === 'boolean')
    && opt(r.source_updated_at, time) && opt(r.observed_at, time)), 'latest readings');
  check(s.by_hour.every((r) => series(r) && Number.isInteger(r.local_hour) && r.local_hour >= 0 && r.local_hour < 24 && num(r.n) && num(r.days)
    && opt(r.valid_days, num) && opt(r.median_delay_min, num) && opt(r.p90_delay_min, num)), 'hourly rows');
  // additive (export/contract.py): an export without it leads with the hourly medians
  const day = (v, f) => Array.isArray(v) && v.length === 24 && v.every(f);
  check(s.usual == null || (Array.isArray(s.usual) && s.usual.every((r) => r && typeof r.crossing_id === 'string' && DIRS.some((d) => d[0] === r.direction)
    && ['weekday', 'weekend'].includes(r.day_type) && day(r.valid_days, num) && day(r.median_delay_min, (v) => opt(v, num)) && day(r.max_delay_min, (v) => opt(v, num)))), 'usual waits');
  // additive: an export without it compares the featured crossings only
  const c = s.compare;
  check(c == null || (Array.isArray(c.regions) && Array.isArray(c.latest) && c.regions.every((g) => g && typeof g.id === 'string' && typeof g.name === 'string'
    && Array.isArray(g.crossings) && g.crossings.every((x) => x && typeof x.crossing_id === 'string' && typeof x.display_name === 'string'))), 'comparison');
  check(!c || c.latest.every((r) => series(r) && opt(r.delay_min, num) && opt(r.is_open, (v) => typeof v === 'boolean')
    && opt(r.source_updated_at, time) && opt(r.observed_at, time)), 'comparison readings');
}

async function load(base, live) {
  // status.json is health metadata: without it the readings still show
  const status = live ? get(base + 'status.json', 'no-cache').catch(() => null) : null;
  const manifest = await get(base + 'manifest.json', 'no-cache');
  checkManifest(manifest);
  const summary = await get(base + manifest.files.summary.url);  // named per run: the HTTP cache may keep it
  checkSummary(summary);
  return { manifest, summary, status: await status, live, base };
}

function reading(r) {
  if (!r) return '<td class="none"><b>No data</b><i class="meter"></i><small>not in the feed</small></td>';
  const at = r.source_updated_at && toDate(r.source_updated_at), seen = toDate(r.observed_at || D.manifest.generated_at);
  const t = at && at < seen ? at : seen;  // a stamp ahead of its fetch (CBP stamps the coming hour) counts from the fetch
  const old = D.live && (Date.now() - t) / 6e4 > STALE;
  const [cls, v] = r.is_open === false ? ['closed', 'Closed'] : r.delay_min == null
    ? ['none', /pending/i.test(r.status_raw) ? 'Update pending' : /n\/a|not app/i.test(r.status_raw) ? 'Not applicable' : 'No estimate']
    : ['num', r.delay_min ? `${r.delay_min} min` : 'No delay'];
  // a meter per reading on one shared scale (0 to 60 min or more), so lanes compare at a glance
  return `<td class="${cls}${old ? ' old' : ''}"><b>${v}</b><i class="meter"${r.delay_min ? ` data-w="${Math.min(100, r.delay_min / 0.6).toFixed(0)}"` : ''}></i><small>${at ? 'updated' : 'checked'} <time datetime="${t.toISOString()}" title="${esc(clock(t))}">` +
    `${D.live ? `${span((Date.now() - t) / 6e4)} ago` : clock(t)}</time>${old ? ' · stale' : ''}</small></td>`;
}

// the newest poll among the readings on screen: what "as of" means, live or saved
const seenAt = () => D.summary.latest.map((r) => r.observed_at).filter(Boolean).sort().at(-1) || D.manifest.generated_at;

function renderNow() {
  const { summary: s, live } = D, seen = seenAt();
  const latest = new Map(s.latest.map((r) => [`${r.crossing_id}|${r.direction}|${r.lane}`, r]));
  $('now-note').textContent = !s.latest.length ? 'No readings have been published yet.'
    : live ? `As of the last check at ${clock(toDate(seen))} (${span(age(seen))} ago). Each estimate says how long ago its agency updated it.`
    : `A saved snapshot: what the agencies were publishing at ${clock(toDate(seen)).replace(/\.$/, '')}. Not current.`;  // en-CA times end in "p.m."
  renderMap(latest);
  const t = $('now-table');
  [...t.tBodies].forEach((b) => b.remove());
  t.insertAdjacentHTML('beforeend', s.crossings.map((c) => `<tbody><tr><th colspan="3" scope="rowgroup">${esc(c.display_name)}</th></tr>` +
    DIRS.map(([d, label, who]) => `<tr><th scope="row">${label} <small>${who}</small></th>${LANES.map((l) => reading(latest.get(`${c.crossing_id}|${d}|${l}`))).join('')}</tr>`).join('') +
    '</tbody>').join(''));
}

// The three crossings as they sit on the Detroit River, west to east; Detroit is the north bank.
const RIVER = ['gordie_howe_bridge', 'ambassador_bridge', 'detroit_windsor_tunnel'];
function renderMap(latest) {
  const word = (r) => !r ? 'no data' : r.is_open === false ? 'closed' : r.delay_min == null ? 'no estimate' : r.delay_min ? `${r.delay_min} min` : 'no delay';
  const way = (c, d, label) => `<div class="way"><small>${label}</small>${LANES.map((l) => {
    const r = latest.get(`${c.crossing_id}|${d}|${l}`);
    return `<span><b${r && r.delay_min == null ? ' class="off"' : ''}>${word(r)}</b> ${l}</span>`;
  }).join('')}</div>`;
  const pos = (c) => (RIVER.indexOf(c.crossing_id) + 1) || 9;
  $('map').innerHTML = '<p>Detroit, Michigan</p><div class="river">' + [...D.summary.crossings].sort((a, b) => pos(a) - pos(b)).map((c) =>
    `<div class="x">${way(c, 'to_us', '↑ to the US')}<i></i>${way(c, 'to_canada', '↓ to Canada')}<strong>${esc(c.display_name)}</strong></div>`).join('') + '</div><p>Windsor, Ontario</p>';
}

const gates = () => ({ window_days: 14, min_days_point: 3, min_days_solid: 7, min_days_band: 14, ...D.summary.chart });
const daysOf = (r) => r ? r.valid_days ?? r.days : 0;

// Road lanes chart: one strip per crossing for the active direction (travellers lane), 24 hourly cells
// in four steps of median delay (0, 1–10, 11–30, >30 min). Non-zero cells print their number;
// cells without data are hatched. Uses roving tabindex (one tab stop + arrow keys) and updates
// active state in place so keyboard activation never drops focus.
let laneFocus = { row: 0, h: 0 };

function setLaneTabindex(row, h) {
  laneFocus = { row, h };
  for (const b of $('lanes').querySelectorAll('.lane-cell')) {
    b.tabIndex = +b.dataset.row === row && +b.dataset.h === h ? 0 : -1;
  }
}

function syncLanesActive() {
  for (const b of $('lanes').querySelectorAll('.lane-cell')) {
    const on = pick.hour === +b.dataset.h;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  }
}

function renderLanes() {
  const s = D.summary, dir = pick.dir, dirLabel = DIRS.find((d) => d[0] === dir)[1];
  const gs = regions(), g = gs.find((x) => x.id === pick.region) || gs[0];
  const hasHistory = regionHasHistory(g);
  const hadFocus = !!document.activeElement?.closest?.('#lanes');
  if (laneFocus.row >= s.crossings.length) laneFocus.row = 0;
  if ($('lanes-note')) {
    $('lanes-note').textContent = hasHistory
      ? 'Road lanes: one strip per crossing, 24 local hours. Non-zero cells print the median wait in minutes (rounded to whole minutes on narrow screens; select a cell for exact values); hatched cells have no readings.'
      : `Road lanes show Windsor–Detroit only, not ${g.name}. Switch Region to Windsor–Detroit to turn the clock.`;
  }
  const by = new Map(s.by_hour.filter((r) => r.direction === dir && r.lane === 'travellers').map((r) => [`${r.crossing_id}|${r.local_hour}`, r]));
  const stepOf = (v) => v === 0 ? 's0' : v <= 10 ? 's1' : v <= 30 ? 's2' : 's3';
  const dis = hasHistory ? '' : ' disabled';
  const rows = s.crossings.map((c, rowIdx) => {
    const cells = Array.from({ length: 24 }, (_, h) => {
      const r = by.get(`${c.crossing_id}|${h}`);
      const has = r && r.n > 0 && r.median_delay_min != null;
      const on = hasHistory && pick.hour === h;
      const ti = hasHistory && rowIdx === laneFocus.row && h === laneFocus.h ? 0 : -1;
      if (!has) {
        return `<button type="button" class="lane-cell sno${on ? ' active' : ''}" data-row="${rowIdx}" data-h="${h}" tabindex="${ti}" aria-pressed="${on}" aria-label="${esc(c.display_name)}, ${pad2(h)}:00: no readings" title="${pad2(h)}:00: no readings"${dis}></button>`;
      }
      const v = r.median_delay_min, rounded = Math.round(v);
      const valHtml = v > 0
        ? `<span class="lane-full">${esc(fmtMin(v))}</span><span class="lane-short" aria-hidden="true">${esc(String(rounded))}</span>`
        : '';
      const few = r.n < 5 ? ', few readings' : '';
      const approx = rounded !== v ? `, shown as ${rounded}` : '';
      const tip = `${pad2(h)}:00: median ${fmtMin(v)} min · ${r.n} ${r.n === 1 ? 'reading' : 'readings'}${r.n < 5 ? ' · few readings' : ''}`;
      return `<button type="button" class="lane-cell ${stepOf(v)}${on ? ' active' : ''}" data-row="${rowIdx}" data-h="${h}" tabindex="${ti}" aria-pressed="${on}" aria-label="${esc(c.display_name)}, ${pad2(h)}:00: median ${fmtMin(v)} min${approx} (${r.n} ${r.n === 1 ? 'reading' : 'readings'}${few})" title="${esc(tip)}"${dis}>${valHtml}</button>`;
    }).join('');
    return `<div class="lane-row"><div class="lane-head"><h3>${esc(c.display_name)}</h3><span>${esc(dirLabel)} · travellers</span></div><div class="lane-strip" role="group" aria-label="${esc(c.display_name)}, ${esc(dirLabel)}, travellers, 24 hours">${cells}</div></div>`;
  }).join('');
  $('lanes').innerHTML = rows + '<div class="lane-hours" aria-hidden="true"><span>0:00</span><span>6:00</span><span>12:00</span><span>18:00</span><span>23:00</span></div>';
  if (hadFocus && hasHistory) $('lanes').querySelector(`.lane-cell[data-row="${laneFocus.row}"][data-h="${laneFocus.h}"]`)?.focus();
}

// Every series at once: a row of 24 squares per lane, brighter for a longer median. A square is left
// hatched where the hour has too few days. Choosing a row charts that series below.
function renderHeat() {
  const s = D.summary, g = gates(), by = new Map(s.by_hour.map((r) => [`${r.crossing_id}|${r.direction}|${r.lane}|${r.local_hour}`, r]));
  const ok = (r) => r && r.median_delay_min != null && daysOf(r) >= g.min_days_point;
  const max = Math.max(10, ...s.by_hour.filter(ok).map((r) => r.median_delay_min));
  const cur = ['crossing', 'direction', 'lane'].map((k) => $('pick-' + k).value).join('|');
  $('heat').innerHTML = s.crossings.map((c) => `<h3>${esc(c.display_name)}</h3>` + DIRS.map(([d, label]) => LANES.map((l) => {
    const k = `${c.crossing_id}|${d}|${l}`;
    return `<button type="button" data-k="${esc(k)}" aria-pressed="${k === cur}" aria-label="Chart ${esc(c.display_name)}, ${label}, ${l}"><span>${label} · ${l}</span><span class="cells">` +
      Array.from({ length: 24 }, (_, h) => {
        const r = by.get(`${k}|${h}`);
        if (!ok(r)) return `<i class="no" title="${h}:00: too few days yet"></i>`;
        if (r.median_delay_min === 0) return `<i class="z" title="${h}:00: median 0 min over ${daysOf(r)} days"></i>`;
        return `<i data-p="${(30 + 70 * r.median_delay_min / max).toFixed(0)}" title="${h}:00: median ${r.median_delay_min} min over ${daysOf(r)} days"></i>`;
      }).join('') + '</span></button>';
  }).join('')).join('')).join('') +
    `<p class="scale"><span>0:00</span><span>6:00</span><span>12:00</span><span>18:00</span><span>23:00</span></p>
    <p class="note"><i class="z"></i> 0 min <i data-p="65"></i> ${Math.round(max / 2)} min <i data-p="100"></i> ${Math.round(max)} min <i class="no"></i> under ${g.min_days_point} days of estimates</p>`;
}

function renderChart() {
  const s = D.summary, g = gates();
  const [cx, dir, lane] = ['crossing', 'direction', 'lane'].map((k) => $('pick-' + k).value);
  const by = new Map(s.by_hour.filter((r) => r.crossing_id === cx && r.direction === dir && r.lane === lane && r.median_delay_min != null).map((r) => [r.local_hour, r]));
  const days = (h) => daysOf(by.get(h));
  const hours = [...Array(24).keys()], at = (min) => hours.filter((h) => days(h) >= min);
  // drawn at the box's real width, so the labels keep their size on a phone
  const W = Math.max(220, $('chart').clientWidth), H = 240, L = 34, R = 14, T = 14, B = 28;
  const max = Math.max(10, ...at(g.min_days_point).map((h) => by.get(h)[days(h) >= g.min_days_band ? 'p90_delay_min' : 'median_delay_min']));
  const x = (h) => +(L + h / 23 * (W - L - R)).toFixed(1), y = (v) => +(H - B - v / max * (H - T - B)).toFixed(1);
  const pt = (h, k) => `${x(h)},${y(by.get(h)[k])}`;
  // Only neighbouring hours are joined: a line or a band never crosses an hour that has too little data.
  const runs = (hs) => hs.reduce((a, h) => (a.length && a.at(-1).at(-1) === h - 1 ? a.at(-1).push(h) : a.push([h]), a), []);
  const solid = at(g.min_days_solid), few = at(g.min_days_point).filter((h) => !solid.includes(h)), none = hours.filter((h) => days(h) < g.min_days_point);
  const band = runs(at(g.min_days_band)).map((r) => r.length > 1
    ? `<path class="band" d="M${r.map((h) => pt(h, 'p90_delay_min')).join('L')}L${r.reverse().map((h) => pt(h, 'median_delay_min')).join('L')}Z"/>`
    : `<path class="band one" d="M${pt(r[0], 'p90_delay_min')}L${pt(r[0], 'median_delay_min')}"/>`).join('');
  const line = runs(solid).filter((r) => r.length > 1).map((r) => `<polyline class="median" points="${r.map((h) => pt(h, 'median_delay_min')).join(' ')}"/>`).join('');
  const dot = (cls) => (h) => `<circle class="${cls}" data-h="${h}" cx="${x(h)}" cy="${y(by.get(h).median_delay_min)}" r="4"><title>${h}:00: median ${by.get(h).median_delay_min} min over ${days(h)} days</title></circle>`;
  const ticks = [0, 6, 12, 18, 23].map((h) => `<text x="${x(h)}" y="${H - 8}" text-anchor="${h === 23 ? 'end' : 'middle'}">${h}:00</text>`).join('') +
    [0, max / 2, max].map((v) => `<text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${Math.round(v)}</text>`).join('');
  const any = solid.length + few.length;
  $('chart').innerHTML = `<svg class="chart" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img"${any ? ' tabindex="0"' : ''} aria-label="Median wait in minutes by local hour over the last ${g.window_days} days: ` +
    `${solid.length} hours with ${g.min_days_solid} or more days of estimates, ${few.length} with ${g.min_days_point} to ${g.min_days_solid - 1}, ${none.length} with too few to show.${any ? ' Arrow keys read each hour.' : ''} The data table below has every hour.">
    <line class="axis" x1="${L}" y1="${H - B}" x2="${W - R}" y2="${H - B}"/>${ticks}${band}${line}${any ? `<line class="guide" y1="${T}" y2="${H - B}"/>` : ''}
    ${none.map((h) => `<path class="gap" d="M${x(h) - 3},${H - B - 5}h6"/>`).join('')}${few.map(dot('dot few')).join('')}${solid.map(dot('dot')).join('')}
    ${any ? '' : `<text x="${W / 2}" y="${H / 2}" text-anchor="middle">not enough days of estimates yet</text>`}</svg>`;
  $('chart-key').textContent = `● ${g.min_days_solid} or more days with an estimate in that hour (${solid.length} of 24 hours) · ○ ${g.min_days_point} to ${g.min_days_solid - 1} days (${few.length}) · – fewer, not drawn (${none.length})`;
  $('chart-days').textContent = `The median of the estimates published in each local hour over the last ${g.window_days} days` +
    `${g.days_with_readings != null ? `, ${g.days_with_readings} of which have readings` : ''}. The shaded band reaches the 90th percentile where an hour has ${g.min_days_band} days. ` +
    'These are display rules for how much history a point rests on, not confidence levels.';
  const cxName = s.crossings.find((c) => c.crossing_id === cx)?.display_name || cx;
  const dirLabel = DIRS.find((d) => d[0] === dir)?.[1] || dir;
  if ($('hours-values-summary')) $('hours-values-summary').textContent = `Show values: ${cxName} · ${dirLabel} · ${lane}`;
  $('hour-table').caption.textContent = `${cxName} (${dirLabel}, ${lane}): median and 90th percentile wait by local hour over the last ${g.window_days} days.`;
  $('hour-table').tBodies[0].innerHTML = hours.map((h) => {
    const r = by.get(h), d = days(h);
    return `<tr><th scope="row">${h}:00</th>${d < g.min_days_point ? '<td colspan="2" class="none">too few days yet</td>'
      : `<td class="num">${r.median_delay_min}</td><td class="num">${d >= g.min_days_band ? Math.round(r.p90_delay_min) : '—'}</td>`}<td class="num">${r ? r.n : 0}</td><td class="num">${d}</td></tr>`;
  }).join('');
  for (const b of $('heat').querySelectorAll('button')) b.setAttribute('aria-pressed', b.dataset.k === `${cx}|${dir}|${lane}`);
  // The readout: one hour's values in words, the longest median until another hour is pointed at.
  const key = `${cx}|${dir}|${lane}`, drawn = at(g.min_days_point), peak = drawn.reduce((a, h) => (a == null || by.get(h).median_delay_min > by.get(a).median_delay_min ? h : a), null);
  shown = { key, drawn, x, peak, h: shown.key === key && drawn.includes(shown.h) ? shown.h : peak,
    say: (h) => { const r = by.get(h), d = days(h);
      return `${h}:00 · median ${r.median_delay_min} min${d >= g.min_days_band ? ` · p90 ${Math.round(r.p90_delay_min)} min` : ''} · ${d} days`; } };
  readHour(shown.h);
}

let shown = {};  // the series on the chart and the hour its readout is on
function readHour(h) {
  const { drawn, x, peak, say } = shown;
  const text = !drawn.length ? '' : h === peak ? `${say(h)} (the longest median). Hover or tap the chart for other hours.` : `${say(h)}.`;
  if ($('chart-read').textContent !== text) $('chart-read').textContent = text;  // a redraw on resize is not re-announced
  if (!drawn.length) return;
  shown.h = h;
  for (const c of $('chart').querySelectorAll('circle')) c.classList.toggle('on', +c.dataset.h === h);
  const guide = $('chart').querySelector('.guide');
  guide.setAttribute('x1', x(h)); guide.setAttribute('x2', x(h));
}
// pointer: the drawn hour nearest to it; keys: the next drawn hour either way
const nearest = (px) => shown.drawn.reduce((a, h) => (Math.abs(shown.x(h) - px) < Math.abs(shown.x(a) - px) ? h : a));
for (const type of ['pointermove', 'pointerdown']) $('chart').addEventListener(type, (e) => {
  const svg = e.target.closest('svg');
  if (!svg || !shown.drawn?.length) return;
  const h = nearest(e.clientX - svg.getBoundingClientRect().left);
  if (h !== shown.h) readHour(h);
});
$('chart').addEventListener('keydown', (e) => {
  const d = shown.drawn, i = d?.indexOf(shown.h);
  const keys = { ArrowLeft: d?.[i - 1], ArrowRight: d?.[i + 1], Home: d?.[0], End: d?.at(-1) };
  if (!e.target.closest('svg') || !(e.key in keys)) return;
  e.preventDefault();
  if (keys[e.key] != null) readHour(keys[e.key]);
});

// ---------- Which crossing? The first screen's question, answered from latest estimates or 24-hour clock ----------
// One direction and one region at a time; the travellers lane is compared, commercial is shown beside it.
// A "lowest" pick needs live data, a recent collection and fresh estimates from all but at most one crossing.
const pick = { dir: 'to_canada', region: 'windsor_detroit', hour: -1 };
{
  const q = new URLSearchParams(location.search);
  if (DIRS.some((d) => d[0] === q.get('to'))) pick.dir = q.get('to');
  if (q.get('region')) pick.region = q.get('region');
}
const regions = () => D.summary.compare?.regions?.filter((g) => g.crossings.length)
  || [{ id: 'windsor_detroit', name: 'Windsor–Detroit', crossings: D.summary.crossings }];
// when the agency last updated a reading; a stamp ahead of its fetch counts from the fetch, as in the table
const updatedAt = (r) => {
  const at = r.source_updated_at && toDate(r.source_updated_at), seen = toDate(r.observed_at || D.manifest.generated_at);
  return { t: at && at < seen ? at : seen, stamped: !!at };
};
const words = (r) => !r ? ['missing', 'No data', false] : r.is_open === false ? ['closed', 'Closed', false] : r.delay_min == null
  ? ['none', /pending/i.test(r.status_raw) ? 'Update pending' : /n\/a|not app/i.test(r.status_raw) ? 'Not applicable' : 'No estimate', false]
  : ['num', `${fmtMin(r.delay_min)} min`, r.delay_min > 0];
const signMarkup = (kind, label) => {
  if (kind !== 'num') return esc(label);
  const [n] = label.split(' ');
  return `${esc(n)}<span class="unit"> min</span>`;
};
const list = (names) => names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

function verdict(cards) {
  const { live } = D, runAge = age(seenAt()), exportAge = age(D.manifest.generated_at);
  if (!live) return { k: 'none', text: 'No pick: these are saved readings, not current ones.' };
  // a failed last run means the page is showing the last good export, however recent: no pick from it
  if (D.status?.result === 'failure') return { k: 'none', text: "No pick: the last run failed, so these are the last good export's estimates, not the latest." };
  if (runAge > STALE) return { k: 'none', text: `No pick: the last collection was ${span(runAge)} ago, so these estimates may be out of date.` };
  if (exportAge > STALE) return { k: 'none', text: `No pick: this export was published ${span(exportAge)} ago, so these estimates may be out of date.` };
  const fresh = cards.filter((c) => c.kind === 'num' && !c.stale), left = cards.filter((c) => !fresh.includes(c));
  if (fresh.length < 2 || left.length > 1) {
    return { k: 'none', text: `No pick: only ${fresh.length} of ${cards.length} crossings have a fresh estimate.` };
  }
  const low = Math.min(...fresh.map((c) => c.r.delay_min)), win = fresh.filter((c) => c.r.delay_min === low);
  win.forEach((c) => { c.win = true; });
  const v = low ? `${low} min` : 'no delay';
  const text = win.length === fresh.length && win.length > 1 ? `All ${win.length} crossings with a fresh estimate report ${v}.`
    : win.length > 1 ? `Tied for the lowest reported wait: ${list(win.map((c) => c.name))}, ${v}${low ? ' each' : ''}.`
    : `Lowest reported wait: ${win[0].name}, ${v}.`;
  const why = (c) => c.kind === 'num' ? 'its estimate is stale' : c.kind === 'closed' ? 'its travellers lanes are closed'
    : c.kind === 'missing' ? "it isn't in the latest collection" : `it shows "${c.label.toLowerCase()}"`;
  return { k: 'pick', text, extra: left.length ? `${left[0].name} isn't compared because ${why(left[0])}.` : '' };
}

const localNow = () => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(Date.now()).map((x) => [x.type, x.value]));
  return { h: +p.hour, type: /^S/.test(p.weekday) ? 'weekend' : 'weekday' };
};
const wait = (min) => min ? `${fmtMin(min)} min` : 'no delay';

// The usual wait at this local hour, one per crossing (null where too few days have readings): what the page
// leads with, because it holds however old the newest reading is. Weekdays and weekends apart, over all stored
// history; the hourly medians, which mix all days, are used for the whole region when they cover more crossings.
function usualWaits(g) {
  const { h, type } = localNow(), need = gates().min_days_point;
  const rows = (D.summary.usual || []).filter((r) => r.direction === pick.dir && r.day_type === type);
  const row = (c) => rows.find((r) => r.crossing_id === c.crossing_id);
  const slot = (r, x) => r && r.valid_days[x] >= need && r.median_delay_min[x] != null ? { v: r.median_delay_min[x], days: r.valid_days[x], top: r.max_delay_min[x] } : null;
  const split = g.crossings.map((c) => slot(row(c), h));
  const mixed = g.crossings.map((c) => {
    const r = D.summary.by_hour.find((x) => x.crossing_id === c.crossing_id && x.direction === pick.dir && x.lane === 'travellers' && x.local_hour === h);
    return r && daysOf(r) >= need && r.median_delay_min != null ? { v: r.median_delay_min, days: daysOf(r) } : null;
  });
  const count = (a) => a.filter(Boolean).length;
  if (count(mixed) > count(split)) return { h, waits: mixed };
  // the worst hour of a day like this one: the longest usual wait or, when none has one, the highest estimate
  const all = g.crossings.flatMap((c) => Array.from({ length: 24 }, (_, x) => ({ name: c.display_name, h: x, ...slot(row(c), x) }))).filter((x) => x.days);
  const most = (k) => all.reduce((a, x) => (x[k] > (a?.[k] ?? 0) ? x : a), null);
  return { h, type, waits: split, busiest: most('v'), highest: most('top') };
}

function usualVerdict(cards, { h, type, busiest, highest }) {
  const known = cards.filter((c) => c.usual), left = cards.filter((c) => !c.usual);
  const low = Math.min(...known.map((c) => c.usual.v)), win = known.filter((c) => c.usual.v === low);
  const same = win.length === known.length, at = `${!D.live ? 'Saved snapshot: around' : 'Around'} ${pad2(h)}:00${type ? ` on a ${type}` : ''}`;
  if (!same) win.forEach((c) => { c.win = true; });
  return {
    text: !same ? (win.length > 1 ? `${at}, ${win.length} of ${known.length} crossings usually report ${wait(low)}.`
      : `${at}, the usual wait is shortest at ${win[0].name}: ${wait(low)}.`)
      : known.length === 1 ? `${at}, ${known[0].name} usually reports ${wait(low)}.`
      : `${at}, ${left.length ? list(known.map((c) => c.name)) : `all ${known.length} crossings`} usually report ${wait(low)}.`,
    extra: [busiest ? `Longest usual ${type} wait: ${wait(busiest.v)}, around ${pad2(busiest.h)}:00.`
      : highest ? `Highest ${type} estimate so far: ${wait(highest.top)}, around ${pad2(highest.h)}:00.` : '',
    left.length ? `Too few days yet for ${list(left.map((c) => c.name))}.` : ''].filter(Boolean).join(' '),
  };
}

const regionHasHistory = (g) => {
  const featured = new Set(D.summary.crossings.map((c) => c.crossing_id));
  return g.crossings.some((c) => featured.has(c.crossing_id) || D.summary.by_hour.some((r) => r.crossing_id === c.crossing_id));
};

function renderPick(fromUser) {
  const s = D.summary, gs = regions();
  if (!gs.some((g) => g.id === pick.region)) pick.region = gs[0].id;
  const g = gs.find((x) => x.id === pick.region), who = DIRS.find((d) => d[0] === pick.dir)[2];
  const hasHistory = regionHasHistory(g);
  if (!hasHistory && pick.hour >= 0) pick.hour = -1;
  // region radios are drawn from the data: Niagara appears only in exports that carry it
  const box = $('pick-region');
  if (box.dataset.ids !== gs.map((x) => x.id).join()) {
    box.dataset.ids = gs.map((x) => x.id).join();
    box.innerHTML = '<legend>Region</legend>' + gs.map((x) => `<label><input type="radio" name="region" value="${esc(x.id)}"><span>${esc(x.name)}</span></label>`).join('');
  }
  for (const i of document.querySelectorAll('#pick input[type=radio]')) i.checked = i.value === (i.name === 'to' ? pick.dir : pick.region);

  const slider = $('clock-slider'), nowBtn = $('clock-now'), readout = $('clock-readout');
  if (slider) {
    slider.disabled = !hasHistory;
    slider.value = String(pick.hour);
    slider.setAttribute('aria-valuetext', !hasHistory ? 'The clock covers Windsor–Detroit only' : pick.hour < 0 ? 'Now' : `${pad2(pick.hour)}:00`);
  }
  if (nowBtn) nowBtn.hidden = !hasHistory || pick.hour < 0;

  // Scrubbed to a specific local hour: show by_hour travellers medians + sample counts
  if (hasHistory && pick.hour >= 0) {
    const h = pick.hour, gt = gates();
    if (readout) readout.textContent = `${pad2(h)}:00 · ${gt.window_days}-day median (travellers)${!D.live ? ' · saved' : ''}`;
    const by = new Map(s.by_hour.filter((r) => r.direction === pick.dir && r.local_hour === h).map((r) => [`${r.crossing_id}|${r.lane}`, r]));
    const cards = g.crossings.map((c) => {
      const r = by.get(`${c.crossing_id}|travellers`), com = by.get(`${c.crossing_id}|commercial`);
      const has = r && r.n > 0 && r.median_delay_min != null;
      const hasCom = com && com.n > 0 && com.median_delay_min != null;
      return { name: c.display_name, r, com, has, hasCom };
    });
    const any = cards.some((c) => c.has);
    $('pick-verdict').className = 'verdict none';
    $('pick-verdict').textContent = any
      ? `${!D.live ? 'Saved snapshot: t' : 'T'}ypical waits at ${pad2(h)}:00 (${gt.window_days}-day median, travellers lane).`
      : `${!D.live ? 'Saved snapshot: n' : 'N'}o readings at ${pad2(h)}:00 for ${g.name}.`;
    $('pick-extra').textContent = $('pick-now').textContent = '';
    $('pick-cards').innerHTML = cards.map((c) => {
      if (!c.has) {
        const tags = [!D.live && 'saved'].filter(Boolean);
        const comTxt = c.hasCom ? `${fmtMin(c.com.median_delay_min)} min (median of ${c.com.n})` : 'No readings';
        return `<li class="card missing"><h3>${esc(c.name)}</h3>` +
          `<p class="v"><b>No readings</b>${tags.length ? `<span class="tags">${tags.map((t) => `<span class="tag">${t}</span>`).join('')}</span>` : ''}</p>` +
          `<p class="when">${pad2(h)}:00 · no readings</p>` +
          `<p class="com">Commercial: ${esc(comTxt)}</p></li>`;
      }
      const v = c.r.median_delay_min, n = c.r.n, delayed = v > 0, few = n < 5;
      const tags = [!D.live && 'saved', few && 'few readings'].filter(Boolean);
      const sample = `${pad2(h)}:00 · median of ${n} ${n === 1 ? 'reading' : 'readings'}`;
      const comTxt = c.hasCom ? `${fmtMin(c.com.median_delay_min)} min (median of ${c.com.n})` : 'No readings';
      return `<li class="card num${delayed ? ' delayed' : ''}"><h3>${esc(c.name)}</h3>` +
        `<p class="v"><b>${signMarkup('num', `${fmtMin(v)} min`)}</b>${tags.length ? `<span class="tags">${tags.map((t) => `<span class="tag">${t}</span>`).join('')}</span>` : ''}</p>` +
        `<p class="when">${esc(sample)}</p><p class="com">Commercial: ${esc(comTxt)}</p></li>`;
    }).join('');
    $('pick-fresh').textContent = !D.live
      ? `Saved snapshot from ${clock(toDate(seenAt()))}: showing ${pad2(h)}:00 medians from the last ${gt.window_days} days. Nothing here is current.`
      : `Showing ${pad2(h)}:00 medians from the last ${gt.window_days} days (${gt.days_with_readings ?? '—'} days with readings). Drag to Now or select "Back to now" for the latest estimates.`;
    if (fromUser && any) recordAha();
    return;
  }

  // Now: the usual wait at this hour, then the latest estimates with honest live / stale / failing / saved logic
  const usual = usualWaits(g), lead = usual.waits.some(Boolean);
  if (readout) readout.textContent = !hasHistory ? 'The clock covers Windsor–Detroit only.' : `Now · ${lead ? 'usual wait at this hour' : 'latest estimates'}`;
  const all = new Map([...s.latest, ...(s.compare?.latest || [])].map((r) => [`${r.crossing_id}|${r.direction}|${r.lane}`, r]));
  const cards = g.crossings.map((c) => {
    const r = all.get(`${c.crossing_id}|${pick.dir}|travellers`), com = all.get(`${c.crossing_id}|${pick.dir}|commercial`);
    const [kind, label, delayed] = words(r), u = r && updatedAt(r);
    return { name: c.display_name, r, com, kind, label, delayed, u, stale: !!u && (Date.now() - u.t) / 6e4 > STALE };
  });
  const v = verdict(cards);
  if (lead) cards.forEach((c, i) => { c.usual = usual.waits[i]; c.win = false; });
  const u = lead && usualVerdict(cards, usual);
  $('pick-verdict').className = `verdict ${lead ? 'pick' : v.k}`;
  $('pick-verdict').textContent = lead ? u.text : v.text;
  $('pick-extra').textContent = (lead ? u.extra : v.extra) || '';
  $('pick-now').textContent = lead ? [`${D.live ? 'Latest' : 'Saved'} ${who} estimates.`, v.text, v.extra].filter(Boolean).join(' ') : '';
  $('pick-cards').innerHTML = cards.map((c) => {
    const when = !c.u ? 'not in the latest collection'
      : `${who} ${c.u.stamped ? 'updated' : 'checked'} <time datetime="${c.u.t.toISOString()}" title="${esc(clock(c.u.t))}">${D.live ? `${span((Date.now() - c.u.t) / 6e4)} ago` : clock(c.u.t)}</time>`;
    const tags = [c.win && 'lowest reported', c.stale && D.live && 'stale', !D.live && 'saved'].filter(Boolean);
    const [, comLabel] = words(c.com);
    if (lead) {
      const w = c.usual, marks = [c.win && 'usually shortest', !D.live && 'saved'].filter(Boolean);
      return `<li class="card ${w ? `num${w.v > 0 ? ' delayed' : ''}` : 'missing'}${c.win ? ' win' : ''}"><h3>${esc(c.name)}</h3>` +
        `<p class="v"><b>${w ? signMarkup('num', `${fmtMin(w.v)} min`) : 'Too few days'}</b>${marks.length ? `<span class="tags">${marks.map((t) => `<span class="tag">${t}</span>`).join('')}</span>` : ''}</p>` +
        `<p class="when">${w ? `Usual, over ${w.days} ${{ weekday: 'weekdays', weekend: 'weekend days' }[usual.type] || 'days'}${w.top == null ? '' : `; highest ${fmtMin(w.top)} min`}` : 'Usual wait not known yet'}</p>` +
        `<p class="now">${D.live ? 'Latest' : 'Saved'}: <b>${esc(c.label)}</b>, ${when.replace(`${who} updated `, '').replace(`${who} `, '')}${c.stale && D.live ? ' <span class="tag">stale</span>' : ''}</p>` +
        `<p class="com">${D.live ? 'Latest' : 'Saved'} commercial: ${esc(comLabel)}</p></li>`;
    }
    const isDelayed = c.delayed && !(c.stale && D.live);
    return `<li class="card ${c.kind}${isDelayed ? ' delayed' : ''}${c.win ? ' win' : ''}${c.stale && D.live ? ' old' : ''}"><h3>${esc(c.name)}</h3>` +
      `<p class="v"><b>${signMarkup(c.kind, c.label)}</b>${tags.length ? `<span class="tags">${tags.map((t) => `<span class="tag">${t}</span>`).join('')}</span>` : ''}</p>` +
      `<p class="when">Travellers · ${when}</p><p class="com">Commercial: ${esc(comLabel)}</p></li>`;
  }).join('');
  // the three ages, kept apart: the agencies' updates, the last collection, the published export
  const ups = cards.filter((c) => c.u && c.u.stamped).map((c) => (Date.now() - c.u.t) / 6e4), k = D.manifest.cadence;
  $('pick-fresh').innerHTML = !D.live ? `Saved readings from ${esc(clock(toDate(seenAt())))}. Live data couldn't be used, so nothing here is current.`
    : [ups.length ? `Agency updates: ${span(Math.min(...ups))}${ups.length > 1 && span(Math.max(...ups)) !== span(Math.min(...ups)) ? ` to ${span(Math.max(...ups))}` : ''} ago` : '',
      `Last collection: ${span(age(seenAt()))} ago`, `Export published: ${span(age(D.manifest.generated_at))} ago`].filter(Boolean).join(' · ') +
      (D.status?.result === 'failure' ? `. The last run failed${D.status.failed_step ? ` at ${esc(D.status.failed_step)}` : ''}, so this is the last good export.` : '.') +
      (k?.runs_7d ? `<br>Collected ${k.runs_7d} times in the last 7 days, typically ${span(k.median_gap_minutes_7d)} apart; the longest gap was ${span(k.max_gap_minutes_7d)}.` : '');
}

function renderHead() {
  // "live" needs both a recent export and a recent poll behind it: the older of the two is the one shown
  const { manifest: m, status: st, live } = D, last = Math.max(age(m.generated_at), age(seenAt())), ran = `${span(last)} ago`;
  const [k, text] = !live ? ['snapshot', `readings of ${clock(toDate(seenAt()), { dateStyle: 'medium' })}, not current`]
    : st?.result === 'failure' ? ['failing', `the last run failed ${span(age(st.time))} ago; data from ${ran}`]
    : last > STALE ? ['delayed', `last run ${ran}`] : ['live', `last run ${ran}`];
  $('live-badge').innerHTML = `${badge(k)} ${esc(text)} · ${(+m.files.fct_wait_readings.rows || 0).toLocaleString('en-CA')} readings`;
}

// The last 7 days of runs as a strip: one tick per run that stored readings. The scheduler asks for two
// an hour; the empty stretches are the runs GitHub dropped, and the longest one is marked.
function runs(c) {
  const at = (c?.recent_runs || []).map(toDate).filter((d) => !isNaN(d));
  if (at.length < 2) return '';
  const end = D.live ? Date.now() : +at.at(-1), start = end - 6048e5, x = (t) => ((t - start) / 6048e3).toFixed(2);
  const seen = at.filter((t) => t >= start), edges = [...seen, end];
  let gap = 0, from = 0;
  edges.forEach((t, i) => { if (i && t - edges[i - 1] > gap) { gap = t - edges[i - 1]; from = +edges[i - 1]; } });
  let days = '';
  for (let t = end; t > start; t -= 864e5) days += `<span data-left="${x(t - 432e5)}">${clock(t - 432e5, { weekday: 'short' })}</span>`;
  return `<div class="runs" role="img" aria-label="${seen.length} runs in the last 7 days; the longest gap was ${span(gap / 6e4)}">` +
    `<b data-left="${x(from)}" data-width="${(gap / 6048e3).toFixed(2)}"></b>${seen.map((t) => `<i data-left="${x(t)}"></i>`).join('')}${days}</div>` +
    `<p class="note">Runs that stored readings over the last 7 days (${seen.length}). The schedule asks for two an hour; GitHub runs it best-effort. Shaded: the longest gap, ${span(gap / 6e4)}.</p>`;
}

function renderPipeline(tick) {
  const { manifest: m, status: st, live } = D, t = m.tests || {}, c = m.cadence, q = m.quality;
  const link = (url, text) => url ? `<a href="${esc(url)}">${esc(text)}</a>` : esc(text);
  $('pipeline').innerHTML = (!live ? `<p>A saved snapshot: readings up to ${esc(clock(toDate(seenAt())))}, exported ${esc(clock(toDate(m.generated_at), { dateStyle: 'medium' }))}` +
      `${m.data_sha ? ` from the data branch at <code>${esc(String(m.data_sha).slice(0, 7))}</code>` : ''}.<br>What follows describes that export, not the pipeline now.`
    : `<p>Last successful run: ${link(m.run_url, clock(toDate(m.generated_at)))} (${span(age(m.generated_at))} ago) ${age(m.generated_at) > STALE ? badge('delayed') : ''}<br>` +
    (!st ? 'Last attempt: status not available.'
      : st.result !== 'failure' ? `Last attempt: ${st.run_id === m.run_id ? 'the same run' : esc(clock(toDate(st.time)))}, succeeded.`
      : `Last attempt: ${link(st.run_url, clock(toDate(st.time)))} failed${st.failed_step ? ` at <code>${esc(st.failed_step)}</code>` : ''} ${badge('failing')}` +
        `${st.collected ? '<br>Its readings were stored and will be in the next successful run.' : ''}`)) +
    `</p><p>Tests in that run: ${t.pass ?? 0} passed, ${t.warn ?? 0} warned, ${t.error ?? 0} failed.</p>${runs(c)}`;
  if (tick) return;  // only the ages above change with time; the details keep their place (and any focus in them)
  const src = ['cbsa', 'cbp'].map((k) => {
    const s = m.sources[k] || {}, r = s.last_run;
    return `<li>${k === 'cbsa' ? 'CBSA (to Canada)' : 'U.S. CBP (to the US)'}: ` + (r
      ? `${r.crossings} crossings at the last check; updates a median of ${span(r.median_age_minutes ?? 0)} old, the oldest ${span(r.oldest_age_minutes ?? 0)}, ${r.older_than_2h} over 2 h` +
        `${r.stamped_ahead ? `; ${r.stamped_ahead} stamped later than the fetch` : ''}${r.rows - r.timed_rows ? `; ${r.rows - r.timed_rows} lanes with no update time (closed or pending)` : ''}`
      : `newest update ${s.newest_source_updated_at ? esc(clock(toDate(s.newest_source_updated_at))) : 'unknown'}`) + ` ${badge(s.freshness)}</li>`;
  }).join('');
  const hist = m.sources.cbsa_history?.metadata_modified;
  $('pipeline-more').innerHTML = `<ul>${src}${hist ? `<li>CBSA monthly service-standard history: last updated by CBSA ${esc(hist.slice(0, 10))}</li>` : ''}` +
    `${c?.runs_7d ? `<li>Schedule: twice an hour when GitHub runs it. Last 7 days: ${c.runs_7d} runs, typically ${span(c.median_gap_minutes_7d)} apart, at most ${span(c.max_gap_minutes_7d)}.</li>` : ''}` +
    `${q ? `<li>${q.excluded.reduce((a, e) => a + e.rows, 0)} stored rows left out of the tables for quality${q.excluded.map((e) => ` (${esc(e.source)} ${esc(e.reason)}: ${e.rows})`).join('')}; ` +
      `${q.fetch_timed_readings} readings timed by their fetch; ${q.revised_readings} revised by the agency.</li>` : ''}</ul>` +
    ((t.details || []).length ? `<p>Warnings in that run:</p><ul>${t.details.map((w) => `<li>${w.rows} × ${esc(w.text || w.name)} <code>${esc(w.name)}</code></li>`).join('')}</ul>`
      : (t.warnings || []).length ? `<ul>${t.warnings.map((w) => `<li><code>${esc(w)}</code></li>`).join('')}</ul>` : '');
}

// The pipeline as four steps, each with a number from the last run.
function renderHow() {
  const { files: f, cost: c = {}, tests: t = {}, cadence: k } = D.manifest, n = (v) => (+v || 0).toLocaleString('en-CA');
  const total = (t.pass ?? 0) + (t.warn ?? 0) + (t.error ?? 0), parquet = Object.values(f).filter((v) => v.url.endsWith('.parquet')).length;
  $('how').innerHTML = [
    ['Fetch', `${n(f.dim_crossing.rows)} crossings`, `A scheduled GitHub Actions job downloads both agencies' feeds and checks them before anything is stored${k?.median_gap_minutes_7d ? `. GitHub runs it best-effort: lately about every ${span(k.median_gap_minutes_7d)}` : ''}.`],
    ['Model', `${n(f.fct_wait_readings.rows)} readings`, 'dbt models on DuckDB match the crossings across the two feeds and resolve each local time to its zone. <a href="https://brettadams.ca/border-waits-pipeline/docs/">Lineage and column docs</a>'],
    ['Test', `${n(t.pass)} of ${n(total)} passed`, `${n(t.warn)} warned and are listed under Pipeline health. A failed test stops the deploy.`],
    ['Publish', `${parquet} Parquet files`, c.run_seconds != null && c.snapshot_bytes_added != null
      ? `Content-hashed, with a manifest, on GitHub Pages. A run takes ${Math.round(c.run_seconds)} s on a free runner and adds ${(c.snapshot_bytes_added / 1024).toFixed(1)} KB.`
      : 'Content-hashed, with a manifest, on GitHub Pages.'],
  ].map(([h, v, p]) => `<div><h3>${h}</h3><b>${v}</b><p>${p}</p></div>`).join('');
}

function pickers() {
  const s = D.summary, g = s.chart || {}, keep = $('pick-crossing').value;
  $('pick-crossing').innerHTML = s.crossings.map((c) => `<option value="${esc(c.crossing_id)}">${esc(c.display_name)}</option>`).join('');
  if (keep) return void ($('pick-crossing').value = keep);
  // Open on the series with the most well-supported hours, so the first chart shows what data there is.
  const best = {};
  for (const r of s.by_hour) if ((r.valid_days ?? r.days) >= (g.min_days_solid ?? 7)) { const k = `${r.crossing_id}|${r.direction}|${r.lane}`; best[k] = (best[k] || 0) + 1; }
  const top = Object.keys(best).sort((a, b) => best[b] - best[a])[0];
  if (top) [$('pick-crossing').value, $('pick-direction').value, $('pick-lane').value] = top.split('|');
}

function state(note, retry, saved) {
  $('data-note').textContent = note;
  $('retry').hidden = !retry;
  $('use-saved').hidden = !saved;
  for (const id of ['now', 'hours', 'pick']) $(id).setAttribute('aria-busy', 'false');
}

let loading = 0;  // bumped by each start(): a load that a later one replaced draws nothing
async function start(want) {
  const mine = ++loading;
  for (const id of ['now', 'hours', 'pick']) $(id).setAttribute('aria-busy', 'true');
  $('retry').hidden = $('use-saved').hidden = true;
  if (D) $('data-note').textContent = 'Loading…';
  let next = null, why = '';
  // a slow live feed is said to be slow well before DEADLINE, with the snapshot one click away
  const slow = want !== 'saved' && setTimeout(() => {
    if (mine !== loading) return;
    $('data-note').textContent = 'Still waiting for the live feed…';
    $('use-saved').hidden = !!D && !D.live;  // not offered while the snapshot is what is on screen
  }, SLOW);
  if (want !== 'saved') try { next = await load(LIVE, true); } catch (e) { why = e.message; }
  clearTimeout(slow);
  if (mine !== loading) return;
  if (!next) try { next = { ...await load(SAVED, false), why }; } catch (e) {
    if (mine !== loading) return;
    if (!D) { $('live-badge').textContent = 'No data loaded.'; $('now-note').textContent = 'The readings could not be loaded.'; }
    return state(`Couldn't load the readings (live data: ${why || 'not tried'}; saved snapshot: ${e.message}).${D ? ' Still showing what was loaded before.' : ''}`, true);
  }
  if (mine !== loading) return;
  const before = D;
  D = next;
  const { summary: s, manifest: m, live } = D;
  try {
    pickers(); renderHead(); renderPick(); renderLanes(); renderNow(); renderHeat(); renderChart(); renderPipeline(); renderHow();
    $('collecting').textContent = live && s.latest.length && time(m.collecting_since) ? `Collecting since ${clock(toDate(m.collecting_since), { dateStyle: 'medium' })}.` : '';
  } catch (e) {  // the contract check should make this unreachable; if it isn't, say so rather than leave half a page
    D = before;
    return state(`Couldn't show the ${live ? 'live data' : 'saved snapshot'} (${e.message}).`, true, live);
  }
  $('sql-load').disabled = false;
  if (sql) sql.start(D).catch(() => {});  // the console follows the data that is on screen
  // kept to a line: the badge above already says which snapshot is showing, and a tall notice would push the page down
  state(live ? (s.latest.length ? '' : 'The pipeline has published no readings yet.')
    : want === 'saved' ? 'Showing the saved snapshot.' : `Live data couldn't be loaded (${why}).`,
  !live, live && !s.latest.length);
}

function setHour(h, fromUser) {
  pick.hour = h;
  if (fromUser) recordStart();
  if (D) { renderPick(fromUser); syncLanesActive(); }
}

$('retry').addEventListener('click', () => start());
// native radios: arrow keys move within a group, and the choice is kept in the address for sharing
$('pick').addEventListener('change', (e) => {
  if (!e.target.matches('input[type=radio]')) return;
  pick[e.target.name === 'to' ? 'dir' : 'region'] = e.target.value;
  const q = new URLSearchParams(location.search);
  q.set('to', pick.dir); q.set('region', pick.region);
  history.replaceState(null, '', `?${q}${location.hash}`);
  recordStart();
  if (D) { renderPick(true); renderLanes(); }
});
$('clock-slider').addEventListener('input', (e) => setHour(Number(e.target.value), true));
$('clock-now').addEventListener('click', () => {
  setHour(-1, true);
  $('clock-slider').focus();
});
$('lanes').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-h]');
  if (!b || b.disabled) return;
  setLaneTabindex(+b.dataset.row, +b.dataset.h);
  setHour(+b.dataset.h, true);
});
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[data-proof-dest]');
  if (!a) return;
  const destination = a.dataset.proofDest, slot = a.dataset.proofSlot;
  if (destination && slot) trackEvent('proof_open', { project_id: 'border-waits', destination, slot });
});
$('lanes').addEventListener('keydown', (e) => {
  const b = e.target.closest('button[data-h]');
  if (!b || b.disabled || !D) return;
  const rows = D.summary.crossings.length;
  let row = +b.dataset.row, h = +b.dataset.h;
  if (e.key === 'ArrowRight') h = Math.min(23, h + 1);
  else if (e.key === 'ArrowLeft') h = Math.max(0, h - 1);
  else if (e.key === 'ArrowDown') row = Math.min(rows - 1, row + 1);
  else if (e.key === 'ArrowUp') row = Math.max(0, row - 1);
  else if (e.key === 'Home') h = 0;
  else if (e.key === 'End') h = 23;
  else return;
  e.preventDefault();
  setLaneTabindex(row, h);
  $('lanes').querySelector(`.lane-cell[data-row="${row}"][data-h="${h}"]`)?.focus();
});
$('use-saved').addEventListener('click', () => start('saved'));
for (const k of ['crossing', 'direction', 'lane']) $('pick-' + k).addEventListener('change', () => D && renderChart());
$('heat').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  [$('pick-crossing').value, $('pick-direction').value, $('pick-lane').value] = b.dataset.k.split('|');
  renderChart();
  reveal($('chart'), $('chart-read'));
});
// On a phone the chart sits a screen below the grid: bring it and its readout into view, without moving focus.
function reveal(first, last) {
  const top = first.getBoundingClientRect().top, bottom = last.getBoundingClientRect().bottom;
  const dy = bottom > innerHeight ? Math.min(bottom - innerHeight + 8, top - 8) : top < 0 ? top - 8 : 0;
  if (dy) scrollBy({ top: dy, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
}
new ResizeObserver(() => D && renderChart()).observe($('chart'));
// Ages are recomputed from what is already loaded; nothing is downloaded again.
setInterval(() => { if (D) { renderHead(); renderPick(); renderNow(); renderPipeline(true); } }, 30000);
$('sql-load').addEventListener('click', async () => {
  const b = $('sql-load');
  b.disabled = true;
  $('sql-status').textContent = 'Loading DuckDB…';  // also clears the message of an earlier failed try
  try {
    sql = await import('./sql-console.js');
    await sql.start(D, (text) => { b.textContent = text; });
  } catch (e) {
    $('sql-status').textContent = `Couldn't start the SQL console: ${e.message}`;
    b.textContent = 'Try loading DuckDB again';
    b.disabled = false;
  }
});
start();
