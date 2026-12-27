// CAL-ALL piece (b) — store refusals (S3 / §6.3), G3 edits between flush & start and during session,
// A1 entry-point refusals (all user actions refuse with device.calibrating while automatic facts reads work),
// and A2 compareAfterRestore (both branches) + §6.8 replug check & restore after calibration.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WriteDenyEntry } from '../src/protocol';

const mockDenylist = vi.hoisted(() => [] as WriteDenyEntry[]);
vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: mockDenylist };
});

import { GenericMockTransport, createGenericMock } from '../src/protocol';
import { encodePerformance } from '../src/protocol/codec';
import type { GenericMockName, GenericMockQuirks } from '../src/protocol/mockGeneric';
import { removeSwitchList, saveSwitchList } from '../src/swl';
import { useDeviceStore } from '../src/stores/device';
import { useCalibrationStore } from '../src/stores/calibration';
import { usePerformanceStore } from '../src/stores/performance';
import { useGenericSwitchStore } from '../src/stores/genericSwitch';
import { useLiveStore } from '../src/stores/live';
import { MKBW_RECORD_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwBackup, MkbwRecord } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { useToast } from '../src/components/ui/toast';
import { compareAfterRestore } from '../src/lib/mkbwRestore';
import type { RestoreProfileData } from '../src/lib/mkbwRestore';
import type { Performance } from '../src/protocol';
import { readCalibrationFlag } from '../src/data/calibrationFlag';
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

const toasts = () => useToast().items.value.map((i) => i.text);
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

async function connectGeneric(name: GenericMockName = 'g60', quirks?: GenericMockQuirks) {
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
    live: useLiveStore(),
    gsw: useGenericSwitchStore(),
  };
}

