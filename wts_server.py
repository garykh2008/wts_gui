import sys
import os
import re
import json
import logging
import zipfile
import shutil
import threading
import signal
import subprocess
import xml.etree.ElementTree as ET
from datetime import datetime
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import socket
from concurrent.futures import ThreadPoolExecutor

logger = logging.getLogger("wts")

# Global variables for application state
DATA_DIR = ""
RESOURCE_DIR = ""
LOG_DIR_PATH = ""
TMS_CLIENT_CONF_PATH = ""
NOT_SUPPORT_DEFAULT_PATH = ""
WTS_EXECUTABLE_PATH = ""
USE_WSL = False
LINUX_EDITOR_COMMAND = None

# Current active test runner state
RUNNER_LOCK = threading.Lock()
ACTIVE_SUBPROCESS = None
# The runner writes its raw output into OUTPUT_HISTORY as CHUNKS, not lines.
# WTS draws its device-configuration progress bars with carriage returns and
# cursor-up escapes, so line-splitting would destroy them; the browser gets the
# original byte stream and renders it in a real terminal emulator (xterm.js).
# A chunk normally ends on a newline, so the buffer still reads as lines in a
# log viewer, but a redraw sequence stays in one chunk.
OUTPUT_HISTORY = []
# Absolute index of OUTPUT_HISTORY[0] once older chunks get trimmed (see #7).
# SSE consumers track an absolute index and subtract this base.
OUTPUT_HISTORY_BASE = 0
# Cap on retained output chunks so long runs cannot exhaust memory. When the
# buffer exceeds MAX, it is trimmed back down to KEEP and the base advances.
OUTPUT_HISTORY_MAX = 200000
OUTPUT_HISTORY_KEEP = 150000
# Plain-text mirror of the current run's output with ANSI escapes removed, used
# by the Copy button and by the result-line scans that drive the live counters.
OUTPUT_TEXT_LINES = []
OUTPUT_TEXT_MAX = 20000
IS_RUNNING = False
# Where keystrokes typed into the browser terminal go while a run is active: a
# (kind, handle) pair for the running child, or None when no run can take input.
# kind is "fd" (POSIX PTY master), "winpty" (pywinpty console), "str"/"bytes"
# (text / binary stdin pipe, which needs CR converted to a line ending).
RUNNER_INPUT = None
# Snapshot of log-folder names present when the current run started, used to
# scope "current run only" analytics to genuinely new folders (replaces the
# fragile time.time()-3.0 heuristic).
CURRENT_RUN_BASELINE_FOLDERS = set()

# Session Settings File
SETTINGS_FILE = "wts_gui.settings.json"
SESSION_SETTINGS = {}
SETTINGS_LOCK = threading.Lock()

# Keys /api/settings/save is allowed to write. Deliberately excludes
# config_path and config_presets, which have dedicated endpoints and would be
# corrupted by a generic write.
EDITABLE_SETTINGS = {
    "log_filter_date",
    "result_filter_date",
    "compare_filter_date",
    "tms_upload_timeout",
}

import time
import webbrowser

LAST_HEARTBEAT = time.time()
HTTPD = None

def init_paths():
    global DATA_DIR, RESOURCE_DIR, LOG_DIR_PATH, TMS_CLIENT_CONF_PATH, NOT_SUPPORT_DEFAULT_PATH
    global WTS_EXECUTABLE_PATH, USE_WSL, LINUX_EDITOR_COMMAND, SESSION_SETTINGS
    
    if getattr(sys, 'frozen', False) and hasattr(sys, '_MEIPASS'):
        DATA_DIR = os.path.dirname(sys.executable)
        RESOURCE_DIR = sys._MEIPASS
    else:
        DATA_DIR = os.path.dirname(os.path.abspath(__file__))
        RESOURCE_DIR = DATA_DIR

    LOG_DIR_PATH = os.path.join(DATA_DIR, 'log')
    TMS_CLIENT_CONF_PATH = os.path.join(os.path.dirname(DATA_DIR), 'config', 'TmsClient.conf')
    NOT_SUPPORT_DEFAULT_PATH = os.path.join(DATA_DIR, "wts_not_support.json")

    WTS_EXECUTABLE_PATH = os.path.join(DATA_DIR, 'wts')
    if os.name == 'nt':
        wts_exe_path = os.path.join(DATA_DIR, 'wts.exe')
        if os.path.exists(wts_exe_path):
            WTS_EXECUTABLE_PATH = wts_exe_path
        else:
            USE_WSL = True
            
    if os.name != 'nt':
        for e in ['gedit', 'xdg-open', 'kate', 'mousepad']:
            if shutil.which(e):
                LINUX_EDITOR_COMMAND = [e]
                break

    # Load session settings
    settings_path = os.path.join(DATA_DIR, SETTINGS_FILE)
    logger.debug(f"Loading session settings from: {settings_path}")
    if os.path.exists(settings_path):
        try:
            with open(settings_path, 'r', encoding='utf-8') as f:
                SESSION_SETTINGS = json.load(f)
            logger.debug(f"Loaded session settings: {SESSION_SETTINGS}")
        except Exception as e:
            logger.error(f"Failed to load session settings: {e}")
    else:
        logger.debug(f"Session settings file does not exist.")

def save_session():
    # Settings are written from several request threads (date filters, config
    # path, presets), so serialise and write via a temp file + atomic replace:
    # a plain truncate-and-write can leave an empty/partial JSON file if two
    # writes overlap or the process dies mid-write.
    try:
        with SETTINGS_LOCK:
            settings_path = os.path.join(DATA_DIR, SETTINGS_FILE)
            logger.debug(f"Saving session settings to: {settings_path}")
            tmp_path = settings_path + ".tmp"
            with open(tmp_path, 'w', encoding='utf-8') as f:
                json.dump(SESSION_SETTINGS, f, indent=4)
            os.replace(tmp_path, settings_path)
            logger.debug(f"Session settings saved successfully.")
    except Exception as e:
        logger.error(f"Failed to save session settings: {e}")

def get_presets_dir():
    d = os.path.join(DATA_DIR, "config_presets")
    os.makedirs(d, exist_ok=True)
    return d

def safe_preset_filename(name, presets):
    """Derive a filesystem-safe, unique .cfg filename for a preset name."""
    base = re.sub(r'[^A-Za-z0-9_-]+', '_', name).strip('_') or "preset"
    existing = {p.get("file") for p in presets}
    candidate = f"{base}.cfg"
    i = 1
    while candidate in existing:
        candidate = f"{base}_{i}.cfg"
        i += 1
    return candidate

# --- Configuration File Parsers ---

def load_config_data(p):
    if not os.path.exists(p):
        return [], {}
    
    config_data = []
    device_lines = {}
    
    with open(p, 'r', encoding='utf-8') as f:
        for i, line in enumerate(f):
            s = line.strip()
            if s.startswith("#$") or s.startswith("$"):
                config_data.append({'original': line, 'modified': line, 'type': 'other', 'device': None, 'key': "", 'value': ""})
                continue

            tk = s.lstrip('#').strip()
            it, dev = 'other', None
            
            if tk.lower().startswith("wfa_control_agent_"):
                parts = tk.split('!')
                if len(parts) > 1:
                    cand = parts[0][len("wfa_control_agent_"):].lower()
                    if (cand.endswith('_ap') or cand.endswith('_sta')) and not cand.startswith('capture_') and not cand.startswith('sniff_'):
                        dev = cand
                        device_lines.setdefault(dev, []).append(i)
            
            k, v = tk, ""
            if tk:
                if tk.startswith("define!") and tk.count('!') >= 2:
                    parts = tk.split('!', 2)
                    k, v, it = parts[1], parts[2].rstrip('!'), 'define_kv_pair'
                elif '!' in tk:
                    parts = tk.split('!', 1)
                    k_cand = parts[0]
                    v_cand = parts[1].rstrip('!')
                    if k_cand and (v_cand or "ipaddr=" in v_cand):
                        k, v, it = k_cand, v_cand, ('ip_port_pair' if "ipaddr=" in v_cand else 'kv_pair')
            
            config_data.append({'original': line, 'modified': line, 'type': it, 'device': dev, 'key': k, 'value': v})
            
    return config_data, device_lines

def parse_tms_conf(path):
    """Parse a TmsClient.conf into a list of line records.

    Each record is {index, original, key, value, type}, where 'type' is
    'kv_pair' for an uncommented KEY=VALUE line and 'comment' otherwise.
    Shared by the tms-config GET/save/toggle endpoints.
    """
    records = []
    if os.path.exists(path):
        with open(path, 'r', encoding='utf-8') as f:
            for idx, line in enumerate(f):
                s = line.strip()
                k, v, t = s, "", "comment"
                if s and not s.startswith('#') and '=' in s:
                    parts = s.split('=', 1)
                    k, v, t = parts[0].strip(), parts[1].strip(), "kv_pair"
                records.append({'index': idx, 'original': line, 'key': k, 'value': v, 'type': t})
    return records

def tms_upload_is_enabled(tms_conf_path):
    """True when TmsClient.conf has TMS_feature=FTP_feature=Enabled.

    Mirrors the check behind the "Sync with TMS Portal" toggle and the
    /api/tms-config endpoint so both agree on what "enabled" means.
    """
    return any(
        r["key"] == "TMS_feature" and r["value"].lower() == "enabled"
        for r in parse_tms_conf(tms_conf_path) if r["type"] == "kv_pair"
    )

def set_tms_upload_enabled(tms_conf_path, enabled):
    """Write TMS_feature / FTP_feature = Enabled|Disabled, preserving the file.

    Returns True on success. Only the value of those two keys is touched, so
    comments and unrelated lines survive untouched.
    """
    en_str = "Enabled" if enabled else "Disabled"
    try:
        tms_data = parse_tms_conf(tms_conf_path)
        changed = False
        for i, d in enumerate(tms_data):
            if d['key'] in ('TMS_feature', 'FTP_feature'):
                tms_data[i]['value'] = en_str
                changed = True
        if not changed:
            return False
        with open(tms_conf_path, 'w', encoding='utf-8', newline='\n') as f:
            for d in tms_data:
                f.write(f"{d['key']}={d['value']}\n" if d['type'] == 'kv_pair' else d['original'])
        return True
    except Exception as e:
        logger.error(f"Failed to set TMS upload enabled={enabled}: {e}")
        return False

# TmsClient uploads every log file of the case (wireshark .pcap included) over
# FTP before it reports back, so a big log needs far longer than a normal
# command. Overridable via the tms_upload_timeout session setting (seconds).
TMS_UPLOAD_TIMEOUT_DEFAULT = 600
TMS_UPLOAD_TIMEOUT_MIN = 30
TMS_UPLOAD_TIMEOUT_MAX = 7200

def parse_tms_upload_timeout(value):
    """Coerce a setting/body value to seconds, or None when it is unusable."""
    try:
        secs = int(float(value))
    except (TypeError, ValueError):
        return None
    if secs <= 0:
        return None
    return max(TMS_UPLOAD_TIMEOUT_MIN, min(TMS_UPLOAD_TIMEOUT_MAX, secs))

def get_tms_upload_timeout():
    secs = parse_tms_upload_timeout(SESSION_SETTINGS.get("tms_upload_timeout"))
    return secs if secs is not None else TMS_UPLOAD_TIMEOUT_DEFAULT

