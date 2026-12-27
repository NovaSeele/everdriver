// CAL-ALL piece (a) — unit tests for GenericMockTransport calibration state, 90% threshold,
// shared storage across reload vs replug, all-profile flash persistence, simulatePress/setTravelTicker, and A4 quirks.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import {
  GENERIC_ROWS, TransportTimeoutError, buildGenericLayout, createGenericMock,
} from '../src/protocol';
import type { KeyPos } from '../src/protocol';
import { WRITE_MOCK_NAMES, devQuirksFromSearch } from '../src/protocol/mockGeneric';
import type { GenericMockQuirks, GenericMockTransport, WriteMockName } from '../src/protocol/mockGeneric';
import type { WriteKind } from '../src/protocol/genericWrite';

const ALL_KINDS: readonly WriteKind[] = [
  'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep',
];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function setupGeneric(name: WriteMockName, quirks?: GenericMockQuirks) {
  const mock = createGenericMock(name, { latencyMs: 0, quirks });
  await mock.getDeviceInfo();
  await mock.getProtocolVersion();
  mock.setSupport('generic');
  const styles = [];
  for (const r of GENERIC_ROWS) styles.push(await mock.getLayoutStyle(r));
  const layout = buildGenericLayout(styles);
  const profileCount = await mock.getProfileCount();
  mock.grantGenericWrites(ALL_KINDS);
  return { mock, layout, profileCount };
}

/** Puts every key of `mock` into calibrate = 0 in RAM and flash via calResets + empty stop, then returns a clean reconnected transport. */
async function withUncalibratedKeys(name: WriteMockName, nextQuirks: GenericMockQuirks = {}): Promise<{
  mock: GenericMockTransport;
  keys: { id: number; row: number; col: number }[];
  profileCount: number;
}> {
  const seedQuirks: GenericMockQuirks = {
    ...(nextQuirks.sharedTable !== undefined ? { sharedTable: nextQuirks.sharedTable } : {}),
    calResets: true,
  };
  const { mock: m0, layout, profileCount } = await setupGeneric(name, seedQuirks);
  await m0.startCalibration();
  await m0.stopCalibration();
  const mock = m0.reconnect({ quirks: nextQuirks });
  await mock.getDeviceInfo();
  await mock.getProtocolVersion();
  mock.setSupport('generic');
  mock.grantGenericWrites(ALL_KINDS);
  return { mock, keys: layout.keys, profileCount };
}

