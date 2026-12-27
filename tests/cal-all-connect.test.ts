// CAL-ALL piece (b) — connect W-12 (S7), G2 retry tail, G4 liveness stop before close,
// and connection-change / disconnect safety at every await.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GenericMockTransport, TransportTimeoutError, createGenericMock } from '../src/protocol';
import type { GenericMockName, GenericMockQuirks } from '../src/protocol/mockGeneric';
import { useDeviceStore } from '../src/stores/device';
import { useCalibrationStore } from '../src/stores/calibration';
import { usePerformanceStore } from '../src/stores/performance';
import { useMkbwStore } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { useToast } from '../src/components/ui/toast';
import {
  calibrationFlagKey, readCalibrationFlag, writeCalibrationFlag,
} from '../src/data/calibrationFlag';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { installLocks, removeLocks } from './fake-locks';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import type { Mut } from './helpers/boardStandard';

type HandleFn = (req: number[]) => Uint8Array | null;
type ExchangeFn = (frame: Uint8Array, timeoutMs?: number) => Promise<Uint8Array>;

const mockProto = GenericMockTransport.prototype as unknown as {
  handleGeneric: HandleFn;
  exchange: ExchangeFn;
};
const originalHandleGeneric = mockProto.handleGeneric;
const originalExchange = mockProto.exchange;

const tracker = createPiniaTracker();
let activeMut: Mut | null = null;

function patchMock(): void {
  mockProto.handleGeneric = function (this: unknown, req: number[]): Uint8Array | null {
    const res = originalHandleGeneric.call(this as never, req);
    return activeMut ? activeMut(req, res) : res;
  };
  mockProto.exchange = function (this: unknown, frame: Uint8Array, _timeoutMs?: number): Promise<Uint8Array> {
    return originalExchange.call(this as never, frame, 0);
  };
}

function unpatchMock(): void {
  mockProto.handleGeneric = originalHandleGeneric;
  mockProto.exchange = originalExchange;
}

const toasts = () => useToast().items.value.map((i) => ({ text: i.text, kind: i.kind, action: i.action }));

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('until() timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
};

async function adopt(mock: GenericMockTransport) {
  tracker.freshPinia();
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await (device as unknown as { adoptFromFirmware(t: GenericMockTransport, isDemo: boolean): Promise<void> }).adoptFromFirmware(mock, true);
  return {
    device,
    mkbw,
    cal: useCalibrationStore(),
    perf: usePerformanceStore(),
    sync: useSyncStore(),
  };
}

async function connectGeneric(name: GenericMockName, quirks?: GenericMockQuirks) {
  const mock = createGenericMock(name, { latencyMs: 0, quirks });
  const stores = await adopt(mock);
  await waitForAutoWrites(stores.mkbw);
  return { ...stores, mock };
}

beforeEach(() => {
  localStorage.clear();
  const toast = useToast();
  for (const x of [...toast.items.value]) toast.dismiss(x.id);
  installLocks();
  fakeProfilePollInterval();
  setLocale('vi');
  patchMock();
});

afterEach(async () => {
  activeMut = null;
  try {
    await tracker.disconnectAll();
  } finally {
    unpatchMock();
    removeLocks();
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  }
});

// ------------------------------------------------------------------ Brief §6 item 7: W-12 on generic