def upload_tms_result(program, test_case_id, timeout_sec=None):
    """Run TmsClient -wfaStaffManualRun for one case and report the outcome.

    TmsClient only uploads while Sync with TMS Portal is on, so when the user
    has it switched off (common while debugging) it is turned on just for this
    run and restored to disabled afterwards.

    timeout_sec overrides the saved setting for this one run.

    Returns the response dict; never raises.
    """
    wts_paths = get_active_wts_paths()
    bin_dir = wts_paths["bin_dir"]
    tms_conf_path = wts_paths["tms_conf"]
    tms_exe = os.path.join(bin_dir, "TmsClient.exe" if os.name == 'nt' else "TmsClient")

    if not os.path.exists(tms_exe):
        return {"error": f"TmsClient not found at {tms_exe}"}

    was_enabled = tms_upload_is_enabled(tms_conf_path)
    if not was_enabled and not set_tms_upload_enabled(tms_conf_path, True):
        return {"error": "Could not enable TMS upload in TmsClient.conf"}

    cmd = [tms_exe, "-d", "4", "-wfaStaffManualRun", program, test_case_id]
    cmd_to_run = cmd
    if os.name == 'nt' and not tms_exe.lower().endswith('.exe'):
        # Native Linux TmsClient build on Windows -> run it through WSL.
        cmd_to_run = ["wsl.exe", to_wsl_path(tms_exe)] + cmd[1:]

    timeout = parse_tms_upload_timeout(timeout_sec) or get_tms_upload_timeout()
    logger.info(f"Manual TMS upload: {' '.join(cmd)} (cwd={bin_dir}, timeout={timeout}s, "
                f"enabled_for_run={not was_enabled})")
    result = None
    try:
        proc = subprocess.run(
            cmd_to_run, cwd=bin_dir, capture_output=True, text=True,
            timeout=timeout,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0
        )
        output = ((proc.stdout or "") + (proc.stderr or "")).strip()
        if proc.returncode == 0:
            result = {"success": True, "command": ' '.join(cmd), "output": output[-4000:]}
        else:
            result = {
                "error": f"TmsClient exited with code {proc.returncode}",
                "command": ' '.join(cmd),
                "output": output[-4000:],
            }
    except subprocess.TimeoutExpired:
        result = {"error": f"TmsClient timed out after {timeout}s "
                           f"(raise the timeout in the upload dialog for larger logs)"}
    except Exception as e:
        result = {"error": f"Failed to run TmsClient: {e}"}
    finally:
        # Restore the user's setting even if the upload failed or timed out.
        if not was_enabled:
            restored = set_tms_upload_enabled(tms_conf_path, False)
            logger.info(f"TMS upload sync restored to disabled: {restored}")
            result["restoredDisabled"] = bool(restored)

    return result


def parse_tms_result(path):
    """Parse a tms_<case>.json result file into a normalized dict, or None.

    Returns None when the file is missing/unparseable or has no PASS/FAIL result
    yet, so callers can fall back to scanning the log text.
    """
    try:
        with open(path, 'r', encoding='utf-8', errors='ignore') as f:
            data = json.load(f)
    except Exception:
        return None

    # Tolerate the record being wrapped in "TmsTestResult" or given bare.
    r = data.get("TmsTestResult", data) if isinstance(data, dict) else {}
    if not isinstance(r, dict):
        return None

    tr = r.get("TestResult") or {}
    result = str(tr.get("Result", "")).strip().upper()
    if result not in ("PASS", "FAIL"):
        return None

    dut = r.get("Dut") or {}
    tb = r.get("PrimaryTestbed") or {}
    return {
        "result": result,
        "message": str(tr.get("Message", "")).strip(),
        "dutCompany": str(dut.get("company", "")).strip(),
        "dutModel": str(dut.get("model", "")).strip(),
        "dutCategory": str(dut.get("Category", "")).strip(),
        "testbedCompany": str(tb.get("company", "")).strip(),
        "testbedModel": str(tb.get("model", "")).strip(),
        "timestamp": str(r.get("TimeStamp", "")).strip(),
        "source": "tms",
    }

# Blank vendor/message fields shared by log-based results (which lack this data).
_EMPTY_RESULT_META = {
    "message": "", "dutCompany": "", "dutModel": "", "dutCategory": "",
    "testbedCompany": "", "testbedModel": "", "timestamp": "",
}

def parse_tms_run_args(folder_name):
    """Derive TmsClient's <program> <testCaseId> args from a log folder name.

    Run folders embed a timestamp and a PASS/FAIL marker around the case id,
    and their position varies, e.g.:
        UHR-4.5.1_24G_2026-10-21T19-47-08_PASS   <- current WTS layout
        2026-07-31T01-45-50Z_UHR-4.2.1_5G_FAIL
        Jun-26-2026_UHR-4.2.1_5G_PASS
    Those decorations are stripped wherever they appear, leaving just the case
    id. TmsClient wants the program name separately from it:

        TmsClient -d 4 -wfaStaffManualRun UHR UHR-4.5.1_24G

    Returns {"program", "testCaseId"} or None when the name is not parseable.
    """
    name = (folder_name or "").strip()
    if not name:
        return None

    # Split into tokens and drop the decoration tokens. A date token may carry a
    # time suffix ("2026-10-21T19-47-08") and the date itself may use either
    # separators or named months ("Jun-26-2026"). PASS/FAIL is a token too.
    ts_re = re.compile(
        r'^(?:\d{4}[-_]\d{2}[-_]\d{2}'
        r'|[A-Za-z]{3}-\d{1,2}-\d{4})'
        r'(?:[T_]\d{2}[-:]\d{2}[-:]\d{2}Z?)?$'
    )
    kept = []
    for tok in re.split(r'[_\s]+', name):
        tok = tok.strip()
        if not tok:
            continue
        if ts_re.match(tok) or tok.upper() in ('PASS', 'FAIL'):
            continue
        kept.append(tok)

    if not kept:
        return None
    name = '_'.join(kept)

    # The program name is the prefix before the first '-': UHR-4.5.1_24G -> UHR.
    program = name.split('-', 1)[0].strip()
    if not program:
        return None

    return {"program": program, "testCaseId": name}


def parse_log_result(path):
    """Determine PASS/FAIL from a log_<case>.log file, or None if unfinished."""
    try:
        with open(path, 'r', encoding='utf-8', errors='ignore') as f:
            content = f.read()
    except Exception:
        return None

    # Only record a result once the test case has actually finished executing.
    if not ("FINAL TEST RESULT" in content or "END: TEST CASE" in content
            or "Execution Time [" in content or "Stopping FTP server" in content):
        return None

    if re.search(r'FINAL TEST RESULT\s*--->\s*PASS', content, re.IGNORECASE) or "\nPASS\n" in content:
        result = "PASS"
    else:
        result = "FAIL"
    return {"result": result, "source": "log", **_EMPTY_RESULT_META}

def parse_xml_data(p):
    try:
        with open(p, 'r', encoding='utf-8') as f:
            root = ET.parse(f).getroot()
            xml_test_cases = {el.tag: el for el in root if el.tag}
            ut = set()
            for el in xml_test_cases.values():
                tb = el.find('TB_LIST')
                if tb is not None and tb.text:
                    ut.update([t.strip() for t in tb.text.split(',') if t.strip()])
            all_testbeds = sorted(list(ut))
            xml_test_case_names = sorted(xml_test_cases.keys())
            
            # Form detailed info for each test case
            details = {}
            for name, el in xml_test_cases.items():
                details[name] = {}
                def recurse(pel, pre=""):
                    for c in pel:
                        if len(list(c)) > 0:
                            recurse(c, f"{pre}{c.tag}.")
                        elif c.text and c.text.strip():
                            details[name][f"{pre}{c.tag}"] = c.text.strip()
                recurse(el)
            return xml_test_case_names, all_testbeds, details
    except Exception as e:
        logger.error(f"Error parsing XML: {e}")
        return [], [], {}

def locate_wts_executable(config_path):
    if not config_path:
        return WTS_EXECUTABLE_PATH
        
    config_dir = os.path.dirname(config_path)
    
    # Candidate 1: Same directory as config file (e.g. WTS_root/bin/)
    for name in ['wts.exe', 'wts']:
        p = os.path.join(config_dir, name)
        if os.path.exists(p):
            return p
            
    # Candidate 2: Sibling 'bin' directory (e.g. if config is in WTS_root/config/)
    sibling_bin = os.path.join(os.path.dirname(config_dir), 'bin')
    for name in ['wts.exe', 'wts']:
        p = os.path.join(sibling_bin, name)
        if os.path.exists(p):
            return p
            
    # Candidate 3: parent directory
    parent_dir = os.path.dirname(config_dir)
    for name in ['wts.exe', 'wts']:
        p = os.path.join(parent_dir, name)
        if os.path.exists(p):
            return p
            
    # Fallback to default
    return WTS_EXECUTABLE_PATH

def resolve_wts_paths(config_path):
    if not config_path:
        return {
            "wts_root": "",
            "bin_dir": DATA_DIR,
            "log_dir": os.path.join(DATA_DIR, 'log'),
            "config_dir": os.path.join(os.path.dirname(DATA_DIR), 'config'),
            "tms_conf": os.path.join(os.path.dirname(DATA_DIR), 'config', 'TmsClient.conf'),
            "not_support": os.path.join(DATA_DIR, "wts_not_support.json"),
            "wts_exe": WTS_EXECUTABLE_PATH
        }
        
    config_dir = os.path.dirname(os.path.abspath(config_path))
    
    # Primary UCC layout: config file is in UCC/cmds/<Role>/
    # wts relative to config file: ../../bin
    # log relative to config file: ../../bin/log
    # TmsClient.conf relative to config file: ../../config
    bin_dir_primary = os.path.abspath(os.path.join(config_dir, '..', '..', 'bin'))
    log_dir_primary = os.path.join(bin_dir_primary, 'log')
    config_dir_primary = os.path.abspath(os.path.join(config_dir, '..', '..', 'config'))
    tms_conf_primary = os.path.join(config_dir_primary, 'TmsClient.conf')
    not_support_primary = os.path.join(bin_dir_primary, "wts_not_support.json")
    
    # Detect primary executable
    wts_exe_primary = os.path.join(bin_dir_primary, 'wts')
    if os.name == 'nt':
        wts_exe_path = os.path.join(bin_dir_primary, 'wts.exe')
        if os.path.exists(wts_exe_path):
            wts_exe_primary = wts_exe_path
    else:
        if os.path.exists(os.path.join(bin_dir_primary, 'wts')):
            wts_exe_primary = os.path.join(bin_dir_primary, 'wts')
            
    # Check if primary UCC layout files or directories actually exist on disk
    if os.path.exists(bin_dir_primary) or os.path.exists(tms_conf_primary):
        return {
            "wts_root": os.path.abspath(os.path.join(config_dir, '..', '..')),
            "bin_dir": bin_dir_primary,
            "log_dir": log_dir_primary,
            "config_dir": config_dir_primary,
            "tms_conf": tms_conf_primary,
            "not_support": not_support_primary,
            "wts_exe": wts_exe_primary
        }
        
    # Fallback to secondary layout
    wts_exe = locate_wts_executable(config_path)
    bin_dir = os.path.dirname(wts_exe)
    
    if os.path.basename(config_dir) == 'bin':
        wts_root = os.path.dirname(config_dir)
    elif os.path.basename(config_dir) == 'config':
        wts_root = os.path.dirname(config_dir)
    else:
        wts_root = os.path.dirname(bin_dir) if bin_dir != DATA_DIR else config_dir
            
    log_dir = os.path.join(bin_dir, 'log')
    config_dir_path = os.path.join(wts_root, 'config')
    tms_conf = os.path.join(config_dir_path, 'TmsClient.conf')
    not_support = os.path.join(bin_dir, "wts_not_support.json")
    
    return {
        "wts_root": wts_root,
        "bin_dir": bin_dir,
        "log_dir": log_dir,
        "config_dir": config_dir_path,
        "tms_conf": tms_conf,
        "not_support": not_support,
        "wts_exe": wts_exe
    }

def get_active_wts_paths():
    cfg_path = SESSION_SETTINGS.get("config_path", "")
    return resolve_wts_paths(cfg_path)

def safe_path_within(base_dir, *parts):
    """Join *parts under base_dir and confirm the result stays inside base_dir.

    Returns the absolute path, or None if the join escapes base_dir (e.g. via
    '..' or an absolute path). Used to guard the log/download endpoints against
    path traversal and arbitrary-file access.
    """
    if not base_dir:
        return None
    base_abs = os.path.abspath(base_dir)
    candidate = os.path.abspath(os.path.join(base_abs, *parts))
    if candidate == base_abs or candidate.startswith(base_abs + os.sep):
        return candidate
    return None

# --- Launching GUI programs from the server ---

def _windows_session_id():
    import ctypes
    sid = ctypes.c_ulong()
    if not ctypes.windll.kernel32.ProcessIdToSessionId(os.getpid(), ctypes.byref(sid)):
        return None
    return sid.value


def _has_desktop():
    """True when a GUI started by this process can appear on a screen."""
    if os.name == 'nt':
        # Session 0 is the service session: its windows are never shown.
        sid = _windows_session_id()
        return sid is not None and sid != 0
    return bool(os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")
                or _linux_session_env())