async function connectUncalibrated(name: 'g60' | 'g75' = 'g60') {
  const seed = createGenericMock(name, { latencyMs: 0, quirks: { calResets: true } });
  await seed.getDeviceInfo();
  await seed.getProtocolVersion();
  seed.setSupport('generic');
  seed.grantGenericWrites(['perf']);
  await seed.startCalibration();
  await seed.stopCalibration();
  const mock = seed.reconnect({ latencyMs: 0 });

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

function makePerf(overrides: Partial<Performance> = {}): Performance {
  return {
    mode: 0,
    normalPress: 2.0,
    normalRelease: 2.0,
    rtFirstTouch: 0.3,
    rtPress: 0.3,
    rtRelease: 0.3,
    pressDeadStroke: 0,
    releaseDeadStroke: 0,
    axis: 32,
    calibrate: 1,
    axisV2Id: 1,
    axisRangeMax: 3310,
    axisCoefficient: 18432,
    ...overrides,
  };
}

function makeProfileData(perfMap: Map<string, Performance>): RestoreProfileData {
  return {
    profile: 0,
    select: null,
    profileNames: new Map(),
    lightBase: new Map(),
    palette: new Map(),
    ledPages: new Map(),
    keymap: new Map(),
    perf: perfMap,
    advanced: new Map(),
    rgbSleep: null,
  };
}

function setBackupPerf(backup: MkbwBackup, cell: string, patch: Partial<Performance>): void {
  const [row, col] = cell.split(',').map(Number);
  const next: Performance = { ...backup.perf[cell].value, ...patch };
  const frame = encodePerformance({ row, col }, next);
  frame[1] = 0x01;
  backup.perf[cell] = { value: next, hex: frame.map((b) => (b & 0xff).toString(16).padStart(2, '0')).join(' ') };
}

beforeEach(() => {
  localStorage.clear();
  clearToasts();
  installLocks();
  fakeProfilePollInterval();
  setLocale('vi');
  patchMock();
});

afterEach(async () => {
  activeMut = null;
  mockDenylist.length = 0;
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

// ------------------------------------------------------------------ Brief §6 item 3: start refusals & post-flush refusal

describe('CAL-ALL §6.3: startRefusal and start() refuse with 0 frames', () => {
  it('refuses while writes are off, without calling the keyboard view only (G8)', async () => {
    const { mkbw, mock, cal } = await connectGeneric('g60');
    mkbw.writesEnabled = false;
    mock.endGenericWrites();
    mkbw.refresh();

    expect(cal.startRefusal).toBe(tr('device.busy'));
    const from = mock.frameLog.length;
    await cal.start();
    expect(mock.frameLog.length).toBe(from);
    expect(cal.phase).toBe('idle');
    expect(cal.error).toBe(tr('device.busy'));
    expect(readCalibrationFlag()).toBeNull();
  });

  it('refuses while a blocking journal entry exists', async () => {
    const { mkbw, mock, cal } = await connectGeneric('g60');
    const recKey = `${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`;
    const rec = JSON.parse(localStorage.getItem(recKey)!) as MkbwRecord;
    rec.journal.push({
      id: 'other:1',
      profile: 0,
      kind: 'perf',
      applied: 'onCommit',
      state: 'uncertain',
      targets: [{ target: 'perf:1,0', before: makePerf() }],
    });
    localStorage.setItem(recKey, JSON.stringify(rec));
    mkbw.refresh();

    expect(cal.startRefusal).toBe(tr('mkbw.refusal.journalBlocking', { k: 1 }));
    const from = mock.frameLog.length;
    await cal.start();
    expect(mock.frameLog.length).toBe(from);
    expect(cal.phase).toBe('idle');
    expect(readCalibrationFlag()).toBeNull();
  });

  it('refuses while restore is running with mkbw.restore.running', async () => {
    const { mkbw, mock, cal } = await connectGeneric('g60');
    let releaseRead!: () => void;
    const origGetPerf = mock.getPerformance.bind(mock);
    let paused = false;
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      if (!paused) {
        paused = true;
        await new Promise<void>((r) => { releaseRead = r; });
      }
      return origGetPerf(pos);
    });

    const restoreP = mkbw.restoreFromBaseline(0);
    await until(() => mkbw.restoreRunning && typeof releaseRead === 'function');

    expect(cal.startRefusal).toBe(tr('mkbw.restore.running'));
    const beforeCal = mock.frameLog.filter((f) => f.req[0] === 0x02 && f.req[1] === 0x06).length;
    await cal.start();
    expect(mock.frameLog.filter((f) => f.req[0] === 0x02 && f.req[1] === 0x06).length).toBe(beforeCal);
    expect(cal.phase).toBe('idle');

    releaseRead();
    await restoreP;
  });

  it('refuses while a switch change is running with mkbw.refusal.switching', async () => {
    const { mkbw, mock, cal } = await connectGeneric('g60');
    const release = mkbw.beginSwitchOp();
    expect(release).not.toBeNull();

    expect(cal.startRefusal).toBe(tr('mkbw.refusal.switching'));
    const from = mock.frameLog.length;
    await cal.start();
    expect(mock.frameLog.length).toBe(from);
    expect(cal.phase).toBe('idle');
    release!();
  });

  it('refuses while a backup / facts read is running with refusalReason("perf")', async () => {
    tracker.freshPinia();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const cal = useCalibrationStore();

    let releaseBackup!: () => void;
    let blocked = false;
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const origGetPerf = mock.getPerformance.bind(mock);
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      if (!blocked) {
        blocked = true;
        await new Promise<void>((r) => { releaseBackup = r; });
      }
      return origGetPerf(pos);
    });

    await (device as unknown as { adoptFromFirmware(t: GenericMockTransport, isDemo: boolean): Promise<void> }).adoptFromFirmware(mock, true);
    await until(() => mkbw.backupReading && typeof releaseBackup === 'function');

    expect(cal.startRefusal).toBe(mkbw.refusalReason('perf'));
    expect(cal.startRefusal).toBe(tr('mkbw.auto.reading'));
    await cal.start();
    expect(mock.frameLog.some((f) => f.req[0] === 0x02 && f.req[1] === 0x06)).toBe(false);
    expect(cal.phase).toBe('idle');

    releaseBackup();
    await waitForAutoWrites(mkbw);
    expect(cal.startRefusal).toBeNull();
  });

  it('refuses while a write awaits read-back (grant.pending non-empty)', async () => {
    const { device, mock, cal } = await connectGeneric('g60');
    const k0 = device.keys[0];
    const p = await mock.getPerformance(k0);
    // Send one write through the transport without calling ackReadBack so grant.pending.size === 1 while #beforeGenericSend === null.
    mock.setGenericBeforeSend(() => undefined);
    try {
      await mock.setPerformance(k0, { ...p, normalPress: 1.5 });
    } finally {
      mock.setGenericBeforeSend(null);
    }

    const from = mock.frameLog.length;
    expect(cal.startRefusal).not.toBeNull();
    await cal.start();
    expect(mock.frameLog.length).toBe(from);
    expect(cal.phase).toBe('idle');
    expect(readCalibrationFlag()).toBeNull();
  });

  it('refuses during a session stop and during a board stop', async () => {
    const { device, mkbw, mock, cal, perf, sync } = await connectGeneric('g60', { echoOnly: true });
    await perf.load(true);
    // Trigger a board stop via echoOnly write mismatch.
    perf.apply([device.keys[0].id], () => ({ normalPress: 1.4 }), 'mismatch');
    await sync.flush().catch(() => undefined);
    expect(mkbw.boardStop).not.toBeNull();

    const from = mock.frameLog.length;
    expect(cal.startRefusal).toBe(mkbw.refusalReason('perf'));
    await cal.start();
    expect(mock.frameLog.length).toBe(from);
    expect(cal.phase).toBe('idle');

    // Separate connection (clear persisted board stop from localStorage first) with session stop (timeout on first write).
    localStorage.clear();
    const s2 = await connectGeneric('g60');
    await s2.perf.load(true);
    activeMut = (req, res) => (req[0] === 0x04 && req[1] === 0x02 ? null : res);
    s2.perf.apply([s2.device.keys[0].id], () => ({ normalPress: 1.4 }), 'timeout');
    await s2.sync.flush().catch(() => undefined);
    expect(s2.mkbw.sessionStop).not.toBeNull();

    const from2 = s2.mock.frameLog.length;
    expect(s2.cal.startRefusal).toBe(tr('mkbw.refusal.sessionStopped'));
    await s2.cal.start();
    expect(s2.mock.frameLog.length).toBe(from2);
    expect(s2.cal.phase).toBe('idle');
  });

  it('refuses on a denylisted board with 0 frames', async () => {
    mockDenylist.push({
      board: '00f00001',
      reason: 'known firmware issue',
      since: '2026-12-27',
    });
    tracker.freshPinia();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const cal = useCalibrationStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    const mock = device.transport as GenericMockTransport;

    expect(mkbw.denyEntry).not.toBeNull();
    expect(cal.startRefusal).toBe(tr('calibration.readOnly'));
    const from = mock.frameLog.length;
    await cal.start();
    expect(mock.frameLog.length).toBe(from);
    expect(cal.phase).toBe('idle');
    expect(readCalibrationFlag()).toBeNull();
  });

  it('refuses when perf feature is off (unknown rtPrecision on gmiss and profileCount=6 on godd)', async () => {
    tracker.freshPinia();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const cal = useCalibrationStore();
    await device.connectGenericMock('gmiss', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    const mock = device.transport as GenericMockTransport;

    expect(cal.startRefusal).toBe(tr('calibration.readOnly'));
    const from = mock.frameLog.length;
    await cal.start();
    expect(mock.frameLog.length).toBe(from);
    expect(cal.phase).toBe('idle');
    expect(readCalibrationFlag()).toBeNull();

    // godd with default profileCount=6: writesActive may be true for rgbSleep, but perf is off -> refused with 0 frames.
    const g2 = await connectGeneric('godd');
    expect(g2.mkbw.canWriteKind('perf')).toBe(false);
    expect(g2.cal.startRefusal).toBe(tr('mkbw.feat.profiles', { n: 6 }));
    const from2 = g2.mock.frameLog.length;
    await g2.cal.start();
    expect(g2.mock.frameLog.length).toBe(from2);
    expect(g2.cal.phase).toBe('idle');
  });

  it('post-flush refusal: if writes turn off during the pre-start flush, nothing is sent, no flag stays, phase returns to idle', async () => {
    const { mkbw, mock, cal, sync } = await connectGeneric('g60');
    vi.spyOn(sync, 'flush').mockImplementationOnce(async () => {
      mkbw.writesEnabled = false;
      mock.endGenericWrites();
      mkbw.refresh();
    });

    const from = mock.frameLog.length;
    await cal.start();
    expect(mock.frameLog.length).toBe(from);
    expect(cal.phase).toBe('idle');
    expect(cal.error).toBe(tr('device.busy'));
    expect(readCalibrationFlag()).toBeNull();
  });

  it('refuses while a facts-chain task (probeFeatures) runs even when writes are already enabled', async () => {
    const { mkbw, mock, cal } = await connectGeneric('g60');
    let releaseProbe!: () => void;
    let blocked = false;
    const origGetPerf = mock.getPerformance.bind(mock);
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      if (!blocked) {
        blocked = true;
        await new Promise<void>((r) => { releaseProbe = r; });
      }
      return origGetPerf(pos);
    });

    const probeP = mkbw.probeFeatures();
    await until(() => mkbw.factsTaskRunning && typeof releaseProbe === 'function');

    expect(cal.startRefusal).toBe(tr('device.busy'));
    const beforeCal = mock.frameLog.filter((f) => f.req[0] === 0x02 && f.req[1] === 0x06).length;
    await cal.start();
    expect(mock.frameLog.filter((f) => f.req[0] === 0x02 && f.req[1] === 0x06).length).toBe(beforeCal);
    expect(cal.phase).toBe('idle');

    releaseProbe();
    await probeP;
    expect(cal.startRefusal).toBeNull();
  });

  it('an edit still being written never makes the page say view only', async () => {
    const { device, mock, cal, perf, sync } = await connectGeneric('g60');
    await perf.load(true);
    const seen = new Set<string | null>();
    let writes = 0;
    // Read at every write frame, where the transport itself does refuse a start.
    const off = mock.onPacketRaw((dir, bytes) => {
      if (dir !== 'out' || bytes[0] !== 0x04 || bytes[1] !== 0x02) return;
      writes++;
      expect(mock.genericCalibrationStartRefusal()).not.toBeNull();
      device.statsTick++;
      seen.add(cal.startRefusal);
    });
    expect(perf.apply([device.keys[0].id], () => ({ normalPress: 1.5 }), 'edit')).toBe(1);
    await sync.flush();
    off();
    expect(writes).toBeGreaterThan(0);
    expect([...seen]).toEqual([null]);
    expect(cal.startRefusal).toBeNull();
  });

  it('startRefusal stays null during an active session and updates immediately on Finish / stopFailed / retryStop', async () => {
    const { cal } = await connectGeneric('g60', { calTimeout: 'stop' });
    expect(cal.startRefusal).toBeNull();

    await cal.start();
    expect(cal.phase).toBe('running');
    expect(cal.startRefusal).toBeNull();

    // First stop drops -> returns to idle with stopFailed -> immediately reports the stop that is owed (G7).
    expect(await cal.finish()).toBe(false);
    expect(cal.phase).toBe('idle');
    expect(cal.stopFailed).toBe(true);
    expect(cal.startRefusal).toBe(tr('calibration.leftStopFailed'));

    // retryStop succeeds -> returns to idle -> immediately clears startRefusal without waiting for statsTick.
    expect(await cal.retryStop()).toBe(true);
    expect(cal.phase).toBe('idle');
    expect(cal.stopFailed).toBe(false);
    expect(cal.startRefusal).toBeNull();
  });
});

