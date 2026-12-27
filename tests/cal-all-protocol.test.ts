// CAL-ALL piece (a) — protocol tests for generic calibration (P1–P6) and AE64 invariance.
import { afterEach, describe, expect, it, vi } from 'vitest';

const { denyList } = vi.hoisted(() => ({
  denyList: [] as { board?: string; protocol?: string; all?: true; reason: string; since: string }[],
}));

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: denyList };
});

import {
  BaseTransport, GENERIC_ROWS, MockTransport, PHYSICAL_KEYS, REPORT_LENGTH, SAVE_GROUP,
  TransportTimeoutError, UnsafeCommandError, WriteNotAllowedError, createGenericMock,
} from '../src/protocol';
import type { Bytes, KeyPos } from '../src/protocol';
import { GenericIdentityChangedError, WritesDeniedError } from '../src/protocol/client';
import { WRITE_MOCK_NAMES } from '../src/protocol/mockGeneric';
import type { GenericMockQuirks, WriteMockName } from '../src/protocol/mockGeneric';
import { checkGenericWrite, createGenericFacts, kindOf, writeAddressOf } from '../src/protocol/genericWrite';
import type { WriteKind } from '../src/protocol/genericWrite';
import { encodeColors, encodePerformance } from '../src/protocol/codec';

const ALL_KINDS: readonly WriteKind[] = [
  'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep',
];

const ZERO_FRAME = (prefix: readonly number[]): number[] =>
  Array.from({ length: REPORT_LENGTH }, (_, i) => prefix[i] ?? 0);

const rawRequest = (t: BaseTransport, payload: number[]) =>
  (t as unknown as { request(p: number[]): Promise<Bytes> }).request(payload);