def _linux_session_env():
    """Display variables from a logged-in desktop session of this user.

    Started at boot (systemd service) the server has no DISPLAY; borrow the
    values from a process that the same user runs inside the desktop session.
    """
    keys = ("DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR",
            "DBUS_SESSION_BUS_ADDRESS", "XDG_SESSION_TYPE")
    uid = os.getuid()
    try:
        entries = os.listdir("/proc")
    except OSError:
        return {}
    best = None
    for entry in entries:
        if not entry.isdigit() or int(entry) == os.getpid():
            continue
        pid_dir = "/proc/" + entry
        try:
            if os.stat(pid_dir).st_uid != uid:
                continue
            with open(pid_dir + "/environ", "rb") as f:
                raw = f.read()
        except OSError:
            continue
        env = {}
        for item in raw.split(b"\0"):
            name, sep, value = item.partition(b"=")
            if sep:
                env[name.decode("utf-8", "replace")] = value.decode("utf-8", "replace")
        if not (env.get("DISPLAY") or env.get("WAYLAND_DISPLAY")):
            continue
        # Prefer a full desktop session (wayland/dbus/session type set) over a
        # stray process that merely inherited DISPLAY.
        score = sum(1 for k in keys[1:] if env.get(k))
        if best is None or score > best[0]:
            best = (score, {k: env[k] for k in keys if k in env})
    return best[1] if best else {}


def _windows_find_wireshark():
    """Locate Wireshark.exe: PATH, standard install dirs, registry, file association."""
    found = shutil.which("wireshark")
    if found:
        return found
    local = os.environ.get("LOCALAPPDATA")
    candidates = [os.path.join(d, "Wireshark", "Wireshark.exe")
                  for d in (os.environ.get("ProgramFiles"),
                            os.environ.get("ProgramFiles(x86)"),
                            os.environ.get("ProgramW6432")) if d]
    if local:
        candidates.append(os.path.join(local, "Programs", "Wireshark", "Wireshark.exe"))
    for c in candidates:
        if os.path.exists(c):
            return c

    try:
        import winreg
    except ImportError:
        return None
    for subkey, value in (
            (r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\Wireshark.exe", ""),
            (r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\Wireshark.exe", ""),
            (r"SOFTWARE\Wireshark", "InstallDir")):
        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, subkey) as k:
                data, _ = winreg.QueryValueEx(k, value)
        except OSError:
            continue
        path = str(data).strip('"')
        if not path.lower().endswith(".exe"):
            path = os.path.join(path, "Wireshark.exe")
        if os.path.exists(path):
            return path
    # Last resort: whatever program Windows opens capture files with.
    for ext in (".pcapng", ".pcap"):
        try:
            with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, ext) as k:
                prog_id, _ = winreg.QueryValueEx(k, "")
            with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, prog_id + r"\shell\open\command") as k:
                cmd, _ = winreg.QueryValueEx(k, "")
        except OSError:
            continue
        m = re.match(r'^"([^"]+)"|^(\S+)', cmd.strip())
        exe = (m.group(1) or m.group(2)) if m else ""
        if exe and os.path.exists(exe):
            return exe
    return None


def _windows_launch_in_active_session(argv):
    """Start a GUI program on the logged-in user's desktop.

    A Windows service runs in session 0, where spawned windows stay invisible.
    Running as LocalSystem we can borrow the active console user's token and
    start the process in their session instead. Raises OSError on failure.
    """
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    wtsapi32 = ctypes.WinDLL("wtsapi32", use_last_error=True)
    userenv = ctypes.WinDLL("userenv", use_last_error=True)

    class STARTUPINFOW(ctypes.Structure):
        _fields_ = [
            ("cb", wintypes.DWORD),
            ("lpReserved", wintypes.LPWSTR),
            ("lpDesktop", wintypes.LPWSTR),
            ("lpTitle", wintypes.LPWSTR),
            ("dwX", wintypes.DWORD),
            ("dwY", wintypes.DWORD),
            ("dwXSize", wintypes.DWORD),
            ("dwYSize", wintypes.DWORD),
            ("dwXCountChars", wintypes.DWORD),
            ("dwYCountChars", wintypes.DWORD),
            ("dwFillAttribute", wintypes.DWORD),
            ("dwFlags", wintypes.DWORD),
            ("wShowWindow", wintypes.WORD),
            ("cbReserved2", wintypes.WORD),
            ("lpReserved2", ctypes.c_void_p),
            ("hStdInput", wintypes.HANDLE),
            ("hStdOutput", wintypes.HANDLE),
            ("hStdError", wintypes.HANDLE),
        ]

    class PROCESS_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("hProcess", wintypes.HANDLE),
            ("hThread", wintypes.HANDLE),
            ("dwProcessId", wintypes.DWORD),
            ("dwThreadId", wintypes.DWORD),
        ]

    kernel32.WTSGetActiveConsoleSessionId.restype = wintypes.DWORD
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    wtsapi32.WTSQueryUserToken.argtypes = [wintypes.ULONG, ctypes.POINTER(wintypes.HANDLE)]
    wtsapi32.WTSQueryUserToken.restype = wintypes.BOOL
    advapi32.DuplicateTokenEx.argtypes = [
        wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p, ctypes.c_int,
        ctypes.c_int, ctypes.POINTER(wintypes.HANDLE)]
    advapi32.DuplicateTokenEx.restype = wintypes.BOOL
    userenv.CreateEnvironmentBlock.argtypes = [
        ctypes.POINTER(ctypes.c_void_p), wintypes.HANDLE, wintypes.BOOL]
    userenv.CreateEnvironmentBlock.restype = wintypes.BOOL
    userenv.DestroyEnvironmentBlock.argtypes = [ctypes.c_void_p]
    userenv.DestroyEnvironmentBlock.restype = wintypes.BOOL
    advapi32.CreateProcessAsUserW.argtypes = [
        wintypes.HANDLE, wintypes.LPCWSTR, wintypes.LPWSTR,
        ctypes.c_void_p, ctypes.c_void_p, wintypes.BOOL, wintypes.DWORD,
        ctypes.c_void_p, wintypes.LPCWSTR,
        ctypes.POINTER(STARTUPINFOW), ctypes.POINTER(PROCESS_INFORMATION)]
    advapi32.CreateProcessAsUserW.restype = wintypes.BOOL

    session_id = kernel32.WTSGetActiveConsoleSessionId()
    token = wintypes.HANDLE()
    if not wtsapi32.WTSQueryUserToken(session_id, ctypes.byref(token)):
        raise OSError(ctypes.get_last_error(), "no logged-on user to launch the window in")

    dup_token = wintypes.HANDLE()
    env_block = ctypes.c_void_p()
    try:
        if not advapi32.DuplicateTokenEx(token, 0xF01FF, None, 2, 1, ctypes.byref(dup_token)):
            raise OSError(ctypes.get_last_error(), "DuplicateTokenEx failed")
        if not userenv.CreateEnvironmentBlock(ctypes.byref(env_block), dup_token, False):
            raise OSError(ctypes.get_last_error(), "CreateEnvironmentBlock failed")

        si = STARTUPINFOW()
        si.cb = ctypes.sizeof(STARTUPINFOW)
        si.lpDesktop = "winsta0\\default"
        pi = PROCESS_INFORMATION()
        cmdline = ctypes.create_unicode_buffer(subprocess.list2cmdline(argv))
        ok = advapi32.CreateProcessAsUserW(
            dup_token, None, cmdline, None, None, False,
            0x00000400,  # CREATE_UNICODE_ENVIRONMENT
            env_block, None, ctypes.byref(si), ctypes.byref(pi))
        if not ok:
            raise OSError(ctypes.get_last_error(), "CreateProcessAsUser failed")
        kernel32.CloseHandle(pi.hThread)
        kernel32.CloseHandle(pi.hProcess)
    finally:
        if env_block.value:
            userenv.DestroyEnvironmentBlock(env_block)
        if dup_token.value:
            kernel32.CloseHandle(dup_token)
        kernel32.CloseHandle(token)


def launch_gui_app(argv, env=None, fallback=None):
    """Open a document/GUI app so it is visible to the user browsing the UI.

    On an interactive desktop this is a plain Popen (or *fallback* for a file
    with no explicit program). A Windows service hands the process to the
    logged-in user's session; on Linux started at boot the desktop session's
    display variables are borrowed. Raises OSError if no desktop can show it.
    """
    if os.name == 'nt':
        if _has_desktop():
            if argv:
                subprocess.Popen(argv, env=env)
            else:
                fallback()
        elif argv:
            _windows_launch_in_active_session(argv)
        else:
            raise OSError(f"no graphical desktop available (server is in Windows session {_windows_session_id()})")
        return

    env = dict(os.environ if env is None else env)
    if not (env.get("DISPLAY") or env.get("WAYLAND_DISPLAY")):
        session_env = _linux_session_env()
        if not session_env:
            raise OSError("no graphical desktop available (DISPLAY is not set and no logged-in desktop session was found)")
        env.update(session_env)
    if argv:
        subprocess.Popen(argv, env=env)
    else:
        fallback()

# --- Subprocess execution background thread ---

def to_wsl_path(win_path):
    if not win_path:
        return ""
    # Already a Linux path (the runner lives inside the distribution): converting
    # it would resolve os.path.abspath() against the Windows CWD and point at a
    # path that does not exist in WSL.
    if win_path.startswith('/'):
        return win_path
    win_path = os.path.abspath(win_path)
    match = re.match(r'^([a-zA-Z]):(.*)$', win_path)
    if match:
        drive = match.group(1).lower()
        path = match.group(2).replace('\\', '/')
        return f"/mnt/{drive}{path}"
    return win_path.replace('\\', '/')

def parse_date_from_folder_name(name):
    # Try format 1: Month-DD-YYYY (e.g. Jun-26-2026)
    m1 = re.search(r'([A-Za-z]{3}-\d{1,2}-\d{4})', name)
    if m1:
        try:
            return datetime.strptime(m1.group(1), "%b-%d-%Y").date()
        except Exception: pass
        
    # Try format 2: YYYY-MM-DD (e.g. 2026-06-26)
    m2 = re.search(r'(\d{4}-\d{2}-\d{2})', name)
    if m2:
        try:
            return datetime.strptime(m2.group(1), "%Y-%m-%d").date()
        except Exception: pass
        
    # Try format 3: YYYY_MM_DD (e.g. 2026_06_26)
    m3 = re.search(r'(\d{4}_\d{2}_\d{2})', name)
    if m3:
        try:
            return datetime.strptime(m3.group(1), "%Y_%m_%d").date()
        except Exception: pass
        
    # Try format 4: YYYYMMDD (e.g. 20260626)
    m4 = re.search(r'(\d{8})', name)
    if m4:
        try:
            return datetime.strptime(m4.group(1), "%Y%m%d").date()
        except Exception: pass
        
    return None

_ANSI_OSC_RE = re.compile(r'\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)')
_ANSI_CSI_RE = re.compile(r'\x1b\[[0-?]*[ -/]*[@-~]')
_ANSI_ESC_RE = re.compile(r'\x1b[@-Z\\-_]')
_ANSI_OTHER_RE = re.compile(r'[\x00-\x08\x0b\x0e-\x1f\x7f]')

# Carriage returns are kept here as line breaks: the text mirror only feeds
# plain-text consumers (clipboard, "Final Test Result" scans), which want each
# redraw on its own line rather than concatenated.
def strip_ansi(text):
    """Remove ANSI/VT control sequences, returning displayable text."""
    text = _ANSI_OSC_RE.sub('', text)
    text = _ANSI_CSI_RE.sub('', text)
    text = _ANSI_ESC_RE.sub('', text)
    return _ANSI_OTHER_RE.sub('', text)

# Unterminated tail of the last chunk. Chunks normally end on a terminator, but
# a flush forced by PTY_PARTIAL_FLUSH (or a chunk boundary mid-line) leaves a
# fragment that belongs to the next line, not a line of its own.
OUTPUT_TEXT_PARTIAL = ""

def _append_text_lines(text):
    """Feed a raw chunk into the plain-text mirror, splitting on both newlines
    and carriage returns (each progress redraw becomes its own line)."""
    global OUTPUT_TEXT_PARTIAL
    # A PTY applies ONLCR, so a program's own CRLF arrives as CR CR LF and any
    # CR is followed by LF. Fold each CR-run-plus-LF into a single newline
    # first; only the remaining bare CRs are progress redraws.
    text = strip_ansi(re.sub(r'\r+\n', '\n', text))
    text = re.sub(r'\r+', '\n', text)
    if not text:
        return
    pieces = text.split('\n')
    # The first piece continues whatever the previous chunk left unfinished.
    pieces[0] = OUTPUT_TEXT_PARTIAL + pieces[0]
    OUTPUT_TEXT_PARTIAL = pieces.pop()  # "" when the chunk ended on a terminator
    if pieces:
        OUTPUT_TEXT_LINES.extend(pieces)
        if len(OUTPUT_TEXT_LINES) > OUTPUT_TEXT_MAX:
            del OUTPUT_TEXT_LINES[:len(OUTPUT_TEXT_LINES) - OUTPUT_TEXT_MAX]

