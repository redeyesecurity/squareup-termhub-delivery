#!/usr/bin/env bash
# Production deploy poll from the Mac while GitHub Actions is disabled (#417,
# SQ-1815). launchd runs it every 10 minutes
# (tools/launchd-mac/ai.etairos.squareup-deploy.plist). Each tick:
#
#   1. fast-forwards its own clone, ~/.local/share/squareup-deploy/repo, to
#      origin/main with scripts/sync-clone.sh. That clone exists only for this
#      job: nobody edits it, so a deploy never picks up somebody's work in progress.
#   2. reads the commit production is on from the Netlify API. CLI deploys leave
#      commit_ref empty, so the commit is the first hex token in the deploy title
#      that resolves in the clone: deploy-local.sh titles every deploy
#      `<sha12> <subject>`, and the manual deploys before it said "Manual deploy
#      of 17256b0 ...".
#   3. deploys origin/main with scripts/deploy-local.sh when production is a
#      strict ancestor of it. Production that is NOT an ancestor (a hand deploy of
#      a branch, a rollback) is left alone and reported: the job never deploys
#      over something it does not understand. When no commit can be read from the
#      title, it deploys only if that deploy was published before main's head was
#      committed, so main is certainly the newer code.
#   4. emails matt@redeyesecurity.com (mac_alert, throttled per kind to one per
#      6 hours) when a deploy fails, when production cannot be read or has
#      diverged, and when production has been behind main for over 60 minutes.
#
# It never runs the deploy script out of the clone it lives in: the deploy that
# runs is the one on origin/main, the same as the code it ships.
#
#   bash scripts/deploy-watch.sh --dry-run   # syncs and decides, then prints what
#                                            # it would deploy or email, and does neither
# DEPLOY_WATCH_CLONE overrides the clone path, so a test does not touch the real one.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=mac-job-lib.sh
. "$ROOT/scripts/mac-job-lib.sh"
mac_job_init deploy-watch
DRY=0
case "${1:-}" in
  --dry-run) DRY=1 ;;
  "") ;;
  *) echo "deploy-watch: unknown argument '$1'" >&2; exit 2 ;;
esac
CLONE="${DEPLOY_WATCH_CLONE:-$HOME/.local/share/squareup-deploy/repo}"
REPO_URL="https://github.com/redeyesecurity/redeye_squareup.git"
LAG_LIMIT_SECS=3600
LOG="$HOME/Library/Logs/squareup-deploy.log"
now() { date -u +%FT%TZ; }
# One throttle per kind, so a lag email does not swallow a failed-deploy email.
alert() {
  if [ "$DRY" = 1 ]; then echo "dry run, would email ($1): $2"; return 0; fi
  JOB="deploy-$1" mac_alert "SquareUP deploy: $2" "$2 Log: $LOG"
}

# This job's own code stays current too, as the other Mac jobs do.
secrets run ai-context -- bash "$ROOT/scripts/sync-clone.sh" || true

if [ ! -d "$CLONE/.git" ]; then
  mkdir -p "$(dirname "$CLONE")"
  # The token is read from the environment by the helper, never put on argv or
  # into .git/config, as in sync-clone.sh.
  if ! GIT_TERMINAL_PROMPT=0 mac_timeout 300 secrets run ai-context -- git -c credential.helper= \
      -c 'credential.helper=!f() { test "$1" = get && test -n "$GH_REDEYE_GIT_FINEGRAINED" && printf "username=x-access-token\npassword=%s\n" "$GH_REDEYE_GIT_FINEGRAINED"; }; f' \
      clone -q "$REPO_URL" "$CLONE"; then
    alert clone "could not clone $REPO_URL into $CLONE ($(now)). Nothing was deployed."
    exit 1
  fi
fi
secrets run ai-context -- bash "$CLONE/scripts/sync-clone.sh" || true
MAIN_SHA="$(git -C "$CLONE" rev-parse --verify --quiet origin/main)" || { alert clone "no origin/main in $CLONE ($(now))."; exit 1; }
MAIN_TIME="$(git -C "$CLONE" log -1 --format=%ct "$MAIN_SHA")"

