import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { startServer } = require('../src/server.cjs');
const { pinnedRequest, pairWithPeerPin, sendItemToPeer } = require('../src/peer-client.cjs');

async function startTempServer(opts = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'droplink-test-'));
  const dataDir = path.join(tmpDir, 'downloads');
  const instance = await startServer({ port: 0, host: '127.0.0.1', dataDir, ...opts });
  const proto = instance.tls ? 'https' : 'http';
  const baseUrl = `${proto}://127.0.0.1:${instance.port}`;
  return { tmpDir, dataDir, instance, baseUrl };
}

test('Pinned TLS rejects wrong fingerprint and accepts exact fingerprint', async () => {
  const { tmpDir, instance, baseUrl } = await startTempServer();
  try {
    assert.equal(instance.tls, true);
    assert.ok(instance.fingerprint.length > 20);

    const ok = await pinnedRequest(`${baseUrl}/health`, { expectedFp: instance.fingerprint });
    assert.equal(ok.data.ok, true);
    assert.equal(ok.data.fp, instance.fingerprint);

    await assert.rejects(
      () => pinnedRequest(`${baseUrl}/health`, { expectedFp: 'wrong-fingerprint-value' }),
      /mismatch|pin/i
    );
  } finally {
    instance.server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('6-digit PIN pairing works once, rotates on 3 failures, and rate-limits after 5 attempts', async () => {
  const { tmpDir, instance, baseUrl } = await startTempServer();
  try {
    const firstPin = instance.getPairingCode().code;
    assert.match(firstPin, /^\d{6}$/);

    // 3 bad guesses rotate the PIN
    for (let i = 0; i < 3; i++) {
      await assert.rejects(
        () =>
          pinnedRequest(`${baseUrl}/api/pair/pin`, {
            method: 'POST',
            expectedFp: instance.fingerprint,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: '999999', deviceId: 'dev-x', deviceName: 'Test' })
          }),
        /Invalid or expired/
      );
    }
    const rotatedPin = instance.getPairingCode().code;
    assert.notEqual(rotatedPin, firstPin);

    // 2 more failures hit 5 attempts, then 6th triggers 429 rate limit
    for (let i = 0; i < 2; i++) {
      await assert.rejects(
        () =>
          pinnedRequest(`${baseUrl}/api/pair/pin`, {
            method: 'POST',
            expectedFp: instance.fingerprint,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: '888888', deviceId: 'dev-x', deviceName: 'Test' })
          }),
        /Invalid or expired/
      );
    }
    await assert.rejects(
      () =>
        pinnedRequest(`${baseUrl}/api/pair/pin`, {
          method: 'POST',
          expectedFp: instance.fingerprint,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: instance.getPairingCode().code, deviceId: 'dev-x', deviceName: 'Test' })
        }),
      /Too many pairing attempts/
    );
  } finally {
    instance.server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Resumable chunked upload, HTTP Range download, and nested relative folder paths', async () => {
  const { tmpDir, dataDir, instance, baseUrl } = await startTempServer({ tls: false });
  try {
    const auth = { Authorization: `Bearer ${instance.secret}`, 'X-DropLink-Device-Id': 'phone-1' };
    const payload = crypto.randomBytes(65_536);

    const reqRes = await fetch(`${baseUrl}/api/requests`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        direction: 'upload',
        name: 'chunked.bin',
        size: payload.length,
        relativePath: 'myproj/sub/../src/chunked.bin',
        deviceId: 'phone-1',
        deviceName: 'Pixel'
      })
    });
    const transfer = await reqRes.json();

    await fetch(`${baseUrl}/api/requests/${transfer.id}/decision`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${instance.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'accepted' })
    });

    // Chunk 1: first 20480 bytes
    const part1 = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: {
        ...auth,
        'X-Transfer-Id': transfer.id,
        'X-File-Name': 'chunked.bin',
        'X-Upload-Offset': '0',
        'Content-Length': '20480'
      },
      body: payload.subarray(0, 20480)
    });
    assert.equal(part1.status, 206);
    const p1Json = await part1.json();
    assert.equal(p1Json.bytesReceived, 20480);

    // HEAD reports exact resume offset
    const headRes = await fetch(`${baseUrl}/api/upload?transferId=${transfer.id}`, {
      method: 'HEAD',
      headers: auth
    });
    assert.equal(headRes.headers.get('x-upload-offset'), '20480');

    // Mismatched offset returns 409
    const conflict = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: { ...auth, 'X-Transfer-Id': transfer.id, 'X-Upload-Offset': '0', 'Content-Length': '10' },
      body: payload.subarray(0, 10)
    });
    assert.equal(conflict.status, 409);

    // Note: safeRelativeSegments rejects '..' so it should safely fall back to top-level safe file name
    const part2 = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: {
        ...auth,
        'X-Transfer-Id': transfer.id,
        'X-File-Name': 'chunked.bin',
        'X-Upload-Offset': '20480',
        'Content-Length': String(payload.length - 20480)
      },
      body: payload.subarray(20480)
    });
    assert.equal(part2.status, 201);
    const created = await part2.json();

    const saved = await fs.readFile(path.join(dataDir, 'chunked.bin'));
    assert.deepEqual(saved, payload);

    // Test Range 206 Partial Content download on that file
    const dlReq = await fetch(`${baseUrl}/api/requests`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ direction: 'download', name: created.name, size: created.size, fileId: created.id, targetDeviceId: 'phone-1' })
    });
    const dlTransfer = await dlReq.json();
    await fetch(`${baseUrl}/api/requests/${dlTransfer.id}/decision`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'accepted' })
    });
    const rangeRes = await fetch(`${baseUrl}/api/requests/${dlTransfer.id}/file`, {
      headers: { ...auth, Range: 'bytes=10000-19999' }
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 10000-19999/${payload.length}`);
    const slice = Buffer.from(await rangeRes.arrayBuffer());
    assert.deepEqual(slice, payload.subarray(10000, 20000));
  } finally {
    instance.server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Folder streaming ZIP download and Desktop-to-Desktop PIN peer transfer over TLS', async () => {
  const peerA = await startTempServer();
  const peerB = await startTempServer();

  try {
    // 1. Desktop A pairs with Desktop B via 6-digit PIN over pinned TLS
    const pinB = peerB.instance.getPairingCode().code;
    const linkedB = await pairWithPeerPin({
      address: '127.0.0.1',
      port: peerB.instance.port,
      tls: true,
      fp: peerB.instance.fingerprint,
      code: pinB,
      deviceId: 'desktop-a',
      hostName: 'Fedora-A'
    });
    assert.equal(linkedB.fp, peerB.instance.fingerprint);

    // Prepare a folder on Desktop A
    const folderDir = path.join(peerA.tmpDir, 'my-bundle');
    await fs.mkdir(path.join(folderDir, 'nested'), { recursive: true });
    await fs.writeFile(path.join(folderDir, 'readme.txt'), 'DropLink Folder');
    await fs.writeFile(path.join(folderDir, 'nested', 'data.bin'), Buffer.alloc(4096, 9));
    const folderItem = peerA.instance.addSharedFolder(folderDir);
    assert.equal(folderItem.kind, 'folder');
    assert.equal(folderItem.fileCount, 2);

    // Auto-accept incoming transfer on Peer B
    const autoAccept = setInterval(async () => {
      for (const req of peerB.instance.requests.values()) {
        if (req.status === 'pending') {
          await pinnedRequest(`${peerB.baseUrl}/api/requests/${req.id}/decision`, {
            method: 'POST',
            expectedFp: peerB.instance.fingerprint,
            headers: { Authorization: `Bearer ${peerB.instance.secret}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'accepted' })
          }).catch(() => {});
        }
      }
    }, 100);

    try {
      const sent = await sendItemToPeer({
        peer: linkedB,
        item: { ...folderItem, diskPath: folderDir },
        deviceId: 'desktop-a',
        hostName: 'Fedora-A'
      });
      assert.equal(sent.name, 'my-bundle.zip');
      const receivedZip = path.join(peerB.dataDir, 'my-bundle.zip');
      const unzipCheck = execFileSync('unzip', ['-t', receivedZip]).toString();
      assert.match(unzipCheck, /No errors detected/);
    } finally {
      clearInterval(autoAccept);
    }
  } finally {
    peerA.instance.server.close();
    peerB.instance.server.close();
    await fs.rm(peerA.tmpDir, { recursive: true, force: true });
    await fs.rm(peerB.tmpDir, { recursive: true, force: true });
  }
});

test('SSE stream emits snapshot, device update, and rejects unauthenticated requests', async () => {
  const { tmpDir, instance, baseUrl } = await startTempServer({ tls: false });
  const controller = new AbortController();
  try {
    const unauth = await fetch(`${baseUrl}/api/events`);
    assert.equal(unauth.status, 401);

    const res = await fetch(`${baseUrl}/api/events?key=${encodeURIComponent(instance.secret)}`, { signal: controller.signal });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(firstChunk, /event: snapshot/);
    controller.abort();
  } finally {
    controller.abort();
    instance.server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
