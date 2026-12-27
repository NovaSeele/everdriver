// CAL-ALL review test gaps G-CAL-1..G-CAL-7 (mutants K8, K18, K28, D10, V2, F3, M2).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { Router } from 'vue-router';
import { GenericMockTransport, createGenericMock } from '../src/protocol';
import type { Performance, PhysicalKey } from '../src/protocol';
import type { GenericMockName, GenericMockQuirks } from '../src/protocol/mockGeneric';
import CalibrationView from '../src/components/calibration/CalibrationView.vue';
import { useToast } from '../src/components/ui/toast';
import { installPerfTabGuard, routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { useCalibrationStore } from '../src/stores/calibration';
import { usePerformanceStore } from '../src/stores/performance';
import { useMkbwStore } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import type { BatchOutcome, SyncJob } from '../src/stores/sync';
import {
  calibrationFlagKey, clearCalibrationFlag, readCalibrationFlag, writeCalibrationFlag,
} from '../src/data/calibrationFlag';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { installLocks, removeLocks } from './fake-locks';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import type { Mut } from './helpers/boardStandard';

type HandleFn = (req: number[]) => Uint8Array | null;
type ExchangeFn = (frame: Uint8Array, timeoutMs?: number) => Promise<Uint8Array>;
type ExchangeGate = (frame: Uint8Array) => Promise<void> | void;

const mockProto = GenericMockTransport.prototype as unknown as {
  handleGeneric: HandleFn;
  exchange: ExchangeFn;
};
const originalHandleGeneric = mockProto.handleGeneric;
const originalExchange = mockProto.exchange;

const tracker = createPiniaTracker();
const mounted: VueWrapper[] = [];
let activeMut: Mut | null = null;
let beforeExchange: ExchangeGate | null = null;

function patchMock(): void {
  mockProto.handleGeneric = function (this: unknown, req: number[]): Uint8Array | null {
    const res = originalHandleGeneric.call(this as never, req);
    return activeMut ? activeMut(req, res) : res;
  };
  mockProto.exchange = async function (this: unknown, frame: Uint8Array, _timeoutMs?: number): Promise<Uint8Array> {
    if (beforeExchange) await beforeExchange(frame);
    return originalExchange.call(this as never, frame, 0);
  };
}

function unpatchMock(): void {
  mockProto.handleGeneric = originalHandleGeneric;
  mockProto.exchange = originalExchange;
}

const clearToasts = () => {
  const toast = useToast();
  for (const x of [...toast.items.value]) toast.dismiss(x.id);
};

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('until() timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
};

function makeRouter(): Router {
  const r = createRouter({ history: createMemoryHistory(), routes });
  installPerfTabGuard(r);
  return r;
}

async function adopt(mock: GenericMockTransport) {
  const pinia = tracker.freshPinia();
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await (device as unknown as { adoptFromFirmware(t: GenericMockTransport, isDemo: boolean): Promise<void> }).adoptFromFirmware(mock, true);
  return {
    pinia,
    device,
    mkbw,
    mock,
    cal: useCalibrationStore(),
    perf: usePerformanceStore(),
    sync: useSyncStore(),
  };
}

async function connectGeneric(name: GenericMockName = 'g60', quirks?: GenericMockQuirks) {
  const mock = createGenericMock(name, { latencyMs: 0, quirks });
  const stores = await adopt(mock);
  await waitForAutoWrites(stores.mkbw);
  return stores;
}

async function connectUncalibrated(name: 'g60' | 'g75' = 'g60', quirks?: GenericMockQuirks) {
  const seed = createGenericMock(name, { latencyMs: 0, quirks: { calResets: true } });
  await seed.getDeviceInfo();
  await seed.getProtocolVersion();
  seed.setSupport('generic');
  seed.grantGenericWrites(['perf']);
  await seed.startCalibration();
  await seed.stopCalibration();
  const mock = seed.reconnect({ latencyMs: 0, quirks });
  const stores = await adopt(mock);
  await waitForAutoWrites(stores.mkbw);
  return stores;
}

async function seedLeftOverCalibration(name: 'g60' | 'g75' = 'g60', reconnectQuirks?: GenericMockQuirks) {
  const seed = createGenericMock(name, { latencyMs: 0 });
  const info = await seed.getDeviceInfo();
  await seed.getProtocolVersion();
  seed.setSupport('generic');
  seed.grantGenericWrites(['perf']);
  await seed.startCalibration();
  const flagKey = calibrationFlagKey('generic', info, seed.identity)!;
  writeCalibrationFlag(flagKey);
  return {
    flagKey,
    mock: seed.reconnect({ latencyMs: 0, quirks: reconnectQuirks }),
  };
}

function makePerfJob(
  key: PhysicalKey,
  before: Performance,
  nextPress: number,
  onDrop?: (reason: string) => void,
): SyncJob {
  const target: Performance = { ...before, normalPress: nextPress };
  return {
    key: `direct:perf:0:${key.id}`,
    kind: 'perf',
    group: 1,
    profile: 0,
    label: 'direct-perf',
    targets: [{ target: `perf:${key.row},${key.col}`, before }],
    write: async (t) => { await t.setPerformance(key, target); },
    verify: async (t) => Math.abs((await t.getPerformance(key)).normalPress - nextPress) < 0.01,
    onDrop,
  };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  clearToasts();
  installLocks();
  fakeProfilePollInterval();
  setLocale('vi');
  patchMock();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: (e: unknown[]) => void) {}
    observe() { this.cb([{ contentRect: { width: 1000 } }]); }
    unobserve() {}
    disconnect() {}
  });
});

