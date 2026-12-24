// Lucide Offline Fallback (prevents crashes in offline environments)
if (typeof lucide === 'undefined') {
    window.lucide = {
        createIcons: () => { console.debug("Lucide offline fallback: icons will render as empty tags"); }
    };
}

// Global State
const state = {
    configPath: '',
    configPresets: [],
    configParams: [],
    devices: [],
    xmlTestCases: [],
    xmlTestbeds: [],
    xmlDetails: {},
    latestStatusMap: {},
    exclusions: [],
    tmsParams: [],
    tmsUploadEnabled: false,
    selectedTests: new Set(),
    execStats: {
        total: 0,
        pass: 0,
        fail: 0
    },
    // Live per-test-case run progress
    runOrder: [],
    runStatusMap: {},
    runStatusRaw: {},
    // Bumped when a new run starts, so a stale result-scan loop can bail out.
    runSeq: 0,
    execRunning: false,
    currentTheme: 'dark',
    activeTab: 'config',
    activeLogFolder: '',
    logFolders: [],
    logFiles: [],
    runHistory: [],
    
    // Execution overrides
    overrideFailNtOnly: false,
    overrideIncludeTestbeds: new Set(),
    overrideExcludeTestbeds: new Set()
};

// Console terminal state. Declared up here, next to `state`, and NOT further
// down with the terminal functions: initApp() runs at the bottom of this file,
// but a `const` declared after that call is still in its temporal dead zone, so
// touching it from initApp() threw a ReferenceError and silently killed every
// later init step (tab navigation, session/config loading).
const terminal = {
    term: null,
    fitAddon: null,
    ready: false,
    // Absolute chunk index of the next event we expect from the server.
    nextIndex: 0,
    // Plain-text mirror, also kept client-side for Copy.
    textLines: [],
    // Keyboard input is only forwarded while a run is active, so typing on an
    // idle console cannot reach a finished process (or the page's shortcuts).
    inputEnabled: false,
    inputQueue: '',
    inputTimer: null
};

// WTS prints its own ANSI colours, but a handful of lines are ours; keep the
// palette close to the app theme so the shell does not look foreign.
const TERMINAL_THEME = {
    background: '#07090e',
    foreground: '#e2e8f0',
    cursor: '#38bdf8',
    selectionBackground: 'rgba(56, 189, 248, 0.3)',
    black: '#1e293b', red: '#f87171', green: '#34d399', yellow: '#fbbf24',
    blue: '#60a5fa', magenta: '#c084fc', cyan: '#22d3ee', white: '#e2e8f0',
    brightBlack: '#64748b', brightRed: '#fca5a5', brightGreen: '#6ee7b7',
    brightYellow: '#fcd34d', brightBlue: '#93c5fd', brightMagenta: '#d8b4fe',
    brightCyan: '#67e8f9', brightWhite: '#f8fafc'
};

// API Base URL (empty for same host, which is local server)
const API_BASE = '';

// Helper API Fetcher
async function apiFetch(path, options = {}) {
    const { quiet, ...fetchOptions } = options;
    try {
        const url = `${API_BASE}${path}`;
        const response = await fetch(url, fetchOptions);
        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }
        return await response.json();
    } catch (e) {
        console.error(`API Fetch Error (${path}):`, e);
        if (!quiet) showNotification(`Error: ${e.message}`, 'red');
        return { error: e.message };
    }
}

// Escape a value for safe interpolation into innerHTML. Config files, log/file
// names and XML content are all external input, so anything rendered via
// template strings must pass through this to avoid HTML/attribute injection.
function esc(s) {
    if (s === null || s === undefined) return '';
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Show Alert Notification (toast-like)
function showNotification(message, type = 'blue') {
    const toast = document.createElement('div');
    toast.className = `toast-alert ${type}`;
    toast.innerHTML = `
        <span class="toast-text">${esc(message)}</span>
        <button class="toast-close">&times;</button>
    `;
    document.body.appendChild(toast);
    
    // Auto-remove after 4 seconds
    const timeout = setTimeout(() => {
        toast.classList.add('fade-out');
        setTimeout(() => toast.remove(), 300);
    }, 4000);
    
    toast.querySelector('.toast-close').addEventListener('click', () => {
        clearTimeout(timeout);
        toast.remove();
    });
}

// Add CSS for Toasts dynamically
const styleSheet = document.createElement("style");
styleSheet.innerText = `
.toast-alert {
    position: fixed;
    bottom: 24px;
    right: 24px;
    background: var(--bg-secondary);
    border: 1px solid var(--border-color);
    padding: 1rem 1.5rem;
    border-radius: 8px;
    display: flex;
    align-items: center;
    gap: 1rem;
    z-index: 1000;
    box-shadow: 0 10px 30px var(--shadow-color);
    animation: slideInToast 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275);
}
@keyframes slideInToast {
    from { transform: translateY(100px) scale(0.9); opacity: 0; }
    to { transform: translateY(0) scale(1); opacity: 1; }
}
.toast-alert.fade-out {
    opacity: 0;
    transform: translateY(20px) scale(0.9);
    transition: all 0.3s ease;
}
.toast-alert.blue { border-left: 4px solid var(--accent-color); }
.toast-alert.green { border-left: 4px solid var(--status-pass); }
.toast-alert.red { border-left: 4px solid var(--status-fail); }
.toast-alert.orange { border-left: 4px solid var(--status-nt); }
.toast-text { font-size: 0.9rem; font-weight: 500; color: var(--text-primary); }
.toast-close { border: none; background: transparent; color: var(--text-muted); cursor: pointer; font-size: 1.2rem; }
.toast-close:hover { color: var(--text-primary); }
`;
document.head.appendChild(styleSheet);

// ==================== Initialization ====================
// initApp() drives everything (tab wiring, saved config, session restore), so an
// exception anywhere inside it leaves a page that looks loaded but does nothing.
// Surface the failure instead of letting it die quietly in the console.
function bootApp() {
    try {
        initApp().catch(err => reportBootFailure(err));
    } catch (err) {
        reportBootFailure(err);
    }
}

function reportBootFailure(err) {
    console.error('Startup failed:', err);
    const banner = document.createElement('div');
    banner.className = 'boot-error';
    banner.textContent =
        `Startup failed: ${err && err.message ? err.message : err}. ` +
        'Reload the page; if it persists, check the browser console.';
    document.body.appendChild(banner);
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootApp);
} else {
    bootApp();
}

async function initApp() {
    // Initialize Lucide Icons
    lucide.createIcons();

    // Theme setup
    setupTheme();

    // Console emulator: created eagerly so output streamed before the user
    // switches to the Execution tab is not lost.
    initTerminal();
    applyTerminalTheme();
    // A run reconnecting from a previous session replays into the terminal, so
    // make sure it is sized before the first write lands.
    fitTerminal();

    // Tab Navigation setup
    setupNavigation();

    // Initial fetch of app status & load default config if stored
    await checkBackendStatus();
}

function setupTheme() {
    const themeBtn = document.getElementById('theme-toggle-btn');
    const storedTheme = localStorage.getItem('theme') || 'dark';
    
    if (storedTheme === 'light') {
        document.body.classList.add('light-theme');
        state.currentTheme = 'light';
        themeBtn.innerHTML = '<i data-lucide="moon"></i>';
    } else {
        document.body.classList.remove('light-theme');
        state.currentTheme = 'dark';
        themeBtn.innerHTML = '<i data-lucide="sun"></i>';
    }
    lucide.createIcons();
    
    themeBtn.addEventListener('click', () => {
        if (state.currentTheme === 'dark') {
            document.body.classList.add('light-theme');
            state.currentTheme = 'light';
            themeBtn.innerHTML = '<i data-lucide="moon"></i>';
            localStorage.setItem('theme', 'light');
        } else {
            document.body.classList.remove('light-theme');
            state.currentTheme = 'dark';
            themeBtn.innerHTML = '<i data-lucide="sun"></i>';
            localStorage.setItem('theme', 'dark');
        }
        // The console keeps its own palette (xterm does not read CSS variables).
        // Dark-on-dark in light mode would make the run output unreadable, so
        // swap the whole theme rather than just the page chrome.
        applyTerminalTheme();
        lucide.createIcons();
    });
}

function applyTerminalTheme() {
    if (!terminal.ready) return;
    terminal.term.options.theme = state.currentTheme === 'light'
        ? Object.assign({}, TERMINAL_THEME, {
            background: '#0f172a',
            foreground: '#e2e8f0'
        })
        : TERMINAL_THEME;
}

function setupNavigation() {
    const navItems = document.querySelectorAll('.sidebar-nav .nav-item');
    const tabPanels = document.querySelectorAll('.tab-panel');
    const pageTitle = document.getElementById('page-title');
    
    navItems.forEach(item => {
        item.addEventListener('click', (e) => {
            e.preventDefault();
            const tabName = item.getAttribute('data-tab');
            
            navItems.forEach(i => i.classList.remove('active'));
            item.classList.add('active');
            
            tabPanels.forEach(p => p.classList.remove('active'));
            document.getElementById(`tab-${tabName}`).classList.add('active');
            
            state.activeTab = tabName;
            
            // Update Title
            const titleMap = {
                config: 'Configuration Editor',
                execution: 'Test Suite Execution',
                analytics: 'Testing Results Analytics',
                compare: 'Cross-Vendor Comparison',
                logs: 'Log Directory Browser',
                masterinfo: 'MasterTestInfo XML Specifications',
                tms: 'TMS Connection Settings',
                help: 'WTS User Documentation'
            };
            pageTitle.innerText = titleMap[tabName] || 'WTS GUI Dashboard';
            
            // Tab Specific Load triggers
            if (tabName === 'logs' && state.logFolders.length === 0) {
                loadLogsFolders();
            }
            // xterm measures its font while visible; a terminal first opened in
            // a hidden tab comes up with the wrong column count, so re-fit on
            // every switch (it no-ops once the size is right).
            if (tabName === 'execution') {
                initTerminal();
                fitTerminal();
            }
        });
    });
    
    // Help manual link trigger
    document.getElementById('help-btn').addEventListener('click', (e) => {
        e.preventDefault();
        navItems.forEach(i => i.classList.remove('active'));
        tabPanels.forEach(p => p.classList.remove('active'));
        document.getElementById('tab-help').classList.add('active');
        state.activeTab = 'help';
        pageTitle.innerText = 'WTS User Documentation';
        loadUserGuide();
    });
}

async function checkBackendStatus() {
    const res = await apiFetch('/api/status');
    if (res && !res.error) {
        document.getElementById('backend-status-text').innerText = 'Backend Connected';
        document.querySelector('.status-dot').className = 'status-dot green';
        
        // Load path memory: server settings priority, then localStorage fallback
        let loadedPath = '';
        if (res.settings && res.settings.config_path) {
            loadedPath = res.settings.config_path;
        } else {
            loadedPath = localStorage.getItem('wts_config_path');
        }
        
        if (loadedPath) {
            state.configPath = loadedPath;
            document.getElementById('current-config-path').innerText = state.configPath;
            document.getElementById('current-config-path').title = state.configPath;
            
            // Load config details
            await loadConfigDetails();
            // Exclusions must be known before the checklist renders, or excluded
            // cases show up until the Exclusions dialog is saved once.
            await loadExclusionsRegistry();
            await loadXmlSpecs();
        } else {
            await loadExclusionsRegistry();
        }
        
        if (res.settings) {
            if (res.settings.log_filter_date) {
                document.getElementById('log-date-filter').value = res.settings.log_filter_date;
            } else {
                // Set default to 1 month ago
                const d = new Date();
                d.setMonth(d.getMonth() - 1);
                document.getElementById('log-date-filter').value = d.toISOString().split('T')[0];
            }
            if (res.settings.result_filter_date) {
                document.getElementById('analytics-date-input').value = res.settings.result_filter_date;
            } else {
                // Set default to today
                document.getElementById('analytics-date-input').value = new Date().toISOString().split('T')[0];
            }
            const savedTmsTimeout = parseInt(res.settings.tms_upload_timeout, 10);
            if (savedTmsTimeout > 0) {
                setTmsUploadTimeoutField(savedTmsTimeout);
            }
        }

        // Load saved config presets into the quick-switch dropdown.
        state.configPresets = (res.settings && res.settings.config_presets) || [];
        renderConfigPresets();

        // Vendor comparison spans multiple test days -> default to ~1 month back.
        const compareDateEl = document.getElementById('compare-date-input');
        if (compareDateEl) {
            compareDateEl.value = res.settings.compare_filter_date || (() => {
                const cd = new Date();
                cd.setMonth(cd.getMonth() - 1);
                return cd.toISOString().split('T')[0];
            })();
        }
        
        // Load TMS Config
        await loadTmsConfig();
        
        // If tests are currently running in backend (e.g. after page refresh), reconnect seamlessly
        if (res.running) {
            document.getElementById('start-testing-btn').disabled = true;
            document.getElementById('stop-testing-btn').disabled = false;
            document.getElementById('exec-checkbox-list').querySelectorAll('input').forEach(i => i.disabled = true);
            
            clearTerminal();
            terminalNotice('[System] Reconnected to ongoing test execution stream...');

            // Reconnected mid-run: reconstruct live progress from restored selection.
            state.execRunning = true;
            setTerminalInputEnabled(true);
            state.runOrder = Array.from(state.selectedTests);
            state.runStatusMap = {};
            renderLiveProgress();
            setExecView('progress');

            startConsoleOutputSSE();
            syncExecStatsFromLogs();
        }
    } else {
        document.getElementById('backend-status-text').innerText = 'Connection Offline';
        document.querySelector('.status-dot').className = 'status-dot red';
        showNotification('Failed to connect to local WTS API backend!', 'red');
    }
}

// ==================== Config Tab Logic ====================

async function loadConfigDetails() {
    if (!state.configPath) return;
    
    const res = await apiFetch(`/api/config?path=${encodeURIComponent(state.configPath)}`);
    if (res && !res.error) {
        state.configParams = res.parameters || [];
        state.devices = res.devices || [];
        
        // Cache path in browser storage
        localStorage.setItem('wts_config_path', state.configPath);
        
        renderConfigParameters();
        renderDeviceToggles();
        
        // Enable Reload/Raw actions (edits auto-save, so there is no Save button)
        document.getElementById('reload-config-btn').disabled = false;
        document.getElementById('view-raw-config-btn').disabled = false;
        
        // Enable check alive button & trigger check
        document.getElementById('check-alive-btn').disabled = false;
        runCheckAlive();

        updatePresetButtons();
    }
}

// ==================== Config Presets (quick switch) ====================

// Populate the preset dropdown from state, preserving the current selection.
function renderConfigPresets() {
    const sel = document.getElementById('config-preset-select');
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = '<option value="">-- Config Presets --</option>';
    (state.configPresets || []).forEach(p => {
        const opt = document.createElement('option');
        opt.value = p.name;
        opt.textContent = p.name;
        const meta = [p.sourcePath, p.savedAt && `saved ${p.savedAt}`].filter(Boolean).join('  •  ');
        if (meta) opt.title = meta;
        sel.appendChild(opt);
    });
    if ([...sel.options].some(o => o.value === prev)) sel.value = prev;
    updatePresetButtons();
}

// Enable/disable preset buttons based on the current config + selection.
function updatePresetButtons() {
    const sel = document.getElementById('config-preset-select');
    if (!sel) return;
    const name = sel.value;
    document.getElementById('save-preset-btn').disabled = !state.configPath;
    document.getElementById('apply-preset-btn').disabled = !state.configPath || !name;
    document.getElementById('delete-preset-btn').disabled = !name;
}

// Save the current config file's contents as a named preset snapshot.
async function savePresetFromCurrent() {
    if (!state.configPath) {
        showNotification('Load a config file first.', 'orange');
        return;
    }
    const name = (prompt('Save current config as preset — enter a name:') || '').trim();
    if (!name) return;
    if ((state.configPresets || []).some(p => p.name === name)
        && !confirm(`Preset "${name}" already exists. Overwrite it?`)) return;

    const res = await apiFetch('/api/config/presets/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, path: state.configPath })
    });
    if (res && !res.error) {
        state.configPresets = res.presets || [];
        renderConfigPresets();
        document.getElementById('config-preset-select').value = name;
        updatePresetButtons();
        showNotification(`Saved preset "${name}".`, 'green');
    }
}

// Overwrite the currently loaded config file with a preset snapshot.
async function applySelectedPreset() {
    const name = document.getElementById('config-preset-select').value;
    if (!name) return;
    if (!state.configPath) {
        showNotification('Load a target config file first.', 'orange');
        return;
    }
    if (!confirm(`Apply preset "${name}"?\n\nThis overwrites the current config file:\n${state.configPath}`)) return;

    const res = await apiFetch('/api/config/presets/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, targetPath: state.configPath })
    });
    if (res && !res.error) {
        await loadConfigDetails();
        await loadXmlSpecs();
        showNotification(`Applied preset "${name}".`, 'green');
    }
}

async function deleteSelectedPreset() {
    const name = document.getElementById('config-preset-select').value;
    if (!name) return;
    if (!confirm(`Delete preset "${name}"? This cannot be undone.`)) return;

    const res = await apiFetch('/api/config/presets/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name })
    });
    if (res && !res.error) {
        state.configPresets = res.presets || [];
        renderConfigPresets();
        showNotification(`Deleted preset "${name}".`, 'green');
    }
}

document.getElementById('config-preset-select').addEventListener('change', updatePresetButtons);
document.getElementById('save-preset-btn').addEventListener('click', savePresetFromCurrent);
document.getElementById('apply-preset-btn').addEventListener('click', applySelectedPreset);
document.getElementById('delete-preset-btn').addEventListener('click', deleteSelectedPreset);

