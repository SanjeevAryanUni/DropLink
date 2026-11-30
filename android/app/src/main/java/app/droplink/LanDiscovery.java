package app.droplink;

import android.content.Context;
import android.net.wifi.WifiManager;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.DatagramPacket;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.MulticastSocket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Listens for DropLink UDP multicast discovery beacons on the local Wi-Fi network.
 */
public final class LanDiscovery {
    public static final String GROUP = "239.255.77.83";
    public static final int PORT = 47832;

    public static final class DiscoveredHost {
        public final String id;
        public final String host;
        public final String address;
        public final int port;
        public final boolean tls;
        public final String fp;
        public final long lastSeenMs;

        DiscoveredHost(String id, String host, String address, int port, boolean tls, String fp) {
            this.id = id;
            this.host = host;
            this.address = address;
            this.port = port;
            this.tls = tls;
            this.fp = fp;
            this.lastSeenMs = System.currentTimeMillis();
        }
    }

    public interface Listener {
        void onHostsUpdated(List<DiscoveredHost> hosts);
    }

    private final Context context;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Map<String, DiscoveredHost> hosts = new LinkedHashMap<>();
    private volatile boolean running = false;
    private Thread thread;
    private MulticastSocket socket;
    private WifiManager.MulticastLock lock;

    public LanDiscovery(Context context) {
        this.context = context.getApplicationContext();
    }

    public synchronized void start(Listener listener) {
        if (running) return;
        running = true;
        thread = new Thread(() -> {
            try {
                WifiManager wm = (WifiManager) context.getSystemService(Context.WIFI_SERVICE);
                if (wm != null) {
                    lock = wm.createMulticastLock("droplink_discovery");
                    lock.setReferenceCounted(false);
                    lock.acquire();
                }
                socket = new MulticastSocket(null);
                socket.setReuseAddress(true);
                socket.bind(new InetSocketAddress(PORT));
                socket.setSoTimeout(2500);
                socket.joinGroup(InetAddress.getByName(GROUP));

                byte[] buf = new byte[2048];
                while (running) {
                    try {
                        DatagramPacket pkt = new DatagramPacket(buf, buf.length);
                        socket.receive(pkt);
                        String json = new String(pkt.getData(), pkt.getOffset(), pkt.getLength(), StandardCharsets.UTF_8);
                        JSONObject obj = new JSONObject(json);
                        if (!"droplink".equals(obj.optString("app"))) continue;
                        String id = obj.optString("id");
                        if (id.isEmpty()) continue;
                        JSONArray addrs = obj.optJSONArray("addresses");
                        String ip = (addrs != null && addrs.length() > 0) ? addrs.optString(0) : pkt.getAddress().getHostAddress();
                        DiscoveredHost host = new DiscoveredHost(
                                id,
                                obj.optString("host", ip),
                                ip,
                                obj.optInt("port", 47831),
                                obj.optBoolean("tls", true),
                                obj.optString("fp", "")
                        );
                        synchronized (hosts) {
                            hosts.put(id, host);
                            pruneLocked();
                        }
                        notifyListener(listener);
                    } catch (java.net.SocketTimeoutException ignored) {
                        boolean changed;
                        synchronized (hosts) { changed = pruneLocked(); }
                        if (changed) notifyListener(listener);
                    } catch (Exception ignored) {
                        if (!running) break;
                    }
                }
            } catch (Exception ignored) {
            } finally {
                cleanupSocket();
            }
        }, "DropLink-Discovery");
        thread.setDaemon(true);
        thread.start();
    }

    public List<DiscoveredHost> snapshot() {
        synchronized (hosts) {
            pruneLocked();
            return new ArrayList<>(hosts.values());
        }
    }

    private boolean pruneLocked() {
        long cutoff = System.currentTimeMillis() - 12_000L;
        return hosts.entrySet().removeIf(e -> e.getValue().lastSeenMs < cutoff);
    }

    private void notifyListener(Listener listener) {
        if (listener == null) return;
        List<DiscoveredHost> copy = snapshot();
        mainHandler.post(() -> listener.onHostsUpdated(copy));
    }

    public synchronized void stop() {
        running = false;
        cleanupSocket();
        if (thread != null) thread.interrupt();
        thread = null;
    }

    private void cleanupSocket() {
        if (socket != null) {
            try { socket.leaveGroup(InetAddress.getByName(GROUP)); } catch (Exception ignored) {}
            try { socket.close(); } catch (Exception ignored) {}
            socket = null;
        }
        if (lock != null && lock.isHeld()) {
            try { lock.release(); } catch (Exception ignored) {}
            lock = null;
        }
    }
}