afterEach(async () => {
  activeMut = null;
  beforeExchange = null;
  while (mounted.length) mounted.pop()!.unmount();
  try {
    await tracker.disconnectAll();
    await flushPromises();
  } finally {
    unpatchMock();
    removeLocks();
    clearToasts();
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
  }
});

// ------------------------------------------------------------------ G-CAL-1 (mutant K8)

describe('G-CAL-1: lastSaved leaves out keys showing status 0 in post-stop read', () => {
  it('excludes a key that reported status 2 in session but 0 after stop, and keeps its recalKeys entry', async () => {
    const { device, mock, cal, perf } = await connectUncalibrated('g60');
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    perf.addRecal([k0.id, k1.id]);

    await cal.start();
    mock.simulatePress(k0.id, 3.5);
    mock.simulatePress(k1.id, 3.5);
    await until(() => cal.frame.status[k0.id] === 2 && cal.frame.status[k1.id] === 2);

    // After 02 06 01, the post-stop calibration matrix reports k1 as status 0 (not calibrated).
    let sawStop = false;
    activeMut = (req, res) => {
      if (req[0] === 0x02 && req[1] === 0x06 && req[2] === 0x01) {
        sawStop = true;
        return res;
      }
      if (sawStop && req[0] === 0x04 && req[1] === 0x03 && req[2] === 2 && req[3] === k1.row && res) {
        const out = new Uint8Array(res);
        out[4 + k1.col * 2] = 0;
        out[5 + k1.col * 2] = 0;
        return out;
      }
      return res;
    };

    expect(await cal.finish()).toBe(true);
    expect(cal.phase).toBe('idle');
    expect(cal.lastSaved).toEqual([k0.id]);
    expect(perf.recalKeys).toEqual([k1.id]);
    expect(cal.frame.status[k0.id]).toBe(1);
    expect(cal.frame.status[k1.id]).toBe(0);
  });
});

// ------------------------------------------------------------------ G-CAL-2 (mutant K18)

