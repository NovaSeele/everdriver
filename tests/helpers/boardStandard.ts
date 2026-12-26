// Shared harness for board-standard tests (S1–S5): deterministic PRNG, protocol decoded-length table,
// mock transport reply hooks, full edit+restore sessions, and quick auto-on checks.
import { afterEach, beforeEach, vi } from 'vitest';
import { GenericMockTransport } from '../../src/protocol';
import type { GenericMockName } from '../../src/protocol';
import type { GenericMockQuirks } from '../../src/protocol/mockGeneric';
import type { WriteKind } from '../../src/protocol/genericWrite';
import { useDeviceStore } from '../../src/stores/device';
import { ALL_WRITE_KINDS, useMkbwStore } from '../../src/stores/mkbw';
import type { MkbwSessionStop, MkbwStopRecord } from '../../src/stores/mkbw';
import { usePerformanceStore } from '../../src/stores/performance';
import { useKeymapStore } from '../../src/stores/keymap';
import { useLightingStore } from '../../src/stores/lighting';
import { useSettingsStore } from '../../src/stores/settings';
import { useSyncStore } from '../../src/stores/sync';
import { setLocale } from '../../src/i18n/locale';
import { installLocks, removeLocks } from '../fake-locks';
import { createPiniaTracker, fakeProfilePollInterval } from './stopProfilePoll';

export type Mut = (req: number[], res: Uint8Array | null) => Uint8Array | null;

type HandleFn = (req: number[]) => Uint8Array | null;
type ExchangeFn = (frame: Uint8Array, timeoutMs?: number) => Promise<Uint8Array>;

const mockProto = GenericMockTransport.prototype as unknown as {
  handleGeneric: HandleFn;
  exchange: ExchangeFn;
};
const originalHandleGeneric = mockProto.handleGeneric;
const originalExchange = mockProto.exchange;

const tracker = createPiniaTracker();
const areaSizes = new Map<number, number>();
let activeHook: Mut | null = null;

/** Deterministic LCG returning one byte (0–255) per call. */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s >>> 24;
  };
}

/** Formats bytes as lowercase space-separated 2-digit hex. */
export function hex(bytes: ArrayLike<number>): string {
  return Array.from(bytes, (x) => (x & 0xff).toString(16).padStart(2, '0')).join(' ');
}

/** Writes an unsigned 16-bit little-endian integer into `buf` at `offset`. */
export function w16(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
}

const ADV_LEN: Readonly<Record<number, number>> = {
  0: 5, 1: 21, 2: 17, 3: 11, 4: 9, 5: 11, 6: 14, 7: 13,
};

/**
 * First byte the app does not decode in the 64-byte reply to `req`
 * (64 means the app decodes the whole reply or this command is not judged here).
 */
export function decodedLength(
  req: readonly number[],
  res: Uint8Array,
  areas: ReadonlyMap<number, number>,
): number {
  const [f, op, a, b] = req;
  if (f === 1) return op === 1 ? 6 : op === 2 ? 45 : op === 3 ? 6 : 64;
  if (f === 2) {
    if (op === 3) return a === 0 || a === 1 ? 4 : a === 3 ? 36 : 64;
    if (op === 4) return a === 1 ? 4 : 64;
    if (op === 5) return a === 0 ? 4 + res[3] : a === 1 ? 4 : 64;
    if (op === 7) return res[3] === 0 ? 4 : 64;
    if (op === 8) return 4 + 4 * Math.min(15, res[3]);
    if (op === 0x0c) return 4;
    if (op === 0x0d) return a === 1 ? 5 : 64;
    if (op === 0x0e) return 6;
    if (op === 0x10) return a === 1 ? 4 : 64;
    return 64;
  }
  if (f === 3) return op === 1 || op === 6 ? 4 + 21 * 2 : op === 5 ? 63 : 64;
  if (f === 4) return op === 1 ? 27 : 64;
  if (f === 5) {
    if (op === 1) return b === 0 ? 10 : 36;
    if (op === 3) return 4 + 4 * Math.max(0, Math.min(15, (areas.get(a) ?? 0) - b * 15));
    return 64;
  }
  if (f === 6) return op === 1 ? (ADV_LEN[res[4]] ?? 64) : 64;
  return 64;
}

/** Replaces the active mock reply hook (cleared automatically after each test). */
export function setHook(mut: Mut | null): void {
  activeHook = mut;
}

/** Disconnects every Pinia device store created since the last cleanup. */
export async function disconnectAll(): Promise<void> {
  await tracker.disconnectAll();
}

function patchMock(): void {
  mockProto.handleGeneric = function (this: unknown, req: number[]): Uint8Array | null {
    const res = originalHandleGeneric.call(this as never, req);
    if (res && req[0] === 2 && req[1] === 8) {
      for (let i = 0; i < Math.min(15, res[3]); i++) {
        const o = 4 + i * 4;
        areaSizes.set(res[o], res[o + 2] === 1 ? res[o + 3] : res[o + 2] * 21);
      }
    }
    return activeHook ? activeHook(req, res) : res;
  };
  // Avoid 1500 ms wall-clock sleeps when a test intentionally simulates a silent read.
  mockProto.exchange = function (this: unknown, frame: Uint8Array, _timeoutMs?: number): Promise<Uint8Array> {
    return originalExchange.call(this as never, frame, 0);
  };
}