def _flush_text_partial():
    """Promote a half-written final line to a real line (used at end of run so
    the tail is not lost)."""
    global OUTPUT_TEXT_PARTIAL
    if OUTPUT_TEXT_PARTIAL:
        OUTPUT_TEXT_LINES.append(OUTPUT_TEXT_PARTIAL)
        OUTPUT_TEXT_PARTIAL = ""
        if len(OUTPUT_TEXT_LINES) > OUTPUT_TEXT_MAX:
            del OUTPUT_TEXT_LINES[:len(OUTPUT_TEXT_LINES) - OUTPUT_TEXT_MAX]

def _append_output(chunk):
    """Append one chunk of runner output, trimming the buffer if it grows past
    OUTPUT_HISTORY_MAX so a long run cannot exhaust memory."""
    global OUTPUT_HISTORY_BASE
    if not chunk:
        return
    OUTPUT_HISTORY.append(chunk)
    if len(OUTPUT_HISTORY) > OUTPUT_HISTORY_MAX:
        drop = len(OUTPUT_HISTORY) - OUTPUT_HISTORY_KEEP
        del OUTPUT_HISTORY[:drop]
        OUTPUT_HISTORY_BASE += drop
    _append_text_lines(chunk)

def _find_wsl_distro():
    """Return the first WSL distribution name, or None.

    ``wsl -l -q`` prints UTF-16LE on Windows, which is why the output is decoded
    manually rather than trusted as text."""
    try:
        out = subprocess.run(["wsl.exe", "-l", "-q"], capture_output=True, timeout=15)
    except Exception as e:
        logger.warning(f"WSL probe failed: {e}")
        return None
    raw = out.stdout or b""
    if not raw:
        return None
    try:
        text = raw.decode("utf-16-le", errors="ignore") if b"\x00" in raw else raw.decode("utf-8", errors="replace")
    except Exception:
        text = raw.decode("utf-8", errors="replace")
    for line in text.splitlines():
        line = line.strip().strip("\x00")
        if line:
            return line
    return None


def build_wsl_pty_command(wsl_cmd):
    """Wrap a WSL command line so it runs under a real PTY.

    ``wsl.exe <prog>`` gives the program pipes, so WTS sees a non-TTY and skips
    its parallel progress rendering. Running it through util-linux ``script``
    inside the distribution allocates a PTY -- the same trick used on Linux --
    while the escape sequences flow back out through wsl.exe unchanged.
    """
    import shlex
    distro = _find_wsl_distro()
    inner = " ".join(shlex.quote(part) for part in wsl_cmd)
    # -f = flush after every write (so the bars animate), -e = return the
    # child's exit status, -q = no "Script started" banner.
    script_cmd = (
        "export TERM=xterm-256color; "
        "command -v script >/dev/null 2>&1 || exec " + inner + "; "
        "exec script -f -e -q -c " + shlex.quote(inner) + " /dev/null"
    )
    prefix = ["wsl.exe"]
    if distro:
        prefix += ["-d", distro]
    return prefix + ["--exec", "bash", "-lc", script_cmd]


def start_subprocess_in_pty(cmd_to_run, env, cwd):
    """Launch *cmd_to_run* attached to a pseudo-terminal instead of a pipe.

    WTS draws its parallel "Config Device" progress with carriage returns and
    cursor movement, and only does so when stdout is a TTY -- under a plain pipe
    it detects the non-interactive stream and emits nothing (or one flat line).
    A PTY makes the child see a real terminal, so the browser receives the same
    control sequences a native terminal would show.

    Returns (process, master_fd). master_fd is None when no PTY is available
    (Windows without pywinpty), in which case the caller falls back to a pipe.
    """
    if os.name == 'nt':
        # pywinpty, if installed, gives a genuine Windows console PTY. It has to
        # be imported lazily: it is a compiled extension (pywinpty ships
        # winpty.pyd / conpty) and is optional, so a plain checkout still runs.
        try:
            from winpty import PtyProcess  # type: ignore
        except ImportError:
            logger.debug("pywinpty not installed; Windows PTY unavailable")
            return None, None
        try:
            proc = PtyProcess.spawn(
                subprocess.list2cmdline(cmd_to_run) if isinstance(cmd_to_run, (list, tuple)) else cmd_to_run,
                cwd=cwd,
                env=dict(env, PYTHONUNBUFFERED="1", TERM="xterm-256color"),
                dimensions=(40, 200),
            )
            return proc, None
        except Exception as e:
            logger.warning(f"PTY spawn failed, falling back to pipe: {e}")
            return None, None

    import pty
    master_fd, slave_fd = pty.openpty()
    try:
        # A generous fixed window: the progress renderer pads and pads back with
        # cursor escapes, and a narrow terminal would make it wrap mid-redraw.
        import fcntl, termios, struct
        fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 200, 0, 0))
        child_env = dict(env)
        child_env.setdefault("TERM", "xterm-256color")
        # Keep the runner's own ANSI colours (it degrades to plain text when it
        # thinks nobody is watching, which is exactly what we want to avoid).
        child_env.pop("NO_COLOR", None)
        proc = subprocess.Popen(
            cmd_to_run,
            stdin=slave_fd, stdout=slave_fd, stderr=slave_fd,
            env=child_env, cwd=cwd, close_fds=True, start_new_session=True,
        )
    finally:
        os.close(slave_fd)
    return proc, master_fd



# A single "line" of runner output is normally short. If a partial line grows
# past this, flush it anyway: an unterminated write (a spinner, a build log
# arriving without newlines) would otherwise accumulate without bound and the
# browser would only see it once the process exits.
PTY_PARTIAL_FLUSH = 64 * 1024

def _flush_chunks(pending):
    """Split accumulated text into chunks at every newline / carriage return.

    A chunk boundary is what the browser receives as one SSE message, so this
    is what makes a progress redraw animate: each ``\\r``-terminated frame is
    delivered on its own instead of being glued to the next one. Returns the
    trailing partial line (kept until more data or EOF arrives)."""
    cut = max(pending.rfind("\n"), pending.rfind("\r"))
    if cut < 0:
        if len(pending) >= PTY_PARTIAL_FLUSH:
            _append_output(pending)
            return ""
        return pending
    _append_output(pending[:cut + 1])
    return pending[cut + 1:]


def _read_pipe_chunks(pipe):
    """Read a binary pipe in small blocks, emitting a chunk per line/redraw.

    Used for the WSL path, where wsl.exe is a plain pipe but the bytes already
    contain the PTY's escape sequences."""
    import queue

    # A prompt is written without a trailing newline and then the child blocks,
    # so a plain blocking read would not deliver it until something else happens
    # (the next step). Pump the pipe from a thread and flush on idle instead.
    incoming = queue.Queue()

    def pump():
        while True:
            try:
                data = pipe.read(4096)
            except (OSError, ValueError):
                break
            if not data:
                break
            incoming.put(data)
        incoming.put(None)

    threading.Thread(target=pump, daemon=True).start()

    pending = ""
    while True:
        try:
            data = incoming.get(timeout=0.15)
        except queue.Empty:
            if pending:
                _append_output(pending)
                pending = ""
            continue
        if data is None:
            break
        pending = _flush_chunks(pending + data.decode("utf-8", errors="replace"))
    if pending:
        _append_output(pending)


def _read_pty_output(fd, proc):
    """Pump the PTY master until the child exits, appending chunks as they
    arrive. Chunks are flushed on newline so the SSE stream stays responsive,
    and a lone '\\r' (progress redraw) also flushes -- otherwise a redraw would
    sit in the buffer until the next newline and the bar would jump instead of
    animate."""
    import select
    pending = ""
    while True:
        try:
            ready, _, _ = select.select([fd], [], [], 0.2)
        except (OSError, ValueError):
            break
        if not ready:
            if proc.poll() is not None:
                break
            # Same reason as above: a question the runner is waiting on has no
            # trailing newline, so an idle moment is the only time to show it.
            if pending:
                _append_output(pending)
                pending = ""
            continue
        try:
            data = os.read(fd, 65536)
        except OSError:
            # EIO on Linux once the child closes the slave side.
            break
        if not data:
            break
        pending = _flush_chunks(pending + data.decode("utf-8", errors="replace"))
    if pending:
        _append_output(pending)


def write_runner_input(text):
    """Forward keyboard input from the browser to the running test process.

    Some WTS cases stop and wait for an answer (a line of text, a y/n), and that
    only works when the child's stdin is reachable from the UI. Returns an error
    string, or None when the text was handed over.
    """
    if not text:
        return None
    with RUNNER_LOCK:
        sink = RUNNER_INPUT
    if sink is None:
        return "No active test run is waiting for input"

    kind, handle = sink
    logger.info(f"Console input ({kind}): {text!r}")
    # The browser sends CR for Enter. A cooked terminal would translate it, but a
    # runner that reads byte-wise (its own raw mode) waits for LF forever, so send
    # LF explicitly -- it satisfies both. A Windows console wants the CR kept.
    line = text if kind == "winpty" else text.replace("\r", "\n")
    try:
        if kind == "fd":
            os.write(handle, line.encode("utf-8", errors="replace"))
        elif kind == "winpty":
            handle.write(line)
        else:
            if kind == "str":
                handle.write(line)
            else:
                handle.write(line.encode("utf-8", errors="replace"))
            handle.flush()
    except Exception as e:
        logger.warning(f"Failed to forward terminal input: {e}")
        return f"Could not send input to the running test: {e}"
    return None


def run_tests_thread(cmd, use_wsl, cwd=None):
    global ACTIVE_SUBPROCESS, IS_RUNNING, RUNNER_INPUT

    cmd_to_run = cmd
    # True when the child runs inside WSL, where it needs the PTY wrapper (see
    # build_wsl_pty_command) to look like an interactive terminal.
    wsl_pty_cmd = None
    if os.name == 'nt' and use_wsl:
        wsl_exe_path = to_wsl_path(cmd[0])
        wsl_cmd = [wsl_exe_path] + list(cmd[1:])
        cmd_to_run = ["wsl.exe", wsl_exe_path] + cmd[1:]
        wsl_pty_cmd = build_wsl_pty_command(wsl_cmd)

    env = dict(os.environ)
    if hasattr(sys, '_MEIPASS'):
        for key in ['LD_LIBRARY_PATH', 'QT_PLUGIN_PATH', 'QML2_IMPORT_PATH']:
            orig_key = key + '_ORIG'
            if orig_key in env:
                env[key] = env[orig_key]
            else:
                env.pop(key, None)

    # WSL runs take a different route: the PTY has to be allocated *inside* the
    # distribution (there is no host-side fd for it), so they always launch via
    # wsl.exe -- no pywinpty involved.
    proc, master_fd = (None, None)
    if wsl_pty_cmd:
        ACTIVE_SUBPROCESS = subprocess.Popen(
            wsl_pty_cmd, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=False, bufsize=0,
            env=env,
            cwd=cwd,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0
        )
        proc = ACTIVE_SUBPROCESS
    else:
        proc, master_fd = start_subprocess_in_pty(cmd_to_run, env, cwd)

    try:
        if proc is not None and master_fd is None and wsl_pty_cmd:
            # Pipe from wsl.exe that already carries VT sequences; chunk on CR/LF
            # so redraws reach the browser one at a time.
            RUNNER_INPUT = ("bytes", proc.stdin)
            _read_pipe_chunks(proc.stdout)
            proc.wait()
        elif proc is not None and master_fd is not None:
            ACTIVE_SUBPROCESS = proc
            RUNNER_INPUT = ("fd", master_fd)
            _read_pty_output(master_fd, proc)
            proc.wait()
        elif proc is not None:
            # pywinpty process: no fd, read through its own interface.
            ACTIVE_SUBPROCESS = proc
            RUNNER_INPUT = ("winpty", proc)
            pending = ""
            while proc.isalive():
                try:
                    chunk = proc.read(4096)
                except EOFError:
                    break
                if chunk:
                    pending = _flush_chunks(pending + chunk)
            if pending:
                _append_output(pending)
            proc.wait()
        else:
            ACTIVE_SUBPROCESS = subprocess.Popen(
                cmd_to_run, stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                text=True, bufsize=1,
                env=env,
                cwd=cwd,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0
            )
            RUNNER_INPUT = ("str", ACTIVE_SUBPROCESS.stdin)

            for line in iter(ACTIVE_SUBPROCESS.stdout.readline, ''):
                if line:
                    _append_output(line)

            ACTIVE_SUBPROCESS.stdout.close()
            ACTIVE_SUBPROCESS.wait()
    except Exception as e:
        _append_output(f"Error running command: {e}\n")
    finally:
        # A run often ends without a trailing newline; without this the last
        # line (frequently the Final Test Result line) is missing from the
        # text mirror and from Copy.
        _flush_text_partial()
        if master_fd is not None:
            try:
                os.close(master_fd)
            except OSError:
                pass
        with RUNNER_LOCK:
            IS_RUNNING = False
            ACTIVE_SUBPROCESS = None
            RUNNER_INPUT = None

