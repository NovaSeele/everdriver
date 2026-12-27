// CAL-ALL piece (b) — calibration session store tests:
// exact frames on all 6 write mocks (with board-standard noise) + AE64 invariance (never instantiates mkbw),
// stop under revoked grant / session stop / moved profile / cancel / pagehide,
// old-byte case + pre-start queued edit flush + G1 (advanced write & other-profile switch change) + S8 clearRecal,
// 61 / 66 / 81 / 108-key boards (G5 + S1 row 0 + S2 >64 slots), A4 quirks + S4 retries + G2 tail + tailError.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import {
  GENERIC_ROWS, GenericMockTransport, MockTransport, TransportTimeoutError,
  createGenericMock,
} from '../src/protocol';
import { encodeLayoutStyleEntry } from '../src/protocol/codec';
import type { GenericMockName, GenericMockQuirks, WriteMockName } from '../src/protocol/mockGeneric';
import { WRITE_MOCK_NAMES } from '../src/protocol/mockGeneric';
import { removeSwitchList, saveSwitchList } from '../src/swl';
import { useDeviceStore } from '../src/stores/device';
import { useCalibrationStore } from '../src/stores/calibration';
import { usePerformanceStore } from '../src/stores/performance';
import { useAdvancedStore } from '../src/stores/advanced';
import { useGenericSwitchStore } from '../src/stores/genericSwitch';
import { useMkbwStore } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { readCalibrationFlag } from '../src/data/calibrationFlag';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { installLocks, removeLocks } from './fake-locks';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { hex, rng, tailWith } from './helpers/boardStandard';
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

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('until() timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
};

async function connectGeneric(name: GenericMockName, quirks?: GenericMockQuirks) {
  tracker.freshPinia();
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await device.connectGenericMock(name, { latencyMs: 0, quirks });
  await waitForAutoWrites(mkbw);
  const mock = device.transport as GenericMockTransport;
  return {
    device,
    mkbw,
    mock,
    cal: useCalibrationStore(),
    perf: usePerformanceStore(),
    sync: useSyncStore(),
  };
}

/** Connects `name` with every key at `calibrate = 0` in RAM and flash across all profiles. */
async function connectUncalibrated(name: WriteMockName, nextQuirks: GenericMockQuirks = {}) {
  // godd ships with profileCount=6 (turns perf off); pass profiles:4 so all 6 write mocks have perf enabled (as board-unknown-bytes does).
  const baseQuirks: GenericMockQuirks = name === 'godd' && nextQuirks.profiles === undefined ? { profiles: 4 } : {};
  const merged = { ...baseQuirks, ...nextQuirks };
  // Seed backing storage to calibrate=0 using calResets + empty stop, then reconnect cleanly into fresh Pinia stores.
  const seed = createGenericMock(name, { latencyMs: 0, quirks: { ...baseQuirks, calResets: true } });
  await seed.getDeviceInfo();
  await seed.getProtocolVersion();
  seed.setSupport('generic');
  seed.grantGenericWrites(['perf']);
  await seed.startCalibration();
  await seed.stopCalibration();
  const mock = seed.reconnect({ latencyMs: 0, quirks: merged });

  tracker.freshPinia();
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await (device as unknown as { adoptFromFirmware(t: GenericMockTransport, isDemo: boolean): Promise<void> }).adoptFromFirmware(mock, true);
  await waitForAutoWrites(mkbw);
  return {
    device,
    mkbw,
    mock,
    cal: useCalibrationStore(),
    perf: usePerformanceStore(),
    sync: useSyncStore(),
  };
}

