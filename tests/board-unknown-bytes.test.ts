// S1: Bytes the app does not decode may hold anything.
// Each mock board is run with zeros in every undecoded byte, then with four noise fills:
// the app must see the same state, enable writes with the same features, send identical frames, and restore cleanly.
import { describe, expect, it, vi } from 'vitest';
import type { GenericMockName } from '../src/protocol';
import type { GenericMockQuirks } from '../src/protocol/mockGeneric';
import { disconnectAll, rng, session, setHook, setupBoardStandard, tailWith } from './helpers/boardStandard';

vi.setConfig({ testTimeout: 60_000 });
setupBoardStandard();

const BOARDS: readonly [GenericMockName, GenericMockQuirks][] = [
  ['g60', {}],
  ['g60', { areas: 2 }],
  ['g60', { areas: 5 }],
  ['g60', { profiles: 1 }],
  ['g60', { roundStep: 10 }],
  ['g75', {}],
  ['g75', { areas: 1 }],
  ['g75', { profiles: 2, areas: 3 }],
  ['godd', { profiles: 4 }],
  ['godd', { profiles: 3, areas: 2 }],
  ['gtwin', {}],
  ['g12', {}],
  ['gmax', {}],
  ['gmax', { areas: 1, tieRelease: true }],
];

describe('S1: undecoded bytes may hold anything', () => {
  it.each(BOARDS)('%s %j', async (name, quirks) => {
    setHook(tailWith(() => 0));
    const zero = await session(name, quirks);
    await disconnectAll();

    expect(zero.on, zero.reason ?? '').toBe(true);
    expect(zero.end).toMatchObject({ errs: [], edited: true, restored: true, back: true, stop: null, journal: 0 });

    const fills: readonly [string, () => number][] = [
      ['ff', () => 0xff],
      ['noise 1', rng(1)],
      ['noise 2', rng(77)],
      ['noise 3', rng(4242)],
    ];

    for (const [label, fill] of fills) {
      setHook(tailWith(fill));
      const got = await session(name, quirks);
      await disconnectAll();

      expect({ label, on: got.on, reason: got.reason, features: got.features, end: got.end }).toEqual({
        label,
        on: true,
        reason: zero.reason,
        features: zero.features,
        end: zero.end,
      });
      expect(got.state, label).toBe(zero.state);
      expect(got.frames, label).toEqual(zero.frames);
    }
  });
});
