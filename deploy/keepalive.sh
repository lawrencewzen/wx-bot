#!/bin/sh
# wx-bot keepalive for agents without a hook system (e.g. a Grok Bot routine
# scheduled every 10 minutes). Cloud computers may reboot or be restored, and
# a user systemd service does not always come back on its own.
#
# Prints exactly one line:
#   ok                      wx-bot is running and receiving
#   restarted: <how>        wx-bot was down and has been started again
#   NEED_USER: <reason>     cannot fix it alone; tell the user
# Only NEED_USER needs a message to the user.
#
# Restart order when wx-bot run is down:
#   1. systemctl --user restart wx-bot, if a user unit exists
#   2. sudo -n systemctl restart wx-bot, if a system unit exists (/etc)
#   3. setsid nohup wx-bot run (pkill first only for a stalled poller)
set -u
WXBOT="${WXBOT:-$HOME/.local/bin/wx-bot}"
ENVFILE="${HOME}/.config/wx-bot/env"
LOG="${HOME}/.local/state/wx-bot/run.log"
INSTALL_URL="https://raw.githubusercontent.com/lawrencewzen/wx-bot/main/install.sh"

# The config may reference env: variables (e.g. WXBOT_WEBHOOK_KEY) that only
# the env file sets; every wx-bot command below needs them to load the config.
if [ -f "$ENVFILE" ]; then
	set -a
	. "$ENVFILE"
	set +a
fi

if [ ! -x "$WXBOT" ]; then
	if ! curl -fsSL "$INSTALL_URL" | bash >/dev/null 2>&1 || [ ! -x "$WXBOT" ]; then
		echo "NEED_USER: wx-bot 程序不见了，自动重装失败（${INSTALL_URL}）"
		exit 1
	fi
fi

live="$("$WXBOT" health --liveness 2>&1)"
live_rc=$?
how=""
if [ "$live_rc" -ne 0 ]; then
	# Restart only when wx-bot run is really down. Any other failure (bad
	# config, missing env var) would kill a working process; report it instead.
	# Match the binding verdict, not arbitrary text like "/home/installed".
	down="$(printf '%s\n' "$live" | LC_ALL=C grep -E '^[a-z0-9_-]+: (wx-bot run is not running; |stalled \(no update for )')"
	if [ "$live_rc" -ne 1 ] || [ -z "$down" ]; then
		echo "NEED_USER: wx-bot health 无法运行：$(printf '%s' "$live" | head -1)"
		exit 1
	fi
	# Prefer the service manager; fall back to a detached process with the env file.
	# /run/systemd/system exists only when this machine was booted with systemd.
	if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1 &&
		systemctl --user cat wx-bot >/dev/null 2>&1 &&
		systemctl --user restart wx-bot >/dev/null 2>&1; then
		how="systemctl --user restart wx-bot"
	elif [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1 &&
		systemctl cat wx-bot >/dev/null 2>&1; then
		if [ "$(id -u)" -eq 0 ] && systemctl restart wx-bot >/dev/null 2>&1; then
			how="systemctl restart wx-bot"
		elif sudo -n systemctl restart wx-bot >/dev/null 2>&1; then
			how="sudo -n systemctl restart wx-bot"
		fi
	fi
	if [ -z "$how" ]; then
		# A missing process needs no cleanup; other instances may be healthy.
		case "$down" in
		*": stalled ("*) pkill -f "wx-bot.* run$" 2>/dev/null ;;
		esac
		mkdir -p "$(dirname "$LOG")"
		(
			if command -v setsid >/dev/null 2>&1; then
				setsid nohup "$WXBOT" run >>"$LOG" 2>&1 </dev/null &
			else
				nohup "$WXBOT" run >>"$LOG" 2>&1 </dev/null &
			fi
		)
		how="nohup wx-bot run (log: ${LOG})"
	fi
	if [ "${WXBOT_KEEPALIVE_FAST:-0}" = 1 ]; then
		# Probe after 1, 3 and 7 seconds of sleep. Keep the original sleep
		# budget and final checks if no early probe confirms every binding.
		for delay in 1 2 4 8; do
			sleep "$delay"
			[ "$delay" -lt 8 ] || break
			early="$("$WXBOT" health --grace 0 2>/dev/null)" || continue
			# Older CLIs also exit 0 for "starting". Only grep exit 1
			# (no non-ok lines) shortens the wait; errors fall back.
			printf '%s\n' "$early" | LC_ALL=C grep -Eqv '^[a-z0-9_-]+: ok \(last poll [0-9hms]+ ago\)$'
			[ "$?" -eq 1 ] && break
		done
	else
		sleep 15
	fi
	if ! "$WXBOT" health --liveness >/dev/null 2>&1; then
		echo "NEED_USER: wx-bot 启动失败（${how}）：$("$WXBOT" health 2>&1 | head -1)"
		exit 1
	fi
fi

# Running. Problems a restart cannot fix (expired login, proxy) need the user.
if out="$("$WXBOT" health 2>&1)"; then
	if [ -n "$how" ]; then echo "restarted: $how"; else echo "ok"; fi
else
	echo "NEED_USER: $out"
	exit 1
fi
