# DropLink

Private, local-network file transfer and clipboard sync between a Fedora desktop and an Android phone, featuring **pinned TLS encryption**, **unlimited resumable transfers**, **folder streaming**, **LAN peer discovery + 6-digit PIN pairing**, and **real-time 3D spatial animations**.

## Project layout

- `desktop/` — Electron desktop host, HTTPS + Server-Sent Events (`SSE`) transfer server (`server.cjs`), self-signed pinned TLS generator (`tls.cjs`), streaming ZIP folder engine (`zip-stream.cjs`), UDP LAN discovery (`discovery.cjs`), Desktop-to-Desktop client (`peer-client.cjs`), and Three.js 3D Link Stage.
- `android/` — native Android companion app with hardware-accelerated OpenGL ES 3D link stage (`DropLink3DView`), 3D card choreography (`CardAnimator`), pinned HTTPS (`TlsPinning`), UDP LAN discovery (`LanDiscovery`), ML Kit QR + 6-digit PIN pairing, and resumable transfers.
- `outputs/DropLink.apk` — ready-to-install Android debug APK.

## Key capabilities

- **Pinned TLS Security**: Generates a per-host ECDSA P-256 certificate (`SHA-256` fingerprint embedded in the QR code and LAN beacon) and verifies it strictly on Desktop Electron and Android `HttpsURLConnection`.
- **Unlimited Size & Resumable Transfers**: Streams directly to/from disk with no 2 GB ceiling, HTTP `Range` download resume, and `X-Upload-Offset` staged `.droplink-part` upload resume.
- **Folder Transfers**: Pick or drop folders on Desktop to stream uncompressed STORE-mode `.zip` archives on the fly, or upload folder trees from the mobile browser (`webkitdirectory`).
- **LAN Auto-Discovery & 6-Digit PIN Pairing**: Automatically discovers nearby DropLink computers on Wi-Fi (`239.255.77.83:47832`) and pairs phones or other computers via a rate-limited, rotating 6-digit code.
- **Real-Time 3D Telemetry Stage**: Three.js (Desktop) and OpenGL ES 2.0 (Android) visualize paired device twins, speed-scaled packet streams, drag vortices, clipboard arcs, and completion shockwaves with `prefers-reduced-motion`, Android animator scale, and **Pause 3D** controls.

## Run the desktop app

Requires Node.js 20+.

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

Run desktop tests:

```sh
cd desktop
npm test
```

## Build the Android app

A prebuilt APK is at `outputs/DropLink.apk`. To build from source with `ANDROID_HOME` set:

```sh
cd android
./gradlew assembleDebug
```