// ------------------------------------------------------------------ G3: edits between flush and start, and during session

describe('CAL-ALL G3: edits refused cleanly with device.calibrating and no session stop', () => {
  it('edit pressed between flush and 02 06 00 is refused while pre-start queued job still flushes', async () => {
    const { device, mkbw, mock, cal, perf, sync } = await connectGeneric('g60');
    await perf.load(true);
    const k0 = device.keys[0];
    const k1 = device.keys[1];

    // Queue k0 edit BEFORE Start.
    expect(perf.apply([k0.id], () => ({ normalPress: 1.5 }), 'pre')).toBe(1);

    // Pause flush once so we can press a new edit on k1 right between Start and 02 06 00.
    let releaseGate!: () => void;
    let enteredWrite = false;
    const origSetPerf = mock.setPerformance.bind(mock);
    vi.spyOn(mock, 'setPerformance').mockImplementationOnce(async (pos, val) => {
      enteredWrite = true;
      await new Promise<void>((r) => { releaseGate = r; });
      return origSetPerf(pos, val);
    });

    const startP = cal.start();
    await until(() => enteredWrite && cal.phase === 'starting');

    // Edit pressed NOW (while phase === 'starting') -> refused with device.calibrating, 0 frames, no session stop!
    perf.apply([k1.id], () => ({ normalPress: 1.3 }), 'mid-start');
    expect(toasts()).toContain(tr('device.calibrating'));
    await expect(device.switchProfile(1)).rejects.toThrow(tr('device.calibrating'));
    await expect(device.renameProfile(0, 'Blocked')).rejects.toThrow(tr('device.calibrating'));

    releaseGate();
    await startP;

    expect(cal.phase).toBe('running');
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.boardStop).toBeNull();
    // Pre-start job on k0 DID flush, while k1 was refused.
    expect((await mock.getPerformance(k0)).normalPress).toBeCloseTo(1.5, 2);
    expect((await mock.getPerformance(k1)).normalPress).not.toBeCloseTo(1.3, 2);

    // Edit pressed during 'running' and direct runGenericBatch -> refused with device.calibrating, 0 write frames, no session stop.
    const mark = mock.frameLog.length;
    perf.apply([k1.id], () => ({ normalPress: 1.3 }), 'during-run');
    const batchOk = await sync.runGenericBatch([{
      key: 'direct:perf',
      kind: 'perf',
      group: 1,
      profile: 0,
      label: 'direct',
      targets: [{ target: `perf:${k1.row},${k1.col}`, before: await mock.getPerformance(k1) }],
      write: async (t) => { await t.setPerformance(k1, { ...(await mock.getPerformance(k1)), normalPress: 1.3 }); },
      verify: async () => true,
    }]);
    expect(batchOk).toBe(false);
    expect(mock.frameLog.slice(mark).some((f) => f.req[0] === 0x04 && f.req[1] === 0x02)).toBe(false);
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.boardStop).toBeNull();

    expect(await cal.cancel()).toBe(true);
  });
});

