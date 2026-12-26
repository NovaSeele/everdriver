// R159-2..6 & S5: one odd value never takes the whole keyboard, and local restores run to the end.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GenericMockTransport, createGenericMock } from '../src/protocol';
import type { GenericMockName, GenericMockOptions, LightingBase } from '../src/protocol';
import { encodePerformance, le16 } from '../src/protocol/codec';
import type { WriteKind } from '../src/protocol/genericWrite';
import { isWriteCommand } from '../src/protocol/safety';
import { setLocale } from '../src/i18n/locale';
import { t as tr, vi as viDict } from '../src/i18n/vi';
import { en as enDict } from '../src/i18n/en';
import { zh as zhDict } from '../src/i18n/zh';
import { useDeviceStore } from '../src/stores/device';
import { useKeymapStore } from '../src/stores/keymap';
import { useLightingStore } from '../src/stores/lighting';
import { MKBW_RECORD_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwBackup, MkbwJournalEntry, MkbwRecord } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { useSettingsStore } from '../src/stores/settings';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

const ALL_KINDS: readonly WriteKind[] = [
  'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep',
];

const tracker = createPiniaTracker();

function wrapHandle(
  mock: GenericMockTransport,
  fn: (req: number[], orig: (req: number[]) => Uint8Array | null) => Uint8Array | null,
): void {
  const target = mock as unknown as { handleGeneric: (req: number[]) => Uint8Array | null };
  const orig = target.handleGeneric.bind(mock);
  target.handleGeneric = (req: number[]) => fn(req, orig);
}

interface OddBoardPatch {
  /** Override `04 01 r c` byte 4 (mode) until `04 02 r c` is written. */
  perfMode?: { row: number; col: number; mode: number };
  /** Override `02 08 00` reply bytes (read-only list). */
  lightingAreasReply?: number[];
  /** Override `02 03 03 p` bytes 4..35 until `02 03 04 p` is written. */
  profileName?: { profile: number; bytes: number[] };
  /** Override `05 01 area 00` byte 8 (direction) and/or byte 9 (paletteIndex) until `05 02 area 00` is written. */
  lightBase?: Array<{ area: number; direction?: number; paletteIndex?: number }>;
  /** Override `02 0D 01` minutes (uint16 LE at bytes 3..4) until `02 0D 00` is written. */
  rgbSleep?: number;
  /** Change a `05 03 00 page` reply (LED page of area 0). */
  ledPage?: (page: number, rep: Uint8Array) => void;
}

function applyOddPatch(mock: GenericMockTransport, patch: OddBoardPatch): void {
  let perfWritten = false;
  let nameWritten = false;
  const lightWritten = new Set<number>();
  let sleepWritten = false;

  wrapHandle(mock, (req, orig) => {
    const [f, op, a, b] = req;
    if (patch.perfMode && f === 0x04 && op === 0x02 && a === patch.perfMode.row && b === patch.perfMode.col) {
      perfWritten = true;
    }
    if (patch.profileName && f === 0x02 && op === 0x03 && a === 0x04 && b === patch.profileName.profile) {
      nameWritten = true;
    }
    if (patch.lightBase && f === 0x05 && op === 0x02 && b === 0x00) {
      lightWritten.add(a);
    }
    if (patch.rgbSleep !== undefined && f === 0x02 && op === 0x0d && a === 0x00) {
      sleepWritten = true;
    }

    if (patch.lightingAreasReply && f === 0x02 && op === 0x08 && a === 0x00) {
      const out = new Uint8Array(64);
      out.set(patch.lightingAreasReply.slice(0, 64));
      return out;
    }

    const rep = orig(req);
    if (!rep) return null;

    if (patch.ledPage && f === 0x05 && op === 0x03 && a === 0) patch.ledPage(b, rep);
    if (patch.perfMode && !perfWritten && f === 0x04 && op === 0x01 && a === patch.perfMode.row && b === patch.perfMode.col) {
      rep[4] = patch.perfMode.mode & 0xff;
    }
    if (patch.profileName && !nameWritten && f === 0x02 && op === 0x03 && a === 0x03 && b === patch.profileName.profile) {
      rep.fill(0, 4, 36);
      rep.set(patch.profileName.bytes.slice(0, 32), 4);
    }
    if (patch.lightBase && f === 0x05 && op === 0x01 && b === 0x00 && !lightWritten.has(a)) {
      const spec = patch.lightBase.find((x) => x.area === a);
      if (spec) {
        if (spec.direction !== undefined) rep[8] = spec.direction & 0xff;
        if (spec.paletteIndex !== undefined) rep[9] = spec.paletteIndex & 0xff;
      }
    }
    if (patch.rgbSleep !== undefined && !sleepWritten && f === 0x02 && op === 0x0d && a === 0x01) {
      const [lo, hi] = le16(patch.rgbSleep);
      rep[3] = lo;
      rep[4] = hi;
    }
    return rep;
  });
}

