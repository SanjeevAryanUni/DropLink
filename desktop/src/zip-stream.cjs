const fs = require('node:fs');
const path = require('node:path');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Update(crc, buf) {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosTimeDate(mtime) {
  const d = mtime instanceof Date ? mtime : new Date(mtime || Date.now());
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const date = (((Math.max(1980, d.getFullYear()) - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { time, date };
}

/**
 * Recursively collects regular files inside a shared folder with normalized forward-slash relative paths.
 */
function collectFolderEntries(rootDir) {
  const baseName = path.basename(rootDir) || 'folder';
  const entries = [];
  let totalBytes = 0;

  function walk(currentDir, relPrefix) {
    const items = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (item.isSymbolicLink()) continue;
      const fullPath = path.join(currentDir, item.name);
      const relPath = relPrefix ? `${relPrefix}/${item.name}` : `${baseName}/${item.name}`;
      if (item.isDirectory()) {
        walk(fullPath, relPath);
      } else if (item.isFile()) {
        const stat = fs.statSync(fullPath);
        totalBytes += stat.size;
        entries.push({ fullPath, relPath, size: stat.size, mtime: stat.mtime });
      }
    }
  }

  walk(rootDir, '');
  return { name: baseName, fileCount: entries.length, totalBytes, entries };
}

/**
 * Streams a STORE-mode ZIP (with Data Descriptor + ZIP64 when needed) directly to an HTTP response.
 */
async function streamFolderZip(rootDir, res, onBytes) {
  const { entries } = collectFolderEntries(rootDir);
  const centralRecords = [];
  let offset = 0n;
  let totalWritten = 0;

  const writeChunk = (buf) =>
    new Promise((resolve, reject) => {
      totalWritten += buf.length;
      onBytes?.(totalWritten);
      if (res.destroyed || res.writableEnded) return reject(new Error('Stream closed'));
      if (res.write(buf)) resolve();
      else res.once('drain', resolve);
    });

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.relPath, 'utf8');
    const { time, date } = dosTimeDate(entry.mtime);
    const localOffset = offset;

    // Local File Header (flags bit 3 = data descriptor, bit 11 = UTF-8)
    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(45, 4); // version 4.5 for ZIP64 capability
    lfh.writeUInt16LE(0x0808, 6);
    lfh.writeUInt16LE(0, 8); // STORE
    lfh.writeUInt16LE(time, 10);
    lfh.writeUInt16LE(date, 12);
    lfh.writeUInt32LE(0, 14); // crc in descriptor
    lfh.writeUInt32LE(0, 18); // compSize
    lfh.writeUInt32LE(0, 22); // uncompSize
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    nameBuf.copy(lfh, 30);

    await writeChunk(lfh);
    offset += BigInt(lfh.length);

    let crc = 0;
    let fileSize = 0n;
    await new Promise((resolve, reject) => {
      const rs = fs.createReadStream(entry.fullPath);
      rs.on('data', async (chunk) => {
        rs.pause();
        try {
          crc = crc32Update(crc, chunk);
          fileSize += BigInt(chunk.length);
          await writeChunk(chunk);
          offset += BigInt(chunk.length);
          rs.resume();
        } catch (err) {
          rs.destroy(err);
        }
      });
      rs.on('end', resolve);
      rs.on('error', reject);
    });

    const needsZip64 = fileSize >= 0xffffffffn || localOffset >= 0xffffffffn;
    const dd = Buffer.alloc(needsZip64 ? 24 : 16);
    dd.writeUInt32LE(0x08074b50, 0);
    dd.writeUInt32LE(crc >>> 0, 4);
    if (needsZip64) {
      dd.writeBigUInt64LE(fileSize, 8);
      dd.writeBigUInt64LE(fileSize, 16);
    } else {
      dd.writeUInt32LE(Number(fileSize), 8);
      dd.writeUInt32LE(Number(fileSize), 12);
    }
    await writeChunk(dd);
    offset += BigInt(dd.length);

    centralRecords.push({ nameBuf, crc: crc >>> 0, fileSize, localOffset, time, date, needsZip64 });
  }

  const cdStart = offset;
  let cdSize = 0n;
  for (const rec of centralRecords) {
    const extraLen = rec.needsZip64 ? 28 : 0;
    const cdfh = Buffer.alloc(46 + rec.nameBuf.length + extraLen);
    cdfh.writeUInt32LE(0x02014b50, 0);
    cdfh.writeUInt16LE(45, 4);
    cdfh.writeUInt16LE(45, 6);
    cdfh.writeUInt16LE(0x0808, 8);
    cdfh.writeUInt16LE(0, 10);
    cdfh.writeUInt16LE(rec.time, 12);
    cdfh.writeUInt16LE(rec.date, 14);
    cdfh.writeUInt32LE(rec.crc, 16);
    cdfh.writeUInt32LE(rec.needsZip64 ? 0xffffffff : Number(rec.fileSize), 20);
    cdfh.writeUInt32LE(rec.needsZip64 ? 0xffffffff : Number(rec.fileSize), 24);
    cdfh.writeUInt16LE(rec.nameBuf.length, 28);
    cdfh.writeUInt16LE(extraLen, 30);
    cdfh.writeUInt16LE(0, 32);
    cdfh.writeUInt16LE(0, 34);
    cdfh.writeUInt16LE(0, 36);
    cdfh.writeUInt32LE(0, 38);
    cdfh.writeUInt32LE(rec.needsZip64 ? 0xffffffff : Number(rec.localOffset), 42);
    rec.nameBuf.copy(cdfh, 46);
    if (rec.needsZip64) {
      const ex = 46 + rec.nameBuf.length;
      cdfh.writeUInt16LE(0x0001, ex);
      cdfh.writeUInt16LE(24, ex + 2);
      cdfh.writeBigUInt64LE(rec.fileSize, ex + 4);
      cdfh.writeBigUInt64LE(rec.fileSize, ex + 12);
      cdfh.writeBigUInt64LE(rec.localOffset, ex + 20);
    }
    await writeChunk(cdfh);
    cdSize += BigInt(cdfh.length);
  }

  const useZip64Eocd =
    centralRecords.length >= 0xffff || cdSize >= 0xffffffffn || cdStart >= 0xffffffffn;
  if (useZip64Eocd) {
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(0x06064b50, 0);
    z64.writeBigUInt64LE(44n, 4);
    z64.writeUInt16LE(45, 12);
    z64.writeUInt16LE(45, 14);
    z64.writeUInt32LE(0, 16);
    z64.writeUInt32LE(0, 20);
    z64.writeBigUInt64LE(BigInt(centralRecords.length), 24);
    z64.writeBigUInt64LE(BigInt(centralRecords.length), 32);
    z64.writeBigUInt64LE(cdSize, 40);
    z64.writeBigUInt64LE(cdStart, 48);
    await writeChunk(z64);

    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeUInt32LE(0, 4);
    loc.writeBigUInt64LE(cdStart + cdSize, 8);
    loc.writeUInt32LE(1, 16);
    await writeChunk(loc);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Math.min(0xffff, centralRecords.length), 8);
  eocd.writeUInt16LE(Math.min(0xffff, centralRecords.length), 10);
  eocd.writeUInt32LE(cdSize >= 0xffffffffn ? 0xffffffff : Number(cdSize), 12);
  eocd.writeUInt32LE(cdStart >= 0xffffffffn ? 0xffffffff : Number(cdStart), 16);
  eocd.writeUInt16LE(0, 20);
  await writeChunk(eocd);
}

module.exports = { collectFolderEntries, streamFolderZip };
