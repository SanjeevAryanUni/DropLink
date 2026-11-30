const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { generateSelfSignedCert, certFingerprintSha256 } = require('./tls.cjs');
const { collectFolderEntries, streamFolderZip } = require('./zip-stream.cjs');

const DEFAULT_PORT = Number(process.env.DROPLINK_PORT || 47831);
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

function send(res, status, body, type = 'application/json; charset=utf-8', extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers':
      'Authorization, Content-Type, Range, X-File-Name, X-Transfer-Id, X-DropLink-Device-Id, X-Upload-Offset, X-Relative-Path, X-Folder-Group',
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Expose-Headers': 'X-Upload-Offset, Content-Range, Accept-Ranges',
    ...extraHeaders
  });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

function safeName(value) {
  const name = path.basename(String(value || 'file')).replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').trim();
  return name && name !== '.' && name !== '..' ? name.slice(0, 180) : 'file';
}

function safeRelativeSegments(rawPath) {
  if (!rawPath) return null;
  const parts = String(rawPath)
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => seg.trim())
    .filter(Boolean);
  if (!parts.length || parts.length > 16) return null;
  const cleaned = [];
  for (const seg of parts) {
    if (seg === '.' || seg === '..') return null;
    cleaned.push(safeName(seg));
  }
  return cleaned;
}

