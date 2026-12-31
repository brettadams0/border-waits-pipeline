// Starts the pipeline when GitHub's own schedule hasn't (README.md here says why, and how to deploy it).
//
// Every 5 minutes: read the newest runs of pipeline.yml on main. If one is active, or the newest started less than
// DUE_MIN ago, do nothing. Otherwise dispatch the workflow once. The run list is the only state, so an uncertain
// dispatch is never repeated blindly: the next check sees whether it made a run. A failed run counts as a start,
// so a feed that is down is asked again after half an hour, not every five minutes.

const REPO = 'brettadams0/border-waits-pipeline';
const WORKFLOW = 'pipeline.yml';
const MIN = 60_000;
export const DUE_MIN = 28;        // under 30, so the check 30 minutes after a start dispatches the next one
export const STUCK_MIN = 60;      // a normal run takes a few minutes
export const WARN_DAYS = 14;      // the token's last days

/** Only a mock on this machine may stand in for GitHub: the token goes wherever this points. */
function apiBase(env) {
  if (!env.GITHUB_API) return 'https://api.github.com';
  const u = new URL(env.GITHUB_API);
  if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') throw new Error('GITHUB_API is for a local mock only');
  return u.origin;
}

/** GitHub sends "2027-03-20 04:00:00 UTC" (or an offset). Returns whole days left, or null when there is no date. */
export function daysLeft(header, now) {
  const t = Date.parse(header ?? '');
  return Number.isNaN(t) ? null : Math.floor((t - now) / (24 * 60 * MIN));
}

async function call(path, init, { env, fetch }) {
  const res = await fetch(`${apiBase(env)}/repos/${REPO}/actions/workflows/${WORKFLOW}${path}`, {
    ...init,
    redirect: 'manual',           // a redirect is an error here; the token is not sent on to another address
    signal: AbortSignal.timeout(20_000),
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      'Content-Type': 'application/json',
      'User-Agent': 'border-waits-trigger',
      'X-GitHub-Api-Version': '2026-03-10',
    },
  });
  const body = await res.json().catch(() => null);          // 204 has none, and a proxy's error page isn't JSON
  if (res.status !== 200 && res.status !== 204) {
    const wait = res.headers.get('retry-after');
    throw new Error(`GitHub answered ${res.status} to ${init.method}: ${body?.message ?? 'no message'}${wait ? ` (retry after ${wait} s)` : ''}`);
  }
  return { status: res.status, headers: res.headers, body };
}

async function readState(io, now) {
  const { body, headers } = await call('/runs?branch=main&per_page=5', { method: 'GET' }, io);
  if (!Array.isArray(body?.workflow_runs)) throw new Error('the run list has no workflow_runs');
  const ages = body.workflow_runs.map((r) => ({ id: r.id, active: r.status !== 'completed', min: (now - Date.parse(r.created_at)) / MIN }));
  if (ages.some((r) => !Number.isFinite(r.min))) throw new Error('a run in the list has no start time');

  const active = ages.find((r) => r.active);
  if (active) {
    if (active.min > STUCK_MIN) throw new Error(`run ${active.id} has been active for ${Math.round(active.min)} min; not starting another`);
    return { headers, wait: { action: 'wait', reason: 'a run is active' } };
  }
  const newest = ages.length ? Math.min(...ages.map((r) => r.min)) : Infinity;
  if (newest < DUE_MIN) return { headers, wait: { action: 'wait', reason: 'a run started recently' } };
  return { headers, wait: null, newest };
}

/** One check. Throws on anything unexpected, which marks the cron event as failed in Cloudflare's list. */
export async function check(env, { fetch = globalThis.fetch, now = Date.now(), log = console } = {}) {
  if (!env.GITHUB_TOKEN) throw new Error('the GITHUB_TOKEN secret is not set');
  const io = { env, fetch };
  const first = await readState(io, now);

  const days = daysLeft(first.headers.get('github-authentication-token-expiration'), now);
  if (days !== null && days <= WARN_DAYS) log.warn(`the GitHub token expires in ${days} days: rotate it (trigger/README.md)`);
  if (first.wait) return first.wait;

  // Read the run list again right before dispatching to narrow the race with another check or GitHub's schedule.
  const confirm = await readState(io, now);
  if (confirm.wait) return confirm.wait;

  const sent = await call('/dispatches', { method: 'POST', body: JSON.stringify({ ref: 'main' }) }, io);
  const run = sent.body?.workflow_run_id ?? null;
  log.log(`dispatched: status ${sent.status}, run ${run ?? 'unknown'}; the last start was ${Number.isFinite(confirm.newest) ? `${Math.round(confirm.newest)} min ago` : 'never'}`);
  return { action: 'dispatch', status: sent.status, run };
}