# commit_ref, title and published time of the published deploy, one per line.
PROD="$(mac_timeout 60 secrets run redeye_squareup -- node --input-type=module -e '
const r = await fetch(`https://api.netlify.com/api/v1/sites/${process.env.NETLIFY_SITE_ID}`,
  { headers: { authorization: `Bearer ${process.env.NETLIFY_TOKEN}` } });
if (!r.ok) { console.error(`netlify api ${r.status}`); process.exit(1); }
const d = (await r.json()).published_deploy ?? {};
const t = Date.parse(d.published_at ?? "");
console.log(d.commit_ref ?? "");
console.log((d.title ?? "").replace(/\n/g, " "));
console.log(Number.isFinite(t) ? Math.floor(t / 1000) : "");')"
rc=$?
if [ "$rc" != 0 ]; then
  alert read "could not read the production deploy from the Netlify API (rc=$rc, $(now)). Nothing was deployed."
  exit 1
fi
PROD_REF="$(printf '%s\n' "$PROD" | sed -n 1p)"
PROD_TITLE="$(printf '%s\n' "$PROD" | sed -n 2p)"
PROD_TIME="$(printf '%s\n' "$PROD" | sed -n 3p)"

PROD_SHA=""
for tok in $PROD_REF $(printf '%s' "$PROD_TITLE" | grep -oE '\b[0-9a-f]{7,40}\b'); do
  PROD_SHA="$(git -C "$CLONE" rev-parse --verify --quiet "$tok^{commit}")" && break
  PROD_SHA=""
done

if [ "$PROD_SHA" = "$MAIN_SHA" ]; then
  echo "production is at main ${MAIN_SHA:0:12}; nothing to do $(now)"
  exit 0
fi

deploy=0 diverged=0 reason=""
if [ -n "$PROD_SHA" ]; then
  if git -C "$CLONE" merge-base --is-ancestor "$PROD_SHA" "$MAIN_SHA"; then
    deploy=1 reason="production ${PROD_SHA:0:12} is behind main ${MAIN_SHA:0:12}"
  else
    reason="production ${PROD_SHA:0:12} is NOT an ancestor of main ${MAIN_SHA:0:12} (title: $PROD_TITLE). Not deploying over it; deploy by hand once it is understood."
    diverged=1; alert diverged "$reason ($(now))"
  fi
elif [ -n "$PROD_TIME" ] && [ "$PROD_TIME" -lt "$MAIN_TIME" ]; then
  deploy=1 reason="production commit unreadable (title: $PROD_TITLE), but it was published before main ${MAIN_SHA:0:12} was committed"
else
  reason="production commit unreadable (title: $PROD_TITLE) and not provably older than main ${MAIN_SHA:0:12}. Not deploying."
  alert read "$reason ($(now))"
fi
echo "$reason $(now)"

if [ "$deploy" = 1 ] && [ "$DRY" = 1 ]; then
  echo "dry run, would run DEPLOY_NO_FETCH=1 bash $CLONE/scripts/deploy-local.sh"
elif [ "$deploy" = 1 ]; then
  # 45 minutes bounds the whole deploy, probes included; launchd skips the ticks it covers.
  DEPLOY_NO_FETCH=1 mac_timeout 2700 bash "$CLONE/scripts/deploy-local.sh"
  rc=$?
  case "$rc" in
    0) echo "deployed ${MAIN_SHA:0:12} $(now)"; exit 0 ;;
    2) msg="deploy of ${MAIN_SHA:0:12} was REFUSED by deploy-local.sh (rc=2: dirty clone, clone not at origin/main, or another deploy running)" ;;
    4) msg="deploy of ${MAIN_SHA:0:12} STOPPED on infrastructure drift (rc=4). Nothing was migrated or deployed: review, run npm run infra:apply by hand, then deploy" ;;
    *) msg="deploy of ${MAIN_SHA:0:12} FAILED (rc=$rc). A failed probe means the commit is live; an earlier failure means it is not" ;;
  esac
  alert failed "$msg ($(now))."
fi

lag=$(( $(date +%s) - MAIN_TIME ))
# A diverged production is not lag: main is not the newer code, and it has its own email.
if [ "$diverged" = 0 ] && [ "$lag" -gt "$LAG_LIMIT_SECS" ]; then
  alert lag "production has been behind main ${MAIN_SHA:0:12} for $(( lag / 60 )) minutes ($(now)). Merged fixes are not live."
fi
exit 1