function publicRequest(item) {
  const { fileId, partPath, ...visible } = item;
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
function createSpeedTracker(transfer, emit, baseOffset = 0) {
  let lastAt = Date.now();
  let lastBytes = baseOffset;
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

function parseRange(header, totalSize) {
  if (!header || !Number.isFinite(totalSize) || totalSize <= 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(header).trim());
  if (!match) return null;
  const start = match[1] === '' ? 0 : Number(match[1]);
  const end = match[2] === '' ? totalSize - 1 : Math.min(Number(match[2]), totalSize - 1);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= totalSize) {
    return 'invalid';
  }
  return { start, end };
}

function moveFileSafe(src, dest) {
  return fs.promises.rename(src, dest).catch(async (err) => {
    if (err.code !== 'EXDEV') throw err;
    await fs.promises.copyFile(src, dest);
    await fs.promises.rm(src, { force: true });
  });
}

function startServer(options = {}) {
  const port = options.port ?? DEFAULT_PORT;
  const hostAddress = options.host || '0.0.0.0';
  const secret = options.secret || crypto.randomBytes(24).toString('base64url');
  const dataDir = options.dataDir || path.join(os.homedir(), 'Downloads', 'DropLink');
  const partDir = path.join(dataDir, '.droplink-part');
  const publicDir = options.publicDir || path.join(__dirname, '..', 'public');
  const maxUpload = options.maxUploadBytes ?? Infinity;
  const saveDevices = options.saveDevices || (() => {});
  const saveClipboard = options.saveClipboard || (async () => {});
  const saveState = options.saveState || (async () => {});

  const addresses = getAddresses();
  const useTls = options.tls !== false;
  let certPem = options.certPem || '';
  let keyPem = options.keyPem || '';
  let fingerprint = '';

  if (useTls) {
    if (!certPem || !keyPem) {
      const generated = generateSelfSignedCert({
        commonName: 'DropLink',
        ipAddresses: addresses,
        dnsNames: ['localhost', os.hostname(), `${os.hostname()}.local`]
      });
      certPem = generated.certPem;
      keyPem = generated.keyPem;
      fingerprint = generated.fingerprint;
    } else {
      fingerprint = certFingerprintSha256(certPem);
    }
  }

  const shared = new Map();
  const requests = new Map();
  const pairedDevices = new Map();
  const sseClients = new Set();
  const pinAttempts = new Map();

  let pairingCode = '';
  let pairingExpiresAt = 0;
  let consecutiveBadPins = 0;

  let clipboardSyncEnabled = Boolean(options.clipboardSyncEnabled);
  let clipboard = { text: '', revision: 0, origin: '' };
  let clipboardWriter = null;
  let lastPresenceEmitAt = 0;

  function rotatePairingCode() {
    pairingCode = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    pairingExpiresAt = Date.now() + 5 * 60 * 1000;
    consecutiveBadPins = 0;
    return { code: pairingCode, expiresAt: pairingExpiresAt };
  }

  function getPairingCode() {
    if (!pairingCode || Date.now() > pairingExpiresAt) return rotatePairingCode();
    return { code: pairingCode, expiresAt: pairingExpiresAt };
  }

  rotatePairingCode();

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
      copy.status = copy.direction === 'upload' && copy.partPath && fs.existsSync(copy.partPath) ? 'paused' : 'pending';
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

  function getPartSize(request) {
    if (!request?.partPath) return 0;
    try {
      return fs.statSync(request.partPath).size;
    } catch {
      return 0;
    }
  }

  function enrichRequest(item) {
    const pub = publicRequest(item);
    if (item.direction === 'upload' && item.status !== 'complete') {
      pub.bytesReceived = getPartSize(item);
    }
    return pub;
  }

  function snapshotPayload() {
    return {
      device: os.hostname(),
      tls: useTls,
      fp: fingerprint,
      clipboardSyncEnabled,
      clipboard: { enabled: clipboardSyncEnabled, ...clipboard },
      files: getPublicFiles(),
      requests: [...requests.values()].filter((item) => item.status === 'pending').map(enrichRequest),
      activeRequests: [...requests.values()]
        .filter((item) => ['transferring', 'accepted', 'paused'].includes(item.status))
        .map(enrichRequest),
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
      if (item.status !== 'pending' && item.status !== 'paused' && Date.parse(item.updatedAt || item.createdAt) < cleanup) {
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
    const proto = useTls ? 'https' : 'http';
    const url = new URL(req.url, `${proto}://${req.headers.host || 'localhost'}`);
    expireRequests();

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers':
          'Authorization, Content-Type, Range, X-File-Name, X-Transfer-Id, X-DropLink-Device-Id, X-Upload-Offset, X-Relative-Path, X-Folder-Group',
        'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Expose-Headers': 'X-Upload-Offset, Content-Range, Accept-Ranges',
        'Access-Control-Max-Age': '600'
      });
      return res.end();
    }

    const reqDeviceId = String(req.headers['x-droplink-device-id'] || url.searchParams.get('deviceId') || '');
    if (reqDeviceId && authorized(req, url)) {
      touchDevice(reqDeviceId);
    }

    if (url.pathname === '/health') {
      return send(res, 200, { ok: true, tls: useTls, fp: fingerprint, host: os.hostname() });
    }

    // Rate-limited 6-digit PIN pairing exchange
    if (url.pathname === '/api/pair/pin' && req.method === 'POST') {
      const ip = String(req.socket.remoteAddress || 'unknown');
      const now = Date.now();
      const record = pinAttempts.get(ip);
      if (record && record.resetAt > now && record.count >= 5) {
        return send(res, 429, { error: 'Too many pairing attempts. Wait a few minutes or scan the QR code.' });
      }
      try {
        const body = JSON.parse(await readBody(req, 4096));
        const submitted = String(body.code || '').trim();
        const active = getPairingCode();
        const expectedBuf = Buffer.from(active.code, 'utf8');
        const submittedBuf = Buffer.from(submitted, 'utf8');
        const valid =
          submittedBuf.length === expectedBuf.length &&
          crypto.timingSafeEqual(submittedBuf, expectedBuf) &&
          Date.now() <= active.expiresAt;

        if (!valid) {
          const nextCount = record && record.resetAt > now ? record.count + 1 : 1;
          pinAttempts.set(ip, { count: nextCount, resetAt: now + 5 * 60_000 });
          consecutiveBadPins++;
          if (consecutiveBadPins >= 3) {
            const rotated = rotatePairingCode();
            emit('pair:code-rotated', rotated);
          }
          return send(res, 401, { error: 'Invalid or expired 6-digit pairing code.' });
        }

        if (!body.deviceId || !body.deviceName) {
          return send(res, 400, { error: 'Device ID and name are required.' });
        }

        const id = String(body.deviceId).slice(0, 100);
        const existing = pairedDevices.get(id);
        const device = {
          id,
          name: String(body.deviceName).slice(0, 80),
          kind: ['android', 'browser', 'desktop'].includes(body.kind) ? body.kind : 'android',
          lastSeen: new Date().toISOString()
        };
        pairedDevices.set(id, device);
        await saveDevices();

        const rotated = rotatePairingCode();
        emit('pair:code-rotated', rotated);
        emit('device:updated', { device, isNew: !existing, pairedDevices: [...pairedDevices.values()] });

        const boundPort = server.address()?.port || port;
        const hostIp = addresses[0] || '127.0.0.1';
        const base = `${proto}://${req.headers.host || `${hostIp}:${boundPort}`}`;
        return send(res, 200, {
          url: `${base}/?key=${encodeURIComponent(secret)}`,
          baseUrl: base,
          key: secret,
          fp: fingerprint,
          tls: useTls,
          host: os.hostname(),
          device
        });
      } catch {
        return send(res, 400, { error: 'Invalid pairing payload.' });
      }
    }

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
        tls: snap.tls,
        fp: snap.fp,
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
      return send(res, 200, [...requests.values()].map(enrichRequest));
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
        const id = crypto.randomUUID();
        const request = {
          id,
          direction: body.direction,
          name: safeName(body.name),
          size: Math.max(0, Number(body.size) || 0),
          fileId: String(body.fileId || ''),
          deviceId: String(body.deviceId || ''),
          targetDeviceId: String(body.targetDeviceId || ''),
          deviceName: String(body.deviceName || 'Nearby device').slice(0, 80),
          relativePath: body.relativePath ? String(body.relativePath).slice(0, 500) : '',
          folderGroup: body.folderGroup ? safeName(body.folderGroup) : '',
          partPath: body.direction === 'upload' ? path.join(partDir, `${id}.part`) : '',
          status: 'pending',
          bytesTransferred: 0,
          speedBps: 0,
          createdAt: new Date().toISOString()
        };
        requests.set(request.id, request);
        await persistCollections();
        emit('transfer:created', { request: enrichRequest(request) });
        return send(res, 201, enrichRequest(request));
      } catch {
        return send(res, 400, { error: 'Invalid transfer request.' });
      }
    }

    const requestMatch = url.pathname.match(/^\/api\/requests\/([a-f0-9-]+)(?:\/(decision|file))?$/);
    if (requestMatch) {
      if (!authorized(req, url)) return send(res, 401, { error: 'Pair this device using the desktop QR code.' });
      const request = requests.get(requestMatch[1]);
      if (!request) return send(res, 404, { error: 'Transfer request not found.' });
      if (!requestMatch[2] && req.method === 'GET') return send(res, 200, enrichRequest(request));

      if (!requestMatch[2] && req.method === 'DELETE') {
        if (request.partPath) await fs.promises.rm(request.partPath, { force: true }).catch(() => {});
        request.status = 'declined';
        request.updatedAt = new Date().toISOString();
        await persistCollections();
        return send(res, 200, enrichRequest(request));
      }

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
          emit('transfer:decision', { request: enrichRequest(request) });
          return send(res, 200, enrichRequest(request));
        } catch {
          return send(res, 400, { error: 'Invalid response.' });
        }
      }

      if (requestMatch[2] === 'file' && req.method === 'GET') {
        if (request.direction !== 'download' || !['accepted', 'paused'].includes(request.status)) {
          return send(res, 403, { error: 'Accept this transfer on the receiving device first.' });
        }
        if (request.targetDeviceId && reqDeviceId !== request.targetDeviceId) {
          return send(res, 403, { error: 'This transfer is for a different paired device.' });
        }
        const item = shared.get(request.fileId);
        if (!item || !fs.existsSync(item.diskPath)) return send(res, 404, { error: 'File not found.' });

        request.status = 'transferring';
        request.speedBps = 0;
        await persistCollections();
        emit('transfer:progress', { request: enrichRequest(request) });

        // Folder transfers stream an uncompressed STORE-mode ZIP directly from disk
        if (item.kind === 'folder') {
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(item.name)}`,
            'X-Content-Type-Options': 'nosniff',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store'
          });
          const tracker = createSpeedTracker(request, emit);
          try {
            await streamFolderZip(item.diskPath, res, (written) => tracker.update(written));
            res.end();
            request.status = 'complete';
            request.updatedAt = new Date().toISOString();
            emit('transfer:complete', { request: enrichRequest(request) });
            void persistCollections().catch(() => {});
          } catch (error) {
            request.status = 'failed';
            request.error = error.message;
            request.updatedAt = new Date().toISOString();
            emit('transfer:failed', { request: enrichRequest(request) });
            if (!res.writableEnded) res.destroy(error);
            void persistCollections().catch(() => {});
          }
          return;
        }

        const range = parseRange(req.headers.range, item.size);
        if (range === 'invalid') {
          return send(res, 416, { error: 'Requested byte range is invalid.' }, 'application/json; charset=utf-8', {
            'Content-Range': `bytes */${item.size}`
          });
        }

        const start = range ? range.start : 0;
        const end = range ? range.end : Math.max(0, item.size - 1);
        const contentLength = item.size === 0 ? 0 : end - start + 1;

        const headers = {
          'Content-Type': 'application/octet-stream',
          'Content-Length': contentLength,
          'Accept-Ranges': 'bytes',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(item.name)}`,
          'X-Content-Type-Options': 'nosniff',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        };
        if (range) {
          headers['Content-Range'] = `bytes ${start}-${end}/${item.size}`;
        }

        res.writeHead(range ? 206 : 200, headers);
        if (item.size === 0) {
          res.end();
          request.status = 'complete';
          request.bytesTransferred = 0;
          request.updatedAt = new Date().toISOString();
          emit('transfer:complete', { request: enrichRequest(request) });
          void persistCollections().catch(() => {});
          return;
        }

        const stream = fs.createReadStream(item.diskPath, { start, end });
        const tracker = createSpeedTracker(request, emit, start);
        let transferred = start;
        let completed = false;
        stream.on('data', (chunk) => {
          transferred += chunk.length;
          tracker.update(transferred);
        });
        res.on('close', () => {
          if (!completed) {
            stream.destroy();
            request.status = 'paused';
            request.bytesTransferred = transferred;
            request.updatedAt = new Date().toISOString();
            emit('transfer:progress', { request: enrichRequest(request) });
            void persistCollections().catch(() => {});
          }
        });
        stream.on('error', (error) => {
          request.status = 'failed';
          request.error = error.message;
          request.updatedAt = new Date().toISOString();
          emit('transfer:failed', { request: enrichRequest(request) });
          if (!res.writableEnded) res.destroy(error);
          void persistCollections().catch(() => {});
        });
        stream.on('end', () => {
          completed = true;
          request.status = 'complete';
          request.updatedAt = new Date().toISOString();
          request.bytesTransferred = item.size;
          emit('transfer:complete', { request: enrichRequest(request) });
          void persistCollections().catch((error) => console.error('Could not save completed transfer:', error));
        });
        stream.pipe(res);
        return;
      }

      return send(res, 405, { error: 'Method not allowed.' });
    }

    // Offset query for resumable uploads
    if (url.pathname === '/api/upload' && req.method === 'HEAD') {
      if (!authorized(req, url)) return send(res, 401, { error: 'Pair this device using the desktop QR code.' });
      const transfer = requests.get(String(req.headers['x-transfer-id'] || url.searchParams.get('transferId') || ''));
      if (!transfer || transfer.direction !== 'upload') return send(res, 404, { error: 'Upload transfer not found.' });
      const existing = getPartSize(transfer);
      res.writeHead(200, {
        'X-Upload-Offset': String(existing),
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'X-Upload-Offset'
      });
      return res.end();
    }

    if (url.pathname === '/api/upload' && req.method === 'POST') {
      if (!authorized(req, url)) return send(res, 401, { error: 'Pair this device using the desktop QR code.' });
      const transfer = requests.get(String(req.headers['x-transfer-id'] || ''));
      if (!transfer || transfer.direction !== 'upload' || !['accepted', 'paused'].includes(transfer.status)) {
        return send(res, 403, { error: 'The receiving device must accept this transfer first.' });
      }
      if (transfer.deviceId && reqDeviceId !== transfer.deviceId) {
        return send(res, 403, { error: 'This transfer belongs to a different paired device.' });
      }

      const declaredChunk = Number(req.headers['content-length'] || 0);
      if (!Number.isFinite(declaredChunk) || (req.headers['content-length'] === undefined && req.headers['transfer-encoding'] !== 'chunked')) {
        return send(res, 411, { error: 'A valid chunk size is required.' });
      }

      const offset = Number(req.headers['x-upload-offset'] || 0);
      if (!Number.isInteger(offset) || offset < 0) {
        return send(res, 400, { error: 'Invalid upload offset.' });
      }

      await fs.promises.mkdir(partDir, { recursive: true });
      const partPath = transfer.partPath || path.join(partDir, `${transfer.id}.part`);
      transfer.partPath = partPath;
      const currentPartBytes = getPartSize(transfer);
      if (offset !== currentPartBytes) {
        return send(res, 409, { error: 'Upload offset mismatch.', expectedOffset: currentPartBytes });
      }

      const totalExpected = transfer.size > 0 ? transfer.size : offset + declaredChunk;
      if (Number.isFinite(maxUpload) && (offset + declaredChunk > maxUpload || totalExpected > maxUpload)) {
        return send(res, 413, { error: 'File exceeds configured upload limit.' });
      }

      const rawRel = req.headers['x-relative-path'] ? decodeURIComponent(req.headers['x-relative-path']) : transfer.relativePath;
      const relSegments = safeRelativeSegments(rawRel);
      let target;
      let displayName;

      if (relSegments && relSegments.length > 1) {
        target = path.join(dataDir, ...relSegments);
        displayName = relSegments.join('/');
      } else {
        const original = safeName(decodeURIComponent(req.headers['x-file-name'] || transfer.name || 'file'));
        let name = original;
        let suffix = 1;
        while (fs.existsSync(path.join(dataDir, name))) {
          const ext = path.extname(original);
          const stem = path.basename(original, ext);
          name = `${stem} (${suffix++})${ext}`;
        }
        target = path.join(dataDir, name);
        displayName = name;
      }

      let bytes = offset;
      const limiter = new Transform({
        transform(chunk, _enc, cb) {
          bytes += chunk.length;
          if (Number.isFinite(maxUpload) && bytes > maxUpload) {
            return cb(new Error('File exceeds configured upload limit.'));
          }
          cb(null, chunk);
        }
      });

      try {
        if (declaredChunk > 0) {
          limiter.on('flush', (cb) =>
            bytes - offset === declaredChunk ? cb() : cb(new Error('Upload paused before all chunk bytes arrived.'))
          );
        }

        transfer.status = 'transferring';
        transfer.bytesTransferred = offset;
        transfer.speedBps = 0;
        await persistCollections();
        emit('transfer:progress', { request: enrichRequest(transfer) });

        const tracker = createSpeedTracker(transfer, emit, offset);
        limiter.on('data', () => tracker.update(bytes));

        await pipeline(req, limiter, fs.createWriteStream(partPath, { flags: offset === 0 ? 'w' : 'a' }));

        if (transfer.size > 0 && bytes < transfer.size) {
          transfer.status = 'paused';
          transfer.bytesTransferred = bytes;
          transfer.updatedAt = new Date().toISOString();
          await persistCollections();
          emit('transfer:progress', { request: enrichRequest(transfer) });
          return send(res, 206, { status: 'paused', bytesReceived: bytes, expectedTotal: transfer.size });
        }

        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await moveFileSafe(partPath, target);

        const id = crypto.randomUUID();
        const item = { id, name: displayName, size: bytes, kind: 'file', direction: 'received', createdAt: new Date().toISOString() };
        shared.set(id, { ...item, diskPath: target });
        transfer.status = 'complete';
        transfer.bytesTransferred = bytes;
        transfer.updatedAt = new Date().toISOString();
        transfer.fileId = id;
        await persistCollections();
        emit('files:synced', { action: 'added', file: item, files: getPublicFiles() });
        emit('transfer:complete', { request: enrichRequest(transfer), file: item });
        return send(res, 201, item);
      } catch (error) {
        const preservedBytes = getPartSize(transfer);
        transfer.status = preservedBytes > 0 ? 'paused' : 'failed';
        transfer.bytesTransferred = preservedBytes;
        transfer.updatedAt = new Date().toISOString();
        transfer.error = error.message;
        await persistCollections();
        emit(preservedBytes > 0 ? 'transfer:progress' : 'transfer:failed', { request: enrichRequest(transfer) });
        return send(error.message.includes('limit') ? 413 : 400, {
          error: error.message,
          bytesReceived: preservedBytes
        });
      }
    }

    if (url.pathname.startsWith('/api/files/') && req.method === 'GET') {
      if (!authorized(req, url)) return send(res, 401, { error: 'Pair this device using the desktop QR code.' });
      const item = shared.get(url.pathname.split('/').pop());
      if (!item || !fs.existsSync(item.diskPath)) return send(res, 404, { error: 'File not found.' });
      if (item.kind === 'folder') {
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(item.name)}`,
          'X-Content-Type-Options': 'nosniff',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });
        await streamFolderZip(item.diskPath, res);
        return res.end();
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': item.size,
        'Accept-Ranges': 'bytes',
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

  const handler = (req, res) => {
    Promise.resolve(route(req, res)).catch((error) => {
      if (!res.headersSent) send(res, 500, { error: 'The request could not be completed.' });
      else res.destroy(error);
    });
  };

  const server = useTls ? https.createServer({ cert: certPem, key: keyPem }, handler) : http.createServer(handler);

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
        tls: useTls,
        certPem,
        keyPem,
        fingerprint,
        addresses,
        pairedDevices,
        requests,
        sharedFiles: shared,
        getPairingCode,
        rotatePairingCode,
        async setClipboardSyncEnabled(value) {
          clipboardSyncEnabled = Boolean(value);
          await saveClipboard(clipboardSyncEnabled);
          emit('clipboard:updated', { enabled: clipboardSyncEnabled, ...clipboard });
        },
        setClipboardWriter(writer) {
          clipboardWriter = writer;
        },
        addSharedPath(targetPath) {
          const stat = fs.statSync(targetPath);
          if (stat.isDirectory()) return this.addSharedFolder(targetPath);
          return this.addSharedFile(targetPath);
        },
        addSharedFile(filePath) {
          const stat = fs.statSync(filePath);
          const id = crypto.randomUUID();
          const item = {
            id,
            name: path.basename(filePath),
            size: stat.size,
            kind: 'file',
            direction: 'sent',
            createdAt: new Date().toISOString(),
            diskPath: filePath
          };
          shared.set(id, item);
          const publicItem = { id, name: item.name, size: item.size, kind: item.kind, direction: item.direction, createdAt: item.createdAt };
          emit('files:synced', { action: 'added', file: publicItem, files: getPublicFiles() });
          return publicItem;
        },
        addSharedFolder(dirPath) {
          const stats = collectFolderEntries(dirPath);
          const id = crypto.randomUUID();
          const item = {
            id,
            name: `${stats.name}.zip`,
            rawName: stats.name,
            fileCount: stats.fileCount,
            size: stats.totalBytes,
            kind: 'folder',
            direction: 'sent',
            createdAt: new Date().toISOString(),
            diskPath: dirPath
          };
          shared.set(id, item);
          const { diskPath, ...publicItem } = item;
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
