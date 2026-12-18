#!/usr/bin/env python3
"""CLI and boot-service management for WTS GUI.

    wts_gui.py [run] [port]        foreground server, opens a browser
    wts_gui.py install [--port N]  register the boot service and start it
    wts_gui.py uninstall
    wts_gui.py start|stop|restart|status

Linux uses systemd, Windows uses a pywin32 service registered with `sc`.
"""

import argparse
import getpass
import os
import shlex
import subprocess
import sys
import tempfile
import time
from pathlib import Path

FROZEN = getattr(sys, "frozen", False)
HERE = Path(sys.executable).resolve().parent if FROZEN else Path(__file__).resolve().parent

SERVICE_NAME = "WtsGui"
SERVICE_DISPLAY = "WTS GUI"
SERVICE_DESC = "Wireless Test System web GUI"
UNIT_NAME = "wts-gui"
UNIT_FILE = Path("/etc/systemd/system/%s.service" % UNIT_NAME)

DEFAULT_PORT = 8000
DEFAULT_HOST = "127.0.0.1"
LOG_FILE = "wts_gui.log"
_SERVICE_STATE = {"port": DEFAULT_PORT, "host": DEFAULT_HOST}


def program_argv():
    """argv prefix that re-launches this program (script or frozen exe)."""
    if FROZEN:
        return [sys.executable]
    return [sys.executable, str(HERE / "wts_gui.py")]


def _run(cmd):
    print("+ " + " ".join(shlex.quote(str(c)) for c in cmd))
    return subprocess.call(cmd)


def cmd_run(port, host=DEFAULT_HOST):
    from wts_server import run_server
    run_server(port, host=host)
    return 0


def cmd_service(port, host=DEFAULT_HOST):
    """Server for service mode: no browser launch, no heartbeat auto-shutdown."""
    _SERVICE_STATE["port"] = port
    _SERVICE_STATE["host"] = host
    from wts_server import run_server
    run_server(port, service_mode=True, host=host)
    return 0


# --- Linux (systemd) -------------------------------------------------------

def _linux_unit_text(port, host=DEFAULT_HOST):
    user = os.environ.get("SUDO_USER") or getpass.getuser()
    try:
        import pwd
        home = pwd.getpwnam(user).pw_dir
    except Exception:
        home = os.path.expanduser("~")

    exec_start = " ".join(shlex.quote(c)
                          for c in program_argv() + ["service", "--port", str(port), "--host", host])
    return """[Unit]
Description=WTS GUI
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User={user}
Environment=HOME={home}
WorkingDirectory={workdir}
ExecStart={exec_start}
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
""".format(user=user, home=home, workdir=str(HERE), exec_start=exec_start)


def linux_install(port, host=DEFAULT_HOST):
    if os.geteuid() != 0:
        print("run with sudo: sudo %s install" % " ".join(program_argv()))
        return 1
    UNIT_FILE.write_text(_linux_unit_text(port, host), encoding="utf-8")
    _run(["systemctl", "daemon-reload"])
    _run(["systemctl", "enable", "--now", UNIT_NAME])
    print("installed %s and started (%s:%d)" % (UNIT_FILE, host, port))
    return 0


def linux_uninstall():
    if os.geteuid() != 0:
        print("run with sudo: sudo %s uninstall" % " ".join(program_argv()))
        return 1
    _run(["systemctl", "disable", "--now", UNIT_NAME])
    try:
        UNIT_FILE.unlink()
    except FileNotFoundError:
        pass
    _run(["systemctl", "daemon-reload"])
    return 0


def linux_ctl(action):
    return _run(["systemctl", action, UNIT_NAME])


def linux_status():
    rc = subprocess.call(["systemctl", "is-active", UNIT_NAME])
    subprocess.call(["systemctl", "status", UNIT_NAME, "--no-pager", "-n", "5"])
    return 0 if rc == 0 else 1


# --- Windows (pywin32) -----------------------------------------------------

def _write_bat(lines):
    fd, path = tempfile.mkstemp(suffix=".bat", prefix="wts-gui-")
    with os.fdopen(fd, "w", encoding="utf-8", newline="\r\n") as fh:
        fh.write("\r\n".join(lines) + "\r\n")
    return path


