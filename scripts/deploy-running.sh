#!/bin/zsh
# Deploys local develop to the running/ worktree and restarts Izzy in their zellij pane:
#   check -> Ctrl-C -> wait until Izzy has exited -> merge, install -> Space (re-run) -> check.
#
# Izzy must be stopped first: a live process still loads files from this tree (a delayed import, a
# child process), and would mix the old source with the new one and a half-installed node_modules.
#
# The pane is a zellij command pane running `bun run start` in running/. When its command exits,
# zellij holds the pane: Space runs the command again, but Ctrl-C closes the pane. So this script
# sends Ctrl-C at most once, and none at all if the pane is already held (safe to run again after
# a failure). If a step fails once Izzy is down, they stay down rather than start on a
# half-installed tree.
#
# Settings: ISAMBARD_ZELLIJ_SESSION (default Isambard), ISAMBARD_STOP_TIMEOUT in seconds (default
# 150; Izzy's own shutdown deadline, SESSION_SHUTDOWN_DEADLINE_MS, is 120 s).
emulate -R zsh
setopt err_exit no_unset pipe_fail

readonly session=${ISAMBARD_ZELLIJ_SESSION:-Isambard}
readonly stop_timeout=${ISAMBARD_STOP_TIMEOUT:-150}
readonly start_command='bun run start'
# A regular expression for pgrep. Start scripts before #301 used --hot: a deploy over one of them, or
# over a revert to one, must find that process too.
readonly app_command='bun --no-env-file (--hot )?src/index[.]ts'
readonly running=${0:A:h:h}/running

say() { print -r -- "deploy: $1" }
die() { print -ru2 -- "deploy: $1"; exit 1 }

# "<id> <is_held>" of every pane that runs Izzy. A held pane has no process, so it may have no cwd.
find_panes() {
    zellij --session $session action list-panes --json --all | jq -r --arg command $start_command --arg cwd $running '
        .[] | select((.is_plugin | not) and .terminal_command == $command)
            | select(.pane_cwd == $cwd or (.is_held and .pane_cwd == null))
            | "\(.id) \(.is_held)"'
}

cwd_of() { lsof -a -p $1 -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' }

# Process ids of Izzy's application started from running/ (a development copy elsewhere is ignored).
# The application itself moves to scratch/ at startup, so it is its parent's folder that tells.
app_pids() {
    local pid
    for pid in $(pgrep -f -x -- $app_command || true); do
        if [[ "$(cwd_of $(ps -o ppid= -p $pid))" == $running ]]; then
            print -r -- $pid
        fi
    done
}

is_held() { [[ "$(find_panes)" == "$pane true" ]] }
# The old processes are remembered by id: one that outlived its parent could no longer be found by folder.
is_stopped() { is_held && { (( $#old_pids == 0 )) || ! ps -p ${(j:,:)old_pids} >/dev/null } }
is_started() { ! is_held && [[ -n "$(app_pids)" ]] }

# wait_until SECONDS CONDITION
wait_until() {
    local deadline=$(( SECONDS + $1 ))
    until $2; do
        (( SECONDS < deadline )) || return 1
        sleep 1
    done
}

send_byte() { zellij --session $session action write --pane-id terminal_$pane $1 }

for tool in zellij jq git bun pgrep ps lsof; do
    (( $+commands[$tool] )) || die "$tool is not on PATH"
done

# Everything that can be checked while Izzy is still up.
[[ -z "$(git -C $running status --porcelain --untracked-files=no)" ]] || die "$running has local changes; nothing was changed"
git -C $running merge-base --is-ancestor HEAD develop || die "$running has commits that develop lacks; nothing was changed"

panes=(${(f)"$(find_panes)"})
(( $#panes == 1 )) || die "expected one pane running '$start_command' in $running in zellij session $session, found $#panes; nothing was changed"
readonly pane=${panes[1]%% *}

old_pids=(${(f)"$(app_pids)"})
# An orphan's parent no longer identifies its checkout, so assume it could be Izzy.
for pid in $(pgrep -f -x -- $app_command || true); do
    if [[ "$(ps -o ppid= -p $pid)" =~ '^[[:space:]]*1[[:space:]]*$' ]]; then
        die "orphaned Isambard process PID $pid (parent PID 1); let it exit or stop it manually, then rerun the deploy; nothing was changed"
    fi
done

if is_held; then
    say "Izzy is already stopped in pane $pane"
else
    say "stopping Izzy in pane $pane (up to ${stop_timeout}s)"
    send_byte 3
fi
wait_until $stop_timeout is_stopped || die "Izzy has not exited after ${stop_timeout}s; nothing was deployed. Do not press Ctrl-C again if the pane is held: that closes it"

say "deploying $(git -C $running rev-parse --short develop)"
(
    cd $running &&
    git merge --ff-only develop &&
    bun install &&
    bunx node-llama-cpp source clear
) || die "the deploy failed and Izzy is STOPPED; fix the cause and run this again"

say "starting Izzy"
send_byte 32
wait_until 60 is_started || die "Izzy did not start; look at zellij session $session"
# A bad setting or package makes them exit within seconds of starting.
sleep 10
is_started || die "Izzy exited just after starting; look at zellij session $session"
say "Izzy is running $(git -C $running rev-parse --short HEAD)"