function renderConfigParameters() {
    const searchVal = document.getElementById('config-search').value.toLowerCase();
    const tbody = document.getElementById('config-table-body');
    tbody.innerHTML = '';
    
    const filtered = state.configParams.filter(p => 
        p.key.toLowerCase().includes(searchVal) || p.value.toLowerCase().includes(searchVal)
    );
    
    if (filtered.length === 0) {
        tbody.innerHTML = `<tr><td colspan="4" class="text-center text-muted py-4">No matching parameters found.</td></tr>`;
        return;
    }
    
    filtered.forEach(p => {
        const tr = document.createElement('tr');
        if (p.commented) {
            tr.className = 'row-commented';
        }
        
        const keyDisplay = p.commented ? `[OFF] ${esc(p.key)}` : esc(p.key);

        let typeBadgeClass = 'badge-blue';
        if (p.type === 'define_kv_pair') typeBadgeClass = 'badge-purple';
        if (p.type === 'ip_port_pair') typeBadgeClass = 'badge-green';

        const typeDisplay = p.type.replace('_pair', '').replace('_', ' ').toUpperCase();

        tr.innerHTML = `
            <td class="table-cell-key">${keyDisplay}</td>
            <td class="table-cell-value" title="${esc(p.value)}">${esc(p.value)}</td>
            <td><span class="badge ${typeBadgeClass}">${esc(typeDisplay)}</span></td>
            <td class="text-right" style="white-space: nowrap;">
                <button class="action-icon-btn toggle-comment-btn" data-index="${p.index}" style="color: ${p.commented ? 'var(--text-muted)' : 'var(--accent-color)'};" title="${p.commented ? 'Activate (Uncomment)' : 'Comment Out'}">
                    <i data-lucide="${p.commented ? 'toggle-left' : 'toggle-right'}"></i>
                </button>
                <button class="action-icon-btn edit-param-btn" data-index="${p.index}" style="margin-left: 0.25rem;" title="Edit Value">
                    <i data-lucide="edit-3"></i>
                </button>
            </td>
        `;
        
        tbody.appendChild(tr);
    });
    
    // Wire up edit buttons
    tbody.querySelectorAll('.edit-param-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const index = parseInt(btn.getAttribute('data-index'));
            openConfigEditorModal(index);
        });
    });
    
    // Wire up toggle comment buttons
    tbody.querySelectorAll('.toggle-comment-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const index = parseInt(btn.getAttribute('data-index'));
            const param = state.configParams.find(p => p.index === index);
            if (param) {
                param.commented = !param.commented;
                togglePairedParameterInState(param);
                renderConfigParameters();
                await autoCommitConfig(`Parameter '${param.key}' is now ${param.commented ? 'commented out' : 'active'}`);
            }
        });
    });
    
    lucide.createIcons();
}

function togglePairedParameterInState(param) {
    let dev = '';
    let ip = '';
    let isAgent = false;
    
    const keyLower = param.key.toLowerCase();
    if (keyLower.startsWith('wfa_control_agent_')) {
        dev = keyLower.replace('wfa_control_agent_', '');
        isAgent = true;
        const match = param.value.match(/ipaddr=([^,]+)/);
        if (match) ip = match[1].trim();
    } else if (keyLower.endsWith('_wireless_ip')) {
        dev = keyLower.replace('$', '').replace('_wireless_ip', '');
        isAgent = false;
        ip = param.value.trim();
    }
    
    if (!dev) return;
    
    // Partner keys can either start with $ or not
    const partnerKeysLower = isAgent ? [ `$${dev}_wireless_ip`.toLowerCase(), `${dev}_wireless_ip`.toLowerCase() ] : [ `wfa_control_agent_${dev}`.toLowerCase() ];
    
    // Find partner parameter using dual matching strategy:
    // 1. Proximity check first
    let partner = state.configParams.find(p => {
        const pKeyLower = p.key.toLowerCase();
        if (!partnerKeysLower.includes(pKeyLower)) return false;
        if (isAgent) {
            return p.index > param.index && p.index <= param.index + 3;
        } else {
            return p.index < param.index && p.index >= param.index - 3;
        }
    });
    
    // 2. IP matching fallback if proximity fails
    if (!partner && ip) {
        partner = state.configParams.find(p => {
            const pKeyLower = p.key.toLowerCase();
            if (!partnerKeysLower.includes(pKeyLower)) return false;
            if (isAgent) {
                return p.value.trim() === ip;
            } else {
                return p.value.includes(`ipaddr=${ip}`);
            }
        });
    }
    
    if (partner) {
        partner.commented = param.commented;
    }
    
    // If activating (uncommenting), disable all other entries of the same device
    if (!param.commented) {
        state.configParams.forEach(p => {
            if (p.index === param.index || (partner && p.index === partner.index)) {
                return; // skip ourselves
            }
            
            const pKeyLower = p.key.toLowerCase();
            // Check other control agents for the same device
            if (pKeyLower === `wfa_control_agent_${dev}`.toLowerCase()) {
                p.commented = true;
            }
            // Check other wireless IPs for the same device
            if (pKeyLower === `$${dev}_wireless_ip`.toLowerCase() || pKeyLower === `${dev}_wireless_ip`.toLowerCase()) {
                p.commented = true;
            }
        });
    }
}

function renderDeviceToggles() {
    const containerAp = document.getElementById('ap-toggles-container');
    const containerSta = document.getElementById('sta-toggles-container');
    
    containerAp.innerHTML = '';
    containerSta.innerHTML = '';
    
    const aps = state.devices.filter(d => d.name.includes('_ap'));
    const stas = state.devices.filter(d => d.name.includes('_sta'));
    
    if (aps.length === 0) containerAp.innerHTML = '<span class="text-muted">No AP platforms found.</span>';
    if (stas.length === 0) containerSta.innerHTML = '<span class="text-muted">No STA platforms found.</span>';
    
    const renderRow = (d, container) => {
        const row = document.createElement('div');
        row.className = 'device-toggle-row';
        const label = d.ip ? `${d.name} (${d.ip})` : d.name;
        row.innerHTML = `
            <span>${esc(label)}</span>
            <label class="switch-container">
                <input type="checkbox" class="device-switch" data-index="${d.index}" ${d.enabled ? 'checked' : ''}>
                <span class="switch-slider"></span>
            </label>
        `;
        container.appendChild(row);
        
        // Event listener
        row.querySelector('.device-switch').addEventListener('change', async (e) => {
            const checked = e.target.checked;
            const res = await apiFetch('/api/config/toggle-device', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    path: state.configPath,
                    index: d.index,
                    enabled: checked
                })
            });
            if (res && res.success) {
                showNotification(`${label} ${checked ? 'enabled' : 'disabled'} in config.`, 'green');
                await loadConfigDetails();
                updateTestExecutionChecklist(); // Update execution checkboxes since devices changed
            } else {
                e.target.checked = !checked; // revert
            }
        });
    };
    
    aps.forEach(d => renderRow(d, containerAp));
    stas.forEach(d => renderRow(d, containerSta));
}

async function runCheckAlive() {
    if (!state.configPath) return;
    
    const btn = document.getElementById('check-alive-btn');
    const container = document.getElementById('check-alive-list');
    
    // Set UI to checking state
    btn.disabled = true;
    btn.innerHTML = `<i data-lucide="loader-2" class="icon-spin" style="width: 14px; height: 14px;"></i>`;
    lucide.createIcons();
    
    // Update existing elements to "checking..."
    const badges = container.querySelectorAll('.badge');
    badges.forEach(badge => {
        badge.className = 'badge badge-checking';
        badge.innerText = 'CHECKING...';
    });
    
    try {
        const res = await apiFetch(`/api/config/check-alive?path=${encodeURIComponent(state.configPath)}`);
        
        if (res && res.results) {
            container.innerHTML = '';
            if (res.results.length === 0) {
                container.innerHTML = '<span class="text-muted">No active devices to check.</span>';
            } else {
                res.results.forEach(item => {
                    const row = document.createElement('div');
                    row.className = 'alive-item';
                    
                    const targetDisplay = item.port ? `${item.ip}:${item.port}` : item.ip;
                    const typeLabel = item.type.toUpperCase();
                    
                    const statusClass = item.status === 'online' ? 'badge-online' : 'badge-offline';
                    const statusText = item.status.toUpperCase();
                    
                    row.innerHTML = `
                        <div class="alive-info">
                            <span class="alive-name" title="${esc(item.key)}">${esc(item.key)}</span>
                            <span class="alive-target">${esc(targetDisplay)} (${esc(typeLabel)})</span>
                        </div>
                        <span class="badge ${statusClass}">${esc(statusText)}</span>
                    `;
                    container.appendChild(row);
                });
            }
        } else {
            container.innerHTML = '<span class="text-danger">Failed to check status.</span>';
        }
    } catch (e) {
        console.error("Error checking alive status:", e);
        container.innerHTML = '<span class="text-danger">Error checking status.</span>';
    } finally {
        btn.disabled = false;
        btn.innerHTML = `<i data-lucide="refresh-cw" style="width: 14px; height: 14px;"></i>`;
        lucide.createIcons();
    }
}

// Modal handling logic
function openModal(modalId) {
    document.getElementById('modal-backdrop').style.display = 'block';
    document.getElementById(modalId).style.display = 'flex';
}

function closeModal(modalId) {
    document.getElementById(modalId).style.display = 'none';
    // Keep the backdrop if another modal is still open (e.g. the log preview
    // opened on top of the history modal), otherwise hide it.
    const anyOpen = Array.from(document.querySelectorAll('.modal'))
        .some(m => m.style.display === 'flex');
    document.getElementById('modal-backdrop').style.display = anyOpen ? 'block' : 'none';
}

// Wire up close buttons
document.querySelectorAll('.modal-close, [data-modal]').forEach(el => {
    el.addEventListener('click', (e) => {
        e.preventDefault();
        const targetModal = el.getAttribute('data-modal') || el.closest('.modal').id;
        closeModal(targetModal);
    });
});

let currentEditingIndex = null;
let valueEditTarget = 'config';

function openConfigEditorModal(index) {
    currentEditingIndex = index;
    const param = state.configParams.find(p => p.index === index);
    if (!param) return;

    valueEditTarget = 'config';

    if (param.type === 'ip_port_pair') {
        // IP address and port fields
        let ip = '';
        let port = '';
        const ipMatch = param.value.match(/ipaddr=([^,]+)/);
        const portMatch = param.value.match(/port=(\d+)/);
        
        if (ipMatch) ip = ipMatch[1];
        if (portMatch) port = portMatch[1];
        
        document.getElementById('conn-ip-input').value = ip;
        document.getElementById('conn-port-input').value = port;
        
        openModal('edit-connection-modal');
    } else {
        // Plain text value field
        document.getElementById('edit-value-label').innerText = `Field: ${param.key}`;
        document.getElementById('edit-value-input').value = param.value;
        
        openModal('edit-value-modal');
    }
}

// Build the save payload for the currently loaded AllInitConfig.
function configSaveBody() {
    return JSON.stringify({
        path: state.configPath,
        parameters: state.configParams.map(p => ({
            index: p.index,
            value: p.value,
            commented: p.commented
        }))
    });
}

// Config Editor edits apply immediately: every Apply / toggle writes the whole
// parameter list back to AllInitConfig, so there is no separate commit step.
// There is no manual save button either — on failure the edit stays pending in
// memory and "Reload File" is the only way to resync.
async function autoCommitConfig(what) {
    if (!state.configPath) return false;

    const res = await apiFetch('/api/config/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: configSaveBody()
    });

    if (res && res.success) {
        showNotification(`${what} — saved to AllInitConfig.`, 'green');
        return true;
    }

    showNotification(`Failed to save AllInitConfig! ${what} is only in memory — use "Reload File" to discard it.`, 'red');
    return false;
}

// Same immediate-apply behaviour for the TMS Config table (TmsClient.conf).
async function autoCommitTmsConfig(what) {
    const res = await apiFetch('/api/tms-config/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            parameters: state.tmsParams.map(p => ({
                index: p.index,
                value: p.value
            }))
        })
    });

    if (res && res.success) {
        showNotification(`${what} — saved to TmsClient.conf.`, 'green');
        return true;
    }

    showNotification(`Failed to save TmsClient.conf! ${what} is only in memory — use "Reload TmsClient.conf" to discard it.`, 'red');
    return false;
}

// Save connection modal settings
document.getElementById('save-connection-btn').addEventListener('click', async () => {
    if (currentEditingIndex === null) return;

    const ip = document.getElementById('conn-ip-input').value.trim();
    const port = document.getElementById('conn-port-input').value.trim();

    if (!ip || !port) {
        showNotification('IP and Port cannot be empty!', 'orange');
        return;
    }

    const param = state.configParams.find(p => p.index === currentEditingIndex);
    if (!param) return;

    param.value = `ipaddr=${ip},port=${port}`;

    renderConfigParameters();
    closeModal('edit-connection-modal');
    await autoCommitConfig(`Parameter '${param.key}' updated`);
});

// Save value modal settings. The same modal serves both the Config Editor and
// the TMS Config table, so dispatch on whichever table opened it.
document.getElementById('save-value-btn').addEventListener('click', applyValueEdit);

async function applyValueEdit() {
    if (valueEditTarget === 'tms') {
        const param = state.tmsParams.find(p => p.index === currentEditingTmsIndex);
        if (!param) return;

        param.value = document.getElementById('edit-value-input').value;

        renderTmsTable();
        closeModal('edit-value-modal');
        await autoCommitTmsConfig(`Parameter '${param.key}' updated`);
        return;
    }

    if (currentEditingIndex === null) return;

    const param = state.configParams.find(p => p.index === currentEditingIndex);
    if (!param) return;

    param.value = document.getElementById('edit-value-input').value;

    renderConfigParameters();
    closeModal('edit-value-modal');
    await autoCommitConfig(`Parameter '${param.key}' updated`);
}

// Reload config
document.getElementById('reload-config-btn').addEventListener('click', async () => {
    await loadConfigDetails();
    showNotification('Configuration reloaded from file.', 'blue');
});

// View raw configuration modal
document.getElementById('check-alive-btn').addEventListener('click', () => {
    runCheckAlive();
});

document.getElementById('view-raw-config-btn').addEventListener('click', async () => {
    const res = await apiFetch(`/api/config?path=${encodeURIComponent(state.configPath)}`);
    if (res && !res.error) {
        // Fetch raw representation from backend or compose it ourselves
        // Let's call the view raw API endpoint if we add it, or compose it
        const rawRes = await apiFetch(`/api/logs/view?folder=.&file=${encodeURIComponent(state.configPath.split(/[\\/]/).pop())}`);
        if (typeof rawRes === 'string') {
            document.getElementById('raw-config-content').value = rawRes;
        } else {
            // Read from logs view endpoint returns file content directly. Wait, the endpoint was wfile.write of log content.
            // If it parsed as json (error), we compose from params:
            const composeText = state.configParams.map(p => {
                const commentPrefix = p.commented ? '# ' : '';
                if (p.type === 'define_kv_pair') return `${commentPrefix}define!${p.key}!${p.value}!\n`;
                return `${commentPrefix}${p.key}!${p.value}!\n`;
            }).join('');
            document.getElementById('raw-config-content').value = composeText;
        }
        openModal('raw-config-modal');
    }
});

// ==================== XML Loader & Specs ====================

async function loadXmlSpecs() {
    if (!state.configPath) return;
    
    const res = await apiFetch(`/api/xml-data?path=${encodeURIComponent(state.configPath)}`);
    if (res && !res.error) {
        state.xmlTestCases = res.testCases || [];
        state.xmlTestbeds = res.testbeds || [];
        state.xmlDetails = res.details || {};

        // Restore this config's saved selection/filters before rendering so the
        // checklist and testbed filters come back exactly as the user left them.
        restoreSelectionState();

        updateTestExecutionChecklist();
        renderXmlTestCaseList();
        renderAdvancedFilterTestbeds();

        // If the restored "FAIL/NT only" filter is on, scan once so it filters
        // by real latest statuses instead of treating everything as NT.
        if (state.overrideFailNtOnly) scanAnalyticsData(true);
    }
}

// ==================== Test Execution Tab Logic ====================

function updateTestExecutionChecklist() {
    const searchVal = document.getElementById('exec-search').value.toLowerCase();
    const activeRole = document.querySelector('.role-selector .role-btn.active').getAttribute('data-role');
    const container = document.getElementById('exec-checkbox-list');
    container.innerHTML = '';

    // Drop any selections that are no longer part of the loaded test suite, so
    // stale picks can't linger invisibly after the config / test-suite changes
    // (mirrors restoreSelectionState's validity rule).
    if (state.xmlTestCases && state.xmlTestCases.length) {
        const suite = new Set(state.xmlTestCases);
        state.selectedTests.forEach(tc => { if (!suite.has(tc)) state.selectedTests.delete(tc); });
    }

    // Parse ignore rules
    // Find disabled devices in configuration (disabled only if all of its IP configurations are commented out)
    const allDeviceNames = new Set(state.devices.map(d => d.name.replace('_ap', '').replace('_sta', '')));
    const activeDeviceNames = new Set(state.devices.filter(d => d.enabled).map(d => d.name.replace('_ap', '').replace('_sta', '')));
    const disabledDevices = new Set(Array.from(allDeviceNames).filter(name => !activeDeviceNames.has(name)));
    
    let count = 0;
    
    state.xmlTestCases.forEach(tc => {
        // Role filter: AP = '4.', STA = '5.'
        const suffix = tc.split('-').pop();
        const isAp = suffix.startsWith('4.');
        const isSta = suffix.startsWith('5.');
        
        if (activeRole === 'AP' && !isAp) return;
        if (activeRole === 'STA' && !isSta) return;
        
        // Search filter
        if (searchVal && !tc.toLowerCase().includes(searchVal)) return;
        
        // Excluded list
        if (state.exclusions.includes(tc)) return;
        
        // Check testbeds inclusion/exclusion
        const details = state.xmlDetails[tc] || {};
        const tbListStr = details['TB_LIST'] || '';
        const tbs = tbListStr.split(',').map(t => t.trim()).filter(Boolean);
        
        // Exclude if testcase uses any testbed associated with disabled devices
        const usesDisabledDevice = tbs.some(tb => disabledDevices.has(tb));
        if (usesDisabledDevice) return;
        
        // Override Ignored testbeds
        const usesIgnoredTestbed = tbs.some(tb => state.overrideExcludeTestbeds.has(tb));
        if (usesIgnoredTestbed) return;
        
        // Override Included testbeds (if include list is not empty, test must use at least one included testbed)
        if (state.overrideIncludeTestbeds.size > 0) {
            const usesIncludedTestbed = tbs.some(tb => state.overrideIncludeTestbeds.has(tb));
            if (!usesIncludedTestbed) return;
        }
        
        // Override FAIL/NT cases only
        if (state.overrideFailNtOnly) {
            // Check latest status of this case
            const latestStatus = getTestCaseLatestStatus(tc);
            if (latestStatus === 'PASS') return;
        }
        
        count++;
        
        const row = document.createElement('div');
        row.className = 'checkbox-item-row';
        
        const isChecked = state.selectedTests.has(tc) ? 'checked' : '';
        
        row.innerHTML = `
            <label class="checkbox-container">
                <input type="checkbox" class="test-checkbox" data-test="${esc(tc)}" ${isChecked}>
                <span class="checkmark"></span>
                <span class="checkbox-item-label">${esc(tc)}</span>
            </label>
        `;
        container.appendChild(row);
        
        // Handle checkbox change
        row.querySelector('.test-checkbox').addEventListener('change', (e) => {
            if (e.target.checked) {
                state.selectedTests.add(tc);
            } else {
                state.selectedTests.delete(tc);
            }
            updateExecStats();
        });
    });
    
    document.getElementById('exec-suite-title').innerText = `Test Suite Selection (${count} Visible)`;
    
    if (count === 0) {
        container.innerHTML = '<div class="text-muted text-center py-5">No test cases match active filters.</div>';
    }
    
    updateExecStats(false);
}

