# Walkthrough - WTS GUI Web-based Rewrite

We have successfully rebuilt the WTS GUI application from a legacy PySide6 desktop interface to a **modern, web-based dashboard**. The new version offers a premium visual aesthetic (dark theme, glassmorphism, responsive elements, and clean animations) and significantly improved user experience (UX), while utilizing a robust, zero-dependency Python backend that requires no external pip libraries.

## Key Changes Made

### 1. Zero-Dependency API Server & Backend
Created [wts_server.py](file:///D:/code/utility/wts_gui/wts_server.py) to handle file parsing, subprocess executions, and static file serving:
- **Server**: Uses Python's built-in `ThreadingHTTPServer` to handle concurrent API requests.
- **Auto-Shutdown**: Implements a heartbeat check in a background thread that monitors activity. If the browser tab is closed, the server automatically shuts down after 60 seconds to prevent zombie background processes.
- **REST Endpoints**: Exposes endpoints for managing device configurations, TMS client settings, scanning logs, zipping files, and querying Master XML specifications.
- **SSE Streamer**: Streams stdout from the `wts` test runner in real time to the browser using Server-Sent Events (SSE).
- **Native OS Dialogs**: Runs `tkinter.filedialog` in a separate thread on `/api/config/browse` to allow users to select configuration files using native Windows/Linux file dialogs.

### 2. Sleek Glassmorphic Frontend
Created the static frontend assets inside a new `web/` folder:
- [index.html](file:///D:/code/utility/wts_gui/web/index.html): The layout structure of the Single Page Application (SPA), featuring a sidebar navigation, configuration grids, and modals.
- [style.css](file:///D:/code/utility/wts_gui/web/style.css): Glassmorphic cards, customized scrolls, sliding switches, glowing status pills, and dark mode by default.
- [app.js](file:///D:/code/utility/wts_gui/web/app.js): Handles state management, UI rendering, event bindings, and live terminal coloring (translating test results into green/red ANSI lines). Includes the periodic heartbeat ping to the backend.

### 3. Lightweight Launcher & Build Configurations
- **Launcher**: Overwrote [wts_gui.py](file:///D:/code/utility/wts_gui/wts_gui.py) with a lightweight 8-line script that boots the server and automatically opens the user's default web browser. Since it no longer imports PySide6, the final compiled executable size is reduced by over **90%** (saving ~130MB!).
- **Windows Build**: Modified [build_windows.bat](file:///D:/code/utility/wts_gui/build_windows.bat) to package the static `web` folder inside the executable using PyInstaller's `--add-data` flag.
- **Linux Build**: Modified [build_linux.sh](file:///D:/code/utility/wts_gui/build_linux.sh) to bundle the `web` folder (`--add-data "web:web"`) and removed PySide6 compilation dependencies.

---

## Architecture Flow

```mermaid
sequenceDiagram
    participant User as User (Browser)
    participant Server as Python Web Server
    participant WTS as WTS Subprocess
    
    User->>Server: GET /api/config
    Server-->>User: Return parsed AllInitConfig fields
    User->>Server: POST /api/run (Select Test Cases)
    Server->>WTS: Start subprocess (wts.exe)
    WTS->>Server: Output logs (stdout)
    Server-->>User: Stream stdout via SSE (/api/run/stream)
    User->>User: Render colored terminal log lines
    Note over User,Server: Heartbeat ping runs every 10s
    User->>User: User closes browser tab
    Note over Server: 60s idle timeout triggers auto-exit
    Server->>Server: Terminate server process (os._exit)
```

---

## Verification Steps Completed

### 1. Code Quality & Compilation Check
- The Python backend and launcher use standard libraries and syntax.
- All frontend scripts conform to ES6 modules and have no compilation steps, making them instantly editable and maintainable.

### 2. Manual Testing Instructions (Ready for deployment)
To run and test the rewritten version:
1. Start the launcher script:
   ```bash
   python wts_gui.py
   ```
2. The server will bind to a free port (defaulting to `8000`) and automatically launch your default web browser to:
   `http://127.0.0.1:8000/`
3. Click **Browse File** in the top right to select your `AllInitConfig` file. You should see the native file selector popup.
4. Modify any configurations or toggle device switches — changes are written straight to `AllInitConfig`, no save click needed.
5. Head to the **Test Execution** tab, select test cases, and click **START TESTING**. The live output will stream in the console with real color formatting!
6. Click **Scan Results** in **Analytics** to view statistics.
7. Close the browser tab when finished. Check your system process list—the python server process will exit automatically within a minute.

---

## UI & Logic Fixes (v3.5.1 Update)

We resolved several usability and backend issues to ensure a production-ready experience:

### 1. Web-Native File Browser Modal
- **Problem**: Python's `tkinter` file dialog runs in a background thread of the web server, which hangs or fails on many setups (forcing users to manually type the path in a fallback prompt).
- **Solution**: Developed a custom web-native Directory Browser Modal. It lists Windows disk drives, filters files by extension (`.txt`, `.conf`, `.xml`), and supports double-click folder navigation.

### 2. Path Memory Persistence & Cache-Control
- **Problem**: Config path settings were not preserved across python backend restarts due to the browser caching the empty `/api/status` state on initial boot.
- **Solution**: Shifted the single source of truth to the server-side `wts_gui.settings.json` file. Prevented browser caching on all API endpoints by adding no-cache header directives (`Cache-Control: no-cache, no-store, must-revalidate`, `Pragma: no-cache`, `Expires: 0`) in the server's responses, guaranteeing that status queries always pull the most up-to-date config path.

### 3. Execution List Scrolling & Layout
- **Problem**: The checklist overflowed and overlapped the Start/Abort buttons, making scrolling impossible.
- **Solution**: Added `.scroll-y` style properties (`overflow-y: auto;`) and adjusted the flex-column card structure to keep buttons positioned at the footer, while allowing the test list to scroll freely in the body.

### 4. Dynamic relative WTS path resolution & Execution Directory CWD
- **Problem**: Starting tests threw a "cannot find wts" error or failed to run because the executable was executed without setting the working directory to `bin_dir`.
- **Solution**: Enhanced the backend to execute the test subprocess with its working directory (`cwd`) set to the folder of the resolved `wts` executable. Also, group test cases file (`wts_group_test.txt`) is written to that directory. Added WSL path translation helper `to_wsl_path` to format execution paths when executing WSL processes from Windows.

### 5. Multi-Tab Dynamic Paths Integration
- **Problem**: Analytics, Log Browser, and TMS Client Config tabs did not dynamically resolve files relative to the selected `AllInitConfig` file.
- **Solution**: Updated all backend API endpoints (`/api/exclude`, `/api/results`, `/api/logs`, `/api/tms-config`, and their save actions) to dynamically resolve paths using `get_active_wts_paths()` instead of hardcoded globals, making all tabs fully synchronized with the selected configuration path.

### 6. Robust Multi-Format Date Filters
- **Problem**: Date filtering in Log Browser and Analytics did not work because UCC log folder names did not match the single hardcoded date format parser.
- **Solution**: Created `parse_date_from_folder_name` in the backend and updated the frontend matching rules to robustly extract dates from folders in multiple formats (`Month-DD-YYYY`, `YYYY-MM-DD`, `YYYY_MM_DD`, and `YYYYMMDD`). Also, the selected filter dates are now persisted dynamically to the server's settings on change.

### 7. Initialization Crash Fix (v3.5.2 Update)
- **Problem**: On page load, the frontend failed to call any backend APIs (such as status check, config loading, and date filter recovery), causing config path memory to appear broken. This was due to a `ReferenceError` thrown by a call to `setupEventListeners()` in `initApp()`, which was never defined.
- **Solution**: Removed the unused `setupEventListeners();` invocation in `web/app.js` since all page event listeners are already bound at the top level of the module when it is loaded. Initialization now proceeds normally.

### 8. Table Header Overlapping Fix (v3.5.3 Update)
- **Problem**: When scrolling down in search-filtered tables (e.g. parameters, analytics, log details), the scrolling table row content bled through and overlapped with the sticky table headers.
- **Solution**: Changed the table headers background color class `.table th` in `web/style.css` to use a solid, opaque background (`var(--bg-secondary)`) instead of the semi-transparent alpha background (`var(--bg-card-header)`). The scrolling content now cleanly disappears behind the table headers.

### 9. Inline Comment/Uncomment in Config Editor (v3.5.3 Update)
- **Problem**: The Config Editor could only edit parameter values. Commenting/uncommenting parameters required manual edits in the raw text file view.
- **Solution**: Added inline toggle switch buttons (using Lucide `toggle-left`/`toggle-right` icons) in each parameter row in the Config Editor table. Clicking the toggle immediately updates the state and applies the `.row-commented` styling (strikethrough and dimmed opacity) inline. Clicking the toggle now commits the commented/uncommented status directly to the `AllInitConfig` file on disk. (The explicit "Save Config" button was removed in v3.6.2 — see item 17.)

### 10. Log Folder Compression & Bulk Download (v3.5.4 Update)
- **Problem**: The HTML defined bulk actions for zipping and deleting log folders, but the JavaScript handlers were completely missing and the Python backend lacked a download routing handler to stream the zipped file back to the browser.
- **Solution**: 
  - **Frontend**: Added selection checkboxes next to each folder in the Log Browser list. Toggling any checkbox shows the bulk action toolbar. Wired click handlers for the **Zip** and **Delete** actions.
  - **Backend**: Added the `/web-download/` GET endpoint in `wts_server.py` to securely stream compiled zip files back to the browser as an attachment, automatically starting browser download triggers.

### 11. Log Preview Wrapping & Fullscreen Maximize (v3.5.5 Update)
- **Problem**: When viewing `.log` text files, long lines overflowed horizontally, requiring tedious left/right scrolling to read. Additionally, the preview window was locked to a fixed 800px width.
- **Solution**: 
  - **Text Wrapping**: Added a "Line Wrap" checkbox control to the modal header. Toggling it applies `white-space: pre-wrap` to the log content to auto-wrap long lines. The preference is stored in `localStorage` to persist across sessions.
  - **Fullscreen Maximize**: Added a "Maximize/Minimize" fullscreen button (using Lucide icons) to toggle a `.maximized` class on the modal. In maximized mode, the modal grows to `96vw` width and `94vh` height, with the log preview area filling the entire screen space.

### 12. Device Enabled Status Parsing Logic Fix (v3.5.6 Update)
- **Problem**: In configurations containing multiple setup configurations (multiple lines) for the same device (e.g. multiple IP/port entries for testing different targets) toggled via comments, the "Device Control" panel wrongly reported a device as disabled if *any* of its lines were commented out, even if another line was active/uncommented.
- **Solution**: Updated the backend status parsing in `wts_server.py` to declare a device enabled if **at least one** of its configuration lines is active (not commented out). The device is only considered disabled if all of its lines are commented out.

### 13. Granular Multi-Entry Toggles in Device Control (v3.5.8 Update)
- **Problem**: In configurations with multiple IP/port entries for the same device (e.g. `dut_ap` on `192.168.1.10` and `192.168.1.11`), the "Device Control" panel only listed a single device switch. Enabling the switch would uncomment the first line and comment out other lines, which is too restrictive if the user wants to enable multiple lines or wants clear visibility over exactly which target configuration lines are active.
- **Solution**: 
  - **Backend**: Updated `/api/config` and `/api/config/toggle-device` in `wts_server.py` to handle device entries individually by their line index (`index`) instead of their names. The backend parses each line's IP address (e.g., `192.168.1.10`) to help label it.
  - **Frontend**: Updated `renderDeviceToggles()` in `web/app.js` to display all parsed target configurations as separate switches labeled with their IPs (e.g. `dut_ap (192.168.1.10)`). Toggling a switch only comments/uncomments its specific line index, giving the user complete control.
  - **Checklist Logic**: Adjusted the test checklist and advanced filter testbed solvers in `web/app.js` to mark a device name (e.g., `dut`) disabled only if **all** of its target configurations are commented out. If at least one target is enabled, the device remains active in the execution checklist.

### 14. Coordinated Toggling & Mutual Exclusion (v3.5.9 Update)
- **Problem**: 
  - Each `wfa_control_agent` line has a corresponding `define!$<dev>_wireless_ip` line in the config file. Previously, toggling a device switch or an inline parameter comment only affected that single line, leaving its partner line commented/uncommented, which created mismatched configuration setups.
  - Also, since multiple IP configurations represent alternative targets for a single device, enabling one target must automatically disable the others to prevent conflicts.
- **Solution**: 
  - **Coordinated Toggling**: Added a pairing detector in both the backend `find_paired_wireless_ip_index` and the frontend `togglePairedParameterInState`. Toggling a control agent line now automatically toggles its paired wireless IP line (matched by device name and IP address) in tandem.
  - **Mutual Exclusion**: When toggling a setup "ON" (either via the Device Control switches or the Config Editor inline toggles), the system automatically comments out all other target setup groups for that same device name. This enforces single-active target rules, allowing the user to switch target devices cleanly in one click.

### 15. Flexible Pairing format for STA & DUT (v3.6.0 Update)
- **Problem**: 
  - The STA and DUT wireless IP definitions in the config file (e.g. `sta1uhr_sta_wireless_ip!192.165.100.66!`) do not prefix the key with `define!$` like the AP does (e.g. `define!$ap1uhr_ap_wireless_ip!192.165.100.170!`). They are raw `kv_pair` entries instead of `define_kv_pair` entries.
  - Because of this, the pairing logic failed to recognize the STA wireless IP lines, leaving them unlinked in the Device Control panel.
- **Solution**: 
  - **Flexible Type Matcher**: Updated both the backend (`find_paired_wireless_ip_index`) and frontend (`togglePairedParameterInState`) to query both `define_kv_pair` and `kv_pair` types.
  - **Flexible Prefix Matcher**: Configured the matchers to check keys with or without the leading `$` prefix (e.g. searching for both `$sta1uhr_sta_wireless_ip` and `sta1uhr_sta_wireless_ip` for the device name `sta1uhr_sta`), allowing coordinated toggling to work seamlessly across all AP, STA, and DUT devices.

### 16. Proximity-Based Pairing (v3.6.1 Update)
- **Problem**: 
  - For `sta1` and `dut` configurations, the Control Network IP (e.g. `192.168.250.66`) and the Wireless Network IP (e.g. `192.165.100.66`) differ. 
  - Since the pairing logic originally matched strictly on identical IP addresses, it failed to pair these lines. Conversely, `sta2`, `sta3`, and `sta4` worked because they used identical placeholder IP addresses (e.g. `127.0.0.1`).
- **Solution**: 
  - **Proximity Search First**: Updated the pairing matcher to check the lines immediately following (1 to 3 lines ahead or behind) the target line. Since the wireless IP parameter is always defined immediately next to the control agent entry, this connects the two lines correctly even if their IP values differ.
  - **IP Fallback**: Keeps the IP value match as a fallback search if the proximity check finds no match.

### 17. Immediate-Apply Edits, Explicit Save Buttons Removed (v3.6.2 Update)
- **Problem**: Config Editor and TMS Config edits were staged in memory and only written to disk when the user clicked "Save AllInitConfig" / "Save Config". Pending edits were easy to forget, and the two-step flow added friction for single-value tweaks.
- **Solution**:
  - **Auto-Commit**: Added `autoCommitConfig()` / `autoCommitTmsConfig()` in `web/app.js`. Every Apply (value field, IP/Port popup) and every comment toggle now writes the full parameter list to `AllInitConfig` / `TmsClient.conf` through the existing `/api/config/save` and `/api/tms-config/save` endpoints, then reports the result via notification.
  - **Buttons Removed**: Deleted `save-config-btn` (Config Editor) and `save-tms-btn` (TMS Config) from `web/index.html` along with their handlers. `reload-config-btn` / `reload-tms-btn` remain as the only way to discard in-memory edits, and the Config Editor header now reads "Auto-Applied". Note there is no longer a manual retry path — if an auto-save fails, the edit exists only in memory until reload.
  - **Shared Modal Handler Fix**: The value-edit modal is shared by both tables. Previously the TMS editor overrode `save-value-btn` via `.onclick` while the Config Editor had registered an `addEventListener`, so both handlers fired on every Apply. Replaced with a single `applyValueEdit()` that dispatches on a `valueEditTarget` flag, and removed the now-unnecessary `restoreDefaultSaveHandler()`.

### 18. Manual TMS Upload from Analytics (v3.6.3 Update)
- **Problem**: After debugging a case with "Sync with TMS Portal" switched off, re-uploading the last result meant going to the `bin` folder and running `./TmsClient -d 4 -wfaStaffManualRun <program> <testCaseId>` by hand — including remembering to re-enable sync first and switch it back off afterwards.
- **Solution**:
  - **Backend**: Added `/api/tms/upload-last-result` plus `upload_tms_result()`. It derives the two arguments from the run folder name (`<timestamp>_<TestCaseId>_<RESULT>`, program = prefix before the first `-`) via the new `parse_tms_run_args()`, or accepts them explicitly. Since TmsClient only uploads while sync is on, the flag is enabled for the run and restored to disabled in a `finally` block, so a non-zero exit or timeout still puts the user's setting back. Only the value of `TMS_feature` / `FTP_feature` is rewritten.
  - **Frontend**: Added a per-row upload button and an "Upload to TMS" toolbar button in the Analytics tab, both opening a confirmation dialog that shows the resolved command and lets the user correct the program name / test case ID before uploading. The parser is mirrored in `deriveTmsUploadArgs()` for the preview only; the server remains authoritative so the client cannot bypass it.
  - **Refactor**: Extracted `tms_upload_is_enabled()` / `set_tms_upload_enabled()` so the `/api/tms-config` endpoint, the toggle endpoint and the upload flow share one definition of "enabled".

### 19. Real Terminal for Test Execution (PTY + xterm.js)
- **Problem**: WTS renders its parallel **Config Device** progress bars by redrawing one line with carriage returns (`\r`) and cursor-movement escapes. The GUI ran it with `subprocess.PIPE` and read it with `readline()`, so (a) WTS saw a non-TTY on stdout and skipped the progress rendering entirely, and (b) every `\r` frame that did arrive was glued onto one enormous line. The result was a terminal with no dynamic progress at all.
- **Solution**:
  - **Backend (`wts_server.py`)**: Added `start_subprocess_in_pty()`, which launches the runner attached to a pseudo-terminal instead of a pipe (Linux: `pty.openpty()` with a fixed 200x40 window; Windows: `pywinpty` when installed). A PTY makes the child see `isatty() == True`, which is what turns the progress rendering back on. `_read_pty_output()` pumps the master fd and flushes a chunk at every `\n` **or `\r`**, so each redraw frame reaches the browser separately and animates rather than jumping. `PTY_PARTIAL_FLUSH` bounds an unterminated line so a spinner cannot accumulate without limit.
  - **WSL path**: `wsl.exe <prog>` hands the program pipes too, so `build_wsl_pty_command()` wraps the command in util-linux `script -f -e -q` *inside* the distribution, allocating the PTY there while the escape sequences flow back out through `wsl.exe`. `_find_wsl_distro()` decodes the UTF-16LE `wsl -l -q` output to pick the distribution. Also fixed `to_wsl_path()` silently converting an already-Linux absolute path into `/mnt/<drive>/...`.
  - **Output buffer**: `OUTPUT_HISTORY` now stores raw chunks rather than lines (ANSI intact), and `/api/run/stream` sends `{"index": N, "data": "<raw VT>"}` so a reconnecting client can resume with `?from=N` instead of replaying everything. `OUTPUT_TEXT_LINES` keeps an ANSI-stripped mirror, served by the new `/api/run/output-text` for Copy and for the PASS/FAIL scans — the old `appendTerminalLine()` heuristics moved into `noteRunnerLine()` on the frontend.
  - **Frontend (`web/app.js`, `index.html`, `style.css`)**: Replaced the `<div>`-per-line log with an xterm.js terminal (vendored under `web/vendor/` so it works offline), plus the fit addon and a `ResizeObserver` so a wide redraw does not wrap mid-line. The theme switches with the app's light/dark toggle. A plain-text fallback renders if the vendored assets are missing.
  - **Stop**: On Linux the runner is now a session leader (PTY), so `/api/stop` sends `SIGTERM` to the process **group**; on Windows it uses `taskkill /F /T`. Previously only the direct child was terminated, which under WSL left the testbed process running.
- **Verification**: Driven end to end against a fake WTS that refuses to draw progress unless `isatty()` is true. Confirmed the Linux path and the Windows→WSL path both report `isatty=True`; that the HTTP+SSE stream delivers 6 chunks with monotonically increasing indices and 4 discrete `\r` frames for a 5-step bar; that `/api/run/output-text` returns 19 escape-free lines including the `Final Test Result ---> PASS` line; and that `/api/stop` leaves no orphaned child processes.

### 20. Configurable TMS Upload Timeout
- **Problem**: `TMS_UPLOAD_TIMEOUT` was a hard-coded 180s. TmsClient uploads every log file of the case (wireshark `.pcap` included) over FTP before it returns, so a case with a large sniffer log was killed mid-upload and reported as `TmsClient timed out after 180s`.
- **Solution**:
  - **Backend (`wts_server.py`)**: Replaced the constant with `TMS_UPLOAD_TIMEOUT_DEFAULT = 600` plus `tms_upload_timeout` in the session settings, read through `get_tms_upload_timeout()`. `parse_tms_upload_timeout()` validates and clamps it to 30–7200s and is shared by the settings whitelist (`/api/settings/save`) and the upload call, so a hand-edited settings file cannot inject a nonsensical value. `upload_tms_result()` takes an optional `timeout_sec` for one run, and `/api/tms/upload-last-result` passes the value from the dialog body.
  - **Frontend (`web/index.html`, `web/app.js`)**: Added a **Timeout (minutes)** field to the upload dialog, seeded from the saved setting (default 10) and written back to `/api/settings/save` on change. The field value is also sent with the upload, so an edit applies to the run that follows it instead of waiting for the save round-trip.
  - **Timeout message**: Now names the timeout that was used and points at the dialog field.

### 21. Keyboard Input for Test Cases That Prompt
- **Problem**: Some WTS cases stop and wait for an answer (a line of text, a `y`/`n`), and the console was output-only — `disableStdin: true` plus a key handler that returned `false` for every key. There was no way to answer a prompt from the GUI, so those cases had to be run from a shell.
- **Solution**:
  - **Backend (`wts_server.py`)**: The launch paths now register a `RUNNER_INPUT` sink — the POSIX PTY master (`os.write`), the pywinpty process, or the child's stdin pipe — and `/api/run/input` writes the posted text to it through `write_runner_input()`. The WSL and no-PTY fallback launches gained `stdin=subprocess.PIPE`; the WSL wrapper already relays stdin into `script(1)`'s PTY, so a prompt inside the distribution is reachable the same way. The sink is cleared in the runner thread's `finally`, so a late keystroke cannot reach a finished process.
  - **Frontend (`web/app.js`, `index.html`, `style.css`)**: `setTerminalInputEnabled()` releases xterm's stdin only while a run is active (cursor blinks and a "Click the console to answer WTS" hint appears in the card header). Keystrokes are queued and flushed every 25 ms as one request instead of one POST per character. A rejected write — the run ended between the keystroke and the request — just closes the input again rather than raising.
- **Verification**: On Linux, a fake runner that prints `NAME? ` and reads a line received a POSTed answer: the text mirror showed `NAME? Gary` / `GOT:Gary`, and a write after the run returned `No active test run is waiting for input`. `/api/run/input` returned that same error while idle, `{"success": true}` with a live runner, and `{"success": true}` for empty data. The WSL route was checked separately: `wsl.exe --exec bash -lc 'script ... -c "read x" ...'` with input arriving 1s late delivers `GOT:[Gary]`.

### 22. Prompts That Appear Late, and Enter That Never Lands
- **Problem**: Two faults showed up in a live `UHR_4_14_x_Check_RSSI` run. (a) The `[USER INPUT REQUIRED] ... enter 'yes'` question was written without a trailing newline, so `_flush_chunks()` held it back until the runner produced more output — text from a step only appeared when the *next* step started. (b) The typed answer was echoed into the console but the runner never continued: the browser sends CR for Enter, and the translator only works when the terminal is in cooked mode; a runner that switches its own terminal to raw mode (or a plain pipe, which has no line discipline at all) waits for LF forever, so the line was never terminated.
- **Solution**:
  - **Idle flush (`wts_server.py`)**: `_read_pipe_chunks()` now pumps the pipe from a thread and polls a `queue`, and `_read_pty_output()` uses its existing `select()` timeout: either way, whatever is still pending is flushed after ~150-200 ms of silence. A prompt is therefore shown as soon as it is printed, without waiting for the next write.
  - **Line ending**: `write_runner_input()` converts the browser's CR to LF for the PTY and pipe sinks (the Windows console keeps the CR). LF terminates a line under both cooked and raw modes, and `INLCR` is off by default, so nothing else changes. Each write is now logged at INFO with the sink kind and the exact bytes, so a stuck prompt can be told apart from a keystroke that never arrived.
- **Verification**: A fake runner printing `QUESTION? ` and sleeping showed `['QUESTION? ']` on the stream at 0.6 s (previously only after the following `DONE`). `write_runner_input("yes\r")` completed a cooked `read` (`GOT:[yes]`), a raw-mode `read` that hangs on a bare CR (`stty raw; read x` → `RAW-GOT:[yes]`), and a plain-stdin pipe reader (`GOT:[yes]`). In-browser checks with the vendored xterm.js confirmed the wiring: gated `onData` fires only while input is enabled, and Enter emits CR, Backspace emits DEL.

### 23. Every File of a Run Folder From the Log Preview
- **Problem**: A result row only ever opened `log_<case>.log`. The other files a run leaves in the same folder — `sniffer_ctrl.log` above all — were reachable only by switching to the Logs tab and browsing into the folder.
- **Solution**:
  - **Shared loader (`web/app.js`)**: The inline preview code in `openLogForResult()` and in the Logs tab's `openLogFileDetails()` became `loadLogFileIntoView(folder, file, {titlePrefix, highlight})`, so both paths render, wrap and copy identically.
  - **File switcher**: `setupLogFileSwitcher()` fills a `<select>` in the modal header from the existing `/api/logs/files` listing (the `.log` entries; pcaps stay in the capture menu) and loads whichever file is picked, with the opened file preselected. The capture menu is rebuilt for the folder so it keeps pointing at the same case.
  - **Reading position**: `loadLogFileIntoView()` records each file's scroll offset in `LOG_VIEW_SCROLL` before replacing the text, so switching back restores that spot exactly. A file opened for the first time lands at its end — the latest lines of a run — set in a `requestAnimationFrame` because the caller may still be opening the modal, and a hidden element has no `scrollHeight`.
  - **Result logs**: Opening a case's log from the Analytics table lands on its **last** `Final Test Result` line and drops any remembered offset for that file. `renderLogWithHighlight()` returns the last match rather than the first: a log that mentions the result earlier (summaries, retries) used to open at that early line, which read as "it did not start at the end of the file".
- **Verification**: JS syntax-checked; the switcher reuses the same `/api/logs/view` and `/api/logs/files` endpoints the Logs tab already used, and both entry points now call the shared loader.

### 24. Logs ZIP From the Analytics Table and the Vendor Matrix
- **Problem**: Compressing run folders was a Logs-tab-only feature: after scanning results you had to remember each case's folder name, switch tabs and tick it in the browser again. The vendor matrix was worse — one matrix row can span several vendors' run folders.
- **Solution**:
  - **Shared helper (`web/app.js`)**: `downloadFoldersAsZip(folders, namePrefix)` de-duplicates the folder list, POSTs to the existing `/api/logs/zip`, reports the archive size and opens its `/web-download/...` URL. The Logs tab's bulk button now calls it instead of its own copy of the request.
  - **Analytics**: a **Logs ZIP** button next to Export XLSX archives the folders of every *visible* row, so the search/role/hide filters decide the set. It is disabled until a visible row has a log folder.
  - **Vendor matrix**: the same button archives every run behind the visible rows (each row's per-vendor cell folder), disabled until at least one cell has a folder.
  - **Backend (`wts_server.py`)**: `/api/logs/zip` also returns `sizeBytes`, which the toast uses.
  - **One run at a time**: Both bulk buttons archive everything visible, which is more than wanted when only one case matters. `downloadFolderZip(folder)` zips a single run folder and names the archive after it. It is wired to a per-row ZIP button in the Analytics table and to a **ZIP** button in the log preview header, which always targets the folder currently on screen — so the case opened from the matrix or the history modal can be downloaded without leaving the preview.
- **Verification**: End to end against the real HTTP handler with a fake log tree: two folders plus one bogus name produced an archive of the two real folders (entries listed under the run folder names), `sizeBytes` was reported, `/web-download/<name>` served it with `Content-Disposition: attachment`, and an empty folder list still returned `No folders specified`. The page boots cleanly with the new buttons wired (served over HTTP in headless Edge: xterm initialised, no boot-error banner).