def find_paired_wireless_ip_index(config_data, agent_idx):
    if agent_idx < 0 or agent_idx >= len(config_data):
        return None
    
    agent_d = config_data[agent_idx]
    dev = agent_d.get("device")
    if not dev:
        return None
        
    val = agent_d.get("value", "")
    match = re.search(r'ipaddr=([^,!]+)', val)
    ip = match.group(1).strip() if match else ""
    
    # Target keys can either start with $ or not
    target_keys = {
        f"${dev}_wireless_ip".lower(),
        f"{dev}_wireless_ip".lower()
    }
    
    # 1. Proximity Search (scan forward up to 3 lines)
    for offset in range(1, 4):
        next_idx = agent_idx + offset
        if next_idx < len(config_data):
            d = config_data[next_idx]
            if d.get("type") in ("define_kv_pair", "kv_pair"):
                k = d.get("key", "").strip().lower()
                if k in target_keys:
                    logger.debug(f"Proximity matched paired wireless IP '{k}' at index {next_idx} for device {dev}")
                    return next_idx
                    
    # 2. Fallback Search (entire file match using IP address if available)
    if ip:
        for idx, d in enumerate(config_data):
            if d.get("type") in ("define_kv_pair", "kv_pair"):
                k = d.get("key", "").strip().lower()
                v = d.get("value", "").strip()
                if k in target_keys and v == ip:
                    logger.debug(f"IP matched paired wireless IP '{k}' at index {idx} for device {dev}")
                    return idx
                    
    return None

# --- Helper Functions for Checking Device Status (Check Alive) ---
def is_valid_ip(s):
    s = s.strip()
    try:
        socket.inet_aton(s)
        return True
    except socket.error:
        pass
    try:
        socket.inet_pton(socket.AF_INET6, s)
        return True
    except (socket.error, AttributeError):
        pass
    return False

def check_tcp_port(ip, port, timeout=1.0):
    try:
        with socket.create_connection((ip, port), timeout=timeout):
            return True
    except Exception:
        return False

def ping_ip(ip, timeout=1.0):
    if os.name == 'nt':
        cmd = ["ping", "-n", "1", "-w", str(int(timeout * 1000)), ip]
    else:
        cmd = ["ping", "-c", "1", "-W", str(int(timeout)), ip]
    try:
        res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout + 0.5)
        return res.returncode == 0
    except Exception:
        return False

# --- HTTP Request Handler ---

