#!/usr/bin/env python3
"""GNOME tray controls for the local Muse Relay backend."""

import argparse
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
from threading import Thread
from urllib.request import urlopen

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("AyatanaAppIndicator3", "0.1")
from gi.repository import AyatanaAppIndicator3 as Indicator, Gio, GLib, Gtk

SERVICE = "muse-relay-backend.service"
SERVER_DIR = Path(__file__).resolve().parents[2] / "server"
BUILD_COMMIT_FILE = SERVER_DIR.parent / "dashboard" / "dist" / "build-commit.txt"


def systemctl(*args, check=True):
    env = os.environ.copy()
    runtime = env.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
    env["DBUS_SESSION_BUS_ADDRESS"] = f"unix:path={runtime}/bus"
    return subprocess.run(
        ["systemctl", "--user", *args, SERVICE],
        check=check,
        env=env,
        capture_output=True,
        text=True,
        timeout=45,
    )


def stop_legacy(pid):
    """Hand off an existing manual launch on the first restart."""
    try:
        fd = os.pidfd_open(pid)
    except ProcessLookupError:
        return
    try:
        proc = Path("/proc") / str(pid)
        try:
            matches = (
                proc.stat().st_uid == os.getuid()
                and (proc / "cwd").resolve(strict=True) == SERVER_DIR
                and (proc / "exe").resolve(strict=True).name == "node"
                and (proc / "cmdline").read_bytes().split(b"\0")[1:] == [b"dist/index.js", b""]
            )
        except FileNotFoundError:
            return
        if not matches:
            raise RuntimeError("Tiến trình cũ không khớp với Muse Relay.")
        signal.pidfd_send_signal(fd, signal.SIGTERM)
        poller = select.poll()
        poller.register(fd, select.POLLIN)
        if not poller.poll(15000):
            raise RuntimeError("Backend cũ chưa dừng sau 15 giây.")
    finally:
        os.close(fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--legacy-pid", type=int)
    parser.add_argument("--port", type=int, default=55000)
    args = parser.parse_args()
    dashboard = f"http://127.0.0.1:{args.port}"
    app = Gio.Application(application_id="local.muserelay.Tray")
    app.register()
    if app.get_is_remote():
        return

    indicator = Indicator.Indicator.new(
        "muse-relay", str(Path(__file__).with_name("muse-relay-icon.png").resolve()),
        Indicator.IndicatorCategory.APPLICATION_STATUS
    )
    indicator.set_status(Indicator.IndicatorStatus.ACTIVE)
    indicator.set_title("Muse Relay")

    menu = Gtk.Menu()
    status = Gtk.MenuItem(label="Muse Relay")
    status.set_sensitive(False)
    menu.append(status)

    build_commit = Gtk.MenuItem()
    build_commit.set_sensitive(False)
    menu.append(build_commit)

    def refresh_build_commit():
        try:
            label = BUILD_COMMIT_FILE.read_text(encoding="utf-8").strip()
        except (OSError, UnicodeError):
            label = ""
        display = f"Commit {label}" if label else "Commit chưa xác định"
        if build_commit.get_label() != display:
            build_commit.set_label(display)
        return GLib.SOURCE_CONTINUE

    refresh_build_commit()
    GLib.timeout_add_seconds(5, refresh_build_commit)

    def add_item(label, callback):
        item = Gtk.MenuItem(label=label)
        item.connect("activate", callback)
        menu.append(item)
        return item

    def notify(message):
        notification = Gio.Notification.new("Muse Relay")
        notification.set_body(message)
        app.send_notification("restart", notification)

    def finish(message):
        status.set_label(message)
        refresh_build_commit()
        for item in action_items:
            item.set_sensitive(True)
        notify(message)
        return GLib.SOURCE_REMOVE

    def restart_backend():
        try:
            if args.legacy_pid and systemctl("is-active", check=False).returncode != 0:
                stop_legacy(args.legacy_pid)
                args.legacy_pid = None
            systemctl("restart")
            for _ in range(20):
                try:
                    with urlopen(f"{dashboard}/api/health", timeout=1) as response:
                        if response.status == 200:
                            GLib.idle_add(finish, "Đã khởi động lại backend")
                            return
                except OSError:
                    GLib.usleep(500_000)
            raise RuntimeError("Backend chưa phản hồi sau khi khởi động.")
        except (OSError, subprocess.SubprocessError, RuntimeError) as error:
            detail = getattr(error, "stderr", None) or str(error)
            GLib.idle_add(finish, f"Không thể restart: {detail.strip()}")

    def build_project():
        try:
            result = subprocess.run(
                ["npm", "run", "build"],
                cwd=SERVER_DIR.parent,
                check=False,
            )
            if result.returncode:
                message = f"Build lỗi (mã {result.returncode})"
            else:
                message = "Build hoàn tất"
        except OSError as error:
            print(error, file=sys.stderr)
            message = "Không chạy được npm"
        GLib.idle_add(finish, message)

    def start_action(message, target):
        for item in action_items:
            item.set_sensitive(False)
        status.set_label(message)
        Thread(target=target, daemon=True).start()

    add_item("Mở dashboard", lambda _: Gio.AppInfo.launch_default_for_uri(dashboard, None))
    build = add_item("Build", lambda _: start_action("Đang build…", build_project))
    restart = add_item(
        "Khởi động lại backend",
        lambda _: start_action("Đang khởi động lại backend…", restart_backend),
    )
    menu.append(Gtk.SeparatorMenuItem())
    quit_item = add_item("Thoát biểu tượng", lambda _: Gtk.main_quit())
    action_items = (build, restart, quit_item)
    indicator.set_menu(menu)
    menu.show_all()
    Gtk.main()


if __name__ == "__main__":
    main()
