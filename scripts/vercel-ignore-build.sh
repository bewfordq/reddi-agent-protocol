#!/usr/bin/env bash
# Vercel "Ignored Build Step" for every RAP project built from this repository.
#
# About a dozen Vercel projects are linked to this one repository, and without
# this check every push to any branch builds all of them. Build CPU minutes were
# ~75% of the Vercel bill in Nov-Dec 2026 (thread "Get Vercel spend under
# control"). Each project's vercel.json calls this script with its profile name.
#
# Vercel's contract: exit 0 = skip the build, exit 1 = build.
# Anything unexpected (unknown profile, missing history) builds, so a deploy is
# never lost to this check.
#
# Usage: bash scripts/vercel-ignore-build.sh <profile>
#   profiles: app, marketing, budget-judge, budget-signer, budget-watch,
#             providers, studio-providers

set -u

profile="${1:-}"
ref="${VERCEL_GIT_COMMIT_REF:-}"

cd "$(git rev-parse --show-toplevel 2>/dev/null || echo .)" || exit 1

# Dependabot branches never need a Vercel preview: CI tests the bump, and the
# merge to main builds whatever it touches.
case "$ref" in
  dependabot/*)
    echo "skip: dependabot branch $ref"
    exit 0
    ;;
esac

# Paths that, when changed, mean this project must build. The script itself and
# the project's vercel.json are always included.
budget_shared=(lib config packages/agent-protocol packages/x402-solana
  package.json package-lock.json tsconfig.json)
kit_shared=(packages/provider-kit packages/x402-solana packages/agent-protocol)

case "$profile" in
  app)
    # The root Next.js app (projects reddi-agent-protocol and rap-devnet-app):
    # everything except folders it never builds from.
    paths=(. ':(exclude)apps' ':(exclude)ops' ':(exclude)docs'
      ':(exclude)programs' ':(exclude)archive' ':(exclude)experiments'
      ':(exclude)pilots' ':(exclude)pitch' ':(exclude)spdd'
      ':(exclude).github' ':(exclude)deploy')
    ;;
  marketing) paths=(apps/marketing) ;;
  budget-judge) paths=(apps/budget-judge "${budget_shared[@]}") ;;
  budget-signer) paths=(apps/budget-signer "${budget_shared[@]}") ;;
  budget-watch) paths=(apps/budget-watch "${budget_shared[@]}") ;;
  providers) paths=(apps/providers deploy/first-party-providers "${kit_shared[@]}") ;;
  studio-providers) paths=(apps/studio-providers deploy/studio-providers "${kit_shared[@]}") ;;
  *)
    echo "build: unknown profile '$profile'"
    exit 1
    ;;
esac
paths+=(scripts/vercel-ignore-build.sh)

# Compare with the last commit this project deployed on this branch when Vercel
# gives it and the shallow clone has it; else with the parent commit.
base=""
prev="${VERCEL_GIT_PREVIOUS_SHA:-}"
if [ -n "$prev" ] && git cat-file -e "${prev}^{commit}" 2>/dev/null; then
  base="$prev"
elif git cat-file -e "HEAD^{commit}" 2>/dev/null && git rev-parse -q --verify HEAD^ >/dev/null; then
  base="HEAD^"
fi

# A redeploy of the commit already deployed (Vercel's Redeploy button or
# `vercel redeploy`) is always deliberate, usually to pick up a changed
# setting, so it builds.
if [ -n "$prev" ] && [ "$(git rev-parse -q --verify "${prev}^{commit}" 2>/dev/null)" = "$(git rev-parse -q --verify HEAD)" ]; then
  echo "build: redeploy of $prev"
  exit 1
fi

if [ -z "$base" ]; then
  echo "build: no base commit to compare with"
  exit 1
fi

if git diff --quiet "$base" HEAD -- "${paths[@]}"; then
  echo "skip: nothing for '$profile' changed since $base"
  exit 0
fi

echo "build: '$profile' files changed since $base"
exit 1
