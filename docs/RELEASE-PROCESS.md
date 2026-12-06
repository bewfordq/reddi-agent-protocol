# Release process: main, release branches and tags

Owner decision, 6 December 2026. Production (mainnet) changes only when we promote it.
`main` keeps moving (features, Dependabot, design and database work) without deploying
anything that real users or real money touch.

## Names

| Thing | What it is | Moves? |
| --- | --- | --- |
| `main` | Where all work lands, by squash-merged PR. Builds the devnet services and previews. | Yes |
| `release/1.0` | What production runs. Every production Vercel project builds from it. | Only by PR |
| `v1.0.0`, `v1.0.1`, … | One tag per promotion, on the release branch commit that went live. | Never |

`v1.0.0` is commit `5d16110` (PR #1347), what every production Vercel deployment ran on
6 December 2026. The mainnet program source in it is unchanged since `83045ee` (deploy record
#1323, `mainnet.json` #1324). Supabase migrations applied: through `20261130090000`.

Only branches named `release/<major>.<minor>` count. Older branches such as
`release/kit-0.4.0` or `release/records-83045ee` are ordinary work branches.

## Which Vercel projects follow which branch

| Production branch `release/1.0` (mainnet, public) | Production branch `main` (devnet) |
| --- | --- |
| `reddi-agent-protocol` (app.agent-protocol.reddi.tech) | `rap-devnet-app` (devnet.agent-protocol.reddi.tech) |
| `rap-marketing` (agent-protocol.reddi.tech) | `rap-providers` (devnet providers) |
| `rap-providers-mainnet` | `rap-studio-providers` (devnet Studio desks) |
| `rap-budget-signer-mainnet` | `rap-budget-signer` (devnet) |
| `rap-budget-watch-mainnet` | `rap-budget-watch-devnet` |
| | `rap-budget-judge` (devnet judge; moves to the left when a mainnet judge uses it) |

The build-skip rule (`scripts/vercel-ignore-build.sh`, PR #1347) still applies on every
branch: a project builds only when its own files changed since its last deployment.

## Ship a change to production (promotion)

1. Let it land on `main` and run on devnet first.
2. Open a PR from `main` into `release/1.0`. CI runs the same gates as on `main`.
   Read the diff: it is exactly what production will get.
3. Merge it with **Create a merge commit** (not squash), so `main` and the release branch
   share history and the next promotion shows only new work.
4. Vercel builds the production projects whose files changed. Check each production URL
   (the hourly site check, `/api/health` where a project has one).
5. Tag the merged commit `v1.0.<n+1>` and push the tag.

To promote only part of `main`, branch from `release/1.0`, cherry-pick the commits, and open
that branch as the PR instead.

## Hotfix

1. Branch `hotfix/<topic>` from `release/1.0`, fix, open a PR into `release/1.0`, merge, tag.
2. Open a second PR with the same fix into `main` (cherry-pick), so the next promotion keeps it.

## Rollback

- Vercel: Instant Rollback to the previous production deployment in the project's
  Deployments page (or `vercel rollback`). This does not change Git.
- Git: revert the promotion merge on `release/1.0` by PR, then tag.

## What is gated to the release branch

- **npm packages**: `release-packages.yml` publishes only when dispatched from
  `release/<major>.<minor>`, and still waits for the owner's approval in the `npm-release`
  environment. A dispatch from `main` runs the dry run only.
- **Supabase migrations** (applied by hand, never by CI): apply only migrations that are on
  the release branch, after their promotion PR merges, and before the app build that needs
  them goes live. A migration on `main` can be tried on a branch database or locally, not
  on the production project.
- **Solana programs**: never deployed by CI. A program upgrade is promoted like any other
  change, then deployed by hand under the mainnet runbook with the owner's typed go and the
  Squads vault as upgrade authority.

## Repository settings (owner, on GitHub)

- Ruleset "Protect release branches" on `refs/heads/release/[0-9]*`: block deletion and
  force pushes, require a pull request (merge commits allowed), require the same status
  checks as `main`.
- Ruleset "Protect version tags" (tag target, `refs/tags/v*`): block deletion, update and
  force pushes, so a version tag never moves.
- The `npm-release` environment's deployment branches must include `release/[0-9]*`.
