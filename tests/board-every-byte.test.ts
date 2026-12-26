// S2: Every byte the app decodes on gmax with odd values 3 and 0xFF, plus random advanced modes
// and random performance payloads. Only intentional view-mode bytes (runMode in 01 02) may keep writes off.
import { describe, expect, it, vi } from 'vitest';
import { t } from '../src/i18n/vi';
import { on, quick, rng, setupBoardStandard } from './helpers/boardStandard';

vi.setConfig({ testTimeout: 60_000 });
setupBoardStandard();

const BOARD = 'gmax' as const;
const VALUES = [3, 0xff] as const;

interface ByteRangeGroup {
  what: string;
  match: readonly number[];
  lo: number;
  hi: number;
  expectedNotOn: readonly string[];
}

const BYTE_GROUPS: readonly ByteRangeGroup[] = [
  { what: 'perf', match: [4, 1, 3, 1], lo: 4, hi: 27, expectedNotOn: [] },
  { what: 'base0', match: [5, 1, 0, 0], lo: 4, hi: 10, expectedNotOn: [] },
  { what: 'pal0', match: [5, 1, 0, 1], lo: 4, hi: 36, expectedNotOn: [] },
  { what: 'base1', match: [5, 1, 1, 0], lo: 4, hi: 10, expectedNotOn: [] },
  { what: 'led p0', match: [5, 3, 0, 0], lo: 4, hi: 64, expectedNotOn: [] },
  { what: 'led last', match: [5, 3, 0, 5], lo: 4, hi: 64, expectedNotOn: [] },
  { what: 'key l0', match: [3, 1, 0, 3], lo: 4, hi: 46, expectedNotOn: [] },
  { what: 'key l3', match: [3, 1, 3, 1], lo: 4, hi: 46, expectedNotOn: [] },
  { what: 'name', match: [2, 3, 3], lo: 4, hi: 36, expectedNotOn: [] },
  { what: 'sleep', match: [2, 0x0d, 1], lo: 3, hi: 5, expectedNotOn: [] },
  { what: 'step', match: [2, 0x0c, 0], lo: 3, hi: 4, expectedNotOn: [] },
  { what: 'mode', match: [2, 4, 1], lo: 3, hi: 4, expectedNotOn: [] },
  { what: 'macro', match: [2, 0x0e, 0], lo: 3, hi: 6, expectedNotOn: [] },
  { what: 'shake', match: [2, 0x10, 1], lo: 3, hi: 4, expectedNotOn: [] },
  { what: 'polls', match: [2, 5, 0], lo: 3, hi: 10, expectedNotOn: [] },
  { what: 'poll', match: [2, 5, 1], lo: 3, hi: 4, expectedNotOn: [] },
  { what: 'info', match: [1, 2], lo: 2, hi: 45, expectedNotOn: ['info byte 16 = 3', 'info byte 16 = 255'] },
  { what: 'feat', match: [1, 3], lo: 2, hi: 10, expectedNotOn: [] },
  { what: 'areas', match: [2, 8, 0], lo: 3, hi: 12, expectedNotOn: [] },
  { what: 'switch', match: [2, 7, 0], lo: 3, hi: 4, expectedNotOn: [] },
];

describe('S2: every decoded byte on gmax (values 3 and 0xFF)', () => {
  it.each(BYTE_GROUPS)('$what (bytes $lo–$hi)', async ({ what, match, lo, hi, expectedNotOn }) => {
    const notOn: string[] = [];
    const incomplete = t('mkbw.facts.backupIncomplete');

    for (let i = lo; i < hi; i++) {
      for (const v of VALUES) {
        const res = await quick(BOARD, on(match, (r) => { r[i] = v; }));
        if (!res.on) {
          expect(res.thrown, `${what} byte ${i} = ${v}`).toBeNull();
          expect(res.reason, `${what} byte ${i} = ${v}`).not.toBe(incomplete);
          notOn.push(`${what} byte ${i} = ${v}`);
        }
      }
    }

    expect(notOn).toEqual(expectedNotOn);
  });

  it.each([[1, 4], [5, 8], [9, 11]] as const)('random advanced modes %i..%i', async (lo, hi) => {
    const notOn: string[] = [];
    for (let mode = lo; mode <= hi; mode++) {
      for (let k = 0; k < 12; k++) {
        const rnd = rng(mode * 100 + k);
        const res = await quick(BOARD, on([6, 1, 3, 1], (r) => {
          r[4] = mode;
          for (let i = 5; i < 64; i++) r[i] = rnd();
        }));
        if (!res.on) notOn.push(`adv mode ${mode} #${k} -> ${res.thrown ?? res.reason}`);
      }
    }
    expect(notOn).toEqual([]);
  });

  it('random performance values on all keys (mode 0–2)', async () => {
    const notOn: string[] = [];
    for (let k = 0; k < 40; k++) {
      const rnd = rng(9000 + k);
      const res = await quick(BOARD, on([4, 1], (r) => {
        r[4] = rnd() % 3;
        for (let i = 5; i < 27; i++) r[i] = rnd();
      }));
      if (!res.on) notOn.push(`perf random #${k} -> ${res.thrown ?? res.reason}`);
    }
    expect(notOn).toEqual([]);
  });
});
