# Backup trigger

A Cloudflare Worker that starts `pipeline.yml` when GitHub's schedule hasn't. It checks every 5 minutes and
dispatches the workflow once when no run is active and the newest one on `main` started 28 or more minutes ago.

**Not deployed yet.** It needs a GitHub token only the repository's owner can make: see the steps below.
Until then the pipeline runs on GitHub's schedule alone.

## Why

In the 7 days to 2026-12-30 04:43 UTC, GitHub made 53 of the 336 scheduled starts. The median gap between runs was
199 minutes and the longest 427. GitHub documents this: scheduled runs [can be delayed, and queued jobs may be
dropped](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)
at busy times. A `workflow_dispatch` starts a run on request instead of waiting for the schedule.

| Option | Result |
|---|---|
| **Cloudflare Worker cron** | Chosen. Free plan covers it; the logic is in this repo and tested; the token stays in an account the owner already has. |
| Move the cron minutes | No cost or token, but :17 and :47 already avoid the start of the hour, the busiest time. |
| Vercel Hobby cron | Once a day at most. |
| Google Cloud Scheduler | Would work, but adds a billing account for the same result. |
| cron-job.org | Free, but a third party would hold the token, and it can't check for a recent run first. |

GitHub's schedule stays on. The two don't pile up: a run GitHub starts resets the Worker's clock, and
`concurrency: pipeline` keeps runs in order.

## What it does when something fails

- **It can't read the run list:** it dispatches nothing and the check fails. The next check is 5 minutes later.
- **The dispatch is refused or times out:** the check fails. It isn't repeated at once; the next check reads the run list
  first, so a dispatch that did go through isn't doubled.
- **Two checks (or a check and GitHub's schedule) overlap:** before dispatching, the Worker reads the run list a second time
  and backs off if a run appeared in the meantime. Because the Worker keeps no state of its own, a small race window remains
  if two dispatches happen before either run shows up in the list. That would queue one extra pipeline run right behind the
  first; `concurrency: pipeline` runs them in order, and the publish and deploy guards keep the newer export.
- **A pipeline run fails:** that run still counts as a start, so a feed that is down is asked again after half an hour.
- **A run has been active for over an hour:** the check fails and no other run is started.
- **The token expires:** checks warn in the log from 14 days before, then fail with 401. GitHub's schedule carries on,
  so the page keeps updating, only less often.
- **Cloudflare is down:** the same. Cloudflare gives no delivery guarantee for cron triggers.

A failed check shows as an error under Workers & Pages → border-waits-trigger → Settings → Trigger events → View events,
and its message is in the Worker's logs. Nothing emails anyone.

## Deploy (once)

1. **Make the token:** GitHub → Settings → Developer settings → Fine-grained tokens → Generate new token.
   - Resource owner: `brettadams0`. Expiration: 90 days or less.
   - Repository access: *Only select repositories* → `border-waits-pipeline`.
   - Repository permissions: **Actions: Read and write**. GitHub adds Metadata: read. Nothing else.

   This is the narrowest scope that can dispatch a workflow. It can also cancel, re-run and delete this repo's runs and
   turn its workflows off. It can't read or change code or secrets, or reach another repository.
2. In a terminal of your own, from the repository root:
   ```sh
   npx wrangler@4 deploy --config trigger/wrangler.jsonc
   npx wrangler@4 secret put GITHUB_TOKEN --config trigger/wrangler.jsonc     # paste the token at the prompt
   ```
   Checks between the two commands fail with "secret is not set"; that is expected.
3. Put a reminder in your calendar for a week before the token expires.
4. **Check it.** New schedules can take 15 minutes to start. `npx wrangler@4 tail border-waits-trigger` shows each check, and
   within about half an hour `gh run list --workflow pipeline.yml --event workflow_dispatch` lists a run it made.

After 7 days, look at `cadence` in the published `manifest.json`. The aim is `median_gap_minutes_7d` of 35 or less and
`max_gap_minutes_7d` of 120 or less.

**Rotate the token:** make a new one as in step 1, run the `secret put` command again, then delete the old token.

**Turn it off:** delete the token on GitHub (this stops it at once), then `npx wrangler@4 delete --config trigger/wrangler.jsonc`.

## Test

```sh
node --test trigger/worker.test.mjs      # GitHub is a fake: no network, no token
npx wrangler@4 deploy --dry-run --config trigger/wrangler.jsonc
```

To run it in the real runtime against a mock of GitHub on this machine, use `wrangler dev --test-scheduled` with
`--var GITHUB_API:http://127.0.0.1:<port> --var GITHUB_TOKEN:placeholder`. `GITHUB_API` is refused for any other host.