// ------------------------------------------------------------------ A1: every user entry point refuses during calibration

describe('CAL-ALL A1: all user entry points refuse with device.calibrating and 0 frames during a session', () => {
  it('refuses restore x3, rebackup, probeFeatures, retryFactsRead, runReplugCheck, keepCurrentValues, beginSwitchOp, genericSwitch and live.start', async () => {
    const { device, mkbw, mock, cal, perf, live, gsw } = await connectGeneric('g60');
    await perf.load(true);
    const baseline = mkbw.getBaseline(0)!;
    const p0 = perf.values[device.keys[0].id];
    const boardHex = device.info!.boardIdHex.toLowerCase();
    expect(saveSwitchList(boardHex, {
      from: 'hub.xsyd.top',
      kind: 'test',
      rows: [
        { id: p0.axisV2Id, rangeUm: p0.axisRangeMax, coefficient: p0.axisCoefficient, name: 'Stock', group: '', color: '' },
        { id: p0.axisV2Id, rangeUm: 3500, coefficient: 19000, name: 'Target', group: '', color: '' },
      ],
    })).toBe(true);
    try {
      const prePlan = gsw.planGenericSwitch([device.keys[0].id], {
        origin: 'list',
        rangeUm: 3500,
        coefficient: 19000,
        assign: null,
      });
      expect(prePlan.refusal).toBeNull();

      await cal.start();
      // Freeze polling reads by spying only on non-04-03 frames after start.
      const nonPollCount = () => mock.frameLog.filter((f) => !(f.req[0] === 0x04 && f.req[1] === 0x03)).length;
      const before = nonPollCount();
      const expected = tr('device.calibrating');
      const expectToast = () => {
        expect(toasts()).toEqual([expected]);
        clearToasts();
      };
      clearToasts();

      expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 0 })).toBe(expected);

      const r1 = await mkbw.restoreFromBaseline(0);
      expect(r1).toEqual({ ok: false, message: expected });
      expectToast();

      const r2 = await mkbw.restoreFromFile(baseline);
      expect(r2).toEqual({ ok: false, message: expected });
      expectToast();

      const r3 = await mkbw.restoreJournal();
      expect(r3).toEqual({ ok: false, message: expected });
      expectToast();

      await expect(mkbw.rebackupProfile()).rejects.toThrow(expected);
      expectToast();

      await mkbw.probeFeatures();
      expectToast();

      expect(await mkbw.retryFactsRead()).toBe(false);
      expectToast();

      const replug = await mkbw.runReplugCheck();
      expect(replug.checkedCount).toBe(0);
      expect(replug.message).toBe(expected);
      expectToast();

      const keep = await mkbw.keepCurrentValues();
      expect(keep).toEqual({ ok: false, reason: expected });
      expectToast();

      expect(mkbw.beginSwitchOp()).toBeNull();
      expectToast();

      expect(gsw.planGenericSwitch([device.keys[0].id], { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null }).refusal).toBe('busy');
      const swRes = await gsw.applyGenericSwitch(prePlan, { replaced: true });
      expect(swRes.ok).toBe(false);
      expect(swRes.refusal).toBe('busy');
      expect(swRes.reason?.text).toBe(expected);
      expectToast();

      live.start();
      expect(live.running).toBe(false);
      expect(live.lastError).toBe(expected);
      expectToast();

      // Zero non-poll frames sent by any refused entry point.
      expect(nonPollCount()).toBe(before);

      expect(await cal.cancel()).toBe(true);
    } finally {
      removeSwitchList(boardHex);
    }
  });
});