function unpatchMock(): void {
  mockProto.handleGeneric = originalHandleGeneric;
  mockProto.exchange = originalExchange;
}

/** Installs per-test locks, fake profile-poll timers, English locale, and mock patches; restores all in afterEach. */
export function setupBoardStandard(): void {
  beforeEach(() => {
    installLocks();
    fakeProfilePollInterval();
    setLocale('en');
    patchMock();
  });

  afterEach(async () => {
    activeHook = null;
    try {
      await tracker.disconnectAll();
    } finally {
      unpatchMock();
      removeLocks();
      vi.useRealTimers();
      localStorage.clear();
    }
  });
}

/** Fills every byte the app does not decode in each reply using `fill`. */
export function tailWith(fill: () => number): Mut {
  return (req, res) => {
    if (!res) return res;
    for (let i = decodedLength(req, res, areaSizes); i < 64; i++) res[i] = fill();
    return res;
  };
}

/**
 * Mutates replies matching `match` (`< 0` acts as wildcard) until a matching write to that command is sent.
 * Stateful (`written` flag): construct a fresh mutator for each run or board.
 */
export function on(match: readonly number[], change: (res: Uint8Array) => void): Mut {
  let written = false;
  const writeOp =
    match[0] === 3 && match[1] === 1 ? 4
      : match[0] === 5 && match[1] === 3 ? 4
        : match[0] >= 3 ? 2
          : -1;
  const writeMatch = writeOp >= 0 ? match.map((b, i) => (i === 1 ? writeOp : b)) : null;

  return (req, res) => {
    if (writeMatch && writeMatch.every((b, i) => b < 0 || req[i] === b)) written = true;
    if (match[0] === 2 && match[1] === 3 && match[2] === 3 && req[0] === 2 && req[1] === 3 && req[2] === 4) written = true;
    if (match[0] === 2 && match[1] === 0x0d && req[0] === 2 && req[1] === 0x0d && req[2] === 0) written = true;
    if (match[0] === 2 && match[1] === 3 && match[2] === 1 && req[0] === 2 && req[1] === 3 && req[2] === 2) written = true;
    if (res && !written && match.every((b, i) => b < 0 || req[i] === b)) change(res);
    return res;
  };
}

/** Drops replies matching `match` (`< 0` acts as wildcard), causing a transport timeout. */
export function silent(match: readonly number[]): Mut {
  return (req, res) => (match.every((b, i) => b < 0 || req[i] === b) ? null : res);
}

