const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');

const DEFAULT_PORT = Number(process.env.DROPLINK_PORT || 47831);
const MAX_UPLOAD = 2 * 1024 * 1024 * 1024;
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.glb': 'model/gltf-binary',
  '.wasm': 'application/wasm'
};

function getAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter(Boolean)
    .filter((item) => item.family === 'IPv4' && !item.internal)
    .map((item) => item.address);
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-File-Name, X-Transfer-Id, X-DropLink-Device-Id',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS'
  });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

function safeName(value) {
  const name = path.basename(String(value || 'file')).replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').trim();
  return name && name !== '.' && name !== '..' ? name.slice(0, 180) : 'file';
}

function publicRequest(item) {
  const { fileId, ...visible } = item;
  return visible;
}

async function readBody(req, maxBytes) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > maxBytes) throw new Error('Request too large.');
  }
  return body;
}

/**
 * Tracks transfer byte progress and emits throttled speed telemetry.
 */
function createSpeedTracker(transfer, emit) {
  let lastAt = Date.now();
  let lastBytes = 0;
  let lastEmitAt = 0;
  return {
    update(bytesTransferred, force = false) {
      transfer.bytesTransferred = bytesTransferred;
      const now = Date.now();
      const speedElapsed = now - lastAt;
      if (speedElapsed >= 250) {
        transfer.speedBps = Math.round(((bytesTransferred - lastBytes) * 1000) / speedElapsed);
        lastAt = now;
        lastBytes = bytesTransferred;
      }
      if (force || now - lastEmitAt >= 90) {
        lastEmitAt = now;
        emit('transfer:progress', { request: publicRequest(transfer) });
      }
    }
  };
}