function getTestCaseLatestStatus(tc) {
    // Latest status is populated by scanAnalyticsData() from /api/results.
    // Falls back to 'NT' when a case hasn't been scanned yet.
    return (state.latestStatusMap && state.latestStatusMap[tc]) || 'NT';
}

function resetExecStats() {
    state.execStats.pass = 0;
    state.execStats.fail = 0;
    document.getElementById('exec-stat-pass').innerText = 0;
    document.getElementById('exec-stat-fail').innerText = 0;
    
    document.getElementById('exec-progress-bar').style.width = '0%';
    document.getElementById('exec-progress-text').innerText = '0%';
    document.getElementById('exec-progress-bar').style.backgroundColor = 'var(--accent-color)';
}

function updateExecStats(resetResults = true) {
    state.execStats.total = state.selectedTests.size;
    document.getElementById('exec-stat-total').innerText = state.execStats.total;

    if (resetResults) {
        resetExecStats();
    }

    // Enable run button if any test selected
    document.getElementById('start-testing-btn').disabled = state.selectedTests.size === 0;

    // Persist the selection/filters on every change so a page reload restores them.
    saveSelectionState();
}

// ---- Date-filter persistence ----
//
// Each tab's "since" date is remembered the moment it changes, so a filter
// survives a reload without the user having to press Scan / Build / Refresh.
// Writes are debounced because a date picker can fire change repeatedly while
// the user steps through months/weeks, with a flush on page hide so a pending
// write is never lost when the tab closes immediately after an edit.
const DATE_FILTER_INPUTS = {
    'log-date-filter': 'log_filter_date',
    'analytics-date-input': 'result_filter_date',
    'compare-date-input': 'compare_filter_date'
};

const dateSaveTimers = {};
const dateSavedValues = {};

function dateFilterPayload(inputId) {
    const key = DATE_FILTER_INPUTS[inputId];
    const el = document.getElementById(inputId);
    if (!key || !el) return null;
    return { key, value: el.value, payload: JSON.stringify({ settings: { [key]: el.value } }) };
}

async function flushDateFilter(inputId) {
    const req = dateFilterPayload(inputId);
    if (!req) return;

    dateSavedValues[inputId] = req.value;
    await apiFetch('/api/settings/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: req.payload
    });
}

function saveDateFilter(inputId) {
    if (!DATE_FILTER_INPUTS[inputId]) return;

    clearTimeout(dateSaveTimers[inputId]);
    dateSaveTimers[inputId] = setTimeout(() => {
        dateSaveTimers[inputId] = null;
        flushDateFilter(inputId);
    }, 400);
}

Object.keys(DATE_FILTER_INPUTS).forEach(inputId => {
    const el = document.getElementById(inputId);
    if (el) el.addEventListener('change', () => saveDateFilter(inputId));
});

// A debounced write would be dropped when the tab closes right after a change,
// so flush pending dates with sendBeacon (built to outlive the page) rather
// than fetch, which the browser may cancel mid-unload.
window.addEventListener('pagehide', () => {
    Object.keys(DATE_FILTER_INPUTS).forEach(inputId => {
        const req = dateFilterPayload(inputId);
        if (!req) return;

        const pending = dateSaveTimers[inputId] && req.value !== dateSavedValues[inputId];
        if (!pending) return;

        clearTimeout(dateSaveTimers[inputId]);
        dateSaveTimers[inputId] = null;

        const blob = new Blob([req.payload], { type: 'application/json' });
        if (!navigator.sendBeacon('/api/settings/save', blob)) {
            flushDateFilter(inputId);
        }
    });
});

// ---- Selection & filter persistence (per config path) ----

function selectionStorageKey() {
    return `wts_sel::${state.configPath || 'default'}`;
}

function saveSelectionState() {
    if (!state.configPath) return;
    const roleBtn = document.querySelector('#exec-role-selector .role-btn.active');
    const data = {
        tests: Array.from(state.selectedTests),
        role: roleBtn ? roleBtn.getAttribute('data-role') : 'All',
        failNtOnly: state.overrideFailNtOnly,
        includeTb: Array.from(state.overrideIncludeTestbeds),
        excludeTb: Array.from(state.overrideExcludeTestbeds)
    };
    try {
        localStorage.setItem(selectionStorageKey(), JSON.stringify(data));
    } catch (e) {
        console.debug('Failed to persist selection state:', e);
    }
}

function restoreSelectionState() {
    let data = null;
    try {
        data = JSON.parse(localStorage.getItem(selectionStorageKey()));
    } catch (e) {
        data = null;
    }

    // Always start from a clean slate so a previous config's selection never
    // leaks across a config switch, then overlay any saved state.
    state.selectedTests = new Set();
    state.overrideFailNtOnly = false;
    state.overrideIncludeTestbeds = new Set();
    state.overrideExcludeTestbeds = new Set();
    let role = 'All';

    if (data) {
        // Restore selected tests, dropping any no longer present in the specs.
        const valid = new Set(state.xmlTestCases);
        state.selectedTests = new Set((data.tests || []).filter(t => valid.has(t)));
        state.overrideFailNtOnly = !!data.failNtOnly;
        state.overrideIncludeTestbeds = new Set(data.includeTb || []);
        state.overrideExcludeTestbeds = new Set(data.excludeTb || []);
        role = data.role || 'All';
    }

    const notpass = document.getElementById('exec-notpass-only');
    if (notpass) notpass.checked = state.overrideFailNtOnly;

    document.querySelectorAll('#exec-role-selector .role-btn').forEach(b => {
        b.classList.toggle('active', b.getAttribute('data-role') === role);
    });
}

// Test role selector click
document.querySelectorAll('.role-selector .role-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
        const parent = btn.closest('.role-selector');
        parent.querySelectorAll('.role-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        
        if (parent.id === 'xml-role-selector') {
            renderXmlTestCaseList();
        } else if (parent.id === 'analytics-role-selector') {
            // Handled on scan click
        } else if (parent.id === 'compare-role-selector') {
            // Rebuild the matrix if one has already been built.
            if (state.compareResults) buildVendorMatrix();
        } else {
            updateTestExecutionChecklist();
        }
    });
});

// Search input keyup
document.getElementById('exec-search').addEventListener('input', () => {
    updateTestExecutionChecklist();
});
document.getElementById('config-search').addEventListener('input', () => {
    renderConfigParameters();
});
document.getElementById('xml-search').addEventListener('input', () => {
    renderXmlTestCaseList();
});

// Select All / Clear Selection
document.getElementById('exec-select-all').addEventListener('click', () => {
    document.querySelectorAll('#exec-checkbox-list .test-checkbox').forEach(cb => {
        cb.checked = true;
        state.selectedTests.add(cb.getAttribute('data-test'));
    });
    updateExecStats();
});
document.getElementById('exec-clear-all').addEventListener('click', () => {
    // Clear the ENTIRE selection, not just the visible checkboxes. Items hidden
    // by the current role / filters / device settings (e.g. ch4 cases left over
    // after switching to ch5) would otherwise linger invisibly and could never
    // be unchecked or cleared.
    state.selectedTests.clear();
    document.querySelectorAll('#exec-checkbox-list .test-checkbox').forEach(cb => {
        cb.checked = false;
    });
    updateExecStats();
});

// Advanced Overrides Modal opening
document.getElementById('exec-adv-btn').addEventListener('click', () => {
    openModal('adv-filter-modal');
});

// Exclusions Modal opening
document.getElementById('exec-exclusions-btn').addEventListener('click', () => {
    renderExclusionsModalCheckboxes();
    openModal('exclusions-modal');
});

function renderAdvancedFilterTestbeds() {
    const listInc = document.getElementById('adv-include-testbeds-list');
    const listExc = document.getElementById('adv-exclude-testbeds-list');
    
    listInc.innerHTML = '';
    listExc.innerHTML = '';
    
    // Find disabled devices in configuration (disabled only if all of its IP configurations are commented out)
    const allDeviceNames = new Set(state.devices.map(d => d.name.replace('_ap', '').replace('_sta', '')));
    const activeDeviceNames = new Set(state.devices.filter(d => d.enabled).map(d => d.name.replace('_ap', '').replace('_sta', '')));
    const disabledDevices = new Set(Array.from(allDeviceNames).filter(name => !activeDeviceNames.has(name)));
    
    state.xmlTestbeds.forEach(tb => {
        const isDeviceOff = disabledDevices.has(tb);
        const deviceSuffix = isDeviceOff ? ' (OFF)' : '';
        
        // Include List Checkbox
        const rowInc = document.createElement('div');
        rowInc.className = 'checkbox-item-row px-2';
        rowInc.innerHTML = `
            <label class="checkbox-container">
                <input type="checkbox" class="tb-include-switch" data-tb="${esc(tb)}" ${isDeviceOff ? 'disabled' : ''}>
                <span class="checkmark"></span>
                <span>${esc(tb)}${deviceSuffix}</span>
            </label>
        `;
        listInc.appendChild(rowInc);
        
        rowInc.querySelector('.tb-include-switch').addEventListener('change', (e) => {
            if (e.target.checked) state.overrideIncludeTestbeds.add(tb);
            else state.overrideIncludeTestbeds.delete(tb);
            updateTestExecutionChecklist();
        });
        
        // Exclude List Checkbox
        const rowExc = document.createElement('div');
        rowExc.className = 'checkbox-item-row px-2';
        const isChecked = state.overrideExcludeTestbeds.has(tb) || isDeviceOff ? 'checked' : '';
        rowExc.innerHTML = `
            <label class="checkbox-container">
                <input type="checkbox" class="tb-exclude-switch" data-tb="${esc(tb)}" ${isDeviceOff ? 'disabled' : ''} ${isChecked}>
                <span class="checkmark"></span>
                <span>${esc(tb)}${deviceSuffix}</span>
            </label>
        `;
        listExc.appendChild(rowExc);
        
        rowExc.querySelector('.tb-exclude-switch').addEventListener('change', (e) => {
            if (e.target.checked) state.overrideExcludeTestbeds.add(tb);
            else state.overrideExcludeTestbeds.delete(tb);
            updateTestExecutionChecklist();
        });
    });
}

document.getElementById('exec-notpass-only').addEventListener('change', (e) => {
    state.overrideFailNtOnly = e.target.checked;
    // When enabling, scan results first so latest statuses are current; the
    // scan then refreshes the checklist itself. Otherwise just re-render.
    if (e.target.checked && state.configPath) {
        scanAnalyticsData(true);
    } else {
        updateTestExecutionChecklist();
    }
});

// ==================== Exclusions Registry Logic ====================

async function loadExclusionsRegistry() {
    const res = await apiFetch('/api/exclude');
    if (res && !res.error) {
        state.exclusions = res.exclusions || [];
    }
}

function renderExclusionsModalCheckboxes() {
    const container = document.getElementById('exclusions-checkbox-list');
    container.innerHTML = '';
    
    state.xmlTestCases.forEach(tc => {
        const row = document.createElement('div');
        row.className = 'checkbox-item-row';
        
        const isChecked = state.exclusions.includes(tc) ? 'checked' : '';
        
        row.innerHTML = `
            <label class="checkbox-container">
                <input type="checkbox" class="ex-registry-checkbox" data-test="${esc(tc)}" ${isChecked}>
                <span class="checkmark"></span>
                <span>${esc(tc)}</span>
            </label>
        `;
        container.appendChild(row);
    });
    
    // Select All
    document.getElementById('ex-select-all-btn').onclick = () => {
        container.querySelectorAll('.ex-registry-checkbox').forEach(cb => cb.checked = true);
    };
    // Clear All
    document.getElementById('ex-clear-all-btn').onclick = () => {
        container.querySelectorAll('.ex-registry-checkbox').forEach(cb => cb.checked = false);
    };
}

// Save Exclusions
document.getElementById('ex-save-btn').addEventListener('click', async () => {
    const list = [];
    document.querySelectorAll('#exclusions-checkbox-list .ex-registry-checkbox').forEach(cb => {
        if (cb.checked) {
            list.push(cb.getAttribute('data-test'));
        }
    });
    
    const res = await apiFetch('/api/exclude/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ exclusions: list })
    });
    
    if (res && res.success) {
        state.exclusions = list;
        showNotification('Exclusion list registry saved successfully.', 'green');
        closeModal('exclusions-modal');
        updateTestExecutionChecklist(); // Reload visible list
    }
});

// Export exclusions list as JSON
document.getElementById('ex-export-btn').addEventListener('click', () => {
    const list = [];
    document.querySelectorAll('#exclusions-checkbox-list .ex-registry-checkbox').forEach(cb => {
        if (cb.checked) list.push(cb.getAttribute('data-test'));
    });
    
    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(list, null, 4));
    const dlAnchorElem = document.createElement('a');
    dlAnchorElem.setAttribute("href",     dataStr     );
    dlAnchorElem.setAttribute("download", "wts_not_support.json");
    dlAnchorElem.click();
});

// Import exclusions list JSON file
document.getElementById('ex-import-btn').addEventListener('click', () => {
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.json';
    fileInput.onchange = (e) => {
        const file = e.target.files[0];
        if (!file) return;
        
        const reader = new FileReader();
        reader.onload = (evt) => {
            try {
                const list = JSON.parse(evt.target.result);
                if (Array.isArray(list)) {
                    document.querySelectorAll('#exclusions-checkbox-list .ex-registry-checkbox').forEach(cb => {
                        const tc = cb.getAttribute('data-test');
                        cb.checked = list.includes(tc);
                    });
                    showNotification('Imported exclusions successfully. Click Save to apply.', 'blue');
                } else {
                    showNotification('Invalid JSON file format!', 'red');
                }
            } catch (err) {
                showNotification('Error parsing exclusions file!', 'red');
            }
        };
        reader.readAsText(file);
    };
    fileInput.click();
});

// ==================== Test Runner Subprocess Logic ====================

let testRunEventSource = null;

// ---- Terminal (xterm.js) ----
//
// The runner emits real VT output: WTS draws its parallel device-configuration
// progress with carriage returns and cursor-up escapes, so the console has to
// be a terminal emulator, not a list of <div>s. xterm.js is vendored under
// web/vendor; if it failed to load we fall back to a plain scrolling log so a
// run is still followable (without the animated bars).

function initTerminal() {
    if (terminal.ready) return true;
    const host = document.getElementById('terminal-output');
    if (!host || typeof Terminal === 'undefined') {
        document.getElementById('terminal-fallback').style.display = '';
        return false;
    }

    const term = new Terminal({
        // A PTY turns bare \n into \r\n, but the no-PTY fallback emits \n only;
        // convertEol makes both render a line at a time without changing how
        // the \r-only progress frames behave.
        convertEol: true,
        cursorBlink: false,
        disableStdin: true,     // released by setTerminalInputEnabled() during a run
        scrollback: 20000,      // long batches: keep plenty of history
        fontSize: 12.5,
        fontFamily: getComputedStyle(document.body).getPropertyValue('--font-mono').trim() || 'monospace',
        theme: TERMINAL_THEME,
        // WTS's bars assume a wide window; the fit addon keeps the column count
        // in step with the card so a redraw does not wrap mid-line.
        allowProposedApi: true
    });
    const fitAddon = new FitAddon.FitAddon();
    term.loadAddon(fitAddon);
    term.open(host);
    terminal.term = term;
    terminal.fitAddon = fitAddon;
    terminal.ready = true;

    // Size to the card, and follow container resizes (window, tab switch, devtools).
    fitTerminal();
    if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(() => fitTerminal());
        ro.observe(host);
        terminal.observer = ro;
    }
    window.addEventListener('resize', fitTerminal);

    // Keystrokes belong to the runner only while it is running; otherwise xterm
    // leaves the event to the page (shortcuts, selection) as it did before.
    term.attachCustomKeyEventHandler(() => terminal.inputEnabled);
    term.onData(data => queueTerminalInput(data));
    return true;
}

// WTS has cases that block on a prompt, and the console is the only channel back
// into the process. Keys are batched rather than POSTed one at a time: a paste
// or a fast typist would otherwise open a request per character.
function setTerminalInputEnabled(enabled) {
    terminal.inputEnabled = !!enabled && terminal.ready;
    const hint = document.getElementById('terminal-input-hint');
    if (hint) hint.classList.toggle('visible', terminal.inputEnabled);
    if (!terminal.ready) return;

    terminal.term.options.disableStdin = !terminal.inputEnabled;
    terminal.term.options.cursorBlink = terminal.inputEnabled;
    // Take the keyboard when input opens: a prompt is usually answered while the
    // run is still starting, and needing a click first reads as "typing is dead".
    if (terminal.inputEnabled) terminal.term.focus();
}

function queueTerminalInput(data) {
    if (!terminal.inputEnabled || !data) return;
    terminal.inputQueue += data;
    if (terminal.inputTimer) return;
    terminal.inputTimer = setTimeout(flushTerminalInput, 25);
}

async function flushTerminalInput() {
    terminal.inputTimer = null;
    const data = terminal.inputQueue;
    terminal.inputQueue = '';
    if (!data) return;

    const res = await apiFetch('/api/run/input', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: data })
    });
    if (res && res.error) {
        // The run ended between the keystroke and the request, or the write
        // failed: stop offering input instead of retrying for every key.
        showNotification(`Console input not delivered: ${res.error}`, 'orange');
        setTerminalInputEnabled(false);
    }
}

function fitTerminal() {
    if (!terminal.ready) return;
    // The tab is hidden while not active -> keep the last good size so a
    // re-fit when the user returns does not collapse the buffer.
    const host = document.getElementById('terminal-output');
    if (!host || !host.offsetParent) return;
    try {
        terminal.fitAddon.fit();
        // Redraw what is already on screen so cursor-positioned content lines up
        // with the new column count.
        terminal.term.refresh(0, terminal.term.rows - 1);
    } catch (e) {
        // fit() throws when the element has zero size; ignore and retry later.
    }
}

