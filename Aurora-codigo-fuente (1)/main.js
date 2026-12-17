const { app, BrowserWindow, WebContentsView, ipcMain, Menu, session, shell, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const NAME = 'Aurora';
const PAGES = pathToFileURL(path.join(__dirname, 'pages.html')).href;
const NEWTAB = PAGES + '#newtab';
const ENGINES = {
  google: 'https://www.google.com/search?q=',
  bing: 'https://www.bing.com/search?q=',
  duckduckgo: 'https://duckduckgo.com/?q=',
  youtube: 'https://www.youtube.com/results?search_query=',
  wikipedia: 'https://es.wikipedia.org/w/index.php?search='
};

/* ---------- datos persistentes ---------- */
let store = { bookmarks: [], history: [], downloads: [], settings: { engine: 'google', showBookmarks: true, home: '' } };
const dataFile = () => path.join(app.getPath('userData'), 'aurora-data.json');
function load() {
  try {
    const d = JSON.parse(fs.readFileSync(dataFile(), 'utf8'));
    store = { ...store, ...d, settings: { ...store.settings, ...d.settings } };
    store.downloads.forEach(x => { if (x.state === 'progressing') x.state = 'interrupted'; });
  } catch {}
}
let saveT;
function save() { clearTimeout(saveT); saveT = setTimeout(() => { try { fs.writeFileSync(dataFile(), JSON.stringify(store)); } catch {} }, 400); }

/* ---------- utilidades ---------- */
function normalize(input) {
  const t = (input || '').trim();
  if (!t) return NEWTAB;
  const a = t.match(/^aurora:\/\/(\w+)/i);
  if (a) return PAGES + '#' + a[1].toLowerCase();
  if (/^(https?|file|about|chrome|view-source):/i.test(t)) return t;
  if (/^localhost(:\d+)?(\/|$)/i.test(t) || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/|$)/.test(t)) return 'http://' + t;
  if (!/\s/.test(t) && /^[^\s/]+\.[a-z]{2,}(:\d+)?([/?#].*)?$/i.test(t)) return 'https://' + t;
  return (ENGINES[store.settings.engine] || ENGINES.google) + encodeURIComponent(t);
}
function toDisplay(u) {
  if (u.startsWith(PAGES)) { const h = u.split('#')[1] || 'newtab'; return h === 'newtab' ? '' : 'aurora://' + h; }
  return u;
}
const isInternal = u => typeof u === 'string' && u.startsWith(PAGES);
function uniquePath(p) {
  if (!fs.existsSync(p)) return p;
  const { dir, name, ext } = path.parse(p);
  let i = 1; while (fs.existsSync(path.join(dir, `${name} (${i})${ext}`))) i++;
  return path.join(dir, `${name} (${i})${ext}`);
}
function errPage(desc, url) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<!doctype html><meta charset=utf-8><title>No se puede acceder</title><body style="font-family:system-ui;background:#1b1c20;color:#e8e8ec;display:grid;place-items:center;height:100vh;margin:0"><div style="max-width:520px"><div style="font-size:60px">🌐</div><h1 style="font-weight:500">No se puede acceder a este sitio</h1><p style="color:#9a9ca6">${esc(url)}</p><p>${esc(desc)}</p><p style="color:#9a9ca6">Revisa tu conexión a internet y la dirección, y vuelve a intentarlo (F5).</p></div>`;
}

/* ---------- ventanas y pestañas ---------- */
const ctxs = new Map();
const hooked = new WeakSet();
const activeTab = c => c.tabs.find(t => t.id === c.activeId);
const topH = c => 88 + (store.settings.showBookmarks ? 32 : 0) + (c.findOpen ? 40 : 0);
const cur = () => { const w = BrowserWindow.getFocusedWindow(); return w && ctxs.get(w.id); };

function layout(c) {
  const t = activeTab(c);
  if (!t || c.win.isDestroyed()) return;
  const [w, h] = c.win.getContentSize(), y = topH(c);
  t.view.setBounds({ x: 0, y, width: w, height: Math.max(0, h - y) });
}
function sendState(c) {
  if (c.win.isDestroyed()) return;
  const a = activeTab(c);
  const suggest = [...store.bookmarks.map(b => ({ url: b.url, title: b.title })), ...store.history.slice(0, 80).map(h => ({ url: h.url, title: h.title }))];
  c.win.webContents.send('state', {
    activeId: c.activeId, incognito: c.incognito, findOpen: c.findOpen,
    bookmarks: store.bookmarks, settings: store.settings, suggest,
    starred: !!a && store.bookmarks.some(b => b.url === a.url),
    tabs: c.tabs.map(t => {
      const nh = t.view.webContents.navigationHistory;
      return { id: t.id, title: t.title, favicon: t.favicon, loading: t.loading, url: toDisplay(t.url), canBack: nh.canGoBack(), canForward: nh.canGoForward() };
    })
  });
  if (a) c.win.setTitle(`${a.title || 'Nueva pestaña'} - ${NAME}${c.incognito ? ' (incógnito)' : ''}`);
}
function refreshAll() { for (const c of ctxs.values()) { layout(c); sendState(c); } }

function hookDownloads(ses, incognito) {
  if (hooked.has(ses)) return; hooked.add(ses);
  ses.on('will-download', (_e, item) => {
    const p = uniquePath(path.join(app.getPath('downloads'), item.getFilename()));
    item.setSavePath(p);
    const d = { id: Date.now() + Math.random(), name: path.basename(p), path: p, url: item.getURL(), state: 'progressing', received: 0, total: item.getTotalBytes(), time: Date.now() };
    if (!incognito) { store.downloads.unshift(d); store.downloads = store.downloads.slice(0, 200); }
    item.on('updated', () => { d.received = item.getReceivedBytes(); d.total = item.getTotalBytes(); });
    item.once('done', (_ev, state) => { d.state = state; d.received = item.getReceivedBytes(); save(); });
  });
}

function addHistory(url, title) {
  if (!/^https?:/.test(url)) return;
  if (store.history[0] && store.history[0].url === url) { store.history[0].title = title || store.history[0].title; return; }
  store.history.unshift({ id: Date.now() + Math.random(), url, title: title || url, time: Date.now() });
  if (store.history.length > 5000) store.history.length = 5000;
  save();
}

function createWindow(incognito = false) {
  const win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 700, minHeight: 450, title: NAME,
    backgroundColor: incognito ? '#14101c' : '#1b1c20',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true }
  });
  const id = win.id;
  const ses = incognito ? session.fromPartition('incognito-' + Date.now() + Math.random()) : session.defaultSession;
  hookDownloads(ses, incognito);
  const c = { win, tabs: [], activeId: null, nextId: 1, incognito, findOpen: false, ses, closed: [] };
  ctxs.set(id, c);
  win.loadFile(path.join(__dirname, 'index.html'), { query: { incognito: incognito ? '1' : '0' } });
  win.on('resize', () => layout(c));
  win.on('closed', () => { c.tabs.forEach(t => { try { t.view.webContents.close(); } catch {} }); ctxs.delete(id); });
  win.webContents.once('did-finish-load', () => createTab(c, NEWTAB));
  return c;
}

function createTab(c, url) {
  const view = new WebContentsView({ webPreferences: { sandbox: true, session: c.ses, preload: path.join(__dirname, 'pagepreload.js') } });
  const tab = { id: c.nextId++, view, title: 'Nueva pestaña', favicon: '', loading: false, url, failed: null };
  const wc = view.webContents;

  wc.on('page-title-updated', (_e, title) => { tab.title = title; if (!c.incognito && store.history[0] && store.history[0].url === tab.url) { store.history[0].title = title; save(); } sendState(c); });
  wc.on('page-favicon-updated', (_e, icons) => { tab.favicon = icons[0] || ''; sendState(c); });
  wc.on('did-start-loading', () => { tab.loading = true; sendState(c); });
  wc.on('did-stop-loading', () => { tab.loading = false; sendState(c); });
  wc.on('did-navigate', (_e, u) => {
    if (u.startsWith('data:text/html')) { tab.url = tab.failed || u; }
    else { tab.url = u; tab.failed = null; if (isInternal(u)) { tab.favicon = ''; } if (!c.incognito) addHistory(u, tab.title); }
    if (isInternal(u)) tab.title = ({ newtab: 'Nueva pestaña', history: 'Historial', bookmarks: 'Favoritos', downloads: 'Descargas', settings: 'Ajustes' })[u.split('#')[1] || 'newtab'] || NAME;
    sendState(c);
  });
  wc.on('did-navigate-in-page', (_e, u) => {
    tab.url = u;
    if (isInternal(u)) tab.title = ({ newtab: 'Nueva pestaña', history: 'Historial', bookmarks: 'Favoritos', downloads: 'Descargas', settings: 'Ajustes' })[u.split('#')[1] || 'newtab'] || NAME;
    sendState(c);
  });
  wc.on('did-fail-load', (_e, code, desc, vurl, isMain) => {
    if (!isMain || code === -3) return;
    tab.failed = vurl;
    wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(errPage(desc, vurl)));
  });
  wc.on('found-in-page', (_e, r) => c.win.webContents.send('found', { active: r.activeMatchOrdinal, total: r.matches }));
  wc.setWindowOpenHandler(({ url: u }) => { createTab(c, u); return { action: 'deny' }; });
  wc.on('context-menu', (_e, p) => {
    const t = [];
    if (p.linkURL) t.push({ label: 'Abrir enlace en pestaña nueva', click: () => createTab(c, p.linkURL) }, { label: 'Copiar dirección del enlace', click: () => clipboard.writeText(p.linkURL) }, { type: 'separator' });
    if (p.mediaType === 'image' && p.srcURL) t.push({ label: 'Abrir imagen en pestaña nueva', click: () => createTab(c, p.srcURL) }, { label: 'Guardar imagen como...', click: () => wc.downloadURL(p.srcURL) }, { type: 'separator' });
    if (p.isEditable) t.push({ role: 'cut', label: 'Cortar' }, { role: 'copy', label: 'Copiar' }, { role: 'paste', label: 'Pegar' }, { role: 'selectAll', label: 'Seleccionar todo' }, { type: 'separator' });
    else if (p.selectionText) {
      const s = p.selectionText.trim();
      t.push({ role: 'copy', label: 'Copiar' }, { label: `Buscar "${s.slice(0, 24)}${s.length > 24 ? '…' : ''}"`, click: () => createTab(c, (ENGINES[store.settings.engine] || ENGINES.google) + encodeURIComponent(s)) }, { type: 'separator' });
    }
    t.push(
      { label: 'Atrás', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
      { label: 'Adelante', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
      { label: 'Recargar', click: () => wc.reload() }, { type: 'separator' },
      { label: 'Inspeccionar', click: () => wc.inspectElement(p.x, p.y) });
    Menu.buildFromTemplate(t).popup({ window: c.win });
  });

  c.tabs.push(tab);
  c.win.contentView.addChildView(view);
  wc.loadURL(url);
  activate(c, tab.id);
  return tab;
}

function closeFind(c) {
  if (!c.findOpen) return;
  c.findOpen = false;
  const t = activeTab(c); if (t) t.view.webContents.stopFindInPage('clearSelection');
}
function activate(c, id) {
  closeFind(c);
  c.activeId = id;
  c.tabs.forEach(t => t.view.setVisible(t.id === id));
  layout(c);
  const t = activeTab(c); if (t) t.view.webContents.focus();
  sendState(c);
}
function closeTab(c, id) {
  const i = c.tabs.findIndex(t => t.id === id);
  if (i < 0) return;
  const [tab] = c.tabs.splice(i, 1);
  if (!c.incognito && tab.url !== NEWTAB && !isInternal(tab.url)) c.closed.push(tab.url);
  c.win.contentView.removeChildView(tab.view);
  tab.view.webContents.close();
  if (!c.tabs.length) return c.win.close();
  if (c.activeId === id) activate(c, c.tabs[Math.min(i, c.tabs.length - 1)].id); else sendState(c);
}
function cycle(c, d) { const i = c.tabs.findIndex(t => t.id === c.activeId); activate(c, c.tabs[(i + d + c.tabs.length) % c.tabs.length].id); }
function toggleBookmark(c) {
  const t = activeTab(c);
  if (!t || !/^https?:/.test(t.url)) return;
  const i = store.bookmarks.findIndex(b => b.url === t.url);
  if (i >= 0) store.bookmarks.splice(i, 1); else store.bookmarks.push({ title: t.title || t.url, url: t.url });
  save(); refreshAll();
}

/* ---------- acciones y menús ---------- */
const wcOf = c => activeTab(c)?.view.webContents;
const zoom = (c, d) => { const w = wcOf(c); if (w) w.setZoomLevel(d === 0 ? 0 : w.getZoomLevel() + d); };
const A = {
  newTab: c => createTab(c, NEWTAB), closeTab: c => closeTab(c, c.activeId),
  reopen: c => { const u = c.closed.pop(); if (u) createTab(c, u); },
  newWin: () => createWindow(false), incog: () => createWindow(true),
  focusUrl: c => c.win.webContents.send('focus-url'),
  reload: c => { const t = activeTab(c); if (!t) return; t.failed ? t.view.webContents.loadURL(t.failed) : t.view.webContents.reload(); },
  hardReload: c => wcOf(c)?.reloadIgnoringCache(),
  next: c => cycle(c, 1), prev: c => cycle(c, -1),
  back: c => wcOf(c)?.navigationHistory.goBack(), fwd: c => wcOf(c)?.navigationHistory.goForward(),
  home: c => wcOf(c)?.loadURL(normalize(store.settings.home)),
  zoomIn: c => zoom(c, 0.5), zoomOut: c => zoom(c, -0.5), zoomReset: c => zoom(c, 0),
  full: c => c.win.setFullScreen(!c.win.isFullScreen()),
  dev: c => wcOf(c)?.openDevTools({ mode: 'detach' }),
  print: c => wcOf(c)?.print(),
  find: c => { c.findOpen = true; layout(c); sendState(c); c.win.webContents.send('focus-find'); },
  star: c => toggleBookmark(c),
  toggleBar: () => { store.settings.showBookmarks = !store.settings.showBookmarks; save(); refreshAll(); },
  history: c => createTab(c, PAGES + '#history'), bookmarks: c => createTab(c, PAGES + '#bookmarks'),
  downloads: c => createTab(c, PAGES + '#downloads'), settings: c => createTab(c, PAGES + '#settings')
};
const on = fn => () => { const c = cur(); if (c || fn === A.newWin || fn === A.incog) fn(c); };

function buildAppMenu() {
  const i = (label, fn, accelerator) => ({ label, accelerator, click: on(fn) });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Archivo', submenu: [
      i('Nueva pestaña', A.newTab, 'CmdOrCtrl+T'), i('Nueva ventana', A.newWin, 'CmdOrCtrl+N'),
      i('Nueva ventana de incógnito', A.incog, 'CmdOrCtrl+Shift+N'), i('Reabrir pestaña cerrada', A.reopen, 'CmdOrCtrl+Shift+T'),
      i('Cerrar pestaña', A.closeTab, 'CmdOrCtrl+W'), i('Imprimir...', A.print, 'CmdOrCtrl+P'),
      { type: 'separator' }, { role: 'quit', label: 'Salir' }] },
    { label: 'Editar', submenu: [
      { role: 'undo', label: 'Deshacer' }, { role: 'redo', label: 'Rehacer' }, { type: 'separator' },
      { role: 'cut', label: 'Cortar' }, { role: 'copy', label: 'Copiar' }, { role: 'paste', label: 'Pegar' }, { role: 'selectAll', label: 'Seleccionar todo' },
      { type: 'separator' }, i('Buscar en la página', A.find, 'CmdOrCtrl+F')] },
    { label: 'Ver', submenu: [
      i('Barra de direcciones', A.focusUrl, 'CmdOrCtrl+L'), i('Recargar', A.reload, 'CmdOrCtrl+R'), i('Recargar (F5)', A.reload, 'F5'),
      i('Recargar sin caché', A.hardReload, 'CmdOrCtrl+Shift+R'), i('Pestaña siguiente', A.next, 'Ctrl+Tab'), i('Pestaña anterior', A.prev, 'Ctrl+Shift+Tab'),
      i('Atrás', A.back, 'Alt+Left'), i('Adelante', A.fwd, 'Alt+Right'), i('Inicio', A.home, 'Alt+Home'),
      { type: 'separator' }, i('Acercar', A.zoomIn, 'CmdOrCtrl+='), i('Acercar ', A.zoomIn, 'CmdOrCtrl+Plus'), i('Alejar', A.zoomOut, 'CmdOrCtrl+-'), i('Tamaño real', A.zoomReset, 'CmdOrCtrl+0'),
      i('Pantalla completa', A.full, 'F11'), i('Herramientas de desarrollo', A.dev, 'F12')] },
    { label: 'Favoritos', submenu: [
      i('Añadir/quitar favorito', A.star, 'CmdOrCtrl+D'), i('Mostrar barra de favoritos', A.toggleBar, 'CmdOrCtrl+Shift+B'),
      i('Administrar favoritos', A.bookmarks, 'CmdOrCtrl+Shift+O')] },
    { label: 'Historial', submenu: [i('Historial', A.history, 'CmdOrCtrl+H'), i('Descargas', A.downloads, 'CmdOrCtrl+J'), i('Ajustes', A.settings, 'CmdOrCtrl+,')] }
  ]));
}
function popupMenu(c) {
  const i = (label, fn) => ({ label, click: () => fn(c) });
  Menu.buildFromTemplate([
    i('Nueva pestaña', A.newTab), i('Nueva ventana', A.newWin), i('Nueva ventana de incógnito', A.incog), { type: 'separator' },
    i('Historial', A.history), i('Favoritos', A.bookmarks), i('Descargas', A.downloads), { type: 'separator' },
    { label: 'Zoom', submenu: [i('Acercar', A.zoomIn), i('Alejar', A.zoomOut), i('Tamaño real', A.zoomReset)] },
    i('Buscar en la página', A.find), i('Imprimir...', A.print), i('Pantalla completa', A.full),
    { label: 'Mostrar barra de favoritos', type: 'checkbox', checked: store.settings.showBookmarks, click: () => A.toggleBar() },
    i('Herramientas de desarrollo', A.dev), { type: 'separator' }, i('Ajustes', A.settings),
    { label: 'Salir', click: () => app.quit() }
  ]).popup({ window: c.win });
}

/* ---------- IPC ---------- */
const ctxOf = e => { const w = BrowserWindow.fromWebContents(e.sender); return w && ctxs.get(w.id); };
function ipc() {
  const h = (ch, fn) => ipcMain.on(ch, (e, ...a) => { const c = ctxOf(e); if (c) fn(c, ...a); });
  h('ready', c => sendState(c));
  h('new-tab', c => A.newTab(c));
  h('close-tab', (c, id) => closeTab(c, id));
  h('switch-tab', (c, id) => activate(c, id));
  h('move-tab', (c, id, to) => { const i = c.tabs.findIndex(t => t.id === id); if (i < 0) return; const [t] = c.tabs.splice(i, 1); c.tabs.splice(to, 0, t); sendState(c); });
  h('navigate', (c, text) => { const w = wcOf(c); if (w) { w.loadURL(normalize(text)); w.focus(); } });
  h('back', A.back); h('forward', A.fwd); h('home', A.home); h('star', A.star);
  h('reload', c => { const t = activeTab(c); if (!t) return; if (t.view.webContents.isLoading()) t.view.webContents.stop(); else A.reload(c); });
  h('menu', c => popupMenu(c));
  h('find', (c, text, forward, again) => { const w = wcOf(c); if (!w) return; if (!text) { w.stopFindInPage('clearSelection'); c.win.webContents.send('found', { active: 0, total: 0 }); return; } w.findInPage(text, { forward, findNext: again }); });
  h('find-close', c => { closeFind(c); layout(c); sendState(c); wcOf(c)?.focus(); });
  h('bm-menu', (c, url) => Menu.buildFromTemplate([
    { label: 'Abrir en pestaña nueva', click: () => createTab(c, url) },
    { label: 'Eliminar favorito', click: () => { store.bookmarks = store.bookmarks.filter(b => b.url !== url); save(); refreshAll(); } }
  ]).popup({ window: c.win }));

  // páginas internas (aurora://...)
  const internal = e => isInternal(e.senderFrame && e.senderFrame.url);
  ipcMain.handle('data:get', e => internal(e) ? {
    name: NAME, bookmarks: store.bookmarks, history: store.history.slice(0, 1000), downloads: store.downloads,
    settings: store.settings, engines: Object.keys(ENGINES), version: app.getVersion(), chromium: process.versions.chrome
  } : null);
  ipcMain.handle('data:act', (e, a, p) => {
    if (!internal(e)) return;
    if (a === 'clearHistory') store.history = [];
    else if (a === 'delHistory') store.history = store.history.filter(x => x.id !== p);
    else if (a === 'delBookmark') store.bookmarks = store.bookmarks.filter(x => x.url !== p);
    else if (a === 'clearDownloads') store.downloads = store.downloads.filter(d => d.state === 'progressing');
    else if (a === 'showFile') shell.showItemInFolder(p);
    else if (a === 'openFile') shell.openPath(p);
    else if (a === 'setSetting') { store.settings[p[0]] = p[1]; }
    save(); refreshAll();
  });
  ipcMain.on('go', (e, u) => { if (isInternal(e.senderFrame && e.senderFrame.url)) e.sender.loadURL(normalize(u)); });
}

/* ---------- arranque ---------- */
app.whenReady().then(() => {
  load();
  // User-Agent de Chrome normal (evita que algunos sitios bloqueen el inicio de sesión)
  app.userAgentFallback = app.userAgentFallback.replace(/ Electron\/\S+/, '').replace(/ aurora-navegador\/\S+/i, '').replace(/ Aurora\/\S+/i, '');
  buildAppMenu(); ipc(); createWindow(false);
  app.on('activate', () => { if (!ctxs.size) createWindow(false); });
});
app.on('window-all-closed', () => app.quit());
