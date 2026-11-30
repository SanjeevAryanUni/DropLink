const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { PassThrough } = require('node:stream');
const { certFingerprintSha256 } = require('./tls.cjs');
const { collectFolderEntries, streamFolderZip } = require('./zip-stream.cjs');

/**
 * Executes an HTTP/HTTPS JSON request against a remote DropLink peer with strict SHA-256 certificate pinning.
 */
function pinnedRequest(peerUrl, { method = 'GET', headers = {}, body = null, expectedFp = '', timeoutMs = 15_000 } = {}) {
  const url = new URL(peerUrl);
  const isHttps = url.protocol === 'https:';
  const transport = isHttps ? https : http;

  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        timeout: timeoutMs,
        rejectUnauthorized: false, // Self-signed cert verified manually via SHA-256 fingerprint pin below
        checkServerIdentity: (_host, cert) => {
          if (!isHttps || !expectedFp) return undefined;
          const actualFp = certFingerprintSha256(cert.raw);
          if (actualFp !== expectedFp) {
            return new Error(`Certificate fingerprint mismatch (expected ${expectedFp}, got ${actualFp}).`);
          }
          return undefined;
        }
      },
      (res) => {
        if (isHttps && expectedFp) {
          const peerCert = res.socket.getPeerCertificate(false);
          const actualFp = peerCert?.raw ? certFingerprintSha256(peerCert.raw) : '';
          if (actualFp !== expectedFp) {
            res.destroy();
            return reject(new Error('Remote DropLink certificate pin verification failed.'));
          }
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = {};
          try { json = JSON.parse(text); } catch {}
          if (res.statusCode >= 200 && res.statusCode < 300) resolve({ status: res.statusCode, data: json, headers: res.headers });
          else reject(new Error(json.error || `Peer returned status ${res.statusCode}`));
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('Peer connection timed out.'));
    });
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Pairs this Desktop instance with a remote DropLink peer using its 6-digit code over pinned TLS.
 */
async function pairWithPeerPin({ address, port, tls = true, fp = '', code, deviceId, hostName = os.hostname() }) {
  const proto = tls ? 'https' : 'http';
  const baseUrl = `${proto}://${address}:${port}`;
  const res = await pinnedRequest(`${baseUrl}/api/pair/pin`, {
    method: 'POST',
    expectedFp: fp,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, deviceId, deviceName: hostName, kind: 'desktop' })
  });
  return {
    id: `${address}:${port}`,
    host: res.data.host || address,
    baseUrl,
    key: res.data.key,
    fp: res.data.fp || fp,
    tls
  };
}

/**
 * Sends a local file or zipped folder directly to a paired remote DropLink Desktop peer with resumable offset support.
 */