// ------------------------------------------------------------------ Brief §6 item 8 & A2: compareAfterRestore + post-cal restore

describe('CAL-ALL §6.8 & A2: compareAfterRestore both branches, replug check and restore after calibration', () => {
  it('A2 unit: both branches of compareAfterRestore treat 0->non-zero quietly, non-zero->0 as sensorDiffers, and keep *ChangedFromBefore', () => {
    const cell = '1,0';
    const swMap = new Map([[cell, { axisV2Id: 1, rangeUm: 3310, coefficient: 18432 }]]);

    // Default branch (no switchTriples)
    const src0 = makeProfileData(new Map([[cell, makePerf({ calibrate: 0 })]]));
    const src1 = makeProfileData(new Map([[cell, makePerf({ calibrate: 1 })]]));
    const board1 = makeProfileData(new Map([[cell, makePerf({ calibrate: 1 })]]));
    const board2 = makeProfileData(new Map([[cell, makePerf({ calibrate: 2 })]]));
    const board0 = makeProfileData(new Map([[cell, makePerf({ calibrate: 0 })]]));
    const boardOtherId = makeProfileData(new Map([[cell, makePerf({ calibrate: 1, axisV2Id: 2 })]]));

    // 0 -> 1 since backup: no sensorDiffers, 0 differs.
    expect(compareAfterRestore(src0, board1, board1)).toMatchObject({ differs: 0, sensorDiffers: false });
    // 1 -> 2 (both non-zero): no sensorDiffers.
    expect(compareAfterRestore(src1, board2, board2)).toMatchObject({ differs: 0, sensorDiffers: false });
    // 1 -> 0 (lost calibration): sensorDiffers true!
    expect(compareAfterRestore(src1, board0, board0)).toMatchObject({ differs: 0, sensorDiffers: true });
    // axisV2Id differs: sensorDiffers true!
    expect(compareAfterRestore(src1, boardOtherId, boardOtherId)).toMatchObject({ differs: 0, sensorDiffers: true });
    // sensorChangedFromBefore stays: board changed from 1 to 0 during the restore itself -> differs === 1.
    expect(compareAfterRestore(src1, board1, board0)).toMatchObject({ differs: 1, sensorDiffers: false });

    // switchTriples branch (sw !== undefined)
    expect(compareAfterRestore(src0, board1, board1, swMap)).toMatchObject({ differs: 0, sensorDiffers: false });
    expect(compareAfterRestore(src1, board2, board2, swMap)).toMatchObject({ differs: 0, sensorDiffers: false });
    expect(compareAfterRestore(src1, board0, board0, swMap)).toMatchObject({ differs: 0, sensorDiffers: true });
    // calChangedFromBefore stays: board changed during restore -> differs === 1.
    expect(compareAfterRestore(src1, board1, board0, swMap)).toMatchObject({ differs: 1, sensorDiffers: false });
  });

  it('§6.8 end-to-end: after calibration, replug check finds nothing; restore from older (cal=0) backup says no sensorDiffers; 1->0 says sensorDiffers', async () => {
    const { device, mkbw, mock, cal, perf, sync } = await connectUncalibrated('g60');
    await perf.load(true);
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    expect(mkbw.getBaseline(0)!.perf[`${k0.row},${k0.col}`].value.calibrate).toBe(0);

    // Edit k0 travel, then calibrate k0 (0 -> 1).
    expect(perf.apply([k0.id], () => ({ normalPress: 1.4 }), 'edit')).toBe(1);
    await sync.flush();

    await cal.start();
    mock.simulatePress(k0.id, 3.5);
    await until(() => cal.frame.status[k0.id] === 2);
    expect(await cal.finish()).toBe(true);
    expect((await mock.getPerformance(k0)).calibrate).toBe(1);

    // Replug check finds nothing.
    const check = await mkbw.runReplugCheck();
    expect(check.checkedCount).toBe(0);
    expect(check.stillDifferentCount).toBe(0);

    // Restore from the older baseline (backup cal=0, board now cal=1): succeeds, NO sensorDiffers, keeps cal=1.
    const res01 = await mkbw.restoreFromBaseline(0);
    expect(res01.ok, res01.message).toBe(true);
    expect(res01.message).not.toContain(tr('mkbw.restore.sensorDiffers'));
    expect((await mock.getPerformance(k0)).calibrate).toBe(1);

    // Restore from a file whose k1 had calibrate=1 while board still has k1 calibrate=0 (1 -> 0): DOES report sensorDiffers, keeps cal=0.
    const file10 = structuredClone(mkbw.getBaseline(0)!);
    setBackupPerf(file10, `${k1.row},${k1.col}`, { calibrate: 1, normalPress: 1.6, normalRelease: 1.6 });
    const res10 = await mkbw.restoreFromFile(file10);
    expect(res10.ok, res10.message).toBe(true);
    expect(res10.message).toContain(tr('mkbw.restore.sensorDiffers'));
    expect((await mock.getPerformance(k1)).calibrate).toBe(0);
  });
});
