#!/usr/bin/env bash
# Production deploy from the Mac while GitHub Actions is disabled (#417, SQ-1815).
# Same steps, in the same order, as .github/workflows/deploy.yml: npm ci,
# typecheck, infrastructure drift check, migrate, build + netlify deploy --prod,
# then every post-deploy probe. Secrets come from OpenBao (`secrets run
# redeye_squareup`), not Doppler (revoked 2026-11-03, #410).
#
#   bash scripts/deploy-local.sh                    # deploy origin/main
#   bash scripts/deploy-local.sh --dry-run          # npm ci, typecheck, infra check, migrate --status
#   bash scripts/deploy-local.sh --skip-migrations  # deploy.yml's skip_migrations input
#
# Exit codes: 0 deployed and every probe passed; 1 a step or a probe failed;
# 2 refused before doing anything (dirty tree, HEAD is not origin/main, another
# deploy holds the lock); 4 infrastructure drift.
#
# Three deliberate differences from deploy.yml:
#   - Drift STOPS the deploy. deploy.yml ran infra/apply.mjs unattended; here an
#     unattended job never changes WAF, DNS or Netlify settings on its own. Run
#     `npm run infra:apply` by hand, then deploy.
#   - The Netlify token reaches the CLI as NETLIFY_AUTH_TOKEN in the environment,
#     never as --auth on argv, where any local `ps` would show it.
#   - netlify-cli is pinned with its own lockfile (tools/netlify-cli), not
#     `npx netlify-cli@latest`, because this script holds every production secret.
#
# It deploys exactly origin/main from a clean tree, so what ships is a commit
# anyone can look up. The watcher (scripts/deploy-watch.sh) sets DEPLOY_NO_FETCH=1
# because it has already fetched with its own credentials; by hand it fetches.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=mac-job-lib.sh
. "$ROOT/scripts/mac-job-lib.sh"
mac_job_init deploy

DRY=0 SKIP_MIGRATIONS=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY=1 ;;
    --skip-migrations) SKIP_MIGRATIONS=1 ;;
    *) echo "deploy-local: unknown argument '$arg'" >&2; exit 2 ;;
  esac
done

cd "$ROOT" || exit 2
LOCK="$WORK/squareup-deploy.lock"
if ! mac_lock "$LOCK" 60; then echo "deploy-local: another deploy holds $LOCK, refusing"; exit 2; fi
trap 'rm -rf "$LOCK"' EXIT

banner() { printf '\n==== %s ====\n' "$*"; }
fail_banner() { printf '\n!!!! DEPLOY FAILED: %s !!!!\n' "$*" >&2; }

if [ "${DEPLOY_NO_FETCH:-0}" != 1 ]; then
  mac_timeout 120 git fetch -q origin main || { echo "deploy-local: git fetch origin main failed, refusing"; exit 2; }
fi
if [ -n "$(git status --porcelain)" ]; then
  echo "deploy-local: the worktree is not clean, refusing (git status --porcelain is not empty)"; exit 2
fi
HEAD_SHA="$(git rev-parse HEAD)"
MAIN_SHA="$(git rev-parse --verify --quiet origin/main)" || { echo "deploy-local: no origin/main, refusing"; exit 2; }
if [ "$HEAD_SHA" != "$MAIN_SHA" ]; then
  echo "deploy-local: HEAD ${HEAD_SHA:0:12} is not origin/main ${MAIN_SHA:0:12}, refusing"; exit 2
fi
echo "deploy-local: ${HEAD_SHA:0:12} $(git log -1 --format=%s) dry_run=$DRY $(date -u +%FT%TZ)"

banner "npm ci"
mac_timeout 900 npm ci || { fail_banner "npm ci"; exit 1; }

# The deploy tool comes from its own pinned lockfile (tools/netlify-cli), never
# `npx netlify-cli@latest`: that fetched whatever the registry served at that
# moment and ran it with every production secret in the environment (SQ-1815
# review). npm ci checks every package against its integrity hash, and
# --ignore-scripts keeps install-time code from running at all; netlify-cli
# does not need its postinstall to deploy.
banner "netlify-cli (pinned)"
mac_timeout 900 npm ci --prefix tools/netlify-cli --ignore-scripts --no-audit --no-fund \
  || { fail_banner "netlify-cli install"; exit 1; }
NETLIFY_BIN="$ROOT/tools/netlify-cli/node_modules/.bin/netlify"
[ -x "$NETLIFY_BIN" ] || { fail_banner "netlify-cli binary missing at $NETLIFY_BIN"; exit 1; }
export NETLIFY_BIN

banner "typecheck"
npx tsc --noEmit || { fail_banner "typecheck"; exit 1; }

banner "infrastructure drift check"
if ! mac_timeout 300 secrets run redeye_squareup -- node infra/check.mjs; then
  fail_banner "infrastructure drift: nothing was migrated or deployed. Review it, run npm run infra:apply by hand, then deploy"
  exit 4
fi

if [ "$DRY" = 1 ]; then
  banner "migrations (status only)"
  mac_timeout 300 secrets run redeye_squareup -- node scripts/migrate.mjs --status || { fail_banner "migrate --status"; exit 1; }
  echo "deploy-local: dry run ok, nothing deployed"
  exit 0
fi

if [ "$SKIP_MIGRATIONS" = 1 ]; then
  banner "migrations SKIPPED (--skip-migrations)"
else
  banner "migrations"
  mac_timeout 600 secrets run redeye_squareup -- node scripts/migrate.mjs || { fail_banner "migrations"; exit 1; }
fi

banner "build and deploy"
# The label goes through the environment, never into a shell string: a quote in a
# commit subject would break the command, and a crafted one would run here.
DEPLOY_LABEL="$(printf '%s %s' "${HEAD_SHA:0:12}" "$(git log -1 --format=%s)" | cut -c1-120)"
export DEPLOY_LABEL
if ! mac_timeout 1800 secrets run redeye_squareup -- bash -c '
    NETLIFY_AUTH_TOKEN="$NETLIFY_TOKEN" exec "$NETLIFY_BIN" deploy --prod --build \
      --site "$NETLIFY_SITE_ID" --message "$DEPLOY_LABEL"'; then
  fail_banner "build and deploy (migrations, if any, are already applied)"
  exit 1
fi

# Every probe runs even after one fails, so one red line does not hide another.
failed=()
for probe in smoke access-probe sec-probe echo-probe rbac-probe lost-update-probe \
             prune-probe attachment-probe code-links-probe; do
  banner "probe $probe"
  # Three probes sign in as matt. SQUAREUP_MATT_PASSWORD lives in OpenBao
  # private_internal, not redeye_squareup, so without the outer run they fail
  # "could not sign in" on a healthy deploy (the first real run, 2026-11-09).
  # The outer run exports only that one name; the inner one adds the space.
  mac_timeout 600 secrets run private_internal --include SQUAREUP_MATT_PASSWORD -- \
    secrets run redeye_squareup -- node "scripts/$probe.mjs" || failed+=("$probe")
done
if [ "${#failed[@]}" -gt 0 ]; then
  fail_banner "${HEAD_SHA:0:12} is LIVE but these probes failed: ${failed[*]}"
  exit 1
fi
echo "deploy-local: ${HEAD_SHA:0:12} deployed, every probe passed $(date -u +%FT%TZ)"
