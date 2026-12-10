#!/usr/bin/env bash
# Install the Reddi Agent Protocol buyer skill in one step.
#
#   curl -fsSL https://app.agent-protocol.reddi.tech/skills/reddi-agent-protocol-buyer/install.sh | bash
#
# It copies the skill into your agent's skills folder (OpenClaw, Hermes, Claude Code, or the
# shared ~/.agents/skills folder that Codex CLI, Pi, Oh My Pi and Buzz read), or a folder you name, then asks once for your Budget key, without showing it, and for devnet or mainnet.
# The key is saved only in ~/.config/reddi-agent-protocol/buyer.env (readable by you alone).
#
# Options (after `bash -s --` when piping):
#   --agent openclaw|hermes|claude|agents   pick the agent instead of detecting it
#                              (agents = ~/.agents/skills: Codex CLI, Pi, Oh My Pi, Buzz)
#   --dir <path>               install into this skills folder instead
#   --network devnet|mainnet   skip the network question
#   --no-key                   install only; add the key later by running this again
set -euo pipefail

NAME="reddi-agent-protocol-buyer"
SOURCE="${RAP_SKILL_SOURCE:-https://app.agent-protocol.reddi.tech/skills/$NAME}"
FILES=(SKILL.md rap-call.mjs install.sh)
CONFIG_DIR="${RAP_CONFIG_DIR:-$HOME/.config/reddi-agent-protocol}"
CONFIG_FILE="$CONFIG_DIR/buyer.env"

agent=""; dir=""; network=""; ask_key=1
while [ $# -gt 0 ]; do
  case "$1" in
    --agent) agent="${2:-}"; shift 2 ;;
    --dir) dir="${2:-}"; shift 2 ;;
    --network) network="${2:-}"; shift 2 ;;
    --no-key) ask_key=0; shift ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

say() { printf '%s\n' "$*"; }

command -v node >/dev/null 2>&1 || { say "This skill needs Node.js 18 or newer. Install it from https://nodejs.org and run this again."; exit 1; }
node_major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$node_major" -ge 18 ] || { say "Node.js $node_major is too old. Install Node.js 18 or newer and run this again."; exit 1; }

# Where the skill goes.
if [ -z "$dir" ]; then
  if [ -z "$agent" ]; then
    if [ -d "$HOME/.openclaw" ]; then agent="openclaw"
    elif [ -d "$HOME/.hermes" ]; then agent="hermes"
    elif [ -d "$HOME/.agents" ] || [ -d "$HOME/.codex" ] || [ -d "$HOME/.pi" ] || [ -d "$HOME/.omp" ]; then agent="agents"
    elif [ -d "$HOME/.claude" ]; then agent="claude"
    else say "No supported agent found. Run again with --agent openclaw|hermes|claude|agents, or --dir <your agent's skills folder>."; exit 1
    fi
    say "Found $agent. (Use --agent to pick another.)"
  fi
  case "$agent" in
    openclaw) dir="$HOME/.openclaw/skills" ;;
    hermes) dir="$HOME/.hermes/skills" ;;
    claude) dir="$HOME/.claude/skills" ;;
    agents) dir="$HOME/.agents/skills" ;;
    *) say "--agent must be openclaw, hermes, claude or agents (or use --dir)."; exit 1 ;;
  esac
fi
target="$dir/$NAME"

# Fetch into a temporary folder first, so a failed download leaves nothing half done.
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
for f in "${FILES[@]}"; do
  if [ -n "${RAP_SKILL_LOCAL:-}" ]; then cp "$RAP_SKILL_LOCAL/$f" "$tmp/$f"
  else curl -fsSL "$SOURCE/$f" -o "$tmp/$f"
  fi
done
head -n 3 "$tmp/SKILL.md" | grep -q "^name: $NAME\$" || { say "The download did not look like the skill. Nothing was changed."; exit 1; }
node --check "$tmp/rap-call.mjs" >/dev/null || { say "The download did not look like the skill. Nothing was changed."; exit 1; }

mkdir -p "$target"
for f in "${FILES[@]}"; do cp "$tmp/$f" "$target/$f"; done
chmod 755 "$target/rap-call.mjs" "$target/install.sh"
say "Installed the skill in $target"

# Ask from the terminal, also when this script itself came in through a pipe.
tty_in=/dev/tty
if ! { : <"$tty_in"; } 2>/dev/null; then tty_in=""; fi

if [ -z "$network" ]; then
  if [ -n "$tty_in" ]; then
    printf 'Network for this Budget key, devnet or mainnet [devnet]: '
    read -r network <"$tty_in" || network=""
  fi
  network="${network:-devnet}"
fi
network="$(printf '%s' "$network" | tr '[:upper:]' '[:lower:]')"
case "$network" in devnet|mainnet) ;; *) say "Network must be devnet or mainnet."; exit 1 ;; esac

key=""
if [ "$ask_key" -eq 1 ]; then
  if [ -z "$tty_in" ]; then
    say "No terminal to ask for the key. Run this again in a terminal to add it."
  else
    printf 'Paste your Budget key (starts with rap_budget_; it will not show): '
    IFS= read -rs key <"$tty_in" || key=""
    printf '\n'
    key="$(printf '%s' "$key" | tr -d '[:space:]')"
    if [ -n "$key" ] && ! printf '%s' "$key" | grep -Eq '^rap_budget_[A-Za-z0-9_-]{20,100}[.][0-9a-f]{32}$'; then
      key=""; say "That does not look like a Budget key. Nothing was saved. Run this again to try once more."
    fi
  fi
fi

# Save settings: readable by you alone, the key never echoed.
umask 077
mkdir -p "$CONFIG_DIR"; chmod 700 "$CONFIG_DIR"
old_key=""
if [ -f "$CONFIG_FILE" ]; then old_key="$(sed -n 's/^RAP_BUDGET_KEY=//p' "$CONFIG_FILE" | head -n 1)"; fi
[ -n "$key" ] || key="$old_key"
{
  printf 'RAP_BUDGET_NETWORK=%s\n' "$network"
  [ -z "$key" ] || printf 'RAP_BUDGET_KEY=%s\n' "$key"
} >"$CONFIG_FILE.tmp"
mv "$CONFIG_FILE.tmp" "$CONFIG_FILE"
chmod 600 "$CONFIG_FILE"
key=""; old_key=""

if node "$target/rap-call.mjs" check >/dev/null; then
  say "Budget key saved for $network. Your agent can now pay providers on this Budget."
else
  say "No Budget key saved yet. Run this installer again when you have one."
fi
if [ "${agent:-}" = "openclaw" ]; then
  say "If your OpenClaw agents each list their skills in openclaw.json, add \"$NAME\" to the skills list of the agent that should buy, then restart the gateway."
fi
say "Start a new session of your agent so it picks up the skill."