def win_install(port, host=DEFAULT_HOST):
    if not FROZEN:
        print("install expects the packaged exe - run build_windows.bat, then:")
        print("  wts_gui.exe install")
        return 1

    bin_path = '\\"%s\\" service --port %d --host %s' % (sys.executable, port, host)

    lines = [
        "@echo off",
        "sc stop %s >nul 2>&1" % SERVICE_NAME,
        "sc delete %s >nul 2>&1" % SERVICE_NAME,
        'sc create %s binPath= "%s" start= auto obj= LocalSystem DisplayName= "%s"'
        % (SERVICE_NAME, bin_path, SERVICE_DISPLAY),
        'sc description %s "%s"' % (SERVICE_NAME, SERVICE_DESC),
        "sc failure %s reset= 86400 actions= restart/5000/restart/10000/restart/30000" % SERVICE_NAME,
        "sc start %s" % SERVICE_NAME,
    ]

    bat = _write_bat(lines)
    try:
        return _run(["cmd.exe", "/c", bat])
    finally:
        try:
            os.remove(bat)
        except OSError:
            pass


def win_uninstall():
    rc = _run(["sc", "stop", SERVICE_NAME])
    rc2 = _run(["sc", "delete", SERVICE_NAME])
    return rc2 if rc2 != 0 else rc


def win_status():
    return subprocess.call(["sc", "query", SERVICE_NAME])


def win_ctl(action):
    if action in ("start", "stop"):
        return _run(["sc", action, SERVICE_NAME])

    if action == "restart":
        _run(["sc", "stop", SERVICE_NAME])
        for _ in range(30):
            state = subprocess.run(["sc", "query", SERVICE_NAME], capture_output=True, text=True)
            if state.returncode != 0 or "STOPPED" in state.stdout.upper():
                break
            time.sleep(1)
        return _run(["sc", "start", SERVICE_NAME])

    return 1


def cmd_service_win(port, host=DEFAULT_HOST):
    """Entry point when launched by the Windows service manager."""
    _SERVICE_STATE["port"] = port
    _SERVICE_STATE["host"] = host

    import servicemanager
    import win32event
    import win32service
    import win32serviceutil

    class WtsGuiService(win32serviceutil.ServiceFramework):
        _svc_name_ = SERVICE_NAME
        _svc_display_name_ = SERVICE_DISPLAY
        _svc_description_ = SERVICE_DESC

        def __init__(self, args):
            win32serviceutil.ServiceFramework.__init__(self, args)
            self.hWaitStop = win32event.CreateEvent(None, 0, 0, None)

        def SvcStop(self):
            self.ReportServiceStatus(win32service.SERVICE_STOP_PENDING)
            try:
                import wts_server
                httpd = getattr(wts_server, "HTTPD", None)
                if httpd is not None:
                    httpd.shutdown()
            except Exception:
                pass
            win32event.SetEvent(self.hWaitStop)

        def SvcDoRun(self):
            servicemanager.LogMsg(servicemanager.EVENTLOG_INFORMATION_TYPE,
                                  servicemanager.PYS_SERVICE_STARTED,
                                  (self._svc_name_, ""))
            try:
                log = open(str(HERE / LOG_FILE), "a", buffering=1, encoding="utf-8")
                sys.stdout = log
                sys.stderr = log
                print("WTS GUI service starting on %s:%d" % (_SERVICE_STATE["host"], _SERVICE_STATE["port"]))
                cmd_service(_SERVICE_STATE["port"], _SERVICE_STATE["host"])
            except Exception as exc:
                try:
                    servicemanager.LogErrorMsg(str(exc))
                except Exception:
                    pass

    try:
        servicemanager.Initialize()
        servicemanager.PrepareToHostSingle(WtsGuiService)
        servicemanager.StartServiceCtrlDispatcher()
    except Exception as exc:
        print("this command is for the Windows service manager only (%s)" % exc)
        return 1
    return 0


# --- dispatch --------------------------------------------------------------

def dispatch(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0].isdigit():
        argv = ["run"] + argv

    ap = argparse.ArgumentParser(prog="wts_gui",
                                 description="WTS GUI - Wireless Test System web interface")
    ap.add_argument("command", nargs="?", default="run",
                    choices=["run", "install", "uninstall", "start", "stop", "restart", "status", "service"])
    ap.add_argument("port_pos", nargs="?", type=int, default=None)
    ap.add_argument("--port", dest="port_opt", type=int, default=None)
    ap.add_argument("--host", default=None,
                    help="bind address (default 127.0.0.1; 0.0.0.0 to allow remote access - no auth!)")
    args = ap.parse_args(argv)

    port = args.port_opt or args.port_pos or DEFAULT_PORT
    host = args.host or DEFAULT_HOST

    if args.command == "run":
        return cmd_run(port, host)
    if args.command == "service":
        return cmd_service_win(port, host) if os.name == "nt" else cmd_service(port, host)
    if args.command == "install":
        return win_install(port, host) if os.name == "nt" else linux_install(port, host)
    if args.command == "uninstall":
        return win_uninstall() if os.name == "nt" else linux_uninstall()
    if args.command == "status":
        return win_status() if os.name == "nt" else linux_status()
    return win_ctl(args.command) if os.name == "nt" else linux_ctl(args.command)