describe('G-CAL-2: start refused inside request() after flag write cleans up flag and leaves Start usable', () => {
  it('clears calibration flag, sends no 02 06 01, keeps stopFailed false, and allows a later start', async () => {
    const { device, mkbw, mock, cal } = await connectGeneric('g60');

    // Hold an earlier request so 02 06 00 waits in mock's queue after writeCalibrationFlag() runs.
    let holding = false;
    let releaseHold!: () => void;
    beforeExchange = (frame) => {
      if (!holding && frame[0] === 0x02 && frame[1] === 0x03 && frame[2] === 0x01) {
        holding = true;
        return new Promise<void>((r) => { releaseHold = r; });
      }
      return undefined;
    };

    const heldReq = mock.getActiveProfile();
    await until(() => holding);

    const from = mock.frameLog.length;
    const startP = cal.start();
    // Wait until start() has written the W-12 flag and queued 02 06 00 behind heldReq.
    await until(() => readCalibrationFlag() !== null);

    // End the grant while 02 06 00 sits in the transport queue, then let the queue advance.
    mock.endGenericWrites();
    expect(mock.hasGenericGrant).toBe(false);
    releaseHold();
    await Promise.all([heldReq, startP]);
    beforeExchange = null;

    expect(readCalibrationFlag()).toBeNull();
    expect(cal.stopFailed).toBe(false);
    expect(cal.phase).toBe('idle');
    expect(device.calibrationLocked()).toBe(false);

    const out = mock.frameLog.slice(from).map((f) => f.req);
    expect(out.some((f) => f[0] === 0x02 && f[1] === 0x06 && f[2] === 0x00)).toBe(false);
    expect(out.some((f) => f[0] === 0x02 && f[1] === 0x06 && f[2] === 0x01)).toBe(false);

    // Re-grant writes: Start is usable again with no stuck lock/flag state.
    mock.grantGenericWrites(mkbw.enabledWriteKinds);
    device.statsTick++;
    expect(cal.startRefusal).toBeNull();
    await cal.start();
    expect(cal.phase).toBe('running');
    expect(await cal.cancel()).toBe(true);
    expect(cal.phase).toBe('idle');
  });
});

// ------------------------------------------------------------------ G-CAL-3 (mutant K28)

describe('G-CAL-3: phase stays finishing during the generic post-stop tail and refuses edit, start and restore', () => {
  it('retryLeftCalibration() holds phase=finishing during its tail and refuses edit, start and restore until it ends', async () => {
    const { mock } = await seedLeftOverCalibration('g60', { calTimeout: 'stop' });
    const { device, mkbw, cal, perf, sync } = await adopt(mock);
    await waitForAutoWrites(mkbw);
    await perf.load(true);
    const k0 = device.keys[0];

    expect(device.staleCalibration).toBe(true);
    expect(device.calibrationLocked()).toBe(true);

    // Pause settleGeneric right at its first call (getActiveProfile) after 02 06 01 has already been answered.
    let tailPaused = false;
    let releaseTail = () => {};
    const origGetActive = mock.getActiveProfile.bind(mock);
    vi.spyOn(mock, 'getActiveProfile').mockImplementationOnce(async () => {
      tailPaused = true;
      await new Promise<void>((r) => { releaseTail = r; });
      return origGetActive();
    });

    const retryP = device.retryLeftCalibration();
    try {
      await until(() => tailPaused);

      expect(device.calibrationLocked()).toBe(false);
      expect(device.staleCalibration).toBe(false);
      expect(cal.phase).toBe('finishing');

      // Edit refused (0 write frames, no stop).
      const mark = mock.frameLog.length;
      perf.apply([k0.id], () => ({ normalPress: 1.4 }), 'during-retry-tail');
      await sync.flush();
      expect(mock.frameLog.slice(mark).some((f) => f.req[0] === 0x04 && f.req[1] === 0x02)).toBe(false);
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.boardStop).toBeNull();

      // Start refused (0 start frames, phase unchanged).
      const startMark = mock.frameLog.length;
      await cal.start();
      expect(cal.phase).toBe('finishing');
      expect(mock.frameLog.slice(startMark).some((f) => f.req[0] === 0x02 && f.req[1] === 0x06 && f.req[2] === 0x00)).toBe(false);

      // Restore refused.
      expect(await mkbw.restoreFromBaseline(0)).toEqual({ ok: false, message: tr('device.calibrating') });
    } finally {
      releaseTail();
    }

    expect(await retryP).toBe(true);
    expect(cal.phase).toBe('idle');

    // Once the tail ends, edits work again.
    expect(perf.apply([k0.id], () => ({ normalPress: 1.4 }), 'after-retry-tail')).toBe(1);
    await sync.flush();
    expect((await mock.getPerformance(k0)).normalPress).toBeCloseTo(1.4, 2);
  });

  it('finish() holds phase=finishing during its tail and refuses edit, start and restore until it ends', async () => {
    const { device, mkbw, mock, cal, perf, sync } = await connectGeneric('g60');
    await perf.load(true);
    const k0 = device.keys[0];

    await cal.start();
    mock.simulatePress(k0.id, 3.5);
    await until(() => cal.frame.status[k0.id] === 2);

    // Pause settleGeneric right at its first call (getActiveProfile) after 02 06 01 and post-stop reads finished.
    let tailPaused = false;
    let releaseTail = () => {};
    const origGetActive = mock.getActiveProfile.bind(mock);
    vi.spyOn(mock, 'getActiveProfile').mockImplementationOnce(async () => {
      tailPaused = true;
      await new Promise<void>((r) => { releaseTail = r; });
      return origGetActive();
    });

    const finishP = cal.finish();
    try {
      await until(() => tailPaused);

      expect(device.calibrationLocked()).toBe(false);
      expect(cal.phase).toBe('finishing');

      // Edit refused (0 write frames, no stop).
      const mark = mock.frameLog.length;
      perf.apply([k0.id], () => ({ normalPress: 1.4 }), 'during-finish-tail');
      await sync.flush();
      expect(mock.frameLog.slice(mark).some((f) => f.req[0] === 0x04 && f.req[1] === 0x02)).toBe(false);
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.boardStop).toBeNull();

      // Start refused (0 start frames, phase unchanged).
      const startMark = mock.frameLog.length;
      await cal.start();
      expect(cal.phase).toBe('finishing');
      expect(mock.frameLog.slice(startMark).some((f) => f.req[0] === 0x02 && f.req[1] === 0x06 && f.req[2] === 0x00)).toBe(false);

      // Restore refused.
      expect(await mkbw.restoreFromBaseline(0)).toEqual({ ok: false, message: tr('device.calibrating') });
    } finally {
      releaseTail();
    }

    expect(await finishP).toBe(true);
    expect(cal.phase).toBe('idle');
  });
});