async function sendItemToPeer({ peer, item, deviceId, hostName = os.hostname(), onProgress }) {
  const headers = {
    Authorization: `Bearer ${peer.key}`,
    'X-DropLink-Device-Id': deviceId,
    'Content-Type': 'application/json'
  };

  const isFolder = item.kind === 'folder' || fs.statSync(item.diskPath).isDirectory();
  let uploadSize = item.size;
  if (isFolder) {
    // Stream folder ZIP to measure/stream cleanly using chunked transfer
    uploadSize = 0;
  }

  const reqCreated = await pinnedRequest(`${peer.baseUrl}/api/requests`, {
    method: 'POST',
    expectedFp: peer.fp,
    headers,
    body: JSON.stringify({
      direction: 'upload',
      name: isFolder && !item.name.endsWith('.zip') ? `${item.name}.zip` : item.name,
      size: uploadSize,
      deviceId,
      deviceName: hostName
    })
  });
  const transfer = reqCreated.data;
  onProgress?.({ status: 'pending', bytesTransferred: 0, size: item.size });

  // Wait for peer acceptance
  for (let i = 0; i < 180; i++) {
    await new Promise((r) => setTimeout(r, 700));
    const statusRes = await pinnedRequest(`${peer.baseUrl}/api/requests/${transfer.id}`, {
      expectedFp: peer.fp,
      headers: { Authorization: `Bearer ${peer.key}`, 'X-DropLink-Device-Id': deviceId }
    });
    if (statusRes.data.status === 'accepted') break;
    if (statusRes.data.status === 'declined') throw new Error('The peer declined this transfer.');
    if (i === 179) throw new Error('Timed out waiting for peer approval.');
  }

  if (isFolder) {
    const pass = new PassThrough();
    const url = new URL(`${peer.baseUrl}/api/upload`);
    const transport = url.protocol === 'https:' ? https : http;
    const stats = collectFolderEntries(item.diskPath);

    return new Promise((resolve, reject) => {
      const uploadReq = transport.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          rejectUnauthorized: false,
          checkServerIdentity: (_h, cert) =>
            peer.tls && peer.fp && certFingerprintSha256(cert.raw) !== peer.fp ? new Error('Pin mismatch') : undefined,
          headers: {
            Authorization: `Bearer ${peer.key}`,
            'X-DropLink-Device-Id': deviceId,
            'X-Transfer-Id': transfer.id,
            'X-File-Name': encodeURIComponent(transfer.name),
            'Transfer-Encoding': 'chunked'
          }
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            if (res.statusCode >= 200 && res.statusCode < 300) {
              onProgress?.({ status: 'complete', bytesTransferred: stats.totalBytes, size: stats.totalBytes });
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } else {
              reject(new Error(`Folder upload failed (${res.statusCode})`));
            }
          });
        }
      );
      uploadReq.on('error', reject);
      pass.pipe(uploadReq);
      streamFolderZip(item.diskPath, pass, (written) =>
        onProgress?.({ status: 'transferring', bytesTransferred: written, size: Math.max(stats.totalBytes, written) })
      )
        .then(() => pass.end())
        .catch((err) => {
          pass.destroy(err);
          reject(err);
        });
    });
  }

  // Regular file upload with automatic offset resume retries
  const stat = fs.statSync(item.diskPath);
  let offset = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const url = new URL(`${peer.baseUrl}/api/upload`);
      const transport = url.protocol === 'https:' ? https : http;
      const chunkLen = stat.size - offset;

      const result = await new Promise((resolve, reject) => {
        const uploadReq = transport.request(
          {
            hostname: url.hostname,
            port: url.port,
            path: url.pathname,
            method: 'POST',
            rejectUnauthorized: false,
            checkServerIdentity: (_h, cert) =>
              peer.tls && peer.fp && certFingerprintSha256(cert.raw) !== peer.fp ? new Error('Pin mismatch') : undefined,
            headers: {
              Authorization: `Bearer ${peer.key}`,
              'X-DropLink-Device-Id': deviceId,
              'X-Transfer-Id': transfer.id,
              'X-File-Name': encodeURIComponent(item.name),
              'X-Upload-Offset': String(offset),
              'Content-Length': String(chunkLen)
            }
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              let data = {};
              try { data = JSON.parse(text); } catch {}
              if (res.statusCode >= 200 && res.statusCode < 300) resolve(data);
              else reject(new Error(data.error || `Upload failed (${res.statusCode})`));
            });
          }
        );
        uploadReq.on('error', reject);

        const rs = fs.createReadStream(item.diskPath, { start: offset });
        let sent = offset;
        let lastTick = Date.now();
        let lastBytes = offset;
        rs.on('data', (c) => {
          sent += c.length;
          const now = Date.now();
          if (now - lastTick >= 200) {
            const speedBps = Math.round(((sent - lastBytes) * 1000) / (now - lastTick));
            lastTick = now;
            lastBytes = sent;
            onProgress?.({ status: 'transferring', bytesTransferred: sent, size: stat.size, speedBps });
          }
        });
        rs.on('error', (err) => uploadReq.destroy(err));
        rs.pipe(uploadReq);
      });

      onProgress?.({ status: 'complete', bytesTransferred: stat.size, size: stat.size });
      return result;
    } catch (err) {
      if (attempt === 3) throw err;
      const head = await pinnedRequest(`${peer.baseUrl}/api/requests/${transfer.id}`, {
        expectedFp: peer.fp,
        headers: { Authorization: `Bearer ${peer.key}`, 'X-DropLink-Device-Id': deviceId }
      }).catch(() => null);
      offset = Number(head?.data?.bytesReceived || 0);
      await new Promise((r) => setTimeout(r, 600));
    }
  }
}

module.exports = { pinnedRequest, pairWithPeerPin, sendItemToPeer };