afterEach(() => {
  denyList.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function hydrateGeneric(name: WriteMockName, quirks?: GenericMockQuirks) {
  const effectiveQuirks: GenericMockQuirks = name === 'godd' ? { profiles: 4, ...quirks } : { ...quirks };
  const mock = createGenericMock(name, { latencyMs: 0, quirks: effectiveQuirks });
  const info = await mock.getDeviceInfo();
  await mock.getProtocolVersion();
  mock.setSupport('generic');
  const profileCount = await mock.getProfileCount();
  await mock.getActiveProfile();
  for (let p = 0; p < Math.min(profileCount, 4); p++) await mock.getProfileName(p);
  await mock.getRtPrecision();
  const areas = await mock.getLightingAreas();
  await mock.getRgbSleep();

  const keys: KeyPos[] = [];
  const rowsWithKeys: number[] = [];
  for (const r of GENERIC_ROWS) {
    const entries = await mock.getLayoutStyle(r);
    let any = false;
    for (let col = 0; col < 21; col++) {
      if (entries[col]?.ratio) {
        keys.push({ row: r, col });
        any = true;
      }
    }
    if (any) rowsWithKeys.push(r);
  }
  const firstKey = keys[0];
  for (const r of rowsWithKeys) await mock.getKeymapRow(0, r);
  const perf0 = await mock.getPerformance(firstKey);
  await mock.getAdvanced(firstKey);
  if (!areas.truncated && areas.shapes.some((s) => s.id === 0)) {
    await mock.getLightingBase(0);
    await mock.getPalette(0);
    await mock.readLedMatrix(0);
  }
  return { mock, info, keys, rowsWithKeys, firstKey, perf0, areas };
}

describe.each(WRITE_MOCK_NAMES)('CAL-ALL protocol on %s (P1–P6)', (mockName) => {
  it('start sends exact 02 06 00 and stop exact 02 06 01 (all tail bytes 0), no 02 02 or 04 02; P6 tolerates arbitrary reply bytes 2..63', async () => {
    const { mock, rowsWithKeys } = await hydrateGeneric(mockName);
    mock.grantGenericWrites(ALL_KINDS);
    expect(mock.genericCalibrationStartRefusal()).toBeNull();

    const startIdx = mock.frameLog.length;
    await mock.startCalibration();
    expect(mock.calibrationLocked).toBe(true);

    for (const r of rowsWithKeys) {
      await mock.getAxisData('adc', r);
      await mock.getAxisData('route', r);
      await mock.getAxisData('calibration', r);
    }

    await mock.stopCalibration();
    expect(mock.calibrationLocked).toBe(false);

    const sessionFrames = mock.frameLog.slice(startIdx).map((e) => e.req);
    expect(sessionFrames[0]).toEqual(ZERO_FRAME([0x02, 0x06, 0x00]));
    expect(sessionFrames[sessionFrames.length - 1]).toEqual(ZERO_FRAME([0x02, 0x06, 0x01]));
    expect(sessionFrames.some((f) => f[0] === 0x02 && f[1] === 0x02)).toBe(false);
    expect(sessionFrames.some((f) => f[0] === 0x04 && f[1] === 0x02)).toBe(false);

    // P6: swapped / arbitrary byte 2 and noisy bytes 3..63 on 02 06 replies still succeed.
    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x06) {
        return [0x02, 0x06, req[2] === 0 ? 0x01 : 0x00, ...Array.from({ length: 61 }, (_, i) => ((i * 37 + 0xaa) & 0xff))];
      }
      return undefined;
    });
    await mock.startCalibration();
    expect(mock.calibrationLocked).toBe(true);
    await mock.stopCalibration();
    expect(mock.calibrationLocked).toBe(false);
  });

  it('P1 start refused with 0 frames sent and lock off across every precondition', async () => {
    // 1. Before setSupport('generic')
    const rawMock = createGenericMock(mockName, { latencyMs: 0 });
    await rawMock.getDeviceInfo();
    expect(rawMock.genericCalibrationStartRefusal()).not.toBeNull();
    const bPre = rawMock.frameLog.length;
    await expect(rawMock.startCalibration()).rejects.toThrow(UnsafeCommandError);
    expect(rawMock.frameLog.length).toBe(bPre);
    expect(rawMock.calibrationLocked).toBe(false);

    // 2. No grant
    const { mock, info, firstKey, perf0 } = await hydrateGeneric(mockName);
    expect(mock.genericCalibrationStartRefusal()).not.toBeNull();
    let before = mock.frameLog.length;
    await expect(mock.startCalibration()).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(before);
    expect(mock.calibrationLocked).toBe(false);

    // 3. Restore grants (restoreLocal & restoreFile)
    for (const mode of ['restoreLocal', 'restoreFile'] as const) {
      mock.grantGenericRestore(ALL_KINDS, [], mode);
      expect(mock.genericCalibrationStartRefusal(), mode).not.toBeNull();
      before = mock.frameLog.length;
      await expect(mock.startCalibration(), mode).rejects.toThrow(UnsafeCommandError);
      expect(mock.frameLog.length, mode).toBe(before);
      expect(mock.calibrationLocked, mode).toBe(false);
      mock.endGenericWrites();
    }

    // 4. After endGenericWrites
    mock.grantGenericWrites(ALL_KINDS);
    mock.endGenericWrites();
    expect(mock.genericCalibrationStartRefusal()).not.toBeNull();
    before = mock.frameLog.length;
    await expect(mock.startCalibration()).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(before);
    expect(mock.calibrationLocked).toBe(false);

    // 5. Pending write awaiting read-back
    mock.grantGenericWrites(ALL_KINDS);
    mock.setGenericBeforeSend(() => {});
    await mock.setPerformance(firstKey, { ...perf0, normalPress: 1.5, normalRelease: 1.5 });
    mock.setGenericBeforeSend(null);
    expect(mock.genericCalibrationStartRefusal()).not.toBeNull();
    before = mock.frameLog.length;
    await expect(mock.startCalibration()).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(before);
    expect(mock.calibrationLocked).toBe(false);
    // Clear pending by reading back and acking
    await mock.getPerformance(firstKey);
    mock.ackReadBack(writeAddressOf(encodePerformance(firstKey, perf0))!);
    expect(mock.genericCalibrationStartRefusal()).toBeNull();

    // 6. beforeGenericSend hook installed (hook must not even be invoked)
    let hookCalls = 0;
    mock.setGenericBeforeSend(() => { hookCalls++; });
    expect(mock.genericCalibrationStartRefusal()).not.toBeNull();
    before = mock.frameLog.length;
    await expect(mock.startCalibration()).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(before);
    expect(mock.calibrationLocked).toBe(false);
    expect(hookCalls).toBe(0);
    mock.setGenericBeforeSend(null);

    // 7. Lock already on -> refused, nothing sent, lock stays on
    mock.lockCalibration();
    expect(mock.genericCalibrationStartRefusal()).not.toBeNull();
    before = mock.frameLog.length;
    await expect(mock.startCalibration()).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(before);
    expect(mock.calibrationLocked).toBe(true);
    await mock.stopCalibration();
    expect(mock.calibrationLocked).toBe(false);

    // 8. Denylisted board (even with an active edit grant already held, and when granting fails)
    denyList.push({ board: info.boardIdHex, reason: 'blocked in test', since: '2026-12-28' });
    expect(mock.genericCalibrationStartRefusal()).not.toBeNull();
    before = mock.frameLog.length;
    await expect(mock.startCalibration()).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(before);
    expect(mock.calibrationLocked).toBe(false);
    mock.endGenericWrites();
    expect(() => mock.grantGenericWrites(ALL_KINDS)).toThrow(WritesDeniedError);
    expect(mock.genericCalibrationStartRefusal()).not.toBeNull();
    before = mock.frameLog.length;
    await expect(mock.startCalibration()).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(before);
    expect(mock.calibrationLocked).toBe(false);
    denyList.length = 0;

    // 9. After stopGenericWrites
    mock.grantGenericWrites(ALL_KINDS);
    mock.stopGenericWrites('mismatch');
    expect(mock.genericCalibrationStartRefusal()).not.toBeNull();
    before = mock.frameLog.length;
    await expect(mock.startCalibration()).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(before);
    expect(mock.calibrationLocked).toBe(false);

    // 10. Identity changed
    const { mock: mDrift } = await hydrateGeneric(mockName, { secondBoard: '00f09999' });
    mDrift.grantGenericWrites(ALL_KINDS);
    await expect(mDrift.getDeviceInfo()).rejects.toThrow(GenericIdentityChangedError);
    expect(mDrift.genericCalibrationStartRefusal()).not.toBeNull();
    before = mDrift.frameLog.length;
    await expect(mDrift.startCalibration()).rejects.toThrow(GenericIdentityChangedError);
    expect(mDrift.frameLog.length).toBe(before);
    expect(mDrift.calibrationLocked).toBe(false);

    // 11. Not connected
    const { mock: mClosed } = await hydrateGeneric(mockName);
    mClosed.grantGenericWrites(ALL_KINDS);
    await mClosed.close();
    expect(mClosed.genericCalibrationStartRefusal()).not.toBeNull();
    before = mClosed.frameLog.length;
    await expect(mClosed.startCalibration()).rejects.toThrow();
    expect(mClosed.frameLog.length).toBe(before);
    expect(mClosed.calibrationLocked).toBe(false);
  });

  it('start queued behind another request is re-checked at send time (grant ended in between: refused, 0 frames sent)', async () => {
    const { mock } = await hydrateGeneric(mockName);
    mock.grantGenericWrites(ALL_KINDS);
    expect(mock.genericCalibrationStartRefusal()).toBeNull();

    let entered!: () => void;
    let release!: () => void;
    const inFlight = new Promise<void>((r) => { entered = r; });
    const hold = new Promise<void>((r) => { release = r; });

    const origExchange = (mock as unknown as { exchange(f: Uint8Array, ms: number): Promise<Bytes> }).exchange.bind(mock);
    let holdNext = true;
    vi.spyOn(mock as unknown as { exchange(f: Uint8Array, ms: number): Promise<Bytes> }, 'exchange')
      .mockImplementation(async (frame, ms) => {
        if (holdNext) {
          holdNext = false;
          entered();
          await hold;
        }
        return origExchange(frame, ms);
      });

    const firstReq = mock.getActiveProfile();
    await inFlight;

    // Queue startCalibration while the edit grant is still valid, then end the grant before firstReq completes.
    const startP = mock.startCalibration();
    mock.endGenericWrites();
    release();

    await firstReq;
    await expect(startP).rejects.toThrow(UnsafeCommandError);
    expect(mock.calibrationLocked).toBe(false);
    expect(mock.frameLog.filter((e) => e.req[0] === 0x02 && e.req[1] === 0x06)).toEqual([]);
  });

  it('P2 stop passes under every grant/stop/hook state when locked; refused when lock off, disconnected, or identity changed', async () => {
    const { mock, info } = await hydrateGeneric(mockName);

    // Refused when lock is off (even with edit grant)
    mock.grantGenericWrites(ALL_KINDS);
    let before = mock.frameLog.length;
    await expect(mock.stopCalibration()).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(before);

    // 1. Passes with edit grant
    await mock.startCalibration();
    await mock.stopCalibration();
    expect(mock.calibrationLocked).toBe(false);

    // 2. Passes with restore grant
    await mock.startCalibration();
    mock.grantGenericRestore(ALL_KINDS, [], 'restoreLocal');
    await mock.stopCalibration();
    expect(mock.calibrationLocked).toBe(false);

    // 3. Passes after endGenericWrites
    mock.grantGenericWrites(ALL_KINDS);
    await mock.startCalibration();
    mock.endGenericWrites();
    await mock.stopCalibration();
    expect(mock.calibrationLocked).toBe(false);

    // 4. Passes after stopGenericWrites
    mock.grantGenericWrites(ALL_KINDS);
    await mock.startCalibration();
    mock.stopGenericWrites('session-stop');
    await mock.stopCalibration();
    expect(mock.calibrationLocked).toBe(false);

    // 5. Passes with beforeGenericSend hook installed (even one that throws if called)
    const { mock: mHook } = await hydrateGeneric(mockName);
    mHook.grantGenericWrites(ALL_KINDS);
    await mHook.startCalibration();
    mHook.setGenericBeforeSend(() => { throw new Error('hook must not run for stop'); });
    await mHook.stopCalibration();
    expect(mHook.calibrationLocked).toBe(false);

    // 6. Passes on a fresh transport with NO grant at all + lockCalibration() (and even if denylisted)
    const fresh = createGenericMock(mockName, { latencyMs: 0 });
    await fresh.getDeviceInfo();
    await fresh.getProtocolVersion();
    fresh.setSupport('generic');
    denyList.push({ board: info.boardIdHex, reason: 'blocked', since: '2026-12-28' });
    fresh.lockCalibration();
    const bFresh = fresh.frameLog.length;
    await fresh.stopCalibration();
    expect(fresh.calibrationLocked).toBe(false);
    expect(fresh.frameLog.slice(bFresh).map((e) => e.req)).toEqual([ZERO_FRAME([0x02, 0x06, 0x01])]);
    denyList.length = 0;

    // Refused: not connected (even with lock on)
    const { mock: mDisc } = await hydrateGeneric(mockName);
    mDisc.lockCalibration();
    await mDisc.close();
    before = mDisc.frameLog.length;
    await expect(mDisc.stopCalibration()).rejects.toThrow();
    expect(mDisc.frameLog.length).toBe(before);
    expect(mDisc.calibrationLocked).toBe(true);

    // Refused: identity changed (even with lock on)
    const { mock: mDrift } = await hydrateGeneric(mockName, { secondBoard: '00f08888' });
    mDrift.grantGenericWrites(ALL_KINDS);
    await mDrift.startCalibration();
    await expect(mDrift.getDeviceInfo()).rejects.toThrow(GenericIdentityChangedError);
    before = mDrift.frameLog.length;
    await expect(mDrift.stopCalibration()).rejects.toThrow(GenericIdentityChangedError);
    expect(mDrift.frameLog.length).toBe(before);
    expect(mDrift.calibrationLocked).toBe(true);

    // Refused: not in app mode (runMode 255 seen before setSupport) — both start and stop refused with 0 frames sent
    const boot = createGenericMock('gboot', { latencyMs: 0 });
    expect((await boot.getDeviceInfo()).runMode).toBe(255);
    boot.setSupport('generic');
    boot.grantGenericWrites(ALL_KINDS);
    expect(boot.genericCalibrationStartRefusal()).not.toBeNull();
    before = boot.frameLog.length;
    await expect(boot.startCalibration()).rejects.toThrow(UnsafeCommandError);
    expect(boot.calibrationLocked).toBe(false);
    boot.lockCalibration();
    await expect(boot.stopCalibration()).rejects.toThrow(UnsafeCommandError);
    expect(boot.calibrationLocked).toBe(true);
    expect(boot.frameLog.length).toBe(before);
  });

  it('P3 refuses 02 06 02, 02 06 00 01, 02 06 01 01, direct request/raw 02 06, and 02 02 01 (also right after a session)', async () => {
    const { mock } = await hydrateGeneric(mockName);
    mock.grantGenericWrites(ALL_KINDS);

    // Run a real calibration session first so we also prove 02 02 01 is refused right after a session.
    await mock.startCalibration();
    await mock.stopCalibration();

    const before = mock.frameLog.length;
    await expect(rawRequest(mock, [0x02, 0x06, 0x02])).rejects.toThrow(UnsafeCommandError);
    await expect(rawRequest(mock, [0x02, 0x06, 0x00, 0x01])).rejects.toThrow(WriteNotAllowedError);
    await expect(rawRequest(mock, [0x02, 0x06, 0x01, 0x01])).rejects.toThrow(WriteNotAllowedError);
    await expect(rawRequest(mock, [0x02, 0x06, 0x00])).rejects.toThrow(WriteNotAllowedError);
    await expect(rawRequest(mock, [0x02, 0x06, 0x01])).rejects.toThrow(WriteNotAllowedError);
    await expect(mock.raw([0x02, 0x06, 0x00])).rejects.toThrow(WriteNotAllowedError);
    await expect(mock.raw([0x02, 0x06, 0x01])).rejects.toThrow(WriteNotAllowedError);
    await expect(mock.commit(SAVE_GROUP.CALIBRATION)).rejects.toThrow(WriteNotAllowedError);

    // Even with Lock 1 forced open, Lock 2 still refuses all of them.
    mock.boardAllowed = true;
    await expect(rawRequest(mock, [0x02, 0x06, 0x00, 0x01])).rejects.toThrow(UnsafeCommandError);
    await expect(rawRequest(mock, [0x02, 0x06, 0x01, 0x01])).rejects.toThrow(UnsafeCommandError);
    await expect(rawRequest(mock, [0x02, 0x06, 0x00])).rejects.toThrow(UnsafeCommandError);
    await expect(rawRequest(mock, [0x02, 0x06, 0x01])).rejects.toThrow(UnsafeCommandError);
    await expect(mock.raw([0x02, 0x06, 0x00])).rejects.toThrow(UnsafeCommandError);
    await expect(mock.raw([0x02, 0x06, 0x01])).rejects.toThrow(UnsafeCommandError);
    await expect(mock.commit(SAVE_GROUP.CALIBRATION)).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(before);

    // genericWrite rules stay unchanged.
    expect(kindOf([0x02, 0x06, 0x00])).toBeNull();
    expect(kindOf([0x02, 0x06, 0x01])).toBeNull();
    expect(checkGenericWrite([0x02, 0x06, 0x00], createGenericFacts(), new Set(ALL_KINDS), 'edit')).not.toBeNull();
    expect(checkGenericWrite([0x02, 0x06, 0x01], createGenericFacts(), new Set(ALL_KINDS), 'edit')).not.toBeNull();
  });

  it('P4 while locked every other write is refused; lost start keeps lock on so stop works; lost stop keeps lock on so second stop works', async () => {
    const { mock, firstKey, perf0, areas } = await hydrateGeneric(mockName);
    mock.grantGenericWrites(ALL_KINDS);
    await mock.startCalibration();
    expect(mock.calibrationLocked).toBe(true);

    // Every other write refused while lock is on (0 frames sent).
    mock.setGenericBeforeSend(() => {});
    const before = mock.frameLog.length;
    await expect(mock.setPerformance(firstKey, { ...perf0, normalPress: 1.5, normalRelease: 1.5 })).rejects.toThrow(UnsafeCommandError);
    await expect(mock.setKeycode(firstKey, 0x04, 0)).rejects.toThrow(UnsafeCommandError);
    await expect(mock.clearAdvanced(firstKey)).rejects.toThrow(UnsafeCommandError);
    await expect(mock.setActiveProfile(1)).rejects.toThrow(UnsafeCommandError);
    await expect(mock.setProfileName(0, 'Renamed')).rejects.toThrow(UnsafeCommandError);
    await expect(mock.setRgbSleep(15)).rejects.toThrow(UnsafeCommandError);
    await expect(mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow(UnsafeCommandError);
    if (!areas.truncated && areas.shapes.some((s) => s.id === 0)) {
      await expect(mock.setLightingBase({ area: 0, open: true, openMode: 3, mode: 0, brightness: 50, speed: 50, direction: 0, paletteIndex: 0 })).rejects.toThrow(UnsafeCommandError);
      await expect(mock.setPalette(0, Array.from({ length: 8 }, () => ({ r: 1, g: 2, b: 3, hue: 0 })))).rejects.toThrow(UnsafeCommandError);
      await expect(rawRequest(mock, [0x05, 0x04, 0, 0, ...encodeColors([])])).rejects.toThrow(UnsafeCommandError);
    }
    expect(mock.frameLog.length).toBe(before);
    mock.setGenericBeforeSend(null);
    await mock.stopCalibration();

    // Lost start reply: lock turns on and #facts.perf clears before send; stop then works.
    vi.useFakeTimers();
    const { mock: mStartLost, firstKey: fkLost, perf0: p0Lost } = await hydrateGeneric(mockName, { calTimeout: 'start' });
    const swListP = mStartLost.readSwitchList();
    await vi.runAllTimersAsync();
    await swListP;
    mStartLost.grantGenericWrites(ALL_KINDS);
    const startErrP = mStartLost.startCalibration().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1600);
    expect(await startErrP).toBeInstanceOf(TransportTimeoutError);
    expect(mStartLost.calibrationLocked).toBe(true);
    expect(() => mStartLost.armSwitchTarget(
      {
        profile: 0,
        row: fkLost.row,
        col: fkLost.col,
        axisV2Id: p0Lost.axisV2Id,
        rangeUm: p0Lost.axisRangeMax,
        coefficient: p0Lost.axisCoefficient,
        origin: 'first',
      },
      {
        firsts: new Map([[`${fkLost.row},${fkLost.col}`, {
          axisV2Id: p0Lost.axisV2Id,
          rangeUm: p0Lost.axisRangeMax,
          coefficient: p0Lost.axisCoefficient,
        }]]),
      },
    )).toThrow(/not read in current profile/);
    const stopAfterLostStart = mStartLost.stopCalibration();
    await vi.runAllTimersAsync();
    await stopAfterLostStart;
    expect(mStartLost.calibrationLocked).toBe(false);

    // Lost stop reply: first stop times out and lock stays on; second stop works and clears lock.
    const { mock: mStopLost } = await hydrateGeneric(mockName, { calTimeout: 'stop' });
    mStopLost.grantGenericWrites(ALL_KINDS);
    const startOkP = mStopLost.startCalibration();
    await vi.runAllTimersAsync();
    await startOkP;
    expect(mStopLost.calibrationLocked).toBe(true);
    const stop1ErrP = mStopLost.stopCalibration().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1600);
    expect(await stop1ErrP).toBeInstanceOf(TransportTimeoutError);
    expect(mStopLost.calibrationLocked).toBe(true);
    const stop2P = mStopLost.stopCalibration();
    await vi.runAllTimersAsync();
    await stop2P;
    expect(mStopLost.calibrationLocked).toBe(false);
  });

  it('P5 drops #facts.perf and disarms switch at start send and at answered stop; fresh 04 01 allows new calibrate byte and refuses old; seenNormalReleases stays', async () => {
    // Use calResets so start drops calibrate to 0, then calibrate firstKey back to 1 on stop.
    const { mock, firstKey, perf0 } = await hydrateGeneric(mockName, {
      calResets: true,
      separateRelease: true,
    });
    await mock.readSwitchList();
    mock.grantGenericWrites(ALL_KINDS);

    // Seed seenNormalReleases on firstKey (separateRelease seeds even col with press-0.2mm = 1.8mm).
    const evenKey = firstKey.col % 2 === 0 ? firstKey : { row: firstKey.row, col: 0 };
    const initEven = await mock.getPerformance(evenKey);
    expect(initEven.normalRelease).toBe(1.8);
    mock.setGenericBeforeSend(() => {});
    await mock.setPerformance(evenKey, { ...initEven, normalPress: 1.4, normalRelease: 1.4 });
    const tiedEven = await mock.getPerformance(evenKey);
    expect(tiedEven.normalRelease).toBe(1.4);
    mock.ackReadBack(writeAddressOf(encodePerformance(evenKey, tiedEven))!);
    mock.setGenericBeforeSend(null);

    // Arm a switch target before startCalibration to prove start send disarms it and clears #facts.perf.
    mock.armSwitchTarget(
      {
        profile: 0,
        row: evenKey.row,
        col: evenKey.col,
        axisV2Id: tiedEven.axisV2Id,
        rangeUm: tiedEven.axisRangeMax,
        coefficient: tiedEven.axisCoefficient,
        origin: 'first',
      },
      {
        firsts: new Map([[`${evenKey.row},${evenKey.col}`, {
          axisV2Id: tiedEven.axisV2Id,
          rangeUm: tiedEven.axisRangeMax,
          coefficient: tiedEven.axisCoefficient,
        }]]),
      },
    );
    expect(mock.switchArmed).toBe(true);

    await mock.startCalibration();
    expect(mock.switchArmed).toBe(false);
    // #facts.perf was already cleared at start send: armSwitchTarget fails because 04 01 is missing.
    expect(() => mock.armSwitchTarget(
      {
        profile: 0,
        row: evenKey.row,
        col: evenKey.col,
        axisV2Id: tiedEven.axisV2Id,
        rangeUm: tiedEven.axisRangeMax,
        coefficient: tiedEven.axisCoefficient,
        origin: 'first',
      },
      {
        firsts: new Map([[`${evenKey.row},${evenKey.col}`, {
          axisV2Id: tiedEven.axisV2Id,
          rangeUm: tiedEven.axisRangeMax,
          coefficient: tiedEven.axisCoefficient,
        }]]),
      },
    )).toThrow(/not read in current profile/);

    // Read 04 01 during calibration: still reports calibrate 0 (old/reset byte) and repopulates #facts.perf.
    const duringRec = await mock.getPerformance(evenKey);
    expect(duringRec.calibrate).toBe(0);

    // Arm again mid-session so we also prove answered stopCalibration() disarms any armed switch.
    mock.armSwitchTarget(
      {
        profile: 0,
        row: evenKey.row,
        col: evenKey.col,
        axisV2Id: duringRec.axisV2Id,
        rangeUm: duringRec.axisRangeMax,
        coefficient: duringRec.axisCoefficient,
        origin: 'first',
      },
      {
        firsts: new Map([[`${evenKey.row},${evenKey.col}`, {
          axisV2Id: duringRec.axisV2Id,
          rangeUm: duringRec.axisRangeMax,
          coefficient: duringRec.axisCoefficient,
        }]]),
      },
    );
    expect(mock.switchArmed).toBe(true);

    // Press evenKey past 90% of its range so stop sets calibrate = 1.
    mock.simulatePressPos(evenKey.row, evenKey.col, duringRec.axisRangeMax / 1000);
    await mock.getAxisData('calibration', evenKey.row);
    mock.simulatePressPos(evenKey.row, evenKey.col, 0);

    await mock.stopCalibration();
    expect(mock.calibrationLocked).toBe(false);
    expect(mock.switchArmed).toBe(false);

    // Right after answered stop: #facts.perf was cleared again, so 04 02 is refused until a fresh 04 01!
    mock.setGenericBeforeSend(() => {});
    const beforeBlocked = mock.frameLog.length;
    await expect(
      mock.setPerformance(evenKey, { ...duringRec, calibrate: 1, normalPress: 1.5, normalRelease: 1.5 }),
    ).rejects.toThrow(/not read in current profile/);
    await expect(
      mock.setPerformance(evenKey, { ...duringRec, calibrate: 0, normalPress: 1.5, normalRelease: 1.5 }),
    ).rejects.toThrow(/not read in current profile/);
    expect(mock.frameLog.length).toBe(beforeBlocked);

    // Fresh 04 01 now reports calibrate = 1.
    const fresh = await mock.getPerformance(evenKey);
    expect(fresh.calibrate).toBe(1);

    // Old calibrate byte (0) is refused with 0 frames sent.
    const beforeOld = mock.frameLog.length;
    await expect(
      mock.setPerformance(evenKey, { ...fresh, calibrate: 0, normalPress: 1.5, normalRelease: 1.5 }),
    ).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(beforeOld);

    // New calibrate byte (1) passes — AND seenNormalReleases (1.8 mm) still works!
    await mock.setPerformance(evenKey, { ...fresh, normalPress: 2.3, normalRelease: 1.8 });
    const afterWrite = await mock.getPerformance(evenKey);
    expect(afterWrite).toMatchObject({ calibrate: 1, normalPress: 2.3, normalRelease: 1.8 });
    void perf0;
  });
});