// ------------------------------------------------------------------ G-CAL-4 (mutant D10)

describe('G-CAL-4: timeout of a lost stop at connect does not count toward closing the connection', () => {
  it('stays connected when the left-over 02 06 01 times out followed by two init read timeouts (2 < 3)', async () => {
    const { mock } = await seedLeftOverCalibration('g60', { calTimeout: 'stop' });

    // Drop the first two init reads right after the timed-out 02 06 01: 01 03 (features) and 02 03 00 (profile count).
    // If the stop's timeout counted, these two would hit GENERIC_TIMEOUT_LIMIT (3) and close the connection.
    let droppedFeatures = false;
    let droppedProfiles = false;
    activeMut = (req, res) => {
      if (!droppedFeatures && req[0] === 0x01 && req[1] === 0x03) {
        droppedFeatures = true;
        return null;
      }
      if (!droppedProfiles && req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x00) {
        droppedProfiles = true;
        return null;
      }
      return res;
    };

    const { device } = await adopt(mock);

    expect(droppedFeatures).toBe(true);
    expect(droppedProfiles).toBe(true);
    expect(device.connected).toBe(true);
    expect(device.status).toBe('connected');
    expect(device.staleCalibration).toBe(true);
    expect(device.calibrationLocked()).toBe(true);
    expect(device.unknown.features).toBe(true);
    expect(device.unknown.profiles).toBe(true);
  });
});

// ------------------------------------------------------------------ G-CAL-5 (mutant V2)

