import { closeTopLayer, fmtBytes, reconcileKeyedList } from './ui-motion.js';

const params = new URLSearchParams(location.search);
const key = params.get('key') || '';
const $ = (selector) => document.querySelector(selector);

function getDeviceId() {
  const storageKey = 'droplink_browser_device_id';
  let id = '';
  try { id = localStorage.getItem(storageKey) || ''; } catch {}
  if (!id) {
    id = crypto.randomUUID ? crypto.randomUUID() : `web-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    try { localStorage.setItem(storageKey, id); } catch {}
  }
  return id;
}

const deviceId = getDeviceId();
const deviceName = /Android/i.test(navigator.userAgent)
  ? 'Android Browser'
  : /iPhone|iPad/i.test(navigator.userAgent)
    ? 'iOS Browser'
    : 'Mobile Browser';

const authHeaders = { Authorization: `Bearer ${key}`, 'X-DropLink-Device-Id': deviceId };
let seenRevision = 0;
let registered = false;
const shownRequests = new Set();
const incomingQueue = [];

async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { ...authHeaders, ...options.headers } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Request failed.');
  return data;
}

function setBridgeActive(active) {
  $('#phoneBridge')?.classList.toggle('active', Boolean(active));
}

function createTransferItem(file) {
  const line = document.createElement('div');
  line.className = 'transfer-item';
  const top = document.createElement('div');
  top.className = 'transfer-top';
  const label = document.createElement('strong');
  label.textContent = file.name;
  const detail = document.createElement('span');
  detail.textContent = 'Starting…';
  top.append(label, detail);
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'button secondary';
  cancel.textContent = 'Cancel';
  top.append(cancel);
  const bar = document.createElement('progress');
  bar.max = file.size || 1;
  bar.value = 0;
  line.append(top, bar);
  $('#uploadStatus').prepend(line);
  return { line, detail, bar, cancel };
}

function triggerStreamingDownload(transferId, fileName) {
  const url = `/api/requests/${encodeURIComponent(transferId)}/file?key=${encodeURIComponent(key)}&deviceId=${encodeURIComponent(deviceId)}`;
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

async function downloadFile(item, button) {
  button.disabled = true;
  button.textContent = 'Starting…';
  setBridgeActive(true);
  try {
    const transfer = await api('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        direction: 'download',
        name: item.name,
        size: item.size,
        fileId: item.id,
        deviceId,
        targetDeviceId: deviceId,
        deviceName
      })
    });
    await api(`/api/requests/${transfer.id}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'accepted' })
    });
    triggerStreamingDownload(transfer.id, item.name);
    button.textContent = 'Saving…';
    setTimeout(() => {
      button.disabled = false;
      button.textContent = 'Receive';
      setBridgeActive(false);
    }, 1800);
  } catch (error) {
    button.disabled = false;
    button.textContent = 'Receive';
    setBridgeActive(false);
    $('#clipboardState').textContent = error.message;
  }
}

async function uploadFile(file, progress) {
  setBridgeActive(true);
  const transfer = await api('/api/requests', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ direction: 'upload', name: file.name, size: file.size, deviceId, deviceName })
  });
  progress.detail.textContent = 'Waiting for computer to accept…';
  let decision;
  do {
    await new Promise((resolve) => setTimeout(resolve, 750));
    decision = await api(`/api/requests/${transfer.id}`);
  } while (decision.status === 'pending');

  if (decision.status !== 'accepted') {
    setBridgeActive(false);
    throw new Error('The computer declined this file.');
  }

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/upload');
    xhr.setRequestHeader('Authorization', `Bearer ${key}`);
    xhr.setRequestHeader('X-DropLink-Device-Id', deviceId);
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    xhr.setRequestHeader('X-Transfer-Id', transfer.id);
    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      progress.bar.value = event.loaded;
      progress.detail.textContent = `${Math.round((event.loaded / event.total) * 100)}% · ${fmtBytes(event.loaded)} / ${fmtBytes(event.total)}`;
    };
    xhr.onload = () => {
      setBridgeActive(false);
      let result = {};
      try { result = JSON.parse(xhr.responseText); } catch {}
      xhr.status >= 200 && xhr.status < 300
        ? resolve(result)
        : reject(new Error(result.error || `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => {
      setBridgeActive(false);
      reject(new Error('Connection interrupted. Keep both devices on the same Wi-Fi.'));
    };
    xhr.onabort = () => {
      setBridgeActive(false);
      reject(new Error('Transfer canceled.'));
    };
    progress.cancel.onclick = () => xhr.abort();
    xhr.send(file);
  });
}

function renderFiles(files = []) {
  const empty = document.createElement('span');
  empty.className = 'muted small';
  empty.dataset.emptyState = '1';
  empty.textContent = 'No files shared yet.';

  reconcileKeyedList($('#sharedFiles'), files, {
    getKey: (item) => item.id,
    transitionPrefix: 'pfile',
    emptyNode: empty,
    createNode: (item) => {
      const row = document.createElement('div');
      row.className = 'phone-file';
      const info = document.createElement('div');
      info.className = 'phone-file-info';
      const name = document.createElement('strong');
      const size = document.createElement('span');
      info.append(name, size);
      const receive = document.createElement('button');
      receive.type = 'button';
      receive.className = 'button secondary';
      receive.textContent = 'Receive';
      receive.addEventListener('click', () => downloadFile(item, receive));
      row.append(info, receive);
      return row;
    },
    updateNode: (row, item) => {
      row.querySelector('.phone-file-info strong').textContent = item.name;
      row.querySelector('.phone-file-info span').textContent = fmtBytes(item.size);
    }
  });
}

function updateClipboardUI(clip) {
  const enabled = Boolean(clip?.enabled);
  $('#clipboardState').textContent = enabled ? 'Clipboard sync is on.' : 'Clipboard sync is off on the computer.';
  $('#syncClipboard').disabled = !enabled;
  $('#sendClipboard').disabled = !enabled;
  if (enabled && clip.revision > seenRevision && clip.origin === 'desktop') {
    seenRevision = clip.revision;
    $('#syncClipboard').dataset.text = clip.text || '';
    $('#syncClipboard').textContent = 'Copy latest';
  }
}

function queueIncoming(request) {
  if (request.direction !== 'download' || request.status !== 'pending' || shownRequests.has(request.id)) return;
  if (request.targetDeviceId && request.targetDeviceId !== deviceId) return;
  shownRequests.add(request.id);
  incomingQueue.push(request);
  showNextIncoming();
}

function showNextIncoming() {
  const dialog = $('#phoneIncomingDialog');
  if (dialog.open || !incomingQueue.length) return;
  const req = incomingQueue.shift();
  dialog.dataset.requestId = req.id;
  dialog.dataset.fileName = req.name;
  $('#phoneIncomingName').textContent = req.name;
  $('#phoneIncomingDetail').textContent = `${req.deviceName || 'Computer'} wants to send ${fmtBytes(req.size)}. Receive this file?`;
  dialog.showModal();
}

async function decideIncoming(action) {
  const dialog = $('#phoneIncomingDialog');
  const id = dialog.dataset.requestId;
  const fileName = dialog.dataset.fileName || 'file';
  if (!id) return;
  try {
    await api(`/api/requests/${id}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action })
    });
    if (action === 'accepted') {
      setBridgeActive(true);
      triggerStreamingDownload(id, fileName);
      setTimeout(() => setBridgeActive(false), 1800);
    }
  } catch (error) {
    $('#clipboardState').textContent = error.message;
  }
  dialog.dataset.requestId = '';
  await closeTopLayer(dialog);
  setTimeout(showNextIncoming, 80);
}