beforeEach(() => {
  localStorage.clear();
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

// ------------------------------------------------------------------ Brief §6 item 1: exact frames & AE64 invariance

describe('CAL-ALL §6.1: exact frames on all 6 write mocks (with noise) and AE64 invariance', () => {
  it.each(WRITE_MOCK_NAMES)('%s: exact session frames, no 02 02, no 04 02', async (name) => {
    activeMut = tailWith(rng(0xca11 + name.charCodeAt(1)));
    const { device, mock, cal, perf } = await connectUncalibrated(name);
    await perf.load(true);
    await cal.refresh();
    expect(cal.loaded).toBe(true);
    expect(cal.calibratedCount).toBe(0);
    expect(cal.uncalibratedCount).toBe(device.keys.length);
    expect(cal.total).toBe(device.keys.length);

    const k0 = device.keys[0];
    const rangeMm = (perf.values[k0.id]?.axisRangeMax ?? 3500) / 1000;
    const from = mock.frameLog.length;

    await cal.start();
    expect(cal.phase).toBe('running');
    expect(device.calibrationLocked()).toBe(true);

    mock.simulatePress(k0.id, rangeMm);
    await until(() => cal.frame.status[k0.id] === 2);
    expect(cal.newCount).toBe(1);

    // Release while calibrating: status 2 latches in the store.
    mock.simulatePress(k0.id, 0);
    await until(() => cal.frame.route[k0.id] === 0);
    expect(cal.frame.status[k0.id]).toBe(2);

    expect(await cal.finish()).toBe(true);
    expect(cal.phase).toBe('idle');
    expect(cal.stopFailed).toBe(false);
    expect(cal.tailError).toBeNull();
    expect(cal.lastSaved).toEqual([k0.id]);
    expect(device.calibrationLocked()).toBe(false);
    expect(readCalibrationFlag()).toBeNull();

    const out = mock.frameLog.slice(from).map((f) => f.req);
    const hexes = out.map((f) => hex(f.slice(0, 4)));

    // Exact start frame 02 06 00, length 3.
    expect(Array.from(out[0].slice(0, 3))).toEqual([0x02, 0x06, 0x00]);
    expect(out[0].slice(3).every((b) => b === 0)).toBe(true);

    // No 02 02 commit and no 04 02 perf write anywhere in the session.
    expect(out.some((f) => f[0] === 0x02 && f[1] === 0x02)).toBe(false);
    expect(out.some((f) => f[0] === 0x04 && f[1] === 0x02)).toBe(false);

    const stopIdx = out.findIndex((f) => f[0] === 0x02 && f[1] === 0x06 && f[2] === 0x01);
    expect(stopIdx).toBeGreaterThan(0);
    expect(out[stopIdx].slice(3).every((b) => b === 0)).toBe(true);

    // Between start and stop: only 04 03 (00/01/02) reads on device.rows.
    const rowSet = new Set(device.rows);
    for (const f of out.slice(1, stopIdx)) {
      expect(f[0]).toBe(0x04);
      expect(f[1]).toBe(0x03);
      expect([0, 1, 2]).toContain(f[2]);
      expect(rowSet.has(f[3])).toBe(true);
    }

    // After stop: exactly one full 3-matrix read across device.rows, then 02 03 01, then 04 01 for every key.
    const afterStop = out.slice(stopIdx + 1);
    const matrixCount = device.rows.length * 3;
    const expectedMatrix = device.rows.flatMap((r) => [0, 1, 2].map((t) => hex([0x04, 0x03, t, r])));
    expect(afterStop.slice(0, matrixCount).map((f) => hex(f.slice(0, 4)))).toEqual(expectedMatrix);
    expect(hex(afterStop[matrixCount].slice(0, 3))).toBe('02 03 01');
    const perfReads = afterStop.slice(matrixCount + 1);
    expect(perfReads.length).toBe(device.keys.length);
    for (const f of perfReads) {
      expect([f[0], f[1]]).toEqual([0x04, 0x01]);
    }
    expect(perf.values[k0.id]?.calibrate).toBe(1);
    expect(hexes.filter((h) => h.startsWith('02 06 00')).length).toBe(1);
    expect(hexes.filter((h) => h.startsWith('02 06 01')).length).toBe(1);
  }, 60_000);

  it('AE64 keeps exact 02 06 00 -> poll -> 02 06 01 -> 02 02 01 order and never instantiates mkbw', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const device = useDeviceStore();
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    const cal = useCalibrationStore();
    const out: string[] = [];
    mock.onPacketRaw((dir, bytes) => {
      if (dir === 'out') out.push(hex(bytes.slice(0, 3)));
    });

    expect(cal.startRefusal).toBeNull();
    expect(cal.total).toBe(64);
    await cal.start();
    mock.simulatePress(0, 3.31);
    await until(() => cal.frame.status[0] === 2);
    expect(await cal.finish()).toBe(true);

    expect(out[0]).toBe('02 06 00');
    const stopIdx = out.indexOf('02 06 01');
    expect(stopIdx).toBeGreaterThan(0);
    expect(out[stopIdx + 1]).toBe('02 02 01');
    expect('mkbw' in pinia.state.value).toBe(false);
    await device.disconnect({ flush: false });
  });
});

// ------------------------------------------------------------------ Brief §6 item 2: stop goes out in every state

describe('CAL-ALL §6.2: stop goes out regardless of grant, write stop, moved profile, cancel or pagehide', () => {
  it('stops cleanly when grant ended mid-session', async () => {
    const { device, mock, cal } = await connectGeneric('g60');
    await cal.start();
    mock.endGenericWrites();
    expect(mock.hasGenericGrant).toBe(false);

    expect(await cal.finish()).toBe(true);
    expect(cal.phase).toBe('idle');
    expect(cal.stopFailed).toBe(false);
    expect(device.calibrationLocked()).toBe(false);
    expect(readCalibrationFlag()).toBeNull();
  });

  it('stops cleanly when stopGenericWrites was called mid-session', async () => {
    const { device, mock, cal } = await connectGeneric('g60');
    await cal.start();
    mock.stopGenericWrites('session stop mid-cal');

    expect(await cal.finish()).toBe(true);
    expect(cal.phase).toBe('idle');
    expect(cal.stopFailed).toBe(false);
    expect(device.calibrationLocked()).toBe(false);
    expect(readCalibrationFlag()).toBeNull();
  });

  it('follows a moved profile during session (calMovesProfile) and reloads new profile before idle', async () => {
    const { device, mkbw, mock, cal, perf, sync } = await connectUncalibrated('g60', { calMovesProfile: true });
    expect(device.activeProfile).toBe(0);

    await cal.start();
    const k0 = device.keys[0];
    mock.simulatePress(k0.id, 3.5);
    await until(() => cal.frame.status[k0.id] === 2);

    const phases: string[] = [];
    const finishP = cal.finish();
    phases.push(cal.phase);
    expect(await finishP).toBe(true);

    expect(phases[0]).toBe('finishing');
    expect(cal.phase).toBe('idle');
    expect(cal.tailError).toBeNull();
    expect(device.activeProfile).toBe(1);
    expect(mkbw.profileFactsReady).toBe(true);
    expect(mkbw.canWriteKind('perf')).toBe(true);
    expect(perf.loadedProfile).toBe(1);
    expect(perf.values[k0.id]?.calibrate).toBe(1);

    // Immediately edit on the followed profile 1 without refusal or session stop.
    expect(perf.apply([k0.id], () => ({ normalPress: 1.5 }), 'test')).toBe(1);
    await sync.flush();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.boardStop).toBeNull();
    expect((await mock.getPerformance(k0)).normalPress).toBeCloseTo(1.5, 2);
  });

  it('cancel (and page unmount) sends 02 06 01, skips post-stop matrix read, runs tail, clears flag', async () => {
    const { device, mock, cal, perf } = await connectGeneric('g60');
    await cal.start();
    mock.simulatePress(0, 3.5);
    await until(() => cal.frame.status[0] === 2);
    const from = mock.frameLog.length;

    expect(await cal.cancel()).toBe(true);
    expect(cal.phase).toBe('idle');
    expect(cal.lastSaved).toBeNull();
    expect(device.calibrationLocked()).toBe(false);
    expect(readCalibrationFlag()).toBeNull();

    const after = mock.frameLog.slice(from).map((f) => f.req);
    const stopIdx = after.findIndex((f) => f[0] === 0x02 && f[1] === 0x06 && f[2] === 0x01);
    expect(stopIdx).toBeGreaterThan(-1);
    const afterStop = after.slice(stopIdx + 1);
    // Cancel skips the 3-matrix post-stop read: 02 03 01 comes right after 02 06 01.
    expect(afterStop.some((f) => f[0] === 0x04 && f[1] === 0x03)).toBe(false);
    expect(hex(afterStop[0].slice(0, 3))).toBe('02 03 01');
    expect(perf.loadedProfile).toBe(device.activeProfile);
  });

  it('pagehide sends 02 06 01 without 02 02 and clears flag', async () => {
    const { device, mock, cal } = await connectGeneric('g60');
    await cal.start();
    const from = mock.frameLog.length;

    cal.onPageHide();
    await until(() => cal.phase === 'idle');
    const out = mock.frameLog.slice(from).map((f) => f.req);
    expect(out.some((f) => f[0] === 0x02 && f[1] === 0x06 && f[2] === 0x01)).toBe(true);
    expect(out.some((f) => f[0] === 0x02 && f[1] === 0x02)).toBe(false);
    expect(device.calibrationLocked()).toBe(false);
    expect(readCalibrationFlag()).toBeNull();

    // Idle & unlocked: pagehide sends nothing.
    const mark = mock.frameLog.length;
    cal.onPageHide();
    await Promise.resolve();
    expect(mock.frameLog.length).toBe(mark);
  });
});

