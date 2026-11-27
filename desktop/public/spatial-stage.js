import * as THREE from './vendor/three/three.module.js';

const MINT = 0x84e0c0;
const CYAN = 0x6cd8ff;
const SLATE = 0x4b5563;
const CORAL = 0xe07a7a;
const AMBER = 0xf2c97d;

/**
 * Interactive offline Three.js 3D Link Stage visualizing paired devices, drag vortices,
 * speed-reactive data packet conduits, clipboard pulses, and completion shockwaves.
 */
export function createSpatialStage(canvas, { onSelectDevice, onQualityDegrade } = {}) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
  } catch {
    return null;
  }

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 40);
  camera.position.set(0, 1.35, 6.6);
  camera.lookAt(0, 0.05, 0);

  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;

  // Lighting: obsidian rim + cool mint accent + top fill
  const hemi = new THREE.HemisphereLight(0xd9f7ee, 0x0d1116, 1.25);
  scene.add(hemi);

  const keyLight = new THREE.DirectionalLight(0xffffff, 1.85);
  keyLight.position.set(2.5, 4.5, 4.2);
  scene.add(keyLight);

  const mintLight = new THREE.PointLight(MINT, 4.2, 11, 1.8);
  mintLight.position.set(0, 1.3, 1.8);
  scene.add(mintLight);

  const stageGroup = new THREE.Group();
  scene.add(stageGroup);

  // Subtle holographic stage base grid & concentric beacon rings
  const grid = new THREE.GridHelper(11, 22, 0x26353a, 0x171f24);
  grid.position.y = -1.18;
  grid.material.transparent = true;
  grid.material.opacity = 0.48;
  stageGroup.add(grid);

  const floorRingGeo = new THREE.RingGeometry(1.75, 1.81, 64);
  const floorRingMat = new THREE.MeshBasicMaterial({ color: MINT, transparent: true, opacity: 0.16, side: THREE.DoubleSide });
  const floorRing = new THREE.Mesh(floorRingGeo, floorRingMat);
  floorRing.rotation.x = -Math.PI / 2;
  floorRing.position.y = -1.16;
  stageGroup.add(floorRing);

  // Workstation 3D Twin (Left Node)
  const desktopGroup = new THREE.Group();
  desktopGroup.position.set(-2.05, 0.02, 0);
  stageGroup.add(desktopGroup);

  const metalMat = new THREE.MeshStandardMaterial({ color: 0x222933, roughness: 0.34, metalness: 0.65 });
  const darkGlassMat = new THREE.MeshStandardMaterial({ color: 0x10161d, roughness: 0.14, metalness: 0.25, emissive: 0x0f2722, emissiveIntensity: 0.6 });
  const mintStripMat = new THREE.MeshBasicMaterial({ color: MINT });

  const deskBase = new THREE.Mesh(new THREE.BoxGeometry(1.26, 0.08, 0.9), metalMat);
  deskBase.position.y = -0.34;
  desktopGroup.add(deskBase);

  const deskLidGroup = new THREE.Group();
  deskLidGroup.position.set(0, -0.3, -0.4);
  deskLidGroup.rotation.x = -0.22;
  desktopGroup.add(deskLidGroup);

  const deskScreenFrame = new THREE.Mesh(new THREE.BoxGeometry(1.24, 0.84, 0.05), metalMat);
  deskScreenFrame.position.set(0, 0.42, 0);
  deskLidGroup.add(deskScreenFrame);

  const deskScreenFace = new THREE.Mesh(new THREE.PlaneGeometry(1.12, 0.72), darkGlassMat);
  deskScreenFace.position.set(0, 0.42, 0.028);
  deskLidGroup.add(deskScreenFace);

  const deskGlowBar = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.035, 0.015), mintStripMat);
  deskGlowBar.position.set(0, 0.42, 0.032);
  deskLidGroup.add(deskGlowBar);

  // Drop Vortex Halo around workstation
  const dropHaloMat = new THREE.MeshBasicMaterial({ color: MINT, transparent: true, opacity: 0.0, side: THREE.DoubleSide });
  const dropHalo = new THREE.Mesh(new THREE.RingGeometry(0.75, 0.96, 48), dropHaloMat);
  dropHalo.rotation.x = -Math.PI / 2;
  dropHalo.position.set(0, -0.4, 0);
  desktopGroup.add(dropHalo);

  // Orbiting Phone Twins Container (Right Side)
  const phonesGroup = new THREE.Group();
  stageGroup.add(phonesGroup);
  const phoneNodes = new Map();

  function buildPhoneMesh(device) {
    const group = new THREE.Group();
    const bodyMat = new THREE.MeshStandardMaterial({ color: 0x202730, roughness: 0.28, metalness: 0.7 });
    const screenMat = new THREE.MeshStandardMaterial({ color: 0x10171d, roughness: 0.12, metalness: 0.2, emissive: 0x0f2d26, emissiveIntensity: 0.7 });
    const rimMat = new THREE.MeshBasicMaterial({ color: MINT, transparent: true, opacity: 0.85 });

    const chassis = new THREE.Mesh(new THREE.BoxGeometry(0.58, 1.06, 0.075), bodyMat);
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.96), screenMat);
    screen.position.z = 0.04;
    const beacon = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.03, 0.015), rimMat);
    beacon.position.set(0, 0.36, 0.044);

    // Orbiting progress torus around selected phone
    const ringGeo = new THREE.TorusGeometry(0.72, 0.022, 12, 48, Math.PI * 2);
    const ringMat = new THREE.MeshBasicMaterial({ color: MINT, transparent: true, opacity: 0 });
    const progressRing = new THREE.Mesh(ringGeo, ringMat);
    progressRing.rotation.x = Math.PI * 0.14;

    group.add(chassis, screen, beacon, progressRing);
    group.userData = { deviceId: device.id, screenMat, rimMat, progressRing, ringMat, hopOffset: 0 };
    return group;
  }

  // Fallback ghost phone when no phone is paired yet
  const ghostPhone = buildPhoneMesh({ id: '__ghost__' });
  ghostPhone.position.set(2.05, 0.05, 0);
  ghostPhone.userData.rimMat.color.setHex(SLATE);
  ghostPhone.userData.rimMat.opacity = 0.45;
  ghostPhone.userData.screenMat.emissive.setHex(0x141920);
  stageGroup.add(ghostPhone);

  // Transfer Conduit Spline + Instanced Packet Cubes
  let activeCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-1.55, 0.1, 0),
    new THREE.Vector3(0, 0.82, 0.35),
    new THREE.Vector3(1.65, 0.1, 0)
  ]);

  const tubeMat = new THREE.MeshBasicMaterial({ color: MINT, transparent: true, opacity: 0.18 });
  let tubeMesh = new THREE.Mesh(new THREE.TubeGeometry(activeCurve, 40, 0.015, 8, false), tubeMat);
  stageGroup.add(tubeMesh);

  const MAX_PACKETS = 48;
  const packetGeo = new THREE.BoxGeometry(0.085, 0.085, 0.085);
  const packetMat = new THREE.MeshBasicMaterial({ color: MINT, transparent: true, opacity: 0.92 });
  const packets = new THREE.InstancedMesh(packetGeo, packetMat, MAX_PACKETS);
  packets.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  stageGroup.add(packets);

  const packetSeeds = Array.from({ length: MAX_PACKETS }, (_, i) => ({
    offset: i / MAX_PACKETS,
    phase: i * 0.7,
    radial: ((i % 5) - 2) * 0.028
  }));

  // Sonar / Shockwave Rings
  const sonarMat = new THREE.MeshBasicMaterial({ color: MINT, transparent: true, opacity: 0, side: THREE.DoubleSide });
  const sonarRing = new THREE.Mesh(new THREE.RingGeometry(0.45, 0.54, 48), sonarMat);
  stageGroup.add(sonarRing);

  // State machine for 3D choreography
  const state = {
    mode: 'full', // 'full' | 'balanced' | 'reduced'
    paused: false,
    draggingFile: false,
    transferState: 'idle', // 'idle' | 'pending' | 'transferring' | 'clipboard'
    direction: 'download', // 'download' (desktop->phone) | 'upload' (phone->desktop)
    progress: 0,
    speedBps: 0,
    targetSpeedNorm: 0,
    currentSpeedNorm: 0,
    selectedDeviceId: '',
    shockwave: 0,
    shockwaveColor: MINT,
    shockwavePos: new THREE.Vector3(2.05, 0.05, 0),
    errorShake: 0,
    clipboardPulse: 0,
    clipboardDir: 1,
    pairCelebrate: 0,
    orbitYaw: 0,
    orbitPitch: 0,
    targetYaw: 0,
    targetPitch: 0,
    pointerDown: false,
    lastPointerX: 0,
    lastPointerY: 0,
    activeCount: MAX_PACKETS
  };

  // Interactive Orbit + Click-to-Select Phone Node
  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2();
  let dragDistance = 0;

  canvas.addEventListener('pointerdown', (e) => {
    state.pointerDown = true;
    state.lastPointerX = e.clientX;
    state.lastPointerY = e.clientY;
    dragDistance = 0;
  });

  window.addEventListener('pointermove', (e) => {
    if (state.pointerDown) {
      const dx = e.clientX - state.lastPointerX;
      const dy = e.clientY - state.lastPointerY;
      dragDistance += Math.hypot(dx, dy);
      state.lastPointerX = e.clientX;
      state.lastPointerY = e.clientY;
      state.targetYaw = THREE.MathUtils.clamp(state.targetYaw + dx * 0.0045, -0.5, 0.5);
      state.targetPitch = THREE.MathUtils.clamp(state.targetPitch + dy * 0.003, -0.25, 0.25);
    } else if (!state.paused && state.mode !== 'reduced') {
      const rect = canvas.getBoundingClientRect();
      if (rect.width && rect.height && e.clientY >= rect.top && e.clientY <= rect.bottom) {
        const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
        const ny = ((e.clientY - rect.top) / rect.height) * 2 - 1;
        state.targetYaw = THREE.MathUtils.clamp(nx * 0.14, -0.18, 0.18);
        state.targetPitch = THREE.MathUtils.clamp(ny * 0.08, -0.12, 0.12);
      }
    }
  });

  window.addEventListener('pointerup', (e) => {
    if (!state.pointerDown) return;
    state.pointerDown = false;
    if (dragDistance < 6 && onSelectDevice) {
      const rect = canvas.getBoundingClientRect();
      pointerNdc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointerNdc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointerNdc, camera);
      const hits = raycaster.intersectObjects([...phoneNodes.values()], true);
      if (hits.length) {
        let obj = hits[0].object;
        while (obj && !obj.userData?.deviceId) obj = obj.parent;
        if (obj?.userData?.deviceId) onSelectDevice(obj.userData.deviceId);
      }
    }
    state.targetYaw = 0;
    state.targetPitch = 0;
  });

  function updateCurveEndpoint(targetPos) {
    activeCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-1.42, 0.12, 0.05),
      new THREE.Vector3((targetPos.x - 1.42) * 0.45, 0.88, 0.42),
      new THREE.Vector3(targetPos.x - 0.35, targetPos.y + 0.05, targetPos.z)
    ]);
    const nextGeo = new THREE.TubeGeometry(activeCurve, 36, 0.015, 8, false);
    tubeMesh.geometry.dispose();
    tubeMesh.geometry = nextGeo;
  }

  function syncDevices(devices = [], selectedId = '') {
    state.selectedDeviceId = selectedId || devices[0]?.id || '';
    const keepIds = new Set(devices.map((d) => d.id));
    for (const [id, mesh] of phoneNodes) {
      if (!keepIds.has(id)) {
        phonesGroup.remove(mesh);
        phoneNodes.delete(id);
      }
    }
    ghostPhone.visible = devices.length === 0;

    let selectedPos = new THREE.Vector3(2.05, 0.05, 0);
    let secondaryIndex = 0;
    for (const device of devices) {
      let mesh = phoneNodes.get(device.id);
      if (!mesh) {
        mesh = buildPhoneMesh(device);
        phonesGroup.add(mesh);
        phoneNodes.set(device.id, mesh);
      }
      const online = Date.now() - Date.parse(device.lastSeen || 0) < 12_000;
      const isSelected = device.id === state.selectedDeviceId;
      mesh.userData.online = online;
      mesh.userData.selected = isSelected;
      mesh.userData.rimMat.color.setHex(online ? MINT : SLATE);
      mesh.userData.screenMat.emissive.setHex(online ? 0x0f3229 : 0x151a22);
      mesh.userData.screenMat.emissiveIntensity = isSelected ? 0.9 : 0.45;

      if (isSelected) {
        mesh.userData.targetPos = new THREE.Vector3(2.05, 0.06, 0.14);
        mesh.userData.targetScale = 1.04;
        selectedPos = mesh.userData.targetPos;
      } else {
        const offset = ++secondaryIndex;
        mesh.userData.targetPos = new THREE.Vector3(2.55 + offset * 0.48, 0.24 + (offset % 2) * 0.2, -0.75 - offset * 0.35);
        mesh.userData.targetScale = 0.72;
      }
    }
    updateCurveEndpoint(selectedPos);
  }

  // FPS Watchdog & Resize
  const ro = new ResizeObserver(() => {
    const w = Math.max(1, canvas.clientWidth);
    const h = Math.max(1, canvas.clientHeight);
    const maxDpr = state.mode === 'balanced' ? 1.25 : 2;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxDpr));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  });
  ro.observe(canvas);

  const dummy = new THREE.Object3D();
  const tmpPt = new THREE.Vector3();
  const tmpTan = new THREE.Vector3();
  const clock = new THREE.Clock();
  let slowFrames = 0;
  let degradedNotified = false;
  let rafHandle = 0;

  function renderFrame() {
    const dt = Math.min(clock.getDelta(), 0.05);
    const elapsed = clock.elapsedTime;

    if (!state.paused && dt > 0.038 && state.mode === 'full') {
      slowFrames++;
      if (slowFrames > 45 && !degradedNotified) {
        degradedNotified = true;
        setQuality('balanced');
        onQualityDegrade?.('balanced');
      }
    } else {
      slowFrames = 0;
    }

    // Smooth camera orbit
    state.orbitYaw = THREE.MathUtils.lerp(state.orbitYaw, state.targetYaw, 0.08);
    state.orbitPitch = THREE.MathUtils.lerp(state.orbitPitch, state.targetPitch, 0.08);
    stageGroup.rotation.y = state.orbitYaw;
    stageGroup.rotation.x = state.orbitPitch;

    const animScale = state.paused || state.mode === 'reduced' ? 0 : 1;

    // Workstation animations (drag vortex + breathing)
    desktopGroup.position.y = 0.02 + Math.sin(elapsed * 1.4) * 0.045 * animScale;
    deskLidGroup.rotation.x = THREE.MathUtils.lerp(deskLidGroup.rotation.x, state.draggingFile ? -0.44 : -0.22, 0.1);
    dropHaloMat.opacity = THREE.MathUtils.lerp(dropHaloMat.opacity, state.draggingFile ? 0.68 : 0, 0.14);
    dropHalo.scale.setScalar(state.draggingFile ? 1 + Math.sin(elapsed * 4) * 0.08 * animScale : 1);

    // Ghost & paired phones
    if (ghostPhone.visible) {
      ghostPhone.position.y = 0.05 + Math.cos(elapsed * 1.3) * 0.045 * animScale;
      ghostPhone.rotation.y = -0.35 + Math.sin(elapsed * 0.6) * 0.08 * animScale;
    }

    for (const mesh of phoneNodes.values()) {
      const tp = mesh.userData.targetPos || new THREE.Vector3(2.05, 0.06, 0);
      mesh.userData.hopOffset = THREE.MathUtils.lerp(mesh.userData.hopOffset, 0, 0.12);
      const bob = Math.cos(elapsed * 1.3 + tp.x) * 0.045 * animScale;
      mesh.position.x = THREE.MathUtils.lerp(mesh.position.x, tp.x + (state.errorShake > 0 ? Math.sin(state.errorShake * 38) * 0.09 : 0), 0.12);
      mesh.position.y = THREE.MathUtils.lerp(mesh.position.y, tp.y + bob + mesh.userData.hopOffset, 0.12);
      mesh.position.z = THREE.MathUtils.lerp(mesh.position.z, tp.z, 0.12);
      const s = THREE.MathUtils.lerp(mesh.scale.x, mesh.userData.targetScale || 1, 0.12);
      mesh.scale.setScalar(s);
      mesh.rotation.y = -0.32 + Math.sin(elapsed * 0.7) * 0.09 * animScale + state.pairCelebrate * Math.PI * 2;

      const isTransferTarget = mesh.userData.selected && state.transferState === 'transferring';
      mesh.userData.ringMat.opacity = THREE.MathUtils.lerp(mesh.userData.ringMat.opacity, isTransferTarget ? 0.85 : 0, 0.14);
      if (isTransferTarget) {
        mesh.userData.progressRing.rotation.z = elapsed * 1.8 * animScale;
        mesh.userData.progressRing.scale.setScalar(0.96 + state.progress * 0.1);
      }
    }

    if (state.pairCelebrate > 0) state.pairCelebrate = Math.max(0, state.pairCelebrate - dt * 1.4);
    if (state.errorShake > 0) state.errorShake = Math.max(0, state.errorShake - dt * 3.5);

    // Transfer speed normalization (logarithmic curve: smooth at 50KB/s .. 80MB/s)
    state.targetSpeedNorm =
      state.transferState === 'transferring'
        ? Math.min(1.6, 0.35 + Math.log10(Math.max(1, state.speedBps / 1024)) * 0.22)
        : state.transferState === 'pending'
          ? 0.18
          : 0.06;
    state.currentSpeedNorm = THREE.MathUtils.lerp(state.currentSpeedNorm, state.targetSpeedNorm, 0.1);

    // Tube color & opacity
    const isUpload = state.direction === 'upload';
    const conduitHex =
      state.errorShake > 0 ? CORAL : state.transferState === 'pending' ? AMBER : isUpload ? CYAN : MINT;
    tubeMat.color.setHex(conduitHex);
    tubeMat.opacity = state.transferState === 'transferring' ? 0.56 : state.transferState === 'pending' ? 0.34 : 0.14;
    packetMat.color.setHex(state.clipboardPulse > 0 ? CYAN : conduitHex);

    // Instanced packet stream along spline
    const dirSign = state.clipboardPulse > 0 ? state.clipboardDir : isUpload ? -1 : 1;
    const count =
      state.mode === 'reduced' || state.paused
        ? 0
        : state.transferState === 'transferring'
          ? state.activeCount
          : state.draggingFile
            ? 24
            : state.clipboardPulse > 0
              ? 18
              : 8;

    packets.count = count;
    for (let i = 0; i < count; i++) {
      const seed = packetSeeds[i];
      if (state.draggingFile && state.transferState === 'idle') {
        // Gravity drop vortex swirling above workstation
        const angle = elapsed * 2.4 + seed.phase;
        const r = 0.25 + ((1 - ((elapsed * 0.7 + seed.offset) % 1)) * 0.85);
        const y = -0.35 + ((1 - ((elapsed * 0.7 + seed.offset) % 1)) * 1.05);
        dummy.position.set(-2.05 + Math.cos(angle) * r, y, Math.sin(angle) * r);
        dummy.rotation.set(elapsed + seed.phase, elapsed * 1.2, 0);
        dummy.scale.setScalar(0.75);
      } else {
        const flowSpeed = state.clipboardPulse > 0 ? 1.55 : state.currentSpeedNorm;
        let t = (seed.offset + elapsed * flowSpeed * dirSign) % 1;
        if (t < 0) t += 1;
        activeCurve.getPointAt(t, tmpPt);
        activeCurve.getTangentAt(t, tmpTan);
        const swirl = state.transferState === 'transferring' ? Math.sin(elapsed * 4 + seed.phase) * seed.radial : 0;
        dummy.position.set(tmpPt.x, tmpPt.y + swirl, tmpPt.z + swirl);
        dummy.lookAt(tmpPt.x + tmpTan.x, tmpPt.y + tmpTan.y, tmpPt.z + tmpTan.z);
        const pulseScale = state.transferState === 'transferring' ? 0.85 + Math.sin(t * Math.PI) * 0.45 : 0.42;
        dummy.scale.setScalar(pulseScale);
      }
      dummy.updateMatrix();
      packets.setMatrixAt(i, dummy.matrix);
    }
    packets.instanceMatrix.needsUpdate = true;

    // Sonar & completion shockwave ring
    if (state.shockwave > 0) {
      state.shockwave = Math.max(0, state.shockwave - dt * 1.5);
      const progress = 1 - state.shockwave;
      sonarRing.position.copy(state.shockwavePos);
      sonarRing.rotation.x = -Math.PI / 2;
      sonarRing.scale.setScalar(0.6 + progress * 2.4);
      sonarMat.color.setHex(state.shockwaveColor);
      sonarMat.opacity = state.shockwave * 0.75;
    } else if (state.transferState === 'pending' && animScale > 0) {
      const wave = (elapsed * 0.85) % 1;
      activeCurve.getPointAt(isUpload ? 1 - wave : wave, sonarRing.position);
      sonarRing.rotation.set(0, 0, 0);
      sonarRing.scale.setScalar(0.45 + wave * 0.7);
      sonarMat.color.setHex(AMBER);
      sonarMat.opacity = (1 - wave) * 0.45;
    } else {
      sonarMat.opacity = 0;
    }

    if (state.clipboardPulse > 0) state.clipboardPulse = Math.max(0, state.clipboardPulse - dt * 1.1);

    renderer.render(scene, camera);
    if (!state.paused) {
      rafHandle = requestAnimationFrame(renderFrame);
    } else {
      rafHandle = 0;
    }
  }

  function startLoop() {
    if (!rafHandle && !state.paused) {
      clock.getDelta();
      rafHandle = requestAnimationFrame(renderFrame);
    }
  }

  function setQuality(mode) {
    state.mode = ['full', 'balanced', 'reduced'].includes(mode) ? mode : 'full';
    state.activeCount = state.mode === 'balanced' ? 18 : MAX_PACKETS;
    const maxDpr = state.mode === 'balanced' ? 1.25 : 2;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxDpr));
    if (state.mode === 'reduced') {
      state.paused = true;
      if (rafHandle) cancelAnimationFrame(rafHandle);
      rafHandle = 0;
      renderFrame();
    } else if (!state.paused) {
      startLoop();
    }
  }

  function setPaused(paused) {
    state.paused = Boolean(paused);
    if (state.paused) {
      if (rafHandle) cancelAnimationFrame(rafHandle);
      rafHandle = 0;
      renderFrame();
    } else {
      startLoop();
    }
  }

  startLoop();

  return {
    syncDevices,
    setDragging(active) {
      state.draggingFile = Boolean(active);
      if (state.paused) renderFrame();
    },
    setTransfer({ status = 'idle', direction = 'download', progress = 0, speedBps = 0 } = {}) {
      state.transferState = status;
      state.direction = direction;
      state.progress = THREE.MathUtils.clamp(progress, 0, 1);
      state.speedBps = speedBps;
      if (state.paused) renderFrame();
    },
    triggerComplete(direction = 'download') {
      state.transferState = 'idle';
      state.shockwave = 1;
      state.shockwaveColor = MINT;
      state.shockwavePos.set(direction === 'upload' ? -2.05 : 2.05, -0.35, 0);
      const selected = phoneNodes.get(state.selectedDeviceId);
      if (selected && direction === 'download') selected.userData.hopOffset = 0.24;
      if (state.paused) renderFrame();
    },
    triggerError() {
      state.transferState = 'idle';
      state.errorShake = 1;
      state.shockwave = 0.8;
      state.shockwaveColor = CORAL;
      state.shockwavePos.set(2.05, -0.35, 0);
      if (state.paused) renderFrame();
    },
    triggerPair() {
      state.pairCelebrate = 1;
      state.shockwave = 1;
      state.shockwaveColor = MINT;
      state.shockwavePos.set(0, -0.5, 0);
      if (state.paused) renderFrame();
    },
    triggerClipboard(origin = 'desktop') {
      state.clipboardPulse = 1;
      state.clipboardDir = origin === 'phone' ? -1 : 1;
      if (state.paused) renderFrame();
    },
    setQuality,
    setPaused,
    dispose() {
      if (rafHandle) cancelAnimationFrame(rafHandle);
      ro.disconnect();
      tubeMesh.geometry.dispose();
      renderer.dispose();
    }
  };
}
