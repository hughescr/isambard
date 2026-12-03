#!/bin/bash
# Starts Izzy: reads the 1Password service account token from the macOS login keychain and runs
# the application under `op run`, which fills the secret variables named in isambard.op.env
# (vault `Agent Services`) and adds the plain settings from isambard.local.env. No desktop-app
# approval prompt is involved, so this also works when launchd starts it at login.
#
# The token reaches only the environment of `op`. `op run` hands its own environment to the
# command it runs, so `env -u` removes the token before the application starts: the application
# never holds the service account token, and none of its child processes can inherit it.
# The token is never printed, never passed in an argument and never written to disk.
set -euo pipefail
umask 077

die() {
    printf 'start.sh: %s\n' "$1" >&2
    exit 1
}

if [ "$#" -ne 0 ]; then
    printf 'usage: scripts/start.sh (takes no arguments)\n' >&2
    exit 2
fi

for tool in security op bun; do
    command -v "$tool" >/dev/null 2>&1 || die "$tool is not on PATH"
done

# Resolve the repository root from this file's own location: works from any directory and in any
# checkout, including the deployed worktree in running/.
unset CDPATH
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

[ -f isambard.local.env ] || die "isambard.local.env is missing: copy isambard.local.env.example to isambard.local.env and fill it in"

# Only the service account token may authenticate `op`.
unset OP_ACCOUNT OP_CONNECT_HOST OP_CONNECT_TOKEN

keychain_service="${ISAMBARD_OP_KEYCHAIN_SERVICE:-isambard-op-service-account}"
token="$(security find-generic-password -a "$(id -un)" -s "$keychain_service" -w 2>/dev/null)" || token=""
[ -n "$token" ] || die "cannot read the 1Password service account token from the login keychain (service $keychain_service) or it is empty"

OP_SERVICE_ACCOUNT_TOKEN="$token" exec op run --env-file=isambard.op.env --env-file=isambard.local.env -- env -u OP_SERVICE_ACCOUNT_TOKEN bun --no-env-file --hot src/index.ts
