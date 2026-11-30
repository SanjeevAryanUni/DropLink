const crypto = require('node:crypto');

function encodeLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), encodeLength(buf.length), buf]);
}

const seq = (...items) => derTag(0x30, items);
const set = (...items) => derTag(0x31, items);
const utf8 = (s) => derTag(0x0c, Buffer.from(s, 'utf8'));
const printable = (s) => derTag(0x13, Buffer.from(s, 'ascii'));
const utcTime = (date) => {
  const pad = (n) => String(n).padStart(2, '0');
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
};

function oid(dotted) {
  const parts = dotted.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i];
    const enc = [val & 0x7f];
    while (val >= 0x80) {
      val >>= 7;
      enc.unshift((val & 0x7f) | 0x80);
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derInt(buf) {
  let b = Buffer.from(buf);
  while (b.length > 1 && b[0] === 0 && (b[1] & 0x80) === 0) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return derTag(0x02, b);
}

function bitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function octetString(buf) {
  return derTag(0x04, buf);
}

function ipv4ToBytes(ip) {
  const parts = String(ip).split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return Buffer.from(parts);
}

function formatPem(label, der) {
  const b64 = der.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

function pemToDer(pem) {
  const b64 = String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  return Buffer.from(b64, 'base64');
}

function certFingerprintSha256(certPemOrDer) {
  const der = Buffer.isBuffer(certPemOrDer) ? certPemOrDer : pemToDer(certPemOrDer);
  return crypto.createHash('sha256').update(der).digest('base64url');
}

/**
 * Generates an RFC 5280 self-signed ECDSA P-256 X.509 v3 certificate with SANs for localhost and LAN IPv4s.
 */
function generateSelfSignedCert({ commonName = 'DropLink', ipAddresses = [], dnsNames = ['localhost'] } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  const serialBytes = crypto.randomBytes(16);
  serialBytes[0] &= 0x7f;
  serialBytes[0] |= 0x01;

  const algId = seq(oid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const name = seq(set(seq(oid('2.5.4.3'), utf8(commonName))));
  const now = new Date();
  const validFrom = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const validTo = new Date(Date.UTC(now.getUTCFullYear() + 10, now.getUTCMonth(), now.getUTCDate()));

  const sanEntries = [];
  const seenDns = new Set();
  for (const host of dnsNames) {
    if (!host || seenDns.has(host)) continue;
    seenDns.add(host);
    sanEntries.push(derTag(0x82, Buffer.from(host, 'ascii')));
  }
  const seenIp = new Set(['127.0.0.1']);
  sanEntries.push(derTag(0x87, ipv4ToBytes('127.0.0.1')));
  for (const ip of ipAddresses) {
    if (seenIp.has(ip)) continue;
    const raw = ipv4ToBytes(ip);
    if (raw) {
      seenIp.add(ip);
      sanEntries.push(derTag(0x87, raw));
    }
  }

  const extensions = derTag(
    0xa3,
    seq(
      seq(oid('2.5.29.19'), derTag(0x01, Buffer.from([0xff])), octetString(seq(derTag(0x01, Buffer.from([0xff])), derInt(Buffer.from([0x00]))))), // basicConstraints critical CA:TRUE, pathlen:0
      seq(oid('2.5.29.15'), derTag(0x01, Buffer.from([0xff])), octetString(derTag(0x03, Buffer.from([0x02, 0xa4])))), // keyUsage: digitalSignature (0) + keyEncipherment (2) + keyCertSign (5) -> 0xa4 with 2 unused bits
      seq(oid('2.5.29.37'), octetString(seq(oid('1.3.6.1.5.5.7.3.1')))), // extKeyUsage: serverAuth
      seq(oid('2.5.29.17'), octetString(seq(...sanEntries))) // subjectAltName
    )
  );

  const tbs = seq(
    derTag(0xa0, derInt(Buffer.from([0x02]))), // v3
    derInt(serialBytes),
    algId,
    name,
    seq(utcTime(validFrom), utcTime(validTo)),
    name,
    spkiDer,
    extensions
  );

  const signature = crypto.createSign('SHA256').update(tbs).sign(privateKey);
  const certDer = seq(tbs, algId, bitString(signature));
  const certPem = formatPem('CERTIFICATE', certDer);
  const fingerprint = certFingerprintSha256(certDer);

  return { certPem, keyPem, certDer, fingerprint };
}

module.exports = { generateSelfSignedCert, certFingerprintSha256, pemToDer };
