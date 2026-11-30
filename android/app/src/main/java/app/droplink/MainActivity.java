package app.droplink;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import com.google.mlkit.vision.codescanner.GmsBarcodeScanning;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends Activity {
    private static final int PICK_FILES = 41;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Set<String> shownRequests = new HashSet<>();
    private final ArrayDeque<JSONObject> requestQueue = new ArrayDeque<>();
    private final ArrayDeque<Uri> outgoingFiles = new ArrayDeque<>();
    private final Map<String, View> fileRowViews = new HashMap<>();

    private String baseUrl = "", key = "", hostName = "", certFp = "";
    private String deviceId;
    private boolean clipboardSync = true, connected = false, busy = false, checking = false, screenActive = false;
    private boolean showingRequest = false;
    private volatile boolean sseStop = false;
    private Thread sseThread;
    private HttpURLConnection activeSseConn;
    private LanDiscovery discovery;

    private TextView connection, savedDevice, transferText, stageStatus;
    private LinearLayout fileList, savedCard, transferCard;
    private DropLink3DView stage3d;
    private ProgressBar progress;

    private final Runnable pollFallback = new Runnable() {
        @Override public void run() {
            if (!baseUrl.isEmpty() && (sseThread == null || !sseThread.isAlive())) {
                refresh();
            }
            handler.postDelayed(this, 3500);
        }
    };

    @Override public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(0xff10151a);
        getWindow().setNavigationBarColor(0xff10151a);
        deviceId = getPreferences(MODE_PRIVATE).getString("device_id", "");
        if (deviceId.isEmpty()) {
            deviceId = UUID.randomUUID().toString();
            getPreferences(MODE_PRIVATE).edit().putString("device_id", deviceId).apply();
        }
        clipboardSync = getPreferences(MODE_PRIVATE).getBoolean("clipboard_sync", true);
        discovery = new LanDiscovery(this);
        buildScreen();

        if (getIntent() != null && getIntent().getData() != null) {
            handleIntent(getIntent());
        } else {
            boolean sharedFiles = queueSharedFiles(getIntent());
            hostName = getPreferences(MODE_PRIVATE).getString("host_name", "");
            certFp = getPreferences(MODE_PRIVATE).getString("cert_fp", "");
            String saved = getPreferences(MODE_PRIVATE).getString("pair_url", "");
            if (!saved.isEmpty()) {
                if (savedDevices().length() == 0) saveDevice(saved, Uri.parse(saved).getHost(), certFp);
                pairFromText(saved, certFp, false);
            } else if (sharedFiles) {
                scanPairingCode();
            }
        }
    }

    private void buildScreen() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(20), dp(16), dp(20), dp(12));
        root.setBackgroundColor(0xff10151a);

        // Top Header
        LinearLayout top = new LinearLayout(this);
        top.setGravity(Gravity.CENTER_VERTICAL);
        TextView logo = text("D", 19, 0xff0d211b);
        logo.setGravity(Gravity.CENTER);
        CardAnimator.styleSurface(logo, 0xff82e3be, 0, 11, 3);
        top.addView(logo, params(dp(38), dp(38)));
        TextView title = text("DropLink", 20, 0xfff4f7f8);
        title.setPadding(dp(11), 0, 0, 0);
        top.addView(title, new LinearLayout.LayoutParams(0, -2, 1));
        connection = text("Offline", 12, 0xff97a5ad);
        top.addView(connection);
        root.addView(top);

        // 3D OpenGL ES Spatial Link Stage Card
        FrameLayout stageHolder = new FrameLayout(this);
        CardAnimator.styleSurface(stageHolder, 0xff11161c, 0xff26333d, 16, 4);
        stage3d = new DropLink3DView(this);
        stageHolder.addView(stage3d, params(-1, -1));

        LinearLayout stageHud = new LinearLayout(this);
        stageHud.setPadding(dp(12), dp(8), dp(10), dp(8));
        stageHud.setGravity(Gravity.CENTER_VERTICAL);
        stageStatus = text("3D Link Stage · Drag to orbit", 11, 0xff9fb0b8);
        stageHud.addView(stageStatus, new LinearLayout.LayoutParams(0, -2, 1));
        Button pause3d = quietButton("Pause 3D");
        pause3d.setTextSize(10);
        pause3d.setPadding(dp(10), dp(4), dp(10), dp(4));
        pause3d.setOnClickListener(v -> {
            boolean next = !stage3d.isPaused();
            stage3d.setPaused(next);
            pause3d.setText(next ? "Resume 3D" : "Pause 3D");
        });
        stageHud.addView(pause3d, params(-2, dp(28)));
        stageHolder.addView(stageHud, new FrameLayout.LayoutParams(-1, -2, Gravity.TOP));

        LinearLayout.LayoutParams stageLp = params(-1, dp(164));
        stageLp.topMargin = dp(12);
        root.addView(stageHolder, stageLp);

        // Saved Computer Card
        savedCard = new LinearLayout(this);
        savedCard.setGravity(Gravity.CENTER_VERTICAL);
        savedCard.setPadding(dp(14), dp(12), dp(12), dp(12));
        CardAnimator.styleSurface(savedCard, 0xff1b2329, 0xff28333c, 14, 2);
        TextView deviceIcon = text("⌂", 21, 0xff82e3be);
        savedCard.addView(deviceIcon, params(dp(30), -2));
        savedDevice = text("Saved computer\nScan QR or enter 6-digit code", 13, 0xffedf3f4);
        savedDevice.setPadding(dp(8), 0, 0, 0);
        savedCard.addView(savedDevice, new LinearLayout.LayoutParams(0, -2, 1));
        Button menu = quietButton("⋯");
        menu.setOnClickListener(v -> showSettings());
        savedCard.addView(menu);
        savedCard.setOnClickListener(v -> chooseSavedDevice());
        LinearLayout.LayoutParams savedLp = params(-1, -2);
        savedLp.topMargin = dp(12);
        root.addView(savedCard, savedLp);

        // Actions: Send + QR + 6-digit PIN
        LinearLayout actionRow = new LinearLayout(this);
        Button send = button("Send files");
        send.setTextSize(15);
        send.setOnClickListener(v -> {
            if (baseUrl.isEmpty()) scanPairingCode();
            else if (!connected) toast("Waiting for the saved computer to reconnect");
            else pickFiles();
        });
        Button scanBtn = quietButton("QR");
        scanBtn.setOnClickListener(v -> scanPairingCode());
        Button pinBtn = quietButton("PIN");
        pinBtn.setOnClickListener(v -> showPinPairDialog());

        LinearLayout.LayoutParams sendLp = new LinearLayout.LayoutParams(0, dp(48), 1.5f);
        sendLp.rightMargin = dp(6);
        LinearLayout.LayoutParams qrLp = new LinearLayout.LayoutParams(0, dp(48), 0.7f);
        qrLp.rightMargin = dp(6);
        actionRow.addView(send, sendLp);
        actionRow.addView(scanBtn, qrLp);
        actionRow.addView(pinBtn, new LinearLayout.LayoutParams(0, dp(48), 0.7f));
        LinearLayout.LayoutParams rowLp = params(-1, -2);
        rowLp.topMargin = dp(10);
        root.addView(actionRow, rowLp);

        // Transfer Card
        transferCard = new LinearLayout(this);
        transferCard.setOrientation(LinearLayout.VERTICAL);
        transferCard.setPadding(dp(14), dp(12), dp(14), dp(12));
        CardAnimator.styleSurface(transferCard, 0xff1b2329, 0xff28333c, 14, 2);
        LinearLayout.LayoutParams tlp = params(-1, -2);
        tlp.topMargin = dp(10);
        root.addView(transferCard, tlp);
        transferText = text("Ready when you are", 13, 0xffd7e1e4);
        transferCard.addView(transferText);
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(1000);
        progress.setProgressTintList(android.content.res.ColorStateList.valueOf(0xff82e3be));
        progress.setProgressBackgroundTintList(android.content.res.ColorStateList.valueOf(0xff303a40));
        progress.setVisibility(View.GONE);
        LinearLayout.LayoutParams plp = params(-1, dp(5));
        plp.topMargin = dp(8);
        transferCard.addView(progress, plp);

        TextView section = text("Shared with you", 15, 0xffedf3f4);
        section.setPadding(0, dp(14), 0, dp(8));
        root.addView(section);

        ScrollView scroll = new ScrollView(this);
        fileList = new LinearLayout(this);
        fileList.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(fileList);
        root.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));

        TextView footer = text("Pinned TLS · Unlimited resumable Wi-Fi transfers", 11, 0xff718087);
        footer.setGravity(Gravity.CENTER);
        footer.setPadding(0, dp(8), 0, 0);
        root.addView(footer);
        setContentView(root);
    }

    private void showSettings() {
        String[] items = {clipboardSync ? "Turn clipboard sync off" : "Turn clipboard sync on", "Forget saved computer"};
        new AlertDialog.Builder(this).setTitle("DropLink settings").setItems(items, (d, which) -> {
            if (which == 0) {
                clipboardSync = !clipboardSync;
                getPreferences(MODE_PRIVATE).edit().putBoolean("clipboard_sync", clipboardSync).apply();
                if (!baseUrl.isEmpty()) io.execute(() -> setRemoteClipboardSync(clipboardSync));
                toast("Clipboard sync " + (clipboardSync ? "on" : "off"));
            } else {
                stopSse();
                removeSavedDevice();
                baseUrl = ""; key = ""; hostName = ""; certFp = ""; connected = false;
                stage3d.setConnected(false);
                savedDevice.setText("Saved computer\nScan QR or enter 6-digit code");
                connection.setText("Offline");
                toast("Saved computer forgotten");
            }
        }).show();
    }

    private void showPinPairDialog() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(18), dp(14), dp(18), dp(8));

        TextView foundLabel = text("Nearby computers on Wi-Fi:", 12, 0xff82e3be);
        box.addView(foundLabel);

        LinearLayout foundList = new LinearLayout(this);
        foundList.setOrientation(LinearLayout.VERTICAL);
        box.addView(foundList);

        EditText hostField = new EditText(this);
        hostField.setHint("Computer IP:port (e.g. 192.168.1.10:47831)");
        hostField.setSingleLine(true);
        box.addView(hostField);

        EditText pinField = new EditText(this);
        pinField.setHint("6-digit pairing code");
        pinField.setInputType(InputType.TYPE_CLASS_NUMBER);
        pinField.setSingleLine(true);
        box.addView(pinField);

        final LanDiscovery.DiscoveredHost[] selectedHost = {null};

        Runnable renderDiscovered = () -> {
            foundList.removeAllViews();
            List<LanDiscovery.DiscoveredHost> hosts = discovery.snapshot();
            if (hosts.isEmpty()) {
                foundList.addView(text("Listening for computers… or enter IP manually below.", 11, 0xff91a0a8));
                return;
            }
            for (LanDiscovery.DiscoveredHost h : hosts) {
                Button pick = quietButton(h.host + " (" + h.address + ":" + h.port + ")");
                pick.setOnClickListener(v -> {
                    selectedHost[0] = h;
                    hostField.setText(h.address + ":" + h.port);
                    pinField.requestFocus();
                });
                LinearLayout.LayoutParams lp = params(-1, -2);
                lp.topMargin = dp(4);
                foundList.addView(pick, lp);
            }
        };
        renderDiscovered.run();
        discovery.start(hosts -> runOnUiThread(renderDiscovered));

        new AlertDialog.Builder(this)
                .setTitle("Pair with 6-digit code")
                .setView(box)
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Connect", (d, w) -> {
                    String addrInput = hostField.getText().toString().trim();
                    String pin = pinField.getText().toString().trim();
                    if (addrInput.isEmpty() || pin.length() != 6) {
                        toast("Enter computer address and 6-digit code");
                        return;
                    }
                    io.execute(() -> pairByPin(addrInput, pin, selectedHost[0]));
                })
                .show();
    }

    private void pairByPin(String addrInput, String pin, LanDiscovery.DiscoveredHost discovered) {
        try {
            String proto = (discovered == null || discovered.tls) ? "https" : "http";
            String fp = discovered != null ? discovered.fp : "";
            String authority = addrInput.contains(":") ? addrInput : addrInput + ":47831";
            String targetBase = proto + "://" + authority;

            HttpURLConnection c = TlsPinning.openConnection(targetBase + "/api/pair/pin", fp);
            c.setConnectTimeout(4500);
            c.setReadTimeout(10000);
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json");
            JSONObject body = new JSONObject();
            body.put("code", pin);
            body.put("deviceId", deviceId);
            body.put("deviceName", Build.MANUFACTURER + " " + Build.MODEL);
            body.put("kind", "android");
            c.getOutputStream().write(body.toString().getBytes(StandardCharsets.UTF_8));

            int status = c.getResponseCode();
            if (status >= 400) throw serverError(c, status);
            String respText;
            try (InputStream in = c.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                copy(in, out);
                respText = out.toString(StandardCharsets.UTF_8);
            }
            c.disconnect();

            JSONObject res = new JSONObject(respText);
            String url = res.getString("url");
            String finalFp = res.optString("fp", fp);
            runOnUiThread(() -> pairFromText(url, finalFp, true));
        } catch (Exception e) {
            toast("PIN pairing failed: " + e.getMessage());
        }
    }

    private void handleIntent(Intent intent) {
        Uri uri = intent == null ? null : intent.getData();
        if (uri == null) return;
        if ("droplink".equals(uri.getScheme())) {
            String link = uri.getQueryParameter("url");
            String fp = uri.getQueryParameter("fp");
            if (link != null) pairFromText(link, fp == null ? "" : fp, true);
        } else if (uri.getQueryParameter("key") != null) {
            String fp = uri.getQueryParameter("fp");
            pairFromText(uri.toString(), fp == null ? "" : fp, true);
        }
    }

    private boolean queueSharedFiles(Intent intent) {
        if (intent == null) return false;
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) return false;
        LinkedHashSet<Uri> selected = new LinkedHashSet<>();
        if (intent.getClipData() != null) {
            for (int i = 0; i < intent.getClipData().getItemCount(); i++) {
                Uri uri = intent.getClipData().getItemAt(i).getUri();
                if (uri != null) selected.add(uri);
            }
        }
        if (selected.isEmpty()) {
            if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
                try {
                    if (Build.VERSION.SDK_INT >= 33) {
                        java.util.ArrayList<Uri> items = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri.class);
                        if (items != null) selected.addAll(items);
                    } else {
                        @SuppressWarnings("deprecation") java.util.ArrayList<Uri> items = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
                        if (items != null) selected.addAll(items);
                    }
                } catch (Exception ignored) {}
            } else {
                try {
                    Uri uri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
                    if (uri != null) selected.add(uri);
                } catch (Exception ignored) {}
            }
        }
        outgoingFiles.addAll(selected);
        return !selected.isEmpty();
    }

    private void scanPairingCode() {
        GmsBarcodeScanning.getClient(this).startScan()
                .addOnSuccessListener(barcode -> { if (barcode.getRawValue() != null) handlePairingValue(barcode.getRawValue()); })
                .addOnCanceledListener(() -> {})
                .addOnFailureListener(error -> toast("Could not open the QR scanner. Try PIN pairing."));
    }

    private void handlePairingValue(String value) {
        Uri scanned = Uri.parse(value);
        if ("droplink".equals(scanned.getScheme())) {
            String link = scanned.getQueryParameter("url");
            String fp = scanned.getQueryParameter("fp");
            if (link != null) pairFromText(link, fp == null ? "" : fp, true);
        } else {
            String fp = scanned.getQueryParameter("fp");
            pairFromText(value, fp == null ? "" : fp, true);
        }
    }

    private void pairFromText(String raw, String fingerprint, boolean remember) {
        try {
            Uri uri = Uri.parse(raw.trim());
            if (!"http".equals(uri.getScheme()) && !"https".equals(uri.getScheme())) throw new IllegalArgumentException();
            key = uri.getQueryParameter("key");
            if (key == null || key.length() < 20) throw new IllegalArgumentException();
            baseUrl = uri.getScheme() + "://" + uri.getAuthority();
            certFp = fingerprint == null ? "" : fingerprint;
            if (remember) {
                hostName = "";
                saveDevice(uri.toString(), uri.getHost(), certFp);
                stage3d.triggerPairSuccess();
                CardAnimator.animatePairFlip(savedCard, () -> savedDevice.setText("Pairing…\nConnecting securely"));
            } else {
                savedDevice.setText((hostName.isEmpty() ? "Saved computer" : hostName) + "\nConnecting…");
            }
            connection.setText("Connecting");
            refresh();
            startSse();
        } catch (Exception e) {
            toast("That QR code is not a DropLink pairing code");
        }
    }

    private JSONArray savedDevices() {
        try { return new JSONArray(getPreferences(MODE_PRIVATE).getString("saved_devices", "[]")); }
        catch (Exception e) { return new JSONArray(); }
    }

    private void saveDevice(String url, String name, String fp) {
        JSONArray old = savedDevices(), next = new JSONArray();
        for (int i = 0; i < old.length(); i++) {
            JSONObject item = old.optJSONObject(i);
            if (item != null && !url.equals(item.optString("url"))) next.put(item);
        }
        JSONObject item = new JSONObject();
        try {
            item.put("url", url);
            item.put("name", name);
            item.put("host", hostName);
            item.put("fp", fp == null ? "" : fp);
        } catch (Exception ignored) {}
        next.put(item);
        getPreferences(MODE_PRIVATE).edit()
                .putString("saved_devices", next.toString())
                .putString("pair_url", url)
                .putString("host_name", hostName)
                .putString("cert_fp", fp == null ? "" : fp)
                .apply();
    }

    private void chooseSavedDevice() {
        JSONArray devices = savedDevices();
        if (devices.length() == 0) { scanPairingCode(); return; }
        String[] names = new String[devices.length()];
        for (int i = 0; i < devices.length(); i++) {
            JSONObject item = devices.optJSONObject(i);
            names[i] = item == null ? "Saved computer" : item.optString("name", "Saved computer");
        }
        new AlertDialog.Builder(this).setTitle("Choose a saved device").setItems(names, (dialog, which) -> {
            JSONObject item = devices.optJSONObject(which);
            if (item == null) return;
            hostName = item.optString("host", "");
            String fp = item.optString("fp", "");
            saveDevice(item.optString("url"), item.optString("name"), fp);
            pairFromText(item.optString("url"), fp, false);
        }).setNeutralButton("Pair new (QR)", (dialog, which) -> scanPairingCode())
          .setNegativeButton("PIN Code", (dialog, which) -> showPinPairDialog())
          .show();
    }

    private void removeSavedDevice() {
        String current = getPreferences(MODE_PRIVATE).getString("pair_url", "");
        JSONArray old = savedDevices(), next = new JSONArray();
        for (int i = 0; i < old.length(); i++) {
            JSONObject item = old.optJSONObject(i);
            if (item != null && !current.equals(item.optString("url"))) next.put(item);
        }
        android.content.SharedPreferences.Editor editor = getPreferences(MODE_PRIVATE).edit()
                .putString("saved_devices", next.toString())
                .remove("pair_url").remove("host_name").remove("cert_fp").remove("registered_url").remove("clipboard_pair_url");
        if (next.length() > 0) {
            JSONObject item = next.optJSONObject(next.length() - 1);
            editor.putString("pair_url", item.optString("url"))
                  .putString("host_name", item.optString("host"))
                  .putString("cert_fp", item.optString("fp", ""));
        }
        editor.apply();
    }

    private void pickFiles() {
        Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        pick.setType("*/*");
        pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        pick.addCategory(Intent.CATEGORY_OPENABLE);
        startActivityForResult(pick, PICK_FILES);
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != PICK_FILES || resultCode != RESULT_OK || data == null) return;
        if (data.getClipData() != null) {
            for (int i = 0; i < data.getClipData().getItemCount(); i++) outgoingFiles.add(data.getClipData().getItemAt(i).getUri());
        } else if (data.getData() != null) {
            outgoingFiles.add(data.getData());
        }
        sendNextFile();
    }

    private void startSse() {
        if (baseUrl.isEmpty() || key.isEmpty()) return;
        stopSse();
        sseStop = false;
        sseThread = new Thread(() -> {
            while (!sseStop && screenActive && !baseUrl.isEmpty()) {
                HttpURLConnection conn = null;
                try {
                    conn = open("/api/events");
                    conn.setReadTimeout(30000);
                    activeSseConn = conn;
                    if (conn.getResponseCode() != 200) throw new java.io.IOException("SSE " + conn.getResponseCode());
                    try (BufferedReader reader = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                        String eventName = "message";
                        StringBuilder dataBuf = new StringBuilder();
                        String line;
                        while (!sseStop && (line = reader.readLine()) != null) {
                            if (line.startsWith("event:")) {
                                eventName = line.substring(6).trim();
                            } else if (line.startsWith("data:")) {
                                dataBuf.append(line.substring(5).trim());
                            } else if (line.isEmpty() && dataBuf.length() > 0) {
                                handleSseEvent(eventName, dataBuf.toString());
                                eventName = "message";
                                dataBuf.setLength(0);
                            }
                        }
                    }
                } catch (Exception ignored) {
                } finally {
                    if (conn != null) conn.disconnect();
                    activeSseConn = null;
                }
                if (!sseStop && screenActive) {
                    try { Thread.sleep(1600); } catch (InterruptedException ignored) { break; }
                }
            }
        }, "DropLink-SSE");
        sseThread.setDaemon(true);
        sseThread.start();
    }

    private void stopSse() {
        sseStop = true;
        HttpURLConnection conn = activeSseConn;
        if (conn != null) io.execute(conn::disconnect);
        if (sseThread != null) sseThread.interrupt();
        sseThread = null;
    }

    private void handleSseEvent(String eventName, String jsonData) {
        try {
            JSONObject obj = new JSONObject(jsonData);
            if ("snapshot".equals(eventName)) {
                applySnapshot(obj);
            } else if ("files:synced".equals(eventName)) {
                JSONArray files = obj.optJSONArray("files");
                if (files != null) runOnUiThread(() -> reconcileFileViews(files));
            } else if ("transfer:created".equals(eventName)) {
                JSONObject req = obj.optJSONObject("request");
                if (req != null) runOnUiThread(() -> showIncoming(req));
            } else if ("transfer:progress".equals(eventName)) {
                JSONObject req = obj.optJSONObject("request");
                if (req != null) {
                    long total = req.optLong("size", 1);
                    long bytes = req.optLong("bytesTransferred", 0);
                    long speed = req.optLong("speedBps", 0);
                    boolean isUpload = "upload".equals(req.optString("direction"));
                    float pct = total > 0 ? Math.min(1f, (float) bytes / total) : 0f;
                    stage3d.setTransferState(DropLink3DView.STATE_TRANSFERRING, isUpload, pct, speed);
                }
            } else if ("transfer:complete".equals(eventName)) {
                JSONObject req = obj.optJSONObject("request");
                boolean isUpload = req != null && "upload".equals(req.optString("direction"));
                stage3d.triggerComplete(isUpload);
            } else if ("transfer:failed".equals(eventName)) {
                stage3d.triggerError();
            } else if ("clipboard:updated".equals(eventName)) {
                if (obj.optBoolean("enabled") && "desktop".equals(obj.optString("origin"))) {
                    stage3d.triggerClipboardPulse();
                    runOnUiThread(() -> applyClipboardText(obj.optString("text", ""), obj.optLong("revision", 0)));
                }
            }
        } catch (Exception ignored) {}
    }

    private void applySnapshot(JSONObject info) {
        try {
            String clipboardPair = getPreferences(MODE_PRIVATE).getString("clipboard_pair_url", "");
            if (clipboardSync && !baseUrl.equals(clipboardPair)) {
                setRemoteClipboardSync(true);
                getPreferences(MODE_PRIVATE).edit().putString("clipboard_pair_url", baseUrl).apply();
            }
            String registeredUrl = getPreferences(MODE_PRIVATE).getString("registered_url", "");
            if (!baseUrl.equals(registeredUrl)) {
                JSONObject registration = new JSONObject();
                registration.put("id", deviceId);
                registration.put("name", Build.MANUFACTURER + " " + Build.MODEL);
                registration.put("kind", "android");
                JSONObject paired = request("POST", "/api/device", registration);
                hostName = paired.optString("host", hostName);
                getPreferences(MODE_PRIVATE).edit().putString("registered_url", baseUrl).apply();
                saveDevice(baseUrl + "/?key=" + key, hostName, certFp);
            }
            if (info.optBoolean("clipboardSyncEnabled")) syncClipboard();
            JSONArray files = info.optJSONArray("files");
            JSONArray requests = info.optJSONArray("requests");
            runOnUiThread(() -> {
                connected = true;
                stage3d.setConnected(true);
                connection.setText(baseUrl.startsWith("https://") ? "● TLS Live" : "● Connected");
                stageStatus.setText("3D Link Live · " + (hostName.isEmpty() ? "Paired" : hostName));
                savedDevice.setText((hostName.isEmpty() ? "Saved computer" : hostName) + "\nSaved device · Connected");
                if (files != null) reconcileFileViews(files);
                if (requests != null) {
                    for (int i = 0; i < requests.length(); i++) {
                        JSONObject r = requests.optJSONObject(i);
                        if (r != null) showIncoming(r);
                    }
                }
                if (!outgoingFiles.isEmpty()) handler.post(this::sendNextFile);
            });
        } catch (Exception ignored) {}
    }

    private void refresh() {
        if (busy || checking) return;
        checking = true;
        io.execute(() -> {
            try {
                JSONObject info = request("GET", "/api/info", null);
                applySnapshot(info);
            } catch (Exception e) {
                tryMdnsFallback();
            } finally {
                checking = false;
            }
        });
    }

    private void tryMdnsFallback() {
        if (!hostName.isEmpty()) {
            String localHost = hostName.endsWith(".local") ? hostName : hostName + ".local";
            if (!baseUrl.contains(localHost)) {
                Uri cur = Uri.parse(baseUrl);
                String scheme = cur.getScheme() == null ? "https" : cur.getScheme();
                int port = cur.getPort() > 0 ? cur.getPort() : 47831;
                String fallback = scheme + "://" + localHost + ":" + port;
                String prevBase = baseUrl;
                try {
                    baseUrl = fallback;
                    JSONObject info = request("GET", "/api/info", null);
                    saveDevice(fallback + "/?key=" + key, hostName, certFp);
                    applySnapshot(info);
                    return;
                } catch (Exception ignored) {
                    baseUrl = prevBase;
                }
            }
        }
        runOnUiThread(() -> {
            connected = false;
            stage3d.setConnected(false);
            connection.setText("○ Offline");
            stageStatus.setText("3D Link Offline · Drag to inspect");
            savedDevice.setText(hostName.isEmpty() ? "Saved computer\nWaiting to pair" : hostName + "\nSaved device · Reconnecting…");
        });
    }

    private void reconcileFileViews(JSONArray files) {
        Set<String> keepIds = new HashSet<>();
        for (int i = 0; i < files.length(); i++) {
            JSONObject item = files.optJSONObject(i);
            if (item == null) continue;
            String id = item.optString("id");
            if (id.isEmpty()) continue;
            keepIds.add(id);
            View existing = fileRowViews.get(id);
            if (existing == null) {
                View row = buildFileRow(item);
                fileRowViews.put(id, row);
                LinearLayout.LayoutParams lp = params(-1, -2);
                lp.bottomMargin = dp(8);
                fileList.addView(row, lp);
                CardAnimator.animateCardEnter(row, i);
            }
        }

        for (int i = fileList.getChildCount() - 1; i >= 0; i--) {
            View child = fileList.getChildAt(i);
            Object tag = child.getTag();
            if (tag == null || !keepIds.contains(tag.toString())) {
                if (tag != null) fileRowViews.remove(tag.toString());
                fileList.removeViewAt(i);
            }
        }

        if (keepIds.isEmpty() && fileList.getChildCount() == 0) {
            TextView empty = text("Files and folders shared from your computer appear here.", 12, 0xff88959c);
            empty.setPadding(dp(2), dp(10), 0, dp(10));
            fileList.addView(empty);
        }
    }

    private View buildFileRow(JSONObject item) {
        LinearLayout row = new LinearLayout(this);
        row.setTag(item.optString("id"));
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(12), dp(10), dp(10), dp(10));
        CardAnimator.styleSurface(row, 0xff1b2329, 0xff28323b, 12, 2);

        boolean isFolder = "folder".equals(item.optString("kind"));
        String title = isFolder ? "📁 " + item.optString("rawName", item.optString("name")) : item.optString("name");
        String subtitle = isFolder
                ? "Folder (" + item.optInt("fileCount", 0) + " files) · " + readable(item.optLong("size"))
                : readable(item.optLong("size"));

        LinearLayout textBox = new LinearLayout(this);
        textBox.setOrientation(LinearLayout.VERTICAL);
        TextView name = text(title, 13, 0xffedf3f4);
        TextView size = text(subtitle, 11, 0xff94a1a8);
        textBox.addView(name);
        textBox.addView(size);
        row.addView(textBox, new LinearLayout.LayoutParams(0, -2, 1));

        Button receive = quietButton("Receive");
        receive.setOnClickListener(v -> requestDownload(item));
        row.addView(receive);
        return row;
    }

    private void requestDownload(JSONObject item) {
        CardAnimator.showIncoming3DSheet(
                this,
                item.optString("name"),
                readable(item.optLong("size")) + " · Save to Downloads?",
                "Receive",
                () -> io.execute(() -> {
                    try {
                        JSONObject body = new JSONObject();
                        body.put("direction", "download");
                        body.put("name", item.optString("name"));
                        body.put("size", item.optLong("size"));
                        body.put("fileId", item.optString("id"));
                        body.put("deviceId", deviceId);
                        body.put("targetDeviceId", deviceId);
                        body.put("deviceName", Build.MODEL);
                        JSONObject request = request("POST", "/api/requests", body);
                        JSONObject decision = new JSONObject();
                        decision.put("action", "accepted");
                        request("POST", "/api/requests/" + request.getString("id") + "/decision", decision);
                        download(request.getString("id"), item.optString("name"), item.optLong("size"), "folder".equals(item.optString("kind")));
                    } catch (Exception e) {
                        stage3d.triggerError();
                        setTransfer("Could not receive · " + e.getMessage(), 0, false);
                    }
                }),
                null
        );
    }

    private void showIncoming(JSONObject request) {
        String id = request.optString("id");
        if (!"download".equals(request.optString("direction")) || shownRequests.contains(id)) return;
        String target = request.optString("targetDeviceId");
        if (!target.isEmpty() && !target.equals(deviceId)) return;
        shownRequests.add(id);
        requestQueue.add(request);
        promptNext();
    }

    private void promptNext() {
        if (!screenActive || showingRequest || requestQueue.isEmpty()) return;
        JSONObject request = requestQueue.poll();
        if (request == null) return;
        showingRequest = true;
        String id = request.optString("id");
        String name = request.optString("name");
        String from = request.optString("deviceName", "computer");
        long size = request.optLong("size");
        stage3d.setTransferState(DropLink3DView.STATE_PENDING, false, 0f, 0L);

        runOnUiThread(() -> CardAnimator.showIncoming3DSheet(
                this,
                name,
                from + " wants to send " + readable(size) + ". Accept?",
                "Accept",
                () -> decide(id, true, name, size),
                () -> decide(id, false, name, size)
        ));
    }

    private void decide(String id, boolean accept, String name, long size) {
        io.execute(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("action", accept ? "accepted" : "declined");
                request("POST", "/api/requests/" + id + "/decision", body);
                if (accept) {
                    download(id, name, size, name.endsWith(".zip"));
                } else {
                    showingRequest = false;
                    stage3d.triggerError();
                    runOnUiThread(() -> CardAnimator.animateErrorRecoil(transferCard));
                    setTransfer("Transfer declined", 0, false);
                    promptNext();
                }
            } catch (Exception e) {
                showingRequest = false;
                stage3d.triggerError();
                setTransfer("Could not respond to request", 0, false);
                promptNext();
            }
        });
    }

    private void upload(Uri uri) {
        busy = true;
        io.execute(() -> {
            try {
                String name = "file";
                long total = -1;
                try (android.database.Cursor cursor = getContentResolver().query(uri, null, null, null, null)) {
                    if (cursor != null && cursor.moveToFirst()) {
                        int col = cursor.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME);
                        if (col >= 0) name = cursor.getString(col);
                        int n = cursor.getColumnIndex(android.provider.OpenableColumns.SIZE);
                        if (n >= 0 && !cursor.isNull(n)) total = cursor.getLong(n);
                    }
                }
                final String fileName = name;
                JSONObject body = new JSONObject();
                body.put("direction", "upload");
                body.put("name", name);
                body.put("size", total);
                body.put("deviceId", deviceId);
                body.put("deviceName", Build.MODEL);
                body.put("targetDeviceId", "desktop");
                JSONObject transfer = request("POST", "/api/requests", body);
                String id = transfer.getString("id");

                stage3d.setTransferState(DropLink3DView.STATE_PENDING, true, 0f, 0L);
                setTransfer("Waiting for " + hostName + " to accept · " + name, 0, false);

                JSONObject status;
                do {
                    Thread.sleep(750);
                    status = request("GET", "/api/requests/" + id, null);
                    if ("declined".equals(status.optString("status"))) {
                        throw new java.io.IOException("The computer declined this file.");
                    }
                } while ("pending".equals(status.optString("status")));

                if (!"accepted".equals(status.optString("status"))) {
                    throw new java.io.IOException("Transfer is no longer available.");
                }

                long offset = 0;
                for (int attempt = 0; attempt < 4; attempt++) {
                    try {
                        HttpURLConnection c = open("/api/upload");
                        c.setReadTimeout(0);
                        c.setRequestMethod("POST");
                        c.setDoOutput(true);
                        c.setRequestProperty("X-Transfer-Id", id);
                        c.setRequestProperty("X-Upload-Offset", String.valueOf(offset));
                        if (total >= 0) c.setFixedLengthStreamingMode(total - offset);
                        else c.setChunkedStreamingMode(65536);
                        c.setRequestProperty("X-File-Name", URLEncoder.encode(name, "UTF-8").replace("+", "%20"));

                        try (InputStream in = getContentResolver().openInputStream(uri); java.io.OutputStream out = c.getOutputStream()) {
                            if (in == null) throw new java.io.IOException("Could not open this file.");
                            skipFully(in, offset);
                            copyProgress(in, out, offset, total, fileName, true);
                        }

                        int code = c.getResponseCode();
                        if (code < 200 || code >= 300) throw serverError(c, code);
                        c.disconnect();
                        break;
                    } catch (java.io.IOException ioEx) {
                        if (attempt == 3) throw ioEx;
                        setTransfer("Resuming upload · " + fileName, 0, true);
                        Thread.sleep(900);
                        offset = queryUploadOffset(id);
                    }
                }

                stage3d.triggerComplete(true);
                setTransfer("Sent · " + fileName, 1000, true);
                refresh();
            } catch (Exception e) {
                stage3d.triggerError();
                runOnUiThread(() -> CardAnimator.animateErrorRecoil(transferCard));
                setTransfer(e.getMessage() == null ? "Transfer failed" : e.getMessage(), 0, false);
            } finally {
                busy = false;
                handler.post(this::sendNextFile);
            }
        });
    }

    private long queryUploadOffset(String transferId) throws Exception {
        HttpURLConnection head = open("/api/upload?transferId=" + URLEncoder.encode(transferId, "UTF-8"));
        head.setRequestMethod("HEAD");
        int code = head.getResponseCode();
        long offset = 0;
        if (code == 200) {
            String hdr = head.getHeaderField("X-Upload-Offset");
            if (hdr != null) offset = Long.parseLong(hdr.trim());
        }
        head.disconnect();
        return Math.max(0, offset);
    }

    private void skipFully(InputStream in, long toSkip) throws java.io.IOException {
        long remaining = toSkip;
        byte[] discard = new byte[8192];
        while (remaining > 0) {
            long skipped = in.skip(remaining);
            if (skipped > 0) {
                remaining -= skipped;
            } else {
                int r = in.read(discard, 0, (int) Math.min(discard.length, remaining));
                if (r < 0) throw new java.io.EOFException("File shrank before resume offset.");
                remaining -= r;
            }
        }
    }

    private void sendNextFile() {
        if (busy || !connected || outgoingFiles.isEmpty()) return;
        upload(outgoingFiles.poll());
    }

    private void download(String id, String name, long expectedSize, boolean isStreamedArchive) {
        if (busy) return;
        busy = true;
        File partFile = new File(getCacheDir(), "dl-" + id + ".part");
        try {
            long total = expectedSize;
            if (isStreamedArchive) {
                // Chunked streaming ZIP download directly into MediaStore
                HttpURLConnection c = open("/api/requests/" + id + "/file");
                c.setReadTimeout(0);
                int code = c.getResponseCode();
                if (code != 200) throw serverError(c, code);
                Uri dest = insertDownload(name);
                try (InputStream in = new BufferedInputStream(c.getInputStream()); java.io.OutputStream out = getContentResolver().openOutputStream(dest)) {
                    if (out == null) throw new java.io.IOException("Could not open Downloads.");
                    copyProgress(in, out, 0, total, name, false);
                }
                c.disconnect();
            } else {
                // Resumable staged file download with Range resume retries
                long downloaded = partFile.exists() ? partFile.length() : 0;
                for (int attempt = 0; attempt < 4; attempt++) {
                    try {
                        HttpURLConnection c = open("/api/requests/" + id + "/file");
                        c.setReadTimeout(0);
                        if (downloaded > 0) c.setRequestProperty("Range", "bytes=" + downloaded + "-");
                        int code = c.getResponseCode();
                        if (code != 200 && code != 206) throw serverError(c, code);
                        if (code == 200) {
                            downloaded = 0;
                            if (c.getContentLengthLong() > 0) total = c.getContentLengthLong();
                        }
                        try (InputStream in = new BufferedInputStream(c.getInputStream());
                             FileOutputStream fos = new FileOutputStream(partFile, downloaded > 0)) {
                            copyProgress(in, fos, downloaded, total, name, false);
                        }
                        c.disconnect();
                        break;
                    } catch (java.io.IOException ioEx) {
                        downloaded = partFile.exists() ? partFile.length() : 0;
                        if (attempt == 3) throw ioEx;
                        setTransfer("Resuming download · " + name, 0, true);
                        Thread.sleep(900);
                    }
                }
                Uri dest = insertDownload(name);
                try (InputStream in = new FileInputStream(partFile); java.io.OutputStream out = getContentResolver().openOutputStream(dest)) {
                    if (out == null) throw new java.io.IOException("Could not open Downloads.");
                    copy(in, out);
                }
            }
            stage3d.triggerComplete(false);
            setTransfer("Received · " + name, 1000, true);
            toast("Saved to Downloads");
        } catch (Exception e) {
            stage3d.triggerError();
            runOnUiThread(() -> CardAnimator.animateErrorRecoil(transferCard));
            setTransfer("Receive failed · " + e.getMessage(), 0, false);
        } finally {
            if (partFile.exists()) //noinspection ResultOfMethodCallIgnored
                partFile.delete();
            busy = false;
            showingRequest = false;
            promptNext();
        }
    }

    private Uri insertDownload(String name) throws java.io.IOException {
        android.content.ContentValues values = new android.content.ContentValues();
        values.put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, name);
        values.put(android.provider.MediaStore.MediaColumns.MIME_TYPE, name.endsWith(".zip") ? "application/zip" : "application/octet-stream");
        Uri destination = getContentResolver().insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        if (destination == null) throw new java.io.IOException("Could not save to Downloads.");
        return destination;
    }

    private void copyProgress(InputStream in, java.io.OutputStream out, long baseOffset, long total, String name, boolean isUpload) throws java.io.IOException {
        byte[] buffer = new byte[65536];
        int count;
        long bytes = baseOffset, previousBytes = baseOffset, started = System.currentTimeMillis(), sampleTime = started;
        setTransfer("Starting · " + name, 0, true);
        while ((count = in.read(buffer)) != -1) {
            out.write(buffer, 0, count);
            bytes += count;
            long now = System.currentTimeMillis();
            if (now - sampleTime >= 150) {
                long elapsed = Math.max(1, now - sampleTime);
                long speed = (bytes - previousBytes) * 1000 / elapsed;
                int permille = total > 0 ? (int) Math.min(1000, bytes * 1000 / total) : 0;
                float pct = total > 0 ? Math.min(1f, (float) bytes / total) : 0f;
                stage3d.setTransferState(DropLink3DView.STATE_TRANSFERRING, isUpload, pct, speed);
                String detail = total > 0 ? (permille / 10) + "% · " + readable(bytes) + " of " + readable(total) : readable(bytes);
                setTransfer(name + " · " + detail + " · " + readable(speed) + "/s", permille, true);
                previousBytes = bytes;
                sampleTime = now;
            }
        }
        out.flush();
        long duration = Math.max(1, System.currentTimeMillis() - started);
        long average = Math.max(0, bytes - baseOffset) * 1000 / duration;
        setTransfer("Complete · " + name + " · " + readable(average) + "/s", 1000, true);
    }

    private void setTransfer(String text, int value, boolean visible) {
        runOnUiThread(() -> {
            transferText.setText(text);
            progress.setVisibility(visible ? View.VISIBLE : View.GONE);
            progress.setProgress(value, true);
        });
    }

    private void applyClipboardText(String value, long revision) {
        if (revision <= getPreferences(MODE_PRIVATE).getLong("clip_revision", 0)) return;
        ClipboardManager manager = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
        if (manager != null) manager.setPrimaryClip(ClipData.newPlainText("DropLink", value));
        getPreferences(MODE_PRIVATE).edit().putLong("clip_revision", revision).putString("last_clip", value).apply();
    }

    private void syncClipboard() {
        try {
            JSONObject state = request("GET", "/api/clipboard", null);
            long revision = state.optLong("revision", 0);
            if ("desktop".equals(state.optString("origin"))) {
                String value = state.optString("text", "");
                runOnUiThread(() -> applyClipboardText(value, revision));
            }
            if (clipboardSync) {
                ClipboardManager manager = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                if (manager != null && manager.hasPrimaryClip() && manager.getPrimaryClip().getItemCount() > 0) {
                    CharSequence current = manager.getPrimaryClip().getItemAt(0).coerceToText(this);
                    String value = current == null ? "" : current.toString();
                    if (!value.isEmpty() && !value.equals(getPreferences(MODE_PRIVATE).getString("last_clip", ""))) {
                        JSONObject body = new JSONObject();
                        body.put("text", value);
                        body.put("origin", "phone");
                        JSONObject result = request("PUT", "/api/clipboard", body);
                        stage3d.triggerClipboardPulse();
                        getPreferences(MODE_PRIVATE).edit().putString("last_clip", value).putLong("clip_revision", result.optLong("revision", revision)).apply();
                    }
                }
            }
        } catch (Exception ignored) {}
    }

    private void setRemoteClipboardSync(boolean enabled) {
        try {
            JSONObject body = new JSONObject();
            body.put("enabled", enabled);
            request("POST", "/api/clipboard", body);
        } catch (Exception ignored) {}
    }

    private JSONObject request(String method, String route, JSONObject body) throws Exception {
        HttpURLConnection c = open(route);
        c.setRequestMethod(method);
        if (body != null) {
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json");
            c.getOutputStream().write(body.toString().getBytes(StandardCharsets.UTF_8));
        }
        int status = c.getResponseCode();
        if (status >= 400) throw serverError(c, status);
        try (InputStream in = c.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            copy(in, out);
            c.disconnect();
            return new JSONObject(out.toString(StandardCharsets.UTF_8));
        }
    }

    private Exception serverError(HttpURLConnection c, int status) {
        try (InputStream in = c.getErrorStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            if (in != null) copy(in, out);
            return new java.io.IOException(new JSONObject(out.toString(StandardCharsets.UTF_8)).optString("error", "Server returned " + status));
        } catch (Exception e) {
            return new java.io.IOException("Server returned " + status);
        }
    }

    private HttpURLConnection open(String route) throws Exception {
        HttpURLConnection c = TlsPinning.openConnection(baseUrl + route, certFp);
        c.setConnectTimeout(4500);
        c.setReadTimeout(20000);
        c.setRequestProperty("Authorization", "Bearer " + key);
        c.setRequestProperty("X-DropLink-Device-Id", deviceId);
        return c;
    }

    private void copy(InputStream in, java.io.OutputStream out) throws java.io.IOException {
        byte[] b = new byte[65536];
        int n;
        while ((n = in.read(b)) != -1) out.write(b, 0, n);
    }

    private void toast(String text) { runOnUiThread(() -> Toast.makeText(this, text, Toast.LENGTH_SHORT).show()); }
    private TextView text(String value, int size, int color) { TextView v = new TextView(this); v.setText(value); v.setTextSize(size); v.setTextColor(color); return v; }
    private Button button(String value) { Button b = new Button(this); b.setText(value); b.setAllCaps(false); b.setTextColor(0xff102019); CardAnimator.styleSurface(b, 0xff82e3be, 0, 12, 2); return b; }
    private Button quietButton(String value) { Button b = new Button(this); b.setText(value); b.setAllCaps(false); b.setTextColor(0xffd6e0e3); CardAnimator.styleSurface(b, 0xff283239, 0, 10, 0); return b; }
    private LinearLayout.LayoutParams params(int w, int h) { return new LinearLayout.LayoutParams(w, h); }
    private int dp(int n) { return (int) (n * getResources().getDisplayMetrics().density + 0.5f); }
    private String readable(long bytes) {
        if (bytes < 1024) return bytes + " B";
        if (bytes < 1048576) return String.format(java.util.Locale.US, "%.0f KB", bytes / 1024.0);
        if (bytes < 1073741824) return String.format(java.util.Locale.US, "%.1f MB", bytes / 1048576.0);
        return String.format(java.util.Locale.US, "%.2f GB", bytes / 1073741824.0);
    }

    @Override protected void onResume() {
        super.onResume();
        screenActive = true;
        stage3d.onResume();
        stage3d.updateRenderMode();
        promptNext();
        startSse();
        handler.removeCallbacks(pollFallback);
        handler.post(pollFallback);
    }

    @Override protected void onPause() {
        screenActive = false;
        stage3d.onPause();
        discovery.stop();
        stopSse();
        handler.removeCallbacks(pollFallback);
        super.onPause();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent.getData() != null) handleIntent(intent);
        else if (queueSharedFiles(intent)) {
            if (baseUrl.isEmpty()) chooseSavedDevice();
            else sendNextFile();
        }
    }

    @Override protected void onDestroy() {
        discovery.stop();
        stopSse();
        handler.removeCallbacksAndMessages(null);
        io.shutdownNow();
        super.onDestroy();
    }
}
