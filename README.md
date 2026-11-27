# DropLink

Private, local-network file transfer and clipboard sync between a Fedora desktop and an Android phone, featuring real-time 3D spatial link animations across Desktop, Android, and Phone Web.

## Project layout

- `desktop/` — Electron desktop host, local HTTP + Server-Sent Events (`SSE`) transfer service, offline Three.js 3D Link Stage, and spatial CSS 3D UI.
- `android/` — native Android companion app with hardware-accelerated OpenGL ES 3D link stage (`DropLink3DView`), 3D card choreography (`CardAnimator`), ML Kit QR scanner, and real-time SSE telemetry.

## How DropLink works

The desktop host starts an HTTP + SSE (`/api/events`) server bound to LAN interfaces and displays a QR code for the native Android app alongside a mobile browser URL. Pairing keys, paired devices, graphics preferences, shared files, and waiting transfer requests are persisted locally (`0o600`). Closing the desktop window hides DropLink in the system tray while keeping transfers available; choose **Quit DropLink** in the tray menu to stop it.

- **Real-time 3D Spatial Stage**: Both Desktop (Three.js WebGL) and Android (OpenGL ES 2.0 `GLSurfaceView`) render paired device twins connected by a speed-reactive 3D packet stream, drag-and-drop gravity vortex, pairing 360° flip & shockwave, clipboard sync beam, and touch/pointer orbit inspection.
- **Accessibility & Adaptive Motion**: Respects `prefers-reduced-motion` and Android animator scale, includes a visible **Pause 3D / Resume 3D** control, and provides a **Full 3D / Balanced / Minimal** graphics quality selector with automatic GPU fallback.
- **Progress & Streaming**: File transfers stream directly from disk with live percentage, size, and `B/s` telemetry over SSE (avoiding coarse polling or mobile memory buffering).

## Run the desktop app

Requires Node.js 20+ (and `pnpm` or `npm`).

```sh
cd desktop
npm install
npm start
```

For Linux desktop launcher / autostart installation on Fedora:

```sh
cd desktop
./install-desktop.sh --autostart
```

`run.sh` launches Electron with hardware GPU acceleration enabled by default and automatically falls back to `--disable-gpu` only if an immediate GPU startup failure occurs (or when `DROPLINK_DISABLE_GPU=1` is set).

Run desktop protocol & SSE tests:

```sh
cd desktop
npm test
```

## Build the Android app

A ready-to-install prebuilt APK is included at `outputs/DropLink.apk`. To build from source, open `android/` in Android Studio or run (`ANDROID_HOME` set to your Android SDK):

```sh
cd android
./gradlew assembleDebug
```

## Security notes

- The server binds to `0.0.0.0` so paired devices on the same private Wi-Fi can connect.
- A random per-session secret is required on all file, transfer, clipboard, and SSE endpoints.
- Do not expose the port through router port forwarding; LAN transport currently uses HTTP, so use DropLink only on trusted private Wi-Fi networks.
- Clipboard synchronization is opt-in; avoid syncing passwords or sensitive text.