describe.each(WRITE_MOCK_NAMES)('CAL-ALL mock on %s', (mockName) => {
  it('90% threshold per key range, status 2 only while calibrating, 04 01 keeps old byte during session', async () => {
    const { mock, keys } = await withUncalibratedKeys(mockName);
    const k0 = keys[0];
    const p0 = await mock.getPerformance(k0);
    expect(p0.calibrate).toBe(0);
    const rangeUm = p0.axisRangeMax;
    const threshUm = Math.ceil((rangeUm * 9) / 10);

    // Outside calibration: 0 when calibrate=0, even pressed to 100%.
    mock.simulatePressPos(k0.row, k0.col, rangeUm / 1000);
    expect((await mock.getAxisData('calibration', k0.row)).values[k0.col]).toBe(0);
    mock.simulatePressPos(k0.row, k0.col, 0);

    // Start calibration: below 90% stays 0; at exact 90% becomes 2; 04 01 still reports old byte 0.
    await mock.startCalibration();
    mock.simulatePressPos(k0.row, k0.col, (threshUm - 1) / 1000);
    expect((await mock.getAxisData('calibration', k0.row)).values[k0.col]).toBe(0);

    mock.simulatePressPos(k0.row, k0.col, threshUm / 1000);
    expect((await mock.getAxisData('calibration', k0.row)).values[k0.col]).toBe(2);
    expect((await mock.getPerformance(k0)).calibrate).toBe(0);

    // Released while still calibrating: drops back to old calibrate (0), remembered for stop.
    mock.simulatePressPos(k0.row, k0.col, 0);
    expect((await mock.getAxisData('calibration', k0.row)).values[k0.col]).toBe(0);

    // Stop updates calibrate to 1; outside calibration now reports 1 even at 100% press.
    await mock.stopCalibration();
    expect((await mock.getPerformance(k0)).calibrate).toBe(1);
    mock.simulatePressPos(k0.row, k0.col, rangeUm / 1000);
    expect((await mock.getAxisData('calibration', k0.row)).values[k0.col]).toBe(1);
    mock.simulatePressPos(k0.row, k0.col, 0);
  });

  it('second transport on shared storage (reconnect) stays calibrating; replug ends it', async () => {
    const { mock: m1, keys } = await withUncalibratedKeys(mockName);
    const k0 = keys[0];
    const rangeMm = (await m1.getPerformance(k0)).axisRangeMax / 1000;

    // Reload (reconnect) preserves calibrating state on shared storage.
    await m1.startCalibration();
    const m2 = m1.reconnect();
    await m2.getDeviceInfo();
    await m2.getProtocolVersion();
    m2.setSupport('generic');
    m2.simulatePressPos(k0.row, k0.col, rangeMm);
    expect((await m2.getAxisData('calibration', k0.row)).values[k0.col]).toBe(2);

    // W-12 style stop on m2 with no grant + lockCalibration() ends calibration and persists k0.
    m2.lockCalibration();
    await m2.stopCalibration();
    expect((await m2.getAxisData('calibration', k0.row)).values[k0.col]).toBe(1);
    expect((await m2.getPerformance(k0)).calibrate).toBe(1);

    // Replug (power loss) ends calibration without persisting newly pressed keys.
    const k1 = keys[1];
    const k1RangeMm = (await m2.getPerformance(k1)).axisRangeMax / 1000;
    m2.grantGenericWrites(ALL_KINDS);
    await m2.startCalibration();
    m2.simulatePressPos(k1.row, k1.col, k1RangeMm);
    expect((await m2.getAxisData('calibration', k1.row)).values[k1.col]).toBe(2);

    const m3 = m2.replug();
    await m3.getDeviceInfo();
    await m3.getProtocolVersion();
    m3.setSupport('generic');
    m3.simulatePressPos(k1.row, k1.col, k1RangeMm);
    expect((await m3.getAxisData('calibration', k1.row)).values[k1.col]).toBe(0);
    expect((await m3.getPerformance(k1)).calibrate).toBe(0);
    expect((await m3.getPerformance(k0)).calibrate).toBe(1);
  });

  it.each([true, false])('stop writes RAM and flash for all profiles with no commit (sharedTable=%s)', async (sharedTable) => {
    const { mock, keys, profileCount } = await withUncalibratedKeys(mockName, { sharedTable });
    const k0 = keys[0];
    const k1 = keys[1];
    const rangeMm = (await mock.getPerformance(k0)).axisRangeMax / 1000;

    await mock.startCalibration();
    mock.simulatePressPos(k0.row, k0.col, rangeMm);
    await mock.getAxisData('calibration', k0.row);
    mock.simulatePressPos(k0.row, k0.col, 0);
    await mock.stopCalibration();

    // No commit sent: check all profiles in RAM.
    for (let p = 0; p < profileCount; p++) {
      mock.setHardwareProfile(p);
      expect((await mock.getPerformance(k0)).calibrate, `RAM p${p} k0`).toBe(1);
      expect((await mock.getPerformance(k1)).calibrate, `RAM p${p} k1`).toBe(0);
    }

    // Replug without any 02 02 commit: flash must hold the same result across every profile.
    const afterReplug = mock.replug();
    await afterReplug.getDeviceInfo();
    await afterReplug.getProtocolVersion();
    afterReplug.setSupport('generic');
    for (let p = 0; p < profileCount; p++) {
      afterReplug.setHardwareProfile(p);
      expect((await afterReplug.getPerformance(k0)).calibrate, `flash p${p} k0`).toBe(1);
      expect((await afterReplug.getPerformance(k1)).calibrate, `flash p${p} k1`).toBe(0);
    }
  });

  it('simulatePress(keyId, mm) and setTravelTicker(fn | null) match MockTransport semantics', async () => {
    const { mock, layout } = await setupGeneric(mockName);
    const first = layout.keys[0];
    const last = layout.keys[layout.keys.length - 1];
    const lastRangeMm = (await mock.getPerformance(last)).axisRangeMax / 1000;

    await mock.startCalibration();
    let ticks = 0;
    mock.setTravelTicker(() => {
      ticks++;
      mock.simulatePress(last.id, lastRangeMm);
    });

    const routeRow = await mock.getAxisData('route', last.row);
    expect(ticks).toBe(1);
    expect(routeRow.values[last.col]).toBe(Math.round(lastRangeMm * 1000));
    expect((await mock.getAxisData('calibration', last.row)).values[last.col]).toBe(2);
    expect(ticks).toBe(2);

    // Clearing ticker stops automatic calls; simulatePress drives first key and ignores invalid ids.
    mock.setTravelTicker(null);
    mock.simulatePress(first.id, 2.0);
    mock.simulatePress(-1, 2.0);
    mock.simulatePress(999, 2.0);
    expect((await mock.getAxisData('route', first.row)).values[first.col]).toBe(2000);
    expect((await mock.getAxisData('keyStatus', first.row)).values[first.col]).toBe(1);
    expect(ticks).toBe(2);

    await mock.stopCalibration();
  });

  it('quirks: calTimeout (start & stop), calSilent, calResets, calNeverNew, calOdd, calMovesProfile', async () => {
    // 1. calResets: start clears all keys to 0, stop persists pressed=1 and unpressed=0 to RAM and flash
    {
      const { mock, layout } = await setupGeneric(mockName, { calResets: true });
      const k0 = layout.keys[0];
      const k1 = layout.keys[1];
      expect((await mock.getPerformance(k0)).calibrate).toBe(1);
      expect((await mock.getPerformance(k1)).calibrate).toBe(1);
      await mock.startCalibration();
      expect((await mock.getAxisData('calibration', k0.row)).values[k0.col]).toBe(0);
      expect((await mock.getAxisData('calibration', k1.row)).values[k1.col]).toBe(0);
      const r0 = (await mock.getPerformance(k0)).axisRangeMax / 1000;
      mock.simulatePress(k0.id, r0);
      expect((await mock.getAxisData('calibration', k0.row)).values[k0.col]).toBe(2);
      mock.simulatePress(k0.id, 0);
      await mock.stopCalibration();
      expect((await mock.getPerformance(k0)).calibrate).toBe(1);
      expect((await mock.getPerformance(k1)).calibrate).toBe(0);
      const replugged = mock.replug();
      replugged.setSupport('generic');
      expect((await replugged.getPerformance(k0)).calibrate).toBe(1);
      expect((await replugged.getPerformance(k1)).calibrate).toBe(0);
    }

    // 2. calNeverNew: never reports 2 even at 100% press while calibrating
    {
      const { mock, layout } = await setupGeneric(mockName, { calNeverNew: true });
      const k0 = layout.keys[0];
      const r0 = (await mock.getPerformance(k0)).axisRangeMax / 1000;
      await mock.startCalibration();
      mock.simulatePress(k0.id, r0);
      expect((await mock.getAxisData('calibration', k0.row)).values[k0.col]).toBe(1);
      mock.simulatePress(k0.id, 0);
      await mock.stopCalibration();
    }

    // 3. calOdd: reports 3, 255, 0x0102 on three distinct keys; other keys stay normal and reach 2
    {
      const { mock, layout } = await setupGeneric(mockName, { calOdd: true });
      const [k0, k1, k2, k3] = layout.keys;
      expect((await mock.getAxisData('calibration', k0.row)).values[k0.col]).toBe(3);
      expect((await mock.getAxisData('calibration', k1.row)).values[k1.col]).toBe(255);
      expect((await mock.getAxisData('calibration', k2.row)).values[k2.col]).toBe(0x0102);
      expect((await mock.getAxisData('calibration', k3.row)).values[k3.col]).toBe(1);

      await mock.startCalibration();
      const r3 = (await mock.getPerformance(k3)).axisRangeMax / 1000;
      mock.simulatePress(k0.id, 4.0);
      mock.simulatePress(k3.id, r3);
      expect((await mock.getAxisData('calibration', k0.row)).values[k0.col]).toBe(3);
      expect((await mock.getAxisData('calibration', k3.row)).values[k3.col]).toBe(2);
      await mock.stopCalibration();
    }

    // 4. calMovesProfile: profile changes during calibration session
    {
      const { mock } = await setupGeneric(mockName, { calMovesProfile: true });
      expect(await mock.getActiveProfile()).toBe(0);
      await mock.startCalibration();
      expect(await mock.getActiveProfile()).toBe(1);
      await mock.stopCalibration();
      expect(await mock.getActiveProfile()).toBe(1);
    }

    // 5. calSilent: 04 03 02 never answers, while adc/route/keyStatus still answer
    vi.useFakeTimers();
    {
      const { mock, layout } = await setupGeneric(mockName, { calSilent: true });
      const r = layout.rows[0];
      const adcP = mock.getAxisData('adc', r);
      const routeP = mock.getAxisData('route', r);
      const statusP = mock.getAxisData('keyStatus', r);
      await vi.runAllTimersAsync();
      expect((await adcP).values.length).toBeGreaterThan(0);
      expect((await routeP).values.length).toBeGreaterThan(0);
      expect((await statusP).values.length).toBeGreaterThan(0);

      const calErrP = mock.getAxisData('calibration', r).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1600);
      expect(await calErrP).toBeInstanceOf(TransportTimeoutError);
    }

    // 6. calTimeout:'start' — start IS applied, reply is lost; stop works and exits calibration
    {
      const { mock, layout } = await setupGeneric(mockName, { calTimeout: 'start' });
      const k0 = layout.keys[0];
      const p0P = mock.getPerformance(k0);
      await vi.runAllTimersAsync();
      const r0 = (await p0P).axisRangeMax / 1000;

      const startErrP = mock.startCalibration().catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1600);
      expect(await startErrP).toBeInstanceOf(TransportTimeoutError);

      // Start WAS applied: pressing >= 90% reports 2.
      mock.simulatePress(k0.id, r0);
      const calDuringP = mock.getAxisData('calibration', k0.row);
      await vi.runAllTimersAsync();
      expect((await calDuringP).values[k0.col]).toBe(2);

      const stopP = mock.stopCalibration();
      await vi.runAllTimersAsync();
      await stopP;
      const calAfterP = mock.getAxisData('calibration', k0.row);
      await vi.runAllTimersAsync();
      expect((await calAfterP).values[k0.col]).toBe(1);
    }

    // 7. calTimeout:'stop' — first stop is lost AND NOT applied; second stop succeeds and applies
    {
      const { mock, keys } = await withUncalibratedKeys(mockName, { calTimeout: 'stop' });
      const k0 = keys[0];
      const p0P = mock.getPerformance(k0);
      await vi.runAllTimersAsync();
      const r0 = (await p0P).axisRangeMax / 1000;

      const startP = mock.startCalibration();
      await vi.runAllTimersAsync();
      await startP;

      mock.simulatePressPos(k0.row, k0.col, r0);
      const c2P = mock.getAxisData('calibration', k0.row);
      await vi.runAllTimersAsync();
      expect((await c2P).values[k0.col]).toBe(2);

      // First stop: lost and NOT applied (still calibrating, 04 01 still 0, 04 03 02 still 2).
      const stop1ErrP = mock.stopCalibration().catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1600);
      expect(await stop1ErrP).toBeInstanceOf(TransportTimeoutError);

      const stillCalP = mock.getAxisData('calibration', k0.row);
      const stillPerfP = mock.getPerformance(k0);
      await vi.runAllTimersAsync();
      expect((await stillCalP).values[k0.col]).toBe(2);
      expect((await stillPerfP).calibrate).toBe(0);

      // Second stop: succeeds and writes RAM + flash.
      const stop2P = mock.stopCalibration();
      await vi.runAllTimersAsync();
      await stop2P;

      const donePerfP = mock.getPerformance(k0);
      await vi.runAllTimersAsync();
      expect((await donePerfP).calibrate).toBe(1);

      const replugged = mock.replug();
      replugged.setSupport('generic');
      const flashPerfP = replugged.getPerformance(k0);
      await vi.runAllTimersAsync();
      expect((await flashPerfP).calibrate).toBe(1);
    }
  });
});

