const { app, BrowserWindow, ipcMain, dialog, clipboard, shell, Menu, Tray, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const QRCode = require('qrcode');
const { startServer } = require('./server.cjs');

let host;
let win;
let tray;
let isQuitting = false;
let statePath;
let selectedDeviceId = '';
let clipboardSyncEnabled = false;
let graphicsMode = 'full';
let gpuDegraded = process.argv.includes('--disable-gpu');
let persistState = async () => {};
const singleInstance = app.requestSingleInstanceLock();

function startupLog(message, error) {
  const detail = error ? ` ${error.stack || error.message || String(error)}` : '';
  console.error(`[DropLink ${new Date().toISOString()}] ${message}${detail}`);
}

startupLog(`Main process loaded (Electron ${process.versions.electron}); single-instance lock: ${singleInstance ? 'acquired' : 'already held'}.`);
if (!singleInstance) {
  app.whenReady().then(() => {
    dialog.showErrorBox('DropLink is already running', 'DropLink found another copy already running. Close it from the system tray or restart the computer, then open DropLink again.');
    app.quit();
  });
} else {
  app.on('second-instance', () => {
    startupLog('A second launch requested the existing window.');
    showMainWindow();
  });
}

function showMainWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createTray() {
  if (tray) return;
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, '..', 'icon-tray.png')));
  tray.setToolTip('DropLink is ready for nearby devices');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open DropLink', click: showMainWindow },
    { type: 'separator' },
    { label: 'Quit DropLink', click: () => app.quit() }
  ]));
  tray.on('click', showMainWindow);
}

ipcMain.handle('host:get-info', async () => {
  const address = host.addresses[0];
  const serverUrl = address ? `http://${address}:${host.port}/` : '';
  const phoneUrl = serverUrl ? `${serverUrl}?key=${encodeURIComponent(host.secret)}` : '';
  const pairUrl = phoneUrl ? `droplink://pair?url=${encodeURIComponent(phoneUrl)}` : '';
  const qr = pairUrl ? await QRCode.toDataURL(pairUrl, { margin: 1, width: 220, color: { dark: '#101318', light: '#ffffff' } }) : '';
  return {
    addresses: host.addresses,
    port: host.port,
    pairUrl,
    phoneUrl,
    serverUrl,
    localUrl: `http://127.0.0.1:${host.port}/`,
    qr,
    selectedDeviceId,
    graphicsMode,
    gpuDegraded,
    downloadDirectory: path.join(app.getPath('downloads'), 'DropLink')
  };
});

async function createWindow() {
  startupLog('Preparing saved device settings.');
  statePath = path.join(app.getPath('userData'), 'paired-devices.json');
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  let saved = {};
  try { saved = JSON.parse(await fs.readFile(statePath, 'utf8')); } catch {}
  const secret = saved.secret || crypto.randomBytes(32).toString('base64url');
  selectedDeviceId = String(saved.selectedDeviceId || '');
  const pairedDevices = Array.isArray(saved.devices) ? saved.devices : [];
  clipboardSyncEnabled = Boolean(saved.clipboardSyncEnabled);
  graphicsMode = ['full', 'balanced', 'reduced'].includes(saved.graphicsMode) ? saved.graphicsMode : 'full';
  let requestsState = Array.isArray(saved.requests) ? saved.requests : [];
  let filesState = Array.isArray(saved.files) ? saved.files : [];
  let pendingWrite = Promise.resolve();

  persistState = () => {
    const snapshot = JSON.stringify({
      secret,
      devices: host ? [...host.pairedDevices.values()] : pairedDevices,
      selectedDeviceId,
      clipboardSyncEnabled,
      graphicsMode,
      requests: host ? [...host.requests.values()] : requestsState,
      files: host ? [...host.sharedFiles.values()] : filesState
    });
    pendingWrite = pendingWrite.catch(() => {}).then(() => fs.writeFile(statePath, snapshot, { mode: 0o600 }));
    return pendingWrite;
  };

  const saveClipboard = async (value) => {
    clipboardSyncEnabled = Boolean(value);
    await persistState();
  };

  if (!saved.secret) {
    await fs.writeFile(
      statePath,
      JSON.stringify({ secret, devices: pairedDevices, selectedDeviceId, clipboardSyncEnabled, graphicsMode, requests: requestsState, files: filesState }),
      { mode: 0o600 }
    );
  }

  startupLog('Starting the local sharing connection.');
  host = await startServer({
    secret,
    pairedDevices,
    requests: requestsState,
    sharedFiles: filesState,
    saveDevices: persistState,
    saveClipboard,
    clipboardSyncEnabled,
    saveState: async (requests, files) => {
      requestsState = requests;
      filesState = files;
      await persistState();
    }
  });
  startupLog(`Sharing connection is ready on port ${host.port}.`);
  host.setClipboardWriter((text) => clipboard.writeText(text));

  win = new BrowserWindow({
    width: 1160,
    height: 800,
    minWidth: 780,
    minHeight: 620,
    backgroundColor: '#101318',
    title: 'DropLink',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  win.on('ready-to-show', () => {
    startupLog('Window is ready; showing DropLink.');
    win.show();
    win.focus();
  });
  win.on('show', () => startupLog('DropLink window is visible.'));
  win.webContents.on('did-fail-load', (_event, code, description, url) => startupLog(`Page failed to load (${code}) ${description}: ${url}`));
  win.webContents.on('render-process-gone', (_event, details) => startupLog(`Window renderer stopped: ${JSON.stringify(details)}`));
  win.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    win.hide();
    startupLog('Window hidden; DropLink remains available in the tray.');
  });

  startupLog('Loading the DropLink window.');
  await win.loadFile(path.join(__dirname, '..', 'public', 'index.html'));
  startupLog('DropLink page loaded.');
  createTray();
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.on('child-process-gone', (_event, details) => {
  if (details.type === 'GPU') {
    gpuDegraded = true;
    startupLog(`GPU child process exited (${details.reason}); renderer will use safe 3D fallback.`);
    win?.webContents?.send('graphics:degraded', { gpuDegraded: true });
  }
});

ipcMain.handle('file:pick', async () => {
  const result = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] });
  if (result.canceled) return [];
  const files = result.filePaths.map((filePath) => host.addSharedFile(filePath));
  await persistState();
  return files;
});

