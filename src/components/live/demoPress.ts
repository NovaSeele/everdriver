// Demo mode only: PC-keyboard presses drive MockTransport / GenericMockTransport.simulatePress with smooth travel
// curves, so the live travel and calibration pages are usable without hardware.
import { PHYSICAL_KEYS } from '../../protocol';
import { FW_AXIS } from '../../protocol/switches';

export interface DemoPressTransport {
  simulatePress(keyId: number, travelMm: number): void;
  setTravelTicker(fn: ((now: number) => void) | null): void;
}

export function isDemoPressTransport(t: unknown): t is DemoPressTransport {
  return typeof t === 'object' && t !== null
    && typeof (t as Partial<DemoPressTransport>).simulatePress === 'function'
    && typeof (t as Partial<DemoPressTransport>).setTravelTicker === 'function';
}

export interface DemoPressOptions {
  spareControls?: boolean;
  /** Resolve a KeyboardEvent.code to a PhysicalKey.id (generic boards: layer-0 keycode match). Default: AE64 layout. */
  keyForCode?: (code: string) => number | undefined;
  /** Target bottom travel (mm) for a key id. Default: AE64 BOTTOM_MM (3.31 mm). */
  bottomMm?: (id: number) => number;
}

/** KeyboardEvent.code for each physical key, in PHYSICAL_KEYS order (null = no PC equivalent, e.g. Fn). */
const CODES: (string | null)[] = [
  'Escape', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9', 'Digit0', 'Minus', 'Equal', 'Backspace',
  'Tab', 'KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyU', 'KeyI', 'KeyO', 'KeyP', 'BracketLeft', 'BracketRight', 'Backslash',
  'CapsLock', 'KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ', 'KeyK', 'KeyL', 'Semicolon', 'Quote', 'Enter',
  'ShiftLeft', 'KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB', 'KeyN', 'KeyM', 'Comma', 'Period', 'Slash', 'ShiftRight', 'ArrowUp', 'Delete',
  'ControlLeft', 'MetaLeft', 'AltLeft', 'Space', 'AltRight', null, 'ArrowLeft', 'ArrowDown', 'ArrowRight',
];

const BY_CODE = new Map<string, number>();
CODES.forEach((code, id) => { if (code) BY_CODE.set(code, PHYSICAL_KEYS[id].id); });

/** PhysicalKey.id for a KeyboardEvent.code, if the AE64 has that key. */
export function keyIdForCode(code: string): number | undefined {
  return BY_CODE.get(code);
}

/** Standard USB HID Keyboard/Keypad (page 0x07) usage for a KeyboardEvent.code (CAL-ALL A3). */
const CODE_USAGE = new Map<string, number>([
  // Letters A–Z (0x04–0x1D)
  ...Array.from({ length: 26 }, (_, i): [string, number] => [`Key${String.fromCharCode(65 + i)}`, 0x04 + i]),
  // Digits 1–9, 0 (0x1E–0x27)
  ...Array.from({ length: 9 }, (_, i): [string, number] => [`Digit${i + 1}`, 0x1e + i]),
  ['Digit0', 0x27],
  // Core & punctuation (0x28–0x39, 0x64)
  ['Enter', 0x28],
  ['Escape', 0x29],
  ['Backspace', 0x2a],
  ['Tab', 0x2b],
  ['Space', 0x2c],
  ['Minus', 0x2d],
  ['Equal', 0x2e],
  ['BracketLeft', 0x2f],
  ['BracketRight', 0x30],
  ['Backslash', 0x31],
  ['IntlHash', 0x32],
  ['Semicolon', 0x33],
  ['Quote', 0x34],
  ['Backquote', 0x35],
  ['Comma', 0x36],
  ['Period', 0x37],
  ['Slash', 0x38],
  ['CapsLock', 0x39],
  ['IntlBackslash', 0x64],
  // Function keys F1–F12 (0x3A–0x45)
  ...Array.from({ length: 12 }, (_, i): [string, number] => [`F${i + 1}`, 0x3a + i]),
  // Navigation block & arrows (0x46–0x52, 0x65)
  ['PrintScreen', 0x46],
  ['ScrollLock', 0x47],
  ['Pause', 0x48],
  ['Insert', 0x49],
  ['Home', 0x4a],
  ['PageUp', 0x4b],
  ['Delete', 0x4c],
  ['End', 0x4d],
  ['PageDown', 0x4e],
  ['ArrowRight', 0x4f],
  ['ArrowLeft', 0x50],
  ['ArrowDown', 0x51],
  ['ArrowUp', 0x52],
  ['ContextMenu', 0x65],
  // Numpad (0x53–0x63)
  ['NumLock', 0x53],
  ['NumpadDivide', 0x54],
  ['NumpadMultiply', 0x55],
  ['NumpadSubtract', 0x56],
  ['NumpadAdd', 0x57],
  ['NumpadEnter', 0x58],
  ...Array.from({ length: 9 }, (_, i): [string, number] => [`Numpad${i + 1}`, 0x59 + i]),
  ['Numpad0', 0x62],
  ['NumpadDecimal', 0x63],
  // Modifiers (0xE0–0xE7)
  ['ControlLeft', 0xe0],
  ['ShiftLeft', 0xe1],
  ['AltLeft', 0xe2],
  ['MetaLeft', 0xe3],
  ['ControlRight', 0xe4],
  ['ShiftRight', 0xe5],
  ['AltRight', 0xe6],
  ['MetaRight', 0xe7],
]);

