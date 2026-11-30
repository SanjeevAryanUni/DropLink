const { app, BrowserWindow, ipcMain, dialog, clipboard, shell, Menu, Tray, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const QRCode = require('qrcode');
const { startServer } = require('./server.cjs');
const { certFingerprintSha256, pemToDer } = require('./tls.cjs');
const { startDiscovery } = require('./discovery.cjs');
const { pairWithPeerPin, sendItemToPeer } = require('./peer-client.cjs');

let host;
let discovery;
let win;
let tray;
let isQuitting = false;
let statePath;
let hostId = '';
let selectedDeviceId = '';
let clipboardSyncEnabled = false;
let graphicsMode = 'full';
let gpuDegraded = process.argv.includes('--disable-gpu');
const pairedPeers = new Map();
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
  const proto = host.tls ? 'https' : 'http';
  const address = host.addresses[0];
  const serverUrl = address ? `${proto}://${address}:${host.port}/` : '';
  const phoneUrl = serverUrl ? `${serverUrl}?key=${encodeURIComponent(host.secret)}` : '';
  const pairUrl = phoneUrl
    ? `droplink://pair?url=${encodeURIComponent(phoneUrl)}${host.fingerprint ? `&fp=${encodeURIComponent(host.fingerprint)}` : ''}`
    : '';
  const qr = pairUrl ? await QRCode.toDataURL(pairUrl, { margin: 1, width: 220, color: { dark: '#101318', light: '#ffffff' } }) : '';
  return {
    hostId,
    addresses: host.addresses,
    port: host.port,
    tls: host.tls,
    fp: host.fingerprint,
    pairingCode: host.getPairingCode(),
    pairUrl,
    phoneUrl,
    serverUrl,
    localUrl: `${proto}://127.0.0.1:${host.port}/`,
    qr,
    selectedDeviceId,
    graphicsMode,
    gpuDegraded,
    nearbyPeers: discovery ? discovery.getPeers() : [],
    pairedPeers: [...pairedPeers.values()],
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
  hostId = String(saved.hostId || crypto.randomUUID());
  selectedDeviceId = String(saved.selectedDeviceId || '');
  const pairedDevices = Array.isArray(saved.devices) ? saved.devices : [];
  for (const peer of Array.isArray(saved.pairedPeers) ? saved.pairedPeers : []) {
    if (peer?.id) pairedPeers.set(peer.id, peer);
  }
  clipboardSyncEnabled = Boolean(saved.clipboardSyncEnabled);
  graphicsMode = ['full', 'balanced', 'reduced'].includes(saved.graphicsMode) ? saved.graphicsMode : 'full';
  let requestsState = Array.isArray(saved.requests) ? saved.requests : [];
  let filesState = Array.isArray(saved.files) ? saved.files : [];
  let certPem = typeof saved.certPem === 'string' ? saved.certPem : '';
  let keyPem = typeof saved.keyPem === 'string' ? saved.keyPem : '';
  let pendingWrite = Promise.resolve();

  persistState = () => {
    const snapshot = JSON.stringify({
      hostId,
      secret,
      certPem: host?.certPem || certPem,
      keyPem: host?.keyPem || keyPem,
      devices: host ? [...host.pairedDevices.values()] : pairedDevices,
      pairedPeers: [...pairedPeers.values()],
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

  startupLog('Starting the local sharing connection.');
  host = await startServer({
    secret,
    certPem,
    keyPem,
    tls: true,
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
  await persistState();
  startupLog(`Sharing connection is ready on ${host.tls ? 'https' : 'http'} port ${host.port}.`);
  host.setClipboardWriter((text) => clipboard.writeText(text));

  discovery = startDiscovery({
    id: hostId,
    host: os.hostname(),
    port: host.port,
    tls: host.tls,
    fp: host.fingerprint,
    addresses: host.addresses,
    onPeersChanged: (peers) => win?.webContents?.send('peers:discovered', peers)
  });

  win = new BrowserWindow({
    width: 1180,
    height: 820,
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

  // Pin our self-signed host TLS certificate inside Electron renderer without disabling cert checks globally
  win.webContents.session.setCertificateVerifyProc((request, callback) => {
    const allowedHosts = new Set(['127.0.0.1', 'localhost', ...host.addresses]);
    if (allowedHosts.has(request.hostname) && host.fingerprint && request.certificate?.data) {
      try {
        const fp = certFingerprintSha256(pemToDer(request.certificate.data));
        if (fp === host.fingerprint) {
          callback(0);
          return;
        }
      } catch {}
    }
    callback(-3);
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
  const files = result.filePaths.map((filePath) => host.addSharedPath(filePath));
  await persistState();
  return files;
});

ipcMain.handle('folder:pick', async () => {
  const result = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'multiSelections'] });
  if (result.canceled) return [];
  const folders = result.filePaths.map((dirPath) => host.addSharedFolder(dirPath));
  await persistState();
  return folders;
});

ipcMain.handle('file:add-paths', async (_event, paths) => {
  const items = paths.filter((p) => typeof p === 'string').map((p) => host.addSharedPath(p));
  await persistState();
  return items;
});

ipcMain.handle('file:remove', async (_event, id) => {
  host.removeSharedFile(id);
  await persistState();
  return true;
});

ipcMain.handle('device:select', async (_event, id) => {
  if (!host.pairedDevices.has(id) && !pairedPeers.has(id)) return false;
  selectedDeviceId = id;
  await persistState();
  return true;
});

ipcMain.handle('pair:get-code', () => host.getPairingCode());
ipcMain.handle('pair:rotate-code', () => host.rotatePairingCode());

ipcMain.handle('peers:pair-pin', async (_event, target) => {
  const peer = await pairWithPeerPin({
    address: target.address,
    port: Number(target.port) || 47831,
    tls: target.tls !== false,
    fp: String(target.fp || ''),
    code: String(target.code || ''),
    deviceId: hostId,
    hostName: os.hostname()
  });
  pairedPeers.set(peer.id, peer);
  selectedDeviceId = peer.id;
  await persistState();
  return peer;
});

ipcMain.handle('peers:send-item', async (_event, { peerId, itemId }) => {
  const peer = pairedPeers.get(peerId);
  const item = host.sharedFiles.get(itemId);
  if (!peer || !item) throw new Error('Peer or shared item not found.');
  const txId = `peer-${crypto.randomUUID()}`;
  const result = await sendItemToPeer({
    peer,
    item,
    deviceId: hostId,
    hostName: os.hostname(),
    onProgress: (prog) => {
      win?.webContents?.send('peer:progress', {
        id: txId,
        direction: 'download',
        name: item.name,
        deviceName: peer.host,
        ...prog
      });
    }
  });
  return result;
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
  const addedTcp = await run(['--permanent', `--add-port=${host.port}/tcp`]);
  if (addedTcp.error && !String(addedTcp.output).includes('ALREADY_ENABLED')) {
    return { ok: false, error: (addedTcp.output || addedTcp.error.message || 'Firewall approval was not completed.').trim() };
  }
  await run(['--permanent', '--add-port=47832/udp']);
  const reloaded = await run(['--reload']);
  if (reloaded.error) {
    return { ok: false, error: (reloaded.output || reloaded.error.message || 'Could not apply the firewall rule.').trim() };
  }
  return { ok: true, message: 'DropLink can accept connections after restart.' };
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
  discovery?.close();
  tray?.destroy();
  if (host?.server) host.server.close();
});