// ------------------------------------------------------------------ Brief §6 item 4 + G1 + S8

describe('CAL-ALL §6.4, G1 & S8: old-byte case, pre-start flush, advanced & other-profile switch, clearRecal', () => {
  it.each(WRITE_MOCK_NAMES)('%s: pre-start queued edit flushes first, post-cal edit carries calibrate=1 with no stop', async (name) => {
    const { device, mkbw, mock, cal, perf, sync } = await connectUncalibrated(name);
    await perf.load(true);
    const k0 = device.keys[0];
    expect(perf.values[k0.id]?.calibrate).toBe(0);

    // Queue an edit BEFORE Start: must be flushed before 02 06 00 with the old calibrate=0 byte.
    const preTarget = perf.values[k0.id].normalPress === 1.6 ? 1.8 : 1.6;
    expect(perf.apply([k0.id], () => ({ normalPress: preTarget }), 'pre')).toBe(1);
    expect(sync.state).toBe('pending');
    const from = mock.frameLog.length;

    await cal.start();
    const preOut = mock.frameLog.slice(from).map((f) => f.req);
    const preWriteIdx = preOut.findIndex((f) => f[0] === 0x04 && f[1] === 0x02);
    const startIdx = preOut.findIndex((f) => f[0] === 0x02 && f[1] === 0x06 && f[2] === 0x00);
    expect(preWriteIdx).toBeGreaterThan(-1);
    expect(startIdx).toBeGreaterThan(preWriteIdx);
    expect(preOut[preWriteIdx][20]).toBe(0);

    // Calibrate k0 and finish.
    const rangeMm = (perf.values[k0.id]?.axisRangeMax ?? 3500) / 1000;
    mock.simulatePress(k0.id, rangeMm);
    await until(() => cal.frame.status[k0.id] === 2);
    expect(await cal.finish()).toBe(true);
    expect(perf.values[k0.id]?.calibrate).toBe(1);

    // At once edit k0 travel: written frame carries calibrate=1, no session/board stop, no refusal.
    const postFrom = mock.frameLog.length;
    const postTarget = preTarget === 1.6 ? 1.4 : 1.6;
    expect(perf.apply([k0.id], () => ({ normalPress: postTarget }), 'post')).toBe(1);
    await sync.flush();

    const postWrites = mock.frameLog.slice(postFrom).map((f) => f.req).filter((f) => f[0] === 0x04 && f[1] === 0x02);
    expect(postWrites.length).toBeGreaterThan(0);
    expect(postWrites[0][20]).toBe(1);
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.boardStop).toBeNull();
    expect((await mock.getPerformance(k0)).calibrate).toBe(1);
    expect((await mock.getPerformance(k0)).normalPress).toBeCloseTo(postTarget, 2);
  }, 60_000);

  it('G1: calibrate then at once an advanced-key write AND a generic switch change on another profile read before the session', async () => {
    const { device, mkbw, mock, cal, sync } = await connectUncalibrated('g60');
    const adv = useAdvancedStore();
    const gsw = useGenericSwitchStore();
    const k0 = device.keys[0];
    const k1 = device.keys[1];

    // Pre-read profile 1 into perfLedger AND populate adv.perfCache for 1:k1 (via a pre-cal DKS save) with old calibrate=0.
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    await adv.load(true);
    await adv.save(
      { type: 'DKS', keys: [k1.id], keycodes: [0x04, 0, 0, 0], travels: [0xff, 0, 0, 0], dbs: [1.0, 2.5] },
      null,
    );
    await sync.flush();
    expect(mkbw.profilePerfOf(1, k0.row, k0.col)?.calibrate).toBe(0);
    expect(mkbw.profilePerfOf(1, k1.row, k1.col)?.calibrate).toBe(0);

    // Switch back to profile 0 (do NOT call adv.load(true) yet so 1:k1 stays in adv.perfCache until calibration forgets it).
    await device.switchProfile(0);
    await mkbw.waitForFactsRead();

    // Calibrate k0 and k1 on profile 0 (board-wide calibrate -> 1 across all profiles).
    await cal.start();
    mock.simulatePress(k0.id, 3.5);
    mock.simulatePress(k1.id, 3.5);
    await until(() => cal.frame.status[k0.id] === 2 && cal.frame.status[k1.id] === 2);
    expect(await cal.finish()).toBe(true);

    // G1: old profile-1 ledger entries were forgotten.
    expect(mkbw.profilePerfOf(1, k0.row, k0.col)).toBeUndefined();

    // Switch to profile 1 (read before calibration, perf.loadedProfile is still 0, adv.loadedProfile is still 1):
    // 1) At once: advanced-key write on profile 1 (fails with "changed on keyboard" if adv.perfCache kept old 1:k1 calibrate=0!).
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    expect((await adv.performanceOf(k1.id)).calibrate).toBe(1);
    await adv.save(
      { type: 'DKS', keys: [k1.id], keycodes: [0x05, 0, 0, 0], travels: [0xff, 0, 0, 0], dbs: [1.0, 2.5] },
      adv.assignments[0] ?? null,
    );
    await sync.flush();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.boardStop).toBeNull();
    expect((await mock.getPerformance(k1)).calibrate).toBe(1);
    expect((await mock.getAdvanced(k1)).type).toBe('DKS');

    // 2) At once: generic switch change on k0 of profile 1 (uses fresh perfLedger calibrate=1).
    const p1k0 = mkbw.profilePerfOf(1, k0.row, k0.col)!;
    expect(p1k0.calibrate).toBe(1);

    // Import the board's switch list so the board's existing triple is recognised as a known switch.
    expect(saveSwitchList(device.info!.boardIdHex.toLowerCase(), {
      from: 'hub.xsyd.top',
      kind: 'test',
      rows: [
        { id: p1k0.axisV2Id, rangeUm: p1k0.axisRangeMax, coefficient: p1k0.axisCoefficient, name: 'Stock', group: '', color: '' },
        { id: p1k0.axisV2Id, rangeUm: 3500, coefficient: 19000, name: 'Target', group: '', color: '' },
      ],
    })).toBe(true);
    try {
      const plan = gsw.planGenericSwitch([k0.id], {
        origin: 'list',
        rangeUm: 3500,
        coefficient: 19000,
        assign: null,
      });
      expect(plan.refusal).toBeNull();
      expect(plan.keys.length).toBe(1);
      expect(plan.keys[0].expected.calibrate).toBe(1);

      const res = await gsw.applyGenericSwitch(plan, { replaced: true });
      expect(res.ok, JSON.stringify(res)).toBe(true);
      expect(res.saved).toEqual([k0.id]);
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.boardStop).toBeNull();
      expect((await mock.getPerformance(k0)).calibrate).toBe(1);
      expect((await mock.getPerformance(k0)).axisRangeMax).toBe(3500);
    } finally {
      removeSwitchList(device.info!.boardIdHex.toLowerCase());
    }
  }, 60_000);

  it('S8: Finish clears perf.recalKeys for calibrated keys only; Cancel leaves recalKeys intact', async () => {
    const { device, mock, cal, perf } = await connectUncalibrated('g60');
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    perf.addRecal([k0.id, k1.id]);
    expect(perf.recalKeys).toEqual([k0.id, k1.id]);

    // Cancel keeps recalKeys.
    await cal.start();
    mock.simulatePress(k0.id, 3.5);
    await until(() => cal.frame.status[k0.id] === 2);
    expect(await cal.cancel()).toBe(true);
    mock.simulatePress(k0.id, 0);
    expect(perf.recalKeys).toEqual([k0.id, k1.id]);

    // Finish clears only k1 (newly calibrated in this session) and keeps k0.
    await cal.start();
    mock.simulatePress(k1.id, 3.5);
    await until(() => cal.frame.status[k1.id] === 2);
    expect(await cal.finish()).toBe(true);
    expect(cal.lastSaved).toEqual([k1.id]);
    expect(perf.recalKeys).toEqual([k0.id]);
  });
});

