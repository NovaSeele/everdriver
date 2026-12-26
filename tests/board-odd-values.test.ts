// S2 + S5: Odd values in decoded bytes never drop the whole keyboard into view mode with "backup is not complete";
// they turn off at most their own feature, and restore always runs to the end (skipping and naming unwritable items).
// Cases meant to stay in view mode (protocol outside 1.2/1.3, run mode != 0, active >= count, silent read) assert view mode
// with a reason other than mkbw.facts.backupIncomplete.
import { describe, expect, it, vi } from 'vitest';
import type { GenericMockName } from '../src/protocol';
import type { WriteKind } from '../src/protocol/genericWrite';
import { t } from '../src/i18n/vi';
import {
  disconnectAll, hex, on, session, setHook, setupBoardStandard, silent, w16,
} from './helpers/boardStandard';
import type { Mut, SessionSnapshot } from './helpers/boardStandard';

vi.setConfig({ testTimeout: 60_000 });
setupBoardStandard();

const K = [4, 1, 3, 1] as const;
const A = [6, 1, 3, 1] as const;

const ALL_PROFILE_KINDS: readonly WriteKind[] = [
  'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName',
];
const ALL_LIGHT_KINDS: readonly WriteKind[] = ['lightBase', 'palette', 'ledPage'];
const PERF_KINDS: readonly WriteKind[] = ['perf', 'advanced'];

interface WritableCase {
  label: string;
  /** Builds a fresh mutator for each board because `on()` tracks per-run write state. */
  makeMut: () => Mut;
  off: readonly WriteKind[] | ((board: 'gmax' | 'g75') => readonly WriteKind[]);
  /** Optional profile rename applied during edits (to test S5 skipping an unwritable name). */
  renameTo?: string;
  /** When set, restore skips this item: `msg` must name `expectedName()`, and every snapshot field except `keptField` must return. */
  skipped?: {
    expectedName: () => string;
    keptField: keyof SessionSnapshot;
  };
}

interface ViewCase {
  label: string;
  makeMut: () => Mut;
}

