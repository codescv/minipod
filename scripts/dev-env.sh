#!/usr/bin/env bash
# Deterministic non-interactive developer environment setup for Node/pnpm.
#
# Usage:
#   . scripts/dev-env.sh                  # source in a shell or build script
#   ./scripts/dev-env.sh <cmd> [args...]  # run a command with the resolved environment

_minipod_prepend_path() {
  local dir="$1"
  if [[ -n "$dir" && -d "$dir" ]]; then
    case ":${PATH:-}:" in
      *":$dir:"*) ;;
      *) PATH="${dir}${PATH:+:$PATH}" ;;
    esac
  fi
}

_minipod_latest_glob_dir() {
  local pattern="$1"
  local match=""
  local candidate
  while IFS= read -r candidate; do
    if [[ -n "$candidate" && -d "$candidate" ]]; then
      match="$candidate"
    fi
  done < <(compgen -G "$pattern" 2>/dev/null | sort -V || true)
  printf '%s' "$match"
}

_minipod_setup_env() {
  local home="${HOME:-}"
  if [[ -z "$home" ]]; then
    home="$(cd ~ 2>/dev/null && pwd || true)"
  fi

  local fnm_latest=""
  local nvm_latest=""
  if [[ -n "$home" ]]; then
    fnm_latest="$(_minipod_latest_glob_dir "$home/.local/share/fnm/node-versions/*/installation/bin")"
    nvm_latest="$(_minipod_latest_glob_dir "$home/.nvm/versions/node/*/bin")"
  fi

  [[ -n "$nvm_latest" ]] && _minipod_prepend_path "$nvm_latest"
  [[ -n "$home" ]] && _minipod_prepend_path "$home/.local/bin"
  [[ -n "$fnm_latest" ]] && _minipod_prepend_path "$fnm_latest"
  [[ -n "$home" ]] && _minipod_prepend_path "$home/.local/share/fnm/aliases/default/bin"
  [[ -n "$home" ]] && _minipod_prepend_path "$home/.local/share/pnpm"

  export PATH
}

_minipod_setup_env
unset -f _minipod_prepend_path _minipod_latest_glob_dir _minipod_setup_env

if [[ "${BASH_SOURCE[0]}" == "${0}" && $# -gt 0 ]]; then
  exec "$@"
fi