// ------------------------------------------------------------------ Brief §6 items 5 & 10 + G5: board sizes & no literal 64

describe('CAL-ALL §6.5, §6.10 & G5: 61, 66, 81 and 108-key boards, row 0, no hardcoded 64', () => {
  it('G5 on 61-key board (g60): unused padding slots are never counted as uncalibrated', async () => {
    const { device, cal } = await connectGeneric('g60');
    expect(device.keys.length).toBe(61);
    await cal.refresh();
    expect(cal.total).toBe(61);
    expect(cal.calibratedCount).toBe(61);
    expect(cal.uncalibratedCount).toBe(0);
    expect(cal.newCount).toBe(0);
  });

  it('81-key board (g75) with row 0: row-0 key and last key id (80) calibrate, latch, count and appear in lastSaved', async () => {
    const { device, mock, cal } = await connectUncalibrated('g75');
    expect(device.rows).toContain(0);
    expect(device.keys.length).toBe(81);
    const row0Key = device.keys.find((k) => k.row === 0)!;
    const lastKey = device.keys[device.keys.length - 1];
    expect(lastKey.id).toBe(80);

    await cal.start();
    mock.simulatePress(row0Key.id, 3.5);
    mock.simulatePress(lastKey.id, 3.5);
    await until(() => cal.frame.status[row0Key.id] === 2 && cal.frame.status[lastKey.id] === 2);

    expect(cal.total).toBe(81);
    expect(cal.newCount).toBe(2);
    expect(cal.isNew(row0Key.id)).toBe(true);
    expect(cal.isNew(lastKey.id)).toBe(true);
    expect(cal.peakRoute.length).toBeGreaterThanOrEqual(81);
    expect(cal.peakRoute[lastKey.id]).toBeGreaterThanOrEqual(3150);

    expect(await cal.finish()).toBe(true);
    expect(cal.lastSaved).toEqual([row0Key.id, lastKey.id]);
    expect(cal.calibratedCount).toBe(2);
    expect(cal.uncalibratedCount).toBe(79);
  });

  it.each([
    { label: '66-key', colsPerRow: 11, expectedKeys: 66 },
    { label: '108-key', colsPerRow: 18, expectedKeys: 108 },
  ])('$label board: array sizing, counts, peakRoute and lastSaved work past id 63', async ({ colsPerRow, expectedKeys }) => {
    // Build a synthetic layout on top of g75 with 6 rows * colsPerRow keys (ids 0..expectedKeys-1).
    const statusByPos = new Map<string, number>();
    const routeByPos = new Map<string, number>();
    let calibrating = false;
    const newly = new Set<string>();

    const styleRow = (row: number): number[] => {
      const reply = new Array<number>(64).fill(0);
      reply[0] = 0x03; reply[1] = 0x05; reply[2] = row;
      for (let c = 0; c < colsPerRow; c++) {
        const packed = encodeLayoutStyleEntry({ x: c, y: row, ratio: 1 });
        reply[3 + c * 2] = packed & 0xff;
        reply[4 + c * 2] = (packed >>> 8) & 0xff;
      }
      return reply;
    };

    const keymapRow = (layer: number, row: number): number[] => {
      const reply = new Array<number>(64).fill(0);
      reply[0] = 0x03; reply[1] = 0x01; reply[2] = layer; reply[3] = row;
      for (let c = 0; c < colsPerRow; c++) {
        const code = 0x04 + ((row * colsPerRow + c) % 26);
        reply[4 + c * 2] = code & 0xff;
        reply[5 + c * 2] = (code >>> 8) & 0xff;
      }
      return reply;
    };

    const perfReply = (row: number, col: number): number[] => {
      const calByte = statusByPos.get(`${row},${col}`) ? 1 : 0;
      const reply = new Array<number>(64).fill(0);
      reply[0] = 0x04; reply[1] = 0x01; reply[2] = row; reply[3] = col;
      reply[4] = 0; // mode
      reply[5] = 0xd0; reply[6] = 0x07; // 2000 um normalPress
      reply[7] = 0xd0; reply[8] = 0x07; // 2000 um normalRelease
      reply[9] = 0x2c; reply[10] = 0x01; // 300 um rtFirstTouch
      reply[11] = 0x2c; reply[12] = 0x01; // 300 um rtPress
      reply[13] = 0x2c; reply[14] = 0x01; // 300 um rtRelease
      reply[19] = 0x20; // axis
      reply[20] = calByte;
      reply[21] = 0x01; reply[22] = 0x00; // axisV2Id = 1
      reply[23] = 0xac; reply[24] = 0x0d; // 3500 um
      reply[25] = 0x00; reply[26] = 0x48; // coef 18432
      return reply;
    };

    const advReply = (row: number, col: number): number[] => {
      const reply = new Array<number>(64).fill(0);
      reply[0] = 0x06; reply[1] = 0x01; reply[2] = row; reply[3] = col;
      return reply;
    };

    const mock = createGenericMock('g75', {
      latencyMs: 0,
      overrideReply: (req) => {
        const [f, op, a, b] = req;
        if (f === 0x03 && op === 0x05 && GENERIC_ROWS.includes(a as 0 | 1 | 2 | 3 | 4 | 5)) return styleRow(a);
        if (f === 0x03 && op === 0x01) return keymapRow(a, b);
        if (f === 0x04 && op === 0x01) return perfReply(a, b);
        if (f === 0x06 && op === 0x01) return advReply(a, b);
        if (f === 0x02 && op === 0x06 && a === 0x00) {
          calibrating = true;
          newly.clear();
          return [0x02, 0x06, 0x00];
        }
        if (f === 0x02 && op === 0x06 && a === 0x01) {
          calibrating = false;
          for (const k of newly) statusByPos.set(k, 1);
          newly.clear();
          return [0x02, 0x06, 0x01];
        }
        if (f === 0x04 && op === 0x03) {
          const reply = new Array<number>(64).fill(0);
          reply[0] = 0x04; reply[1] = 0x03; reply[2] = a; reply[3] = b;
          for (let c = 0; c < colsPerRow; c++) {
            const pk = `${b},${c}`;
            const route = routeByPos.get(pk) ?? 0;
            let val = 0;
            if (a === 0) val = 2600 + Math.round(route * 0.45);
            else if (a === 1) val = route;
            else if (a === 2) val = calibrating ? (newly.has(pk) ? 2 : (statusByPos.get(pk) ?? 0)) : (statusByPos.get(pk) ?? 0);
            reply[4 + c * 2] = val & 0xff;
            reply[5 + c * 2] = (val >>> 8) & 0xff;
          }
          return reply;
        }
        return undefined;
      },
    });

    tracker.freshPinia();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await (device as unknown as { adoptFromFirmware(t: GenericMockTransport, isDemo: boolean): Promise<void> }).adoptFromFirmware(mock, true);
    await waitForAutoWrites(mkbw);

    const cal = useCalibrationStore();
    expect(device.keys.length).toBe(expectedKeys);
    expect(cal.total).toBe(expectedKeys);
    expect(cal.frame.status.length).toBe(expectedKeys);
    expect(cal.peakRoute.length).toBe(expectedKeys);

    const last = device.keys[expectedKeys - 1];
    expect(last.id).toBe(expectedKeys - 1);

    await cal.start();
    const lastPk = `${last.row},${last.col}`;
    routeByPos.set(lastPk, 3400);
    newly.add(lastPk);
    await until(() => cal.frame.status[last.id] === 2);

    expect(cal.newCount).toBe(1);
    expect(cal.calibratedCount).toBe(1);
    expect(cal.uncalibratedCount).toBe(expectedKeys - 1);
    expect(cal.peakRoute[last.id]).toBe(3400);
    expect(cal.isNew(last.id)).toBe(true);

    expect(await cal.finish()).toBe(true);
    expect(cal.lastSaved).toEqual([last.id]);
    expect(cal.calibratedCount).toBe(1);
    expect(cal.uncalibratedCount).toBe(expectedKeys - 1);
  }, 60_000);
});