async function connectPatched(
  name: GenericMockName = 'g60',
  patch: OddBoardPatch = {},
  opts?: GenericMockOptions,
) {
  const mock = createGenericMock(name, { latencyMs: 0, ...opts });
  applyOddPatch(mock, patch);
  const mod = await import('../src/protocol/mockGeneric');
  const spy = vi.spyOn(mod, 'createGenericMock').mockReturnValueOnce(mock);
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  const sync = useSyncStore();
  try {
    await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  } finally {
    spy.mockRestore();
  }
  const { baseline } = await waitForAutoWrites(mkbw);
  return { device, mkbw, sync, mock, baseline };
}

function writeFramesSince(mock: GenericMockTransport, startIdx: number): number[][] {
  return mock.frameLog.slice(startIdx).map((e) => e.req).filter((f) => isWriteCommand(f));
}

function seedJournal(kbKey: string, entries: MkbwJournalEntry[]): void {
  const raw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
  if (!raw) throw new Error(`missing stored record for ${kbKey}`);
  const rec = JSON.parse(raw) as MkbwRecord;
  rec.journal = entries;
  rec.v = entries.some((e) => e.mode !== undefined) ? 2 : 1;
  localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));
}

function readStoredJournal(kbKey: string): MkbwJournalEntry[] {
  const raw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
  return raw ? (JSON.parse(raw) as MkbwRecord).journal : [];
}

beforeEach(async () => {
  installLocks();
  fakeProfilePollInterval();
  tracker.freshPinia();
  await setLocale('en');
  localStorage.clear();
});