class WtsHTTPRequestHandler(BaseHTTPRequestHandler):
    
    def log_message(self, format, *args):
        logger.debug(f"[HTTP] {format%args}")
        sys.stdout.flush()
        
    def _send_cors_headers(self):
        # NOTE: The web UI is served from this same origin, so no
        # Access-Control-Allow-Origin header is emitted. Omitting it prevents
        # other websites the user is browsing from reading this local API
        # cross-origin (which would otherwise expose file read / delete / run).
        self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
        self.send_header('Pragma', 'no-cache')
        self.send_header('Expires', '0')

    def do_OPTIONS(self):
        self.send_response(200)
        self._send_cors_headers()
        self.end_headers()

    def do_GET(self):
        global LAST_HEARTBEAT
        LAST_HEARTBEAT = time.time()
        parsed_url = urllib.parse.urlparse(self.path)
        path = parsed_url.path
        query = urllib.parse.parse_qs(parsed_url.query)
        
        if path.startswith("/api/"):
            self.handle_api_get(path, query)
        elif path.startswith("/web-download/"):
            self.handle_zip_download(path)
        else:
            self.handle_static_serve(path)

    def handle_zip_download(self, path):
        filename = path.replace("/web-download/", "")
        filename = os.path.basename(filename)
        file_path = safe_path_within(DATA_DIR, filename)

        if file_path and os.path.exists(file_path) and os.path.isfile(file_path):
            self.send_response(200)
            self.send_header('Content-Type', 'application/octet-stream')
            self.send_header('Content-Disposition', f'attachment; filename="{filename}"')
            self.send_header('Content-Length', str(os.path.getsize(file_path)))
            self._send_cors_headers()
            self.end_headers()
            try:
                # Stream in chunks so large archives don't get read fully into memory.
                with open(file_path, 'rb') as f:
                    shutil.copyfileobj(f, self.wfile)
            except Exception as e:
                logger.error(f"Failed to write download: {e}")
        else:
            self.send_error(404, "File Not Found")

    def is_remote_client(self):
        """True when the request did not come straight from this host's loopback."""
        client = self.client_address[0] if self.client_address else ""
        if client not in ("127.0.0.1", "::1"):
            return True
        return bool(self.headers.get("X-Forwarded-For"))

    def do_POST(self):
        global LAST_HEARTBEAT
        LAST_HEARTBEAT = time.time()
        parsed_url = urllib.parse.urlparse(self.path)
        path = parsed_url.path
        
        # Read content length
        content_length = int(self.headers.get('Content-Length', 0))
        post_data = self.rfile.read(content_length) if content_length > 0 else b""
        
        if path.startswith("/api/"):
            self.handle_api_post(path, post_data)
        else:
            self.send_error(404, "Not Found")

    # Serve static frontend files
    def handle_static_serve(self, path):
        # Normalize path
        if path == "/" or path == "":
            path = "/index.html"
            
        # Static files directory
        static_dir = os.path.join(RESOURCE_DIR, "web")
        file_path = os.path.abspath(os.path.join(static_dir, path.lstrip("/")))
        
        # Security check to prevent path traversal
        if not file_path.startswith(os.path.abspath(static_dir)):
            self.send_error(403, "Access Denied")
            return
            
        if os.path.exists(file_path) and os.path.isfile(file_path):
            self.send_response(200)
            
            # Content Type
            ext = os.path.splitext(file_path)[1].lower()
            mime_types = {
                ".html": "text/html",
                ".css": "text/css",
                ".js": "application/javascript",
                ".json": "application/json",
                ".png": "image/png",
                ".jpg": "image/jpeg",
                ".ico": "image/x-icon",
                ".svg": "image/svg+xml",
                ".woff": "font/woff",
                ".woff2": "font/woff2",
                ".ttf": "font/ttf"
            }
            content_type = mime_types.get(ext, "application/octet-stream")
            self.send_header("Content-Type", content_type)
            self._send_cors_headers()
            self.end_headers()
            
            with open(file_path, "rb") as f:
                self.wfile.write(f.read())
        else:
            self.send_error(404, f"File Not Found: {path}")

    # --- API GET Router ---
    def _start_response(self, content_type='application/json'):
        self.send_response(200)
        self.send_header('Content-Type', content_type)
        self._send_cors_headers()

    def handle_api_get(self, path, query):
        response_data = None
        
        try:
            if path == "/api/status":
                response_data = {
                    "running": IS_RUNNING,
                    "bin_dir": DATA_DIR,
                    "settings": SESSION_SETTINGS
                }
                
            elif path == "/api/manual":
                readme_paths = [
                    os.path.join(sys._MEIPASS, "README.md") if hasattr(sys, '_MEIPASS') else None,
                    os.path.join(RESOURCE_DIR, "README.md"),
                    os.path.join(os.path.dirname(RESOURCE_DIR), "README.md"),
                    "README.md"
                ]
                content = "# Manual Missing\nDocumentation not found."
                for rp in [x for x in readme_paths if x and os.path.exists(x)]:
                    try:
                        with open(rp, "r", encoding="utf-8") as f:
                            content = f.read()
                            break
                    except Exception: pass

                self._start_response()
                self.end_headers()
                self.wfile.write(content.encode('utf-8'))
                return
                
            elif path == "/api/fs/list":
                target_path = query.get("path", [""])[0]
                
                # Default to drives on Windows if empty
                if not target_path:
                    if os.name == 'nt':
                        import string
                        import ctypes
                        drives = []
                        bitmask = ctypes.windll.kernel32.GetLogicalDrives()
                        for letter in string.ascii_uppercase:
                            if bitmask & 1:
                                drives.append(f"{letter}:\\")
                            bitmask >>= 1
                        response_data = {
                            "currentPath": "",
                            "parentPath": "",
                            "drives": drives,
                            "entries": []
                        }
                    else:
                        target_path = "/"
                        
                if target_path:
                    target_path = os.path.abspath(target_path)
                    if not os.path.exists(target_path) or not os.path.isdir(target_path):
                        response_data = {"error": f"Path not found: {target_path}"}
                    else:
                        parent_path = os.path.dirname(target_path)
                        if parent_path == target_path:
                            parent_path = ""
                            
                        entries = []
                        try:
                            for item in os.listdir(target_path):
                                full_p = os.path.join(target_path, item)
                                is_dir = os.path.isdir(full_p)
                                is_file = os.path.isfile(full_p)
                                is_valid_file = is_file and any(item.lower().endswith(ext) for ext in ['.txt', '.conf', '.xml'])
                                
                                if is_dir or is_valid_file:
                                    entries.append({
                                        "name": item,
                                        "isDir": is_dir
                                    })
                            entries.sort(key=lambda e: (not e["isDir"], e["name"].lower()))
                            response_data = {
                                "currentPath": target_path,
                                "parentPath": parent_path,
                                "drives": [],
                                "entries": entries
                            }
                        except Exception as e:
                            response_data = {"error": f"Failed to read directory: {str(e)}"}
                            
            elif path == "/api/config":
                cfg_path = query.get("path", [SESSION_SETTINGS.get("config_path", "")])[0]
                logger.debug(f"/api/config path: {cfg_path}")
                if not cfg_path or not os.path.exists(cfg_path):
                    logger.error(f"/api/config: File not found at {cfg_path}")
                    response_data = {"error": "Config file not found", "path": cfg_path}
                else:
                    # Cache last selected config path
                    SESSION_SETTINGS["config_path"] = cfg_path
                    save_session()
                    
                    config_data, device_lines = load_config_data(cfg_path)
                    
                    # Compute enabled status of devices
                    devices = []
                    for dev, line_indices in device_lines.items():
                        for idx in line_indices:
                            d = config_data[idx]
                            val = d["value"]
                            # Parse IP address to show in UI label
                            ip_label = ""
                            match = re.search(r'ipaddr=([^,!]+)', val)
                            if match:
                                ip_label = match.group(1)
                            
                            devices.append({
                                "name": dev,
                                "ip": ip_label,
                                "enabled": not d["modified"].strip().startswith('#'),
                                "index": idx
                            })
                        
                    response_data = {
                        "path": cfg_path,
                        "devices": devices,
                        "parameters": [
                            {
                                "index": idx,
                                "key": d["key"],
                                "value": d["value"],
                                "type": d["type"],
                                "commented": d["modified"].strip().startswith('#'),
                                "device": d["device"]
                            } for idx, d in enumerate(config_data) if d["type"] != "other"
                        ]
                    }
                    
            elif path == "/api/config/check-alive":
                cfg_path = query.get("path", [SESSION_SETTINGS.get("config_path", "")])[0]
                logger.debug(f"/api/config/check-alive path: {cfg_path}")
                if not cfg_path or not os.path.exists(cfg_path):
                    logger.error(f"/api/config/check-alive: File not found at {cfg_path}")
                    response_data = {"error": "Config file not found", "path": cfg_path}
                else:
                    config_data, device_lines = load_config_data(cfg_path)
                    
                    targets = []
                    # Identify all uncommented settings that contain IP addresses
                    for idx, d in enumerate(config_data):
                        # skip if commented out or type is 'other'
                        if d["modified"].strip().startswith('#') or d["type"] == "other":
                            continue
                        
                        key = d["key"].strip()
                        val = d["value"].strip()
                        
                        # Only check keys that look like device/component settings (start with wfa_, contain agent, or HostAPDIPAddress)
                        key_lower = key.lower()
                        if not (key_lower.startswith("wfa_") or "agent" in key_lower or key_lower == "hostapdipaddress"):
                            continue
                        
                        # Skip if key contains wireless (case-insensitive)
                        if "wireless" in key_lower:
                            continue
                            
                        # Case 1: IP + Port pair (ipaddr=X,port=Y format)
                        ip_match = re.search(r'ipaddr=([^,!]+)', val)
                        port_match = re.search(r'port=(\d+)', val)
                        
                        if ip_match:
                            ip = ip_match.group(1).strip()
                            port = int(port_match.group(1).strip()) if port_match else None
                            if ip:
                                targets.append({
                                    "key": key,
                                    "ip": ip,
                                    "port": port,
                                    "type": "tcp" if port is not None else "ping"
                                })
                        else:
                            # Case 2: raw value might be an IP address without port
                            if is_valid_ip(val):
                                targets.append({
                                    "key": key,
                                    "ip": val,
                                    "port": None,
                                    "type": "ping"
                                })
                                
                    # Execute checks in parallel
                    def check_target(t):
                        status = "offline"
                        if t["type"] == "tcp":
                            if check_tcp_port(t["ip"], t["port"]):
                                status = "online"
                        else:
                            if ping_ip(t["ip"]):
                                status = "online"
                        return {
                            "key": t["key"],
                            "ip": t["ip"],
                            "port": t["port"],
                            "type": t["type"],
                            "status": status
                        }
                    
                    results = []
                    if targets:
                        with ThreadPoolExecutor(max_workers=min(len(targets), 16)) as executor:
                            results = list(executor.map(check_target, targets))
                            
                    response_data = {"success": True, "results": results}
                    
            elif path == "/api/xml-data":
                cfg_path = query.get("path", [SESSION_SETTINGS.get("config_path", "")])[0]
                logger.debug(f"/api/xml-data config path: {cfg_path}")
                if cfg_path and os.path.exists(cfg_path):
                    xml_path = os.path.join(os.path.dirname(cfg_path), 'MasterTestInfo.xml')
                    logger.debug(f"/api/xml-data searching MasterTestInfo.xml at: {xml_path}")
                    if os.path.exists(xml_path):
                        case_names, testbeds, details = parse_xml_data(xml_path)
                        response_data = {
                            "testCases": case_names,
                            "testbeds": testbeds,
                            "details": details
                        }
                    else:
                        logger.error(f"/api/xml-data: MasterTestInfo.xml not found at {xml_path}")
                        response_data = {"error": "MasterTestInfo.xml not found near configuration"}
                else:
                    logger.error(f"/api/xml-data: Config path does not exist: {cfg_path}")
                    response_data = {"error": "Select AllInitConfig first to load XML test specifications"}
                    
            elif path == "/api/exclude":
                ex_path = get_active_wts_paths()["not_support"]
                logger.debug(f"/api/exclude path: {ex_path}")
                exclusions = []
                if os.path.exists(ex_path):
                    try:
                        with open(ex_path, 'r', encoding='utf-8') as f:
                            exclusions = json.load(f)
                    except Exception: pass
                else:
                    logger.debug(f"/api/exclude file not found at: {ex_path} (will use empty list)")
                response_data = {
                    "path": ex_path,
                    "exclusions": exclusions
                }
                
            elif path == "/api/tms-config":
                tms_conf_path = get_active_wts_paths()["tms_conf"]
                logger.debug(f"/api/tms-config path: {tms_conf_path}")
                if not os.path.exists(tms_conf_path):
                    logger.error(f"/api/tms-config: File not found at {tms_conf_path}")
                tms_records = parse_tms_conf(tms_conf_path)
                tms_upload_enabled = tms_upload_is_enabled(tms_conf_path)
                tms_tree = [
                    {"index": r["index"], "key": r["key"], "value": r["value"],
                     "type": r["type"], "original": r["original"]}
                    for r in tms_records
                ]
                response_data = {
                    "path": tms_conf_path,
                    "parameters": tms_tree,
                    "tmsUploadEnabled": tms_upload_enabled
                }
                
            elif path == "/api/logs":
                start_date_str = query.get("startDate", [""])[0]
                if start_date_str:
                    SESSION_SETTINGS["log_filter_date"] = start_date_str
                    save_session()
                folders = []
                log_dir = get_active_wts_paths()["log_dir"]
                logger.debug(f"/api/logs directory: {log_dir}")
                if os.path.exists(log_dir):
                    dirs = sorted(
                        [d for d in os.listdir(log_dir) if os.path.isdir(os.path.join(log_dir, d))],
                        key=lambda d: os.path.getmtime(os.path.join(log_dir, d)),
                        reverse=True
                    )
                    
                    filter_date = None
                    if start_date_str:
                        try: filter_date = datetime.strptime(start_date_str, "%Y-%m-%d").date()
                        except Exception: pass
                        
                    for d in dirs:
                        folder_date = parse_date_from_folder_name(d)
                        if folder_date and filter_date and folder_date < filter_date:
                            continue
                        folders.append(d)
                else:
                    logger.error(f"/api/logs: Directory not found at {log_dir}")
                response_data = {"folders": folders}
                
            elif path == "/api/logs/files":
                folder = query.get("folder", [""])[0]
                files = []
                if folder:
                    log_dir = get_active_wts_paths()["log_dir"]
                    p = safe_path_within(log_dir, folder)
                    logger.debug(f"/api/logs/files path: {p}")
                    if p and os.path.exists(p) and os.path.isdir(p):
                        for f in sorted(os.listdir(p)):
                            if f.lower().endswith(".log") or "pcap" in f.lower():
                                fp = os.path.join(p, f)
                                files.append({
                                    "name": f,
                                    "size": f"{os.path.getsize(fp)/1024:.1f} KB"
                                })
                    else:
                        logger.error(f"/api/logs/files: Directory not found at {p}")
                response_data = {"files": files}
                
            elif path == "/api/logs/view":
                folder = query.get("folder", [""])[0]
                file_name = query.get("file", [""])[0]
                if folder and file_name:
                    log_dir = get_active_wts_paths()["log_dir"]
                    if folder == ".":
                        # Only files sitting directly in DATA_DIR, by basename.
                        # Reject absolute paths / traversal to prevent arbitrary reads.
                        p = safe_path_within(DATA_DIR, os.path.basename(file_name))
                    else:
                        p = safe_path_within(log_dir, folder, file_name)

                    logger.debug(f"/api/logs/view path: {p}")
                    if p and os.path.exists(p):
                        lower_name = file_name.lower()
                        if lower_name.endswith(".log") or lower_name.endswith(".md") or lower_name.endswith(".conf") or lower_name.endswith(".txt"):
                            # Read text file
                            self._start_response()
                            self.end_headers()
                            with open(p, 'r', encoding='utf-8', errors='ignore') as f:
                                self.wfile.write(f.read().encode('utf-8'))
                            return
                        else:
                            # It's binary (pcap). Download it.
                            self._start_response('application/octet-stream')
                            self.send_header('Content-Disposition', f'attachment; filename="{os.path.basename(file_name)}"')
                            self.send_header('Content-Length', str(os.path.getsize(p)))
                            self.end_headers()
                            # Stream in chunks; pcap captures can be large.
                            with open(p, 'rb') as f:
                                shutil.copyfileobj(f, self.wfile)
                            return
                    else:
                        logger.error(f"/api/logs/view: File not found at {p}")
                response_data = {"error": "File not found"}
                
            elif path == "/api/results":
                # Scans results in log/ for specific test cases
                # Returns latest status (PASS, FAIL, NT, Not Support) for each test case
                role = query.get("role", ["All"])[0]
                start_date_str = query.get("startDate", [""])[0]
                # The Analytics tab and the Vendor Compare tab both scan through
                # this endpoint, but they are separate filters. Remember each
                # one under its own key so building a matrix no longer
                # overwrites the date the user set for Analytics.
                scope = query.get("scope", ["analytics"])[0]
                if start_date_str:
                    key = "compare_filter_date" if scope == "compare" else "result_filter_date"
                    SESSION_SETTINGS[key] = start_date_str
                    save_session()
                cfg_path = query.get("path", [""])[0]
                
                wts_paths = resolve_wts_paths(cfg_path)
                log_dir = wts_paths["log_dir"]
                xml_path = os.path.join(os.path.dirname(cfg_path), 'MasterTestInfo.xml') if cfg_path else ""
                logger.debug(f"/api/results scanning path: {log_dir}, xml: {xml_path}")
                
                case_names = []
                if xml_path and os.path.exists(xml_path):
                    try:
                        root = ET.parse(xml_path).getroot()
                        case_names = sorted([el.tag for el in root if el.tag])
                    except Exception: pass
                else:
                    logger.error(f"/api/results: XML file not found at {xml_path}")
                
                # Excluded list
                ex_path = wts_paths["not_support"]
                not_support_list = set()
                if os.path.exists(ex_path):
                    try:
                        with open(ex_path, 'r', encoding='utf-8') as f:
                            not_support_list = set(json.load(f))
                    except Exception: pass
                
                current_run_only = query.get("currentRunOnly", ["false"])[0].lower() == "true"
                
                # Filters
                tc_targets = []
                for n in case_names:
                    if role == "AP" and not n.split('-', 1)[-1].startswith('4.'): continue
                    if role == "STA" and not n.split('-', 1)[-1].startswith('5.'): continue
                    tc_targets.append(n)
                    
                filter_date = None
                if start_date_str:
                    try: filter_date = datetime.strptime(start_date_str, "%Y-%m-%d").date()
                    except Exception: pass
                    
                test_history_map = {}
                target_set = set(tc_targets)
                if os.path.exists(log_dir):
                    dirs = sorted(
                        [d for d in os.listdir(log_dir) if os.path.isdir(os.path.join(log_dir, d))],
                        key=lambda d: os.path.getmtime(os.path.join(log_dir, d))
                    )
                    for f in dirs:
                        folder_path = os.path.join(log_dir, f)
                        if current_run_only:
                            # Only folders that did not exist when the run started.
                            if f in CURRENT_RUN_BASELINE_FOLDERS:
                                continue
                        else:
                            folder_date = parse_date_from_folder_name(f)
                            if folder_date and filter_date and folder_date < filter_date:
                                continue
                        p = folder_path
                        try:
                            files = set(os.listdir(p))
                        except Exception:
                            continue
                        for tc in target_set:
                            # Prefer the structured TMS result; fall back to log text.
                            entry = None
                            tms_name = f"tms_{tc}.json"
                            if tms_name in files:
                                entry = parse_tms_result(os.path.join(p, tms_name))
                            if entry is None:
                                log_name = f"log_{tc}.log"
                                if log_name in files:
                                    entry = parse_log_result(os.path.join(p, log_name))
                            if entry:
                                entry['folder'] = f
                                test_history_map.setdefault(tc, []).append(entry)

                # Generate final list
                results = []
                for tc in tc_targets:
                    hist = test_history_map.get(tc, [])
                    latest = hist[-1] if hist else None

                    if tc in not_support_list:
                        status = "Not Support"
                    elif latest:
                        status = latest['result']
                    else:
                        status = "NT"

                    results.append({
                        "case": tc,
                        "status": status,
                        "logFolder": latest['folder'] if latest else "",
                        "message": latest.get('message', '') if latest else "",
                        "dutCompany": latest.get('dutCompany', '') if latest else "",
                        "dutModel": latest.get('dutModel', '') if latest else "",
                        "dutCategory": latest.get('dutCategory', '') if latest else "",
                        "testbedCompany": latest.get('testbedCompany', '') if latest else "",
                        "testbedModel": latest.get('testbedModel', '') if latest else "",
                        "history": list(reversed(hist))  # latest run first
                    })
                response_data = {"results": results}
                
            elif path == "/api/run/stream":
                # Server Sent Events (SSE) streaming of test runner output.
                # Each event carries RAW terminal output (ANSI escapes intact):
                # the browser feeds it straight into xterm.js, which is what
                # makes WTS's carriage-return progress bars animate instead of
                # piling up as separate lines.
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.send_header('Cache-Control', 'no-cache')
                self.send_header('Connection', 'keep-alive')
                # Proxies/browsers otherwise buffer the stream and the terminal
                # only updates in bursts.
                self.send_header('X-Accel-Buffering', 'no')
                self._send_cors_headers()
                self.end_headers()

                # The client may pass ?from=N to resume at an absolute chunk
                # index (used on reconnect so the terminal is replayed once
                # rather than duplicated).
                sent_index = 0
                try:
                    sent_index = max(0, int(query.get('from', ['0'])[0]))
                except (TypeError, ValueError, AttributeError, IndexError):
                    sent_index = 0

                # sent_index is an ABSOLUTE chunk index. OUTPUT_HISTORY may be
                # trimmed from the front (OUTPUT_HISTORY_BASE tracks how many
                # chunks were dropped), so we translate to a local index each
                # iteration and skip ahead if the client fell behind the window.
                while True:
                    try:
                        wrote_any = False
                        while True:
                            local_idx = sent_index - OUTPUT_HISTORY_BASE
                            if local_idx < 0:
                                # Client is behind the trimmed window; jump forward.
                                sent_index = OUTPUT_HISTORY_BASE
                                continue
                            if local_idx >= len(OUTPUT_HISTORY):
                                break
                            chunk = OUTPUT_HISTORY[local_idx]
                            # `index` lets the client resume from where it left off.
                            payload = json.dumps({"index": sent_index, "data": chunk})
                            self.wfile.write(f"data: {payload}\n\n".encode('utf-8'))
                            sent_index += 1
                            wrote_any = True
                        if wrote_any:
                            self.wfile.flush()
                        elif not IS_RUNNING:
                            # Test run is finished
                            self.wfile.write(b"event: finished\ndata: \n\n")
                            self.wfile.flush()
                            break
                        else:
                            # Send heartbeat to keep connection alive
                            self.wfile.write(b": heartbeat\n\n")
                            self.wfile.flush()
                            time.sleep(0.2)
                    except Exception:
                        # Client disconnected
                        break
                return

            elif path == "/api/run/output-text":
                # Plain-text mirror of the current run (ANSI stripped, each
                # progress redraw on its own line): used for Copy and for the
                # PASS/FAIL result scan that drives the live counters.
                response_data = {"lines": list(OUTPUT_TEXT_LINES)}
            
            else:
                self.send_error(404, f"API Route Not Found: {path}")
                return
                
        except Exception as e:
            response_data = {"error": f"Internal Server Error: {str(e)}"}

        self._start_response()
        self.end_headers()
        self.wfile.write(json.dumps(response_data).encode('utf-8'))

    # --- API POST Router ---
    def handle_api_post(self, path, post_data):
        response_data = None
        
        try:
            # Parse json body
            body = {}
            if post_data:
                try: body = json.loads(post_data.decode('utf-8'))
                except Exception: pass
                
            if path == "/api/config/save":
                cfg_path = body.get("path", "")
                parameters = body.get("parameters", [])
                
                if not cfg_path or not os.path.exists(cfg_path):
                    response_data = {"error": "Invalid configuration path"}
                else:
                    config_data, _ = load_config_data(cfg_path)
                    
                    # Update configuration lines
                    for param in parameters:
                        idx = param.get("index")
                        val = param.get("value")
                        commented = param.get("commented", False)
                        
                        if idx is not None and 0 <= idx < len(config_data):
                            d = config_data[idx]
                            k = d['key']
                            
                            new_line = ""
                            if d['type'] == 'define_kv_pair':
                                new_line = f"define!{k}!{val}!\n"
                            elif d['type'] in ['kv_pair', 'ip_port_pair']:
                                new_line = f"{k}!{val}!\n"
                                
                            if commented:
                                config_data[idx]['modified'] = "# " + new_line
                            else:
                                config_data[idx]['modified'] = new_line
                                
                    # Save back to file
                    try:
                        with open(cfg_path, 'w', encoding='utf-8', newline='\n') as f:
                            for d in config_data:
                                f.write(d['modified'])
                        response_data = {"success": True, "message": "Config saved successfully"}
                    except Exception as e:
                        response_data = {"error": f"Failed to save file: {str(e)}"}

            elif path == "/api/config/presets/save":
                # Snapshot the current AllInitConfig file's full contents under a name.
                name = (body.get("name") or "").strip()
                src_path = body.get("path", "")
                if not name:
                    response_data = {"error": "Preset name is required"}
                elif not src_path or not os.path.exists(src_path):
                    response_data = {"error": "Invalid configuration path"}
                else:
                    try:
                        with open(src_path, 'r', encoding='utf-8') as f:
                            content = f.read()
                        presets = SESSION_SETTINGS.get("config_presets", [])
                        existing = next((p for p in presets if p.get("name") == name), None)
                        fname = existing["file"] if existing else safe_preset_filename(name, presets)
                        with open(os.path.join(get_presets_dir(), fname), 'w', encoding='utf-8', newline='\n') as f:
                            f.write(content)
                        meta = {
                            "name": name,
                            "file": fname,
                            "sourcePath": src_path,
                            "savedAt": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                        }
                        if existing:
                            existing.update(meta)
                        else:
                            presets.append(meta)
                        SESSION_SETTINGS["config_presets"] = presets
                        save_session()
                        response_data = {"success": True, "presets": presets}
                    except Exception as e:
                        response_data = {"error": str(e)}

            elif path == "/api/config/presets/apply":
                # Overwrite the target config file with a saved snapshot.
                name = (body.get("name") or "").strip()
                target = body.get("targetPath", "")
                presets = SESSION_SETTINGS.get("config_presets", [])
                meta = next((p for p in presets if p.get("name") == name), None)
                if not meta:
                    response_data = {"error": "Preset not found"}
                elif not target:
                    response_data = {"error": "No target configuration file is loaded"}
                else:
                    try:
                        fpath = os.path.join(get_presets_dir(), os.path.basename(meta.get("file", "")))
                        with open(fpath, 'r', encoding='utf-8') as f:
                            content = f.read()
                        with open(target, 'w', encoding='utf-8', newline='\n') as f:
                            f.write(content)
                        response_data = {"success": True, "message": f"Applied preset '{name}' to {target}"}
                    except Exception as e:
                        response_data = {"error": str(e)}

            elif path == "/api/config/presets/delete":
                name = (body.get("name") or "").strip()
                presets = SESSION_SETTINGS.get("config_presets", [])
                meta = next((p for p in presets if p.get("name") == name), None)
                if not meta:
                    response_data = {"error": "Preset not found"}
                else:
                    try:
                        fpath = os.path.join(get_presets_dir(), os.path.basename(meta.get("file", "")))
                        if os.path.exists(fpath):
                            os.remove(fpath)
                    except Exception:
                        pass
                    presets = [p for p in presets if p.get("name") != name]
                    SESSION_SETTINGS["config_presets"] = presets
                    save_session()
                    response_data = {"success": True, "presets": presets}

            elif path == "/api/config/toggle-device":
                cfg_path = body.get("path", "")
                idx = body.get("index")
                enabled = body.get("enabled", True)
                
                if not cfg_path or not os.path.exists(cfg_path):
                    response_data = {"error": "Invalid configuration path"}
                elif idx is None:
                    response_data = {"error": "Missing parameter index"}
                else:
                    config_data, device_lines = load_config_data(cfg_path)
                    if 0 <= idx < len(config_data):
                        dev = config_data[idx].get("device")
                        
                        def set_line_state(line_idx, state_enabled):
                            curr = config_data[line_idx]['modified']
                            if state_enabled:
                                config_data[line_idx]['modified'] = curr.lstrip()[1:].lstrip() if curr.lstrip().startswith('#') else curr
                            else:
                                config_data[line_idx]['modified'] = "# " + curr if not curr.lstrip().startswith('#') else curr
                            
                            paired_idx = find_paired_wireless_ip_index(config_data, line_idx)
                            if paired_idx is not None:
                                curr_paired = config_data[paired_idx]['modified']
                                if state_enabled:
                                    config_data[paired_idx]['modified'] = curr_paired.lstrip()[1:].lstrip() if curr_paired.lstrip().startswith('#') else curr_paired
                                else:
                                    config_data[paired_idx]['modified'] = "# " + curr_paired if not curr_paired.lstrip().startswith('#') else curr_paired
                        
                        if enabled:
                            set_line_state(idx, True)
                            if dev and dev in device_lines:
                                for other_idx in device_lines[dev]:
                                    if other_idx != idx:
                                        set_line_state(other_idx, False)
                        else:
                            set_line_state(idx, False)
                        
                        # Save changes
                        try:
                            with open(cfg_path, 'w', encoding='utf-8', newline='\n') as f:
                                for d in config_data:
                                    f.write(d['modified'])
                            response_data = {"success": True}
                        except Exception as e:
                            response_data = {"error": f"Failed to save configuration: {str(e)}"}
                    else:
                        response_data = {"error": f"Line index {idx} out of range"}
                        
            elif path == "/api/exclude/save":
                exclusions = body.get("exclusions", [])
                ex_path = get_active_wts_paths()["not_support"]
                try:
                    with open(ex_path, 'w', encoding='utf-8') as f:
                        json.dump(exclusions, f, indent=4)
                    SESSION_SETTINGS["not_support_path"] = ex_path
                    save_session()
                    response_data = {"success": True}
                except Exception as e:
                    response_data = {"error": str(e)}
                    
            elif path == "/api/tms-config/save":
                parameters = body.get("parameters", [])
                tms_conf_path = get_active_wts_paths()["tms_conf"]
                try:
                    # Load current TMS config representation
                    tms_data = parse_tms_conf(tms_conf_path)

                    # Update values
                    for param in parameters:
                        idx = param.get("index")
                        val = param.get("value")
                        if idx is not None and 0 <= idx < len(tms_data):
                            tms_data[idx]['value'] = val

                    # Save back
                    with open(tms_conf_path, 'w', encoding='utf-8', newline='\n') as f:
                        for d in tms_data:
                            f.write(f"{d['key']}={d['value']}\n" if d['type'] == 'kv_pair' else d['original'])

                    response_data = {"success": True}
                except Exception as e:
                    response_data = {"error": str(e)}
                    
            elif path == "/api/tms-config/toggle-upload":
                enabled = body.get("enabled", False)
                tms_conf_path = get_active_wts_paths()["tms_conf"]
                if set_tms_upload_enabled(tms_conf_path, enabled):
                    response_data = {"success": True}
                else:
                    response_data = {"error": "Could not update TmsClient.conf"}

            elif path == "/api/tms/upload-last-result":
                # Manually (re-)upload one test case's most recent result, the
                # equivalent of running in <bin>:
                #     ./TmsClient -d 4 -wfaStaffManualRun UHR UHR-4.8.1_5G
                program = body.get("program", "")
                test_case_id = body.get("testCaseId", "")

                # Derive both args from the run folder name when not supplied.
                if not program or not test_case_id:
                    derived = parse_tms_run_args(body.get("folder", ""))
                    if derived:
                        program = program or derived["program"]
                        test_case_id = test_case_id or derived["testCaseId"]

                if not program or not test_case_id:
                    response_data = {"error": "Could not determine ProgramName / TestCaseId. "
                                              "Pick a row with a log folder, or supply them explicitly."}
                else:
                    # The dialog's timeout field is what the user sees, so use it
                    # for this run even if the saved setting differs.
                    response_data = upload_tms_result(program, test_case_id, body.get("timeoutSec"))

            elif path == "/api/logs/delete-file":
                folder = body.get("folder", "")
                file_name = body.get("file", "")
                if folder and file_name:
                    log_dir = get_active_wts_paths()["log_dir"]
                    p = safe_path_within(log_dir, folder, file_name)
                    if p and os.path.exists(p) and os.path.isfile(p):
                        try:
                            os.remove(p)
                            response_data = {"success": True}
                        except Exception as e:
                            response_data = {"error": str(e)}
                    else:
                        response_data = {"error": "File not found"}
                else:
                    response_data = {"error": "Missing parameters"}
                    
            elif path == "/api/logs/delete-folder":
                folders = body.get("folders", [])
                failed = []
                log_dir = get_active_wts_paths()["log_dir"]
                for folder in folders:
                    p = safe_path_within(log_dir, folder)
                    if p and os.path.exists(p) and os.path.isdir(p):
                        try:
                            shutil.rmtree(p)
                        except Exception as e:
                            failed.append(f"{folder}: {e}")
                    else:
                        failed.append(f"{folder}: invalid path")
                if failed:
                    response_data = {"error": "Failed to delete some folders", "details": failed}
                else:
                    response_data = {"success": True}
                    
            elif path == "/api/logs/zip":
                folders = body.get("folders", [])
                output_name = body.get("outputName", "logs_export.zip")
                # Reduce to a bare filename so the archive can only be written
                # inside DATA_DIR (prevents '..'/absolute-path arbitrary writes).
                output_name = os.path.basename(output_name) or "logs_export.zip"
                if not output_name.lower().endswith(".zip"):
                    output_name += ".zip"

                suggested_path = safe_path_within(DATA_DIR, output_name)
                
                if folders:
                    log_dir = get_active_wts_paths()["log_dir"]
                    try:
                        with zipfile.ZipFile(suggested_path, 'w', zipfile.ZIP_DEFLATED) as zipf:
                            for folder in folders:
                                folder_path = safe_path_within(log_dir, folder)
                                if not folder_path or not os.path.isdir(folder_path):
                                    continue
                                for root, dirs, files in os.walk(folder_path):
                                    for file in files:
                                        file_path = os.path.join(root, file)
                                        arcname = os.path.relpath(file_path, log_dir)
                                        zipf.write(file_path, arcname)
                        response_data = {
                            "success": True,
                            "downloadUrl": f"/web-download/{output_name}",
                            # Reported so the UI can say how big the archive is.
                            "sizeBytes": os.path.getsize(suggested_path),
                            "message": f"Saved archive to local workspace: {suggested_path}"
                        }
                    except Exception as e:
                        response_data = {"error": str(e)}
                else:
                    response_data = {"error": "No folders specified"}
                    
            elif path == "/api/logs/open-external":
                folder = body.get("folder", "")
                file_name = body.get("file", "")
                if self.is_remote_client():
                    # Wireshark can only be launched on the host that runs this
                    # server; a remote browser has to download the capture.
                    response_data = {
                        "error": "Wireshark cannot be launched from a remote session - download the capture instead",
                        "remote": True,
                    }
                elif folder and file_name:
                    log_dir = get_active_wts_paths()["log_dir"]
                    p = safe_path_within(log_dir, folder, file_name)
                    if p and os.path.exists(p):
                        env = dict(os.environ)
                        if hasattr(sys, '_MEIPASS'):
                            for key in ['LD_LIBRARY_PATH', 'QT_PLUGIN_PATH', 'QML2_IMPORT_PATH']:
                                orig_key = key + '_ORIG'
                                if orig_key in env: env[key] = env[orig_key]
                                else: env.pop(key, None)
                                
                        lower_name = file_name.lower()
                        is_pcap = any(lower_name.endswith(ext) for ext in [".pcap", ".pcapng", ".pcap.gz", ".pcapng.gz"])
                        
                        if is_pcap:
                            if os.name == 'nt':
                                ws_exe = _windows_find_wireshark()
                                if ws_exe:
                                    try:
                                        launch_gui_app([ws_exe, p], env=env)
                                        response_data = {"success": True, "message": "Opened in Wireshark"}
                                    except Exception as e:
                                        logger.error(f"Failed to open capture {p}: {e}")
                                        response_data = {"error": f"Failed to open the capture: {e}"}
                                elif _has_desktop():
                                    try:
                                        os.startfile(p)
                                        response_data = {"success": True, "message": "Opened with system default"}
                                    except Exception as e:
                                        response_data = {"error": f"Wireshark not found and system failed to open: {e}"}
                                else:
                                    response_data = {"error": "Wireshark was not found on the server machine"}
                            else:
                                if shutil.which("wireshark"):
                                    cmd = ["wireshark", p]
                                elif shutil.which("xdg-open"):
                                    cmd = ["xdg-open", p]
                                else:
                                    cmd = None
                                if cmd is None:
                                    response_data = {"error": "Wireshark or xdg-open not found on this system"}
                                else:
                                    try:
                                        launch_gui_app(cmd, env=env)
                                        response_data = {"success": True}
                                    except Exception as e:
                                        logger.error(f"Failed to open capture {p}: {e}")
                                        response_data = {"error": f"Failed to open the capture: {e}"}
                        else:
                            # Log files
                            if os.name == 'nt':
                                try:
                                    launch_gui_app(None, env=env, fallback=lambda: os.startfile(p))
                                    response_data = {"success": True}
                                except Exception as e:
                                    response_data = {"error": str(e)}
                            elif LINUX_EDITOR_COMMAND:
                                try:
                                    launch_gui_app(LINUX_EDITOR_COMMAND + [p], env=env)
                                    response_data = {"success": True}
                                except Exception as e:
                                    response_data = {"error": str(e)}
                            else:
                                response_data = {"error": "No text editor available. Preview log file in the browser instead."}
                    else:
                        response_data = {"error": "File does not exist"}
                else:
                    response_data = {"error": "Missing parameters"}
                    
            elif path == "/api/run":
                cfg_path = body.get("configPath", "")
                selected_tests = body.get("tests", [])

                global IS_RUNNING, CURRENT_RUN_BASELINE_FOLDERS, OUTPUT_HISTORY_BASE
                global OUTPUT_TEXT_LINES, OUTPUT_TEXT_PARTIAL

                # Acquire the runner lock so the "already running?" check and the
                # IS_RUNNING flip happen atomically (prevents two concurrent
                # /api/run calls from both launching a subprocess).
                with RUNNER_LOCK:
                    if IS_RUNNING:
                        response_data = {"error": "A test execution is already running"}
                    elif not selected_tests:
                        response_data = {"error": "No test cases selected"}
                    else:
                        IS_RUNNING = True  # claim the slot before releasing the lock

                # response_data is still None only when we successfully claimed the slot.
                if response_data is None:
                    # Resolve WTS paths
                    wts_paths = resolve_wts_paths(cfg_path)
                    wts_path = wts_paths["wts_exe"]
                    wts_bin_dir = wts_paths["bin_dir"]

                    # Snapshot log folders present now so "current run only"
                    # analytics can later identify folders created by this run.
                    log_dir = wts_paths["log_dir"]
                    baseline = set()
                    if os.path.isdir(log_dir):
                        try:
                            baseline = {d for d in os.listdir(log_dir)
                                        if os.path.isdir(os.path.join(log_dir, d))}
                        except Exception:
                            baseline = set()
                    CURRENT_RUN_BASELINE_FOLDERS = baseline

                    # Reset output buffers for the new run.
                    OUTPUT_HISTORY.clear()
                    OUTPUT_HISTORY_BASE = 0
                    OUTPUT_TEXT_LINES[:] = []
                    OUTPUT_TEXT_PARTIAL = ""

                    # Compute project role prefix
                    project_role = "EHT"
                    parent_dir_name = os.path.basename(os.path.dirname(cfg_path))
                    if "WTS-" in parent_dir_name:
                        project_role = parent_dir_name.split('-', 1)[1]

                    # Determine if we should use WSL dynamically
                    use_wsl = False
                    if os.name == 'nt':
                        if not wts_path.lower().endswith('.exe'):
                            use_wsl = True

                    # Prepare command line
                    try:
                        if len(selected_tests) == 1:
                            cmd = [wts_path, project_role, selected_tests[0]]
                        else:
                            cmd = [wts_path, "-p", project_role, "-g", "wts_group_test.txt"]
                            # Write group test cases file in wts_bin_dir
                            group_file_path = os.path.join(wts_bin_dir, "wts_group_test.txt")
                            with open(group_file_path, 'w', encoding='utf-8') as f:
                                for t in selected_tests:
                                    f.write(f"{t}\n")

                        # Start thread to execute subprocess
                        t = threading.Thread(target=run_tests_thread, args=(cmd, use_wsl, wts_bin_dir))
                        t.daemon = True
                        t.start()

                        response_data = {"success": True, "message": "Tests execution initiated"}
                    except Exception as e:
                        # Failed before the worker thread could take over; release the slot.
                        with RUNNER_LOCK:
                            IS_RUNNING = False
                        response_data = {"error": f"Failed to start test execution: {e}"}
                    
            elif path == "/api/run/input":
                # Keyboard input typed into the console while a case waits for an
                # answer. Empty data is a no-op so a stray event cannot error.
                err = write_runner_input(body.get("data", ""))
                response_data = {"error": err} if err else {"success": True}

            elif path == "/api/stop":
                with RUNNER_LOCK:
                    proc = ACTIVE_SUBPROCESS if IS_RUNNING else None
                if proc:
                    try:
                        # The WSL path wraps the runner in script(1), so terminating
                        # wsl.exe alone can leave the testbed process running inside
                        # the distribution. Kill the whole tree where that is
                        # possible, then fall back to a plain terminate.
                        stopped = False
                        if os.name == 'nt':
                            try:
                                subprocess.run(
                                    ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                                    capture_output=True, timeout=15)
                                stopped = True
                            except Exception as e:
                                logger.debug(f"taskkill failed, falling back: {e}")
                        else:
                            # A PTY child is its own session leader (start_new_session),
                            # so kill the group to take script/children with it.
                            try:
                                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
                                stopped = True
                            except Exception as e:
                                logger.debug(f"killpg failed, falling back: {e}")
                        if not stopped:
                            proc.terminate()
                        response_data = {"success": True, "message": "Tests execution terminated"}
                    except Exception as e:
                        response_data = {"error": f"Failed to stop tests: {str(e)}"}
                else:
                    response_data = {"error": "No active test running"}
                    
            elif path == "/api/settings/save":
                # Persist individual UI preferences (filter dates, etc.) as soon
                # as the user changes them, instead of only when a scan runs.
                # Whitelisted: these are display preferences, and an unvetted
                # write must not be able to clobber config_path / config_presets.
                updates = body.get("settings", {})
                if not isinstance(updates, dict):
                    response_data = {"error": "settings must be an object"}
                else:
                    applied = {}
                    for key, value in updates.items():
                        if key not in EDITABLE_SETTINGS:
                            continue
                        # Filter dates are either "YYYY-MM-DD" or cleared.
                        if key.endswith("_filter_date"):
                            if value and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(value)):
                                continue
                            value = str(value) if value else ""
                        elif key == "tms_upload_timeout":
                            value = parse_tms_upload_timeout(value)
                            if value is None:
                                continue
                        SESSION_SETTINGS[key] = value
                        applied[key] = value
                    save_session()
                    response_data = {"success": True, "applied": applied}

            elif path == "/api/shutdown":
                # Trigger server shutdown gracefully
                response_data = {"success": True, "message": "Server shutting down"}
                def shutdown_soon():
                    import time
                    time.sleep(0.5)
                    os._exit(0)
                threading.Thread(target=shutdown_soon).start()
                
            else:
                self.send_error(404, f"API Route Not Found: {path}")
                return
                
        except Exception as e:
            response_data = {"error": f"Internal Server Error: {str(e)}"}

        self._start_response()
        self.end_headers()
        self.wfile.write(json.dumps(response_data).encode('utf-8'))

