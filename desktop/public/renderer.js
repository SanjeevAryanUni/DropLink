import { createSpatialStage } from './spatial-stage.js';
import {
  attachCardTilt,
  closeTopLayer,
  fileCategory,
  fmtBytes,
  launchTransferChip,
  prefersReducedMotion,
  reconcileKeyedList
} from './ui-motion.js';

const $ = (selector) => document.querySelector(selector);

const state = {
  pairUrl: '',
  phoneUrl: '',
  apiBase: '',
  files: new Map(),
  devices: [],
  pairedPeers: [],
  nearbyPeers: [],
  transfers: new Map(),
  selectedDeviceId: '',
  clipboardEnabled: false,
  lastClipboard: '',
  lastPhoneRevision: 0,
  graphicsMode: 'full',
  motionPaused: false,
  pendingPrompt: new Set(),
  promptQueue: [],
  knownDeviceIds: new Set(),
  pendingPinTarget: null
};

let stage = null;
let eventSource = null;

function endpoint(route) {
  const wrapped = new URL(state.pairUrl);
  const local = new URL(wrapped.searchParams.get('url'));
  const key = local.searchParams.get('key');
  const url = new URL(route, state.apiBase || local.origin);
  url.searchParams.set('key', key);
  return { url, key };
}

async function api(route, options = {}) {
  const { url, key } = endpoint(route);
  const response = await fetch(url, {
    ...options,
    headers: { Authorization: `Bearer ${key}`, ...options.headers }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || 'Could not complete request.');
  return body;
}

function updateStageFallback(useFallback, effectivePaused = state.motionPaused) {
  const canvas = $('#spatialCanvas');
  const fallback = $('#stageFallback');
  const modeLabel = $('#stageRenderMode');
  canvas.hidden = useFallback;
  fallback.hidden = !useFallback;
  modeLabel.textContent = useFallback ? 'Minimal 2D/CSS Mode' : effectivePaused ? '3D Static Frame' : `3D WebGL (${state.graphicsMode})`;
}

function applyMotionPreference() {
  const effectivePaused = state.motionPaused || prefersReducedMotion() || state.graphicsMode === 'reduced';
  document.documentElement.dataset.motionPaused = String(state.motionPaused);
  $('#toggleMotion').textContent = state.motionPaused ? 'Resume 3D' : 'Pause 3D';
  stage?.setQuality(state.graphicsMode);
  stage?.setPaused(effectivePaused);
  updateStageFallback(!stage || state.graphicsMode === 'reduced', effectivePaused);
}

function renderFiles() {
  const list = $('#fileList');
  const items = [...state.files.values()];
  const empty = document.createElement('p');
  empty.className = 'muted small empty-list';
  empty.dataset.emptyState = '1';
  empty.textContent = 'Choose or drop files or folders to start.';

  reconcileKeyedList(list, items, {
    getKey: (item) => item.id,
    transitionPrefix: 'file',
    emptyNode: empty,
    createNode: (item) => {
      const row = document.createElement('div');
      row.className = 'file-row';
      const isFolder = item.kind === 'folder';
      const cat = isFolder ? { label: 'DIR', glyph: '📁' } : fileCategory(item.name);
      const glyph = document.createElement('div');
      glyph.className = 'file-glyph';
      glyph.textContent = cat.glyph;
      glyph.title = cat.label;

      const meta = document.createElement('div');
      meta.className = 'file-meta';
      const name = document.createElement('strong');
      name.textContent = item.name;
      const detail = document.createElement('span');
      meta.append(name, detail);

      const send = document.createElement('button');
      send.type = 'button';
      send.className = 'button secondary send-file';
      send.textContent = 'Send';
      send.addEventListener('click', () => sendFile(item, send, row));

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'icon-button';
      remove.textContent = '×';
      remove.title = 'Remove';
      remove.setAttribute('aria-label', `Remove ${item.name}`);
      remove.addEventListener('click', async () => {
        await window.dropLink.removeFile(item.id);
        state.files.delete(item.id);
        renderFiles();
      });

      row.append(glyph, meta, send, remove);
      attachCardTilt(row, { maxTilt: 6, liftZ: 10 });
      return row;
    },
    updateNode: (row, item) => {
      const meta = row.querySelector('.file-meta');
      meta.querySelector('strong').textContent = item.rawName || item.name;
      if (item.kind === 'folder') {
        meta.querySelector('span').textContent = `Folder (${item.fileCount || 0} files) · Streams as .zip · ${fmtBytes(item.size)}`;
      } else {
        meta.querySelector('span').textContent = `${item.direction === 'received' ? 'Received' : 'Ready to send'} · ${fmtBytes(item.size)}`;
      }
    }
  });
}

function combinedTargets() {
  const peerTargets = state.pairedPeers.map((p) => ({
    id: p.id,
    name: `${p.host} (PC)`,
    kind: 'desktop',
    lastSeen: new Date().toISOString(),
    isPeer: true
  }));
  return [...state.devices, ...peerTargets];
}

function renderDevices() {
  const targets = combinedTargets();
  const box = $('#pairedDevices');
  const empty = document.createElement('p');
  empty.className = 'muted small';
  empty.dataset.emptyState = '1';
  empty.textContent = 'No phone or PC paired yet';

  reconcileKeyedList(box, targets, {
    getKey: (d) => d.id,
    transitionPrefix: 'dev',
    emptyNode: empty,
    createNode: (device) => {
      const row = document.createElement('div');
      row.className = 'saved-device';
      const dot = document.createElement('i');
      const name = document.createElement('strong');
      const seen = document.createElement('span');
      const select = document.createElement('button');
      select.type = 'button';
      select.className = 'device-select';
      select.addEventListener('click', () => selectDevice(device.id));
      row.append(dot, name, seen, select);
      return row;
    },
    updateNode: (row, device) => {
      const online = device.isPeer || Date.now() - Date.parse(device.lastSeen || 0) < 12_000;
      const selected = device.id === state.selectedDeviceId;
      row.querySelector('i').classList.toggle('offline', !online);
      row.querySelector('strong').textContent = device.name;
      row.querySelector('span').textContent = device.isPeer ? 'Paired PC' : online ? 'Connected' : 'Saved';
      const btn = row.querySelector('.device-select');
      btn.textContent = selected ? 'Selected' : 'Use';
      btn.setAttribute('aria-pressed', String(selected));
      btn.setAttribute('aria-label', `Select ${device.name}`);
    }
  });

  const onlineDevice = targets.find((d) => d.isPeer || Date.now() - Date.parse(d.lastSeen || 0) < 12_000);
  const selectedDevice = targets.find((d) => d.id === state.selectedDeviceId) || targets[0];
  $('#connectionLabel').textContent = onlineDevice
    ? `${onlineDevice.name} · Connected`
    : targets.length
      ? 'Saved device · Offline'
      : 'Waiting for device';
  $('#connectionLabel').classList.toggle('connected', Boolean(onlineDevice));
  $('#stageHeadline').textContent = onlineDevice
    ? `Linked to ${selectedDevice?.name || onlineDevice.name}`
    : targets.length
      ? `${targets.length} saved device${targets.length > 1 ? 's' : ''}`
      : 'Waiting for nearby device';

  stage?.syncDevices(targets, state.selectedDeviceId);
}

function renderNearbyPeers() {
  const box = $('#nearbyPeers');
  const empty = document.createElement('p');
  empty.className = 'muted small';
  empty.dataset.emptyState = '1';
  empty.textContent = 'Searching Wi-Fi for DropLink computers…';

  reconcileKeyedList(box, state.nearbyPeers, {
    getKey: (p) => p.id,
    transitionPrefix: 'peer',
    emptyNode: empty,
    createNode: (peer) => {
      const row = document.createElement('div');
      row.className = 'saved-device';
      const dot = document.createElement('i');
      const name = document.createElement('strong');
      const addr = document.createElement('span');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'device-select';
      btn.textContent = 'Pair';
      btn.addEventListener('click', () => openPinPairDialog(peer));
      row.append(dot, name, addr, btn);
      return row;
    },
    updateNode: (row, peer) => {
      row.querySelector('strong').textContent = peer.host;
      row.querySelector('span').textContent = `${peer.address}:${peer.port}`;
    }
  });
}

function openPinPairDialog(peer) {
  state.pendingPinTarget = peer;
  $('#pinPeerName').textContent = `Pair with ${peer.host}`;
  $('#pinPeerHost').textContent = `${peer.address}:${peer.port} · Enter its 6-digit pairing code`;
  $('#pinInput').value = '';
  $('#pinError').textContent = '';
  $('#pinPairDialog').showModal();
  $('#pinInput').focus();
}

function renderTransfers() {
  const deck = $('#transferDeck');
  const items = [...state.transfers.values()]
    .sort((a, b) => Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0))
    .slice(0, 5);

  const empty = document.createElement('p');
  empty.className = 'muted small';
  empty.dataset.emptyState = '1';
  empty.textContent = 'No active transfers.';

  reconcileKeyedList(deck, items, {
    getKey: (t) => t.id,
    transitionPrefix: 'tx',
    emptyNode: empty,
    createNode: () => {
      const card = document.createElement('div');
      card.className = 'transfer-item';
      const top = document.createElement('div');
      top.className = 'transfer-top';
      const title = document.createElement('strong');
      const detail = document.createElement('span');
      top.append(title, detail);
      const bar = document.createElement('progress');
      bar.max = 1000;
      bar.value = 0;
      card.append(top, bar);
      return card;
    },
    updateNode: (card, item) => {
      card.className = `transfer-item ${item.status}`;
      const [title, detail] = card.querySelectorAll('.transfer-top > *');
      const bar = card.querySelector('progress');
      title.textContent = `${item.direction === 'upload' ? '↙' : '↗'} ${item.name}`;
      const size = item.size || 1;
      const bytes = Math.min(item.bytesTransferred || 0, size);
      const pct = Math.floor((bytes * 100) / size);
      bar.max = size;
      bar.value = item.status === 'complete' ? size : bytes;
      if (item.status === 'transferring') {
        detail.textContent = `${pct}% · ${fmtBytes(item.speedBps || 0)}/s`;
      } else if (item.status === 'paused') {
        detail.textContent = `Paused at ${pct}% · Resumable`;
      } else if (item.status === 'pending') {
        detail.textContent = 'Awaiting approval';
      } else if (item.status === 'complete') {
        detail.textContent = `Complete · ${fmtBytes(item.size || bytes)}`;
      } else if (item.status === 'declined') {
        detail.textContent = 'Declined';
      } else if (item.status === 'failed') {
        detail.textContent = item.error || 'Failed';
      } else {
        detail.textContent = item.status;
      }
    }
  });

  const active = items.find((t) => t.status === 'transferring');
  const pending = items.find((t) => t.status === 'pending');
  if (active) {
    const pct = active.size ? Math.floor(((active.bytesTransferred || 0) * 100) / active.size) : 0;
    $('#transferText').textContent = `${active.name} · ${pct}% · ${fmtBytes(active.speedBps || 0)}/s`;
    $('#stageSpeedBadge').textContent = `${fmtBytes(active.speedBps || 0)}/s · ${pct}%`;
    stage?.setTransfer({
      status: 'transferring',
      direction: active.direction,
      progress: active.size ? (active.bytesTransferred || 0) / active.size : 0,
      speedBps: active.speedBps || 0
    });
  } else if (pending) {
    $('#transferText').textContent = `Waiting on ${pending.name}`;
    $('#stageSpeedBadge').textContent = 'Awaiting approval';
    stage?.setTransfer({ status: 'pending', direction: pending.direction });
  } else {
    $('#stageSpeedBadge').textContent = state.devices.some((d) => Date.now() - Date.parse(d.lastSeen || 0) < 12_000)
      ? 'Connected · TLS Ready'
      : 'Idle · TLS Ready';
    stage?.setTransfer({ status: 'idle' });
  }
}

