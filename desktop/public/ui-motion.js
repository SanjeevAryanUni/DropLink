const REDUCED_QUERY = '(prefers-reduced-motion: reduce)';

if (typeof document !== 'undefined' && !('switch' in HTMLInputElement.prototype)) {
  document.documentElement.dataset.customSwitch = '1';
}

export function prefersReducedMotion() {
  return window.matchMedia?.(REDUCED_QUERY).matches || document.documentElement.dataset.motionPaused === 'true';
}

export function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

export function fileCategory(name = '') {
  const ext = String(name).split('.').pop().toLowerCase();
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg', 'heic'].includes(ext)) return { label: 'IMG', glyph: '◫' };
  if (['mp4', 'mkv', 'mov', 'webm', 'avi'].includes(ext)) return { label: 'VID', glyph: '▶' };
  if (['mp3', 'flac', 'wav', 'ogg', 'm4a'].includes(ext)) return { label: 'AUD', glyph: '♫' };
  if (['zip', 'tar', 'gz', '7z', 'rar', 'xz'].includes(ext)) return { label: 'ZIP', glyph: '◪' };
  if (ext === 'apk') return { label: 'APK', glyph: '◈' };
  if (['pdf', 'doc', 'docx', 'txt', 'md', 'csv'].includes(ext)) return { label: 'DOC', glyph: '▤' };
  if (['js', 'ts', 'py', 'java', 'kt', 'json', 'html', 'css', 'sh'].includes(ext)) return { label: 'DEV', glyph: '⌘' };
  return { label: 'FILE', glyph: '▣' };
}

let supportsDisplayTransition;
export function canTransitionDisplay() {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
    supportsDisplayTransition = false;
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  supportsDisplayTransition = getComputedStyle(probe).display === 'block';
  probe.remove();
  return supportsDisplayTransition;
}

export function supportsTopLayerExit() {
  return Boolean(window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay());
}

/**
 * Gracefully animates top-layer <dialog> exit even on engines lacking native display/overlay transitions.
 */
export async function closeTopLayer(dialog) {
  if (!dialog?.open) return;
  if (!supportsTopLayerExit() && !prefersReducedMotion()) {
    dialog.setAttribute('data-closing', '');
    const animations = dialog.getAnimations({ subtree: true });
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise((resolve) => setTimeout(resolve, 600))
      ]);
    }
    if (!dialog.hasAttribute('data-closing')) return;
    dialog.removeAttribute('data-closing');
  }
  if (dialog.open) dialog.close();
}

/**
 * Attaches GPU-composited 3D pointer tilt to interactive cards while respecting reduced-motion settings.
 */
export function attachCardTilt(element, { maxTilt = 7, liftZ = 10 } = {}) {
  if (!element || element.dataset.tiltBound === '1') return;
  element.dataset.tiltBound = '1';
  let rafId = 0;
  let targetRx = 0;
  let targetRy = 0;

  const commit = () => {
    rafId = 0;
    element.style.setProperty('--rx', `${targetRx.toFixed(2)}deg`);
    element.style.setProperty('--ry', `${targetRy.toFixed(2)}deg`);
    element.style.setProperty('--tz', `${liftZ}px`);
  };

  element.addEventListener('pointermove', (event) => {
    if (prefersReducedMotion() || event.pointerType === 'touch') return;
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = ((event.clientY - rect.top) / rect.height) * 2 - 1;
    targetRy = nx * maxTilt;
    targetRx = -ny * maxTilt;
    if (!rafId) rafId = requestAnimationFrame(commit);
  });

  element.addEventListener('pointerleave', () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    element.style.removeProperty('--rx');
    element.style.removeProperty('--ry');
    element.style.removeProperty('--tz');
  });
}

let activeViewTransition = null;

/**
 * Reconciles keyed DOM rows in-place and uses View Transitions when adding/removing/reordering items.
 */
export function reconcileKeyedList(container, items, { getKey, createNode, updateNode, emptyNode, transitionPrefix = 'item' }) {
  const existing = new Map();
  for (const child of [...container.children]) {
    const key = child.dataset.itemKey;
    if (key) existing.set(key, child);
  }

  const nextKeys = items.map((item) => String(getKey(item)));
  const sameOrder =
    existing.size === nextKeys.length &&
    nextKeys.every((key, index) => container.children[index]?.dataset?.itemKey === key);

  const applyUpdate = () => {
    if (!items.length) {
      container.replaceChildren(emptyNode);
      return;
    }
    const emptyEl = container.querySelector('[data-empty-state="1"]');
    if (emptyEl) emptyEl.remove();

    const ordered = [];
    const seen = new Set();
    for (const item of items) {
      const key = String(getKey(item));
      seen.add(key);
      let node = existing.get(key);
      if (!node) {
        node = createNode(item);
        node.dataset.itemKey = key;
        node.style.viewTransitionName = `${transitionPrefix}-${key.replace(/[^a-zA-Z0-9_-]/g, '')}`;
      }
      updateNode(node, item);
      ordered.push(node);
    }
    for (const [key, node] of existing) {
      if (!seen.has(key)) node.remove();
    }
    ordered.forEach((node, index) => {
      const currentAtIndex = container.children[index];
      if (currentAtIndex !== node) {
        container.insertBefore(node, currentAtIndex || null);
      }
    });
  };

  if (
    !sameOrder &&
    !activeViewTransition &&
    document.visibilityState === 'visible' &&
    document.startViewTransition &&
    !prefersReducedMotion() &&
    container.isConnected
  ) {
    try {
      const vt = document.startViewTransition(applyUpdate);
      activeViewTransition = vt;
      vt.ready?.catch(() => {});
      vt.updateCallbackDone?.catch(() => {});
      vt.finished?.catch(() => {}).finally(() => {
        if (activeViewTransition === vt) activeViewTransition = null;
      });
      return;
    } catch {
      activeViewTransition = null;
    }
  }
  applyUpdate();
}

/**
 * Launches a lightweight 3D parabolic proxy chip from a clicked row toward the 3D target node.
 */
export function launchTransferChip(sourceEl, targetEl, label = '↗') {
  if (prefersReducedMotion() || !sourceEl || !targetEl) return;
  const from = sourceEl.getBoundingClientRect();
  const to = targetEl.getBoundingClientRect();
  if (!from.width || !to.width) return;

  const chip = document.createElement('div');
  chip.className = 'flight-chip';
  chip.textContent = label;
  chip.style.left = `${from.left + from.width * 0.5}px`;
  chip.style.top = `${from.top + from.height * 0.5}px`;
  document.body.appendChild(chip);

  const dx = to.left + to.width * 0.72 - (from.left + from.width * 0.5);
  const dy = to.top + to.height * 0.5 - (from.top + from.height * 0.5);

  const anim = chip.animate(
    [
      { opacity: 0.95, transform: 'translate(-50%, -50%) perspective(700px) translateZ(0px) rotateX(0deg) scale(1)' },
      { opacity: 1, transform: `translate(calc(-50% + ${dx * 0.45}px), calc(-50% + ${dy * 0.45 - 48}px)) perspective(700px) translateZ(120px) rotateX(18deg) rotateY(-22deg) scale(1.15)` },
      { opacity: 0, transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) perspective(700px) translateZ(-60px) rotateX(-12deg) rotateY(24deg) scale(0.45)` }
    ],
    { duration: 540, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' }
  );
  anim.onfinish = () => chip.remove();
  anim.oncancel = () => chip.remove();
}
