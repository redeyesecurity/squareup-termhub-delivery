#!/usr/bin/env bash
# SQ-808. Build on a node that netlify is not holding open.
#
# `netlify build`, and `netlify deploy --build`, runs this as build.command.
#
# @netlify/build holds the node binary it is itself running on open with
# O_WRONLY|O_APPEND, and then execs that same binary for build.command. Measured
# by reading /proc from inside build.command: four fds on
# /opt/hostedtoolcache/node/22.23.2/x64/bin/node, all four in netlify's own
# process tree, and the plugin child's fd 21 at flags 02402001. execve refuses a
# file that is open for writing, so the build died with
#
#   /usr/bin/env: 'node': Text file busy
#
# on both ic-mac-sq and air-sq, and every release stopped. Plain `npm run build`
# passed on the same runner seconds earlier, which is what made this look like a
# runner fault for a day. It is not one, and no host change fixes it.
#
# So the build runs on a private COPY of the node binary. ETXTBSY is a property
# of the inode, not the path, and nobody holds the copy.
#
# PATH is prepended HERE rather than by the caller, and that is the whole trick.
# An earlier attempt put the copy on PATH before invoking netlify, so netlify
# itself ran on the copy, opened the copy, and failed identically. By the time
# this file runs netlify has already resolved and opened its own node, so it
# keeps the original while everything the build spawns gets the copy.
#
# The build's grandchildren need it too, not just build.command: Turbopack
# spawns a pooled worker by NAME, off PATH. Without this line it walks back onto
# the busy inode and fails the build after build.command has started cleanly,
# which is a confusing way to fail.
#
# If staging the copy fails for any reason this builds exactly as it did before,
# and says so. It must never be worse than not being here.
set -euo pipefail

node_bin=$(command -v node || true)
if [ -z "$node_bin" ]; then
  echo "sq808: no node on PATH, letting the build fail on its own terms" >&2
  exec npm run build
fi

staging="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/sq808-node"
private="$staging/node"

# Copied to a temp name and moved into place, so a concurrent job on the same
# box can never pick up a half-written binary. Reading the busy file is allowed;
# only exec is refused, so the copy itself cannot fail for the reason this
# exists. The --version check is what catches a torn copy.
if mkdir -p "$staging" 2>/dev/null &&
   cp "$node_bin" "$private.tmp" 2>/dev/null &&
   chmod +x "$private.tmp" 2>/dev/null &&
   mv -f "$private.tmp" "$private" 2>/dev/null &&
   "$private" --version >/dev/null 2>&1; then
  PATH="$staging:$PATH"
  export PATH
  hash -r
  echo "sq808: building on $private ($("$private" --version)); netlify keeps $node_bin"
else
  rm -f "$private.tmp" 2>/dev/null || true
  echo "sq808: could not stage a private node, building on $node_bin" >&2
fi

# Through PATH on purpose, not an absolute node. npm is `#!/usr/bin/env node`,
# so it resolves to the copy, and `npm run build` stays whatever package.json
# says the build is rather than duplicating it here.
exec npm run build
