# Budget watcher timer and outside monitor (Cloudflare Worker)

The Budget watcher (`/api/cron/budget-watch`) and the sandbox providers' slice sweep
(`/api/cron/sandbox-budgets`) and the Budget job recorder (`/api/cron/budget-jobs`) need to run every 5 minutes. GitHub's schedule for
`.github/workflows/budget-watch.yml` is best effort and ran hours apart in practice, and
the app's Vercel plan runs crons daily only. This Worker is the timer: a cron trigger
that calls these routes with the app's `CRON_SECRET`. It sits outside the app's Vercel
project, so a fault in that project does not also stop the timer.

- `worker.js`: the Worker. It logs status codes and counts only. Once the Worker has
  `DEVNET_APP_ORIGIN` and `DEVNET_APP_CRON_SECRET`, the sandbox sweep calls the separate
  devnet app (#1203) with that app's secret instead of the main app.
- `wrangler.toml`: name `rap-budget-watch`, cron `*/5 * * * *`, no public URL.
- `setup.sh`: owner-run. Makes a fresh cron secret, stores it in 1Password
  (item "RAP Budget watcher cron secret"), sets it on the app, in GitHub Actions and on
  the Worker, deploys the Worker, redeploys the app and checks the result.

```bash
bash ops/budget-watch-worker/setup.sh
```

Run it again to rotate the secret. The GitHub workflow stays as a second, slower timer
and for runs by hand. The hourly uptime check reads `/api/cron/budget-watch/health` and
opens an issue when no complete pass happened in 15 minutes.

A Worker run that fails throws, so it shows as an error in the Worker's metrics;
Cloudflare can email on errors (Notifications > Workers).

## Outside monitor (#1208)

After the passes, the Worker reads each watcher's public health route and pages the owner
when a watcher is behind its alert promise: by phone push through a private ntfy topic
(`NTFY_TOPIC`) and by email through its own Resend key (`RESEND_API_KEY`,
`MONITOR_EMAIL_TO`, `MONITOR_EMAIL_FROM`). It also calls the watcher's own projects
(`apps/budget-watch`) once `WATCH_ORIGIN` / `WATCH_CRON_SECRET` (devnet) or
`WATCH_MAINNET_ORIGIN` / `WATCH_MAINNET_CRON_SECRET` (mainnet) are set. The settings, the
promise and the paging rule are in `docs/BUDGET-WATCHER.md`. `setup.sh` does not set these
yet: set them with `npx wrangler secret put <NAME>` in this folder.

## Judge passes (#1210)

Every other run (every 10 minutes) the Worker also calls each judge's pass, `/api/cron/judge`, once
`JUDGE_ORIGIN` / `JUDGE_CRON_SECRET` (devnet, `rap-budget-judge`) or `JUDGE_MAINNET_ORIGIN` /
`JUDGE_MAINNET_CRON_SECRET` (mainnet judge project) are set; the secret is that project's
`BUDGET_JUDGE_CRON_SECRET`. A failed judge pass fails the run. The GitHub workflow
`budget-judge-pass.yml` stays as a slower second timer for the devnet judge and for runs by hand: its
schedule fired only every few hours on 30 November 2026.
