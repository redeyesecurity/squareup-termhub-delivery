#!/usr/bin/env bash
# Put a PostgreSQL 17 pg_dump on PATH without installing anything.
#
# Why this exists (SQ-808, SQ-810): pg_dump refuses to dump a server newer than
# itself and the database is 17, so the client must be 17. The backup job runs on
# the shared qa-lane runners, where an hourly `sudo apt-get install` would be a
# root package install on somebody else's machine. `dpkg-deb -x` unpacks a .deb
# into a directory instead: no root, no dpkg database, nothing left behind
# outside RUNNER_TEMP.
set -euo pipefail

# Extra packages, for a caller that needs more than a client. restore-drill needs
# the SERVER (initdb, postgres, pg_ctl) because the qa-lane pool has a docker
# client and no daemon, so it cannot use `services:` to get one. Measured on
# air-sq: `Cannot connect to the Docker daemon at unix:///var/run/docker.sock`,
# and the identical `services:` block dies at container creation.
#
# Default is exactly what the backup job asked for before this argument existed,
# so that job's behaviour is unchanged.
PACKAGES=("postgresql-client-17" "libpq5")
if [ "$#" -gt 0 ]; then PACKAGES=("$@"); fi

# What has to exist and report 17 at the end. The client alone cannot prove a
# server unpacked correctly, and a check that passes on the wrong binary is
# worse than no check.
PROBE=pg_dump
case " ${PACKAGES[*]} " in *" postgresql-17 "*) PROBE=initdb ;; esac

want_17() { [ -x "$1" ] && "$1" --version 2>/dev/null | grep -q 'PostgreSQL) 17'; }

# Already here? Prefer the versioned path: Debian's pg_wrapper points the
# unversioned /usr/bin/pg_dump at the DEFAULT cluster, which is not necessarily
# 17 even when 17 is installed. The hosted runner failed on exactly that.
for candidate in "/usr/lib/postgresql/17/bin/$PROBE" "$(command -v "$PROBE" 2>/dev/null || true)"; do
    [ -n "${candidate:-}" ] || continue
    if want_17 "$candidate"; then
        echo "pg17-client: using $candidate ($("$candidate" --version))"
        dirname "$candidate" >> "${GITHUB_PATH:-/dev/stdout}"
        exit 0
    fi
done

echo "pg17-client: no PostgreSQL 17 $PROBE present, unpacking ${PACKAGES[*]} into RUNNER_TEMP"
command -v dpkg-deb >/dev/null || { echo "pg17-client: dpkg-deb missing, cannot unpack" >&2; exit 1; }

PREFIX="${RUNNER_TEMP:-/tmp}/pg17"
rm -rf "$PREFIX"
mkdir -p "$PREFIX/debs" "$PREFIX/root"
cd "$PREFIX"

# Say what this runner actually is. The first version of this script did not,
# and its only symptom was a bare curl 404 with nothing to act on.
codename="$(. /etc/os-release && echo "${VERSION_CODENAME:-}")"
distro="$(. /etc/os-release && echo "${ID:-unknown} ${VERSION_ID:-unknown}")"
echo "pg17-client: runner is $distro, codename '${codename:-none}'"

# pgdg retires a suite when the distribution goes EOL and moves it to the
# archive host, so a current-repo 404 is expected on an older runner rather than
# exceptional. Try this runner's OWN codename on both hosts before considering
# any other, because a client built for another release is a glibc gamble and
# this one is not.
#
# A wrong choice still cannot pass silently: the unpacked pg_dump has to execute
# and report 17 below, which is exactly what a binary built against a newer
# glibc cannot do.
LIVE=https://apt.postgresql.org/pub/repos/apt
ARCHIVE=https://apt-archive.postgresql.org/pub/repos/apt

base_used=""
try_index() {
    local base="$1" suite="$2"
    echo "pg17-client: trying ${base}/dists/${suite}-pgdg/main/binary-amd64/Packages.gz"
    if curl -fsSL --retry 3 "${base}/dists/${suite}-pgdg/main/binary-amd64/Packages.gz" \
            -o Packages.gz 2>/dev/null; then
        base_used="$base"
        echo "pg17-client: using the $suite suite from $base"
        return 0
    fi
    return 1
}

if [ -n "$codename" ]; then
    try_index "$LIVE" "$codename" || try_index "$ARCHIVE" "$codename" || true
fi
if [ -z "$base_used" ]; then
    echo "pg17-client: no suite for this runner's own codename, falling back"
    for suite in bookworm noble jammy bullseye; do
        try_index "$LIVE" "$suite" && break
    done
fi
[ -n "$base_used" ] || {
    echo "pg17-client: no usable pgdg suite for $distro ('${codename:-none}')" >&2
    exit 1
}
gunzip -f Packages.gz

python3 - "$base_used" Packages "${PACKAGES[@]}" > debs/urls <<'PY'
import sys

base, index_path, wanted = sys.argv[1], sys.argv[2], sys.argv[3:]

def parse_version(v):
    # Debian versions are not plain strings; compare on the digit runs so that
    # 17.10 sorts above 17.9 rather than below it, which a lexical sort gets
    # backwards and would silently pick an older client.
    return [int(p) if p.isdigit() else p for p in __import__("re").split(r"(\d+)", v)]

best = {}
with open(index_path, encoding="utf-8", errors="replace") as fh:
    for para in fh.read().split("\n\n"):
        fields = {}
        for line in para.splitlines():
            if not line or line[0].isspace() or ":" not in line:
                continue
            key, _, value = line.partition(":")
            fields[key.strip()] = value.strip()
        name, version, filename = (
            fields.get("Package"), fields.get("Version"), fields.get("Filename"))
        if name in wanted and version and filename:
            if name not in best or parse_version(version) > parse_version(best[name][0]):
                best[name] = (version, filename)

missing = [p for p in wanted if p not in best]
if missing:
    sys.exit("pg17-client: index has no candidate for: %s" % ", ".join(missing))

for name in wanted:
    version, filename = best[name]
    print("%s/%s" % (base, filename), file=sys.stdout)
    print("pg17-client: %s %s" % (name, version), file=sys.stderr)
PY

while read -r url; do
    [ -n "$url" ] || continue
    echo "pg17-client: fetching ${url##*/}"
    curl -fsSL --retry 3 -O "$url"
done < debs/urls

for deb in ./*.deb; do
    dpkg-deb -x "$deb" root
done

BIN="$PREFIX/root/usr/lib/postgresql/17/bin"
LIB="$PREFIX/root/usr/lib/x86_64-linux-gnu"

# Export before the check, not after it. An unpacked pg_dump loads libpq from
# the unpacked tree, so testing it without this reports "no working pg_dump"
# when the truth is that the binary is fine and the loader was never told where
# its library lives. The third dispatch failed on exactly that.
export LD_LIBRARY_PATH="$LIB${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

if ! want_17 "$BIN/$PROBE"; then
    echo "pg17-client: unpacked tree has no working $PROBE 17 at $BIN" >&2
    echo "pg17-client: the binary itself says:" >&2
    "$BIN/$PROBE" --version >&2 2>&1 || true
    ls -la "$BIN" >&2 2>&1 || true
    exit 1
fi

echo "$BIN" >> "${GITHUB_PATH:-/dev/stdout}"
echo "LD_LIBRARY_PATH=$LIB${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" >> "${GITHUB_ENV:-/dev/stdout}"
echo "pg17-client: ready, $("$BIN/$PROBE" --version)"
