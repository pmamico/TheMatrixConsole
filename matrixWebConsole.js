/* eslint-disable no-undef */
// ==UserScript==
// @name         The Matrix Console
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  Dev console with Logs, Network, Storage, Cookies, clear cache, error indicator
// @match        http://localhost/*
// @match        http://127.0.0.1/*
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  // Avoid double-initialization
  if (document.getElementById('lc-root')) return;

  const PREVIEW_LIMIT = 8192; // 8 KB
  const MAX_ENTRIES = 400;

  const lsKey = (k) => 'wc_' + k;
  const settings = {
    activeTab: localStorage.getItem(lsKey('activeTab')) || 'Logs',
    collapsed: localStorage.getItem(lsKey('collapsed')) === '1',
    heightPx: parseInt(localStorage.getItem(lsKey('heightPx')) || '260', 10),
    autoscroll: (localStorage.getItem(lsKey('autoscroll')) ?? '1') === '1'
  };

  const state = {
    errorFlag: false,
    logs: [],
    requests: [],
    session: {}
  };

  const SESSION_KEYS = { start: lsKey('sessionStart'), ttl: lsKey('sessionTTLMin'), cleanup: lsKey('cleanupOnExpire') };

  function loadSession() {
    const start = Number(localStorage.getItem(SESSION_KEYS.start)) || Date.now();
    const ttlRaw = localStorage.getItem(SESSION_KEYS.ttl);
    const ttlMin = ttlRaw != null && ttlRaw !== '' ? Number(ttlRaw) : null;
    const ttl = Number.isFinite(ttlMin) && ttlMin > 0 ? ttlMin : null;
    const cleanupOnExpire = (localStorage.getItem(SESSION_KEYS.cleanup) ?? '1') === '1';
    return { start, ttlMin: ttl, cleanupOnExpire, expired: false };
  }
  function persistSession() {
    try { localStorage.setItem(SESSION_KEYS.start, String(state.session.start)); } catch(_) {}
    try {
      if (state.session.ttlMin != null) localStorage.setItem(SESSION_KEYS.ttl, String(state.session.ttlMin));
      else localStorage.removeItem(SESSION_KEYS.ttl);
    } catch(_) {}
    try { localStorage.setItem(SESSION_KEYS.cleanup, state.session.cleanupOnExpire ? '1' : '0'); } catch(_) {}
  }
  state.session = loadSession();

  function persist() {
    localStorage.setItem(lsKey('activeTab'), settings.activeTab);
    localStorage.setItem(lsKey('collapsed'), settings.collapsed ? '1' : '0');
    localStorage.setItem(lsKey('heightPx'), String(settings.heightPx));
    localStorage.setItem(lsKey('autoscroll'), settings.autoscroll ? '1' : '0');
  }

  function trunc(s, n = PREVIEW_LIMIT) {
    if (typeof s !== 'string') {
      try { s = String(s); } catch (_) { s = '[unprintable]'; }
    }
    return s.length > n ? s.slice(0, n) + ` …(+${s.length - n} more)` : s;
  }

  function timeStr(d = new Date()) {
    const pad = (n, len = 2) => String(n).padStart(len, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  }

  // Redaction helpers
  const SENSITIVE_HEADERS = ['authorization', 'cookie', 'x-api-key', 'set-cookie'];
  const TOKEN_PATTERNS = [
    /\bBearer\s+[A-Za-z0-9\-\._~\+\/]+=*\b/gi,
    /\beyJ[A-Za-z0-9_\-]+?\.[A-Za-z0-9_\-]+?\.[A-Za-z0-9_\-]+?\b/g, // JWT-like
    /\bapi[_-]?key\s*[:=]\s*["']?[A-Za-z0-9\-_]{16,}["']?/gi,
    /\btoken\s*[:=]\s*["']?[A-Za-z0-9\-_]{16,}["']?/gi
  ];
  function redactValue(v) {
    if (!v) return v;
    let s = String(v);
    TOKEN_PATTERNS.forEach(re => { s = s.replace(re, m => m.slice(0, Math.min(6, m.length)) + '****'); });
    return s;
  }
  function redactHeadersLike(h) {
    const obj = {};
    try {
      if (h && typeof h.forEach === 'function') {
        h.forEach((v, k) => { obj[k] = v; });
      } else if (Array.isArray(h)) {
        h.forEach(([k, v]) => { obj[k] = v; });
      } else if (h && typeof h === 'object') {
        Object.keys(h).forEach(k => obj[k] = h[k]);
      }
    } catch (_) { /* noop */ }
    const out = {};
    Object.keys(obj).forEach(k => {
      const lower = k.toLowerCase();
      out[k] = SENSITIVE_HEADERS.includes(lower) ? '***redacted***' : redactValue(obj[k]);
    });
    return out;
  }
  function redactBodyPreview(body) {
    if (body == null) return body;
    try {
      let s = typeof body === 'string' ? body : JSON.stringify(body);
      s = trunc(s, PREVIEW_LIMIT);
      return redactValue(s);
    } catch (_) {
      return '[unserializable body]';
    }
  }

  // Root and styles
  const root = document.createElement('div');
  root.id = 'lc-root';
  root.setAttribute('data-collapsed', settings.collapsed ? '1' : '0');
  Object.assign(root.style, {
    position: 'fixed', left: '0', bottom: '0', width: '100%',
    height: settings.collapsed ? '28px' : `${settings.heightPx}px`,
    background: '#111', color: '#ddd',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
    fontSize: '12px', zIndex: '2147483647', boxSizing: 'border-box',
    borderTop: '2px solid #0f0', display: 'flex', flexDirection: 'column', userSelect: 'text'
  });
  const style = document.createElement('style');
  style.textContent = `
  #lc-root * { box-sizing: border-box; }
  #lc-header { display:flex; align-items:center; gap:8px; padding:4px 8px; background:#0a0a0a; border-bottom:1px solid #222; }
  #lc-status { width:10px; height:10px; border-radius:50%; background:#2ecc71; flex:0 0 auto; }
  #lc-status.red { background:#e74c3c; box-shadow:0 0 6px #e74c3c; }
  #lc-title { font-weight:600; color:#0ff; margin-right:8px; }
  #lc-tabs { display:flex; gap:4px; flex-wrap:wrap; }
  .lc-tab { padding:2px 6px; border:1px solid #333; background:#181818; color:#ddd; cursor:pointer; border-radius:3px; }
  .lc-tab.active { background:#262626; border-color:#555; color:#fff; }
  #lc-actions { margin-left:auto; display:flex; align-items:center; gap:6px; }
  .lc-btn { padding:2px 6px; border:1px solid #333; background:#141414; color:#ddd; cursor:pointer; border-radius:3px; }
  .lc-btn:hover { background:#1f1f1f; }
  #lc-resize { height:5px; cursor:ns-resize; background:transparent; }
  #lc-content { flex:1; overflow:auto; padding:6px; }
  #lc-root[data-collapsed="1"] #lc-content, #lc-root[data-collapsed="1"] #lc-resize, #lc-root[data-collapsed="1"] #lc-tabs { display:none; }
  #lc-root[data-collapsed="1"] { height:28px !important; }
  .lc-log { white-space:pre-wrap; padding:2px 0; }
  .lc-log .ts { color:#999; margin-right:6px; }
  .lc-log.level-log { color:#0f0; }
  .lc-log.level-info { color:#0ff; }
  .lc-log.level-warn { color:#ff0; }
  .lc-log.level-error { color:#f55; }
  .lc-table { width:100%; border-collapse:collapse; }
  .lc-table th, .lc-table td { border-bottom:1px solid #222; padding:4px 6px; text-align:left; vertical-align:top; }
  .status-2xx { color:#2ecc71; }
  .status-3xx { color:#f1c40f; }
  .status-4xx, .status-5xx, .status-0xx { color:#e74c3c; }
  details.lc-row { background:#121212; border:1px solid #222; margin:4px 0; border-radius:4px; }
  details.lc-row > summary { padding:6px 8px; cursor:pointer; display:flex; gap:8px; }
  .lc-kv { font-family:inherit; }
  .lc-kv dt { color:#999; }
  .lc-kv dd { margin:0 0 6px 0; }
  .lc-input { background:#0f0f0f; color:#ddd; border:1px solid #333; border-radius:3px; padding:2px 6px; }
  .lc-badge { padding:0 6px; border-radius:10px; background:#222; color:#ccc; border:1px solid #333; }
  `;
  document.head.appendChild(style);
  document.body.appendChild(root);

  // Hacker style: animated Matrix background and scanlines
  style.textContent += `
  /* Hacker theme extras */
  #lc-root { color:#dfffe0; background:
      radial-gradient(120% 200% at 0% 0%, rgba(0,255,100,0.06), transparent 60%),
      #0b0b0b;
  }
  #lc-root #lc-header, #lc-root #lc-resize, #lc-root #lc-content { position: relative; z-index: 1; }
  #lc-matrix, #lc-scanlines { position:absolute; inset:0; pointer-events:none; }
  #lc-matrix { opacity: .17; z-index:0; }
  #lc-scanlines { z-index:2; opacity:.2; background: repeating-linear-gradient(to bottom, rgba(0,255,0,0.06) 0 2px, rgba(0,0,0,0) 2px 4px); animation: lc-scan 6s linear infinite; mix-blend-mode: screen; }
  @keyframes lc-scan { from { background-position-y:0; } to { background-position-y: 4px; } }
  #lc-root { animation: lc-glow 3s ease-in-out infinite; }
  @keyframes lc-glow { 0%,100% { box-shadow: 0 0 6px rgba(0,255,0,.35), inset 0 0 8px rgba(0,255,0,.08);} 50% { box-shadow: 0 0 18px rgba(0,255,0,.6), inset 0 0 16px rgba(0,255,0,.12);} }
  #lc-title { color:#7CFF7C; text-shadow: 0 0 12px rgba(0,255,0,.6), 0 0 2px #0f0; animation: lc-flicker 4s infinite; }
  @keyframes lc-flicker { 0%, 97%, 100% { opacity: 1; } 98% { opacity:.6; } 99% { opacity:.85; } }
  .lc-tab.active { color:#9FFF9F; border-color:#19ff19; box-shadow: 0 0 10px rgba(0,255,0,.25) inset; }
  .lc-btn:hover, .lc-tab:hover { border-color:#19ff19; box-shadow: 0 0 8px rgba(0,255,0,.2) inset; }
  #lc-status { box-shadow: 0 0 10px rgba(0,255,0,.8); animation: lc-pulse 2.4s infinite; }
  #lc-status.red { background:#ff3b3b; box-shadow: 0 0 12px #ff3b3b; animation: lc-pulse 0.9s infinite; }
  @keyframes lc-pulse { 0% { transform: scale(1); } 50% { transform: scale(1.08);} 100% { transform: scale(1);} }
  #lc-content::-webkit-scrollbar { height:8px; width:8px; }
  #lc-content::-webkit-scrollbar-thumb { background: #0f0; border-radius: 4px; box-shadow: 0 0 6px rgba(0,255,0,.4) inset; }
  #lc-content::-webkit-scrollbar-track { background: #111; }
  `;

  const matrixCanvas = document.createElement('canvas');
  matrixCanvas.id = 'lc-matrix';
  const scanlines = document.createElement('div');
  scanlines.id = 'lc-scanlines';
  root.appendChild(matrixCanvas);
  root.appendChild(scanlines);

  // Matrix "digital rain" animation
  let matrixAnimationId = null;
  let matrixFontSize = 14;
  let matrixCols = [];
  let matrixCtx = null;
  let matrixResizeObs = null;
  const matrixChars = '01アイウエオカキクケコサシスセソタチツテトナニヌネノABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

  function matrixResize() {
    try {
      const dpr = window.devicePixelRatio || 1;
      const rect = root.getBoundingClientRect();
      matrixCanvas.style.width = rect.width + 'px';
      matrixCanvas.style.height = rect.height + 'px';
      matrixCanvas.width = Math.max(1, Math.floor(rect.width * dpr));
      matrixCanvas.height = Math.max(1, Math.floor(rect.height * dpr));
      matrixCtx = matrixCanvas.getContext('2d');
      matrixCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      matrixCtx.font = matrixFontSize + 'px ' + getComputedStyle(root).fontFamily;
      const cols = Math.max(1, Math.ceil(rect.width / matrixFontSize));
      matrixCols = new Array(cols).fill(0).map(() => -Math.floor(Math.random() * 40));
    } catch(_) {}
  }

  function matrixFrame() {
    if (!matrixCtx) { matrixAnimationId = requestAnimationFrame(matrixFrame); return; }
    const h = root.getBoundingClientRect().height;
    matrixCtx.fillStyle = 'rgba(0, 12, 0, 0.20)';
    matrixCtx.fillRect(0, 0, matrixCanvas.width, matrixCanvas.height);
    matrixCtx.fillStyle = '#00ff66';
    matrixCtx.shadowColor = 'rgba(0,255,128,0.7)';
    matrixCtx.shadowBlur = 8;
    for (let i = 0; i < matrixCols.length; i++) {
      const x = i * matrixFontSize;
      const y = matrixCols[i] * matrixFontSize;
      const ch = matrixChars.charAt(Math.floor(Math.random() * matrixChars.length));
      matrixCtx.fillText(ch, x, y);
      if (y > h + Math.random() * 800) {
        matrixCols[i] = -Math.random() * 20;
      } else {
        matrixCols[i] += 0.5 + Math.random() * 0.3;
      }
    }
    matrixAnimationId = requestAnimationFrame(matrixFrame);
  }

  function startMatrix() {
    if (matrixAnimationId) return;
    matrixResize();
    matrixAnimationId = requestAnimationFrame(matrixFrame);
  }
  function stopMatrix() {
    if (!matrixAnimationId) return;
    cancelAnimationFrame(matrixAnimationId);
    matrixAnimationId = null;
  }
  function updateMatrixRunning() {
    if (settings.collapsed || root.style.display === 'none') stopMatrix();
    else startMatrix();
  }

  try {
    matrixResizeObs = new ResizeObserver(() => matrixResize());
    matrixResizeObs.observe(root);
  } catch(_) {
    window.addEventListener('resize', matrixResize);
  }
  // start animation
  startMatrix();

  // Header
  const header = document.createElement('div'); header.id = 'lc-header';
  const statusDot = document.createElement('div'); statusDot.id = 'lc-status';
  const title = document.createElement('div'); title.id = 'lc-title'; title.textContent = 'The Matrix Console';
  const tabs = document.createElement('div'); tabs.id = 'lc-tabs';
  const actions = document.createElement('div'); actions.id = 'lc-actions';

  root.appendChild(header);
  const resizeBar = document.createElement('div'); resizeBar.id = 'lc-resize';
  const content = document.createElement('div'); content.id = 'lc-content';
  root.appendChild(resizeBar);
  root.appendChild(content);

  header.appendChild(statusDot);
  header.appendChild(title);
  header.appendChild(tabs);
  header.appendChild(actions);

  // Visibility and render flags
  function isVisible() {
    return root.style.display !== 'none' && root.getAttribute('data-collapsed') !== '1';
  }
  let logsNeedsRender = false;
  let networkNeedsRender = false;
  let networkRaf = null;
  let sessionTimer = null;

  // Tabs
  const TAB_NAMES = ['Logs', 'Network', 'Storage', 'Cookies', 'Session'];
  const tabBtns = {};
  TAB_NAMES.forEach(name => {
    const btn = document.createElement('button');
    btn.className = 'lc-tab';
    btn.textContent = name;
    btn.addEventListener('click', () => setActiveTab(name));
    tabs.appendChild(btn);
    tabBtns[name] = btn;
  });

  // Action buttons
  const badgeErrors = document.createElement('span'); badgeErrors.className = 'lc-badge'; badgeErrors.title = 'Glitches/Failed';
  const btnClearLogs = document.createElement('button'); btnClearLogs.className = 'lc-btn'; btnClearLogs.textContent = 'Clear Logs';
  const btnClearCache = document.createElement('button'); btnClearCache.className = 'lc-btn'; btnClearCache.textContent = 'Clear Cache';
  const btnCollapse = document.createElement('button'); btnCollapse.className = 'lc-btn'; btnCollapse.textContent = 'Collapse';

  actions.appendChild(badgeErrors);
  actions.appendChild(btnClearLogs);
  actions.appendChild(btnClearCache);
  actions.appendChild(btnCollapse);

  // Pill labeling per state (Matrix)
  function updatePillButtonLabel() {
    if (settings.collapsed) {
      btnCollapse.textContent = 'Red Pill';
      btnCollapse.title = 'Face the truth (expand console)';
    } else {
      btnCollapse.textContent = 'Blue Pill';
      btnCollapse.title = 'Return to the status quo (collapse console)';
    }
  }
  updatePillButtonLabel();

  // Panels
  const panelLogs = document.createElement('div');
  const panelNetwork = document.createElement('div');
  const panelStorage = document.createElement('div');
  const panelCookies = document.createElement('div');
  const panelSession = document.createElement('div');

  function renderPanels() {
    content.innerHTML = '';
    if (settings.activeTab === 'Logs') {
      content.appendChild(panelLogs);
    } else if (settings.activeTab === 'Network') {
      content.appendChild(panelNetwork);
    } else if (settings.activeTab === 'Storage') {
      content.appendChild(panelStorage);
    } else if (settings.activeTab === 'Cookies') {
      content.appendChild(panelCookies);
    } else if (settings.activeTab === 'Session') {
      content.appendChild(panelSession);
    }
  }

  function setActiveTab(name) {
    settings.activeTab = name;
    Object.values(tabBtns).forEach(b => b.classList.remove('active'));
    tabBtns[name].classList.add('active');
    persist();
    renderPanels();
    if (name === 'Logs') {
      if (logsNeedsRender) { renderLogsPanel(); logsNeedsRender = false; }
      if (settings.autoscroll) panelLogs.scrollTop = panelLogs.scrollHeight;
    } else if (name === 'Network') {
      if (networkNeedsRender) { renderNetworkPanel(); networkNeedsRender = false; }
    } else if (name === 'Session') {
      renderSessionPanel();
      sessionTick(true);
    }
  }

  // Logs panel
  let logsListEl = document.createElement('div');
  let autoscrollToggle = document.createElement('label');
  const autoscrollCheckbox = document.createElement('input'); autoscrollCheckbox.type = 'checkbox'; autoscrollCheckbox.checked = settings.autoscroll;
  autoscrollCheckbox.addEventListener('change', () => { settings.autoscroll = autoscrollCheckbox.checked; persist(); });
  autoscrollToggle.append('Autoscroll ', autoscrollCheckbox);
  panelLogs.appendChild(autoscrollToggle);
  panelLogs.appendChild(logsListEl);

  function renderLogsPanel() {
    logsListEl.innerHTML = '';
    const start = Math.max(0, state.logs.length - MAX_ENTRIES);
    for (let i = start; i < state.logs.length; i++) {
      const entry = state.logs[i];
      const line = document.createElement('div');
      line.className = `lc-log level-${entry.level}`;
      const ts = document.createElement('span'); ts.className = 'ts'; ts.textContent = `[${timeStr(entry.time)}]`;
      const msg = document.createElement('span'); msg.textContent = entry.text;
      line.appendChild(ts); line.appendChild(msg);
      logsListEl.appendChild(line);
    }
    if (settings.autoscroll) panelLogs.scrollTop = panelLogs.scrollHeight;
  }

  function addLog(level, args) {
    const text = args.map(a => {
      try {
        if (typeof a === 'string') return a;
        if (a instanceof Node) return `[Node ${a.nodeName}]`;
        return JSON.stringify(a, null, 2);
      } catch (_) { return String(a); }
    }).join(' ');
    const entry = { time: new Date(), level, text };
    state.logs.push(entry);
    if (state.logs.length > MAX_ENTRIES) state.logs.shift();

    // If panel visible and active, append incrementally; else mark dirty to rebuild later
    if (isVisible() && settings.activeTab === 'Logs') {
      const line = document.createElement('div');
      line.className = `lc-log level-${level}`;
      const ts = document.createElement('span'); ts.className = 'ts'; ts.textContent = `[${timeStr(entry.time)}]`;
      const msg = document.createElement('span'); msg.textContent = entry.text;
      line.appendChild(ts); line.appendChild(msg);
      logsListEl.appendChild(line);
      if (settings.autoscroll) panelLogs.scrollTop = panelLogs.scrollHeight;
    } else {
      logsNeedsRender = true;
    }
  }

  // Error indicator and badges
  function setErrorFlag() {
    state.errorFlag = true;
    statusDot.classList.add('red');
    updateBadges();
  }
  function resetErrorFlag() {
    state.errorFlag = false;
    statusDot.classList.remove('red');
    updateBadges();
  }
  function errorCount() {
    const netFailed = state.requests.filter(r => !r.ok).length;
    const logErrors = state.logs.filter(l => l.level === 'error').length;
    return netFailed + logErrors;
  }
  function updateBadges() {
    const cnt = errorCount();
    badgeErrors.textContent = `Glitches ${cnt}`;
  }

  // Clear logs
  btnClearLogs.addEventListener('click', () => {
    state.logs = [];
    logsListEl.innerHTML = '';
    resetErrorFlag();
    updateBadges();
  });

  // Cookie utilities
  function deleteCookieByName(name) {
    const paths = (() => {
      const parts = location.pathname.split('/').filter(Boolean);
      const variants = ['/'];
      let acc = '';
      for (const p of parts) {
        acc += '/' + p;
        variants.push(acc);
      }
      return Array.from(new Set(variants));
    })();
    const expires = 'Thu, 01 Jan 1970 00:00:00 GMT';
    paths.forEach(p => {
      document.cookie = `${name}=; expires=${expires}; path=${p}`;
      document.cookie = `${name}=; expires=${expires}; path=${p}; domain=${location.hostname}`;
    });
  }
  function clearAllCookies() {
    const names = (document.cookie || '').split(';').map(c => c.split('=')[0]?.trim()).filter(Boolean);
    names.forEach(n => deleteCookieByName(n));
  }

  // Clear cache (localStorage, sessionStorage, cookies)
  btnClearCache.addEventListener('click', () => {
    try { localStorage.clear(); } catch (_) { /* noop */ }
    try { sessionStorage.clear(); } catch (_) { /* noop */ }
    try { clearAllCookies(); } catch (_) { /* noop */ }
    addLog('info', ['Cache cleared: localStorage, sessionStorage, cookies']);
    renderStoragePanel();
    renderCookiesPanel();
  });

  // Collapse
  function setCollapsed(flag) {
    settings.collapsed = flag;
    root.setAttribute('data-collapsed', flag ? '1' : '0');
    if (!flag) root.style.height = `${settings.heightPx}px`;
    persist();
    // start/stop Matrix when panel visibility changes
    try { updateMatrixRunning(); } catch(_) {}
  }
  btnCollapse.addEventListener('click', () => { setCollapsed(!settings.collapsed); try { updatePillButtonLabel(); } catch(_) {} });

  // Resize
  let resizing = false, startY = 0, startH = 0;
  resizeBar.addEventListener('mousedown', (e) => {
    resizing = true; startY = e.clientY; startH = root.getBoundingClientRect().height;
    e.preventDefault();
  });
  function onMouseMove(e) {
    if (!resizing) return;
    const dy = startY - e.clientY;
    const newH = Math.max(120, Math.min(window.innerHeight * 0.9, startH + dy));
    settings.heightPx = Math.round(newH);
    root.style.height = `${settings.heightPx}px`;
    // keep Matrix canvas in sync during drag-resize
    try { matrixResize(); } catch(_) {}
  }
  function onMouseUp() {
    if (resizing) { resizing = false; persist(); }
  }
  window.addEventListener('mousemove', onMouseMove);
  window.addEventListener('mouseup', onMouseUp);

  // Keyboard toggle Ctrl+`
  function onKeyDown(e) {
    if (e.ctrlKey && (e.key === '`' || e.code === 'Backquote')) {
      const willShow = root.style.display === 'none';
      if (willShow) {
        root.style.display = 'flex';
        // Flush pending renders when becoming visible
        if (logsNeedsRender) { renderLogsPanel(); logsNeedsRender = false; }
        if (networkNeedsRender) { renderNetworkPanel(); networkNeedsRender = false; }
        if (settings.activeTab === 'Session') { renderSessionPanel(); sessionTick(true); }
      } else {
        root.style.display = 'none';
      }
      // keep Matrix animation in sync with visibility toggle
      try { updateMatrixRunning(); } catch(_) {}
      e.preventDefault();
    }
  }
  window.addEventListener('keydown', onKeyDown);

  // Storage panel
  function renderStoragePanel() {
    panelStorage.innerHTML = '';
    const header = document.createElement('div');
    const filterInput = document.createElement('input'); filterInput.className = 'lc-input'; filterInput.placeholder = 'Filter keys...';
    const exportBtn = document.createElement('button'); exportBtn.className = 'lc-btn'; exportBtn.textContent = 'Export JSON';
    header.appendChild(filterInput); header.appendChild(exportBtn);
    panelStorage.appendChild(header);
    const list = document.createElement('table'); list.className = 'lc-table';
    const thead = document.createElement('thead'); thead.innerHTML = '<tr><th>Key</th><th>Value</th><th></th></tr>';
    const tbody = document.createElement('tbody');
    list.appendChild(thead); list.appendChild(tbody);
    panelStorage.appendChild(list);

    function rows() {
      tbody.innerHTML = '';
      const q = (filterInput.value || '').toLowerCase();
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key) continue;
        if (q && !key.toLowerCase().includes(q)) continue;
        let val = '';
        try { val = localStorage.getItem(key); } catch (_) { /* noop */ }
        const tr = document.createElement('tr');
        const tdK = document.createElement('td'); tdK.textContent = key;
        const tdV = document.createElement('td'); tdV.textContent = trunc(val, 2000);
        const tdA = document.createElement('td');
        const btnCopy = document.createElement('button'); btnCopy.className = 'lc-btn'; btnCopy.textContent = 'Copy';
        btnCopy.addEventListener('click', () => navigator.clipboard?.writeText(val ?? '').catch(() => {}));
        tdA.appendChild(btnCopy);
        tr.appendChild(tdK); tr.appendChild(tdV); tr.appendChild(tdA);
        tbody.appendChild(tr);
      }
    }
    filterInput.addEventListener('input', rows);
    exportBtn.addEventListener('click', () => {
      const obj = {};
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        try { obj[key] = localStorage.getItem(key); } catch (_) { /* noop */ }
      }
      const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `localStorage-${location.hostname}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    });
    rows();
  }

  // Cookies panel
  function parseCookies() {
    const list = [];
    const raw = document.cookie || '';
    if (!raw) return list;
    raw.split(';').forEach(pair => {
      const idx = pair.indexOf('=');
      if (idx < 0) return;
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1);
      list.push({ name, value });
    });
    return list;
  }
  function setCookie({ name, value, path = '/', days = 30, secure = false, sameSite = 'Lax' }) {
    const parts = [`${name}=${value}`, `path=${path}`];
    if (Number.isFinite(days)) {
      const d = new Date(); d.setDate(d.getDate() + days);
      parts.push(`expires=${d.toUTCString()}`);
    }
    if (secure) parts.push('secure');
    if (sameSite) parts.push(`samesite=${sameSite}`);
    document.cookie = parts.join('; ');
  }
  function renderCookiesPanel() {
    panelCookies.innerHTML = '';
    const form = document.createElement('div');
    const inputName = document.createElement('input'); inputName.className = 'lc-input'; inputName.placeholder = 'name';
    const inputValue = document.createElement('input'); inputValue.className = 'lc-input'; inputValue.placeholder = 'value';
    const inputPath = document.createElement('input'); inputPath.className = 'lc-input'; inputPath.placeholder = 'path (default /)';
    const inputDays = document.createElement('input'); inputDays.className = 'lc-input'; inputDays.placeholder = 'days (default 30)'; inputDays.type = 'number';
    const chkSecure = document.createElement('input'); chkSecure.type = 'checkbox';
    const btnSet = document.createElement('button'); btnSet.className = 'lc-btn'; btnSet.textContent = 'Add/Update';
    const note = document.createElement('div'); note.style.color = '#999'; note.textContent = 'Note: HttpOnly cookies are not visible/editable from JS.';
    form.append(inputName, inputValue, inputPath, inputDays, chkSecure, document.createTextNode(' secure '), btnSet);
    panelCookies.appendChild(form);
    panelCookies.appendChild(note);

    btnSet.addEventListener('click', () => {
      if (!inputName.value) return;
      setCookie({
        name: inputName.value,
        value: inputValue.value,
        path: inputPath.value || '/',
        days: inputDays.value ? parseInt(inputDays.value, 10) : 30,
        secure: chkSecure.checked
      });
      renderCookiesPanel();
    });

    const table = document.createElement('table'); table.className = 'lc-table';
    const thead = document.createElement('thead'); thead.innerHTML = '<tr><th>Name</th><th>Value</th><th>Actions</th></tr>';
    const tbody = document.createElement('tbody');
    table.appendChild(thead); table.appendChild(tbody);
    panelCookies.appendChild(table);

    const cookies = parseCookies();
    cookies.forEach(c => {
      const tr = document.createElement('tr');
      const tdN = document.createElement('td'); tdN.textContent = c.name;
      const tdV = document.createElement('td'); tdV.textContent = trunc(c.value, 200);
      const tdA = document.createElement('td');
      const btnDel = document.createElement('button'); btnDel.className = 'lc-btn'; btnDel.textContent = 'Delete';
      btnDel.addEventListener('click', () => { deleteCookieByName(c.name); renderCookiesPanel(); });
      tdA.appendChild(btnDel);
      tr.appendChild(tdN); tr.appendChild(tdV); tr.appendChild(tdA);
      tbody.appendChild(tr);
    });
  }

  // Session panel
  const AUTH_KEY_RE = /(auth|token|session|sid|jwt|bearer)/i;
  const SESSION_ID_RE = /(session(id)?|sid|jsessionid|connect\.sid|phpsessid)/i;
  let sessionStartedEl, sessionElapsedEl, sessionRemainingEl, sessionTTLInput, sessionCleanupChk;
  let sessionIdsContainer;

  function collectSessionIds() {
    const ids = [];
    try {
      const cookies = parseCookies();
      cookies.forEach(c => {
        if (SESSION_ID_RE.test(c.name)) {
          ids.push({ source: 'cookie', name: c.name, value: c.value });
        }
      });
    } catch(_) {}
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && SESSION_ID_RE.test(k)) {
          let v = '';
          try { v = localStorage.getItem(k); } catch(_) {}
          ids.push({ source: 'localStorage', name: k, value: v });
        }
      }
    } catch(_) {}
    try {
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i);
        if (k && SESSION_ID_RE.test(k)) {
          let v = '';
          try { v = sessionStorage.getItem(k); } catch(_) {}
          ids.push({ source: 'sessionStorage', name: k, value: v });
        }
      }
    } catch(_) {}
    return ids;
  }

  function renderSessionIds() {
    if (!sessionIdsContainer) return;
    sessionIdsContainer.innerHTML = '';
    const ids = collectSessionIds();
    const title = document.createElement('div');
    title.style.marginTop = '8px';
    title.style.color = '#999';
    title.textContent = 'Session IDs (detected)';
    sessionIdsContainer.appendChild(title);
    const table = document.createElement('table'); table.className = 'lc-table';
    const thead = document.createElement('thead'); thead.innerHTML = '<tr><th>Source</th><th>Name</th><th>Value</th><th></th></tr>';
    const tbody = document.createElement('tbody');
    table.appendChild(thead); table.appendChild(tbody);
    sessionIdsContainer.appendChild(table);
    ids.forEach(it => {
      const tr = document.createElement('tr');
      const tdS = document.createElement('td'); tdS.textContent = it.source;
      const tdN = document.createElement('td'); tdN.textContent = it.name;
      const tdV = document.createElement('td'); tdV.textContent = trunc(it.value ?? '', 200);
      const tdA = document.createElement('td');
      const btnCopy = document.createElement('button'); btnCopy.className = 'lc-btn'; btnCopy.textContent = 'Copy';
      btnCopy.addEventListener('click', () => navigator.clipboard?.writeText(it.value ?? '').catch(() => {}));
      tdA.appendChild(btnCopy);
      tr.append(tdS, tdN, tdV, tdA);
      tbody.appendChild(tr);
    });
    if (ids.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4; td.style.color = '#777'; td.textContent = 'No session IDs detected';
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
  }

  function formatHMS(totalSeconds) {
    totalSeconds = Math.max(0, Math.floor(totalSeconds));
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    const s = Math.floor(totalSeconds % 60);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(h)}:${pad(m)}:${pad(s)}`;
  }

  function clearAuthLikeStorage() {
    try {
      const keysLS = [];
      for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (AUTH_KEY_RE.test(k)) keysLS.push(k); }
      keysLS.forEach(k => { try { localStorage.removeItem(k); } catch(_) {} });
    } catch(_) {}
    try {
      const keysSS = [];
      for (let i = 0; i < sessionStorage.length; i++) { const k = sessionStorage.key(i); if (AUTH_KEY_RE.test(k)) keysSS.push(k); }
      keysSS.forEach(k => { try { sessionStorage.removeItem(k); } catch(_) {} });
    } catch(_) {}
    try {
      const cookies = parseCookies();
      cookies.forEach(c => { if (AUTH_KEY_RE.test(c.name)) deleteCookieByName(c.name); });
    } catch(_) {}
  }

  function expireSession(manual = true) {
    if (state.session.expired) {
      addLog('warn', ['Session already expired']);
    } else {
      if (state.session.cleanupOnExpire) clearAuthLikeStorage();
      addLog('warn', [`Session expired ${manual ? '(manual)' : '(auto)'}${state.session.cleanupOnExpire ? ' + cleanup' : ''}`]);
      setErrorFlag();
      state.session.expired = true;
      try { window.dispatchEvent(new CustomEvent('lc-session-expired', { detail: { manual } })); } catch(_) {}
    }
    if (settings.activeTab === 'Session') renderSessionPanel();
  }

  function renderSessionPanel() {
    panelSession.innerHTML = '';
    const wrap = document.createElement('div');

    const row1 = document.createElement('div');
    sessionStartedEl = document.createElement('span');
    sessionElapsedEl = document.createElement('span');
    sessionRemainingEl = document.createElement('span');
    sessionStartedEl.style.marginRight = '12px';
    sessionElapsedEl.style.marginRight = '12px';
    sessionRemainingEl.style.marginRight = '12px';
    row1.append(
      document.createTextNode('Started: '), sessionStartedEl,
      document.createTextNode('  Elapsed: '), sessionElapsedEl,
      document.createTextNode('  Remaining: '), sessionRemainingEl
    );

    const row2 = document.createElement('div'); row2.style.marginTop = '8px';
    sessionTTLInput = document.createElement('input'); sessionTTLInput.type = 'number'; sessionTTLInput.min = '0'; sessionTTLInput.placeholder = 'TTL (minutes)';
    sessionTTLInput.className = 'lc-input';
    if (state.session.ttlMin != null) sessionTTLInput.value = String(state.session.ttlMin);
    const btnSetTTL = document.createElement('button'); btnSetTTL.className = 'lc-btn'; btnSetTTL.textContent = 'Set TTL';
    const btnStartNow = document.createElement('button'); btnStartNow.className = 'lc-btn'; btnStartNow.textContent = 'Start Now';
    const btnExpireNow = document.createElement('button'); btnExpireNow.className = 'lc-btn'; btnExpireNow.textContent = 'Expire Now';
    sessionCleanupChk = document.createElement('input'); sessionCleanupChk.type = 'checkbox'; sessionCleanupChk.checked = !!state.session.cleanupOnExpire;
    const cleanupLbl = document.createElement('label'); cleanupLbl.style.marginLeft = '8px'; cleanupLbl.append(sessionCleanupChk, document.createTextNode(' cleanup auth cookies/storage on expire'));

    row2.append(sessionTTLInput, btnSetTTL, btnStartNow, btnExpireNow, cleanupLbl);

    wrap.append(row1, row2);
    panelSession.appendChild(wrap);

    // Session IDs (cookies/localStorage/sessionStorage) viewer
    sessionIdsContainer = document.createElement('div');
    panelSession.appendChild(sessionIdsContainer);
    renderSessionIds();

    btnSetTTL.addEventListener('click', () => {
      const v = Number(sessionTTLInput.value);
      state.session.ttlMin = Number.isFinite(v) && v > 0 ? v : null;
      state.session.expired = false;
      persistSession();
      renderSessionPanel();
    });
    btnStartNow.addEventListener('click', () => {
      state.session.start = Date.now();
      state.session.expired = false;
      persistSession();
      renderSessionPanel();
    });
    btnExpireNow.addEventListener('click', () => {
      expireSession(true);
    });
    sessionCleanupChk.addEventListener('change', () => {
      state.session.cleanupOnExpire = !!sessionCleanupChk.checked;
      persistSession();
    });

    sessionTick(true);
  }

  function sessionTick(force = false) {
    const now = Date.now();
    const elapsedMs = now - state.session.start;
    if (state.session.ttlMin && !state.session.expired && elapsedMs >= state.session.ttlMin * 60000) {
      expireSession(false);
    }
    if (!force && (settings.activeTab !== 'Session' || !isVisible())) return;

    if (sessionStartedEl) {
      const d = new Date(state.session.start);
      sessionStartedEl.textContent = `${d.toLocaleDateString()} ${d.toLocaleTimeString()}`;
    }
    if (sessionElapsedEl) {
      sessionElapsedEl.textContent = formatHMS(elapsedMs / 1000);
    }
    if (sessionRemainingEl) {
      if (state.session.ttlMin) {
        const remainingMs = state.session.ttlMin * 60000 - elapsedMs;
        sessionRemainingEl.textContent = remainingMs <= 0 ? '00:00:00' : formatHMS(remainingMs / 1000);
        sessionRemainingEl.style.color = remainingMs <= 0 ? '#e74c3c' : (remainingMs <= 60000 ? '#f1c40f' : '#ccc');
      } else {
        sessionRemainingEl.textContent = '(no TTL)';
        sessionRemainingEl.style.color = '#777';
      }
    }
  }

  // Network panel rendering
  function statusClass(s) {
    if (s === 0) return '0xx';
    if (s >= 500) return '5xx';
    if (s >= 400) return '4xx';
    if (s >= 300) return '3xx';
    if (s >= 200) return '2xx';
    return '0xx';
  }
  function scheduleNetworkRender() {
    if (!isVisible() || settings.activeTab !== 'Network') { networkNeedsRender = true; return; }
    if (networkRaf) return;
    networkRaf = requestAnimationFrame(() => {
      renderNetworkPanel();
      networkRaf = null;
      networkNeedsRender = false;
    });
  }
  function addRequest(entry) {
    state.requests.push(entry);
    if (state.requests.length > MAX_ENTRIES) state.requests.shift();
    if (!entry.ok) setErrorFlag();
    scheduleNetworkRender();
    updateBadges();
  }
  function renderNetworkPanel() {
    panelNetwork.innerHTML = '';
    // Filters
    const filterWrap = document.createElement('div');
    const sel = document.createElement('select'); sel.className = 'lc-input';
    ['all', '2xx', '3xx', '4xx', '5xx', '0xx'].forEach(c => {
      const o = document.createElement('option'); o.value = c; o.textContent = c;
      sel.appendChild(o);
    });
    const urlFilter = document.createElement('input'); urlFilter.className = 'lc-input'; urlFilter.placeholder = 'Filter URL...';
    filterWrap.appendChild(sel); filterWrap.appendChild(urlFilter);
    panelNetwork.appendChild(filterWrap);

    const container = document.createElement('div');
    panelNetwork.appendChild(container);

    function rows() {
      container.innerHTML = '';
      const filt = sel.value;
      const q = (urlFilter.value || '').toLowerCase();
      state.requests.slice().reverse().forEach(req => {
        const sc = statusClass(req.status);
        if (filt !== 'all' && sc !== filt) return;
        if (q && !req.url.toLowerCase().includes(q)) return;
        const det = document.createElement('details'); det.className = 'lc-row';
        const sum = document.createElement('summary');
        const badge = document.createElement('span'); badge.textContent = req.method; badge.className = 'lc-badge';
        const st = document.createElement('span'); st.textContent = req.status; st.className = `status-${sc}`;
        const u = document.createElement('span'); u.textContent = req.url;
        const dur = document.createElement('span'); dur.textContent = `${req.duration} ms`; dur.style.marginLeft = 'auto'; dur.style.color = '#999';
        sum.append(badge, st, u, dur);
        det.appendChild(sum);

        const pre = document.createElement('div'); pre.style.padding = '8px';
        const reqHead = document.createElement('pre'); reqHead.textContent = `Request headers:\n${JSON.stringify(req.requestHeaders, null, 2)}`;
        const reqBody = document.createElement('pre'); reqBody.textContent = `Request body:\n${redactBodyPreview(req.requestBodyPreview) || ''}`;
        const resHead = document.createElement('pre'); resHead.textContent = `Response headers:\n${JSON.stringify(req.responseHeaders, null, 2)}`;
        const resPrev = document.createElement('pre'); resPrev.textContent = `Response preview:\n${req.responsePreview || ''}`;
        pre.append(reqHead, reqBody, resHead, resPrev);
        det.appendChild(pre);

        container.appendChild(det);
      });
    }
    sel.addEventListener('change', rows);
    urlFilter.addEventListener('input', rows);
    rows();
  }

  // Original refs
  const origConsole = {
    log: console.log, info: console.info, warn: console.warn, error: console.error
  };
  const origFetch = window.fetch;
  const OrigXHR = window.XMLHttpRequest;

  // Console interception with levels
  console.log = (...a) => { origConsole.log(...a); addLog('log', a); };
  console.info = (...a) => { origConsole.info(...a); addLog('info', a); };
  console.warn = (...a) => { origConsole.warn(...a); addLog('warn', a); };
  console.error = (...a) => { origConsole.error(...a); addLog('error', a); setErrorFlag(); };

  // Error capture
  function onWindowError(e) {
    addLog('error', [`Glitch: ${e.message} at ${e.filename}:${e.lineno}:${e.colno}\n${e.error?.stack || ''}`]);
    setErrorFlag();
  }
  function onUnhandledRejection(e) {
    addLog('error', [`Glitch: ${e.reason && (e.reason.stack || e.reason.message) || String(e.reason)}`]);
    setErrorFlag();
  }
  window.addEventListener('error', onWindowError);
  window.addEventListener('unhandledrejection', onUnhandledRejection);

  // fetch interceptor
  window.fetch = async function (input, init) {
    const start = performance.now();
    try {
      let method = 'GET', url = '';
      let requestHeaders = {};
      let requestBodyPreview;
      if (input instanceof Request) {
        url = input.url;
        method = input.method || method;
        requestHeaders = redactHeadersLike(input.headers);
      } else {
        url = typeof input === 'string' ? input : (input?.url || String(input));
      }
      if (init) {
        if (init.method) method = init.method;
        if (init.headers) requestHeaders = redactHeadersLike(init.headers);
        if (init.body) {
          if (typeof init.body === 'string') requestBodyPreview = redactBodyPreview(init.body);
          else if (init.body instanceof URLSearchParams) requestBodyPreview = redactBodyPreview(init.body.toString());
          else requestBodyPreview = '[non-string body]';
        }
      }
      const res = await origFetch.apply(this, arguments);
      const duration = Math.round(performance.now() - start);
      const status = res.status || 0;
      const ok = res.ok;
      let responseHeaders = {};
      try { res.headers && res.headers.forEach((v, k) => { responseHeaders[k] = SENSITIVE_HEADERS.includes(k.toLowerCase()) ? '***redacted***' : v; }); } catch (_) { /* noop */ }
      let responsePreview = '';
      try {
        const ct = res.headers.get('content-type') || '';
        const clone = res.clone();
        if (ct.includes('application/json')) {
          const j = await clone.json();
          responsePreview = trunc(JSON.stringify(j, null, 2), PREVIEW_LIMIT);
          responsePreview = redactValue(responsePreview);
        } else {
          const t = await clone.text();
          responsePreview = trunc(t, PREVIEW_LIMIT);
          responsePreview = redactValue(responsePreview);
        }
      } catch (_) {
        responsePreview = '[unavailable preview]';
      }
      addRequest({ type: 'fetch', time: new Date(), method, url, status, duration, ok, requestHeaders, responseHeaders, requestBodyPreview, responsePreview });
      return res;
    } catch (err) {
      const duration = Math.round(performance.now() - start);
      addRequest({ type: 'fetch', time: new Date(), method: 'GET', url: String(input), status: 0, duration, ok: false, requestHeaders: {}, responseHeaders: {}, requestBodyPreview: undefined, responsePreview: String(err) });
      setErrorFlag();
      throw err;
    }
  };

  // XHR interceptor
  (function wrapXHR() {
    function XHR() {
      const xhr = new OrigXHR();
      let method = 'GET', url = '', start = 0;
      let requestBodyPreview;
      const origOpen = xhr.open;
      const origSend = xhr.send;
      xhr.open = function (m, u) {
        method = m || 'GET'; url = u || '';
        origOpen.apply(xhr, arguments);
      };
      xhr.send = function (body) {
        start = performance.now();
        if (typeof body === 'string') requestBodyPreview = redactBodyPreview(body);
        else if (body instanceof URLSearchParams) requestBodyPreview = redactBodyPreview(body.toString());
        xhr.addEventListener('loadend', () => {
          const duration = Math.round(performance.now() - start);
          let status = 0;
          try { status = xhr.status || 0; } catch (_) { /* noop */ }
          let responsePreview = '';
          try {
            const ct = xhr.getResponseHeader && xhr.getResponseHeader('content-type') || '';
            if (ct.includes('application/json')) {
              responsePreview = trunc(xhr.responseText || '', PREVIEW_LIMIT);
            } else {
              responsePreview = trunc(xhr.responseText || '', PREVIEW_LIMIT);
            }
            responsePreview = redactValue(responsePreview);
          } catch (_) { /* noop */ }
          const responseHeaders = {};
          try {
            const raw = xhr.getAllResponseHeaders?.() || '';
            raw.trim().split(/[\r\n]+/).forEach(line => {
              const parts = line.split(': ');
              const key = parts.shift(); const value = parts.join(': ');
              if (key) responseHeaders[key] = SENSITIVE_HEADERS.includes(key.toLowerCase()) ? '***redacted***' : value;
            });
          } catch (_) { /* noop */ }
          addRequest({ type: 'xhr', time: new Date(), method, url, status, duration, ok: status >= 200 && status < 400, requestHeaders: {}, responseHeaders, requestBodyPreview, responsePreview });
        });
        origSend.apply(xhr, arguments);
      };
      return xhr;
    }
    window.XMLHttpRequest = XHR;
  })();

  // Teardown/unpatch
  function LocalConsoleOverlayTeardown() {
    try { console.log = origConsole.log; console.info = origConsole.info; console.warn = origConsole.warn; console.error = origConsole.error; } catch(_) {}
    try { window.fetch = origFetch; } catch(_) {}
    try { window.XMLHttpRequest = OrigXHR; } catch(_) {}
    try { window.removeEventListener('mousemove', onMouseMove); } catch(_) {}
    try { window.removeEventListener('mouseup', onMouseUp); } catch(_) {}
    try { window.removeEventListener('keydown', onKeyDown); } catch(_) {}
    try { window.removeEventListener('error', onWindowError); } catch(_) {}
    try { window.removeEventListener('unhandledrejection', onUnhandledRejection); } catch(_) {}
    try { if (networkRaf) cancelAnimationFrame(networkRaf); } catch(_) {}
    try { if (sessionTimer) clearInterval(sessionTimer); } catch(_) {}
    // Stop hacker-style animations and remove layers
    try { if (matrixAnimationId) cancelAnimationFrame(matrixAnimationId); } catch(_) {}
    try { matrixResizeObs && matrixResizeObs.disconnect && matrixResizeObs.disconnect(); } catch(_) {}
    try { document.getElementById('lc-scanlines')?.remove(); } catch(_) {}
    try { document.getElementById('lc-matrix')?.remove(); } catch(_) {}
    try { style.remove(); } catch(_) {}
    try { root.remove(); } catch(_) {}
  }
  window.LocalConsoleOverlayTeardown = LocalConsoleOverlayTeardown;

  // Initial render
  renderSessionPanel();
  setActiveTab(settings.activeTab);
  renderStoragePanel();
  renderCookiesPanel();
  updateBadges();
  sessionTimer = setInterval(sessionTick, 1000);

  // Starter log
  addLog('info', ['📟 Welcome to the real world.']);
})();