// Write raw VT output. `data` is exactly what the server read from the PTY.
function writeTerminal(data) {
    if (!data) return;
    if (terminal.ready) {
        terminal.term.write(data);
    } else {
        const fb = document.getElementById('terminal-fallback');
        if (fb) {
            fb.textContent += stripAnsiClient(data);
            fb.scrollTop = fb.scrollHeight;
        }
    }
}

// Mirror the server's plain-text view in the browser (used by Copy). Chunks
// arrive on line boundaries, but a redraw chunk can hold several \r-separated
// updates, so split them out here too.
function trackTerminalText(text) {
    if (!text) return;
    // stripAnsiClient() already folded CRs into newlines.
    const lines = stripAnsiClient(text).split('\n');
    // A trailing newline yields an empty tail; drop it unless it is meaningful.
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    lines.forEach(l => terminal.textLines.push(l));
    if (terminal.textLines.length > 20000) {
        terminal.textLines.splice(0, terminal.textLines.length - 20000);
    }
}

// Mirrors strip_ansi() on the server. The CR folding matters: a PTY applies
// ONLCR, so the runner's own CRLF arrives as CR CR LF, and simply turning every
// CR into a newline would make every normal line end look like a blank line.
function stripAnsiClient(s) {
    return String(s)
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
        .replace(/\x1b[@-Z\\-_]/g, '')
        .replace(/\r+\n/g, '\n')
        .replace(/\r+/g, '\n');
}

// Print a line of our own (system notices) in a distinguishable style.
function terminalNotice(text) {
    if (!text) return;
    writeTerminal(`\r\n\x1b[1;36m${text}\x1b[0m\r\n`);
}

function clearTerminal() {
    terminal.textLines = [];
    terminal.nextIndex = 0;
    if (terminal.ready) {
        // Clearing scrollback as well as the viewport; plain reset() would leave
        // the old buffer reachable by scrolling up.
        terminal.term.reset();
        terminal.term.clear();
    }
    const fb = document.getElementById('terminal-fallback');
    if (fb) fb.textContent = '';
}

function terminalPlainText() {
    return terminal.textLines.join('\n');
}

document.getElementById('start-testing-btn').addEventListener('click', async () => {
    const tests = Array.from(state.selectedTests);
    if (tests.length === 0) return;
    
    // Prompt confirmation
    if (!confirm(`Start batch run of ${tests.length} tests?`)) {
        return;
    }
    
    // Reset Stats
    state.execStats.pass = 0;
    state.execStats.fail = 0;
    document.getElementById('exec-stat-pass').innerText = 0;
    document.getElementById('exec-stat-fail').innerText = 0;
    
    // Set progress bar
    document.getElementById('exec-progress-bar').style.width = '0%';
    document.getElementById('exec-progress-text').innerText = '0%';
    document.getElementById('exec-progress-bar').style.backgroundColor = 'var(--accent-color)';
    
    // Disable elements
    document.getElementById('start-testing-btn').disabled = true;
    document.getElementById('stop-testing-btn').disabled = false;
    document.getElementById('exec-checkbox-list').querySelectorAll('input').forEach(i => i.disabled = true);
    
    // Clear terminal log view
    clearTerminal();
    terminalNotice('[System] Initiating testing process...');

    // Call trigger endpoint
    const res = await apiFetch('/api/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            configPath: state.configPath,
            tests: tests
        })
    });
    
    if (res && res.success) {
        // Initialize live per-case progress and switch to the Progress view.
        state.runOrder = tests.slice();
        state.runStatusMap = {};
        state.runStatusRaw = {};
        state.runSeq++;
        state.execRunning = true;
        setTerminalInputEnabled(true);
        renderLiveProgress();
        setExecView('progress');

        // Start streaming output
        startConsoleOutputSSE();
    } else {
        writeTerminal(`\r\n\x1b[1;31m[Error] ${res.error || 'Failed to start subprocess'}\x1b[0m\r\n`);
        document.getElementById('start-testing-btn').disabled = false;
        document.getElementById('stop-testing-btn').disabled = true;
        document.getElementById('exec-checkbox-list').querySelectorAll('input').forEach(i => i.disabled = false);
    }
});

function startConsoleOutputSSE() {
    if (testRunEventSource) {
        testRunEventSource.close();
    }

    testRunEventSource = new EventSource(`${API_BASE}/api/run/stream`);

    testRunEventSource.onmessage = (event) => {
        // Raw VT output from the PTY; hand it straight to the emulator.
        const payload = JSON.parse(event.data);
        let data = payload;
        if (payload && typeof payload === 'object') {
            // The stream replays from the start of the run, so a reconnect
            // would duplicate everything. Skip chunks we have already seen.
            if (typeof payload.index === 'number' && payload.index < terminal.nextIndex) return;
            if (typeof payload.index === 'number') terminal.nextIndex = payload.index + 1;
            data = payload.data;
        }
        writeTerminal(data);

        // Keep a plain-text mirror in step: the emulator owns the raw VT, but
        // Copy and the PASS/FAIL scans need the readable text (each progress
        // redraw on its own line, same rule the server uses for /api/run/output-text).
        if (data) {
            trackTerminalText(data);
            stripAnsiClient(data).split(/\r\n|\r|\n/).forEach(noteRunnerLine);
        }
    };
    
    testRunEventSource.addEventListener('finished', (event) => {
        terminalNotice('--- FINISHED ---');
        testRunEventSource.close();
        testRunEventSource = null;
        
        // Re-enable actions
        document.getElementById('start-testing-btn').disabled = false;
        document.getElementById('stop-testing-btn').disabled = true;
        document.getElementById('exec-checkbox-list').querySelectorAll('input').forEach(i => i.disabled = false);

        // Run finished: refresh final per-case statuses (no more "running").
        state.execRunning = false;
        setTerminalInputEnabled(false);
        renderLiveProgress();
        scanAnalyticsData(true); // silent scan
        refreshRunResults();
    });
    
    testRunEventSource.onerror = (err) => {
        console.error('SSE Stream Error:', err);
        // Do not display error since EventSource automatically tries to reconnect,
        // unless the stream ended.
    };
}

// Monotonic scan id: only the newest /api/results response may write state, so
// an older response landing late cannot repaint finished cases as pending.
let execScanSeq = 0;

async function syncExecStatsFromLogs({ quiet = false } = {}) {
    if (!state.configPath || state.selectedTests.size === 0) return { ok: true, complete: true };

    const seq = ++execScanSeq;
    // Use All: results are filtered by the selected set below, and a run may
    // mix AP and STA cases regardless of the analytics role selector.
    const url = `/api/results?role=All&currentRunOnly=true&path=${encodeURIComponent(state.configPath)}`;

    const res = await apiFetch(url, { quiet });
    if (seq !== execScanSeq) return { ok: true, superseded: true };
    if (!res || res.error || !res.results) {
        return { ok: false, error: (res && res.error) || 'malformed /api/results response' };
    }

    const selectedSet = state.selectedTests;
    let passCount = 0;
    let failCount = 0;

    // Per-case status for this run, used by the live progress view.
    const map = {};
    const raw = {};
    res.results.forEach(item => {
        if (!selectedSet.has(item.case)) return;
        // A case on the exclusions list reports "Not Support" even after it was
        // run; currentRunOnly scopes history to this run's folders, so fall back
        // to the latest recorded verdict.
        const latest = item.history && item.history[0];
        let verdict = (item.status === 'PASS' || item.status === 'FAIL') ? item.status : null;
        if (!verdict && latest && (latest.result === 'PASS' || latest.result === 'FAIL')) {
            verdict = latest.result;
        }
        raw[item.case] = verdict || item.status;
        if (verdict) {
            map[item.case] = {
                status: verdict,
                logFolder: item.logFolder || (latest && latest.folder) || ''
            };
            if (verdict === 'PASS') passCount++;
            else failCount++;
        }
    });
    state.runStatusMap = map;
    state.runStatusRaw = raw;

    state.execStats.pass = passCount;
    state.execStats.fail = failCount;

    document.getElementById('exec-stat-pass').innerText = passCount;
    document.getElementById('exec-stat-fail').innerText = failCount;
    updateProgressMetrics();
    renderLiveProgress();
    return { ok: true, complete: Object.keys(map).length >= selectedSet.size };
}

// The result files can trail the runner's exit, and a remote link can drop the
// odd request, so keep re-scanning until every case has a verdict.
async function refreshRunResults() {
    const runSeq = state.runSeq;
    const delays = [0, 1500, 4000, 8000];
    let lastError = null;

    for (const delay of delays) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        if (state.runSeq !== runSeq || state.execRunning) return;

        const out = await syncExecStatsFromLogs({ quiet: true });
        if (state.runSeq !== runSeq || state.execRunning) return;
        if (out.superseded) return;
        lastError = out.ok ? null : out.error;
        if (out.ok && out.complete) return;
    }

    if (lastError) {
        showNotification(`Result scan failed: ${lastError}`, 'red');
        terminalNotice(`[System] Result scan failed: ${lastError}`);
        return;
    }
    const raw = state.runStatusRaw || {};
    const missing = (state.runOrder.length ? state.runOrder : Array.from(state.selectedTests))
        .filter(tc => !state.runStatusMap[tc]);
    if (missing.length) {
        terminalNotice(`[System] No PASS/FAIL recorded for: ${missing.map(tc => `${tc} (${raw[tc] || 'no record'})`).join(', ')}`);
    }
}

// ---- Live per-test-case progress (Execution tab) ----

function setExecView(view) {
    const list = document.getElementById('exec-checkbox-list');
    const prog = document.getElementById('exec-live-progress');
    const toggle = document.getElementById('exec-view-toggle');
    const showProg = view === 'progress';
    if (list) list.style.display = showProg ? 'none' : '';
    if (prog) prog.style.display = showProg ? '' : 'none';
    if (toggle) {
        toggle.querySelectorAll('.view-btn').forEach(b =>
            b.classList.toggle('active', b.getAttribute('data-view') === view));
    }
}

function renderLiveProgress() {
    const container = document.getElementById('exec-live-progress');
    if (!container) return;

    const order = (state.runOrder && state.runOrder.length)
        ? state.runOrder
        : Array.from(state.selectedTests);
    const statusMap = state.runStatusMap || {};

    if (order.length === 0) {
        container.innerHTML = '<div class="text-muted text-center py-5">No active run.</div>';
        return;
    }

    // While running, the first not-yet-completed case (in run order) is the
    // one currently executing (WTS runs the group sequentially).
    let runningCase = null;
    if (state.execRunning) {
        runningCase = order.find(tc => !statusMap[tc]) || null;
    }

    container.innerHTML = '';
    order.forEach(tc => {
        const st = statusMap[tc];
        let cls, label, icon;
        if (st && st.status === 'PASS') { cls = 'pass'; label = 'PASS'; icon = 'check'; }
        else if (st && st.status === 'FAIL') { cls = 'fail'; label = 'FAIL'; icon = 'x'; }
        else if (tc === runningCase) { cls = 'running'; label = 'RUNNING'; icon = 'loader-2'; }
        else { cls = 'pending'; label = 'PENDING'; icon = 'clock'; }

        const row = document.createElement('div');
        row.className = `progress-item ${cls}`;
        row.innerHTML = `
            <span class="progress-item-name">${esc(tc)}</span>
            <span class="progress-badge ${cls}">
                <i data-lucide="${icon}" class="${cls === 'running' ? 'icon-spin' : ''}" style="width:12px;height:12px;"></i>
                <span>${label}</span>
            </span>
        `;
        if (st && st.logFolder) {
            row.classList.add('clickable');
            row.title = 'Open log';
            row.addEventListener('click', () => openLogForResult(tc, st.logFolder));
        }
        container.appendChild(row);
    });
    lucide.createIcons();
}

// View toggle buttons (Selection / Progress)
document.querySelectorAll('#exec-view-toggle .view-btn').forEach(btn => {
    btn.addEventListener('click', () => setExecView(btn.getAttribute('data-view')));
});

// Scan one plain-text line for the markers that mean "a test case just
// finished", and refresh the live counters. Kept separate from the terminal
// rendering: the emulator shows raw VT, this only inspects the text mirror.
const PASS_RESULT_RE = /final test result\s*--->\s*pass/i;
const FAIL_RESULT_RE = /final test result\s*--->\s*fail/i;

function noteRunnerLine(line) {
    if (!line) return;
    if (PASS_RESULT_RE.test(line)
        || FAIL_RESULT_RE.test(line)
        || line.includes('Update Finished..')
        || line.includes('Stopping FTP server')) {
        syncExecStatsFromLogs({ quiet: true });
    }
}

function updateProgressMetrics() {
    const total = state.execStats.total;
    const completed = state.execStats.pass + state.execStats.fail;
    
    if (total === 0) return;
    
    const percentage = Math.min(100, Math.round((completed / total) * 100));
    
    document.getElementById('exec-progress-bar').style.width = `${percentage}%`;
    document.getElementById('exec-progress-text').innerText = `${percentage}%`;
    
    if (state.execStats.fail > 0) {
        // Red glow or color shift for failed runs
        document.getElementById('exec-progress-bar').style.backgroundColor = 'var(--status-fail)';
    } else {
        document.getElementById('exec-progress-bar').style.backgroundColor = 'var(--accent-color)';
    }
}

// Abort Tests Execution
document.getElementById('stop-testing-btn').addEventListener('click', async () => {
    const res = await apiFetch('/api/stop', { method: 'POST' });
    if (res && res.success) {
        writeTerminal('\r\n\x1b[1;31m[System] ABORT REQUEST SENT.\x1b[0m\r\n');
    }
});

// Clear/Copy Terminal Output
document.getElementById('clear-terminal-btn').addEventListener('click', () => {
    clearTerminal();
});

document.getElementById('copy-terminal-btn').addEventListener('click', () => {
    // Prefer the browser mirror, but fall back to the server's plain-text view:
    // after a page refresh the terminal only has what the replay stream sent.
    let text = terminalPlainText();
    if (!text.trim()) {
        apiFetch('/api/run/output-text').then(res => {
            const lines = (res && res.lines) || [];
            copyToClipboard(lines.join('\n'));
        });
        return;
    }
    copyToClipboard(text);
});

function copyToClipboard(text) {
    navigator.clipboard.writeText(text).then(() => {
        showNotification('Console logs copied to clipboard.', 'green');
    }).catch(err => {
        showNotification('Failed to copy clipboard.', 'red');
    });
}

// ==================== Analytics Tab Logic ====================

// Click Scan
document.getElementById('scan-results-btn').addEventListener('click', () => {
    scanAnalyticsData();
});

async function scanAnalyticsData(silent = false) {
    if (!state.configPath) {
        showNotification('Please load an AllInitConfig first.', 'orange');
        return;
    }
    
    const role = document.querySelector('#analytics-role-selector .role-btn.active').getAttribute('data-role');
    const startDate = document.getElementById('analytics-date-input').value;
    
    // Store in session settings
    await apiFetch('/api/status', {
        method: 'GET' // wait, saving session is triggered by server during api/results call
    });
    
    const url = `/api/results?role=${role}&startDate=${startDate}&path=${encodeURIComponent(state.configPath)}`;
    
    if (!silent) showNotification('Scanning results in log folders...', 'blue');
    
    const res = await apiFetch(url);
    if (res && !res.error) {
        const results = res.results || [];
        renderAnalyticsTable(results);

        // Cache latest status per test case so the execution-tab
        // "FAIL/NT only" filter (getTestCaseLatestStatus) actually works.
        const map = {};
        results.forEach(r => { map[r.case] = r.status; });
        state.latestStatusMap = map;

        // Refresh the execution checklist if it depends on these statuses.
        if (state.overrideFailNtOnly) updateTestExecutionChecklist();

        if (!silent) showNotification('Scan completed.', 'green');
    }
}

