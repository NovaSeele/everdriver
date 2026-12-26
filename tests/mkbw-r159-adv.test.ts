// R159-8, R159-9, R159-10: local restore skips unwritable advanced records and keeps pairs intact, with warn toast.
import { afterEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { AdvancedRecord, GenericMockTransport, KeyPos, PhysicalKey } from '../src/protocol';
import { isWriteCommand } from '../src/protocol/safety';
import { t as tr } from '../src/i18n/vi';
import { formatMessage } from '../src/lib/readErrorText';
import {
  buildPlanA, findNeverWrittenDesc, listNeverWritten, skipPairedNow,
} from '../src/lib/mkbwRestore';
import type { RestoreJob, RestoreProfileData } from '../src/lib/mkbwRestore';
import { useToast } from '../src/components/ui/toast';
import { useAdvancedStore } from '../src/stores/advanced';
import { useDeviceStore } from '../src/stores/device';
import { useKeymapStore } from '../src/stores/keymap';
import { useLightingStore } from '../src/stores/lighting';
import { MKBW_BACKUP_PREFIX, MKBW_RECORD_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwBackup, MkbwJournalEntry, MkbwRecord } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { useSyncStore } from '../src/stores/sync';
import { on, setHook, setupBoardStandard, w16 } from './helpers/boardStandard';
import type { Mut } from './helpers/boardStandard';

const activeDevices: Array<ReturnType<typeof useDeviceStore>> = [];

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

// Registered before setupBoardStandard so disconnects run while locks and mock hooks are still installed.
afterEach(async () => {
  while (activeDevices.length > 0) {
    const dev = activeDevices.pop()!;
    await dev.disconnect({ flush: false }).catch(() => undefined);
  }
  clearToasts();
});

setupBoardStandard();

const A_REQ = [6, 1, 3, 1] as const;
const S_REQ = [6, 1, 3, 2] as const;
const D_REQ = [6, 1, 3, 3] as const;
const F_REQ = [6, 1, 3, 4] as const;

const combine = (...muts: Mut[]): Mut => (req, res) => muts.reduce((acc, fn) => fn(req, acc), res);

const hookMtA = (): Mut => on(A_REQ, (r) => { r[4] = 3; w16(r, 5, 4); w16(r, 7, 0xe0); w16(r, 9, 200); });
const hookTglA = (): Mut => on(A_REQ, (r) => { r[4] = 4; w16(r, 5, 4); w16(r, 7, 200); });
const hookEndA = (): Mut => on(A_REQ, (r) => { r[4] = 5; w16(r, 5, 4); w16(r, 7, 5); w16(r, 9, 20); });
const hookMptOddA = (): Mut => on(A_REQ, (r) => {
  r[4] = 2; w16(r, 5, 4); w16(r, 7, 5); w16(r, 9, 6); w16(r, 11, 500); w16(r, 13, 500); w16(r, 15, 500);
});
const hookSocdMode9AS = (): Mut => combine(
  on(A_REQ, (r) => { r[4] = 6; r[5] = 3; r[6] = 2; w16(r, 7, 4); w16(r, 9, 22); w16(r, 11, 0); r[13] = 9; }),
  on(S_REQ, (r) => { r[4] = 6; r[5] = 3; r[6] = 1; w16(r, 7, 22); w16(r, 9, 4); w16(r, 11, 0); r[13] = 9; }),
);
const hookRsDelay90AS = (): Mut => combine(
  on(A_REQ, (r) => { r[4] = 7; r[5] = 3; r[6] = 2; w16(r, 7, 4); w16(r, 9, 22); w16(r, 11, 90); }),
  on(S_REQ, (r) => { r[4] = 7; r[5] = 3; r[6] = 1; w16(r, 7, 22); w16(r, 9, 4); w16(r, 11, 90); }),
);
const hookDksDead5000A = (): Mut => on(A_REQ, (r) => {
  r[4] = 1; for (let i = 5; i < 21; i++) r[i] = 0; w16(r, 5, 4); w16(r, 17, 5000); w16(r, 19, 5000);
});
const hookUnknownMode9A = (): Mut => on(A_REQ, (r) => { r[4] = 9; });
const hookSocdWritableDF = (): Mut => combine(
  on(D_REQ, (r) => { r[4] = 6; r[5] = 3; r[6] = 4; w16(r, 7, 7); w16(r, 9, 9); w16(r, 11, 0); r[13] = 0; }),
  on(F_REQ, (r) => { r[4] = 6; r[5] = 3; r[6] = 3; w16(r, 7, 9); w16(r, 9, 7); w16(r, 11, 0); r[13] = 0; }),
);

async function connectGmax(hook: Mut | null = null) {
  setHook(hook);
  localStorage.clear();
  clearToasts();
  setActivePinia(createPinia());

  const d = useDeviceStore();
  activeDevices.push(d);
  const w = useMkbwStore();
  await d.connectGenericMock('gmax', { latencyMs: 0 });
  for (let i = 0; i < 60 && !w.writesActive; i++) {
    await w.waitForFactsRead();
    await new Promise((r) => setTimeout(r, 1));
  }
  expect(w.writesActive).toBe(true);

  const mock = d.transport as GenericMockTransport;
  const adv = useAdvancedStore();
  const lt = useLightingStore();
  const perf = usePerformanceStore();
  const km = useKeymapStore();
  const sync = useSyncStore();
  const atRow3 = (col: number): PhysicalKey => d.keys.find((k) => k.row === 3 && k.col === col)!;
  return { d, w, mock, adv, lt, perf, km, sync, atRow3 };
}

function advWritesSince(mock: GenericMockTransport, from: number): number[][] {
  return mock.frameLog.slice(from).map((f) => f.req).filter((req) => req[0] === 0x06 && req[1] === 0x02);
}

function writeFramesSince(mock: GenericMockTransport, from: number): number[][] {
  return mock.frameLog.slice(from).map((f) => f.req).filter((req) => isWriteCommand(req));
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while ((pos = text.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

function readStoredBaseline(kbKey: string, profile = 0): MkbwBackup {
  const rec = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
  const id = rec.baselines[profile];
  return JSON.parse(localStorage.getItem(`${MKBW_BACKUP_PREFIX}${id}`)!) as MkbwBackup;
}

function seedJournal(kbKey: string, entries: MkbwJournalEntry[]): void {
  const raw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!;
  const rec = JSON.parse(raw) as MkbwRecord;
  rec.journal = entries;
  rec.v = entries.some((e) => e.mode !== undefined) ? 2 : 1;
  localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));
}

function readStoredJournal(kbKey: string): MkbwJournalEntry[] {
  const raw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
  return raw ? (JSON.parse(raw) as MkbwRecord).journal : [];
}

// ========================================================================= 1. adv-unwritable cases on gmax

describe('R159-8: unwritable advanced records on gmax local restore', () => {
  const SKIPPED_CASES: Array<{
    name: string;
    makeHook: () => Mut;
    action: 'remove' | 'dks';
    expectedKeys: string;
    leftAloneCols: readonly number[];
    presentType: AdvancedRecord['type'];
  }> = [
    { name: 'MT removed', makeHook: hookMtA, action: 'remove', expectedKeys: 'A', leftAloneCols: [1], presentType: 'NONE' },
    { name: 'MT -> DKS', makeHook: hookMtA, action: 'dks', expectedKeys: 'A', leftAloneCols: [1], presentType: 'DKS' },
    { name: 'TGL removed', makeHook: hookTglA, action: 'remove', expectedKeys: 'A', leftAloneCols: [1], presentType: 'NONE' },
    { name: 'END removed', makeHook: hookEndA, action: 'remove', expectedKeys: 'A', leftAloneCols: [1], presentType: 'NONE' },
    { name: 'MPT odd depths removed', makeHook: hookMptOddA, action: 'remove', expectedKeys: 'A', leftAloneCols: [1], presentType: 'NONE' },
    { name: 'SOCD mode 9 removed', makeHook: hookSocdMode9AS, action: 'remove', expectedKeys: 'A + S', leftAloneCols: [1, 2], presentType: 'NONE' },
    { name: 'RS delay 90 removed', makeHook: hookRsDelay90AS, action: 'remove', expectedKeys: 'A + S', leftAloneCols: [1, 2], presentType: 'NONE' },
  ];

  it.each(SKIPPED_CASES)('$name: edit works, light & travel restore, left-alone cell(s) untouched & named once', async ({
    makeHook, action, expectedKeys, leftAloneCols, presentType,
  }) => {
    const { w, mock, adv, lt, perf, sync, atRow3 } = await connectGmax(makeHook());
    await adv.load(true);
    await lt.load(true);
    await perf.load(true);

    const keyA = atRow3(1);
    const mine = adv.assignments.filter((a) => a.keys.includes(keyA.id));
    expect(mine).toHaveLength(1);

    if (action === 'remove') {
      await adv.remove(mine[0]);
    } else {
      await adv.save({ type: 'DKS', keys: [keyA.id], keycodes: [4, 0, 0, 0], travels: [1, 0, 0, 0], dbs: [0.5, 1.5] }, mine[0]);
    }
    await sync.flush();
    expect((await mock.getAdvanced(keyA)).type).toBe(presentType);

    const b0 = lt.area0Base!.brightness;
    const p0 = perf.values[0].normalPress;
    lt.applyBase(0, { brightness: b0 === 40 ? 50 : 40 }, 'x');
    perf.apply([0], () => ({ normalPress: 1.3 }), 'x');
    await sync.flush();

    clearToasts();
    const from = mock.frameLog.length;
    const res = await w.restoreFromBaseline(0);
    await lt.load(true);
    await perf.load(true);

    const expectedWhat = tr('mkbw.restore.jobAdvanced', { keys: expectedKeys });
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toBe(`${tr('mkbw.restore.done', { n: 2 })} ${tr('mkbw.restore.skipped', { what: expectedWhat })}`);
    expect(countOccurrences(res.message, expectedWhat)).toBe(1);
    expect(lt.area0Base!.brightness).toBe(b0);
    expect(perf.values[0].normalPress).toBeCloseTo(p0, 3);

    const advWrites = advWritesSince(mock, from);
    for (const col of leftAloneCols) {
      expect(advWrites.filter((f) => f[2] === 3 && f[3] === col)).toHaveLength(0);
      expect((await mock.getAdvanced(atRow3(col))).type).toBe(presentType);
    }
    if (presentType === 'DKS') {
      const rec = await mock.getAdvanced(keyA);
      expect(rec.type === 'DKS' && rec.deadzones).toEqual([0.5, 1.5]);
    }
    expect(w.sessionStop).toBeNull();
    expect(w.boardStop).toBeNull();
    expect(useToast().items.value.at(-1)?.kind).toBe('warn');
  });

  it('DKS dead 5000 removed: fitted and restored with light & travel back, no skip, success toast', async () => {
    const { w, mock, adv, lt, perf, sync, atRow3 } = await connectGmax(hookDksDead5000A());
    await adv.load(true);
    await lt.load(true);
    await perf.load(true);

    const keyA = atRow3(1);
    const mine = adv.assignments.filter((a) => a.keys.includes(keyA.id));
    expect(mine).toHaveLength(1);
    await adv.remove(mine[0]);
    await sync.flush();
    expect((await mock.getAdvanced(keyA)).type).toBe('NONE');

    const b0 = lt.area0Base!.brightness;
    const p0 = perf.values[0].normalPress;
    lt.applyBase(0, { brightness: b0 === 40 ? 50 : 40 }, 'x');
    perf.apply([0], () => ({ normalPress: 1.3 }), 'x');
    await sync.flush();

    clearToasts();
    const res = await w.restoreFromBaseline(0);
    await lt.load(true);
    await perf.load(true);

    expect(res.ok, res.message).toBe(true);
    // lightBase:0 + adv:3,1 + perf:0,0 + perf:3,1 (re-restored after DKS write) = 4 values.
    expect(res.message).toBe(`${tr('mkbw.restore.done', { n: 4 })} ${tr('mkbw.restore.fitted', { k: 1 })}`);
    expect(lt.area0Base!.brightness).toBe(b0);
    expect(perf.values[0].normalPress).toBeCloseTo(p0, 3);
    const rec = await mock.getAdvanced(keyA);
    expect(rec.type).toBe('DKS');
    if (rec.type === 'DKS') expect(rec.deadzones).toEqual([3.3, 3.3]);
    expect(w.sessionStop).toBeNull();
    expect(w.boardStop).toBeNull();
    expect(useToast().items.value.at(-1)?.kind).toBe('success');
  });

  it('unknown mode 9 at connect: remove refused cleanly, unchanged UNKNOWN stays untouched while light & travel restore', async () => {
    const { w, mock, adv, lt, perf, sync, atRow3 } = await connectGmax(hookUnknownMode9A());
    await adv.load(true);
    await lt.load(true);
    await perf.load(true);

    const keyA = atRow3(1);
    const mine = adv.assignments.filter((a) => a.keys.includes(keyA.id));
    expect(mine).toHaveLength(1);
    await expect(adv.remove(mine[0])).rejects.toThrow();
    expect(w.sessionStop).toBeNull();
    expect(w.boardStop).toBeNull();

    const b0 = lt.area0Base!.brightness;
    const p0 = perf.values[0].normalPress;
    lt.applyBase(0, { brightness: b0 === 40 ? 50 : 40 }, 'x');
    perf.apply([0], () => ({ normalPress: 1.3 }), 'x');
    await sync.flush();

    clearToasts();
    const from = mock.frameLog.length;
    const res = await w.restoreFromBaseline(0);
    await lt.load(true);
    await perf.load(true);

    expect(res.ok, res.message).toBe(true);
    expect(res.message).toBe(tr('mkbw.restore.done', { n: 2 }));
    expect(lt.area0Base!.brightness).toBe(b0);
    expect(perf.values[0].normalPress).toBeCloseTo(p0, 3);
    expect(advWritesSince(mock, from)).toHaveLength(0);
    expect((await mock.getAdvanced(keyA)).type).toBe('UNKNOWN');
    expect(w.sessionStop).toBeNull();
    expect(w.boardStop).toBeNull();
    expect(useToast().items.value.at(-1)?.kind).toBe('success');
  });

  it('board now holds UNKNOWN where baseline had NONE: skipped as jobAdvanced (not clear), light & travel restore, warn toast', async () => {
    let boardTurnedUnknown = false;
    const hook: Mut = (req, res) => {
      if (boardTurnedUnknown && res && req[0] === 6 && req[1] === 1 && req[2] === 3 && req[3] === 1) {
        res[4] = 9;
      }
      return res;
    };
    const { w, mock, lt, perf, sync, atRow3 } = await connectGmax(hook);
    await lt.load(true);
    await perf.load(true);

    const b0 = lt.area0Base!.brightness;
    const p0 = perf.values[0].normalPress;
    lt.applyBase(0, { brightness: b0 === 40 ? 50 : 40 }, 'x');
    perf.apply([0], () => ({ normalPress: 1.3 }), 'x');
    await sync.flush();

    boardTurnedUnknown = true;
    clearToasts();
    const from = mock.frameLog.length;
    const res = await w.restoreFromBaseline(0);
    await lt.load(true);
    await perf.load(true);

    const expectedWhat = tr('mkbw.restore.jobAdvanced', { keys: 'A' });
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toBe(`${tr('mkbw.restore.done', { n: 2 })} ${tr('mkbw.restore.skipped', { what: expectedWhat })}`);
    expect(res.message).not.toContain(tr('mkbw.restore.jobAdvancedClear', { keys: 'A' }));
    expect(lt.area0Base!.brightness).toBe(b0);
    expect(perf.values[0].normalPress).toBeCloseTo(p0, 3);
    expect(advWritesSince(mock, from)).toHaveLength(0);
    expect((await mock.getAdvanced(atRow3(1))).type).toBe('UNKNOWN');
    expect(w.sessionStop).toBeNull();
    expect(w.boardStop).toBeNull();
    expect(useToast().items.value.at(-1)?.kind).toBe('warn');
  });

  it('board now holds UNKNOWN on one side of a baseline SOCD pair: covers both cells, 0 adv writes, light & travel restore', async () => {
    let boardMutated = false;
    const basePair = combine(
      on(A_REQ, (r) => { r[4] = 6; r[5] = 3; r[6] = 2; w16(r, 7, 4); w16(r, 9, 22); w16(r, 11, 0); r[13] = 0; }),
      on(S_REQ, (r) => { r[4] = 6; r[5] = 3; r[6] = 1; w16(r, 7, 22); w16(r, 9, 4); w16(r, 11, 0); r[13] = 0; }),
    );
    const hook: Mut = (req, res) => {
      if (boardMutated && res && req[0] === 6 && req[1] === 1 && req[2] === 3) {
        if (req[3] === 1) { res[4] = 9; return res; }
        if (req[3] === 2) { res[4] = 0; return res; }
      }
      return basePair(req, res);
    };
    const { w, mock, lt, perf, sync } = await connectGmax(hook);
    await lt.load(true);
    await perf.load(true);

    const b0 = lt.area0Base!.brightness;
    const p0 = perf.values[0].normalPress;
    lt.applyBase(0, { brightness: b0 === 40 ? 50 : 40 }, 'x');
    perf.apply([0], () => ({ normalPress: 1.3 }), 'x');
    await sync.flush();

    boardMutated = true;
    clearToasts();
    const from = mock.frameLog.length;
    const res = await w.restoreFromBaseline(0);
    await lt.load(true);
    await perf.load(true);

    const expectedWhat = tr('mkbw.restore.jobAdvanced', { keys: 'A + S' });
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toBe(`${tr('mkbw.restore.done', { n: 2 })} ${tr('mkbw.restore.skipped', { what: expectedWhat })}`);
    expect(countOccurrences(res.message, expectedWhat)).toBe(1);
    expect(lt.area0Base!.brightness).toBe(b0);
    expect(perf.values[0].normalPress).toBeCloseTo(p0, 3);
    expect(advWritesSince(mock, from)).toHaveLength(0);
    expect(w.sessionStop).toBeNull();
    expect(w.boardStop).toBeNull();
    expect(useToast().items.value.at(-1)?.kind).toBe('warn');
  });
});

// ========================================================================= 2. R159-9: half-pair protection, chains, journal, file refusal, toasts

describe('R159-9 & R159-10: paired-now skips, chains, journal, picked file, and toast kind', () => {
  it('RS A+S delay 90 replaced by SOCD A+D: A+D stays a full pair, 0 adv writes, names A + S and D, S stays NONE', async () => {
    const { w, mock, adv, sync, atRow3 } = await connectGmax(hookRsDelay90AS());
    await adv.load(true);

    const keyA = atRow3(1);
    const keyS = atRow3(2);
    const keyD = atRow3(3);
    const old = adv.assignments.find((a) => a.keys.includes(keyA.id))!;
    expect(old.type).toBe('RS');

    await adv.remove(old);
    await adv.save({ type: 'SOCD', keys: [keyA.id, keyD.id], keycodes: [4, 7], delay: 0, mode: 0 });
    await sync.flush();

    clearToasts();
    const from = mock.frameLog.length;
    const res = await w.restoreFromBaseline(0);
    await adv.load(true);

    expect(res.ok, res.message).toBe(true);
    expect(advWritesSince(mock, from)).toHaveLength(0);
    expect(res.message).toBe([
      tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobAdvanced', { keys: 'A + S' }) }),
      tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobAdvanced', { keys: 'D' }) }),
    ].join(' '));
    expect(res.message).not.toContain(tr('mkbw.restore.jobAdvancedClear', { keys: 'D' }));

    expect(adv.assignments).toHaveLength(1);
    expect(adv.assignments[0]).toMatchObject({ type: 'SOCD', keys: [keyA.id, keyD.id] });
    expect((await mock.getAdvanced(keyS)).type).toBe('NONE');
    expect(w.sessionStop).toBeNull();
    expect(w.boardStop).toBeNull();
    expect(useToast().items.value.at(-1)?.kind).toBe('warn');
  });

  it('MT on A replaced by SOCD A+D (never-written + paired now): A+D stays a full pair, 0 adv writes, names A and D', async () => {
    const { w, mock, adv, sync, atRow3 } = await connectGmax(hookMtA());
    await adv.load(true);

    const keyA = atRow3(1);
    const keyD = atRow3(3);
    const old = adv.assignments.find((a) => a.keys.includes(keyA.id))!;
    await adv.remove(old);
    await adv.save({ type: 'SOCD', keys: [keyA.id, keyD.id], keycodes: [4, 7], delay: 0, mode: 0 });
    await sync.flush();

    clearToasts();
    const from = mock.frameLog.length;
    const res = await w.restoreFromBaseline(0);
    await adv.load(true);

    expect(res.ok, res.message).toBe(true);
    expect(advWritesSince(mock, from)).toHaveLength(0);
    expect(res.message).toBe([
      tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobAdvanced', { keys: 'A' }) }),
      tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobAdvanced', { keys: 'D' }) }),
    ].join(' '));
    expect(adv.assignments).toHaveLength(1);
    expect(adv.assignments[0]).toMatchObject({ type: 'SOCD', keys: [keyA.id, keyD.id] });
    expect(w.sessionStop).toBeNull();
    expect(w.boardStop).toBeNull();
    expect(useToast().items.value.at(-1)?.kind).toBe('warn');
  });

  it('chain: A-D paired now where D source is writable pair D+F skips D+F as a whole while restoring light', async () => {
    const { w, mock, adv, lt, sync, atRow3 } = await connectGmax(combine(hookMtA(), hookSocdWritableDF()));
    await adv.load(true);
    await lt.load(true);

    const keyA = atRow3(1);
    const keyD = atRow3(3);
    const keyF = atRow3(4);
    await adv.remove(adv.assignments.find((a) => a.keys.includes(keyA.id))!);
    await adv.remove(adv.assignments.find((a) => a.keys.includes(keyD.id))!);
    await adv.save({ type: 'SOCD', keys: [keyA.id, keyD.id], keycodes: [4, 7], delay: 0, mode: 0 });
    const b0 = lt.area0Base!.brightness;
    lt.applyBase(0, { brightness: b0 === 40 ? 50 : 40 }, 'x');
    await sync.flush();

    clearToasts();
    const from = mock.frameLog.length;
    const res = await w.restoreFromBaseline(0);
    await adv.load(true);
    await lt.load(true);

    expect(res.ok, res.message).toBe(true);
    expect(advWritesSince(mock, from)).toHaveLength(0);
    expect(lt.area0Base!.brightness).toBe(b0);
    expect(res.message).toBe([
      tr('mkbw.restore.done', { n: 1 }),
      tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobAdvanced', { keys: 'A' }) }),
      tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobAdvanced', { keys: 'D + F' }) }),
    ].join(' '));
    expect(adv.assignments).toHaveLength(1);
    expect(adv.assignments[0]).toMatchObject({ type: 'SOCD', keys: [keyA.id, keyD.id] });
    expect((await mock.getAdvanced(keyF)).type).toBe('NONE');
    expect(w.sessionStop).toBeNull();
    expect(w.boardStop).toBeNull();
    expect(useToast().items.value.at(-1)?.kind).toBe('warn');
  });

  it('a paired key that needs no write is not named', async () => {
    const { d, w, mock, adv, km, sync, atRow3 } = await connectGmax();
    await adv.load(true);
    await km.load(true);

    const keyA = atRow3(1);
    const keyD = atRow3(3);
    const k1 = d.keys[1];
    const origCode = km.values[0][k1.id];

    await adv.save({ type: 'SOCD', keys: [keyA.id, keyD.id], keycodes: [4, 7], delay: 0, mode: 0 });
    km.applyKeycode([k1.id], origCode === 0x05 ? 0x06 : 0x05);
    await sync.flush();

    // Journal only references A (MT) and k1 (keymap); D has no job and needs no write.
    const kbKey = w.activeKbKey!;
    seedJournal(kbKey, [
      {
        id: 'pair-nw:1', profile: 0, kind: 'advanced', applied: 'onCommit',
        targets: [{ target: `adv:${keyA.row},${keyA.col}`, before: { mode: 3, row: keyA.row, col: keyA.col, type: 'MT', keycodes: [4, 0xe0], time: 200 } }],
        state: 'differs',
      },
      {
        id: 'pair-nw:2', profile: 0, kind: 'keymap', applied: 'onCommit', mode: 0,
        targets: [{ target: `keymap:0:${k1.row},${k1.col}`, before: origCode }],
        state: 'differs',
      },
    ]);
    w.refresh();

    clearToasts();
    const from = mock.frameLog.length;
    const res = await w.restoreJournal();
    await adv.load(true);

    expect(res.ok, res.message).toBe(true);
    expect(advWritesSince(mock, from)).toHaveLength(0);
    expect(await mock.getKeycode(k1, 0)).toBe(origCode);
    expect(res.message).toBe([
      tr('mkbw.restore.done', { n: 1 }),
      tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobAdvanced', { keys: 'A' }) }),
    ].join(' '));
    expect(res.message).not.toContain(tr('mkbw.restore.jobAdvanced', { keys: 'D' }));
    expect(adv.assignments).toHaveLength(1);
    expect(adv.assignments[0]).toMatchObject({ type: 'SOCD', keys: [keyA.id, keyD.id] });
  });

  it('journal restore keeps skipped never-written and paired-now entries open while settling others', async () => {
    const { d, w, mock, adv, km, sync, atRow3 } = await connectGmax(hookMtA());
    await adv.load(true);
    await km.load(true);

    const keyA = atRow3(1);
    const keyD = atRow3(3);
    const k1 = d.keys[1];
    const origCode = km.values[0][k1.id];

    await adv.remove(adv.assignments.find((a) => a.keys.includes(keyA.id))!);
    await adv.save({ type: 'SOCD', keys: [keyA.id, keyD.id], keycodes: [4, 7], delay: 0, mode: 0 });
    km.applyKeycode([k1.id], origCode === 0x05 ? 0x06 : 0x05);
    await sync.flush();

    const kbKey = w.activeKbKey!;
    seedJournal(kbKey, [
      {
        id: 'jadv:1', profile: 0, kind: 'advanced', applied: 'onCommit',
        targets: [{ target: `adv:${keyA.row},${keyA.col}`, before: { mode: 3, row: keyA.row, col: keyA.col, type: 'MT', keycodes: [4, 0xe0], time: 200 } }],
        state: 'differs',
      },
      {
        id: 'jadv:2', profile: 0, kind: 'advanced', applied: 'onCommit',
        targets: [{ target: `adv:${keyD.row},${keyD.col}`, before: { mode: 0, row: keyD.row, col: keyD.col, type: 'NONE' } }],
        state: 'differs',
      },
      {
        id: 'jadv:3', profile: 0, kind: 'keymap', applied: 'onCommit', mode: 0,
        targets: [{ target: `keymap:0:${k1.row},${k1.col}`, before: origCode }],
        state: 'differs',
      },
    ]);
    w.refresh();

    clearToasts();
    const from = mock.frameLog.length;
    const res = await w.restoreJournal();
    await adv.load(true);

    expect(res.ok, res.message).toBe(true);
    expect(advWritesSince(mock, from)).toHaveLength(0);
    expect(await mock.getKeycode(k1, 0)).toBe(origCode);
    expect(w.journal.map((e) => e.id)).toEqual(['jadv:1', 'jadv:2']);
    expect(readStoredJournal(kbKey).map((e) => e.id)).toEqual(['jadv:1', 'jadv:2']);
    expect(res.message).toBe([
      tr('mkbw.restore.done', { n: 1 }),
      tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobAdvanced', { keys: 'A' }) }),
      tr('mkbw.restore.skipped', { what: tr('mkbw.restore.jobAdvanced', { keys: 'D' }) }),
    ].join(' '));
    expect(adv.assignments).toHaveLength(1);
    expect(adv.assignments[0]).toMatchObject({ type: 'SOCD', keys: [keyA.id, keyD.id] });
    expect(useToast().items.value.at(-1)?.kind).toBe('warn');
  });

  it('picked file with a removed MT is still refused whole with 0 write frames and error toast', async () => {
    const { w, mock, adv, lt, sync, atRow3 } = await connectGmax(hookMtA());
    await adv.load(true);
    await lt.load(true);

    const fileCopy = readStoredBaseline(w.activeKbKey!, 0);
    const keyA = atRow3(1);
    await adv.remove(adv.assignments.find((a) => a.keys.includes(keyA.id))!);
    const b0 = lt.area0Base!.brightness;
    const nextB = b0 === 40 ? 50 : 40;
    lt.applyBase(0, { brightness: nextB }, 'x');
    await sync.flush();

    clearToasts();
    const from = mock.frameLog.length;
    const res = await w.restoreFromFile(fileCopy);
    await lt.load(true);

    expect(res.ok).toBe(false);
    expect(res.message).toBe(tr('mkbw.restore.cannotWrite', { what: tr('mkbw.restore.jobAdvanced', { keys: 'A' }) }));
    expect(writeFramesSince(mock, from)).toHaveLength(0);
    expect(lt.area0Base!.brightness).toBe(nextB);
    expect((await mock.getAdvanced(keyA)).type).toBe('NONE');
    expect(useToast().items.value.at(-1)?.kind).toBe('error');
  });

  it('R159-10: toast kind is warn with a skip and success without; RestoreResult keeps only ok and message', async () => {
    const { w, adv, lt, sync, atRow3 } = await connectGmax(hookMtA());
    await adv.load(true);
    await lt.load(true);

    const b0 = lt.area0Base!.brightness;
    lt.applyBase(0, { brightness: b0 === 40 ? 50 : 40 }, 'x');
    await sync.flush();

    // Clean restore (MT unchanged -> nothing skipped) -> 'success' toast.
    clearToasts();
    const okRes = await w.restoreFromBaseline(0);
    expect(okRes.ok, okRes.message).toBe(true);
    expect(Object.keys(okRes).sort()).toEqual(['message', 'ok']);
    expect(useToast().items.value.at(-1)).toMatchObject({ kind: 'success', text: okRes.message });

    // Remove MT -> skipped value on restore -> 'warn' toast, ok stays true.
    await adv.load(true);
    const keyA = atRow3(1);
    await adv.remove(adv.assignments.find((a) => a.keys.includes(keyA.id))!);
    await sync.flush();

    clearToasts();
    const warnRes = await w.restoreFromBaseline(0);
    expect(warnRes.ok, warnRes.message).toBe(true);
    expect(Object.keys(warnRes).sort()).toEqual(['message', 'ok']);
    expect(useToast().items.value.at(-1)).toMatchObject({ kind: 'warn', text: warnRes.message });
  });
});

// ========================================================================= 3. Pure unit tests for listNeverWritten and skipPairedNow

describe('pure unit tests: listNeverWritten and skipPairedNow', () => {
  const KEYS: readonly Pick<PhysicalKey, 'id' | 'row' | 'col' | 'name'>[] = [
    { id: 0, row: 3, col: 1, name: 'A' },
    { id: 1, row: 3, col: 2, name: 'S' },
    { id: 2, row: 3, col: 3, name: 'D' },
    { id: 3, row: 3, col: 4, name: 'F' },
    { id: 4, row: 3, col: 5, name: 'G' },
  ];
  const OPTS = { keys: KEYS, legend: (id: number) => KEYS[id].name };

  const emptyProfile = (advanced: Array<[string, AdvancedRecord]> = []): RestoreProfileData => ({
    profile: 0,
    select: null,
    profileNames: new Map(),
    lightBase: new Map(),
    palette: new Map(),
    ledPages: new Map(),
    keymap: new Map(),
    perf: new Map(),
    advanced: new Map(advanced),
    rgbSleep: null,
  });

  const noneAt = (p: KeyPos): AdvancedRecord => ({ mode: 0, row: p.row, col: p.col, type: 'NONE' });
  const mtAt = (p: KeyPos): AdvancedRecord => ({ mode: 3, row: p.row, col: p.col, type: 'MT', keycodes: [4, 5], time: 200 });
  const tglAt = (p: KeyPos): AdvancedRecord => ({ mode: 4, row: p.row, col: p.col, type: 'TGL', keycode: 4, time: 200 });
  const endAt = (p: KeyPos): AdvancedRecord => ({ mode: 5, row: p.row, col: p.col, type: 'END', keycodes: [4, 5], delay: 10 });
  const unkAt = (p: KeyPos): AdvancedRecord => ({ mode: 9, row: p.row, col: p.col, type: 'UNKNOWN', raw: [0xaa] });
  const dksAt = (p: KeyPos): AdvancedRecord => ({
    mode: 1, row: p.row, col: p.col, type: 'DKS', keycodes: [4, 0, 0, 0], travels: [1, 0, 0, 0], deadzones: [1.0, 2.0],
  });
  const socdAt = (p: KeyPos, q: KeyPos, k0 = 4, k1 = 7, mode = 0): AdvancedRecord => ({
    mode: 6, row: p.row, col: p.col, type: 'SOCD', pairedRow: q.row, pairedCol: q.col, keycodes: [k0, k1], delay: 0, socdMode: mode,
  });
  const rsAt = (p: KeyPos, q: KeyPos, k0 = 4, k1 = 7, delay = 10): AdvancedRecord => ({
    mode: 7, row: p.row, col: p.col, type: 'RS', pairedRow: q.row, pairedCol: q.col, keycodes: [k0, k1], delay,
  });

  const pA: KeyPos = { row: 3, col: 1 };
  const pS: KeyPos = { row: 3, col: 2 };
  const pD: KeyPos = { row: 3, col: 3 };
  const pF: KeyPos = { row: 3, col: 4 };
  const pG: KeyPos = { row: 3, col: 5 };

  it('listNeverWritten returns one item per single key and one item per pair (visited once), always with jobAdvanced', () => {
    const src = emptyProfile([
      ['3,1', mtAt(pA)],
      ['3,2', socdAt(pS, pD, 22, 7, 9)],
      ['3,3', socdAt(pD, pS, 7, 22, 9)],
      ['3,4', tglAt(pF)],
      ['3,5', endAt(pG)],
    ]);
    const read = emptyProfile([
      ['3,1', noneAt(pA)],
      ['3,2', noneAt(pS)],
      ['3,3', noneAt(pD)],
      ['3,4', tglAt(pF)], // equal -> ignored
      ['3,5', noneAt(pG)],
    ]);

    const items = listNeverWritten(src, read, OPTS);
    expect(items.map((x) => ({ cells: x.cells, key: x.labelMsg.key, text: formatMessage(x.labelMsg) }))).toEqual([
      { cells: ['3,1'], key: 'mkbw.restore.jobAdvanced', text: tr('mkbw.restore.jobAdvanced', { keys: 'A' }) },
      { cells: ['3,2', '3,3'], key: 'mkbw.restore.jobAdvanced', text: tr('mkbw.restore.jobAdvanced', { keys: 'S + D' }) },
      { cells: ['3,5'], key: 'mkbw.restore.jobAdvanced', text: tr('mkbw.restore.jobAdvanced', { keys: 'G' }) },
    ]);
  });

  it('listNeverWritten covers both cells when board now is UNKNOWN on either side of a reciprocal pair, and uses jobAdvanced for NONE', () => {
    // Board UNKNOWN vs source NONE -> jobAdvanced in listNeverWritten, jobAdvancedClear in findNeverWrittenDesc.
    const srcClear = emptyProfile([['3,1', noneAt(pA)]]);
    const readUnkA = emptyProfile([['3,1', unkAt(pA)]]);
    const clearItems = listNeverWritten(srcClear, readUnkA, OPTS);
    expect(clearItems).toHaveLength(1);
    expect(clearItems[0].cells).toEqual(['3,1']);
    expect(clearItems[0].labelMsg.key).toBe('mkbw.restore.jobAdvanced');
    expect(findNeverWrittenDesc(srcClear, readUnkA, OPTS)?.key).toBe('mkbw.restore.jobAdvancedClear');

    // Board UNKNOWN on first side of writable pair -> both cells covered, visited once.
    const srcPair = emptyProfile([
      ['3,1', socdAt(pA, pS, 4, 22, 0)],
      ['3,2', socdAt(pS, pA, 22, 4, 0)],
    ]);
    const readUnkFirst = emptyProfile([['3,1', unkAt(pA)], ['3,2', noneAt(pS)]]);
    const firstItems = listNeverWritten(srcPair, readUnkFirst, OPTS);
    expect(firstItems).toHaveLength(1);
    expect(firstItems[0].cells).toEqual(['3,1', '3,2']);
    expect(formatMessage(firstItems[0].labelMsg)).toBe(tr('mkbw.restore.jobAdvanced', { keys: 'A + S' }));

    // Board UNKNOWN on second side only -> still covers both cells in pair order!
    const readUnkSecond = emptyProfile([['3,1', noneAt(pA)], ['3,2', unkAt(pS)]]);
    const secondItems = listNeverWritten(srcPair, readUnkSecond, OPTS);
    expect(secondItems).toHaveLength(1);
    expect(secondItems[0].cells).toEqual(['3,1', '3,2']);
    expect(formatMessage(secondItems[0].labelMsg)).toBe(tr('mkbw.restore.jobAdvanced', { keys: 'A + S' }));

    // Both sides UNKNOWN -> still ONE item, visited once.
    const readUnkBoth = emptyProfile([['3,1', unkAt(pA)], ['3,2', unkAt(pS)]]);
    const bothItems = listNeverWritten(srcPair, readUnkBoth, OPTS);
    expect(bothItems).toHaveLength(1);
    expect(bothItems[0].cells).toEqual(['3,1', '3,2']);
  });

  it('skipPairedNow checks both pointer directions, propagates chains to fixed point, and keeps verifyOnly and non-advanced jobs', () => {
    // Board now: A -> D (one-sided from skipped), F <- G (one-sided to chain), unrelated S <-> ? none.
    const read = emptyProfile([
      ['3,1', socdAt(pA, pD, 4, 7, 0)], // A points to D
      ['3,2', noneAt(pS)],
      ['3,3', noneAt(pD)],             // D does NOT point back (tests skipped -> job direction)
      ['3,4', noneAt(pF)],
      ['3,5', rsAt(pG, pF, 10, 9, 0)], // G points to F (tests job -> skipped direction)
    ]);

    // Source wants: clear G (3,5), clear S (3,2), writable SOCD D+F (3,3+3,4), plus a keymap on D and a verifyOnly adv on S.
    const src = emptyProfile([
      ['3,2', noneAt(pS)],
      ['3,3', socdAt(pD, pF, 7, 9, 0)],
      ['3,4', socdAt(pF, pD, 9, 7, 0)],
      ['3,5', noneAt(pG)],
    ]);
    (src.keymap as Map<string, number>).set('0,3,3', 0x07);
    (read.keymap as Map<string, number>).set('0,3,3', 0x08);
    // Force S as verifyOnly (equal on board) and add a non-paired DKS on S? No, let's put verifyOnly on D's partner?
    // Test verifyOnly directly on a paired cell too: add a separate verifyOnly job below.
    const planned = buildPlanA(src, read, { ...OPTS, forceTargets: new Set(['adv:3,2']) });
    // Planned jobs in Plan A order: keymap(D), clear(S, verifyOnly), clear(G), socd(D+F). Note clear(G) precedes socd(D+F)!
    expect(planned.map((j) => j.kind)).toEqual(['keymap', 'advanced', 'advanced', 'advanced']);
    expect(planned[1].verifyOnly).toBe(true);
    expect(planned[2].kind === 'advanced' && planned[2].op).toBe('clear');
    expect(planned[2].verifyOnly).toBeUndefined();
    expect(planned[3].kind === 'advanced' && planned[3].op).toBe('socd');

    const res = skipPairedNow(planned, ['3,1'], read);
    // Chain: 3,1 (A) -> 3,3 (D) skips socd(D+F) adding 3,3 & 3,4; then 3,5 (G) -> 3,4 (F) skips clear(G)!
    // keymap(D) and verifyOnly clear(S) stay!
    expect(res.skipped).toEqual([planned[2], planned[3]]);
    expect(res.jobs).toEqual([planned[0], planned[1]]);

    // verifyOnly job on a cell DIRECTLY paired with a skipped cell still stays!
    const verifyOnlyPaired: RestoreJob = {
      ...planned[1],
      targets: [{ target: 'adv:3,3', before: noneAt(pD) }],
      ...(planned[1].kind === 'advanced' && planned[1].op === 'clear' ? { pos: pD } : {}),
    } as RestoreJob;
    const resVerify = skipPairedNow([verifyOnlyPaired], ['3,1'], read);
    expect(resVerify.skipped).toHaveLength(0);
    expect(resVerify.jobs).toEqual([verifyOnlyPaired]);

    // Unrelated writable DKS on S is never skipped.
    const srcUnrelated = emptyProfile([['3,2', dksAt(pS)]]);
    const unrelatedJobs = buildPlanA(srcUnrelated, read, OPTS);
    const resUnrelated = skipPairedNow(unrelatedJobs, ['3,1'], read);
    expect(resUnrelated.skipped).toHaveLength(0);
    expect(resUnrelated.jobs).toEqual(unrelatedJobs);
  });
});
