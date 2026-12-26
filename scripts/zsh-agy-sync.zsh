# Optional Zsh helper: transparently wraps interactive `agy` sessions in a bar-free tmux
# session so any coding session started in kitty on your laptop is immediately mirrored
# inside Kuroko's Term tab on your phone.
#
# Source this file from ~/.zshrc:
#   source /path/to/kuroko/scripts/zsh-agy-sync.zsh

agy() {
  if [[ -z "${TMUX:-}" ]] && [[ -t 0 ]] && [[ -t 1 ]] && command -v tmux >/dev/null 2>&1; then
    local base="${PWD:t}"
    local clean="${base//[^a-zA-Z0-9_-]/}"
    local sess="agy-${clean:-home}"
    sess="${sess[1,24]}"
    if tmux has-session -t "$sess" 2>/dev/null; then
      sess="${sess}-$$"
    fi
    local cmd="command agy"
    if [[ -n "${KUROKO_AGY_FLAGS:-}" ]]; then
      cmd+=" ${KUROKO_AGY_FLAGS}"
    fi
    for arg in "$@"; do
      cmd+=" ${(q)arg}"
    done
    tmux new-session -s "$sess" "$cmd" \; \
      set-option -t "$sess" status off \; \
      set-option -t "$sess" mouse on \; \
      set-option -t "$sess" set-titles on \; \
      set-option -t "$sess" set-titles-string "agy (#S)"
  else
    command agy "$@"
  fi
}