describe('CAL-ALL §6.7: W-12 left-over calibration on generic connect', () => {
  it('matching serial flag: sends 02 06 01 after setSupport("generic") and before reads/backup, clears flag, auto-on succeeds', async () => {
    const first = createGenericMock('g60', { latencyMs: 0 });
    const info = await first.getDeviceInfo();
    await first.getProtocolVersion();
    first.setSupport('generic');
    first.grantGenericWrites(['perf']);
    await first.startCalibration();
    const expectedKey = calibrationFlagKey('generic', info, first.identity);
    expect(expectedKey).toBe('102030405060708090a0b0c0');
    writeCalibrationFlag(expectedKey);

    // Reload onto the same backing storage (still calibrating).
    const reloaded = first.reconnect({ latencyMs: 0 });
    const events: string[] = [];
    const origSetSupport = reloaded.setSupport.bind(reloaded);
    vi.spyOn(reloaded, 'setSupport').mockImplementation((s) => {
      events.push(`setSupport:${s}`);
      origSetSupport(s);
    });
    reloaded.onPacketRaw((dir, bytes) => {
      if (dir !== 'out') return;
      if (bytes[0] === 0x02 && bytes[1] === 0x06 && bytes[2] === 0x01) events.push('stop');
      else if (bytes[0] === 0x01 && bytes[1] === 0x03) events.push('features');
      else if (bytes[0] === 0x04 && bytes[1] === 0x01 && !events.includes('firstPerf')) events.push('firstPerf');
    });

    const { device, mkbw } = await adopt(reloaded);
    await waitForAutoWrites(mkbw);

    expect(events.indexOf('setSupport:generic')).toBeGreaterThan(-1);
    expect(events.indexOf('stop')).toBeGreaterThan(events.indexOf('setSupport:generic'));
    expect(events.indexOf('features')).toBeGreaterThan(events.indexOf('stop'));
    expect(events.indexOf('firstPerf')).toBeGreaterThan(events.indexOf('features'));
    expect(device.staleCalibration).toBe(false);
    expect(device.calibrationLocked()).toBe(false);
    expect(readCalibrationFlag()).toBeNull();
    expect(mkbw.writesActive).toBe(true);
    expect(toasts().some((t) => t.text === tr('calibration.leftStopped'))).toBe(true);
  });

  it('serial-less generic keyboard writes nos:vvvv:pppp:boardhex flag and stops it on reload', async () => {
    // All-zero serial on g60 (VID 0x1ca6, PID 0xf001, board 00f00001).
    const mock1 = createGenericMock('g60', { latencyMs: 0, quirks: { serial: '000000000000000000000000' } });
    const s1 = await adopt(mock1);
    await waitForAutoWrites(s1.mkbw);

    await s1.cal.start();
    const flag = readCalibrationFlag();
    expect(flag?.serial).toBe('nos:1ca6:f001:00f00001');

    // Simulate reload without stopping: reconnect on same backing storage.
    const mock2 = mock1.reconnect({ latencyMs: 0, quirks: { serial: '000000000000000000000000' } });
    const s2 = await adopt(mock2);
    await waitForAutoWrites(s2.mkbw);

    expect(mock2.frameLog.some((f) => f.req[0] === 0x02 && f.req[1] === 0x06 && f.req[2] === 0x01)).toBe(true);
    expect(s2.device.staleCalibration).toBe(false);
    expect(s2.device.calibrationLocked()).toBe(false);
    expect(readCalibrationFlag()).toBeNull();
    expect(s2.mkbw.writesActive).toBe(true);
  });

  it('a flag belonging to another keyboard sends no 02 06 01 and keeps that flag', async () => {
    writeCalibrationFlag('nos:1ca6:f002:00f00002');
    const { device, mock } = await connectGeneric('g60');
    expect(mock.frameLog.some((f) => f.req[0] === 0x02 && f.req[1] === 0x06)).toBe(false);
    expect(device.staleCalibration).toBe(false);
    expect(readCalibrationFlag()?.serial).toBe('nos:1ca6:f002:00f00002');
  });

  it('stop times out at connect: lock on, staleCalibration, edits refused without session stop; Try again runs G2 tail and unlocks', async () => {
    // Seed uncalibrated board, start calibration, then reload with calTimeout:'stop'.
    const seed = createGenericMock('g60', { latencyMs: 0, quirks: { calResets: true } });
    const info = await seed.getDeviceInfo();
    await seed.getProtocolVersion();
    seed.setSupport('generic');
    seed.grantGenericWrites(['perf']);
    await seed.startCalibration();
    await seed.stopCalibration();
    await seed.startCalibration();
    seed.simulatePress(0, 3.5);
    const key = calibrationFlagKey('generic', info, seed.identity)!;
    writeCalibrationFlag(key);

    const mock = seed.reconnect({ latencyMs: 0, quirks: { calTimeout: 'stop' } });
    const { device, mkbw, cal, perf, sync } = await adopt(mock);
    await waitForAutoWrites(mkbw);

    expect(device.connected).toBe(true);
    expect(device.staleCalibration).toBe(true);
    expect(device.calibrationLocked()).toBe(true);
    expect(readCalibrationFlag()?.serial).toBe(key);
    expect(cal.startRefusal).toBe(tr('calibration.leftStopFailed'));
    const failedToast = toasts().find((t) => t.text === tr('calibration.leftStopFailed'));
    expect(failedToast?.action?.label).toBe(tr('calibration.leftRetry'));

    // Load perf while calibrating (read is allowed), then attempt an edit: refused, NO session stop, and the toast with "Try again" stays.
    await perf.load(true);
    const k0 = device.keys[0];
    const from = mock.frameLog.length;
    perf.apply([k0.id], () => ({ normalPress: 1.4 }), 'blocked');
    await sync.flush();
    expect(mock.frameLog.slice(from).some((f) => f.req[0] === 0x04 && f.req[1] === 0x02)).toBe(false);
    expect(mkbw.sessionStop).toBeNull();
    expect(toasts().some((t) => t.text === tr('calibration.leftStopFailedShort'))).toBe(true);
    expect(toasts().find((t) => t.text === tr('calibration.leftStopFailed'))?.action?.label).toBe(tr('calibration.leftRetry'));

    // Click "Try again" (retryLeftCalibration): stops calibration AND runs G2 tail (02 03 01 + perf.load(true)).
    expect(await device.retryLeftCalibration()).toBe(true);
    expect(device.staleCalibration).toBe(false);
    expect(device.calibrationLocked()).toBe(false);
    expect(cal.phase).toBe('idle');
    expect(readCalibrationFlag()).toBeNull();
    expect(perf.values[k0.id]?.calibrate).toBe(1);

    // Immediately editable after "Try again" with fresh calibrate=1 and NO session stop!
    expect(perf.apply([k0.id], () => ({ normalPress: 1.5 }), 'after-retry')).toBe(1);
    await sync.flush();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.boardStop).toBeNull();
    expect((await mock.getPerformance(k0)).normalPress).toBeCloseTo(1.5, 2);
  });
});