function renderAnalyticsTable(results) {
    const hideNt = document.getElementById('hide-nt-checkbox').checked;
    const hideNs = document.getElementById('hide-excluded-checkbox').checked;
    const tbody = document.getElementById('analytics-table-body');
    tbody.innerHTML = '';
    
    let passCount = 0;
    let failCount = 0;
    let ntCount = 0;
    let nsCount = 0;
    let totalVisible = 0;

    // Remember the currently visible rows so CSV export can use the data
    // directly (including vendor/reason) rather than scraping the DOM.
    state.analyticsVisible = [];

    results.forEach(item => {
        // Counts
        if (item.status === 'PASS') passCount++;
        else if (item.status === 'FAIL') failCount++;
        else if (item.status === 'NT') ntCount++;
        else if (item.status === 'Not Support') nsCount++;

        // Hide rules
        if (hideNt && item.status === 'NT') return;
        if (hideNs && item.status === 'Not Support') return;

        totalVisible++;
        state.analyticsVisible.push(item);
        
        const tr = document.createElement('tr');
        
        // Status pill styling
        const statusClass = item.status.toLowerCase().replace(' ', '');
        const logFolderDisplay = item.logFolder ? esc(item.logFolder) : '<span class="text-muted">-</span>';

        // Failure reason (from tms_<case>.json) shown under the case name.
        // Only for FAIL — a PASS message is just "OK" and would be noise.
        const reasonLine = (item.status === 'FAIL' && item.message)
            ? `<div class="fail-reason" title="${esc(item.message)}">${esc(item.message)}</div>`
            : '';

        // DUT / Testbed devices (from tms_<case>.json).
        const dutStr = [item.dutCompany, item.dutModel].filter(Boolean).join(' ');
        const tbStr = [item.testbedCompany, item.testbedModel].filter(Boolean).join(' ');
        const devicesCell = (dutStr || tbStr)
            ? `<div class="dev-pair">
                    <span class="dev-line"><span class="dev-tag dut">DUT</span>${esc(dutStr || '-')}</span>
                    <span class="dev-line"><span class="dev-tag tb">TB</span>${esc(tbStr || '-')}</span>
               </div>`
            : '<span class="text-muted">-</span>';

        tr.innerHTML = `
            <td class="font-semibold">${esc(item.case)}${reasonLine}</td>
            <td style="text-align: center;">
                <span class="status-pill ${statusClass}">${esc(item.status)}</span>
            </td>
            <td>${devicesCell}</td>
            <td class="font-mono text-muted" style="font-size: 0.8rem;">${logFolderDisplay}</td>
            <td class="text-right" style="white-space: nowrap;">
                ${item.logFolder ? `<button class="btn btn-secondary btn-xs icon-only open-result-log-btn" title="Open this test's log">
                    <i data-lucide="file-text"></i>
                </button>` : ''}
                ${item.logFolder ? `<button class="btn btn-secondary btn-xs icon-only zip-result-row-btn" title="Download this run's logs as a ZIP">
                    <i data-lucide="file-archive"></i>
                </button>` : ''}
                ${item.logFolder ? `<button class="btn btn-secondary btn-xs icon-only tms-upload-row-btn" title="Upload this result to TMS">
                    <i data-lucide="upload-cloud"></i>
                </button>` : ''}
                <button class="btn btn-secondary btn-xs icon-only view-history-btn" data-case="${esc(item.case)}" title="Execution History">
                    <i data-lucide="history"></i>
                </button>
            </td>
        `;

        tbody.appendChild(tr);

        // Wire up history button
        tr.querySelector('.view-history-btn').addEventListener('click', () => {
            openHistoryModal(item.case, item.history);
        });

        // Wire up "open log" button (only present when a result log exists)
        if (item.logFolder) {
            tr.querySelector('.open-result-log-btn').addEventListener('click', () => {
                openLogForResult(item.case, item.logFolder);
            });
            tr.querySelector('.zip-result-row-btn').addEventListener('click', () => {
                downloadFolderZip(item.logFolder);
            });
            tr.querySelector('.tms-upload-row-btn').addEventListener('click', () => {
                openTmsUploadModal(item);
            });
        }
    });
    
    document.getElementById('analytics-summary-badge').innerText = 
        `${passCount} PASS, ${failCount} FAIL, ${ntCount} NT, ${nsCount} Excluded`;
        
    if (totalVisible === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="text-center text-muted py-5">No records matching search filters.</td></tr>`;
        document.getElementById('export-results-btn').disabled = true;
    } else {
        document.getElementById('export-results-btn').disabled = false;
    }

    // Uploading needs a row with a log folder to derive the TmsClient args from.
    document.getElementById('tms-upload-btn').disabled =
        !state.analyticsVisible.some(r => r.logFolder);
    document.getElementById('analytics-zip-btn').disabled =
        !state.analyticsVisible.some(r => r.logFolder);
    
    lucide.createIcons();
    
    // Cache latest status mapping to execution checklist to screen FAIL/NT only
    // This allows execution tab overrides filter to query the results
}

function openHistoryModal(testCaseName, history) {
    document.getElementById('history-modal-title').innerText = `Historical Records: ${testCaseName}`;
    const tbody = document.getElementById('history-table-body');
    tbody.innerHTML = '';
    
    if (!history || history.length === 0) {
        tbody.innerHTML = `<tr><td colspan="4" class="text-center text-muted py-4">No historical runs recorded.</td></tr>`;
    } else {
        history.forEach(run => {
            const tr = document.createElement('tr');
            const statusClass = run.result.toLowerCase();
            const reasonLine = (run.result === 'FAIL' && run.message)
                ? `<div class="fail-reason" title="${esc(run.message)}">${esc(run.message)}</div>`
                : '';

            const dutStr = [run.dutCompany, run.dutModel].filter(Boolean).join(' ');
            const tbStr = [run.testbedCompany, run.testbedModel].filter(Boolean).join(' ');
            const devicesCell = (dutStr || tbStr)
                ? `<div class="dev-pair">
                        <span class="dev-line"><span class="dev-tag dut">DUT</span>${esc(dutStr || '-')}</span>
                        <span class="dev-line"><span class="dev-tag tb">TB</span>${esc(tbStr || '-')}</span>
                   </div>`
                : '<span class="text-muted">-</span>';

            tr.innerHTML = `
                <td style="text-align: center;">
                    <span class="status-pill ${statusClass}">${esc(run.result)}</span>
                </td>
                <td>${devicesCell}</td>
                <td class="font-mono text-muted" style="font-size: 0.85rem;">${esc(run.folder)}${reasonLine}</td>
                <td class="text-right">
                    ${run.folder ? `<button class="btn btn-secondary btn-xs icon-only history-open-log-btn" title="Open this run's log">
                        <i data-lucide="file-text"></i>
                    </button>` : ''}
                </td>
            `;
            tbody.appendChild(tr);

            // Jump to this specific run's log (same folder captures included).
            if (run.folder) {
                tr.querySelector('.history-open-log-btn').addEventListener('click', () => {
                    openLogForResult(testCaseName, run.folder);
                });
            }
        });
    }

    openModal('history-modal');
    lucide.createIcons();
}

// Render log text into a container, escaping it and highlighting lines that
// match `highlightRe`. Returns the DOM id of the LAST highlighted line: a log
// can mention the result earlier (summaries, retries) and the final one is the
// line worth landing on.
function renderLogWithHighlight(container, text, highlightRe) {
    const lines = text.split('\n');
    let lastMatchId = null;
    const parts = lines.map((ln, i) => {
        const safe = esc(ln);
        if (highlightRe && highlightRe.test(ln)) {
            const id = `logmatch-${i}`;
            lastMatchId = id;
            return `<span id="${id}" class="log-hl">${safe}</span>`;
        }
        return safe;
    });
    container.innerHTML = parts.join('\n');
    return lastMatchId;
}

// Fill the preview modal from a server-side log file. Shared by the Analytics
// result rows and the Logs tab so both behave the same.
//
// A file that was open before keeps its reading position across switches; one
// opened for the first time lands at the end of the file, where a run's latest
// lines are. A result log (opened with `highlight`) always lands on its last
// "Final Test Result" line instead, ignoring any stale position.
//
// Returns {ok, firstMatchId}; ok is false when the file could not be read.
const LOG_VIEW_SCROLL = new Map();   // "folder/file" -> scrollTop
let LOG_VIEW_KEY = null;             // file currently rendered in the modal
let LOG_VIEW_FOLDER = null;          // run folder it belongs to (for the ZIP button)

async function loadLogFileIntoView(folder, fileName, opts = {}) {
    const url = `/api/logs/view?folder=${encodeURIComponent(folder)}&file=${encodeURIComponent(fileName)}`;
    let text;
    try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        text = await res.text();
    } catch (e) {
        showNotification(`Could not open ${fileName}.`, 'red');
        return { ok: false, firstMatchId: null };
    }

    document.getElementById('log-view-title').innerText = `${opts.titlePrefix || 'Log'}: ${folder}/${fileName}`;

    const content = document.getElementById('log-view-content');
    const key = `${folder}/${fileName}`;
    // Stash where the outgoing file was before its text is replaced.
    if (LOG_VIEW_KEY) LOG_VIEW_SCROLL.set(LOG_VIEW_KEY, content.scrollTop);

    let firstMatchId = null;
    if (opts.highlight) {
        firstMatchId = renderLogWithHighlight(content, text, opts.highlight);
    } else {
        content.innerText = text;
    }

    // Match the logs-tab modal behaviour: wrap + remembered maximize state.
    content.classList.toggle('wrap-text', localStorage.getItem('log_wrap_text') === 'true');
    applyLogMaximizeState();

    // A result log ignores whatever offset was remembered for it and lands on the
    // highlighted result line; everything else keeps its own position, and a file
    // seen for the first time starts at the end. Scrolling happens in a frame
    // because the caller may still be opening the modal, and a hidden element has
    // no scrollHeight to scroll to.
    if (opts.highlight) LOG_VIEW_SCROLL.delete(key);
    const remembered = opts.highlight ? undefined : LOG_VIEW_SCROLL.get(key);
    LOG_VIEW_KEY = key;
    LOG_VIEW_FOLDER = folder;
    const zipBtn = document.getElementById('log-view-zip-btn');
    if (zipBtn) {
        zipBtn.style.display = folder ? '' : 'none';
        zipBtn.title = `Download ${folder} as a ZIP`;
    }
    requestAnimationFrame(() => {
        const match = firstMatchId && document.getElementById(firstMatchId);
        if (match) {
            match.scrollIntoView({ block: 'center' });
        } else {
            content.scrollTop = remembered !== undefined ? remembered : content.scrollHeight;
        }
    });

    document.getElementById('log-view-copy-btn').onclick = () => {
        navigator.clipboard.writeText(text).then(() => showNotification('Logs copied to clipboard.', 'green'));
    };

    return { ok: true, firstMatchId };
}

// Offer every other file in the run folder from inside the preview, so
// sniffer_ctrl.log or a sibling case's log does not require a trip to the Logs
// tab. `caseHint` keeps the capture menu pointed at this case's captures.
async function setupLogFileSwitcher(folder, currentFile, caseHint) {
    const wrap = document.getElementById('log-view-file-wrap');
    const select = document.getElementById('log-view-file-select');
    wrap.style.display = 'none';
    select.innerHTML = '';
    select.onchange = null;
    if (!folder) return;

    const res = await apiFetch(`/api/logs/files?folder=${encodeURIComponent(folder)}`);
    if (!res || res.error || !res.files) return;

    // pcap entries are binary; the capture menu already handles those.
    const files = res.files.filter(f => /\.(log|txt)$/i.test(f.name));
    if (files.length === 0) return;

    files.forEach(f => {
        const opt = document.createElement('option');
        opt.value = f.name;
        opt.innerText = f.name;
        select.appendChild(opt);
    });
    // The file we opened may not be listed (e.g. an unusual extension).
    if (!files.some(f => f.name === currentFile)) {
        const opt = document.createElement('option');
        opt.value = currentFile;
        opt.innerText = currentFile;
        select.insertBefore(opt, select.firstChild);
    }
    select.value = currentFile;
    wrap.style.display = '';

    select.onchange = async () => {
        const picked = select.value;
        const { ok } = await loadLogFileIntoView(folder, picked, { titlePrefix: 'Log' });
        if (!ok) return;
        setupCaptureButton(folder, caseHint);
        lucide.createIcons();
    };
}

// Open the log file for a specific test-case result. The loader lands on the
// result line itself.
async function openLogForResult(caseName, logFolder) {
    const fileName = `log_${caseName}.log`;
    const { ok } = await loadLogFileIntoView(logFolder, fileName, {
        titlePrefix: 'Log',
        highlight: /final test result/i
    });
    if (!ok) return;

    openModal('log-view-modal');
    // Offer the packet captures and sibling logs sitting in the same log folder.
    setupCaptureButton(logFolder, caseName);
    setupLogFileSwitcher(logFolder, fileName, caseName);
    lucide.createIcons();
}

// Apply the remembered maximize state to the log preview modal. Defaults to
// maximized so logs open full-screen unless the user has chosen the small window.
function applyLogMaximizeState() {
    const logModal = document.getElementById('log-view-modal');
    const maxBtn = document.getElementById('log-view-maximize-btn');
    const isMax = localStorage.getItem('log_maximized') !== 'false';
    logModal.classList.toggle('maximized', isMax);
    if (maxBtn) {
        maxBtn.innerHTML = isMax
            ? '<i data-lucide="minimize" class="icon-xs"></i>'
            : '<i data-lucide="maximize" class="icon-xs"></i>';
    }
}

// Wireshark is launched on the server host, so it only makes sense when the
// browser runs on that same machine. Remote sessions get a download prompt.
function isLocalSession() {
    const h = location.hostname;
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

// Downloads started after an await can be blocked as popups; a clicked anchor
// is treated as a normal file download instead.
function triggerDownload(url) {
    const a = document.createElement('a');
    a.href = url;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
}

// Captures can be large, so ask before starting the download.
function promptRemoteCapture(folder, fileName) {
    const ok = confirm(
        `Wireshark cannot be launched from a remote session.\n\n` +
        `Download "${fileName}" and open it with Wireshark on this computer?\n` +
        `Captures can be large - the download may take a while.`
    );
    if (ok) triggerDownload(`/api/logs/view?folder=${encodeURIComponent(folder)}&file=${encodeURIComponent(fileName)}`);
}

// Launch a pcap in Wireshark via the backend; fall back to a browser download.
async function openCaptureFile(folder, fileName) {
    if (!isLocalSession()) { promptRemoteCapture(folder, fileName); return; }
    showNotification(`Launching Wireshark for ${fileName}...`, 'blue');
    const res = await apiFetch('/api/logs/open-external', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder: folder, file: fileName })
    });
    if (res && res.error) {
        if (res.remote) { promptRemoteCapture(folder, fileName); return; }
        // Local launch failed (e.g. no Wireshark, or the server has no desktop)
        // -> say why, then offer to download the capture instead.
        showNotification(res.error, 'red');
        const ok = confirm(`${res.error}\n\nDownload "${fileName}" and open it with Wireshark on this computer?`);
        if (ok) triggerDownload(`/api/logs/view?folder=${encodeURIComponent(folder)}&file=${encodeURIComponent(fileName)}`);
    }
}

// Populate the log-view modal's "Open Capture" control with the pcap files that
// live in `folder`. Captures whose name contains `caseHint` are listed first.
async function setupCaptureButton(folder, caseHint) {
    const wrap = document.getElementById('log-view-capture-wrap');
    const btn = document.getElementById('log-view-capture-btn');
    const menu = document.getElementById('log-view-capture-menu');
    const label = document.getElementById('log-view-capture-label');

    // Reset to hidden/empty each time the modal opens.
    menu.style.display = 'none';
    menu.innerHTML = '';
    wrap.style.display = 'none';
    btn.onclick = null;
    if (!folder) return;

    const res = await apiFetch(`/api/logs/files?folder=${encodeURIComponent(folder)}`);
    if (!res || res.error || !res.files) return;

    const pcaps = res.files.filter(f => f.name.toLowerCase().includes('pcap'));
    if (pcaps.length === 0) return;

    if (caseHint) {
        const hint = caseHint.toLowerCase();
        pcaps.sort((a, b) => {
            const am = a.name.toLowerCase().includes(hint) ? 0 : 1;
            const bm = b.name.toLowerCase().includes(hint) ? 0 : 1;
            return am - bm || a.name.localeCompare(b.name);
        });
    }

    wrap.style.display = '';
    label.innerText = pcaps.length === 1 ? 'Open Capture' : `Captures (${pcaps.length})`;

    pcaps.forEach(f => {
        const item = document.createElement('button');
        item.className = 'capture-menu-item';
        item.innerHTML = `
            <i data-lucide="waves" class="icon-xs"></i>
            <span class="cap-name">${esc(f.name)}</span>
            <span class="text-muted" style="margin-left: auto; font-size: 0.72rem;">${esc(f.size)}</span>
        `;
        item.addEventListener('click', (e) => {
            e.stopPropagation();
            menu.style.display = 'none';
            openCaptureFile(folder, f.name);
        });
        menu.appendChild(item);
    });

    btn.onclick = (e) => {
        e.stopPropagation();
        if (pcaps.length === 1) {
            openCaptureFile(folder, pcaps[0].name);
        } else {
            menu.style.display = (menu.style.display === 'none') ? 'block' : 'none';
        }
    };

    lucide.createIcons();
}

// Close the capture dropdown when clicking outside of it.
document.addEventListener('click', (e) => {
    const wrap = document.getElementById('log-view-capture-wrap');
    const menu = document.getElementById('log-view-capture-menu');
    if (menu && wrap && !wrap.contains(e.target)) {
        menu.style.display = 'none';
    }
});

// Hide toggle change rules
document.getElementById('hide-nt-checkbox').addEventListener('change', () => scanAnalyticsData(true));
document.getElementById('hide-excluded-checkbox').addEventListener('change', () => scanAnalyticsData(true));

// Compress a set of run folders server-side and hand the archive to the browser.
// Shared by the Logs tab, the Analytics table and the vendor matrix so all three
// export the same way.
// `name` is either a full archive name ("<folder>.zip") or a prefix that gets the
// date appended, so a single run's archive is named after the folder.
async function downloadFoldersAsZip(folders, name) {
    const unique = Array.from(new Set((folders || []).filter(Boolean)));
    if (unique.length === 0) {
        showNotification('No log folders to download.', 'orange');
        return false;
    }

    const today = new Date().toISOString().split('T')[0];
    const outputName = !name ? `logs_${today}.zip`
        : (/\.zip$/i.test(name) ? name : `${name}_${today}.zip`);

    showNotification(`Compressing ${unique.length} log folder(s)...`, 'blue');
    const res = await apiFetch('/api/logs/zip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folders: unique, outputName: outputName })
    });

    if (!res || !res.success || !res.downloadUrl) {
        showNotification((res && res.error) || 'Failed to compress log folders.', 'red');
        return false;
    }

    const size = res.sizeBytes ? ` (${(res.sizeBytes / 1048576).toFixed(1)} MB)` : '';
    showNotification(`Archive ready${size}. Downloading...`, 'green');
    window.open(res.downloadUrl, '_blank');
    return true;
}

// Download every visible result's logs in one archive.
document.getElementById('analytics-zip-btn').addEventListener('click', () => {
    downloadFoldersAsZip(state.analyticsVisible.map(item => item.logFolder), 'analytics_logs');
});

// Zip a single run folder — the case you opened rather than the whole table.
function downloadFolderZip(folder) {
    if (!folder) {
        showNotification('No log folder to download.', 'orange');
        return;
    }
    downloadFoldersAsZip([folder], `${folder}.zip`);
}

document.getElementById('log-view-zip-btn').addEventListener('click', () => {
    downloadFolderZip(LOG_VIEW_FOLDER);
});

// Export a styled .xlsx report showing each test case's result per vendor,
// built from the currently visible scanned data (respects the hide toggles).
document.getElementById('export-results-btn').addEventListener('click', () => {
    const { vendors, rows } = buildAnalyticsVendorMatrix(state.analyticsVisible);

    if (!vendors.length || !rows.length) {
        showNotification('No vendor results to export. Scanned runs need tms_<case>.json device data.', 'orange');
        return;
    }

    const roleBtn = document.querySelector('#analytics-role-selector .role-btn.active');
    const roleLabel = roleBtn ? roleBtn.innerText.trim() : '';
    const startDate = document.getElementById('analytics-date-input').value || 'all dates';

    // Split 4.x / 5.x cases onto separate sheets.
    const sheets = buildChapterSheets(vendors, rows, 'Testing Results \u2014 Vendor Comparison', roleLabel, startDate);
    downloadVendorMatrixXlsx(sheets, 'testing_report.xlsx');
});

// ==================== Vendor Comparison Tab Logic ====================

// Identify the AP vendor for a single run. In APUT (4.x) the AP is the DUT; in
// STAUT (5.x) the AP is the testbed. Returns {key,label} or null when the run
// has no vendor metadata (e.g. results derived from log-text fallback).
function vendorForRun(caseName, run) {
    const suffix = caseName.split('-').pop();
    let company, model;
    if (suffix.startsWith('4.')) {
        company = run.dutCompany; model = run.dutModel;
    } else if (suffix.startsWith('5.')) {
        company = run.testbedCompany; model = run.testbedModel;
    } else {
        company = run.dutCompany || run.testbedCompany;
        model = run.dutModel || run.testbedModel;
    }
    company = (company || '').trim();
    model = (model || '').trim();
    if (!company && !model) return null;
    const label = [company, model].filter(Boolean).join(' ');
    return { key: label, label };
}

async function scanCompareData() {
    if (!state.configPath) {
        showNotification('Please load an AllInitConfig first.', 'orange');
        return;
    }
    const role = document.querySelector('#compare-role-selector .role-btn.active').getAttribute('data-role');
    const startDate = document.getElementById('compare-date-input').value;

    const url = `/api/results?role=${role}&startDate=${startDate}&scope=compare&path=${encodeURIComponent(state.configPath)}`;
    showNotification('Building vendor matrix...', 'blue');
    const res = await apiFetch(url);
    if (res && !res.error) {
        state.compareResults = res.results || [];
        buildVendorMatrix();
        showNotification('Matrix built.', 'green');
    }
}

function buildVendorMatrix() {
    const results = state.compareResults || [];
    const inconsistentOnly = document.getElementById('compare-inconsistent-only').checked;
    const hideAllPass = document.getElementById('compare-hide-allpass').checked;

    const vendorKeys = new Set();
    const rows = [];
    results.forEach(item => {
        const cells = {};
        // history is latest-first, so the first entry seen per vendor is the latest.
        (item.history || []).forEach(run => {
            if (run.result !== 'PASS' && run.result !== 'FAIL') return;
            const v = vendorForRun(item.case, run);
            if (!v) return;
            if (!(v.key in cells)) {
                cells[v.key] = { status: run.result, folder: run.folder, message: run.message };
                vendorKeys.add(v.key);
            }
        });
        if (Object.keys(cells).length > 0) rows.push({ case: item.case, cells });
    });

    const vendors = Array.from(vendorKeys).sort();

    const visibleRows = rows.filter(r => {
        const statuses = vendors.map(v => r.cells[v] && r.cells[v].status).filter(Boolean);
        const hasPass = statuses.includes('PASS');
        const hasFail = statuses.includes('FAIL');
        if (inconsistentOnly && !(hasPass && hasFail)) return false;
        if (hideAllPass && statuses.length > 0 && statuses.every(s => s === 'PASS')) return false;
        return true;
    });

    state.compareVendors = vendors;
    state.compareRows = visibleRows;

    renderVendorMatrix(vendors, visibleRows);

    document.getElementById('compare-export-btn').disabled = visibleRows.length === 0;
    document.getElementById('compare-zip-btn').disabled =
        !visibleRows.some(r => Object.values(r.cells).some(c => c && c.folder));
    document.getElementById('compare-summary-badge').innerText =
        `${vendors.length} vendors · ${visibleRows.length} cases`;
}

function renderVendorMatrix(vendors, rows) {
    const thead = document.getElementById('compare-table-head');
    const tbody = document.getElementById('compare-table-body');

    if (vendors.length === 0 || rows.length === 0) {
        thead.innerHTML = '';
        tbody.innerHTML = `<tr><td class="text-center text-muted py-5">No vendor results found. Ensure scanned runs contain tms_&lt;case&gt;.json data.</td></tr>`;
        return;
    }

    thead.innerHTML = `<tr>
        <th class="matrix-case-col">Test Case</th>
        ${vendors.map(v => `<th class="matrix-vendor-col" title="${esc(v)}">${esc(v)}</th>`).join('')}
    </tr>`;

    tbody.innerHTML = '';
    rows.forEach(r => {
        const statuses = vendors.map(v => r.cells[v] && r.cells[v].status).filter(Boolean);
        const inconsistent = statuses.includes('PASS') && statuses.includes('FAIL');

        const tr = document.createElement('tr');
        if (inconsistent) tr.className = 'matrix-inconsistent';

        const cellsHtml = vendors.map(v => {
            const c = r.cells[v];
            if (!c) return `<td class="matrix-cell"><span class="matrix-dash">-</span></td>`;
            const cls = c.status === 'PASS' ? 'pass' : 'fail';
            const title = (c.status === 'FAIL' && c.message) ? esc(c.message) : '';
            return `<td class="matrix-cell">
                <button class="matrix-pill ${cls}" data-case="${esc(r.case)}" data-folder="${esc(c.folder)}" title="${title}">${esc(c.status)}</button>
            </td>`;
        }).join('');

        tr.innerHTML = `<td class="matrix-case-col font-semibold">${esc(r.case)}</td>${cellsHtml}`;
        tbody.appendChild(tr);

        tr.querySelectorAll('.matrix-pill').forEach(btn => {
            btn.addEventListener('click', () => {
                const folder = btn.getAttribute('data-folder');
                if (folder) openLogForResult(btn.getAttribute('data-case'), folder);
            });
        });
    });
}

function exportCompareMatrix() {
    const vendors = state.compareVendors || [];
    const rows = state.compareRows || [];
    if (!vendors.length || !rows.length) return;

    const roleBtn = document.querySelector('#compare-role-selector .role-btn.active');
    const roleLabel = roleBtn ? roleBtn.innerText.trim() : '';
    const startDate = document.getElementById('compare-date-input').value || 'all dates';

    // Split 4.x / 5.x cases onto separate sheets.
    const sheets = buildChapterSheets(vendors, rows, 'Cross-Vendor Comparison', roleLabel, startDate);
    downloadVendorMatrixXlsx(sheets, 'vendor_comparison.xlsx');
}

document.getElementById('compare-scan-btn').addEventListener('click', scanCompareData);
document.getElementById('compare-export-btn').addEventListener('click', exportCompareMatrix);

// One archive covering every run behind the current matrix (each visible row's
// per-vendor log folder).
document.getElementById('compare-zip-btn').addEventListener('click', () => {
    const folders = [];
    (state.compareRows || []).forEach(row => {
        Object.values(row.cells || {}).forEach(cell => {
            if (cell && cell.folder) folders.push(cell.folder);
        });
    });
    downloadFoldersAsZip(folders, 'vendor_compare_logs');
});
document.getElementById('compare-inconsistent-only').addEventListener('change', () => {
    if (state.compareResults) buildVendorMatrix();
});
document.getElementById('compare-hide-allpass').addEventListener('change', () => {
    if (state.compareResults) buildVendorMatrix();
});

// ==================== Logs Tab Logic ====================

async function loadLogsFolders() {
    const startDate = document.getElementById('log-date-filter').value;
    const res = await apiFetch(`/api/logs?startDate=${startDate}`);
    
    if (res && !res.error) {
        state.logFolders = res.folders || [];
        renderLogFoldersList();
    }
}

document.getElementById('refresh-logs-btn').addEventListener('click', () => {
    loadLogsFolders();
});

function renderLogFoldersList() {
    const container = document.getElementById('log-folders-list');
    container.innerHTML = '';
    
    // Hide bulk actions bar by default when list is re-rendered
    document.getElementById('folder-bulk-actions').style.display = 'none';
    
    if (state.logFolders.length === 0) {
        container.innerHTML = '<li class="list-group-item text-center text-muted py-5">No log folders found.</li>';
        return;
    }
    
    state.logFolders.forEach(folder => {
        const li = document.createElement('li');
        li.className = 'list-group-item';
        li.setAttribute('data-folder', folder);
        
        if (state.activeLogFolder === folder) {
            li.classList.add('active');
        }
        
        // Parse date from folder string (supports Month-DD-YYYY, YYYY-MM-DD, YYYY_MM_DD, YYYYMMDD)
        let dateLabel = '';
        const m1 = folder.match(/([A-Za-z]{3}-\d{1,2}-\d{4})/);
        if (m1) {
            dateLabel = m1[1];
        } else {
            const m2 = folder.match(/(\d{4}-\d{2}-\d{2})/);
            if (m2) {
                dateLabel = m2[1];
            } else {
                const m3 = folder.match(/(\d{4}_\d{2}_\d{2})/);
                if (m3) {
                    dateLabel = m3[1].replace(/_/g, '-');
                } else {
                    const m4 = folder.match(/(\d{8})/);
                    if (m4) {
                        const d = m4[1];
                        dateLabel = `${d.substring(0,4)}-${d.substring(4,6)}-${d.substring(6,8)}`;
                    }
                }
            }
        }
        
        li.innerHTML = `
            <div class="log-folder-item" style="display: flex; align-items: center; width: 100%; gap: 0.5rem;">
                <input type="checkbox" class="folder-select-checkbox" data-folder="${esc(folder)}" style="cursor: pointer; margin-right: 0.25rem;">
                <span class="log-folder-name" style="flex-grow: 1; display: flex; align-items: center; gap: 0.5rem;">
                    <i data-lucide="folder"></i>
                    <span>${esc(folder)}</span>
                </span>
                <span class="log-folder-meta">${esc(dateLabel)}</span>
            </div>
        `;
        
        container.appendChild(li);
        
        li.addEventListener('click', (e) => {
            // Select folder
            container.querySelectorAll('.list-group-item').forEach(el => el.classList.remove('active'));
            li.classList.add('active');
            state.activeLogFolder = folder;
            loadLogFilesList();
        });

        // Prevent event propagation for checkbox clicks
        const checkbox = li.querySelector('.folder-select-checkbox');
        checkbox.addEventListener('click', (e) => {
            e.stopPropagation();
            updateFolderBulkActionsVisibility();
        });
    });
    
    lucide.createIcons();
}

function updateFolderBulkActionsVisibility() {
    const selected = getSelectedFolders();
    const actions = document.getElementById('folder-bulk-actions');
    if (selected.length > 0) {
        actions.style.display = 'flex';
    } else {
        actions.style.display = 'none';
    }
}

function getSelectedFolders() {
    const checked = [];
    document.querySelectorAll('#log-folders-list .folder-select-checkbox').forEach(cb => {
        if (cb.checked) {
            checked.push(cb.getAttribute('data-folder'));
        }
    });
    return checked;
}

async function loadLogFilesList() {
    if (!state.activeLogFolder) return;
    
    const res = await apiFetch(`/api/logs/files?folder=${encodeURIComponent(state.activeLogFolder)}`);
    if (res && !res.error) {
        state.logFiles = res.files || [];
        renderLogFilesTable();
    }
}

function renderLogFilesTable() {
    const tbody = document.getElementById('log-files-table-body');
    tbody.innerHTML = '';
    
    if (state.logFiles.length === 0) {
        tbody.innerHTML = `<tr><td colspan="3" class="text-center text-muted py-5">No log/pcap files found in this directory.</td></tr>`;
        return;
    }
    
    state.logFiles.forEach(file => {
        const tr = document.createElement('tr');
        
        const isPcap = file.name.toLowerCase().includes('pcap');
        const iconName = isPcap ? 'binary' : 'file-text';
        const openTitle = isPcap ? 'Open in Wireshark (Local)' : 'Preview Log';
        
        tr.innerHTML = `
            <td class="font-semibold">
                <div class="flex-row gap-2" style="display:inline-flex; align-items:center;">
                    <i data-lucide="${iconName}" style="width: 16px; height: 16px; color: var(--text-secondary);"></i>
                    <span>${esc(file.name)}</span>
                </div>
            </td>
            <td class="text-muted font-mono" style="font-size: 0.8rem;">${esc(file.size)}</td>
            <td class="text-right">
                <button class="btn btn-secondary btn-xs open-file-btn" data-file="${esc(file.name)}" title="${esc(openTitle)}">
                    <i data-lucide="external-link"></i>
                </button>
                <button class="btn btn-danger btn-xs icon-only delete-file-btn ml-1" data-file="${esc(file.name)}" title="Delete file">
                    <i data-lucide="trash-2"></i>
                </button>
            </td>
        `;
        
        tbody.appendChild(tr);
        
        // Double click line previews or downloads
        tr.addEventListener('dblclick', () => {
            openLogFileDetails(file.name);
        });
        
        // Wire buttons
        tr.querySelector('.open-file-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            openLogFileDetails(file.name);
        });
        
        tr.querySelector('.delete-file-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            deleteLogFile(file.name);
        });
    });
    
    lucide.createIcons();
}

async function openLogFileDetails(fileName) {
    const isPcap = fileName.toLowerCase().includes('pcap');
    
    if (isPcap) {
        openCaptureFile(state.activeLogFolder, fileName);
    } else {
        // For log text files, show beautiful preview modal inline
        const { ok } = await loadLogFileIntoView(state.activeLogFolder, fileName, {
            titlePrefix: 'Log Preview'
        });
        if (!ok) return;

        openModal('log-view-modal');
        // Offer captures and sibling logs from the same folder (hint with this
        // log's case name).
        const caseHint = fileName.replace(/^log_/i, '').replace(/\.[^.]+$/, '');
        setupCaptureButton(state.activeLogFolder, caseHint);
        setupLogFileSwitcher(state.activeLogFolder, fileName, caseHint);
        lucide.createIcons();
    }
}

async function deleteLogFile(fileName) {
    if (!confirm(`Delete log file: ${fileName}?`)) return;
    
    const res = await apiFetch('/api/logs/delete-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            folder: state.activeLogFolder,
            file: fileName
        })
    });
    
    if (res && res.success) {
        showNotification('File deleted.', 'green');
        await loadLogFilesList();
    }
}

// Folder actions zip/delete (could add context menu or bulk select in UI)
// For simplicity, let's implement basic actions. We can zip or delete folders.

// ==================== XML MasterInfo Tab Logic ====================

function renderXmlTestCaseList() {
    const searchVal = document.getElementById('xml-search').value.toLowerCase();
    const activeRole = document.querySelector('#xml-role-selector .role-btn.active').getAttribute('data-role');
    const container = document.getElementById('xml-cases-list');
    container.innerHTML = '';
    
    const filtered = state.xmlTestCases.filter(tc => {
        // Role filter: AP = '4.', STA = '5.'
        const suffix = tc.split('-').pop();
        const isAp = suffix.startsWith('4.');
        const isSta = suffix.startsWith('5.');
        
        if (activeRole === 'AP' && !isAp) return false;
        if (activeRole === 'STA' && !isSta) return false;
        
        // Search
        if (searchVal && !tc.toLowerCase().includes(searchVal)) return false;
        
        return true;
    });
    
    if (filtered.length === 0) {
        container.innerHTML = '<li class="list-group-item text-center text-muted py-5">No matching test definitions found.</li>';
        return;
    }
    
    filtered.forEach(tc => {
        const li = document.createElement('li');
        li.className = 'list-group-item';
        li.innerText = tc;
        
        container.appendChild(li);
        
        li.addEventListener('click', () => {
            container.querySelectorAll('.list-group-item').forEach(el => el.classList.remove('active'));
            li.classList.add('active');
            renderXmlDetails(tc);
        });
    });
}

function renderXmlDetails(testCaseName) {
    const tbody = document.getElementById('xml-details-body');
    tbody.innerHTML = '';
    
    const details = state.xmlDetails[testCaseName] || {};
    const keys = Object.keys(details);
    
    if (keys.length === 0) {
        tbody.innerHTML = `<tr><td colspan="2" class="text-center text-muted py-4">No detailed parameters for this test case.</td></tr>`;
        return;
    }
    
    keys.forEach(k => {
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td class="font-semibold" style="width: 250px;">${esc(k)}</td>
            <td class="font-mono text-muted" style="font-size: 0.85rem;">${esc(details[k])}</td>
        `;
        tbody.appendChild(tr);
    });
}