# Custom server to handle random open port
def run_server(port=8000, service_mode=False, host="127.0.0.1"):
    global LAST_HEARTBEAT

    # Configure logging. Default level INFO hides the verbose per-request DEBUG
    # lines; set WTS_LOG_LEVEL=DEBUG to see them.
    level_name = os.environ.get("WTS_LOG_LEVEL", "INFO").upper()
    logging.basicConfig(
        level=getattr(logging, level_name, logging.INFO),
        format="%(asctime)s [%(levelname)s] %(message)s",
        stream=sys.stdout,
    )

    init_paths()
    
    server_address = (host, port)

    # Simple retry mechanism if port is busy
    max_retries = 20
    httpd = None
    for p in range(port, port + max_retries):
        try:
            server_address = (host, p)
            httpd = ThreadingHTTPServer(server_address, WtsHTTPRequestHandler)
            port = p
            break
        except OSError:
            continue
            
    if httpd is None:
        logger.critical("Could not find any free port to bind server.")
        sys.exit(1)
        
    print(f"WTS_SERVER_PORT={port}")
    sys.stdout.flush()

    global HTTPD
    HTTPD = httpd

    # Reset heartbeat tracker and launch auto-shutdown thread
    LAST_HEARTBEAT = time.time()

    # In service mode there is no browser tab to heartbeat, so neither the
    # auto-shutdown monitor nor the browser launch applies.
    if not service_mode:
        def monitor_heartbeat():
            # Wait 15 seconds before checking to allow browser to launch and load page
            time.sleep(15.0)
            while True:
                # If no heartbeat has been received for over 60 seconds, shut down
                # the server -- unless a test run is in progress, so closing the tab
                # (or a transient disconnect) never kills a running test.
                if time.time() - LAST_HEARTBEAT > 60.0 and not IS_RUNNING:
                    logger.warning("No browser heartbeat received. Shutting down server automatically...")
                    sys.stdout.flush()
                    os._exit(0)
                time.sleep(5.0)

        t = threading.Thread(target=monitor_heartbeat)
        t.daemon = True
        t.start()

    if not service_mode:
        # Open default browser
        try:
            browse_host = "127.0.0.1" if host in ("0.0.0.0", "::", "") else host
            webbrowser.open(f"http://{browse_host}:{port}/")
        except Exception as e:
            logger.warning(f"Error launching browser: {e}")
            sys.stdout.flush()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        HTTPD = None
        httpd.server_close()

if __name__ == "__main__":
    default_port = 8000
    if len(sys.argv) > 1:
        try: default_port = int(sys.argv[1])
        except Exception: pass
    run_server(default_port)