/** Waits for connect-triggered auto-on and facts read to settle without unnecessary wall-clock sleeps. */
async function waitForAutoOn(d: ReturnType<typeof useDeviceStore>, w: ReturnType<typeof useMkbwStore>): Promise<void> {
  if (!d.connected) return;
  for (let i = 0; i < 60; i++) {
    await Promise.resolve();
    await w.waitForFactsRead();
    if (!d.connected || w.writesActive || w.factsReadError !== null || !w.allGlobalChecksPass) return;
    if (w.factsReadDone && !w.backupReading) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

export interface SessionSnapshot {
  keys: unknown;
  p: unknown;
  k: unknown;
  b: unknown;
  pal: unknown;
  m: unknown;
  s: unknown;
  n: unknown;
  a: unknown;
  step: unknown;
}

export interface SessionEnd {
  steps: string[];
  errs: string[];
  edited: boolean;
  restored: boolean;
  msg: string;
  back: boolean;
  stop: MkbwSessionStop | MkbwStopRecord | null;
  journal: number;
  sync: string;
}

export interface Seen {
  connected: boolean;
  on: boolean;
  reason: string | null;
  features: string[];
  off: WriteKind[];
  state: string;
  beforeNorm: SessionSnapshot | null;
  afterNorm: SessionSnapshot | null;
  frames: string[];
  end: SessionEnd | null;
}

export interface SessionOptions {
  /** Optional new profile name applied during the edit phase when `profileName` is writable. */
  renameTo?: string;
}

// RGB of a record without its own colour moves by itself: only its flag is the state.
function normalizeSnapshot(json: string): SessionSnapshot {
  return JSON.parse(json, (_k, v: unknown) => (
    v && typeof v === 'object' && 'custom' in v && (v as { custom: unknown }).custom === false
      ? { custom: false }
      : v
  )) as SessionSnapshot;
}

/**
 * Connects a generic mock, waits for auto-on, loads every page store, runs all enabled edits,
 * restores from baseline, reloads, and returns the observed state, frames, and restore summary.
 */
export async function session(
  name: GenericMockName,
  quirks: GenericMockQuirks = {},
  opts: SessionOptions = {},
): Promise<Seen> {
  localStorage.clear();
  areaSizes.clear();
  tracker.freshPinia();

  const d = useDeviceStore();
  const w = useMkbwStore();
  await d.connectGenericMock(name, { latencyMs: 0, quirks });
  await waitForAutoOn(d, w);

  const features = ALL_WRITE_KINDS.map((k) => `${k}:${w.featureChecks[k].ok ? 'ok' : w.featureChecks[k].reason}`);
  const off = ALL_WRITE_KINDS.filter((k) => !w.featureChecks[k].ok);
  const reason = !d.connected
    ? (d.error ?? w.factsReadError ?? w.refusalReason())
    : (w.factsReadError ?? (w.writesActive ? null : w.refusalReason()));
  const out: Seen = {
    connected: d.connected,
    on: w.writesActive,
    reason,
    features,
    off,
    state: '',
    beforeNorm: null,
    afterNorm: null,
    frames: [],
    end: null,
  };

  const mock = d.transport as GenericMockTransport | null;
  if (!d.connected || !mock) return out;

  const perf = usePerformanceStore();
  const km = useKeymapStore();
  const lt = useLightingStore();
  const st = useSettingsStore();
  const sync = useSyncStore();

  await st.load();
  await perf.load(true);
  await km.load(true);
  await lt.load(true);

  const snap = (): string => JSON.stringify({
    keys: d.keys,
    p: perf.values,
    k: km.values,
    b: lt.area0Base,
    pal: lt.area0Palette,
    m: lt.area0Matrix,
    s: st.rgbSleep,
    n: d.profileNames,
    a: d.activeProfile,
    step: d.rtPrecision,
  });
  out.state = snap();
  out.beforeNorm = normalizeSnapshot(out.state);
  if (!w.writesActive) return out;

  const from = mock.frameLog.length;
  const steps: [string, () => unknown][] = [];
  const first = d.keys[0];
  const other = d.keys[1];
  const last = d.keys[d.keys.length - 1];
  const can = (k: WriteKind): boolean => w.featureChecks[k].ok;

  if (can('perf')) steps.push(['perf', () => perf.apply([first.id, last.id], () => ({ normalPress: 1.3 }), 'x')]);
  if (can('keymap')) steps.push(['keymap', () => km.applyKeycode([other.id], km.values[0][first.id])]);
  if (can('lightBase')) {
    steps.push(['lightBase', () => lt.applyBase(0, { brightness: lt.area0Base!.brightness === 40 ? 50 : 40 }, 'x')]);
  }
  if (can('palette')) steps.push(['palette', () => lt.applyPaletteColor(0, 1, { r: 9, g: 8, b: 7 }, 'x')]);
  if (can('ledPage')) steps.push(['ledPage', () => lt.applyKeyColors([first.id, last.id], { r: 200, g: 3, b: 4 }, 'x')]);
  if (can('rgbSleep')) steps.push(['rgbSleep', () => st.setRgbSleep(st.rgbSleep === 5 ? 10 : 5)]);
  if (opts.renameTo !== undefined && can('profileName')) {
    steps.push(['profileName', () => d.renameProfile(d.activeProfile, opts.renameTo!)]);
  }

  const errs: string[] = [];
  for (const [what, run] of steps) {
    try {
      await run();
      await sync.flush();
    } catch (e) {
      errs.push(`${what}: ${(e as Error).message}`);
    }
  }
  const edited = snap() !== out.state;
  const res = await w.restoreFromBaseline(d.activeProfile).catch((e: Error) => ({ ok: false, message: e.message }));
  await st.load();
  await perf.load(true);
  await km.load(true);
  await lt.load(true);

  const afterJson = snap();
  out.afterNorm = normalizeSnapshot(afterJson);
  out.frames = mock.frameLog.slice(from).map((f) => hex(f.req));
  out.end = {
    steps: steps.map((s) => s[0]),
    errs,
    edited,
    restored: res.ok,
    msg: res.message,
    back: JSON.stringify(out.afterNorm) === JSON.stringify(out.beforeNorm),
    stop: w.sessionStop ?? w.boardStop ?? null,
    journal: w.journal.length,
    sync: sync.state,
  };
  return out;
}

export interface QuickResult {
  on: boolean;
  reason: string | null;
  off: WriteKind[];
  thrown: string | null;
}

/** Fast connect + auto-on check (no edits or restore); disconnects cleanly before returning. */
export async function quick(name: GenericMockName, mut: Mut): Promise<QuickResult> {
  activeHook = mut;
  localStorage.clear();
  areaSizes.clear();
  tracker.freshPinia();

  const d = useDeviceStore();
  const w = useMkbwStore();
  try {
    await d.connectGenericMock(name, { latencyMs: 0 });
    await waitForAutoOn(d, w);
    const off = ALL_WRITE_KINDS.filter((k) => !w.featureChecks[k].ok);
    const reason = !d.connected
      ? (d.error ?? w.factsReadError ?? w.refusalReason())
      : (w.factsReadError ?? (w.writesActive ? null : w.refusalReason()));
    return { on: w.writesActive, reason, off, thrown: null };
  } catch (e) {
    return { on: false, reason: null, off: [], thrown: (e as Error).message };
  } finally {
    await tracker.disconnectAll();
  }
}