async function selectDevice(id) {
  state.selectedDeviceId = id;
  await window.dropLink.selectDevice(id);
  renderDevices();
}

function showIncoming(request) {
  if (state.pendingPrompt.has(request.id)) return;
  state.pendingPrompt.add(request.id);
  state.promptQueue.push(request);
  showNextIncoming();
}

function showNextIncoming() {
  const dialog = $('#transferDialog');
  if (document.visibilityState !== 'visible' || dialog.open || !state.promptQueue.length) return;
  const request = state.promptQueue.shift();
  const display = request.relativePath || request.name;
  $('#incomingName').textContent = display;
  $('#incomingDetail').textContent = `${request.deviceName} wants to send ${fmtBytes(request.size)}. Accept this transfer?`;
  dialog.dataset.requestId = request.id;
  dialog.showModal();
}

async function decide(action) {
  const dialog = $('#transferDialog');
  const id = dialog.dataset.requestId;
  if (!id) return;
  try {
    const updated = await api(`/api/requests/${id}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action })
    });
    state.transfers.set(updated.id, updated);
    renderTransfers();
    if (action === 'declined') stage?.triggerError();
    $('#transferText').textContent = action === 'accepted' ? 'Accepted · receiving…' : 'Transfer declined';
  } catch (error) {
    $('#transferText').textContent = error.message;
  }
  dialog.dataset.requestId = '';
  await closeTopLayer(dialog);
  setTimeout(showNextIncoming, 80);
}

async function sendFile(item, button, rowEl) {
  const targets = combinedTargets();
  if (!state.pairUrl || !targets.length) {
    $('#transferText').textContent = 'Pair a phone or computer first';
    return;
  }
  button.disabled = true;
  button.textContent = 'Waiting';
  launchTransferChip(rowEl, $('#spatialCanvas'), '↗');

  const target = targets.find((d) => d.id === state.selectedDeviceId) || targets[0];
  try {
    if (target.isPeer) {
      await window.dropLink.sendItemToPeer({ peerId: target.id, itemId: item.id });
      stage?.triggerComplete('download');
      button.textContent = 'Sent';
      setTimeout(() => { button.disabled = false; button.textContent = 'Send'; }, 1200);
      return;
    }

    const request = await api('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        direction: 'download',
        name: item.name,
        size: item.size,
        fileId: item.id,
        targetDeviceId: target.id,
        deviceName: 'This computer'
      })
    });
    state.transfers.set(request.id, request);
    renderTransfers();
    button.textContent = 'Sent request';
    setTimeout(() => { button.disabled = false; button.textContent = 'Send'; }, 1200);
  } catch (error) {
    $('#transferText').textContent = error.message;
    stage?.triggerError();
    button.disabled = false;
    button.textContent = 'Send';
  }
}

function triggerPairFlip(deviceName) {
  const qrCard = $('#qrCard');
  const badge = $('#qrPairedBadge');
  badge.textContent = `Paired with ${deviceName}`;
  badge.classList.add('visible');
  qrCard.classList.remove('pair-flip');
  void qrCard.offsetWidth;
  qrCard.classList.add('pair-flip');
  stage?.triggerPair();
  setTimeout(() => badge.classList.remove('visible'), 3400);
}

function applySnapshot(snap) {
  state.devices = snap.pairedDevices || [];
  for (const d of state.devices) state.knownDeviceIds.add(d.id);
  const allTargets = combinedTargets();
  if (!allTargets.some((d) => d.id === state.selectedDeviceId)) {
    state.selectedDeviceId = allTargets[0]?.id || '';
  }

  state.files.clear();
  for (const file of snap.files || []) state.files.set(file.id, file);

  state.clipboardEnabled = Boolean(snap.clipboardSyncEnabled);
  $('#clipboardToggle').checked = state.clipboardEnabled;

  for (const req of [...(snap.requests || []), ...(snap.activeRequests || [])]) {
    state.transfers.set(req.id, req);
    if (req.direction === 'upload' && req.status === 'pending') showIncoming(req);
  }

  renderFiles();
  renderDevices();
  renderTransfers();
}

function connectEventStream() {
  if (!state.pairUrl) return;
  eventSource?.close();
  const { url } = endpoint('/api/events');
  eventSource = new EventSource(url);

  eventSource.addEventListener('snapshot', (e) => applySnapshot(JSON.parse(e.data)));

  eventSource.addEventListener('device:updated', (e) => {
    const data = JSON.parse(e.data);
    const isNew = data.isNew || (data.device?.id && !state.knownDeviceIds.has(data.device.id));
    state.devices = data.pairedDevices || state.devices;
    if (data.device?.id) state.knownDeviceIds.add(data.device.id);
    renderDevices();
    if (isNew && data.device?.name) triggerPairFlip(data.device.name);
  });

  eventSource.addEventListener('pair:code-rotated', async () => {
    const pin = await window.dropLink.getPairingCode();
    if (pin?.code) $('#pinCode').textContent = pin.code;
  });

  eventSource.addEventListener('files:synced', (e) => {
    const data = JSON.parse(e.data);
    state.files.clear();
    for (const file of data.files || []) state.files.set(file.id, file);
    renderFiles();
  });

  eventSource.addEventListener('transfer:created', (e) => {
    const { request } = JSON.parse(e.data);
    state.transfers.set(request.id, request);
    renderTransfers();
    if (request.direction === 'upload' && request.status === 'pending') showIncoming(request);
  });

  eventSource.addEventListener('transfer:decision', (e) => {
    const { request } = JSON.parse(e.data);
    state.transfers.set(request.id, request);
    if (request.status === 'declined') stage?.triggerError();
    renderTransfers();
  });

  eventSource.addEventListener('transfer:progress', (e) => {
    const { request } = JSON.parse(e.data);
    state.transfers.set(request.id, request);
    renderTransfers();
  });

  eventSource.addEventListener('transfer:complete', (e) => {
    const { request } = JSON.parse(e.data);
    state.transfers.set(request.id, request);
    $('#transferText').textContent = `${request.direction === 'upload' ? 'Received' : 'Sent'} · ${request.name}`;
    stage?.triggerComplete(request.direction);
    renderTransfers();
  });

  eventSource.addEventListener('transfer:failed', (e) => {
    const { request } = JSON.parse(e.data);
    state.transfers.set(request.id, request);
    $('#transferText').textContent = request.error || 'Transfer failed';
    stage?.triggerError();
    renderTransfers();
  });

  eventSource.addEventListener('clipboard:updated', async (e) => {
    const clip = JSON.parse(e.data);
    state.clipboardEnabled = Boolean(clip.enabled);
    $('#clipboardToggle').checked = state.clipboardEnabled;
    if (clip.enabled && clip.revision > state.lastPhoneRevision && clip.origin !== 'desktop') {
      state.lastPhoneRevision = clip.revision;
      await window.dropLink.writeClipboard(clip.text);
      stage?.triggerClipboard(clip.origin);
    }
  });

  eventSource.onerror = () => ($('#hostStatusLabel').textContent = 'Reconnecting stream…');
  eventSource.onopen = () => ($('#hostStatusLabel').textContent = 'Ready on this computer');
}

setInterval(async () => {
  if (!state.pairUrl) return;
  try {
    if (state.clipboardEnabled) {
      const text = await window.dropLink.readClipboard();
      if (text && text !== state.lastClipboard) {
        state.lastClipboard = text;
        await api('/api/clipboard', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, origin: 'desktop' })
        });
        stage?.triggerClipboard('desktop');
      }
    }
    if (state.devices.length) renderDevices();
  } catch {}
}, 2000);

stage = createSpatialStage($('#spatialCanvas'), {
  onSelectDevice: (id) => selectDevice(id),
  onQualityDegrade: (nextMode) => {
    state.graphicsMode = nextMode;
    $('#graphicsSelect').value = nextMode;
    applyMotionPreference();
  }
});

attachCardTilt($('#qrCard'), { maxTilt: 8, liftZ: 14 });

window.dropLink
  .getHostInfo()
  .then((info) => {
    state.pairUrl = info.pairUrl;
    state.phoneUrl = info.phoneUrl;
    state.apiBase = info.localUrl;
    state.selectedDeviceId = info.selectedDeviceId || '';
    state.pairedPeers = info.pairedPeers || [];
    state.nearbyPeers = info.nearbyPeers || [];
    state.graphicsMode = info.gpuDegraded ? 'reduced' : info.graphicsMode || 'full';
    $('#graphicsSelect').value = state.graphicsMode;
    $('#address').textContent = info.serverUrl ? new URL(info.serverUrl).host : 'No network address found';
    $('#downloadPath').textContent = info.downloadDirectory;
    $('#tlsBadge').textContent = info.tls ? 'TLS Pinned' : 'LAN HTTP';
    $('#pinCode').textContent = info.pairingCode?.code || '------';

    if (info.qr) {
      $('#qr').src = info.qr;
      $('#qr').hidden = false;
      $('#qrEmpty').hidden = true;
    } else {
      $('#qr').hidden = true;
      $('#qrEmpty').textContent = 'No network address found';
    }

    renderNearbyPeers();
    applyMotionPreference();
    connectEventStream();
  })
  .catch(() => {
    $('#qrEmpty').textContent = 'Could not start local sharing';
    applyMotionPreference();
  });

window.dropLink.onGraphicsDegraded?.(() => {
  state.graphicsMode = 'reduced';
  $('#graphicsSelect').value = 'reduced';
  applyMotionPreference();
});

window.dropLink.onPeersDiscovered?.((peers) => {
  state.nearbyPeers = peers || [];
  renderNearbyPeers();
});

window.dropLink.onPeerProgress?.((prog) => {
  state.transfers.set(prog.id, prog);
  renderTransfers();
});

$('#rotatePin').addEventListener('click', async () => {
  const rotated = await window.dropLink.rotatePairingCode();
  if (rotated?.code) $('#pinCode').textContent = rotated.code;
});

$('#cancelPinPair').addEventListener('click', () => closeTopLayer($('#pinPairDialog')));
$('#pinPairDialog').addEventListener('cancel', (e) => {
  e.preventDefault();
  closeTopLayer($('#pinPairDialog'));
});
$('#submitPinPair').addEventListener('click', async () => {
  const peer = state.pendingPinTarget;
  const code = $('#pinInput').value.trim();
  if (!peer || code.length !== 6) {
    $('#pinError').textContent = 'Enter the 6-digit code shown on the other computer.';
    return;
  }
  try {
    const paired = await window.dropLink.pairWithPeerPin({ ...peer, code });
    state.pairedPeers = [...state.pairedPeers.filter((p) => p.id !== paired.id), paired];
    state.selectedDeviceId = paired.id;
    renderDevices();
    triggerPairFlip(paired.host);
    await closeTopLayer($('#pinPairDialog'));
  } catch (err) {
    $('#pinError').textContent = err.message;
  }
});

$('#toggleMotion').addEventListener('click', () => {
  state.motionPaused = !state.motionPaused;
  applyMotionPreference();
});

$('#graphicsSelect').addEventListener('change', async (e) => {
  state.graphicsMode = await window.dropLink.setGraphicsMode(e.target.value);
  applyMotionPreference();
});

$('#addFiles').addEventListener('click', async () => {
  for (const item of await window.dropLink.chooseFiles()) state.files.set(item.id, item);
  renderFiles();
});

$('#addFolder').addEventListener('click', async () => {
  for (const item of await window.dropLink.chooseFolder()) state.files.set(item.id, item);
  renderFiles();
});

const dropzone = $('#dropzone');
dropzone.addEventListener('click', () => $('#addFiles').click());
dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    $('#addFiles').click();
  }
});
dropzone.addEventListener('dragover', (event) => {
  event.preventDefault();
  dropzone.classList.add('dragging');
  stage?.setDragging(true);
});
dropzone.addEventListener('dragleave', () => {
  dropzone.classList.remove('dragging');
  stage?.setDragging(false);
});
dropzone.addEventListener('drop', async (event) => {
  event.preventDefault();
  dropzone.classList.remove('dragging');
  stage?.setDragging(false);
  for (const item of await window.dropLink.addDroppedFiles([...event.dataTransfer.files])) {
    state.files.set(item.id, item);
  }
  renderFiles();
});

$('#copyAddress').addEventListener('click', async () => {
  if (!state.pairUrl) return;
  await navigator.clipboard.writeText(state.pairUrl);
  $('#copyAddress').textContent = 'Copied';
  setTimeout(() => ($('#copyAddress').textContent = 'App URI'), 1200);
});

$('#copyWebUrl').addEventListener('click', async () => {
  if (!state.phoneUrl) return;
  await navigator.clipboard.writeText(state.phoneUrl);
  $('#copyWebUrl').textContent = 'Copied';
  setTimeout(() => ($('#copyWebUrl').textContent = 'Web URL'), 1200);
});

$('#clipboardToggle').addEventListener('change', async (event) => {
  state.clipboardEnabled = event.target.checked;
  await window.dropLink.setClipboardSync(state.clipboardEnabled);
});

$('#allowConnection').addEventListener('click', async (event) => {
  const btn = event.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Waiting for approval…';
  const result = await window.dropLink.allowPhoneConnection();
  btn.disabled = false;
  btn.textContent = result.ok ? 'Phone connection allowed' : 'Allow connection through firewall';
  $('#connectionLabel').textContent = result.ok ? 'Ready for phone connection' : `Firewall: ${result.error}`;
});

$('#acceptTransfer').addEventListener('click', () => decide('accepted'));
$('#declineTransfer').addEventListener('click', () => decide('declined'));
$('#transferDialog').addEventListener('cancel', (event) => {
  event.preventDefault();
  decide('declined');
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') showNextIncoming();
});
window.matchMedia?.('(prefers-reduced-motion: reduce)').addEventListener?.('change', applyMotionPreference);

renderFiles();
renderDevices();
renderNearbyPeers();
renderTransfers();
