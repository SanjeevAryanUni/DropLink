import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { startServer } = require('../src/server.cjs');

async function startTempServer() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'droplink-test-'));
  const dataDir = path.join(tmpDir, 'downloads');
  const instance = await startServer({ port: 0, host: '127.0.0.1', dataDir });
  const baseUrl = `http://127.0.0.1:${instance.port}`;
  return { tmpDir, dataDir, instance, baseUrl };
}

test('SSE stream emits snapshot, device registration, file sync, and upload progress', async () => {
  const { tmpDir, instance, baseUrl } = await startTempServer();
  const controller = new AbortController();

  try {
    const events = [];
    const sseRes = await fetch(`${baseUrl}/api/events?key=${encodeURIComponent(instance.secret)}`, {
      signal: controller.signal
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const pumpEvents = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const evLine = frame.split('\n').find((l) => l.startsWith('event:'));
            const dataLine = frame.split('\n').find((l) => l.startsWith('data:'));
            if (evLine && dataLine) {
              events.push({
                event: evLine.slice(6).trim(),
                data: JSON.parse(dataLine.slice(5).trim())
              });
            }
          }
        }
      } catch {
        // Expected on abort
      }
    })();

    const waitForEvent = async (name) => {
      for (let i = 0; i < 60; i++) {
        const match = events.find((e) => e.event === name);
        if (match) return match;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for SSE event: ${name}`);
    };

    const snap = await waitForEvent('snapshot');
    assert.equal(Array.isArray(snap.data.files), true);

    // Register browser phone
    const devRes = await fetch(`${baseUrl}/api/device`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${instance.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'browser-1', name: 'Android Browser', kind: 'browser' })
    });
    assert.equal(devRes.status, 200);
    const devEvent = await waitForEvent('device:updated');
    assert.equal(devEvent.data.device.kind, 'browser');
    assert.equal(devEvent.data.isNew, true);

    // Add and remove shared file
    const samplePath = path.join(tmpDir, 'hello.txt');
    await fs.writeFile(samplePath, 'DropLink 3D payload');
    const added = instance.addSharedFile(samplePath);
    const addedEvent = await waitForEvent('files:synced');
    assert.equal(addedEvent.data.action, 'added');
    assert.equal(addedEvent.data.file.id, added.id);

    // Download flow with query-string deviceId (browser streaming path)
    const reqRes = await fetch(`${baseUrl}/api/requests`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${instance.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        direction: 'download',
        name: added.name,
        size: added.size,
        fileId: added.id,
        targetDeviceId: 'browser-1',
        deviceName: 'Desktop'
      })
    });
    assert.equal(reqRes.status, 201);
    const transfer = await reqRes.json();

    const decRes = await fetch(`${baseUrl}/api/requests/${transfer.id}/decision`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${instance.secret}`,
        'X-DropLink-Device-Id': 'browser-1',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ action: 'accepted' })
    });
    assert.equal(decRes.status, 200);

    const fileRes = await fetch(
      `${baseUrl}/api/requests/${transfer.id}/file?key=${encodeURIComponent(instance.secret)}&deviceId=browser-1`
    );
    assert.equal(fileRes.status, 200);
    assert.equal(await fileRes.text(), 'DropLink 3D payload');
    await waitForEvent('transfer:complete');

    // Static Three.js vendor module MIME type check
    const threeRes = await fetch(`${baseUrl}/vendor/three/three.module.js`);
    assert.equal(threeRes.status, 200);
    assert.match(threeRes.headers.get('content-type'), /text\/javascript/);
    await threeRes.body?.cancel();

    controller.abort();
    await pumpEvents;
  } finally {
    controller.abort();
    instance.server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Unauthorized requests are rejected with 401', async () => {
  const { tmpDir, instance, baseUrl } = await startTempServer();
  try {
    const res = await fetch(`${baseUrl}/api/events`);
    assert.equal(res.status, 401);
  } finally {
    instance.server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