describe('per-key custom range 90% boundary & devQuirksFromSearch calibration quirks', () => {
  it('uses each key\'s own range (4500 µm -> 4050 µm, 3000 µm -> 2700 µm, 3500 µm -> 3150 µm)', async () => {
    const cases: readonly { name: WriteMockName; key: KeyPos; um: number; below: number; at: number }[] = [
      { name: 'godd', key: { row: 1, col: 0 }, um: 4500, below: 4.049, at: 4.05 },
      { name: 'g75', key: { row: 0, col: 0 }, um: 3500, below: 3.149, at: 3.15 },
      { name: 'g60', key: { row: 1, col: 0 }, um: 3000, below: 2.699, at: 2.7 },
    ];
    for (const tc of cases) {
      const quirks: GenericMockQuirks = tc.name === 'g60' ? { range: { key: '1,0', um: tc.um } } : {};
      const { mock } = await setupGeneric(tc.name, quirks);
      expect((await mock.getPerformance(tc.key)).axisRangeMax).toBe(tc.um);
      await mock.startCalibration();
      mock.simulatePressPos(tc.key.row, tc.key.col, tc.below);
      expect((await mock.getAxisData('calibration', tc.key.row)).values[tc.key.col], `${tc.name} below`).toBe(1);
      mock.simulatePressPos(tc.key.row, tc.key.col, tc.at);
      expect((await mock.getAxisData('calibration', tc.key.row)).values[tc.key.col], `${tc.name} at 90%`).toBe(2);
      await mock.stopCalibration();
    }
  });

  it('devQuirksFromSearch parses all 6 calibration quirks in DEV and returns undefined outside DEV or without ?mock=', () => {
    expect(devQuirksFromSearch(
      '?mock=g60&quirk=calTimeout:start&quirk=calSilent&quirk=calResets:true&quirk=calNeverNew&quirk=calOdd&quirk=calMovesProfile',
    )).toEqual({
      calTimeout: 'start',
      calSilent: true,
      calResets: true,
      calNeverNew: true,
      calOdd: true,
      calMovesProfile: true,
    });
    expect(devQuirksFromSearch(
      '?mock=g75&quirk=calTimeout:stop&quirk=calSilent:false&quirk=calResets:false&quirk=calNeverNew:false&quirk=calOdd:false&quirk=calMovesProfile:false',
    )).toEqual({
      calTimeout: 'stop',
      calSilent: false,
      calResets: false,
      calNeverNew: false,
      calOdd: false,
      calMovesProfile: false,
    });
    expect(devQuirksFromSearch('?mock=g60&quirk=calTimeout:invalid')).toEqual({});
    expect(devQuirksFromSearch('?quirk=calSilent')).toBeUndefined();
    vi.stubEnv('DEV', false);
    expect(devQuirksFromSearch('?mock=g60&quirk=calSilent')).toBeUndefined();
  });
});