// ==================== TMS Config Tab Logic ====================

async function loadTmsConfig() {
    const res = await apiFetch('/api/tms-config');
    if (res && !res.error) {
        state.tmsParams = res.parameters || [];
        state.tmsUploadEnabled = res.tmsUploadEnabled || false;
        
        document.getElementById('tms-upload-toggle').checked = state.tmsUploadEnabled;
        renderTmsTable();
    }
}

function renderTmsTable() {
    const tbody = document.getElementById('tms-table-body');
    tbody.innerHTML = '';
    
    const filtered = state.tmsParams.filter(p => p.type === 'kv_pair');
    
    if (filtered.length === 0) {
        tbody.innerHTML = `<tr><td colspan="3" class="text-center text-muted py-4">No configuration values found in TmsClient.conf.</td></tr>`;
        return;
    }
    
    filtered.forEach(p => {
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td class="font-semibold">${esc(p.key)}</td>
            <td class="font-mono text-muted value-cell" style="font-size: 0.85rem;" title="${esc(p.value)}">${esc(p.value)}</td>
            <td class="text-right">
                <button class="action-icon-btn edit-tms-btn" data-index="${p.index}" title="Edit Parameter">
                    <i data-lucide="edit-3"></i>
                </button>
            </td>
        `;
        tbody.appendChild(tr);
        
        tr.querySelector('.edit-tms-btn').onclick = () => {
            openTmsEditor(p.index);
        };
    });
    
    lucide.createIcons();
}

let currentEditingTmsIndex = null;

function openTmsEditor(index) {
    currentEditingTmsIndex = index;
    const param = state.tmsParams.find(p => p.index === index);
    if (!param) return;

    // We can reuse the value editing modal
    valueEditTarget = 'tms';
    document.getElementById('edit-value-label').innerText = `Update Parameter: ${param.key}`;
    document.getElementById('edit-value-input').value = param.value;

    openModal('edit-value-modal');
}

// Toggle upload in TMS Config
document.getElementById('tms-upload-toggle').addEventListener('change', async (e) => {
    const checked = e.target.checked;
    const res = await apiFetch('/api/tms-config/toggle-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: checked })
    });
    if (res && res.success) {
        showNotification(`TMS Upload Sync ${checked ? 'enabled' : 'disabled'}.`, 'green');
        await loadTmsConfig();
    } else {
        e.target.checked = !checked;
    }
});

document.getElementById('reload-tms-btn').addEventListener('click', async () => {
    await loadTmsConfig();
    showNotification('TMS Configuration reloaded.', 'blue');
});

// ==================== TMS Portal Link Logic ====================

function openTmsPortal() {
    let eventId = '';
    if (state.tmsParams && state.tmsParams.length > 0) {
        const param = state.tmsParams.find(p => p.key === 'TmsEventId');
        if (param && param.value) {
            eventId = param.value.trim();
        }
    }
    
    if (eventId && eventId !== 'XXXXX') {
        navigator.clipboard.writeText(eventId).then(() => {
            showNotification(`Copied Event ID (${eventId}) to clipboard! Opening TMS Portal...`, 'green');
        }).catch(err => {
            console.error('Failed to copy text: ', err);
            showNotification(`Opening TMS Portal... (Event ID: ${eventId})`, 'blue');
        });
    } else {
        showNotification('Opening TMS Portal...', 'blue');
    }
    
    window.open('https://tms.wi-fi.org/', '_blank');
}

document.getElementById('open-tms-portal-btn').addEventListener('click', openTmsPortal);
document.getElementById('analytics-tms-portal-btn').addEventListener('click', openTmsPortal);

// ==================== Manual TMS Upload ====================

// Derive TmsClient's two args from a run folder name, mirroring the backend's
// parse_tms_run_args. The timestamp / PASS-FAIL decorations move around between
// layouts, so strip them wherever they appear and keep the case id:
//   UHR-4.5.1_24G_2026-10-21T19-47-08_PASS -> UHR + UHR-4.5.1_24G
function deriveTmsUploadArgs(folder) {
    const name = (folder || '').trim();
    if (!name) return null;

    const tsRe = /^(?:\d{4}[-_]\d{2}[-_]\d{2}|[A-Za-z]{3}-\d{1,2}-\d{4})(?:[T_]\d{2}[-:]\d{2}[-:]\d{2}Z?)?$/;
    const kept = name.split(/[_\s]+/)
        .map(t => t.trim())
        .filter(t => t && !tsRe.test(t) && !['PASS', 'FAIL'].includes(t.toUpperCase()));

    if (kept.length === 0) return null;
    const caseId = kept.join('_');
    const program = caseId.split('-')[0].trim();
    if (!program) return null;
    return { program: program, testCaseId: caseId };
}

let tmsUploadTarget = null;

// Mirrors TMS_UPLOAD_TIMEOUT_DEFAULT in wts_server.py; the dialog field wins for
// the next upload and is also what gets persisted as the new default.
const TMS_UPLOAD_TIMEOUT_DEFAULT_MIN = 10;

function tmsUploadTimeoutSeconds() {
    const el = document.getElementById('tms-upload-timeout');
    const minutes = parseFloat(el.value);
    return Math.round((isFinite(minutes) && minutes > 0 ? minutes : TMS_UPLOAD_TIMEOUT_DEFAULT_MIN) * 60);
}

function setTmsUploadTimeoutField(seconds) {
    const el = document.getElementById('tms-upload-timeout');
    el.value = Math.round(seconds / 60) || TMS_UPLOAD_TIMEOUT_DEFAULT_MIN;
}

document.getElementById('tms-upload-timeout').addEventListener('change', async () => {
    setTmsUploadTimeoutField(tmsUploadTimeoutSeconds());
    await apiFetch('/api/settings/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { tms_upload_timeout: tmsUploadTimeoutSeconds() } })
    });
});

function tmsUploadCommandPreview() {
    const program = document.getElementById('tms-upload-program').value.trim();
    const caseId = document.getElementById('tms-upload-testcaseid').value.trim();
    return `./TmsClient -d 4 -wfaStaffManualRun ${program || '<program>'} ${caseId || '<test-case-id>'}`;
}

function refreshTmsUploadPreview() {
    document.getElementById('tms-upload-command').value = tmsUploadCommandPreview();
}

function openTmsUploadModal(item) {
    const derived = deriveTmsUploadArgs(item.logFolder);

    tmsUploadTarget = item;
    document.getElementById('tms-upload-case').value = item.case;
    document.getElementById('tms-upload-folder').value = item.logFolder;
    document.getElementById('tms-upload-program').value = derived ? derived.program : '';
    document.getElementById('tms-upload-testcaseid').value = derived ? derived.testCaseId : '';
    document.getElementById('tms-upload-output-wrap').style.display = 'none';
    document.getElementById('tms-upload-output').value = '';
    if (!document.getElementById('tms-upload-timeout').value) {
        setTmsUploadTimeoutField(TMS_UPLOAD_TIMEOUT_DEFAULT_MIN * 60);
    }
    refreshTmsUploadPreview();

    const btn = document.getElementById('tms-upload-confirm-btn');
    btn.disabled = !derived;
    if (!derived) {
        showNotification('Could not derive ProgramName / TestCaseId from that log folder — fill them in manually.', 'orange');
    }

    openModal('tms-upload-modal');
}

document.getElementById('tms-upload-program').addEventListener('input', refreshTmsUploadPreview);
document.getElementById('tms-upload-testcaseid').addEventListener('input', refreshTmsUploadPreview);

document.getElementById('tms-upload-confirm-btn').addEventListener('click', async () => {
    const btn = document.getElementById('tms-upload-confirm-btn');
    const program = document.getElementById('tms-upload-program').value.trim();
    const caseId = document.getElementById('tms-upload-testcaseid').value.trim();
    if (!program || !caseId) {
        showNotification('Program Name and Test Case ID are both required.', 'orange');
        return;
    }

    btn.disabled = true;
    const original = btn.innerHTML;
    btn.innerHTML = '<i data-lucide="loader-2"></i><span>Uploading…</span>';
    lucide.createIcons();
    showNotification('Uploading last result to TMS portal...', 'blue');

    const res = await apiFetch('/api/tms/upload-last-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ program: program, testCaseId: caseId, timeoutSec: tmsUploadTimeoutSeconds() })
    });

    btn.disabled = false;
    btn.innerHTML = original;
    lucide.createIcons();

    const outWrap = document.getElementById('tms-upload-output-wrap');
    outWrap.style.display = 'block';
    document.getElementById('tms-upload-output').value =
        (res && (res.output || res.error)) ? (res.output || res.error) : '(no output)';

    if (res && res.success) {
        const restored = res.restoredDisabled ? ' Sync with TMS Portal restored to OFF.' : '';
        showNotification(`Uploaded ${caseId} to TMS.${restored}`, 'green');
        // The toggle may have flipped and flipped back; refresh so the UI agrees.
        await loadTmsConfig();
    } else {
        showNotification(`TMS upload failed: ${(res && res.error) || 'unknown error'}`, 'red');
    }
});

// Header button on the Analytics toolbar: upload the most recent result across
// all visible rows that have one.
document.getElementById('tms-upload-btn').addEventListener('click', () => {
    const rows = state.analyticsVisible || [];
    const withLog = rows.filter(r => r.logFolder);
    if (withLog.length === 0) {
        showNotification('No scanned result has a log folder to upload.', 'orange');
        return;
    }
    // Prefer an actual result over an NT/Not Support row with a stale folder.
    const target = withLog.find(r => r.status === 'PASS' || r.status === 'FAIL') || withLog[0];
    openTmsUploadModal(target);
});


// ==================== User Guide Logic ====================

async function loadUserGuide() {
    const markdownContent = document.getElementById('help-markdown-content');
    
    // Fetch manual file (README.md) content
    const res = await fetch('/api/logs/view?folder=.&file=README.md');
    if (res.ok) {
        const text = await res.text();
        
        // Simple Markdown parser
        markdownContent.innerHTML = parseMarkdownToHTML(text);
    } else {
        markdownContent.innerHTML = '<h2>WTS GUI User Guide</h2><p class="text-muted">Documentation file README.md not found in tool workspace.</p>';
    }
}

// Micro Markdown Parser (only headers, bullets, code blocks, alerts, and bold text)
function parseMarkdownToHTML(md) {
    let html = md;
    
    // Normalize line endings
    html = html.replace(/\r\n/g, '\n');
    
    // Parse Alerts
    html = html.replace(/>\s*\[!(IMPORTANT|NOTE|WARNING|CAUTION)\]\n>\s*([^\n]+)/g, (match, type, content) => {
        const classMap = {
            NOTE: 'note',
            IMPORTANT: 'important',
            WARNING: 'warning',
            CAUTION: 'caution'
        };
        return `<div class="alert-block ${classMap[type] || 'note'}"><strong>${type}:</strong> ${content}</div>`;
    });
    
    // Headers
    html = html.replace(/^# (.*?)$/gm, '<h2>$1</h2>');
    html = html.replace(/^## (.*?)$/gm, '<h3>$1</h3>');
    html = html.replace(/^### (.*?)$/gm, '<h4>$1</h4>');
    
    // Code blocks
    html = html.replace(/```([\s\S]*?)```/g, '<pre><code>$1</code></pre>');
    
    // Inline code
    html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
    
    // Bold
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    
    // Bullet points
    html = html.replace(/^\*\s+(.*?)$/gm, '<li>$1</li>');
    html = html.replace(/^\-\s+(.*?)$/gm, '<li>$1</li>');
    // Group bullets into list block
    html = html.replace(/((?:<li>.*?<\/li>\s*)+)/gs, '<ul>$1</ul>');
    
    // Number lists
    html = html.replace(/^\d+\.\s+(.*?)$/gm, '<li>$1</li>');
    html = html.replace(/((?:<li>.*?<\/li>\s*)+)/gs, '<ul>$1</ul>'); // simplified
    
    // Paragraphs
    html = html.replace(/([^\n]+)\n\n/g, '<p>$1</p>');
    
    return html;
}

// Add CSS for alerts dynamically
const alertsStyle = document.createElement("style");
alertsStyle.innerText = `
.alert-block {
    padding: 1rem;
    border-radius: 6px;
    margin: 1rem 0;
    font-size: 0.9rem;
    line-height: 1.5;
}
.alert-block.note { background-color: rgba(56, 189, 248, 0.1); border-left: 4px solid var(--accent-color); }
.alert-block.important { background-color: rgba(99, 102, 241, 0.1); border-left: 4px solid var(--status-ns); }
.alert-block.warning { background-color: rgba(245, 158, 11, 0.1); border-left: 4px solid var(--status-nt); }
.alert-block.caution { background-color: rgba(239, 68, 68, 0.1); border-left: 4px solid var(--status-fail); }
.flex-row { display: flex; align-items: center; }
`;
document.head.appendChild(alertsStyle);

// ==================== Global Helper Events ====================

// Web-native File Browser State
state.fsBrowserCurrentPath = '';
state.fsBrowserSelectedFile = '';

// Load directory contents for File Browser
async function loadFsDirectory(path) {
    const res = await apiFetch(`/api/fs/list?path=${encodeURIComponent(path)}`);
    if (res && !res.error) {
        state.fsBrowserCurrentPath = res.currentPath || '';
        document.getElementById('fs-path-input').value = state.fsBrowserCurrentPath;
        document.getElementById('fs-selected-file-display').innerText = 'No file selected';
        document.getElementById('fs-confirm-btn').disabled = true;
        state.fsBrowserSelectedFile = '';
        
        renderFsEntries(res.drives, res.entries);
    }
}

// Render entries inside File Browser modal
function renderFsEntries(drives, entries) {
    const list = document.getElementById('fs-entries-list');
    list.innerHTML = '';
    
    // Render drives (Windows only)
    if (drives && drives.length > 0) {
        drives.forEach(drv => {
            const li = document.createElement('li');
            li.className = 'list-group-item fs-entry-item';
            li.innerHTML = `
                <div class="fs-entry-name folder">
                    <i data-lucide="hard-drive"></i>
                    <span>Disk Drive (${esc(drv)})</span>
                </div>
            `;
            list.appendChild(li);
            
            li.onclick = () => {
                list.querySelectorAll('.fs-entry-item').forEach(el => el.classList.remove('selected'));
                li.classList.add('selected');
                state.fsBrowserSelectedFile = '';
                document.getElementById('fs-selected-file-display').innerText = `Selected Drive: ${drv}`;
            };
            
            li.ondblclick = () => {
                loadFsDirectory(drv);
            };
        });
    }
    
    // Render folders and files
    if (entries && entries.length > 0) {
        entries.forEach(e => {
            const li = document.createElement('li');
            li.className = 'list-group-item fs-entry-item';
            
            const iconName = e.isDir ? 'folder' : 'file';
            const typeClass = e.isDir ? 'folder' : 'file';
            
            li.innerHTML = `
                <div class="fs-entry-name ${typeClass}">
                    <i data-lucide="${iconName}"></i>
                    <span>${esc(e.name)}</span>
                </div>
            `;
            list.appendChild(li);
            
            const isWin = state.fsBrowserCurrentPath.includes('\\') || window.navigator.platform.includes('Win');
            const separator = isWin ? '\\' : '/';
            let fullPath = state.fsBrowserCurrentPath;
            if (!fullPath.endsWith(separator)) {
                fullPath += separator;
            }
            fullPath += e.name;
            
            li.onclick = () => {
                list.querySelectorAll('.fs-entry-item').forEach(el => el.classList.remove('selected'));
                li.classList.add('selected');
                
                if (e.isDir) {
                    state.fsBrowserSelectedFile = '';
                    document.getElementById('fs-selected-file-display').innerText = `Selected Folder: ${e.name}`;
                    document.getElementById('fs-confirm-btn').disabled = true;
                } else {
                    state.fsBrowserSelectedFile = fullPath;
                    document.getElementById('fs-selected-file-display').innerText = `Selected File: ${e.name}`;
                    document.getElementById('fs-confirm-btn').disabled = false;
                }
            };
            
            li.ondblclick = () => {
                if (e.isDir) {
                    loadFsDirectory(fullPath);
                } else {
                    state.fsBrowserSelectedFile = fullPath;
                    confirmFsFileSelection();
                }
            };
        });
    }
    
    if ((!drives || drives.length === 0) && (!entries || entries.length === 0)) {
        list.innerHTML = '<li class="list-group-item text-center text-muted py-4">Folder is empty.</li>';
    }
    
    lucide.createIcons();
}

async function confirmFsFileSelection() {
    if (!state.fsBrowserSelectedFile) return;

    state.configPath = state.fsBrowserSelectedFile;
    document.getElementById('current-config-path').innerText = state.configPath;
    document.getElementById('current-config-path').title = state.configPath;

    closeModal('file-browser-modal');
    showNotification(`Selected config path: ${state.configPath}`, 'green');

    // Serialised so /api/exclude resolves against the newly selected config.
    await loadConfigDetails();
    await loadExclusionsRegistry();
    await loadXmlSpecs();
    updatePresetButtons();
}

// Bind custom file browser modal events
document.getElementById('browse-config-btn').addEventListener('click', () => {
    let startDir = '';
    if (state.configPath) {
        const isWin = state.configPath.includes('\\');
        const separator = isWin ? '\\' : '/';
        startDir = state.configPath.substring(0, state.configPath.lastIndexOf(separator));
    }
    loadFsDirectory(startDir);
    openModal('file-browser-modal');
});

// FS Go Up
document.getElementById('fs-go-up-btn').addEventListener('click', () => {
    if (!state.fsBrowserCurrentPath) return;
    const separator = state.fsBrowserCurrentPath.includes('\\') ? '\\' : '/';
    const parts = state.fsBrowserCurrentPath.split(separator);
    
    if (parts.length > 1) {
        parts.pop();
        let parent = parts.join(separator);
        if (parent.endsWith(':')) {
            parent += '\\';
        }
        if (!parent) {
            loadFsDirectory('');
        } else {
            loadFsDirectory(parent);
        }
    } else {
        loadFsDirectory('');
    }
});

// FS path input manual Navigation
document.getElementById('fs-go-btn').addEventListener('click', () => {
    const val = document.getElementById('fs-path-input').value.trim();
    loadFsDirectory(val);
});

document.getElementById('fs-path-input').addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
        const val = document.getElementById('fs-path-input').value.trim();
        loadFsDirectory(val);
    }
});

// Confirm selection
document.getElementById('fs-confirm-btn').addEventListener('click', () => {
    confirmFsFileSelection();
});

// Bulk Actions for Log Folders (Zip / Delete)
document.getElementById('bulk-zip-folders').addEventListener('click', async () => {
    const ok = await downloadFoldersAsZip(getSelectedFolders(), 'logs_export');
    if (!ok) return;

    // Clear checkboxes
    document.querySelectorAll('#log-folders-list .folder-select-checkbox').forEach(cb => cb.checked = false);
    updateFolderBulkActionsVisibility();
});

document.getElementById('bulk-delete-folders').addEventListener('click', async () => {
    const folders = getSelectedFolders();
    if (folders.length === 0) return;
    
    if (!confirm(`Delete all ${folders.length} selected log directories? This cannot be undone.`)) {
        return;
    }
    
    showNotification(`Deleting ${folders.length} folders...`, 'blue');
    
    const res = await apiFetch('/api/logs/delete-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folders: folders })
    });
    
    if (res && res.success) {
        showNotification('Selected folders deleted.', 'green');
        
        // Reload folder list
        await loadLogsFolders();
        updateFolderBulkActionsVisibility();
        
        // Clear active files list if active folder was deleted
        if (folders.includes(state.activeLogFolder)) {
            state.activeLogFolder = '';
            document.getElementById('log-files-table-body').innerHTML = `<tr><td colspan="3" class="text-center text-muted py-5">Please select a folder.</td></tr>`;
        }
    } else {
        showNotification(res.error || 'Failed to delete folders.', 'red');
    }
});

// Log Preview Line Wrap Toggle
const wrapBtn = document.getElementById('log-view-wrap-btn');
const logContent = document.getElementById('log-view-content');

if (wrapBtn && logContent) {
    // Load preference
    const storedWrap = localStorage.getItem('log_wrap_text') === 'true';
    wrapBtn.checked = storedWrap;
    if (storedWrap) {
        logContent.classList.add('wrap-text');
    }
    
    wrapBtn.addEventListener('change', (e) => {
        const checked = e.target.checked;
        if (checked) {
            logContent.classList.add('wrap-text');
        } else {
            logContent.classList.remove('wrap-text');
        }
        localStorage.setItem('log_wrap_text', checked);
    });
}

// Log Preview Maximize Toggle
const maxBtn = document.getElementById('log-view-maximize-btn');
const logModal = document.getElementById('log-view-modal');

if (maxBtn && logModal) {
    maxBtn.addEventListener('click', () => {
        const isMax = logModal.classList.toggle('maximized');
        maxBtn.innerHTML = isMax
            ? '<i data-lucide="minimize" class="icon-xs"></i>'
            : '<i data-lucide="maximize" class="icon-xs"></i>';
        // Remember the choice so logs open the same way next time.
        localStorage.setItem('log_maximized', isMax);
        lucide.createIcons();
    });
}

// ==================== Minimal dependency-free XLSX writer ====================
// The app is packaged with PyInstaller and ships no spreadsheet library, and
// every other export happens client-side, so we build a real (styled) .xlsx in
// the browser: a ZIP (STORE method) of the handful of OOXML parts Excel needs.

const XLSX_CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c >>> 0;
    }
    return t;
})();

function xlsxCrc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = XLSX_CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}

// Pack [{name, data:Uint8Array}] into an uncompressed ZIP Blob.
function xlsxZip(files) {
    const now = new Date();
    const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
    const dosDate = (((now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0xf) << 5) | (now.getDate() & 0x1f);

    const entries = files.map(f => ({
        nameBytes: new TextEncoder().encode(f.name),
        data: f.data,
        crc: xlsxCrc32(f.data)
    }));

    const localParts = [];
    const central = [];
    let offset = 0;

    entries.forEach(e => {
        const lh = new Uint8Array(30 + e.nameBytes.length);
        const dv = new DataView(lh.buffer);
        dv.setUint32(0, 0x04034b50, true);
        dv.setUint16(4, 20, true);        // version needed
        dv.setUint16(8, 0, true);         // method: store
        dv.setUint16(10, dosTime, true);
        dv.setUint16(12, dosDate, true);
        dv.setUint32(14, e.crc, true);
        dv.setUint32(18, e.data.length, true);
        dv.setUint32(22, e.data.length, true);
        dv.setUint16(26, e.nameBytes.length, true);
        lh.set(e.nameBytes, 30);
        localParts.push(lh, e.data);
        e.offset = offset;
        offset += lh.length + e.data.length;
    });

    entries.forEach(e => {
        const ch = new Uint8Array(46 + e.nameBytes.length);
        const dv = new DataView(ch.buffer);
        dv.setUint32(0, 0x02014b50, true);
        dv.setUint16(4, 20, true);        // version made by
        dv.setUint16(6, 20, true);        // version needed
        dv.setUint16(10, 0, true);        // method: store
        dv.setUint16(12, dosTime, true);
        dv.setUint16(14, dosDate, true);
        dv.setUint32(16, e.crc, true);
        dv.setUint32(20, e.data.length, true);
        dv.setUint32(24, e.data.length, true);
        dv.setUint16(28, e.nameBytes.length, true);
        dv.setUint32(42, e.offset, true);
        ch.set(e.nameBytes, 46);
        central.push(ch);
    });

    const centralSize = central.reduce((s, c) => s + c.length, 0);
    const eocd = new Uint8Array(22);
    const dv = new DataView(eocd.buffer);
    dv.setUint32(0, 0x06054b50, true);
    dv.setUint16(8, entries.length, true);
    dv.setUint16(10, entries.length, true);
    dv.setUint32(12, centralSize, true);
    dv.setUint32(16, offset, true);

    return new Blob([...localParts, ...central, eocd], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    });
}

// 0-based column index -> spreadsheet column letters (0 -> A, 26 -> AA).
function xlsxCol(n) {
    let s = '';
    n += 1;
    while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
    return s;
}

function xlsxEsc(v) {
    return String(v == null ? '' : v)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Style table shared by every sheet we generate.
// Indices: 0 default · 1 header · 2 case · 3 PASS · 4 FAIL · 5 dash
//          6 title · 7 subtitle · 8 summary-label · 9 summary-value
const XLSX_STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="8">
<font><sz val="11"/><name val="Calibri"/><color theme="1"/></font>
<font><b/><sz val="11"/><name val="Calibri"/></font>
<font><b/><sz val="11"/><name val="Calibri"/><color rgb="FFFFFFFF"/></font>
<font><b/><sz val="16"/><name val="Calibri"/><color rgb="FF111827"/></font>
<font><sz val="10"/><name val="Calibri"/><color rgb="FF6B7280"/></font>
<font><b/><sz val="11"/><name val="Calibri"/><color rgb="FF006100"/></font>
<font><b/><sz val="11"/><name val="Calibri"/><color rgb="FF9C0006"/></font>
<font><sz val="11"/><name val="Calibri"/><color rgb="FF9CA3AF"/></font>
</fonts>
<fills count="6">
<fill><patternFill patternType="none"/></fill>
<fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FF1F2937"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFC6EFCE"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFFFC7CE"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFF3F4F6"/></patternFill></fill>
</fills>
<borders count="2">
<border><left/><right/><top/><bottom/><diagonal/></border>
<border><left style="thin"><color rgb="FFD1D5DB"/></left><right style="thin"><color rgb="FFD1D5DB"/></right><top style="thin"><color rgb="FFD1D5DB"/></top><bottom style="thin"><color rgb="FFD1D5DB"/></bottom><diagonal/></border>
</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="11">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="2" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="5" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="6" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="7" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
<xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
<xf numFmtId="0" fontId="1" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
<xf numFmtId="0" fontId="1" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top" wrapText="1"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
<dxfs count="4">
<dxf><font><color rgb="FF006100"/></font><fill><patternFill><bgColor rgb="FFC6EFCE"/></patternFill></fill></dxf>
<dxf><font><color rgb="FF9C0006"/></font><fill><patternFill><bgColor rgb="FFFFC7CE"/></patternFill></fill></dxf>
<dxf><font><color rgb="FF9C5700"/></font><fill><patternFill><bgColor rgb="FFFFEB9C"/></patternFill></fill></dxf>
<dxf><font><color rgb="FF5B21B6"/></font><fill><patternFill><bgColor rgb="FFE9D5FF"/></patternFill></fill></dxf>
</dxfs>
</styleSheet>`;

// Build a styled test-case × vendor matrix workbook and trigger a download.
// Build ONE styled test-case × vendor worksheet and return its XML string.
// Each vendor gets two columns: a colored Status cell (dropdown + auto-color)
// and an (empty) Comment cell for the reviewer to fill in analysis afterwards.
// vendors: string[]; rows: [{case, cells:{vendor:{status}}}]; summary: {vendor:{pass,fail,rate}}
function buildMatrixWorksheetXml(vendors, rows, summary, meta, tabSelected, hiddenVendors) {
    // 0-based column indexes. A(0)=Test Case; then per vendor i:
    // status at 1+2i, comment at 2+2i.
    const statusIdx = i => 1 + 2 * i;
    const commentIdx = i => 2 + 2 * i;
    const lastColL = xlsxCol(2 * vendors.length);

    // Small cell builders.
    const sCell = (col, row, s, text) => `<c r="${xlsxCol(col)}${row}" s="${s}" t="inlineStr"><is><t>${xlsxEsc(text)}</t></is></c>`;
    const nCell = (col, row, s, num) => `<c r="${xlsxCol(col)}${row}" s="${s}"><v>${num}</v></c>`;
    const eCell = (col, row, s) => `<c r="${xlsxCol(col)}${row}" s="${s}"/>`;

    const sheetRows = [];

    sheetRows.push(`<row r="1" ht="24" customHeight="1">${sCell(0, 1, 6, meta.title)}</row>`);
    sheetRows.push(`<row r="2" ht="16" customHeight="1">${sCell(0, 2, 7, meta.subtitle)}</row>`);

    // Row 3: vendor names, each merged across its Status + Comment columns.
    let head3 = sCell(0, 3, 1, 'Test Case');
    vendors.forEach((v, i) => {
        head3 += sCell(statusIdx(i), 3, 1, v);
        head3 += eCell(commentIdx(i), 3, 1); // covered by merge; carries border
    });
    sheetRows.push(`<row r="3" ht="26" customHeight="1">${head3}</row>`);

    // Row 4: Status / Comment sub-headers.
    let head4 = eCell(0, 4, 1); // covered by the A3:A4 merge; carries border
    vendors.forEach((v, i) => {
        head4 += sCell(statusIdx(i), 4, 1, 'Status');
        head4 += sCell(commentIdx(i), 4, 1, 'Comment');
    });
    sheetRows.push(`<row r="4" ht="18" customHeight="1">${head4}</row>`);

    let r = 4;
    const firstDataRow = r + 1;
    rows.forEach(row => {
        r++;
        let cells = sCell(0, r, 2, row.case);
        vendors.forEach((v, i) => {
            const cell = row.cells[v];
            if (!cell) {
                cells += sCell(statusIdx(i), r, 5, '–');
            } else {
                cells += sCell(statusIdx(i), r, cell.status === 'PASS' ? 3 : 4, cell.status);
            }
            cells += eCell(commentIdx(i), r, 10); // empty comment cell to fill in
        });
        sheetRows.push(`<row r="${r}">${cells}</row>`);
    });
    const dataLastRow = r;

    r++; sheetRows.push(`<row r="${r}"/>`); // spacer before the summary block

    // The summary block uses live COUNTIF/TEXT formulas keyed off each vendor's
    // Status column, so editing PASS/FAIL cells (or a "–") in Excel recalculates
    // the counts and pass rate automatically. Cached <v> values keep the numbers
    // correct even before the first recalculation.
    const passRow = r + 1, failRow = r + 2, rateRow = r + 3;

    // COUNTIF formula row (numeric result).
    const countRow = (label, matchWord, cachedFor) => {
        r++;
        let cells = sCell(0, r, 8, label);
        vendors.forEach((v, i) => {
            const colL = xlsxCol(statusIdx(i));
            const range = `${colL}${firstDataRow}:${colL}${dataLastRow}`;
            cells += `<c r="${colL}${r}" s="9"><f>COUNTIF(${range},"${matchWord}")</f><v>${cachedFor(v)}</v></c>`;
            cells += eCell(commentIdx(i), r, 9);
        });
        sheetRows.push(`<row r="${r}">${cells}</row>`);
    };
    countRow('PASS', 'PASS', v => summary[v].pass);
    countRow('FAIL', 'FAIL', v => summary[v].fail);

    // Pass Rate row (string result: "50%" or "–" when the vendor has no runs).
    r++;
    let rateCells = sCell(0, r, 8, 'Pass Rate');
    vendors.forEach((v, i) => {
        const colL = xlsxCol(statusIdx(i));
        const p = `${colL}${passRow}`, f = `${colL}${failRow}`;
        const formula = `IF(${p}+${f}=0,"–",TEXT(${p}/(${p}+${f}),"0%"))`;
        rateCells += `<c r="${colL}${r}" s="9" t="str"><f>${formula}</f><v>${xlsxEsc(summary[v].rate)}</v></c>`;
        rateCells += eCell(commentIdx(i), r, 9);
    });
    sheetRows.push(`<row r="${r}">${rateCells}</row>`);
    const lastRow = r;

    // Per-column widths: narrow Status, wide Comment. Vendors with no results
    // in this sheet are hidden (still present in the file, so nothing is lost).
    let colsXml = '<col min="1" max="1" width="40" customWidth="1"/>';
    vendors.forEach((v, i) => {
        const hide = (hiddenVendors && hiddenVendors.has(v)) ? ' hidden="1"' : '';
        colsXml += `<col min="${statusIdx(i) + 1}" max="${statusIdx(i) + 1}" width="14" customWidth="1"${hide}/>`;
        colsXml += `<col min="${commentIdx(i) + 1}" max="${commentIdx(i) + 1}" width="34" customWidth="1"${hide}/>`;
    });

    // Merges: title, subtitle, Test Case (2 rows tall), each vendor header.
    const merges = [`A1:${lastColL}1`, `A2:${lastColL}2`, 'A3:A4'];
    vendors.forEach((v, i) => merges.push(`${xlsxCol(statusIdx(i))}3:${xlsxCol(commentIdx(i))}3`));
    const mergeXml = merges.map(m => `<mergeCell ref="${m}"/>`).join('');

    // All Status cells, e.g. "B5:B7 D5:D7", for the dropdown + color rules.
    const statusSqref = vendors.map((v, i) => {
        const c = xlsxCol(statusIdx(i));
        return `${c}${firstDataRow}:${c}${dataLastRow}`;
    }).join(' ');

    // Color each status via conditional formatting so manual edits recolor
    // automatically. dxfIds: 0 PASS(green) 1 FAIL(red) 2 AP ISSUE(amber) 3 SCRIPT ISSUE(purple).
    const cfXml = `<conditionalFormatting sqref="${statusSqref}">
<cfRule type="cellIs" dxfId="0" priority="1" operator="equal"><formula>"PASS"</formula></cfRule>
<cfRule type="cellIs" dxfId="1" priority="2" operator="equal"><formula>"FAIL"</formula></cfRule>
<cfRule type="cellIs" dxfId="2" priority="3" operator="equal"><formula>"AP ISSUE"</formula></cfRule>
<cfRule type="cellIs" dxfId="3" priority="4" operator="equal"><formula>"SCRIPT ISSUE"</formula></cfRule>
</conditionalFormatting>`;

    // Dropdown (list validation) on every Status cell.
    const dvXml = `<dataValidations count="1">
<dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="${statusSqref}">
<formula1>"PASS,FAIL,AP ISSUE,SCRIPT ISSUE"</formula1>
</dataValidation>
</dataValidations>`;

    const tab = tabSelected ? ' tabSelected="1"' : '';
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<dimension ref="A1:${lastColL}${lastRow}"/>
<sheetViews><sheetView showGridLines="0"${tab} workbookViewId="0">
<pane xSplit="1" ySplit="4" topLeftCell="B5" activePane="bottomRight" state="frozen"/>
<selection pane="bottomRight" activeCell="B5" sqref="B5"/>
</sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="15"/>
<cols>${colsXml}</cols>
<sheetData>${sheetRows.join('')}</sheetData>
<autoFilter ref="A4:${lastColL}${dataLastRow}"/>
<mergeCells count="${merges.length}">${mergeXml}</mergeCells>
${cfXml}
${dvXml}
</worksheet>`;
}

// Package one or more matrix worksheets into an .xlsx and trigger a download.
// sheets: [{name, title, subtitle, vendors, rows, summary}]
function downloadVendorMatrixXlsx(sheets, filename) {
    const enc = new TextEncoder();

    const worksheetFiles = sheets.map((sh, i) => ({
        name: `xl/worksheets/sheet${i + 1}.xml`,
        data: enc.encode(buildMatrixWorksheetXml(
            sh.vendors, sh.rows, sh.summary, { title: sh.title, subtitle: sh.subtitle }, i === 0, sh.hiddenVendors))
    }));

    const sheetsXml = sheets.map((sh, i) =>
        `<sheet name="${xlsxEsc(sh.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('');
    const worksheetRelsXml = sheets.map((sh, i) =>
        `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('');
    const stylesRid = sheets.length + 1;
    const ctOverridesXml = sheets.map((sh, i) =>
        `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('');

    const files = [
        { name: '[Content_Types].xml', data: enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
${ctOverridesXml}
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`) },
        { name: '_rels/.rels', data: enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`) },
        { name: 'xl/workbook.xml', data: enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${sheetsXml}</sheets>
<calcPr calcId="0" fullCalcOnLoad="1"/>
</workbook>`) },
        { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${worksheetRelsXml}
<Relationship Id="rId${stylesRid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`) },
        { name: 'xl/styles.xml', data: enc.encode(XLSX_STYLES) },
        ...worksheetFiles
    ];

    const blob = xlsxZip(files);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Compute per-vendor PASS/FAIL tallies + pass rate for a set of matrix rows.
function computeVendorSummary(vendors, rows) {
    const summary = {};
    vendors.forEach(v => (summary[v] = { pass: 0, fail: 0, rate: '–' }));
    rows.forEach(row => vendors.forEach(v => {
        const c = row.cells[v];
        if (!c) return;
        if (c.status === 'PASS') summary[v].pass++;
        else if (c.status === 'FAIL') summary[v].fail++;
    }));
    vendors.forEach(v => {
        const tot = summary[v].pass + summary[v].fail;
        summary[v].rate = tot ? Math.round((summary[v].pass / tot) * 100) + '%' : '–';
    });
    return summary;
}

// Split a full matrix into per-chapter sheet specs: 4.x (AP) and 5.x (STA)
// each get their own sheet, keeping only the vendors that appear in that
// chapter and recomputing that sheet's summary. Empty chapters are dropped.
function splitMatrixByChapter(vendors, rows) {
    const chapterOf = (caseName) => {
        const suffix = String(caseName).split('-').pop();
        if (suffix.startsWith('4.')) return { key: 'ch4', name: 'Ch4 (AP)' };
        if (suffix.startsWith('5.')) return { key: 'ch5', name: 'Ch5 (STA)' };
        return { key: 'other', name: 'Other' };
    };
    const order = ['ch4', 'ch5', 'other'];
    const groups = {};
    rows.forEach(row => {
        const ch = chapterOf(row.case);
        (groups[ch.key] || (groups[ch.key] = { name: ch.name, rows: [] })).rows.push(row);
    });
    return order.filter(k => groups[k]).map(k => {
        const grp = groups[k];
        // Keep every vendor as a column (so nothing is dropped from the export),
        // but hide the ones with no result in this chapter.
        const present = vendors.filter(v => grp.rows.some(r => r.cells[v]));
        const hiddenVendors = new Set(vendors.filter(v => !present.includes(v)));
        return {
            name: grp.name,
            vendors: vendors.slice(),
            rows: grp.rows,
            summary: computeVendorSummary(vendors, grp.rows),
            hiddenVendors,
            shownVendorCount: present.length
        };
    });
}

// Build the per-chapter sheet specs (with title/subtitle banners) that
// downloadVendorMatrixXlsx expects, from a full (vendors, rows) matrix.
function buildChapterSheets(vendors, rows, title, roleLabel, startDate) {
    const stamp = new Date().toLocaleString();
    return splitMatrixByChapter(vendors, rows).map(part => {
        const hiddenCount = part.vendors.length - part.shownVendorCount;
        const vendorText = `${part.shownVendorCount} vendors` + (hiddenCount ? ` (+${hiddenCount} hidden)` : '');
        return {
            name: part.name,
            title,
            subtitle: [
                roleLabel && `Role: ${roleLabel}`,
                `Since: ${startDate}`,
                `${part.rows.length} test cases × ${vendorText}`,
                `Generated ${stamp}`
            ].filter(Boolean).join('    •    '),
            vendors: part.vendors,
            rows: part.rows,
            summary: part.summary,
            hiddenVendors: part.hiddenVendors
        };
    });
}

// Collapse a flat list of scanned analytics items (each carrying per-run
// history) into a test-case × vendor matrix, taking the latest PASS/FAIL run
// per vendor. Mirrors the Cross-Vendor Comparison tab's logic.
function buildAnalyticsVendorMatrix(items) {
    const vendorKeys = new Set();
    const rows = [];
    (items || []).forEach(item => {
        const cells = {};
        (item.history || []).forEach(run => {
            if (run.result !== 'PASS' && run.result !== 'FAIL') return;
            const v = vendorForRun(item.case, run);
            if (!v) return;
            if (!(v.key in cells)) {
                cells[v.key] = { status: run.result };
                vendorKeys.add(v.key);
            }
        });
        if (Object.keys(cells).length > 0) rows.push({ case: item.case, cells });
    });

    const vendors = Array.from(vendorKeys).sort();
    return { vendors, rows, summary: computeVendorSummary(vendors, rows) };
}

// Start periodic heartbeat ping every 10 seconds to keep server alive
setInterval(() => {
    fetch('/api/status').catch(err => console.debug("Heartbeat ping offline"));
}, 10000);
