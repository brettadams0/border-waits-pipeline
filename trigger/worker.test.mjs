// node --test trigger/       GitHub is a fake here: no network, no token.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as entry from './worker.mjs';
import { check, daysLeft, DUE_MIN, STUCK_MIN } from './check.mjs';

const worker = entry.default;

const NOW = Date.parse('2026-12-20T12:00:00Z');
const TOKEN = 'not-a-real-token';
const run = (minAgo, status = 'completed', conclusion = 'success', id = 1) =>
  ({ id, status, conclusion, created_at: new Date(NOW - minAgo * 60_000).toISOString() });
const json = (status, body, headers = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers });

/** GitHub with these runs. `list` and `dispatch` replace its answers. */
function github(runs, { list, dispatch } = {}) {
  const calls = [];
  const lines = [];
  const fetch = async (url, init) => {
    calls.push({ url, ...init });
    if (init.method === 'POST') return dispatch ? dispatch() : json(200, { workflow_run_id: 99 });
    return list ? list() : json(200, { total_count: runs.length, workflow_runs: runs });
  };
  const log = { log: (s) => lines.push(s), warn: (s) => lines.push(`WARN ${s}`) };
  return { calls, lines, posts: () => calls.filter((c) => c.method === 'POST').length,
    check: (env = { GITHUB_TOKEN: TOKEN }) => check(env, { fetch, now: NOW, log }) };
}

test('overdue: one dispatch of the workflow on main, and the run it made is logged', async () => {
  const g = github([run(190), run(400)]);
  assert.deepEqual(await g.check(), { action: 'dispatch', status: 200, run: 99 });
  const post = g.calls.find((c) => c.method === 'POST');
  assert.equal(post.url, 'https://api.github.com/repos/brettadams0/border-waits-pipeline/actions/workflows/pipeline.yml/dispatches');
  assert.deepEqual(JSON.parse(post.body), { ref: 'main' });
  assert.equal(post.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(g.posts(), 1);
  assert.deepEqual(g.lines, ['dispatched: status 200, run 99; the last start was 190 min ago']);
});

test('a recent start waits, whoever made it and however it ended', async () => {
  for (const r of [run(1), run(DUE_MIN - 1), run(10, 'completed', 'failure')]) {
    const g = github([r, run(300)]);
    assert.equal((await g.check()).action, 'wait');
    assert.equal(g.posts(), 0);
  }
});

test('checks every 5 minutes give a start every 30 when GitHub makes none', async () => {
  // a run is created a few seconds after the check that dispatched it
  for (const [min, action] of [[24.9, 'wait'], [29.9, 'dispatch']]) assert.equal((await github([run(min)]).check()).action, action);
});

test('an active run is left alone, and one that never ends is reported instead of dispatched over', async () => {
  for (const status of ['queued', 'in_progress', 'waiting', 'pending', 'requested']) {
    const g = github([run(40, status, null), run(300)]);
    assert.equal((await g.check()).action, 'wait');
    assert.equal(g.posts(), 0);
  }
  const stuck = github([run(5), run(STUCK_MIN + 1, 'in_progress', null, 7)]);
  await assert.rejects(stuck.check(), /run 7 has been active for 61 min/);
  assert.equal(stuck.posts(), 0);
});

test('no runs yet: dispatch', async () => assert.equal((await github([]).check()).action, 'dispatch'));

test('an empty 204 answer to the dispatch is accepted, with the run unknown', async () => {
  const g = github([run(60)], { dispatch: () => json(204, null) });
  assert.deepEqual(await g.check(), { action: 'dispatch', status: 204, run: null });
});

test('when the runs cannot be read, nothing is dispatched and the check fails', async () => {
  const answers = [
    ...[301, 401, 403, 404, 429, 500, 503].map((s) => () => json(s, { message: 'no' })),
    () => json(200, { message: 'odd' }),
    () => new Response('<html>', { status: 200 }),
    () => json(200, { workflow_runs: [{ id: 1, status: 'completed' }] }),
    () => { throw new TypeError('network'); },
  ];
  for (const list of answers) {
    const g = github([], { list });
    await assert.rejects(g.check());
    assert.equal(g.posts(), 0);
  }
});

test('a refused dispatch fails the check, is not repeated, and never names the token', async () => {
  for (const status of [401, 403, 404, 422, 429, 500, 502]) {
    const g = github([run(60)], { dispatch: () => json(status, { message: 'refused' }, { 'retry-after': '60' }) });
    await assert.rejects(g.check(), (e) => {
      assert.match(e.message, new RegExp(`answered ${status} to POST: refused \\(retry after 60 s\\)`));
      assert.ok(!e.message.includes(TOKEN));
      return true;
    });
    assert.equal(g.posts(), 1);
  }
});

test('no token: no request is made', async () => {
  const g = github([run(60)]);
  await assert.rejects(g.check({}), /GITHUB_TOKEN secret is not set/);
  assert.equal(g.calls.length, 0);
});

test('the last two weeks of the token are warned about', async () => {
  const expires = (header) => github([run(1)], { list: () => json(200, { workflow_runs: [run(1)] }, { 'github-authentication-token-expiration': header }) });
  const soon = expires('2027-01-03 12:00:00 UTC');
  await soon.check();
  assert.match(soon.lines[0], /^WARN the GitHub token expires in 14 days/);
  const later = expires('2027-01-04 13:00:00 UTC');
  await later.check();
  assert.deepEqual(later.lines, []);
  assert.equal(daysLeft('2026-12-21 07:00:00 -0500', NOW), 1);
  assert.equal(daysLeft(null, NOW), null);
});

test('only a mock on this machine can stand in for GitHub', async () => {
  for (const base of ['https://example.test', 'http://127.0.0.1.example.test']) {
    const g = github([run(60)]);
    await assert.rejects(g.check({ GITHUB_TOKEN: TOKEN, GITHUB_API: base }), /local mock only/);
    assert.equal(g.calls.length, 0);
  }
});

test('the cron handler uses the scheduled time and passes failures on', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => json(500, { message: 'down' }));
  await assert.rejects(worker.scheduled({ scheduledTime: NOW }, { GITHUB_TOKEN: TOKEN }), /answered 500 to GET: down/);
});

