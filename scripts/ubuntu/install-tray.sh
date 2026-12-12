#!/usr/bin/env bash
set -euo pipefail

root=$(realpath -- "$(dirname -- "${BASH_SOURCE[0]}")/../..")
node=$(command -v node)
unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
autostart_dir="${XDG_CONFIG_HOME:-$HOME/.config}/autostart"
legacy_pid=${1:-}
port=${2:-55000}

if [[ ( -n $legacy_pid && ! $legacy_pid =~ ^[1-9][0-9]*$ ) || ! $port =~ ^[1-9][0-9]*$ ]]; then
    printf 'Usage: %s [legacy-backend-pid] [http-port]\n' "$0" >&2
    exit 2
fi

/usr/bin/python3 -c 'import gi; gi.require_version("AyatanaAppIndicator3", "0.1"); from gi.repository import AyatanaAppIndicator3'
test -f "$root/server/dist/index.js"
mkdir -p "$unit_dir" "$autostart_dir"

cat > "$unit_dir/muse-relay-backend.service" <<EOF
[Unit]
Description=Muse Relay backend

[Service]
WorkingDirectory=$root/server
ExecStart="$node" dist/index.js
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
EOF

cat > "$autostart_dir/local.muserelay.Tray.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Muse Relay Tray
Exec=/usr/bin/python3 "$root/scripts/ubuntu/muse-relay-tray.py" --port $port
Icon=view-refresh-symbolic
Terminal=false
EOF

manager=(env "DBUS_SESSION_BUS_ADDRESS=unix:path=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/bus")
"${manager[@]}" systemctl --user daemon-reload
"${manager[@]}" systemctl --user enable muse-relay-backend.service

args=(--port "$port")
if [[ -n $legacy_pid ]]; then
    args+=(--legacy-pid "$legacy_pid")
fi
if ! "${manager[@]}" systemctl --user is-active --quiet muse-relay-tray-session.service; then
    session_env=()
    for name in DISPLAY WAYLAND_DISPLAY XAUTHORITY DBUS_SESSION_BUS_ADDRESS; do
        if [[ -n ${!name:-} ]]; then
            session_env+=(--setenv="$name=${!name}")
        fi
    done
    "${manager[@]}" systemd-run --user --collect --unit=muse-relay-tray-session "${session_env[@]}" \
        /usr/bin/python3 "$root/scripts/ubuntu/muse-relay-tray.py" "${args[@]}"
fi