const WRITABLE_CASES: readonly WritableCase[] = [
  // Performance (R159-2 for mode 3 / 0x80)
  { label: 'perf mode 3', makeMut: () => on(K, (r) => { r[4] = 3; }), off: PERF_KINDS },
  { label: 'perf mode 0x80', makeMut: () => on(K, (r) => { r[4] = 0x80; }), off: PERF_KINDS },
  { label: 'perf press 0', makeMut: () => on(K, (r) => w16(r, 5, 0)), off: [] },
  { label: 'perf press 65535', makeMut: () => on(K, (r) => w16(r, 5, 65535)), off: PERF_KINDS },
  { label: 'perf rt 0', makeMut: () => on(K, (r) => { w16(r, 11, 0); w16(r, 13, 0); }), off: [] },
  { label: 'perf dead 65535', makeMut: () => on(K, (r) => w16(r, 15, 65535)), off: PERF_KINDS },
  { label: 'perf axis ff', makeMut: () => on(K, (r) => { r[19] = 255; }), off: [] },
  { label: 'perf calibrate ff', makeMut: () => on(K, (r) => { r[20] = 255; }), off: [] },
  { label: 'perf id 0', makeMut: () => on(K, (r) => w16(r, 21, 0)), off: [] },
  { label: 'perf range 0', makeMut: () => on(K, (r) => w16(r, 23, 0)), off: PERF_KINDS },
  { label: 'perf range 65535', makeMut: () => on(K, (r) => w16(r, 23, 65535)), off: PERF_KINDS },
  { label: 'perf coef 0', makeMut: () => on(K, (r) => w16(r, 25, 0)), off: [] },

  // Advanced keys
  { label: 'adv mode 8', makeMut: () => on(A, (r) => { r[4] = 8; }), off: [] },
  { label: 'adv mode ff', makeMut: () => on(A, (r) => { r[4] = 255; }), off: [] },
  { label: 'adv socd pair outside', makeMut: () => on(A, (r) => { r[4] = 6; r[5] = 9; r[6] = 30; r[13] = 9; }), off: [] },
  { label: 'adv rs', makeMut: () => on(A, (r) => { r[4] = 7; r[5] = 3; r[6] = 2; }), off: [] },
  { label: 'adv dks', makeMut: () => on(A, (r) => { r[4] = 1; for (let i = 5; i < 21; i++) r[i] = 0xee; }), off: [] },

  // Lighting base (R159-5 / S5 for palette index > 7 and direction > 1)
  { label: 'base openMode ff', makeMut: () => on([5, 1, 0, 0], (r) => { r[4] = 255; }), off: [] },
  { label: 'base mode ff', makeMut: () => on([5, 1, 0, 0], (r) => { r[5] = 255; }), off: [] },
  { label: 'base brightness 255', makeMut: () => on([5, 1, 0, 0], (r) => { r[6] = 255; }), off: [] },
  {
    label: 'base palette 200',
    makeMut: () => on([5, 1, 0, 0], (r) => { r[9] = 200; }),
    off: [],
    skipped: { expectedName: () => t('mkbw.restore.jobLightBase', { area: 1 }), keptField: 'b' },
  },
  {
    label: 'base direction 5',
    makeMut: () => on([5, 1, 0, 0], (r) => { r[8] = 5; }),
    off: [],
    skipped: { expectedName: () => t('mkbw.restore.jobLightBase', { area: 1 }), keptField: 'b' },
  },

  // Per-key LED flags (R159-7: non-00/FF flag in area 0 turns ledPage off)
  { label: 'led flag 01', makeMut: () => on([5, 3, 0, 2], (r) => { r[7] = 1; }), off: ['ledPage'] },
  { label: 'led flag fe', makeMut: () => on([5, 3, 0, 2], (r) => { r[7] = 0xfe; }), off: ['ledPage'] },
  { label: 'led all flags 80', makeMut: () => on([5, 3, 0], (r) => { for (let i = 7; i < 64; i += 4) r[i] = 0x80; }), off: ['ledPage'] },

  // Lighting areas (R159-3 for duplicate area id)
  { label: 'areas 0', makeMut: () => on([2, 8, 0], (r) => { r[3] = 0; }), off: ALL_LIGHT_KINDS },
  { label: 'areas 20', makeMut: () => on([2, 8, 0], (r) => { r[3] = 20; }), off: ALL_LIGHT_KINDS },
  { label: 'area rows 7', makeMut: () => on([2, 8, 0], (r) => { r[6] = 7; }), off: ['ledPage'] },
  { label: 'area rows 0', makeMut: () => on([2, 8, 0], (r) => { r[6] = 0; }), off: ['ledPage'] },
  { label: 'area cols 22', makeMut: () => on([2, 8, 0], (r) => { r[7] = 22; }), off: ['ledPage'] },
  {
    label: 'area ids twice',
    makeMut: () => on([2, 8, 0], (r) => { r[3] = 2; r[8] = 0; r[9] = 5; r[10] = 6; r[11] = 15; }),
    off: ALL_LIGHT_KINDS,
  },
  { label: 'area id 7 first', makeMut: () => on([2, 8, 0], (r) => { r[4] = 7; }), off: ['ledPage'] },
  { label: 'strip 200', makeMut: () => on([2, 8, 0], (r) => { r[3] = 2; r[8] = 1; r[9] = 5; r[10] = 1; r[11] = 200; }), off: [] },

  // Profiles, names, sleep (R159-4, R159-5, R159-6)
  { label: 'profiles 0', makeMut: () => on([2, 3, 0], (r) => { r[3] = 0; }), off: ALL_PROFILE_KINDS },
  { label: 'profiles 5', makeMut: () => on([2, 3, 0], (r) => { r[3] = 5; }), off: ALL_PROFILE_KINDS },
  { label: 'profiles 255', makeMut: () => on([2, 3, 0], (r) => { r[3] = 255; }), off: ALL_PROFILE_KINDS },
  { label: 'name ff', makeMut: () => on([2, 3, 3], (r) => { for (let i = 4; i < 36; i++) r[i] = 255; }), off: [] },
  { label: 'name bad utf8', makeMut: () => on([2, 3, 3], (r) => { for (let i = 4; i < 36; i++) r[i] = 0xc3; }), off: [] },
  {
    label: 'name bad utf8 (renamed)',
    makeMut: () => on([2, 3, 3], (r) => { for (let i = 4; i < 36; i++) r[i] = 0xc3; }),
    off: [],
    renameTo: 'Renamed',
    skipped: { expectedName: () => t('mkbw.restore.jobName', { n: 1 }), keptField: 'n' },
  },
  {
    label: 'sleep 65535',
    makeMut: () => on([2, 0x0d, 1], (r) => w16(r, 3, 65535)),
    off: [],
    skipped: { expectedName: () => t('mkbw.restore.phaseRgbSleep'), keptField: 's' },
  },

  // Step, system mode, protocol 1.2, device info
  { label: 'step 0', makeMut: () => on([2, 0x0c, 0], (r) => { r[3] = 0; }), off: PERF_KINDS },
  { label: 'step 5', makeMut: () => on([2, 0x0c, 0], (r) => { r[3] = 5; }), off: [] },
  { label: 'step 100', makeMut: () => on([2, 0x0c, 0], (r) => { r[3] = 100; }), off: [] },
  { label: 'step 255', makeMut: () => on([2, 0x0c, 0], (r) => { r[3] = 255; }), off: PERF_KINDS },
  { label: 'mode 2', makeMut: () => on([2, 4, 1], (r) => { r[3] = 2; }), off: [] },
  { label: 'mode ff', makeMut: () => on([2, 4, 1], (r) => { r[3] = 255; }), off: [] },
  { label: 'protocol 1.2', makeMut: () => on([1, 1], (r) => { r[3] = 2; }), off: [] },
  { label: 'serial 00', makeMut: () => on([1, 2], (r) => { for (let i = 17; i < 29; i++) r[i] = 0; }), off: [] },
  { label: 'serial ff', makeMut: () => on([1, 2], (r) => { for (let i = 17; i < 29; i++) r[i] = 255; }), off: [] },
  { label: 'timestamp ff', makeMut: () => on([1, 2], (r) => { for (let i = 29; i < 45; i++) r[i] = 255; }), off: [] },
  { label: 'info type 9', makeMut: () => on([1, 2], (r) => { r[2] = 9; r[3] = 99; }), off: [] },

  // Keymap & layout
  { label: 'keycode ffff', makeMut: () => on([3, 1, 1, 3], (r) => w16(r, 6, 65535)), off: [] },
  { label: 'layout ratio 15', makeMut: () => on([3, 5, 3], (r) => { r[5] = (r[5] & 0xf0) | 15; }), off: [] },
  { label: 'layout key in col 25', makeMut: () => on([3, 5, 1], (r) => { w16(r, 3 + 25 * 2, (4 << 11) | (90 << 4) | 1); }), off: [] },
  {
    label: 'layout row 0 used',
    makeMut: () => on([3, 5, 0], (r) => { w16(r, 3, 1); }),
    // On gmax, row 0 col 0 has no perf record in the mock (rangeMax reads 0 -> perfRangeBad); g75 already has a key there.
    off: (board) => (board === 'gmax' ? PERF_KINDS : []),
  },
];