// ------------------------------------------------------------------ G4: liveness close tries 02 06 01 once

describe('CAL-ALL G4: checkGenericLiveness tries 02 06 01 once before closing while lock is on', () => {
  it('when 01 02 times out and 02 06 01 answers: sends 02 06 01 before close and clears flag', async () => {
    const { device, mock, cal } = await connectGeneric('g60');
    await cal.start();
    expect(readCalibrationFlag()).not.toBeNull();

    // Poll reads (04 03) and liveness (01 02) time out; 02 06 01 still answers.
    activeMut = (req, res) => {
      if ((req[0] === 0x04 && req[1] === 0x03) || (req[0] === 0x01 && req[1] === 0x02)) return null;
      return res;
    };

    await until(() => !device.connected);
    expect(cal.phase).toBe('idle');
    expect(mock.frameLog.some((f) => f.req[0] === 0x02 && f.req[1] === 0x06 && f.req[2] === 0x01)).toBe(true);
    expect(readCalibrationFlag()).toBeNull();
  });

  it('when both 01 02 and 02 06 01 time out: tries 02 06 01 once, keeps flag, closes cleanly', async () => {
    const { device, mock, cal } = await connectGeneric('g60');
    await cal.start();
    const flagBefore = readCalibrationFlag()?.serial;
    expect(flagBefore).toBeTruthy();

    activeMut = (req, res) => {
      if (
        (req[0] === 0x04 && req[1] === 0x03)
        || (req[0] === 0x01 && req[1] === 0x02)
        || (req[0] === 0x02 && req[1] === 0x06 && req[2] === 0x01)
      ) {
        return null;
      }
      return res;
    };

    await until(() => !device.connected);
    expect(cal.phase).toBe('idle');
    const stops = mock.frameLog.filter((f) => f.req[0] === 0x02 && f.req[1] === 0x06 && f.req[2] === 0x01);
    expect(stops.length).toBe(1);
    expect(readCalibrationFlag()?.serial).toBe(flagBefore);
  });

  it.each([true, false])('after that close the next connect sends the stop only when it is still owed (stop answered: %s)', async (answered) => {
    const { device, mock, cal } = await connectGeneric('g60');
    await cal.start();
    const isStop = (req: readonly number[]) => req[0] === 0x02 && req[1] === 0x06 && req[2] === 0x01;
    activeMut = (req, res) => {
      if ((req[0] === 0x04 && req[1] === 0x03) || (req[0] === 0x01 && req[1] === 0x02) || (!answered && isStop(req))) return null;
      return res;
    };
    await until(() => !device.connected);
    await new Promise((r) => setTimeout(r, 30)); // anything still unwinding
    expect([cal.phase, cal.stopFailed]).toEqual(['idle', false]);
    expect(readCalibrationFlag() === null).toBe(answered);

    activeMut = null;
    const next = mock.reconnect({ latencyMs: 0 });
    const s2 = await adopt(next);
    await waitForAutoWrites(s2.mkbw);
    expect(next.frameLog.filter((f) => isStop(f.req)).length).toBe(answered ? 0 : 1);
    expect(readCalibrationFlag()).toBeNull();
    expect(s2.cal.startRefusal).toBeNull();
  });

  it('when 01 02 reports a different board (identity drift): NEVER sends 02 06 01, keeps flag, closes', async () => {
    const { device, mock, cal } = await connectGeneric('g60');
    await cal.start();
    const flagBefore = readCalibrationFlag()?.serial;

    activeMut = (req, res) => {
      if (req[0] === 0x04 && req[1] === 0x03) return null;
      if (req[0] === 0x01 && req[1] === 0x02 && res) {
        const drifted = new Uint8Array(res);
        drifted[7] ^= 0xff; // different boardId
        return drifted;
      }
      return res;
    };

    await until(() => !device.connected);
    expect(cal.phase).toBe('idle');
    expect(mock.frameLog.some((f) => f.req[0] === 0x02 && f.req[1] === 0x06 && f.req[2] === 0x01)).toBe(false);
    expect(readCalibrationFlag()?.serial).toBe(flagBefore);
  });
});