async function ensureRegistered() {
  if (registered) return;
  try {
    const res = await api('/api/device', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: deviceId, name: deviceName, kind: 'browser' })
    });
    if (res.host) $('#bridgeHostLabel').textContent = res.host;
    registered = true;
  } catch {
    // Retry on next event
  }
}

function connectStream() {
  const es = new EventSource(`/api/events?key=${encodeURIComponent(key)}&deviceId=${encodeURIComponent(deviceId)}`);
  es.addEventListener('snapshot', (e) => {
    const snap = JSON.parse(e.data);
    if (snap.device) $('#bridgeHostLabel').textContent = snap.device;
    renderFiles(snap.files || []);
    updateClipboardUI(snap.clipboard);
    for (const req of snap.requests || []) queueIncoming(req);
    void ensureRegistered();
  });
  es.addEventListener('files:synced', (e) => {
    const data = JSON.parse(e.data);
    renderFiles(data.files || []);
  });
  es.addEventListener('transfer:created', (e) => {
    const { request } = JSON.parse(e.data);
    queueIncoming(request);
  });
  es.addEventListener('clipboard:updated', (e) => {
    updateClipboardUI(JSON.parse(e.data));
  });
  es.onopen = () => {
    document.body.classList.add('connected');
    $('#connectionLabel').textContent = 'Connected';
  };
  es.onerror = () => {
    $('#connectionLabel').textContent = 'Reconnecting…';
  };
}

$('#uploadInput').addEventListener('change', async (event) => {
  for (const file of event.target.files) {
    const progress = createTransferItem(file);
    try {
      const result = await uploadFile(file, progress);
      progress.bar.value = file.size || 1;
      progress.detail.textContent = `✓ Sent · ${fmtBytes(result.size)}`;
      progress.line.classList.add('complete');
      progress.cancel.hidden = true;
    } catch (error) {
      progress.detail.textContent = error.message;
      progress.line.classList.add('failed');
    }
  }
  event.target.value = '';
});

$('#syncClipboard').addEventListener('click', async (event) => {
  const text = event.currentTarget.dataset.text;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    event.currentTarget.textContent = 'Copied';
  } catch {
    $('#clipboardState').textContent = 'Allow clipboard access in your browser, then retry.';
  }
});

$('#sendClipboard').addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text) {
      await api('/api/clipboard', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, origin: 'phone' })
      });
      $('#clipboardState').textContent = 'Text sent to computer.';
    }
  } catch {
    $('#clipboardState').textContent = 'Allow clipboard access in your browser, then retry.';
  }
});

$('#phoneAcceptTransfer').addEventListener('click', () => decideIncoming('accepted'));
$('#phoneDeclineTransfer').addEventListener('click', () => decideIncoming('declined'));
$('#phoneIncomingDialog').addEventListener('cancel', (event) => {
  event.preventDefault();
  decideIncoming('declined');
});

if (!key) {
  $('#sharedFiles').textContent = 'Scan the pairing code again.';
} else {
  connectStream();
}