const SILENT_VIEW_CMDS: readonly number[][] = [
  [2, 3, 1],
  [3, 1, 1, 1],
  [3, 5, 3],
  [4, 1, 3, 1],
  [6, 1, 3, 1],
];

const VIEW_MODE_CASES: readonly ViewCase[] = [
  { label: 'protocol 1.4', makeMut: () => on([1, 1], (r) => { r[3] = 4; }) },
  { label: 'protocol 1.0', makeMut: () => on([1, 1], (r) => { r[3] = 0; }) },
  { label: 'protocol 2.0', makeMut: () => on([1, 1], (r) => { r[2] = 2; r[3] = 0; }) },
  { label: 'run mode 1', makeMut: () => on([1, 2], (r) => { r[16] = 1; }) },
  { label: 'run mode 255', makeMut: () => on([1, 2], (r) => { r[16] = 255; }) },
  { label: 'active 7', makeMut: () => on([2, 3, 1], (r) => { r[3] = 7; }) },
  ...SILENT_VIEW_CMDS.map((cmd): ViewCase => ({
    label: `silent ${hex(cmd)}`,
    makeMut: () => silent(cmd),
  })),
];

function withoutField(snap: SessionSnapshot, field: keyof SessionSnapshot): Partial<SessionSnapshot> {
  const copy: Partial<SessionSnapshot> = { ...snap };
  delete copy[field];
  return copy;
}

const BOARDS: readonly ('gmax' | 'g75')[] = ['gmax', 'g75'];

describe.each(BOARDS)('S2 + S5 odd values on %s', (board: GenericMockName & ('gmax' | 'g75')) => {
  it.each(WRITABLE_CASES)('$label', async (c) => {
    setHook(c.makeMut());
    const got = await session(board, {}, c.renameTo !== undefined ? { renameTo: c.renameTo } : {});
    await disconnectAll();

    const expectedOff = typeof c.off === 'function' ? c.off(board) : c.off;
    expect(got.on, got.reason ?? '').toBe(true);
    expect(got.off).toEqual(expectedOff);
    expect(got.end).not.toBeNull();
    const end = got.end!;
    expect(end.errs).toEqual([]);
    expect(end.edited).toBe(true);
    expect(end.restored, end.msg).toBe(true);
    expect(end.stop).toBeNull();
    expect(end.journal).toBe(0);

    if (c.skipped) {
      expect(end.msg).toContain(c.skipped.expectedName());
      expect(got.afterNorm).not.toBeNull();
      expect(got.beforeNorm).not.toBeNull();
      expect(withoutField(got.afterNorm!, c.skipped.keptField)).toEqual(
        withoutField(got.beforeNorm!, c.skipped.keptField),
      );
      expect(got.afterNorm![c.skipped.keptField]).not.toEqual(got.beforeNorm![c.skipped.keptField]);
    } else {
      expect(end.back).toBe(true);
    }
  });

  it.each(VIEW_MODE_CASES)('stays in view mode: $label', async (c) => {
    setHook(c.makeMut());
    const got = await session(board);
    await disconnectAll();

    expect(got.on).toBe(false);
    expect(got.reason).toBeTruthy();
    expect(got.reason).not.toBe(t('mkbw.facts.backupIncomplete'));
  });
});
