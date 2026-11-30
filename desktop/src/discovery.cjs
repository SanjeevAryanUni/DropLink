const dgram = require('node:dgram');
const os = require('node:os');

const DISCOVERY_GROUP = '239.255.77.83';
const DISCOVERY_PORT = 47832;

/**
 * Announces this DropLink desktop over LAN UDP multicast and discovers nearby DropLink peers.
 */
function startDiscovery({ id, host = os.hostname(), port, tls = true, fp = '', addresses = [], onPeersChanged } = {}) {
  const peers = new Map();
  let socket;
  let timer;
  let closed = false;

  try {
    socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  } catch {
    return { getPeers: () => [], close: () => {} };
  }

  const announcePayload = () =>
    Buffer.from(
      JSON.stringify({
        app: 'droplink',
        kind: 'desktop',
        id,
        host,
        port,
        tls,
        fp,
        addresses
      })
    );

  function broadcast() {
    if (closed || !socket) return;
    const msg = announcePayload();
    try {
      socket.send(msg, DISCOVERY_PORT, DISCOVERY_GROUP);
    } catch {
      // Multicast may be unavailable on offline loopback-only hosts
    }
  }

  function pruneStale() {
    const cutoff = Date.now() - 12_000;
    let changed = false;
    for (const [peerId, peer] of peers) {
      if (peer.lastSeen < cutoff) {
        peers.delete(peerId);
        changed = true;
      }
    }
    if (changed) onPeersChanged?.([...peers.values()]);
  }

  socket.on('message', (msg, rinfo) => {
    try {
      const data = JSON.parse(msg.toString('utf8'));
      if (data?.app !== 'droplink' || !data.id || data.id === id) return;
      const address = (Array.isArray(data.addresses) && data.addresses[0]) || rinfo.address;
      const existing = peers.get(data.id);
      const next = {
        id: String(data.id).slice(0, 100),
        host: String(data.host || 'Nearby computer').slice(0, 80),
        address,
        port: Number(data.port) || 47831,
        tls: Boolean(data.tls),
        fp: String(data.fp || ''),
        lastSeen: Date.now()
      };
      peers.set(next.id, next);
      if (!existing || existing.address !== next.address || existing.port !== next.port || existing.fp !== next.fp) {
        onPeersChanged?.([...peers.values()]);
      }
    } catch {
      // Ignore unrelated multicast traffic
    }
  });

  socket.on('error', () => {
    // Non-fatal if network interface does not support multicast
  });

  socket.bind(DISCOVERY_PORT, () => {
    try {
      socket.addMembership(DISCOVERY_GROUP);
      socket.setMulticastTTL(2);
      socket.setMulticastLoopback(false);
    } catch {
      // Ignore on interfaces without multicast routing
    }
    broadcast();
  });

  timer = setInterval(() => {
    pruneStale();
    broadcast();
  }, 3_000);
  timer.unref();

  return {
    getPeers: () => [...peers.values()],
    announceNow: broadcast,
    close() {
      closed = true;
      clearInterval(timer);
      try {
        socket.close();
      } catch {}
    }
  };
}

module.exports = { startDiscovery, DISCOVERY_GROUP, DISCOVERY_PORT };
