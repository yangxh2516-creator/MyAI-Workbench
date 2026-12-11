#!/usr/bin/env bash
set -euo pipefail
umask 077
runs="$HOME/.myai/runs"
mkdir -p -- "$runs"

valid_id() { [[ $1 =~ ^[a-zA-Z0-9_-]{1,96}$ ]]; }
if [[ ${1:-} == --list ]]; then
  for f in "$runs"/*.pid; do
    [[ -f "$f" ]] || continue
    name=${f##*/}; id=${name%.pid}
    valid_id "$id" && read -r pid < "$f" || continue
    [[ $pid =~ ^[1-9][0-9]*$ && $pid -gt 1 ]] || continue
    [[ $(ps -o pgid= -p "$pid" | tr -d ' ') == "$pid" ]] || continue
    grep -Fzxq -- "$id" "/proc/$pid/cmdline" 2>/dev/null || continue
    printf '%s\t%s\n' "$id" "$pid"
  done
  exit 0
fi
if [[ ${1:-} == --stop ]]; then
  valid_id "$2" || exit 2
  file="$runs/$2.pid"
  [[ -f "$file" ]] || exit 0
  read -r pid < "$file"
  [[ $pid =~ ^[1-9][0-9]*$ && $pid -gt 1 ]] || exit 2
  # A stale file must never target an unrelated, recycled process group.
  [[ $(ps -o pgid= -p "$pid" | tr -d ' ') == "$pid" ]] || exit 3
  grep -Fzxq -- "$2" "/proc/$pid/cmdline" || exit 3
  kill -TERM -- "-$pid"
  for ((i=0; i<50; i++)); do
    kill -0 -- "-$pid" 2>/dev/null || exit 0
    sleep 0.1
  done
  kill -KILL -- "-$pid" 2>/dev/null || true
  rm -f -- "$file"
  exit 0
fi

valid_id "$1" || exit 2
if [[ $(ps -o pgid= -p "$$" | tr -d ' ') != "$$" ]]; then
  exec setsid --wait "$0" "$@"
fi
id=$1
shift
# A sentinel preserves trailing newlines across command substitution.
decode() { decoded=$(printf '%s' "$1" | base64 -d && printf .); decoded=${decoded%.}; }
decode "$1"; cwd=$decoded
case "$cwd" in '~/'*) cwd="$HOME/${cwd:2}";; esac
decode "$2"; cmd=$decoded
shift 2
args=()
for encoded in "$@"; do decode "$encoded"; args+=("$decoded"); done
mkdir -p -- "$cwd"
cd -- "$cwd"
export LANG=C.UTF-8 LC_ALL=C.UTF-8
file="$runs/$id.pid"
(set -o noclobber; printf '%s\n' "$$" > "$file")
trap 'rm -f -- "$file"' EXIT
trap 'exit 143' TERM
"$cmd" "${args[@]}"