afterEach(async () => {
  await tracker.disconnectAll();
  removeLocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

describe('R159-2..7 & S5: odd keyboard values and resilient local restore', () => {
  // 1. R159-2: mode 3 and mode 0x80 on one key.
  // Before fix: validatePerformance rejected mode outside 0..2 so waitForAutoWrites failed (view mode),
  // and perfValidForFeature did not check mode so perf/advanced lacked the perfRange reason.
  it.each([3, 0x80])('1. one key with mode %i: writes on, perf & advanced off with perfRange, rest on, keymap edit restores', async (oddMode) => {
    const { device, mkbw, sync, mock } = await connectPatched('g60', {
      perfMode: { row: 1, col: 0, mode: oddMode },
    });

    expect(mkbw.writesActive).toBe(true);
    expect(mkbw.factsReadError).toBeNull();
    expect(mkbw.featureChecks.perf).toEqual({ kind: 'perf', ok: false, reason: tr('mkbw.feat.perfRange') });
    expect(mkbw.featureChecks.advanced).toEqual({ kind: 'advanced', ok: false, reason: tr('mkbw.feat.perfRange') });
    for (const k of ['keymap', 'lightBase', 'palette', 'ledPage', 'profileSelect', 'profileName', 'rgbSleep'] as const) {
      expect(mkbw.featureChecks[k].ok, k).toBe(true);
    }

    const keymap = useKeymapStore();
    await keymap.load();
    const k1 = device.keys[1];
    const origCode = keymap.values[0][k1.id];
    const nextCode = origCode === 0x05 ? 0x06 : 0x05;
    keymap.applyKeycode([k1.id], nextCode);
    await sync.flush();
    expect(await mock.getKeycode(k1, 0)).toBe(nextCode);

    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toBe(tr('mkbw.restore.done', { n: 1 }));
    expect(await mock.getKeycode(k1, 0)).toBe(origCode);
    expect((await mock.getPerformance({ row: 1, col: 0 })).mode).toBe(oddMode);
    expect(writeFramesSince(mock, start).filter((f) => f[0] === 0x04 && f[1] === 0x02)).toHaveLength(0);
  });

  // 2. R159-3: duplicate lighting area id 0 / 1 vs id > 1.
  // Before fix: decodeLightingAreas returned truncated=false on duplicate id 0 or 1,
  // so validateBackupFile failed on seenAreas.has(area) and writes never turned on.
  it.each([
    { label: 'area id 0 listed twice', reply: [0x02, 0x08, 0x00, 2, 0, 15, 6, 16, 0, 15, 6, 16] },
    { label: 'area id 1 listed twice', reply: [0x02, 0x08, 0x00, 3, 0, 15, 6, 16, 1, 6, 1, 20, 1, 6, 1, 20] },
  ])('2a. $label: writes on, only lightBase/palette/ledPage off with lightingTruncated', async ({ reply }) => {
    const { mkbw } = await connectPatched('g75', { lightingAreasReply: reply });

    expect(mkbw.writesActive).toBe(true);
    expect(mkbw.factsReadError).toBeNull();
    for (const k of ['lightBase', 'palette', 'ledPage'] as const) {
      expect(mkbw.featureChecks[k], k).toEqual({
        kind: k,
        ok: false,
        reason: tr('mkbw.feat.lightingTruncated'),
      });
    }
    for (const k of ['keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep'] as const) {
      expect(mkbw.featureChecks[k].ok, k).toBe(true);
    }
  });

  it('2b. area id above 1 listed twice changes nothing: all 9 write kinds stay on', async () => {
    const { mkbw } = await connectPatched('g75', {
      lightingAreasReply: [0x02, 0x08, 0x00, 4, 0, 15, 6, 16, 1, 6, 1, 20, 2, 4, 1, 8, 2, 4, 1, 8],
    });

    expect(mkbw.writesActive).toBe(true);
    for (const k of ALL_KINDS) {
      expect(mkbw.featureChecks[k].ok, k).toBe(true);
    }
  });

  // 3. R159-4 + S5: undecodable / cut-character / empty profile names.
  // Before fix: buildPlanA compared only storedProfileName(name) === readName (false for all-C3 and cut-char)
  // so unchanged restore sent a name frame and failed; renamed restore stopped on Lock 2 refusal without restoring the rest.
  it.each([
    { label: 'all 0xC3 bytes', bytes: Array<number>(32).fill(0xc3) },
    { label: '32-byte name cut inside a character', bytes: [...Array<number>(30).fill(0x61), 0xe2, 0x82] },
    { label: 'short name with invalid UTF-8 byte', bytes: [0x61, 0x62, 0xc3] },
    { label: 'empty profile name', bytes: [] as number[] },
  ])('3. $label: unchanged restores ok with 0 name frames & no skipped text; renamed restores rest with 0 name frames & skipped text', async ({ bytes }) => {
    const { device, mkbw, sync, mock } = await connectPatched('g60', {
      profileName: { profile: 0, bytes },
    });

    // Unchanged name: restore ok, 0 name write frames, no "skipped" text.
    const startUnchanged = mock.frameLog.length;
    const resUnchanged = await mkbw.restoreFromBaseline(0);
    expect(resUnchanged.ok, resUnchanged.message).toBe(true);
    expect(resUnchanged.message).toBe(tr('mkbw.restore.nothing'));
    expect(writeFramesSince(mock, startUnchanged).filter((f) => f[0] === 0x02 && f[1] === 0x03 && f[2] === 0x04)).toHaveLength(0);

    // Edit a keymap key and rename profile 0 in the app.
    const keymap = useKeymapStore();
    await keymap.load();
    const k1 = device.keys[1];
    const origCode = keymap.values[0][k1.id];
    const nextCode = origCode === 0x05 ? 0x06 : 0x05;
    keymap.applyKeycode([k1.id], nextCode);
    await sync.flush();
    await device.renameProfile(0, 'Renamed');
    expect(await mock.getProfileName(0)).toBe('Renamed');

    const startRenamed = mock.frameLog.length;
    const resRenamed = await mkbw.restoreFromBaseline(0);
    expect(resRenamed.ok, resRenamed.message).toBe(true);
    expect(writeFramesSince(mock, startRenamed).filter((f) => f[0] === 0x02 && f[1] === 0x03 && f[2] === 0x04)).toHaveLength(0);
    expect(await mock.getKeycode(k1, 0)).toBe(origCode);
    expect(await mock.getProfileName(0)).toBe('Renamed');
    const nameWhat = tr('mkbw.restore.jobName', { n: 1 });
    expect(resRenamed.message).toContain(tr('mkbw.restore.done', { n: 1 }));
    expect(resRenamed.message).toContain(tr('mkbw.restore.skipped', { what: nameWhat }));
    expect(resRenamed.message).not.toContain(tr('mkbw.restore.nothing'));
  });

  // 4. R159-5 + S5: paletteIndex 200, direction 5, rgbSleep 300.
  // Before fix: runRestoreInSlot did not call splitUnwritable, so Lock 2 refused the write and stopped the restore with ok: false.
  it.each([
    {
      label: 'palette index 200',
      patch: { lightBase: [{ area: 0, paletteIndex: 200 }] } as OddBoardPatch,
      changeOdd: async () => {
        const lighting = useLightingStore();
        await lighting.load();
        lighting.applyBase(0, { paletteIndex: 0 }, 'palette');
      },
      isSkippedFrame: (f: number[]) => f[0] === 0x05 && f[1] === 0x02 && f[2] === 0 && f[3] === 0,
      verifyKept: async (mock: GenericMockTransport) => expect((await mock.getLightingBase(0)).paletteIndex).toBe(0),
      expectedWhat: () => tr('mkbw.restore.jobLightBase', { area: 1 }),
    },
    {
      label: 'direction 5',
      patch: { lightBase: [{ area: 0, direction: 5 }] } as OddBoardPatch,
      changeOdd: async () => {
        const lighting = useLightingStore();
        await lighting.load();
        lighting.applyBase(0, { direction: 0 }, 'direction');
      },
      isSkippedFrame: (f: number[]) => f[0] === 0x05 && f[1] === 0x02 && f[2] === 0 && f[3] === 0,
      verifyKept: async (mock: GenericMockTransport) => expect((await mock.getLightingBase(0)).direction).toBe(0),
      expectedWhat: () => tr('mkbw.restore.jobLightBase', { area: 1 }),
    },
    {
      label: 'RGB sleep 300',
      patch: { rgbSleep: 300 } as OddBoardPatch,
      changeOdd: async () => {
        const settings = useSettingsStore();
        await settings.load();
        settings.setRgbSleep(10);
      },
      isSkippedFrame: (f: number[]) => f[0] === 0x02 && f[1] === 0x0d && f[2] === 0x00,
      verifyKept: async (mock: GenericMockTransport) => expect(await mock.getRgbSleep()).toBe(10),
      expectedWhat: () => tr('mkbw.restore.phaseRgbSleep'),
    },
  ])('4. $label: unchanged skips nothing; changed restores keymap & travel, sends 0 frames for skipped item, ok & names it', async ({
    patch, changeOdd, isSkippedFrame, verifyKept, expectedWhat,
  }) => {
    const { device, mkbw, sync, mock } = await connectPatched('g60', patch);

    // Unchanged: nothing skipped.
    const startUnchanged = mock.frameLog.length;
    const resUnchanged = await mkbw.restoreFromBaseline(0);
    expect(resUnchanged.ok, resUnchanged.message).toBe(true);
    expect(resUnchanged.message).toBe(tr('mkbw.restore.nothing'));
    expect(writeFramesSince(mock, startUnchanged)).toHaveLength(0);

    // Change the odd item + keymap key + travel through the real stores.
    await changeOdd();
    const keymap = useKeymapStore();
    const perf = usePerformanceStore();
    await keymap.load();
    await perf.load();
    const k1 = device.keys[1];
    const origCode = keymap.values[0][k1.id];
    const origPerf = { ...perf.values[k1.id] };
    keymap.applyKeycode([k1.id], origCode === 0x05 ? 0x06 : 0x05);
    const nextAct = Math.abs(origPerf.rtFirstTouch - 1.5) < 0.05 ? 1.8 : 1.5;
    perf.apply([k1.id], () => ({ normalPress: nextAct, rtFirstTouch: nextAct }), 'travel');
    await sync.flush();

    expect(await mock.getKeycode(k1, 0)).not.toBe(origCode);
    expect((await mock.getPerformance(k1)).rtFirstTouch).toBeCloseTo(nextAct, 3);

    const startRestore = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(writeFramesSince(mock, startRestore).filter(isSkippedFrame)).toHaveLength(0);
    expect(await mock.getKeycode(k1, 0)).toBe(origCode);
    expect((await mock.getPerformance(k1)).rtFirstTouch).toBeCloseTo(origPerf.rtFirstTouch, 3);
    await verifyKept(mock);
    expect(res.message).toContain(tr('mkbw.restore.done', { n: 2 }));
    expect(res.message).toContain(tr('mkbw.restore.skipped', { what: expectedWhat() }));
  });

  // 5. Picked file (restoreFile) with an out-of-limit changed value is still refused before the first write frame.
  // Guardrail against accidentally applying S5 skip logic to restoreFile.
  it.each([
    {
      label: 'palette index 200',
      patch: { lightBase: [{ area: 0, paletteIndex: 200 }] } as OddBoardPatch,
      changeOdd: async () => {
        const lighting = useLightingStore();
        await lighting.load();
        lighting.applyBase(0, { paletteIndex: 0 }, 'palette');
      },
      limitKey: 'mkbw.restore.limit.lighting' as const,
    },
    {
      label: 'direction 5',
      patch: { lightBase: [{ area: 0, direction: 5 }] } as OddBoardPatch,
      changeOdd: async () => {
        const lighting = useLightingStore();
        await lighting.load();
        lighting.applyBase(0, { direction: 0 }, 'direction');
      },
      limitKey: 'mkbw.restore.limit.lighting' as const,
    },
    {
      label: 'RGB sleep 300',
      patch: { rgbSleep: 300 } as OddBoardPatch,
      changeOdd: async () => {
        const settings = useSettingsStore();
        await settings.load();
        settings.setRgbSleep(10);
      },
      limitKey: 'mkbw.restore.limit.rgbSleep' as const,
    },
    {
      label: 'empty profile name',
      patch: { profileName: { profile: 0, bytes: [] } } as OddBoardPatch,
      changeOdd: async (device: ReturnType<typeof useDeviceStore>) => {
        await device.renameProfile(0, 'Renamed');
      },
      limitKey: 'mkbw.restore.limit.profileName' as const,
    },
  ])('5. picked file with changed $label is still refused before the first write frame', async ({ patch, changeOdd, limitKey }) => {
    const { device, mkbw, sync, mock, baseline } = await connectPatched('g60', patch);
    const fileCopy = structuredClone(baseline) as MkbwBackup;

    await changeOdd(device);
    const keymap = useKeymapStore();
    await keymap.load();
    const k1 = device.keys[1];
    keymap.applyKeycode([k1.id], keymap.values[0][k1.id] === 0x05 ? 0x06 : 0x05);
    await sync.flush();

    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromFile(fileCopy);
    expect(res.ok).toBe(false);
    expect(writeFramesSince(mock, start)).toHaveLength(0);
    expect(res.message).toContain(tr(limitKey));
  });

  it('5b. picked file with changed perf mode 3 (valid schema under R159-2) is still refused before the first write frame', async () => {
    const { device, mkbw, mock, baseline } = await connectPatched('g60');
    const fileCopy = structuredClone(baseline) as MkbwBackup;
    const k0 = device.keys[0];
    const cell = `${k0.row},${k0.col}`;
    const oddPerf = { ...fileCopy.perf[cell].value, mode: 3 as 0 };
    const frame = encodePerformance(k0, oddPerf);
    frame[1] = 0x01;
    fileCopy.perf[cell] = {
      value: oddPerf,
      hex: frame.map((b) => (b & 0xff).toString(16).padStart(2, '0')).join(' '),
    };

    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromFile(fileCopy);
    expect(res.ok).toBe(false);
    expect(writeFramesSince(mock, start)).toHaveLength(0);
    expect(res.message).toContain(tr('mkbw.restore.limit.perf'));
  });

  // 6. Journal entry whose before value cannot be written back stays open after restoreJournal, while others settle.
  // Before fix: restoreJournal stopped on the unwritable entry (ok: false) and left the other entries unsettled too.
  it('6. journal restore leaves unwritable entries open (Plan A/RGB and Plan B) while settling writable entries', async () => {
    const { device, mkbw, sync, mock } = await connectPatched('g60', { rgbSleep: 300 });
    const kbKey = mkbw.activeKbKey!;

    const settings = useSettingsStore();
    const keymap = useKeymapStore();
    const perf = usePerformanceStore();
    await settings.load();
    await keymap.load();
    await perf.load();

    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const origCode = keymap.values[0][k1.id];
    const origPerf0 = { ...perf.values[k0.id] };
    const origPerf1 = { ...perf.values[k1.id] };

    settings.setRgbSleep(10);
    keymap.applyKeycode([k1.id], origCode === 0x05 ? 0x06 : 0x05);
    const nextAct = Math.abs(origPerf1.rtFirstTouch - 1.5) < 0.05 ? 1.8 : 1.5;
    perf.apply([k1.id], () => ({ normalPress: nextAct, rtFirstTouch: nextAct }), 'travel');
    await sync.flush();

    const openEntries: MkbwJournalEntry[] = [
      { id: 'r159:1', profile: null, kind: 'rgbSleep', applied: 'atOnce', targets: [{ target: 'rgbSleep', before: 300 }], state: 'differs' },
      { id: 'r159:2', profile: 0, kind: 'keymap', applied: 'onCommit', mode: 0, targets: [{ target: `keymap:0:${k1.row},${k1.col}`, before: origCode }], state: 'differs' },
      { id: 'r159:3', profile: 0, kind: 'perf', applied: 'onCommit', targets: [{ target: `perf:${k1.row},${k1.col}`, before: origPerf1 }], state: 'differs' },
      { id: 'r159:4', profile: 0, kind: 'perf', applied: 'onCommit', targets: [{ target: `perf:${k0.row},${k0.col}`, before: { ...origPerf0, mode: 3 } }], state: 'differs' },
    ];
    seedJournal(kbKey, openEntries);
    mkbw.refresh();

    const start = mock.frameLog.length;
    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);
    const writes = writeFramesSince(mock, start);
    expect(writes.filter((f) => f[0] === 0x02 && f[1] === 0x0d && f[2] === 0x00)).toHaveLength(0);
    expect(writes.filter((f) => f[0] === 0x04 && f[1] === 0x02 && f[2] === k0.row && f[3] === k0.col)).toHaveLength(0);
    expect(await mock.getKeycode(k1, 0)).toBe(origCode);
    expect((await mock.getPerformance(k1)).rtFirstTouch).toBeCloseTo(origPerf1.rtFirstTouch, 3);
    expect((await mock.getPerformance(k0)).mode).toBe(origPerf0.mode);
    expect(await mock.getRgbSleep()).toBe(10);

    expect(mkbw.journal.map((e) => e.id)).toEqual(['r159:1', 'r159:4']);
    expect(readStoredJournal(kbKey).map((e) => e.id)).toEqual(['r159:1', 'r159:4']);
    expect(res.message).toContain(tr('mkbw.restore.done', { n: 2 }));
    expect(res.message).toContain(tr('mkbw.restore.skipped', { what: tr('mkbw.restore.phaseRgbSleep') }));
    expect(res.message).toContain(tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobPerf', { key: device.legend(k0) }) }));
  });

  // 7. R159-6: empty profile name shows "Profile 1" after connect AND after restore.
  // Before fix: runRestoreInSlot copied raw "" from afterData.profileNames into device.profileNames[0].
  it('7. empty profile name shows "Profile 1" after connect and after restore', async () => {
    const { device, mkbw, sync, baseline } = await connectPatched('g60', {
      profileName: { profile: 0, bytes: [] },
    });

    expect(baseline.name).toBe('');
    expect(device.profileNames[0]).toBe('Profile 1');
    expect(device.activeProfileName).toBe('Profile 1');

    const keymap = useKeymapStore();
    await keymap.load();
    const k1 = device.keys[1];
    keymap.applyKeycode([k1.id], keymap.values[0][k1.id] === 0x05 ? 0x06 : 0x05);
    await sync.flush();

    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(device.profileNames[0]).toBe('Profile 1');
    expect(device.activeProfileName).toBe('Profile 1');
  });

  // 8. More than 3 skipped items: 3 names plus count line, no "nothing to restore", and texts exist in vi, en, zh.
  // Before fix: skipped/skippedMore keys and splitting did not exist.
  it('8a. 4 skipped items (baseline restore) show 3 names plus singular count line, and no nothing-to-restore when 0 restored', async () => {
    const { device, mkbw, sync } = await connectPatched('g75', {
      profileName: { profile: 0, bytes: Array<number>(32).fill(0xc3) },
      lightBase: [
        { area: 0, paletteIndex: 200 },
        { area: 1, direction: 5 },
      ],
      rgbSleep: 300,
    });

    const lighting = useLightingStore();
    const settings = useSettingsStore();
    await lighting.load();
    await settings.load();

    await device.renameProfile(0, 'Changed');
    lighting.applyBase(0, { paletteIndex: 0 }, 'p0');
    lighting.applyBase(1, { direction: 0 }, 'd1');
    settings.setRgbSleep(10);
    await sync.flush();

    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toBe([
      tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobName', { n: 1 }) }),
      tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobLightBase', { area: 1 }) }),
      tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobLightBase', { area: 2 }) }),
      tr('mkbw.restore.skippedMore', { k: 1 }),
    ].join(' '));
    expect(res.message).not.toContain(tr('mkbw.restore.nothing'));
    expect(res.message).not.toContain(tr('mkbw.restore.phaseRgbSleep'));
  });

  it('8b. 5 skipped items (journal restore) show 3 names plus plural count line (k = 2)', async () => {
    const { device, mkbw, mock } = await connectPatched('g75');
    const kbKey = mkbw.activeKbKey!;
    const base0 = await mock.getLightingBase(0);
    const base1 = await mock.getLightingBase(1);
    const badBase0: LightingBase = { ...base0, paletteIndex: 200 };
    const badBase1: LightingBase = { ...base1, direction: 5 };

    await device.renameProfile(0, 'P1New');
    await device.renameProfile(1, 'P2New');

    seedJournal(kbKey, [
      { id: 'r159s:1', profile: null, kind: 'profileName', applied: 'atOnce', targets: [{ target: 'profileName:0', before: '' }], state: 'differs' },
      { id: 'r159s:2', profile: null, kind: 'profileName', applied: 'atOnce', targets: [{ target: 'profileName:1', before: '\uFFFD'.repeat(32) }], state: 'differs' },
      { id: 'r159s:3', profile: 0, kind: 'lightBase', applied: 'onCommit', targets: [{ target: 'lightBase:0', before: badBase0 }], state: 'differs' },
      { id: 'r159s:4', profile: 0, kind: 'lightBase', applied: 'onCommit', targets: [{ target: 'lightBase:1', before: badBase1 }], state: 'differs' },
      { id: 'r159s:5', profile: null, kind: 'rgbSleep', applied: 'atOnce', targets: [{ target: 'rgbSleep', before: 300 }], state: 'differs' },
    ]);
    mkbw.refresh();

    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toBe([
      tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobName', { n: 1 }) }),
      tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobName', { n: 2 }) }),
      tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobLightBase', { area: 1 }) }),
      tr('mkbw.restore.skippedMore', { k: 2 }),
    ].join(' '));
    expect(res.message).toContain('2 more values could not be put back.');
    expect(mkbw.journal.map((e) => e.id)).toEqual(['r159s:1', 'r159s:2', 'r159s:3', 'r159s:4', 'r159s:5']);
  });

  it('8c. skipped and skippedMore texts exist and format in vi, en, and zh', async () => {
    for (const [name, dict] of [['vi', viDict], ['en', enDict], ['zh', zhDict]] as const) {
      expect(dict['mkbw.restore.skipped'], `${name} skipped`).toContain('{what}');
      expect(dict['mkbw.restore.skippedMore'], `${name} skippedMore`).toContain('{k');
    }

    await setLocale('vi');
    expect(tr('mkbw.restore.skipped', { what: tr('mkbw.restore.phaseRgbSleep') }))
      .toBe('Không ghi lại được thời gian tắt đèn RGB khi rảnh.');
    expect(tr('mkbw.restore.skippedMore', { k: 2 }))
      .toBe('Còn 2 giá trị khác cũng không ghi lại được.');

    await setLocale('en');
    expect(tr('mkbw.restore.skipped', { what: tr('mkbw.restore.phaseRgbSleep') }))
      .toBe('Could not put back RGB sleep timeout.');
    expect(tr('mkbw.restore.skippedMore', { k: 1 }))
      .toBe('1 more value could not be put back.');
    expect(tr('mkbw.restore.skippedMore', { k: 2 }))
      .toBe('2 more values could not be put back.');

    await setLocale('zh');
    expect(tr('mkbw.restore.skipped', { what: tr('mkbw.restore.phaseRgbSleep') }))
      .toBe('无法恢复RGB 休眠时间。');
    expect(tr('mkbw.restore.skippedMore', { k: 2 }))
      .toBe('另有 2 个数值也无法恢复。');
  });

  // 9. R159-7: an LED flag other than 00/FF. A page write would put 00 there, for the neighbours of an edited LED too.
  // Before fix: such a flag read as "not custom", per-key colours stayed on, and a restore rewrote the page.
  it.each(['baseline', 'file'] as const)('9a. LED flag 0x80: only ledPage off; a restore from the %s sends no LED frame and names the page', async (from) => {
    let otherApp = false;
    const { device, mkbw, sync, mock, baseline } = await connectPatched('g75', {
      ledPage: (page, rep) => {
        if (page !== 2) return;
        rep[11] = 0x80;
        if (otherApp) rep.set([1, 2, 3, 0xff], 4);
      },
    });
    const copy = JSON.parse(JSON.stringify(baseline)) as MkbwBackup;
    for (const k of ALL_KINDS) expect(mkbw.featureChecks[k].ok, k).toBe(k !== 'ledPage');
    expect(mkbw.writesActive).toBe(true);

    otherApp = true; // the keyboard's colours were changed by another program after the backup
    const keymap = useKeymapStore();
    await keymap.load();
    const k1 = device.keys[1];
    const origCode = keymap.values[0][k1.id];
    keymap.applyKeycode([k1.id], origCode === 0x05 ? 0x06 : 0x05);
    await sync.flush();

    const start = mock.frameLog.length;
    const res = from === 'file' ? await mkbw.restoreFromFile(copy) : await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toContain(tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobLedPage', { area: 1, page: 3 }) }));
    expect(writeFramesSince(mock, start).filter((f) => f[0] === 0x05 && f[1] === 0x04)).toHaveLength(0);
    expect(await mock.getKeycode(k1, 0)).toBe(origCode);
  });

  it('9c. pages with only 00 and FF flags keep per-key colours on', async () => {
    const { mkbw, baseline } = await connectPatched('g75', {
      ledPage: (page, rep) => {
        for (let i = 7; i < (page === 8 ? 28 : 64); i += 4) rep[i] = (i >> 2) % 2 ? 0xff : 0x00;
      },
    });
    const flags = baseline.lighting.areas[0].ledPages!.flatMap((p) => p.value.map((v) => v.custom));
    expect(new Set(flags)).toEqual(new Set([true, false]));
    for (const k of ALL_KINDS) expect(mkbw.featureChecks[k].ok, k).toBe(true);
  });

  it('9b. an odd flag in the light strip bytes of the last page turns nothing off', async () => {
    const { mkbw } = await connectPatched('g75', {
      ledPage: (page, rep) => {
        if (page === 8) for (let i = 31; i < 64; i += 4) rep[i] = 0x80;
      },
    });
    for (const k of ALL_KINDS) expect(mkbw.featureChecks[k].ok, k).toBe(true);
  });
});