/** USB HID usage (page 0x07) for a KeyboardEvent.code, or undefined when unmapped. */
export function hidUsageForCode(code: string): number | undefined {
  return CODE_USAGE.get(code);
}

/** Lowest PhysicalKey.id whose layer-0 keycode equals the HID usage of `code`, or undefined when none matches. */
export function keyIdForLayer0(code: string, keys: readonly { id: number }[], layer0: readonly number[]): number | undefined {
  const usage = CODE_USAGE.get(code);
  if (usage === undefined) return undefined;
  let best: number | undefined;
  for (const k of keys) {
    if (layer0[k.id] === usage && (best === undefined || k.id < best)) best = k.id;
  }
  return best;
}

/** Fallback bottom travel (mm) when a generic key's own range is not loaded yet: mock clamps it to its maximum. */
const GENERIC_FALLBACK_BOTTOM_MM = FW_AXIS.rangeMax / 1000;

/** Demo press options for a generic mock: matches layer-0 keycodes and presses to each key's own travel range. */
export function genericDemoPressOptions(
  device: { keys: readonly { id: number }[]; layer0: readonly number[]; activeProfile: number },
  perf: { loadedProfile: number | null; values: Record<number, { axisRangeMax?: number } | undefined> },
  extra: Pick<DemoPressOptions, 'spareControls'> = {},
): DemoPressOptions {
  return {
    ...extra,
    keyForCode: (code) => keyIdForLayer0(code, device.keys, device.layer0),
    bottomMm: (id) => {
      const rangeUm = perf.loadedProfile === device.activeProfile ? perf.values[id]?.axisRangeMax : undefined;
      return rangeUm && rangeUm > 0 ? rangeUm / 1000 : GENERIC_FALLBACK_BOTTOM_MM;
    },
  };
}

/** Keys a focused radio group (Auto/Pinned) moves its selection with. */
const NAV_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);
/** A focused control (the Gamepad page's `spareControls`): its keys are its own. */
const CONTROL = 'button, input, select, textarea, [role="button"], [role="slider"], [role="radio"], [role="tab"], [role="switch"], [role="checkbox"]';
/** Keys the focused travel graph uses to pan. */
const GRAPH_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape']);

const DOWN_MS = 300;
const BOTTOM_HOLD_MS = 60;
const UP_MS = 320;
const MAX_QUEUED = 2;
const BOTTOM_MM = 3.31;

/** One simulated stroke per tap: down, hold at the bottom while held (at least BOTTOM_HOLD_MS), up. */
interface Anim {
  phase: 'down' | 'bottom' | 'up'; start: number; mm: number;
  /** Target bottom travel (mm) of this stroke. */
  bottom: number;
  /** The PC key of the running stroke is still held. */
  held: boolean;
  /** Taps waiting for this key to be back at 0 mm; each flag is whether its PC key is still held. */
  queue: boolean[];
  /** The last keydown was dropped (queue full): its keyup must not release anything. */
  ignoreUp: boolean;
}

/**
 * Listens to window key events while attached. Every tap is one full stroke (300 ms down, 60 ms at the bottom or
 * until keyup, 320 ms up); taps arriving while the key still moves are queued (at most 2) and run one after another.
 *
 * `spareControls` (the Gamepad page, WX6): no key whose target is a control (a button, an input, a slider, a radio, a tab…)
 * drives the demo, so its tiles and curve handles keep their arrow keys while the page reads travel.
 */