describe('G-CAL-5: calSilent disables Start while state is unread and enables it after Retry works', () => {
  it('keeps Start disabled with startRefusal=null while 04 03 02 times out, then enables Start after clicking Retry', async () => {
    const { pinia, device, cal } = await connectGeneric('g60');
    expect(cal.startRefusal).toBeNull();

    // Silence calibration status matrix reads (same wire behaviour as calSilent).
    let silent = true;
    activeMut = (req, res) => (silent && req[0] === 0x04 && req[1] === 0x03 && req[2] === 2 ? null : res);

    const router = makeRouter();
    await router.push('/performance?tab=calibration');
    const w = mount(CalibrationView, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(w);

    await until(() => cal.error !== null);
    await flushPromises();

    const startBtn = () => w.findAll('.ses__top .actions button').find((b) => b.text() === tr('calibration.start'))!;
    expect(device.connected).toBe(true);
    expect(cal.loaded).toBe(false);
    expect(cal.startRefusal).toBeNull();
    expect((startBtn().element as HTMLButtonElement).disabled).toBe(true);

    // Let 04 03 02 answer and press "Thử lại".
    silent = false;
    const retryBtn = w.findAll('.ses__state button').find((b) => b.text() === tr('calibration.retry'))!;
    expect(retryBtn).toBeDefined();
    await retryBtn.trigger('click');

    await until(() => cal.loaded);
    await flushPromises();

    expect(cal.loaded).toBe(true);
    expect(cal.error).toBeNull();
    expect(cal.startRefusal).toBeNull();
    expect((startBtn().element as HTMLButtonElement).disabled).toBe(false);
  });
});

// ------------------------------------------------------------------ G-CAL-6 (mutant F3)

describe('G-CAL-6: clearCalibrationFlag(null) leaves another keyboard flag alone', () => {
  it('preserves a stored flag when called with null, undefined, empty string, or another key, and clears on exact match', () => {
    const key = '102030405060708090a0b0c0';
    writeCalibrationFlag(key);

    clearCalibrationFlag(null);
    expect(readCalibrationFlag()?.serial).toBe(key);

    clearCalibrationFlag(undefined);
    expect(readCalibrationFlag()?.serial).toBe(key);

    clearCalibrationFlag('');
    expect(readCalibrationFlag()?.serial).toBe(key);

    clearCalibrationFlag('nos:1ca6:f002:00f00002');
    expect(readCalibrationFlag()?.serial).toBe(key);

    clearCalibrationFlag(key);
    expect(readCalibrationFlag()).toBeNull();
  });
});

// ------------------------------------------------------------------ G-CAL-7 (mutant M2)

describe('G-CAL-7: beforeBatch gate blocks locked, running, finishing and staleCalibration, and allows starting with lock off', () => {
  it('refuses a batch with PermanentSyncError, 0 frames and no stop when calibration lock is on', async () => {
    const { device, mkbw, mock, perf, sync } = await connectGeneric('g60');
    await perf.load(true);
    const k0 = device.keys[0];
    const before = await mock.getPerformance(k0);
    const dropped: string[] = [];
    const outcome: BatchOutcome = { reported: false, text: '', source: 'other' };

    mock.lockCalibration();
    expect(device.calibrationLocked()).toBe(true);

    const from = mock.frameLog.length;
    const logBefore = mkbw.writeLog.length;
    const ok = await sync.runGenericBatch([makePerfJob(k0, before, 1.4, (r) => dropped.push(r))], { outcome });

    expect(ok).toBe(false);
    expect(outcome.text).toBe(tr('calibration.leftStopFailedShort'));
    expect(outcome.source).toBe('own');
    expect(dropped).toEqual([`direct-perf: ${tr('calibration.leftStopFailedShort')}`]);
    expect(mock.frameLog.length).toBe(from);
    expect(mkbw.writeLog.length).toBe(logBefore);
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.boardStop).toBeNull();
  });

  it('refuses a batch with PermanentSyncError, 0 non-poll frames and no stop while phase is running', async () => {
    const { device, mkbw, mock, cal, perf, sync } = await connectGeneric('g60');
    await perf.load(true);
    const k0 = device.keys[0];
    const before = await mock.getPerformance(k0);
    const dropped: string[] = [];
    const outcome: BatchOutcome = { reported: false, text: '', source: 'other' };

    await cal.start();
    expect(cal.phase).toBe('running');

    const from = mock.frameLog.length;
    const logBefore = mkbw.writeLog.length;
    const ok = await sync.runGenericBatch([makePerfJob(k0, before, 1.4, (r) => dropped.push(r))], { outcome });

    expect(ok).toBe(false);
    expect(outcome.text).toBe(tr('device.calibrating'));
    expect(outcome.source).toBe('own');
    expect(dropped).toEqual([`direct-perf: ${tr('device.calibrating')}`]);
    const nonPoll = mock.frameLog.slice(from).filter((f) => !(f.req[0] === 0x04 && f.req[1] === 0x03));
    expect(nonPoll).toHaveLength(0);
    expect(mkbw.writeLog.length).toBe(logBefore);
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.boardStop).toBeNull();

    expect(await cal.cancel()).toBe(true);
  });

  it('refuses a batch with PermanentSyncError, 0 frames and no stop while phase is finishing with lock already off', async () => {
    const { device, mkbw, mock, cal, perf, sync } = await connectGeneric('g60');
    await perf.load(true);
    const k0 = device.keys[0];
    const before = await mock.getPerformance(k0);
    const dropped: string[] = [];
    const outcome: BatchOutcome = { reported: false, text: '', source: 'other' };

    await cal.start();
    let tailPaused = false;
    let releaseTail = () => {};
    const origGetActive = mock.getActiveProfile.bind(mock);
    vi.spyOn(mock, 'getActiveProfile').mockImplementationOnce(async () => {
      tailPaused = true;
      await new Promise<void>((r) => { releaseTail = r; });
      return origGetActive();
    });

    const finishP = cal.finish();
    try {
      await until(() => tailPaused);
      expect(cal.phase).toBe('finishing');
      expect(device.calibrationLocked()).toBe(false);

      const from = mock.frameLog.length;
      const logBefore = mkbw.writeLog.length;
      const ok = await sync.runGenericBatch([makePerfJob(k0, before, 1.4, (r) => dropped.push(r))], { outcome });

      expect(ok).toBe(false);
      expect(outcome.text).toBe(tr('device.calibrating'));
      expect(outcome.source).toBe('own');
      expect(dropped).toEqual([`direct-perf: ${tr('device.calibrating')}`]);
      expect(mock.frameLog.length).toBe(from);
      expect(mkbw.writeLog.length).toBe(logBefore);
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.boardStop).toBeNull();
    } finally {
      releaseTail();
    }

    expect(await finishP).toBe(true);
    expect(cal.phase).toBe('idle');
  });

  it('refuses a batch with PermanentSyncError, 0 frames and no stop when staleCalibration is true', async () => {
    const { mock } = await seedLeftOverCalibration('g60', { calTimeout: 'stop' });
    const { device, mkbw, cal, perf, sync } = await adopt(mock);
    await waitForAutoWrites(mkbw);
    await perf.load(true);
    const k0 = device.keys[0];
    const before = await mock.getPerformance(k0);
    const dropped: string[] = [];
    const outcome: BatchOutcome = { reported: false, text: '', source: 'other' };

    expect(device.staleCalibration).toBe(true);
    expect(cal.phase).toBe('idle');

    const from = mock.frameLog.length;
    const logBefore = mkbw.writeLog.length;
    const ok = await sync.runGenericBatch([makePerfJob(k0, before, 1.4, (r) => dropped.push(r))], { outcome });

    expect(ok).toBe(false);
    expect(outcome.text).toBe(tr('calibration.leftStopFailedShort'));
    expect(outcome.source).toBe('own');
    expect(dropped).toEqual([`direct-perf: ${tr('calibration.leftStopFailedShort')}`]);
    expect(mock.frameLog.length).toBe(from);
    expect(mkbw.writeLog.length).toBe(logBefore);
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.boardStop).toBeNull();
  });

  it('allows a batch through during starting while calibration lock is off', async () => {
    const { device, mkbw, mock, cal, perf, sync } = await connectGeneric('g60');
    await perf.load(true);
    const k0 = device.keys[0];
    const before = await mock.getPerformance(k0);
    const outcome: BatchOutcome = { reported: false, text: '', source: 'other' };

    let flushPaused = false;
    let releaseFlush = () => {};
    vi.spyOn(sync, 'flush').mockImplementationOnce(async () => {
      flushPaused = true;
      await new Promise<void>((r) => { releaseFlush = r; });
    });

    const startP = cal.start();
    try {
      await until(() => flushPaused && cal.phase === 'starting');
      expect(cal.phase).toBe('starting');
      expect(device.calibrationLocked()).toBe(false);

      const ok = await sync.runGenericBatch([makePerfJob(k0, before, 1.4)], { outcome });
      expect(ok).toBe(true);
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.boardStop).toBeNull();
      expect((await mock.getPerformance(k0)).normalPress).toBeCloseTo(1.4, 2);
    } finally {
      releaseFlush();
    }

    await startP;
    expect(cal.phase).toBe('running');
    expect(await cal.cancel()).toBe(true);
  });
});