// ------------------------------------------------------------------ Brief §6 item 6 + S4 + G2 + tailError

describe('CAL-ALL §6.6, S4, G2 & tailError: every A4 quirk, retries, and tail failures', () => {
  it('calTimeout: "start" stops calibration, runs G2 tail, unlocks, leaves keyboard editable', async () => {
    const { device, mkbw, mock, cal, perf, sync } = await connectUncalibrated('g60', { calTimeout: 'start' });
    await perf.load(true);

    await cal.start();
    expect(cal.phase).toBe('idle');
    expect(cal.stopFailed).toBe(false);
    expect(cal.error).toBe(tr('mkbw.readWhy.timeout'));
    expect(device.calibrationLocked()).toBe(false);
    expect(readCalibrationFlag()).toBeNull();
    expect(perf.loadedProfile).toBe(0);

    // G2: keyboard is immediately editable without Lock 2 / session stop.
    const k0 = device.keys[0];
    expect(perf.apply([k0.id], () => ({ normalPress: 1.5 }), 'after')).toBe(1);
    await sync.flush();
    expect(mkbw.sessionStop).toBeNull();
    expect((await mock.getPerformance(k0)).normalPress).toBeCloseTo(1.5, 2);
  });

  it('calTimeout: "stop" sets stopFailed + lock; retryStop() stops, runs G2 tail, leaves keyboard editable', async () => {
    const { device, mkbw, mock, cal, perf, sync } = await connectUncalibrated('g60', { calTimeout: 'stop' });
    await perf.load(true);
    const k0 = device.keys[0];

    await cal.start();
    mock.simulatePress(k0.id, 3.5);
    await until(() => cal.frame.status[k0.id] === 2);

    // First stop drops -> stopFailed, lock stays on, flag kept.
    expect(await cal.finish()).toBe(false);
    expect(cal.stopFailed).toBe(true);
    expect(cal.phase).toBe('idle');
    expect(device.calibrationLocked()).toBe(true);
    expect(readCalibrationFlag()).not.toBeNull();

    // Edits refused cleanly with device.calibrating and no session stop while stopFailed.
    perf.apply([k0.id], () => ({ normalPress: 1.4 }), 'blocked');
    await sync.flush();
    expect(mkbw.sessionStop).toBeNull();

    // "Try again" (retryStop) stops calibration and runs G2 tail.
    expect(await cal.retryStop()).toBe(true);
    expect(cal.stopFailed).toBe(false);
    expect(cal.phase).toBe('idle');
    expect(device.calibrationLocked()).toBe(false);
    expect(readCalibrationFlag()).toBeNull();
    expect(perf.values[k0.id]?.calibrate).toBe(1);

    // Now editable with fresh calibrate=1!
    expect(perf.apply([k0.id], () => ({ normalPress: 1.5 }), 'after')).toBe(1);
    await sync.flush();
    expect(mkbw.sessionStop).toBeNull();
    expect((await mock.getPerformance(k0)).normalPress).toBeCloseTo(1.5, 2);
  });

  it('calSilent: refresh fails without closing; poll retries 3x then stops + G2 tail, leaving keyboard editable', async () => {
    const { device, mkbw, mock, cal, perf, sync } = await connectGeneric('g60', { calSilent: true });
    await cal.refresh();
    expect(cal.loaded).toBe(false);
    expect(cal.error).toBe(tr('mkbw.readWhy.timeout'));
    expect(device.connected).toBe(true);

    // Start without refresh: poll tries 04 03 02 3 times (S4), stops calibration, runs G2 tail.
    const from = mock.frameLog.length;
    await cal.start();
    await until(() => cal.phase === 'idle');

    const calReads = mock.frameLog.slice(from).map((f) => f.req).filter((f) => f[0] === 0x04 && f[1] === 0x03 && f[2] === 2);
    expect(calReads.length).toBe(3);
    expect(cal.stopFailed).toBe(false);
    expect(cal.error).toBe(tr('mkbw.readWhy.timeout'));
    expect(device.calibrationLocked()).toBe(false);
    expect(readCalibrationFlag()).toBeNull();
    expect(perf.loadedProfile).toBe(0);

    const k0 = device.keys[0];
    expect(perf.apply([k0.id], () => ({ normalPress: 1.4 }), 'after')).toBe(1);
    await sync.flush();
    expect(mkbw.sessionStop).toBeNull();
  });

  it('calResets: start clears calibrate, only pressed keys survive in lastSaved and post-stop frame', async () => {
    const { device, mkbw, mock, cal, perf, sync } = await connectGeneric('g60', { calResets: true });
    const k0 = device.keys[0];

    await cal.start();
    mock.simulatePress(k0.id, 3.5);
    await until(() => cal.frame.status[k0.id] === 2);
    expect(await cal.finish()).toBe(true);

    expect(cal.lastSaved).toEqual([k0.id]);
    expect(cal.calibratedCount).toBe(1);
    expect(cal.uncalibratedCount).toBe(device.keys.length - 1);
    expect(perf.values[k0.id]?.calibrate).toBe(1);
    expect(perf.values[device.keys[1].id]?.calibrate).toBe(0);

    expect(perf.apply([k0.id], () => ({ normalPress: 1.5 }), 'after')).toBe(1);
    await sync.flush();
    expect(mkbw.sessionStop).toBeNull();
  });

  it('calNeverNew: Finish succeeds with empty lastSaved and unlocks', async () => {
    const { device, mkbw, mock, cal, perf, sync } = await connectUncalibrated('g60', { calNeverNew: true });
    const k0 = device.keys[0];
    await cal.start();
    mock.simulatePress(k0.id, 3.5);
    await until(() => cal.peakRoute[k0.id] >= 3150);
    expect(cal.newCount).toBe(0);

    expect(await cal.finish()).toBe(true);
    expect(cal.lastSaved).toEqual([]);
    expect(cal.stopFailed).toBe(false);
    expect(device.calibrationLocked()).toBe(false);

    expect(perf.apply([k0.id], () => ({ normalPress: 1.5 }), 'after')).toBe(1);
    await sync.flush();
    expect(mkbw.sessionStop).toBeNull();
  });

  it('calOdd: odd statuses (3, 255, 0x0102) count as calibrated, never newly calibrated', async () => {
    const { device, mkbw, mock, cal, perf, sync } = await connectUncalibrated('g60', { calOdd: true });
    await cal.refresh();
    // First 3 keys carry odd statuses 3, 255, 0x0102.
    expect(cal.frame.status[0]).toBe(3);
    expect(cal.frame.status[1]).toBe(255);
    expect(cal.frame.status[2]).toBe(0x0102);
    expect(cal.calibratedCount).toBe(3);
    expect(cal.newCount).toBe(0);
    expect(cal.uncalibratedCount).toBe(device.keys.length - 3);

    await cal.start();
    const k3 = device.keys[3];
    mock.simulatePress(k3.id, 3.5);
    await until(() => cal.frame.status[k3.id] === 2);
    expect(cal.newCount).toBe(1);

    expect(await cal.finish()).toBe(true);
    expect(cal.lastSaved).toEqual([k3.id]);
    expect(cal.calibratedCount).toBe(4);
    expect(device.calibrationLocked()).toBe(false);

    expect(perf.apply([k3.id], () => ({ normalPress: 1.5 }), 'after')).toBe(1);
    await sync.flush();
    expect(mkbw.sessionStop).toBeNull();
  });

  it('S4: 2 transient timeouts on a poll read recover; Cancel during retry exits without waiting for all 3 tries', async () => {
    const { device, mock, cal } = await connectGeneric('g60');
    let drops = 2;
    activeMut = (req, res) => {
      if (req[0] === 0x04 && req[1] === 0x03 && req[2] === 2 && req[3] === device.rows[0] && drops > 0) {
        drops--;
        return null;
      }
      return res;
    };

    await cal.start();
    await until(() => cal.loaded && drops === 0);
    expect(cal.phase).toBe('running');
    expect(cal.error).toBeNull();

    // Now block the next poll read with a deferred timeout and press Cancel during try 1: must NOT try attempts 2 & 3.
    let resolveDrop!: () => void;
    let pollAttempts = 0;
    const origGetAxis = mock.getAxisData.bind(mock);
    vi.spyOn(mock, 'getAxisData').mockImplementation(async (type, row) => {
      if (type === 'calibration' && row === device.rows[0] && cal.phase === 'running') {
        pollAttempts++;
        await new Promise<void>((r) => { resolveDrop = r; });
        throw new TransportTimeoutError([0x04, 0x03, 2, row]);
      }
      return origGetAxis(type, row);
    });

    await until(() => pollAttempts === 1);
    const cancelP = cal.cancel();
    resolveDrop();
    expect(await cancelP).toBe(true);
    expect(pollAttempts).toBe(1);
    expect(cal.phase).toBe('idle');
  });

  it('tail failure: perf.load(true) error sets tailError while Finish still resolves true and stopFailed is false', async () => {
    const { device, mock, cal, perf } = await connectUncalibrated('g60');
    await cal.start();
    mock.simulatePress(0, 3.5);
    await until(() => cal.frame.status[0] === 2);

    // Fail 04 01 during the post-stop perf.load(true) tail.
    activeMut = (req, res) => (req[0] === 0x04 && req[1] === 0x01 ? null : res);

    expect(await cal.finish()).toBe(true);
    expect(cal.phase).toBe('idle');
    expect(cal.stopFailed).toBe(false);
    expect(perf.loadError).not.toBeNull();
    expect(cal.tailError).toBe(`${tr('perf.loadFailed')} ${perf.loadError}`);
    expect(device.calibrationLocked()).toBe(false);
    expect(readCalibrationFlag()).toBeNull();

    // No values: nothing can be edited, so nothing reaches the lock and no session stop follows.
    const mkbw = useMkbwStore();
    const k0 = device.keys[0];
    expect(perf.values[k0.id]).toBeUndefined();
    const from = mock.frameLog.length;
    expect(perf.apply([k0.id], () => ({ normalPress: 1.4 }), 'no values')).toBe(0);
    await useSyncStore().flush();
    expect(mock.frameLog.slice(from).some((f) => f.req[0] === 0x04 && f.req[1] === 0x02)).toBe(false);
    expect(mkbw.sessionStop).toBeNull();

    // "Reload" (the Travel page's button) brings editing back.
    activeMut = null;
    await perf.load(true);
    expect(perf.loadError).toBeNull();
    expect(perf.apply([k0.id], () => ({ normalPress: 1.4 }), 'after reload')).toBe(1);
    await useSyncStore().flush();
    expect([mkbw.sessionStop, mkbw.boardStop]).toEqual([null, null]);
    expect((await mock.getPerformance(k0)).normalPress).toBeCloseTo(1.4, 2);
  });
});
