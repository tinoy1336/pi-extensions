#!/usr/bin/env bash
# Bounded headless pi run with isolated HOME/XDG/runtime state and explicit
# extensions. Every run gets a timeout, an isolated scratch tree and stub desktop
# tools on PATH so a test cannot reach the live desktop or another crew.
#
# Usage:
#   scripts/headless-pi.sh [--timeout SEC] [--agent-dir DIR] [--scratch DIR]
#                          [--extension PATH]... [--] [pi args...]
set -euo pipefail

pi_bin="${PI_BIN:-pi}"
timeout_s="${HEADLESS_PI_TIMEOUT:-60}"
agent_dir=""
scratch=""
extensions=()

while [ "$#" -gt 0 ]; do
	case "$1" in
		--timeout)
			timeout_s="${2:?--timeout needs seconds}"
			shift 2
			;;
		--agent-dir)
			agent_dir="${2:?--agent-dir needs a directory}"
			shift 2
			;;
		--scratch)
			scratch="${2:?--scratch needs a directory}"
			shift 2
			;;
		--extension | -e)
			extensions+=("${2:?--extension needs a path}")
			shift 2
			;;
		--help | -h)
			sed -n '1,12p' "$0"
			exit 0
			;;
		--)
			shift
			break
			;;
		*)
			break
			;;
	esac
done

command -v timeout >/dev/null 2>&1 || {
	echo "headless-pi: timeout is required" >&2
	exit 2
}
command -v "$pi_bin" >/dev/null 2>&1 || {
	echo "headless-pi: pi binary not found (PI_BIN=$pi_bin)" >&2
	exit 2
}

cleanup=""
if [ -z "$scratch" ]; then
	scratch="$(mktemp -d "${TMPDIR:-/tmp}/headless-pi.XXXXXX")"
	cleanup="$scratch"
fi
mkdir -p "$scratch"
if [ -z "$agent_dir" ]; then
	agent_dir="$scratch/agent"
fi
mkdir -p "$agent_dir"
mkdir -p "$scratch/home" "$scratch/xdg/config" "$scratch/xdg/state" "$scratch/xdg/data" \
	"$scratch/xdg/cache" "$scratch/runtime" "$scratch/subagents" "$scratch/tmp" "$scratch/bin"
chmod 700 "$scratch/runtime"

stub() {
	local name="$1"
	local dest="$scratch/bin/$name"
	cat >"$dest" <<EOF
#!/usr/bin/env bash
printf '%s %s\n' "$name" "\$*" >> "\${HEADLESS_STUB_LOG:-$scratch/stub-calls.log}"
echo "headless-pi: blocked live desktop command: $name \$*" >&2
exit 86
EOF
chmod +x "$dest"
}
for tool in xdg-open notify-send systemctl tinshell-route tinshell-host tinshell-mode; do
	stub "$tool"
done

if [ -n "$cleanup" ]; then
	trap 'rm -rf "$cleanup"' EXIT
fi

ext_args=()
for ext in "${extensions[@]}"; do
	ext_args+=(--extension "$ext")
done

echo "headless-pi: scratch=$scratch agent=$agent_dir timeout=${timeout_s}s" >&2

set +e
env \
	-u PI_SUBAGENT_CHILD \
	-u PI_SUBAGENT_EXTENSION_BINDINGS \
	-u PI_ASYNC_NATIVE_RUNNER \
	-u PI_SESSION_ID \
	-u PI_SESSION_FILE \
	-u PI_SUBAGENT_PARENT_SESSION \
	-u PI_SUBAGENT_RUNNER_PID \
	HOME="$scratch/home" \
	XDG_CONFIG_HOME="$scratch/xdg/config" \
	XDG_STATE_HOME="$scratch/xdg/state" \
	XDG_DATA_HOME="$scratch/xdg/data" \
	XDG_CACHE_HOME="$scratch/xdg/cache" \
	XDG_RUNTIME_DIR="$scratch/runtime" \
	TMPDIR="$scratch/tmp" \
	PI_CODING_AGENT_DIR="$agent_dir" \
	PI_SUBAGENTS_TEMP_ROOT="$scratch/subagents" \
	PATH="$scratch/bin:$PATH" \
	timeout --kill-after=5 "$timeout_s" "$pi_bin" \
	--agent-dir "$agent_dir" --no-extensions \
	"${ext_args[@]}" \
	"$@"
status=$?
set -e
if [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; then
	echo "headless-pi: timed out after ${timeout_s}s" >&2
	exit 124
fi
exit "$status"