test('the entry exports its handler only, or the runtime will not start it', () => assert.deepEqual(Object.keys(entry), ['default']));

test('re-reads runs right before dispatching and skips if another run appeared', async () => {
  // 1. A run becomes active between the first read and dispatch
  let n = 0;
  const activeRace = github([], {
    list: () => json(200, { workflow_runs: ++n === 1 ? [run(60)] : [run(0, 'queued', null, 42), run(60)] }),
  });
  assert.deepEqual(await activeRace.check(), { action: 'wait', reason: 'a run is active' });
  assert.equal(activeRace.calls.filter((c) => c.method === 'GET').length, 2);
  assert.equal(activeRace.posts(), 0);

  // 2. A recent completed run appears between the first read and dispatch
  let m = 0;
  const recentRace = github([], {
    list: () => json(200, { workflow_runs: ++m === 1 ? [run(60)] : [run(2, 'completed', 'success', 43), run(60)] }),
  });
  assert.deepEqual(await recentRace.check(), { action: 'wait', reason: 'a run started recently' });
  assert.equal(recentRace.calls.filter((c) => c.method === 'GET').length, 2);
  assert.equal(recentRace.posts(), 0);

  // 3. If the confirmation read fails, do not dispatch
  let k = 0;
  const failedConfirm = github([], {
    list: () => (++k === 1 ? json(200, { workflow_runs: [run(60)] }) : json(500, { message: 'boom' })),
  });
  await assert.rejects(failedConfirm.check(), /answered 500 to GET/);
  assert.equal(failedConfirm.posts(), 0);

  // 4. Token expiry warning is logged only once even when two GETs run before dispatch
  const warnOnce = github([], {
    list: () => json(200, { workflow_runs: [run(60)] }, { 'github-authentication-token-expiration': '2027-01-03 12:00:00 UTC' }),
  });
  assert.equal((await warnOnce.check()).action, 'dispatch');
  assert.equal(warnOnce.calls.filter((c) => c.method === 'GET').length, 2);
  assert.equal(warnOnce.lines.filter((l) => l.startsWith('WARN ')).length, 1);
});

test('the Worker has no public address and checks every 5 minutes', () => {
  const text = readFileSync(new URL('./wrangler.jsonc', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const c = JSON.parse(text);
  assert.deepEqual([c.workers_dev, c.preview_urls, c.routes, c.triggers.crons], [false, false, undefined, ['*/5 * * * *']]);
  assert.ok(!('vars' in c));
});