describe('AE64 calibration invariance', () => {
  it.each(['max', 'pro'] as const)('AE64 %s keeps exact start, stop, commit(1) frames unchanged', async (seed) => {
    const mock = new MockTransport({ seed, latencyMs: 0 });
    await mock.getDeviceInfo();
    expect(mock.support).toBe('ae64');
    expect(mock.genericCalibrationStartRefusal()).not.toBeNull();

    const sent: number[][] = [];
    mock.onPacketRaw((dir, bytes) => { if (dir === 'out') sent.push(Array.from(bytes)); });

    const w = PHYSICAL_KEYS.find((k) => k.name === 'W')!;
    await mock.startCalibration();
    expect(mock.calibrationLocked).toBe(true);
    mock.simulatePress(w.id, 3.31);
    expect((await mock.getAxisData('calibration', w.row)).values[w.col]).toBe(2);
    mock.simulatePress(w.id, 0);
    await mock.stopCalibration();
    expect(mock.calibrationLocked).toBe(false);
    await mock.commit(SAVE_GROUP.CALIBRATION);

    expect(sent).toEqual([
      ZERO_FRAME([0x02, 0x06, 0x00]),
      ZERO_FRAME([0x04, 0x03, 0x02, w.row]),
      ZERO_FRAME([0x02, 0x06, 0x01]),
      ZERO_FRAME([0x02, 0x02, SAVE_GROUP.CALIBRATION]),
    ]);
  });
});