ipcMain.handle('file:add-paths', async (_event, paths) => {
  const files = paths.filter((p) => typeof p === 'string').map((p) => host.addSharedFile(p));
  await persistState();
  return files;
});

ipcMain.handle('file:remove', async (_event, id) => {
  host.removeSharedFile(id);
  await persistState();
  return true;
});

ipcMain.handle('device:select', async (_event, id) => {
  if (!host.pairedDevices.has(id)) return false;
  selectedDeviceId = id;
  await persistState();
  return true;
});

ipcMain.handle('clipboard:set-enabled', async (_event, enabled) => {
  await host.setClipboardSyncEnabled(enabled);
  return enabled;
});

ipcMain.handle('clipboard:read', () => clipboard.readText());
ipcMain.handle('clipboard:write', (_event, value) => {
  clipboard.writeText(String(value).slice(0, 32_000));
  return true;
});

ipcMain.handle('settings:set-graphics', async (_event, mode) => {
  if (['full', 'balanced', 'reduced'].includes(mode)) {
    graphicsMode = mode;
    await persistState();
  }
  return graphicsMode;
});

ipcMain.handle('network:allow', async () => {
  const run = (args) =>
    new Promise((resolve) =>
      execFile('pkexec', ['firewall-cmd', ...args], { timeout: 120_000 }, (error, stdout, stderr) =>
        resolve({ error, output: stderr || stdout })
      )
    );
  const added = await run(['--permanent', `--add-port=${host.port}/tcp`]);
  if (added.error && !String(added.output).includes('ALREADY_ENABLED')) {
    return { ok: false, error: (added.output || added.error.message || 'Firewall approval was not completed.').trim() };
  }
  const reloaded = await run(['--reload']);
  if (reloaded.error) {
    return { ok: false, error: (reloaded.output || reloaded.error.message || 'Could not apply the firewall rule.').trim() };
  }
  return { ok: true, message: 'DropLink can accept phone connections after restart.' };
});

if (singleInstance) {
  app
    .whenReady()
    .then(() => {
      startupLog('Electron is ready.');
      return createWindow();
    })
    .catch((error) => {
      startupLog('Startup failed.', error);
      dialog.showErrorBox('DropLink could not start', error?.message || String(error));
      app.quit();
    });
}

app.on('activate', () => showMainWindow());
app.on('window-all-closed', () => {
  startupLog('All windows are hidden; DropLink stays active in the tray.');
});
app.on('before-quit', () => {
  isQuitting = true;
  startupLog('Quitting.');
  tray?.destroy();
  if (host?.server) host.server.close();
});