// ------------------------------------------------------------------ Connection ends / changes at every await

describe('CAL-ALL: connection change or disconnect mid-await never leaks state or touches wrong flag', () => {
  it('disconnect mid-start never leaves phase stuck and sends no 02 06 00', async () => {
    const { device, mock, cal, sync } = await connectGeneric('g60');
    let releaseFlush!: () => void;
    vi.spyOn(sync, 'flush').mockImplementationOnce(() => new Promise<void>((r) => { releaseFlush = () => r(); }));

    const from = mock.frameLog.length;
    const startP = cal.start();
    expect(cal.phase).toBe('starting');

    await device.disconnect({ flush: false });
    expect(cal.phase).toBe('idle');
    releaseFlush();
    await startP;

    expect(cal.phase).toBe('idle');
    expect(mock.frameLog.slice(from).some((f) => f.req[0] === 0x02 && f.req[1] === 0x06)).toBe(false);
    expect(readCalibrationFlag()).toBeNull();
  });

  it('switching to keyboard B while keyboard A stopCalibration is pending never touches B state or B flag', async () => {
    const { device, mock: mockA, cal } = await connectGeneric('g60');
    await cal.start();
    const flagA = readCalibrationFlag()?.serial;
    expect(flagA).toBeTruthy();

    let resolveStopA!: () => void;
    const origStopA = mockA.stopCalibration.bind(mockA);
    vi.spyOn(mockA, 'stopCalibration').mockImplementationOnce(async () => {
      await new Promise<void>((r) => { resolveStopA = r; });
      return origStopA();
    });

    const endA = cal.finish();
    await until(() => typeof resolveStopA === 'function');
    expect(cal.phase).toBe('finishing');

    // Connect keyboard B (g75 with a distinct serial) while A's stop is still in flight.
    await device.connectGenericMock('g75', { latencyMs: 0, quirks: { serial: '222222222222222222222222' } });
    await waitForAutoWrites(useMkbwStore());
    expect(cal.phase).toBe('idle');

    // Start calibrating keyboard B so B writes its own flag and enters 'running'.
    await cal.start();
    expect(cal.phase).toBe('running');
    const flagB = readCalibrationFlag()?.serial;
    expect(flagB).toBeTruthy();
    expect(flagB).not.toBe(flagA);

    // Keyboard A's late stop now resolves: must NOT clear B's flag or touch B's phase!
    resolveStopA();
    await endA;
    expect(cal.phase).toBe('running');
    expect(readCalibrationFlag()?.serial).toBe(flagB);
    expect(cal.tailError).toBeNull();
    expect(cal.stopFailed).toBe(false);

    expect(await cal.cancel()).toBe(true);
    expect(cal.phase).toBe('idle');
  });

  it('disconnect during retryStop never leaves phase stuck', async () => {
    const { device, mock, cal } = await connectGeneric('g60', { calTimeout: 'stop' });
    await cal.start();
    expect(await cal.finish()).toBe(false);
    expect(cal.stopFailed).toBe(true);

    let rejectRetry!: (e: Error) => void;
    vi.spyOn(mock, 'stopCalibration').mockImplementationOnce(() => new Promise<void>((_, rej) => { rejectRetry = rej; }));

    const retryP = cal.retryStop();
    expect(cal.phase).toBe('finishing');
    await device.disconnect({ flush: false });
    expect(cal.phase).toBe('idle');
    rejectRetry(new TransportTimeoutError([0x02, 0x06, 0x01]));
    await retryP;
    expect(cal.phase).toBe('idle');
    expect(cal.stopFailed).toBe(false);
  });
});