export function attachDemoPress(mock: DemoPressTransport, opts: DemoPressOptions = {}): () => void {
  const resolveKey = opts.keyForCode ?? keyIdForCode;
  const resolveBottom = opts.bottomMm ?? (() => BOTTOM_MM);
  const anims = new Map<number, Anim>();
  const activeCodeToId = new Map<string, number>();
  let raf = 0;

  // Position (0…1) against time (0…1): velocity ramps linearly up over the first RAMP_K, stays constant, ramps down over the
  // last RAMP_K. The two ramps cover 12% of the distance each, so the middle reads evenly (actuation lands where it is set).
  const RAMP_K = 0.24 / 1.24;
  const V_MAX = 1.24;
  const ease = (k: number) => (k < RAMP_K ? V_MAX * k * k / (2 * RAMP_K)
    : k > 1 - RAMP_K ? 1 - V_MAX * (1 - k) * (1 - k) / (2 * RAMP_K)
      : 0.12 + V_MAX * (k - RAMP_K));

  let last = 0;

  /** Advances every stroke to `now`. Idempotent for the same `now`; an older `now` is ignored. */
  function advance(now: number) {
    if (now <= last) return;
    last = now;
    for (const [id, a] of anims) {
      if (a.phase === 'bottom' && !a.held && now - a.start >= BOTTOM_HOLD_MS) { a.phase = 'up'; a.start = now; }
      if (a.phase === 'down') {
        const k = Math.min(1, (now - a.start) / DOWN_MS);
        a.mm = k >= 1 ? a.bottom : a.bottom * ease(k);
        if (k >= 1) { a.phase = 'bottom'; a.start = now; }
      } else if (a.phase === 'up') {
        const k = Math.min(1, (now - a.start) / UP_MS);
        a.mm = k >= 1 ? 0 : a.bottom * (1 - ease(k));
      }
      mock.simulatePress(id, a.mm);
      if (a.phase === 'up' && a.mm === 0) {
        const next = a.queue.shift();
        if (next === undefined) anims.delete(id);
        else { a.phase = 'down'; a.start = now; a.bottom = resolveBottom(id); a.held = next; }
      }
    }
  }

  function frame(now: number) {
    raf = 0;
    advance(now);
    if (anims.size) raf = requestAnimationFrame(frame);
  }

  function tap(id: number) {
    const a = anims.get(id);
    if (!a) {
      anims.set(id, { phase: 'down', start: performance.now(), mm: 0, bottom: resolveBottom(id), held: true, queue: [], ignoreUp: false });
      if (!raf) raf = requestAnimationFrame(frame);
    } else if (a.queue.length < MAX_QUEUED) {
      a.queue.push(true);
      a.ignoreUp = false;
    } else {
      a.ignoreUp = true;
    }
  }

  function release(id: number) {
    const a = anims.get(id);
    if (!a) return;
    if (a.ignoreUp) a.ignoreUp = false;
    else if (a.queue.length) a.queue[a.queue.length - 1] = false;
    else a.held = false;
  }

  function typing(e: KeyboardEvent): boolean {
    const el = e.target as HTMLElement | null;
    // A focused tab keeps its arrow keys (the AE64 has arrows too, so they would otherwise drive the demo).
    return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable || !!el.closest('[role="dialog"], [role="tablist"]'));
  }

  function onDown(e: KeyboardEvent) {
    const id = resolveKey(e.code);
    if (id === undefined) return;
    const el = e.target as HTMLElement | null;
    const inTest = !!el?.closest?.('[data-keytest]');
    if (!inTest && typing(e)) return;
    if (opts.spareControls && el?.closest?.(CONTROL)) return;
    // The focused travel graph pans with these keys (←/→/Esc are AE64 keys too); letters still simulate.
    if (GRAPH_KEYS.has(e.code) && el?.closest?.('canvas.graph')) return;
    // Tab on a focused control moves focus (the AE64 has a Tab key too); only Tab on the bare page simulates.
    if (!inTest && e.code === 'Tab' && el && el !== document.body && el !== document.documentElement) return;
    // Space/Enter on a focused control operates it (button, switch, radio…), as on real hardware; don't swallow it.
    if (!inTest && (e.code === 'Space' || e.code === 'Enter' || e.code === 'NumpadEnter') && el?.matches?.('button, [role="button"], [role="switch"], [role="radio"], [role="tab"], select')) return;
    // Enter on a focused link follows it, as on real hardware (DESIGN L §11.1); Space on a link is still simulated.
    if (!inTest && (e.code === 'Enter' || e.code === 'NumpadEnter') && el?.matches?.('a[href]')) return;
    // Arrows and Home/End move a radio group (Auto/Pinned); don't swallow them either.
    if (!inTest && NAV_KEYS.has(e.code) && el?.closest?.('[role="radiogroup"]')) return;
    // Leave shortcuts (Ctrl+Z…) alone: modifiers only count when pressed on their own.
    if ((e.ctrlKey && e.code !== 'ControlLeft' && e.code !== 'ControlRight') || (e.metaKey && e.code !== 'MetaLeft' && e.code !== 'MetaRight')) return;
    if (!inTest) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (!e.repeat) {
      activeCodeToId.set(e.code, id);
      tap(id);
    }
  }

  function onUp(e: KeyboardEvent) {
    const id = activeCodeToId.get(e.code) ?? resolveKey(e.code);
    activeCodeToId.delete(e.code);
    if (id === undefined || !anims.has(id)) return;
    const el = e.target as HTMLElement | null;
    const inTest = !!el?.closest?.('[data-keytest]');
    if (!inTest) {
      e.preventDefault();
      e.stopPropagation();
    }
    release(id);
  }

  function releaseAll() {
    activeCodeToId.clear();
    for (const a of anims.values()) { a.held = false; a.queue.length = 0; a.ignoreUp = false; }
  }

  mock.setTravelTicker(advance);
  window.addEventListener('keydown', onDown, true);
  window.addEventListener('keyup', onUp, true);
  window.addEventListener('blur', releaseAll);
  return () => {
    window.removeEventListener('keydown', onDown, true);
    window.removeEventListener('keyup', onUp, true);
    window.removeEventListener('blur', releaseAll);
    mock.setTravelTicker(null);
    cancelAnimationFrame(raf);
    activeCodeToId.clear();
    for (const id of anims.keys()) mock.simulatePress(id, 0);
    anims.clear();
  };
}