function startServer(options = {}) {
  const port = options.port ?? DEFAULT_PORT;
  const hostAddress = options.host || '0.0.0.0';
  const secret = options.secret || crypto.randomBytes(24).toString('base64url');
  const dataDir = options.dataDir || path.join(os.homedir(), 'Downloads', 'DropLink');
  const publicDir = options.publicDir || path.join(__dirname, '..', 'public');
  const saveDevices = options.saveDevices || (() => {});
  const saveClipboard = options.saveClipboard || (async () => {});
  const saveState = options.saveState || (async () => {});

  const shared = new Map();
  const requests = new Map();
  const pairedDevices = new Map();
  const sseClients = new Set();

  let clipboardSyncEnabled = Boolean(options.clipboardSyncEnabled);
  let clipboard = { text: '', revision: 0, origin: '' };
  let clipboardWriter = null;
  let lastPresenceEmitAt = 0;

  for (const device of options.pairedDevices || []) {
    if (device?.id) pairedDevices.set(device.id, { ...device });
  }
  for (const item of options.sharedFiles || []) {
    if (item?.id && item.diskPath && fs.existsSync(item.diskPath)) shared.set(item.id, { ...item });
  }
  for (const item of options.requests || []) {
    if (!item?.id || !['upload', 'download'].includes(item.direction)) continue;
    const copy = { ...item };
    if (copy.status === 'transferring') {
      copy.status = 'pending';
      copy.bytesTransferred = 0;
      copy.speedBps = 0;
      copy.updatedAt = new Date().toISOString();
    }
    requests.set(copy.id, copy);
  }

  function authorized(req, url) {
    const header = req.headers.authorization || '';
    return header === `Bearer ${secret}` || url.searchParams.get('key') === secret;
  }

  function getPublicFiles() {
    let pruned = false;
    for (const [id, item] of shared) {
      if (item.diskPath && !fs.existsSync(item.diskPath)) {
        shared.delete(id);
        pruned = true;
      }
    }
    const list = [...shared.values()].map(({ diskPath, ...item }) => item);
    if (pruned) {
      void persistCollections().catch(() => {});
      emit('files:synced', { action: 'snapshot', files: list });
    }
    return list;
  }

  function snapshotPayload() {
    return {
      device: os.hostname(),
      clipboardSyncEnabled,
      clipboard: { enabled: clipboardSyncEnabled, ...clipboard },
      files: getPublicFiles(),
      requests: [...requests.values()].filter((item) => item.status === 'pending').map(publicRequest),
      activeRequests: [...requests.values()]
        .filter((item) => item.status === 'transferring' || item.status === 'accepted')
        .map(publicRequest),
      pairedDevices: [...pairedDevices.values()]
    };
  }

  function emit(eventName, payload) {
    if (!sseClients.size) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      client.write(frame);
    }
  }

  async function persistCollections() {
    await saveState(
      [...requests.values()].map((item) => ({ ...item })),
      [...shared.values()].map((item) => ({ ...item }))
    );
  }

  function expireRequests() {
    const now = Date.now();
    const cleanup = now - 24 * 60 * 60 * 1000;
    for (const [id, item] of requests) {
      if (item.status !== 'pending' && Date.parse(item.updatedAt || item.createdAt) < cleanup) {
        requests.delete(id);
      }
    }
  }

  function touchDevice(deviceId) {
    if (!deviceId) return;
    const paired = pairedDevices.get(deviceId);
    if (!paired) return;
    const wasOffline = Date.now() - Date.parse(paired.lastSeen || 0) >= 12_000;
    paired.lastSeen = new Date().toISOString();
    const now = Date.now();
    if (wasOffline || now - lastPresenceEmitAt >= 5_000) {
      lastPresenceEmitAt = now;
      emit('device:updated', { device: paired, pairedDevices: [...pairedDevices.values()] });
    }
  }

  async function route(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    expireRequests();

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-File-Name, X-Transfer-Id, X-DropLink-Device-Id',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
        'Access-Control-Max-Age': '600'
      });
      return res.end();
    }

    const reqDeviceId = String(req.headers['x-droplink-device-id'] || url.searchParams.get('deviceId') || '');
    if (reqDeviceId && authorized(req, url)) {
      touchDevice(reqDeviceId);
    }

    if (url.pathname === '/health') return send(res, 200, { ok: true });

    if (url.pathname === '/api/events' && req.method === 'GET') {
      if (!authorized(req, url)) return send(res, 401, { error: 'Pair this device using the desktop QR code.' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*'
      });
      res.write(`event: snapshot\ndata: ${JSON.stringify(snapshotPayload())}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (url.pathname === '/api/info' && req.method === 'GET') {
      if (!authorized(req, url)) return send(res, 401, { error: 'Pair this device using the desktop QR code.' });
      const snap = snapshotPayload();
      return send(res, 200, {
        device: snap.device,
        clipboardSyncEnabled: snap.clipboardSyncEnabled,
        files: snap.files,
        requests: snap.requests,
        pairedDevices: snap.pairedDevices
      });
    }

    if (url.pathname === '/api/device' && req.method === 'POST') {
      if (!authorized(req, url)) return send(res, 401, { error: 'Pair this device using the desktop QR code.' });
      try {
        const body = JSON.parse(await readBody(req, 8192));
        if (!body.id || !body.name) return send(res, 400, { error: 'Device name and ID are required.' });
        const existing = pairedDevices.get(String(body.id).slice(0, 100));
        const device = {
          id: String(body.id).slice(0, 100),
          name: String(body.name).slice(0, 80),
          kind: ['android', 'browser', 'desktop'].includes(body.kind) ? body.kind : existing?.kind || 'android',
          lastSeen: new Date().toISOString()
        };
        pairedDevices.set(device.id, device);
        await saveDevices();
        emit('device:updated', { device, isNew: !existing, pairedDevices: [...pairedDevices.values()] });
        return send(res, 200, { device, host: os.hostname() });
      } catch {
        return send(res, 400, { error: 'Invalid device details.' });
      }
    }

    if (url.pathname === '/api/requests' && req.method === 'GET') {
      if (!authorized(req, url)) return send(res, 401, { error: 'Pair this device using the desktop QR code.' });
      return send(res, 200, [...requests.values()].map(publicRequest));
    }

    if (url.pathname === '/api/requests' && req.method === 'POST') {
      if (!authorized(req, url)) return send(res, 401, { error: 'Pair this device using the desktop QR code.' });
      try {
        const body = JSON.parse(await readBody(req, 8192));
        if (!['upload', 'download'].includes(body.direction) || !body.name) {
          return send(res, 400, { error: 'Transfer details are incomplete.' });
        }
        if (body.direction === 'download' && !shared.has(String(body.fileId))) {
          return send(res, 404, { error: 'The selected file is no longer available.' });
        }
        const request = {
          id: crypto.randomUUID(),
          direction: body.direction,
          name: safeName(body.name),
          size: Math.max(0, Number(body.size) || 0),
          fileId: String(body.fileId || ''),
          deviceId: String(body.deviceId || ''),
          targetDeviceId: String(body.targetDeviceId || ''),
          deviceName: String(body.deviceName || 'Nearby device').slice(0, 80),
          status: 'pending',
          bytesTransferred: 0,
          speedBps: 0,
          createdAt: new Date().toISOString()
        };
        requests.set(request.id, request);
        await persistCollections();
        emit('transfer:created', { request: publicRequest(request) });
        return send(res, 201, publicRequest(request));
      } catch {
        return send(res, 400, { error: 'Invalid transfer request.' });
      }
    }

    const requestMatch = url.pathname.match(/^\/api\/requests\/([a-f0-9-]+)(?:\/(decision|file))?$/);
    if (requestMatch) {
      if (!authorized(req, url)) return send(res, 401, { error: 'Pair this device using the desktop QR code.' });
      const request = requests.get(requestMatch[1]);
      if (!request) return send(res, 404, { error: 'Transfer request not found.' });
      if (!requestMatch[2] && req.method === 'GET') return send(res, 200, publicRequest(request));

      if (requestMatch[2] === 'decision' && req.method === 'POST') {
        if (request.direction === 'upload' && reqDeviceId) {
          return send(res, 403, { error: 'Only the computer can accept this transfer.' });
        }
        if (request.direction === 'download' && request.targetDeviceId && reqDeviceId !== request.targetDeviceId) {
          return send(res, 403, { error: 'This transfer is for a different paired device.' });
        }
        try {
          const body = JSON.parse(await readBody(req, 2048));
          if (!['accepted', 'declined'].includes(body.action) || request.status !== 'pending') {
            return send(res, 409, { error: 'This request is no longer waiting.' });
          }
          request.status = body.action;
          request.updatedAt = new Date().toISOString();
          await persistCollections();
          emit('transfer:decision', { request: publicRequest(request) });
          return send(res, 200, publicRequest(request));
        } catch {
          return send(res, 400, { error: 'Invalid response.' });
        }
      }

      if (requestMatch[2] === 'file' && req.method === 'GET') {
        if (request.direction !== 'download' || request.status !== 'accepted') {
          return send(res, 403, { error: 'Accept this transfer on the receiving device first.' });
        }
        if (request.targetDeviceId && reqDeviceId !== request.targetDeviceId) {
          return send(res, 403, { error: 'This transfer is for a different paired device.' });
        }
        const item = shared.get(request.fileId);
        if (!item || !fs.existsSync(item.diskPath)) return send(res, 404, { error: 'File not found.' });
        request.status = 'transferring';
        request.bytesTransferred = 0;
        request.speedBps = 0;
        await persistCollections();
        emit('transfer:progress', { request: publicRequest(request) });

        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': item.size,
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(item.name)}`,
          'X-Content-Type-Options': 'nosniff',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });

        const stream = fs.createReadStream(item.diskPath);
        const tracker = createSpeedTracker(request, emit);
        let transferred = 0;
        stream.on('data', (chunk) => {
          transferred += chunk.length;
          tracker.update(transferred);
        });
        stream.on('error', (error) => {
          request.status = 'failed';
          request.error = error.message;
          request.updatedAt = new Date().toISOString();
          emit('transfer:failed', { request: publicRequest(request) });
          if (!res.writableEnded) res.destroy(error);
          void persistCollections().catch(() => {});
        });
        stream.on('end', () => {
          request.status = 'complete';
          request.updatedAt = new Date().toISOString();
          request.bytesTransferred = item.size;
          emit('transfer:complete', { request: publicRequest(request) });
          void persistCollections().catch((error) => console.error('Could not save completed transfer:', error));
        });
        stream.pipe(res);
        return;
      }

      return send(res, 405, { error: 'Method not allowed.' });
    }

    if (url.pathname === '/api/upload' && req.method === 'POST') {
      if (!authorized(req, url)) return send(res, 401, { error: 'Pair this device using the desktop QR code.' });
      const transfer = requests.get(String(req.headers['x-transfer-id'] || ''));
      if (!transfer || transfer.direction !== 'upload' || transfer.status !== 'accepted') {
        return send(res, 403, { error: 'The receiving device must accept this transfer first.' });
      }
      if (transfer.deviceId && reqDeviceId !== transfer.deviceId) {
        return send(res, 403, { error: 'This transfer belongs to a different paired device.' });
      }
      const declared = Number(req.headers['content-length'] || 0);
      if (!Number.isFinite(declared) || (req.headers['content-length'] === undefined && req.headers['transfer-encoding'] !== 'chunked')) {
        return send(res, 411, { error: 'A valid file size is required.' });
      }
      if (declared > MAX_UPLOAD) return send(res, 413, { error: 'File exceeds the 2 GB limit.' });

      await fs.promises.mkdir(dataDir, { recursive: true });
      const original = safeName(decodeURIComponent(req.headers['x-file-name'] || 'file'));
      let name = original;
      let suffix = 1;
      while (fs.existsSync(path.join(dataDir, name))) {
        const ext = path.extname(original);
        const stem = path.basename(original, ext);
        name = `${stem} (${suffix++})${ext}`;
      }
      const target = path.join(dataDir, name);
      let bytes = 0;
      const limiter = new Transform({
        transform(chunk, _enc, cb) {
          bytes += chunk.length;
          if (bytes > MAX_UPLOAD) return cb(new Error('File exceeds the 2 GB limit.'));
          cb(null, chunk);
        }
      });

      try {
        if (declared > 0 && declared <= MAX_UPLOAD) {
          limiter.on('flush', (cb) => (bytes === declared ? cb() : cb(new Error('Upload ended before all file bytes arrived.'))));
        }
        transfer.status = 'transferring';
        transfer.bytesTransferred = 0;
        transfer.speedBps = 0;
        await persistCollections();
        emit('transfer:progress', { request: publicRequest(transfer) });

        const tracker = createSpeedTracker(transfer, emit);
        limiter.on('data', () => tracker.update(bytes));

        await pipeline(req, limiter, fs.createWriteStream(target, { flags: 'wx' }));

        const id = crypto.randomUUID();
        const item = { id, name, size: bytes, direction: 'received', createdAt: new Date().toISOString() };
        shared.set(id, { ...item, diskPath: target });
        transfer.status = 'complete';
        transfer.bytesTransferred = bytes;
        transfer.updatedAt = new Date().toISOString();
        transfer.fileId = id;
        await persistCollections();
        emit('files:synced', { action: 'added', file: item, files: getPublicFiles() });
        emit('transfer:complete', { request: publicRequest(transfer), file: item });
        return send(res, 201, item);
      } catch (error) {
        transfer.status = 'failed';
        transfer.updatedAt = new Date().toISOString();
        transfer.error = error.message;
        await fs.promises.rm(target, { force: true });
        await persistCollections();
        emit('transfer:failed', { request: publicRequest(transfer) });
        return send(res, error.message.includes('2 GB') ? 413 : 400, { error: error.message });
      }
    }

    if (url.pathname.startsWith('/api/files/') && req.method === 'GET') {
      if (!authorized(req, url)) return send(res, 401, { error: 'Pair this device using the desktop QR code.' });
      const item = shared.get(url.pathname.split('/').pop());
      if (!item || !fs.existsSync(item.diskPath)) return send(res, 404, { error: 'File not found.' });
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': item.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(item.name)}`,
        'X-Content-Type-Options': 'nosniff',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      });
      return fs.createReadStream(item.diskPath).pipe(res);
    }

    if (url.pathname === '/api/clipboard' && req.method === 'GET') {
      if (!authorized(req, url)) return send(res, 401, { error: 'Pair this device using the desktop QR code.' });
      return send(res, 200, { enabled: clipboardSyncEnabled, ...clipboard });
    }

    if (url.pathname === '/api/clipboard' && req.method === 'PUT') {
      if (!authorized(req, url)) return send(res, 401, { error: 'Pair this device using the desktop QR code.' });
      if (!clipboardSyncEnabled) return send(res, 403, { error: 'Clipboard sync is off.' });
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 128 * 1024) return send(res, 413, { error: 'Clipboard text is too large.' });
      }
      try {
        const next = JSON.parse(body);
        if (typeof next.text !== 'string' || next.text.length > 32_000) {
          return send(res, 400, { error: 'Invalid clipboard text.' });
        }
        clipboard = { text: next.text, revision: clipboard.revision + 1, origin: String(next.origin || 'phone').slice(0, 80) };
        if (clipboardWriter && clipboard.origin !== 'desktop') clipboardWriter(clipboard.text);
        emit('clipboard:updated', { enabled: clipboardSyncEnabled, ...clipboard });
        return send(res, 200, clipboard);
      } catch {
        return send(res, 400, { error: 'Invalid request.' });
      }
    }

    if (url.pathname === '/api/clipboard' && req.method === 'POST') {
      if (!authorized(req, url)) return send(res, 401, { error: 'Pair this device using the desktop QR code.' });
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1024) return send(res, 413, { error: 'Invalid clipboard setting.' });
      }
      try {
        const next = JSON.parse(body);
        if (typeof next.enabled !== 'boolean') return send(res, 400, { error: 'Invalid clipboard setting.' });
        clipboardSyncEnabled = next.enabled;
        await saveClipboard(clipboardSyncEnabled);
        emit('clipboard:updated', { enabled: clipboardSyncEnabled, ...clipboard });
        return send(res, 200, { enabled: clipboardSyncEnabled });
      } catch {
        return send(res, 400, { error: 'Invalid request.' });
      }
    }

    if (url.pathname === '/') {
      res.writeHead(302, { Location: `/phone.html?key=${encodeURIComponent(secret)}`, 'Cache-Control': 'no-store' });
      return res.end();
    }

    const file = path.resolve(publicDir, `.${decodeURIComponent(url.pathname)}`);
    if (!file.startsWith(`${path.resolve(publicDir)}${path.sep}`)) return send(res, 403, { error: 'Forbidden.' });
    res.setHeader('Content-Type', CONTENT_TYPES[path.extname(file)] || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Access-Control-Allow-Origin', '*');
    fs.createReadStream(file)
      .on('error', () => {
        if (!res.headersSent) send(res, 404, { error: 'Not found.' });
      })
      .pipe(res);
  }

  const server = http.createServer((req, res) => {
    Promise.resolve(route(req, res)).catch((error) => {
      if (!res.headersSent) send(res, 500, { error: 'The request could not be completed.' });
      else res.destroy(error);
    });
  });

  const heartbeat = setInterval(() => {
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      client.write(': ping\n\n');
    }
  }, 15_000);
  heartbeat.unref();

  server.on('close', () => {
    clearInterval(heartbeat);
    for (const client of sseClients) {
      if (!client.writableEnded) client.end();
    }
    sseClients.clear();
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, hostAddress, () => {
      const boundPort = server.address().port;
      resolve({
        server,
        port: boundPort,
        secret,
        addresses: getAddresses(),
        pairedDevices,
        requests,
        sharedFiles: shared,
        async setClipboardSyncEnabled(value) {
          clipboardSyncEnabled = Boolean(value);
          await saveClipboard(clipboardSyncEnabled);
          emit('clipboard:updated', { enabled: clipboardSyncEnabled, ...clipboard });
        },
        setClipboardWriter(writer) {
          clipboardWriter = writer;
        },
        addSharedFile(filePath) {
          const stat = fs.statSync(filePath);
          const id = crypto.randomUUID();
          const item = { id, name: path.basename(filePath), size: stat.size, direction: 'sent', createdAt: new Date().toISOString(), diskPath: filePath };
          shared.set(id, item);
          const publicItem = { id, name: item.name, size: item.size, direction: item.direction, createdAt: item.createdAt };
          emit('files:synced', { action: 'added', file: publicItem, files: getPublicFiles() });
          return publicItem;
        },
        removeSharedFile(id) {
          if (shared.delete(id)) {
            emit('files:synced', { action: 'removed', fileId: id, files: getPublicFiles() });
          }
        }
      });
    });
  });
}

module.exports = { startServer };
