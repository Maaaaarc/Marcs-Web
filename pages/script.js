/* Text Board – digital display board for communicating with deaf / hard-of-hearing people.
 * Pure vanilla JS. No dependencies, no network requests (besides the local service worker).
 */
(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // Config
  // ---------------------------------------------------------------------------
  const LINE_HEIGHT = 1.15;          // must match .board line-height in style.css
  const MIN_FONT = 6;                // px – absolute lower bound for the search
  const MAX_FONT = 1200;             // px – absolute upper bound for the search
  const PRECISION = 0.5;             // px – binary-search resolution
  const DOUBLE_TAP_MS = 350;         // max time between taps of a double-tap
  const TAP_SLOP = 40;               // px – max finger travel between/within taps
  const KEYBOARD_RATIO = 0.8;        // viewport < 80% of its max height => keyboard is open
  const LONG_PRESS_MS = 500;         // hold time to rotate the text
  const LONG_PRESS_SLOP = 12;        // px – finger may move this much during a long-press
  const TEXT_HIT_MARGIN = 8;         // px – a press this close to text counts as "on the text"
  const ROTATIONS = [0, 90];         // long-press toggles between upright and 90° clockwise
  const STORAGE_KEY = 'textboard:message';
  const ROTATION_KEY = 'textboard:rotation';

  // ---------------------------------------------------------------------------
  // Elements
  // ---------------------------------------------------------------------------
  const root = document.documentElement;
  const body = document.body;
  const stage = document.getElementById('stage');
  const rotor = document.getElementById('rotor');
  const board = document.getElementById('board');
  const caret = document.getElementById('caret');
  const input = document.getElementById('input');
  const live = document.getElementById('live');

  const beforeNode = document.createTextNode('');
  const afterNode = document.createTextNode('');
  board.replaceChildren(beforeNode, caret, afterNode);

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  let rafId = 0;
  let needsFit = true;
  let lastFitKey = '';
  let solidTimer = 0;
  let liveTimer = 0;

  const maxViewportHeight = { portrait: 0, landscape: 0 };
  let orientationKey = currentOrientation();
  let keyboardOpen = false;

  let pointerDownFocused = false;
  let pointerDownX = 0;
  let pointerDownY = 0;
  let lastTap = null;                // { t, x, y } of the last tap made while typing

  let rotation = 0;                  // degrees, one of ROTATIONS
  let longPressTimer = 0;
  let suppressClick = false;         // swallow the click that follows a long-press

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  function isTyping() {
    return document.activeElement === input;
  }

  function currentOrientation() {
    const vv = window.visualViewport;
    const w = vv ? vv.width : window.innerWidth;
    // Use the screen for orientation: the visual viewport becomes "landscape"
    // in portrait mode when the keyboard takes up most of the screen.
    if (window.screen && window.screen.orientation && window.screen.orientation.type) {
      return window.screen.orientation.type.startsWith('portrait') ? 'portrait' : 'landscape';
    }
    if (window.matchMedia) {
      return window.matchMedia('(orientation: portrait)').matches ? 'portrait' : 'landscape';
    }
    return w > window.innerHeight ? 'landscape' : 'portrait';
  }

  function schedule(fit = true) {
    if (fit) needsFit = true;
    if (!rafId) rafId = requestAnimationFrame(frame);
  }

  function frame() {
    rafId = 0;
    renderText();
    if (needsFit) {
      needsFit = false;
      fitText();
    }
  }

  // ---------------------------------------------------------------------------
  // Rendering: mirror the hidden textarea into the board, with our own caret
  // ---------------------------------------------------------------------------
  function renderText() {
    const value = input.value;
    const pos = isTyping()
      ? clamp(input.selectionDirection === 'backward' ? input.selectionStart : input.selectionEnd, 0, value.length)
      : value.length;

    const before = value.slice(0, pos);
    const after = value.slice(pos);
    if (beforeNode.data !== before || afterNode.data !== after) {
      beforeNode.data = before;
      afterNode.data = after;
      needsFit = true;
    }
    body.classList.toggle('has-text', value.length > 0);
  }

  // ---------------------------------------------------------------------------
  // Scaling: binary-search the largest font-size that fits the content box
  // ---------------------------------------------------------------------------
  function contentBox() {
    const cs = getComputedStyle(stage);
    const w = stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const h = stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    const box = { w: Math.max(0, Math.floor(w)), h: Math.max(0, Math.floor(h)) };
    // Text turned sideways: its own width runs along the screen's height and vice versa.
    return rotation % 180 === 0 ? box : { w: box.h, h: box.w };
  }

  function fits(size, box) {
    board.style.fontSize = size + 'px';
    // +1 tolerates sub-pixel rounding in scroll* (they are integers).
    return board.scrollHeight <= box.h + 1 && board.scrollWidth <= box.w + 1;
  }

  function search(box) {
    let lo = MIN_FONT;
    let hi = Math.min(MAX_FONT, box.h / LINE_HEIGHT);
    if (hi <= lo) return lo;
    if (fits(hi, box)) return hi;          // fast path: one short line
    while (hi - lo > PRECISION) {
      const mid = (lo + hi) / 2;
      if (fits(mid, box)) lo = mid; else hi = mid;
    }
    return lo;
  }

  // Glyphs (descenders like g/j/y, accents like Å/É) can extend beyond the line box when
  // line-height is tight. That "ink overflow" is NOT included in scrollHeight and gets clipped.
  // Measure the real ink extents of the font once and reserve exactly that space as padding
  // (in em, so it scales with the font size and is automatically included in the fit).
  function applyInkPadding() {
    const FALLBACK = { top: 0.12, bottom: 0.18 };
    let pad = FALLBACK;
    try {
      const cs = getComputedStyle(board);
      const ctx = document.createElement('canvas').getContext('2d');
      const SIZE = 100;
      ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${SIZE}px ${cs.fontFamily}`;
      const ink = ctx.measureText('ÅÉÖÁgjpqyÿ|()[]{}@ŊÇ');
      const probe = ctx.measureText('Hxg');
      const fontAsc = probe.fontBoundingBoxAscent;
      const fontDesc = probe.fontBoundingBoxDescent;
      if (ink && isFinite(ink.actualBoundingBoxAscent) && isFinite(fontAsc) && isFinite(fontDesc)) {
        const L = LINE_HEIGHT * SIZE;
        // CSS places the baseline at half-leading + ascent from the top of the line box.
        const baseline = (L - (fontAsc + fontDesc)) / 2 + fontAsc;
        const overTop = ink.actualBoundingBoxAscent - baseline;
        const overBottom = ink.actualBoundingBoxDescent - (L - baseline);
        const SAFETY = 0.03; // em
        pad = {
          top: Math.max(0, overTop / SIZE) + SAFETY,
          bottom: Math.max(0, overBottom / SIZE) + SAFETY
        };
      }
    } catch (_) { /* use fallback */ }
    board.style.paddingTop = pad.top.toFixed(3) + 'em';
    board.style.paddingBottom = pad.bottom.toFixed(3) + 'em';
    lastFitKey = '';
  }

  function fitText() {
    const box = contentBox();
    if (box.w < 1 || box.h < 1) return;

    const value = input.value;
    const key = `${rotation}|${box.w}x${box.h}|${beforeNode.data.length}|${value}`;
    if (key === lastFitKey) return;
    lastFitKey = key;

    rotor.style.width = box.w + 'px';
    rotor.style.height = box.h + 'px';
    root.style.setProperty('--rotation', rotation + 'deg');

    let size;
    if (value.length === 0) {
      // Empty: show a comfortably large caret, not a screen-filling one.
      board.classList.remove('break-anywhere');
      size = Math.max(MIN_FONT, Math.min(box.h / LINE_HEIGHT * 0.5, box.w * 0.3));
    } else {
      // Pass 1: never split words (best legibility).
      board.classList.remove('break-anywhere');
      size = search(box);

      // Pass 2: a single very long "word" (URL, number, …) forces the text to become
      // tiny. In that case allow breaking inside words if that gives a clearly bigger font.
      const legibleMin = Math.max(18, Math.min(box.w, box.h) * 0.06);
      if (size < legibleMin) {
        board.classList.add('break-anywhere');
        const broken = search(box);
        if (broken > size * 1.15) {
          size = broken;
        } else {
          board.classList.remove('break-anywhere');
        }
      }
    }

    size = Math.floor(size * 2) / 2;
    board.style.fontSize = size + 'px';
    root.style.setProperty('--font-size', size + 'px');
  }

  // ---------------------------------------------------------------------------
  // Viewport / keyboard handling
  // ---------------------------------------------------------------------------
  function updateViewport() {
    const vv = window.visualViewport;
    const width = vv ? vv.width : window.innerWidth;
    const height = vv ? vv.height : window.innerHeight;
    const top = vv ? vv.offsetTop : 0;
    const left = vv ? vv.offsetLeft : 0;

    root.style.setProperty('--vv-width', width + 'px');
    root.style.setProperty('--vv-height', height + 'px');
    root.style.setProperty('--vv-top', top + 'px');
    root.style.setProperty('--vv-left', left + 'px');
    root.style.setProperty('--pad-x', Math.max(16, Math.round(width * 0.06)) + 'px');
    root.style.setProperty('--pad-y', Math.max(12, Math.round(height * 0.06)) + 'px');

    detectKeyboard(height);
    schedule(true);
  }

  function detectKeyboard(height) {
    const orient = currentOrientation();
    if (orient !== orientationKey) {
      // Device rotated: don't treat the transition as a keyboard close.
      orientationKey = orient;
      keyboardOpen = false;
    }

    const vv = window.visualViewport;
    if (vv && Math.abs(vv.scale - 1) > 0.01) return;   // ignore while pinch-zoomed

    // Android (resizes-visual) keeps innerHeight at full height -> good baseline seed.
    const baseline = Math.max(maxViewportHeight[orient], height, window.innerHeight || 0);
    maxViewportHeight[orient] = baseline;

    const wasOpen = keyboardOpen;
    keyboardOpen = height < baseline * KEYBOARD_RATIO;

    // Android's back button / keyboard-hide button hides the keyboard WITHOUT blurring the
    // input. Blur it ourselves so we switch to "display mode" (and double-tap clear is disabled).
    if (wasOpen && !keyboardOpen && isTyping()) {
      input.blur();
    }
  }

  // ---------------------------------------------------------------------------
  // Typing mode
  // ---------------------------------------------------------------------------
  function startTyping() {
    if (isTyping()) return;
    input.focus({ preventScroll: true });
    const end = input.value.length;
    try { input.setSelectionRange(end, end); } catch (_) { /* ignore */ }
  }

  function onFocus() {
    body.classList.add('typing');
    schedule(true);
  }

  function onBlur() {
    body.classList.remove('typing');
    lastTap = null;
    schedule(true);
  }

  function onInput() {
    // Keep caret solid while typing, blink again when idle (like native carets).
    caret.classList.add('solid');
    clearTimeout(solidTimer);
    solidTimer = setTimeout(() => caret.classList.remove('solid'), 600);

    try { localStorage.setItem(STORAGE_KEY, input.value); } catch (_) { /* private mode */ }

    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => { live.textContent = input.value; }, 1000);

    schedule(true);
  }

  function clearText() {
    input.value = '';
    try { input.setSelectionRange(0, 0); } catch (_) { /* ignore */ }
    onInput();

    board.classList.remove('flash');
    void board.offsetWidth;            // restart animation
    board.classList.add('flash');
    if (navigator.vibrate) navigator.vibrate(30);
  }

  // ---------------------------------------------------------------------------
  // Text rotation (long-press on empty space) – independent of the device's rotation lock
  // ---------------------------------------------------------------------------
  function isOnText(x, y) {
    if (input.value.length === 0) return false;
    const range = document.createRange();
    range.selectNodeContents(board);
    // One rect per line fragment (axis-aligned, also correct for 90° steps of rotation).
    for (const r of range.getClientRects()) {
      if (r.width === 0 || r.height === 0) continue;
      if (x >= r.left - TEXT_HIT_MARGIN && x <= r.right + TEXT_HIT_MARGIN &&
          y >= r.top - TEXT_HIT_MARGIN && y <= r.bottom + TEXT_HIT_MARGIN) {
        return true;
      }
    }
    return false;
  }

  function setRotation(deg, animate) {
    rotation = ROTATIONS.includes(deg) ? deg : 0;
    try { localStorage.setItem(ROTATION_KEY, String(rotation)); } catch (_) { /* ignore */ }
    lastFitKey = '';
    fitText();                          // apply synchronously => no frame with wrong size
    if (animate) {
      rotor.classList.remove('turning');
      void rotor.offsetWidth;
      rotor.classList.add('turning');
    }
  }

  function rotateNext() {
    const i = ROTATIONS.indexOf(rotation);
    setRotation(ROTATIONS[(i + 1) % ROTATIONS.length], true);
    lastTap = null;
    if (navigator.vibrate) navigator.vibrate(15);
  }

  function cancelLongPress() {
    clearTimeout(longPressTimer);
    longPressTimer = 0;
  }

  // ---------------------------------------------------------------------------
  // Pointer handling: tap = start typing, double-tap (only while typing) = clear,
  // long-press on empty space = rotate text
  // ---------------------------------------------------------------------------
  stage.addEventListener('pointerdown', (e) => {
    // Remember whether we were ALREADY in typing mode when this tap began.
    pointerDownFocused = isTyping();
    pointerDownX = e.clientX;
    pointerDownY = e.clientY;
    suppressClick = false;

    cancelLongPress();
    if (!e.isPrimary || e.button > 0) return;   // second finger / right button: no long-press
    if (isOnText(e.clientX, e.clientY)) return;
    longPressTimer = setTimeout(() => {
      longPressTimer = 0;
      suppressClick = true;
      rotateNext();
    }, LONG_PRESS_MS);
  });

  stage.addEventListener('pointermove', (e) => {
    if (longPressTimer &&
        Math.hypot(e.clientX - pointerDownX, e.clientY - pointerDownY) > LONG_PRESS_SLOP) {
      cancelLongPress();
    }
  });
  stage.addEventListener('pointerup', cancelLongPress);
  stage.addEventListener('pointercancel', cancelLongPress);
  stage.addEventListener('pointerleave', cancelLongPress);

  // Prevent taps on the stage from stealing focus from the input (keeps keyboard open).
  stage.addEventListener('mousedown', (e) => e.preventDefault());

  stage.addEventListener('click', (e) => {
    if (suppressClick) { suppressClick = false; return; }   // that was a long-press
    if (Math.hypot(e.clientX - pointerDownX, e.clientY - pointerDownY) > TAP_SLOP) return;

    if (!pointerDownFocused) {
      // Display mode: a tap only enters typing mode. It can never clear text.
      lastTap = null;
      startTyping();
      return;
    }

    const now = performance.now();
    if (lastTap &&
        now - lastTap.t <= DOUBLE_TAP_MS &&
        Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) <= TAP_SLOP) {
      lastTap = null;
      clearText();
      return;
    }
    lastTap = { t: now, x: e.clientX, y: e.clientY };

    // Make sure focus is really still on the input (some browsers drop it).
    if (!isTyping()) startTyping();
  });

  // Block browser double-tap zoom, long-press menus and iOS pinch gestures.
  stage.addEventListener('dblclick', (e) => e.preventDefault());
  stage.addEventListener('contextmenu', (e) => e.preventDefault());
  document.addEventListener('gesturestart', (e) => e.preventDefault());

  // ---------------------------------------------------------------------------
  // Input events
  // ---------------------------------------------------------------------------
  input.addEventListener('input', onInput);
  input.addEventListener('focus', onFocus);
  input.addEventListener('blur', onBlur);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') input.blur();     // desktop: leave typing mode
    schedule(false);
  });
  input.addEventListener('keyup', () => schedule(false));
  input.addEventListener('select', () => schedule(false));
  document.addEventListener('selectionchange', () => {
    if (isTyping()) schedule(false);
  });

  // Typing on a hardware keyboard while in display mode starts typing mode.
  document.addEventListener('keydown', (e) => {
    if (isTyping() || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key.length === 1 || e.key === 'Enter' || e.key === 'Backspace') startTyping();
  });

  // ---------------------------------------------------------------------------
  // Viewport events (keyboard, rotation, resize)
  // ---------------------------------------------------------------------------
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', updateViewport);
    window.visualViewport.addEventListener('scroll', updateViewport);
  }
  window.addEventListener('resize', updateViewport);
  window.addEventListener('orientationchange', () => {
    // Some browsers report final dimensions only after the rotation animation.
    updateViewport();
    setTimeout(updateViewport, 150);
    setTimeout(updateViewport, 500);
  });
  if (window.screen && window.screen.orientation) {
    window.screen.orientation.addEventListener('change', updateViewport);
  }
  // Safety net: any size change of the stage triggers a refit.
  if ('ResizeObserver' in window) {
    new ResizeObserver(() => schedule(true)).observe(stage);
  }
  // iOS may scroll the page when focusing an input; keep the document pinned.
  window.addEventListener('scroll', () => {
    if (window.scrollY !== 0 || window.scrollX !== 0) window.scrollTo(0, 0);
  });

  // ---------------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------------
  function clamp(n, min, max) {
    return Math.min(max, Math.max(min, n));
  }

  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) input.value = saved;
    rotation = Number(localStorage.getItem(ROTATION_KEY)) || 0;
    if (!ROTATIONS.includes(rotation)) rotation = 0;
  } catch (_) { /* ignore */ }

  applyInkPadding();
  updateViewport();
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => { applyInkPadding(); schedule(true); });
  }

  // ---------------------------------------------------------------------------
  // Service worker (offline + installable)
  // ---------------------------------------------------------------------------
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch((err) => {
        console.warn('Service worker registration failed:', err);
      });
    });
  }
})();
