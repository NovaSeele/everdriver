// The last `05 03` page of a 6-row matrix holds 6 of its records; a real keyboard fills the other 9 with the LEDs that
// come next in its memory (the light strip): flag 00, colours that move. Seen on a real keyboard, 2026-12-08.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GenericMockTransport, LED_RECORDS_PER_PACKET, createMockTransport } from '../src/protocol';
import type { GenericMockName } from '../src/protocol';
import { validateBackupFile } from '../src/lib/mkbwRestore';
import { useDeviceStore } from '../src/stores/device';
import { useMkbwStore } from '../src/stores/mkbw';
import type { MkbwBackup } from '../src/stores/mkbw';
import { setLocale } from '../src/i18n/locale';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

// Bytes 28..63 of page 8 as a real keyboard sent them.
const REAL_TAIL = 'e5 ff 00 00 ff ee 00 00 ff c7 00 00 ff 9d 00 00 ff 77 00 00 ff 4d 00 00 ff 27 00 00 ff 00 05 00 ff 00 2b 00';
const HEAD_CHARS = 28 * 3; // 4 header bytes + 6 records of 4 bytes, each byte with its space
const PAGE = 8;
const FIELD = `lighting.areas[0].ledPages[${PAGE}].hex`;

const tracker = createPiniaTracker();
const clone = (b: MkbwBackup): MkbwBackup => JSON.parse(JSON.stringify(b)) as MkbwBackup;
const lastPage = (b: MkbwBackup) => b.lighting.areas[0].ledPages![PAGE];
const withTail = (b: MkbwBackup, tail: string): MkbwBackup => {
  const out = clone(b);
  lastPage(out).hex = lastPage(out).hex.slice(0, HEAD_CHARS) + tail;
  return out;
};

async function connect(name: GenericMockName = 'g60') {
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await device.connectGenericMock(name, { latencyMs: 0 });
  const { baseline } = await waitForAutoWrites(mkbw);
  const mock = device.transport as GenericMockTransport;
  const ledWrites: number[][] = [];
  const target = mock as unknown as { exchange: (f: Uint8Array) => Promise<unknown> };
  const orig = target.exchange.bind(mock);
  vi.spyOn(target, 'exchange').mockImplementation((f: Uint8Array) => {
    if (f[0] === 0x05 && f[1] === 0x04) ledWrites.push(Array.from(f));
    return orig(f);
  });
  return { device, mkbw, mock, baseline, ledWrites };
}

beforeEach(() => {
  installLocks();
  fakeProfilePollInterval();
  tracker.freshPinia();
  setLocale('en');
  localStorage.clear();
});
afterEach(async () => {
  await tracker.disconnectAll();
  removeLocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

describe('the light strip behind the matrix in the last LED page', () => {
  it('both demo keyboards answer it by default: flag 00, not dark, other colours at each read', async () => {
    const { mock } = await connect();
    const ae64 = createMockTransport();
    for (const t of [mock, ae64]) {
      const read = async () => Array.from(await (t as unknown as { request: (f: number[]) => Promise<Uint8Array> }).request([0x05, 0x03, 0, PAGE])).slice(28, 64);
      const [a, b] = [await read(), await read()];
      expect(a).not.toEqual(b);
      for (const tail of [a, b]) {
        for (let i = 0; i < 36; i += 4) {
          expect(tail[i + 3]).toBe(0);
          expect(tail[i] + tail[i + 1] + tail[i + 2]).toBeGreaterThan(0);
        }
      }
    }
  });

  it.each(['g60', 'gmax'] as const)('%s: writes turn on by themselves; the stored page keeps the whole reply', async (name) => {
    const { mkbw, baseline } = await connect(name);
    expect(mkbw.factsReadError).toBeNull();
    expect(lastPage(baseline).value).toHaveLength(6);
    expect(lastPage(baseline).hex).toHaveLength(64 * 3 - 1);
    expect(lastPage(baseline).hex.slice(HEAD_CHARS)).not.toMatch(/^[0 ]+$/);
    expect(validateBackupFile(clone(baseline)).ok).toBe(true);
  });

  it('accepts the tail of a real keyboard and the zeros of an older file; still refuses a wrong header, record or line', async () => {
    const { baseline } = await connect();
    expect(validateBackupFile(withTail(baseline, REAL_TAIL)).ok).toBe(true);
    expect(validateBackupFile(withTail(baseline, new Array(36).fill('00').join(' '))).ok).toBe(true);

    const refused = { ok: false, field: FIELD };
    for (const [field, change] of [['r', 1], ['g', 1], ['b', 1]] as const) {
      const bad = clone(baseline);
      const rec = lastPage(bad).value[5];
      rec[field] = (rec[field] + change) & 0xff;
      expect(validateBackupFile(bad), field).toEqual(refused);
    }
    const flag = clone(baseline);
    lastPage(flag).value[5].custom = !lastPage(flag).value[5].custom;
    expect(validateBackupFile(flag)).toEqual(refused);
    const hex = lastPage(baseline).hex;
    const bad = [
      hex.slice(0, -3), `${hex} 00`, `${hex.slice(0, -2)}zz`, hex.toUpperCase().replace(/^05/, '0A'),
      `04${hex.slice(2)}`, `05 04${hex.slice(5)}`, `05 03 01${hex.slice(8)}`, `05 03 00 07${hex.slice(11)}`,
    ];
    for (const line of bad) {
      const b = clone(baseline);
      lastPage(b).hex = line;
      expect(validateBackupFile(b), line.slice(0, 14)).toEqual(refused);
    }
  });

  it('a restore from a backup with another tail writes no LED page', async () => {
    const { mkbw, baseline, ledWrites } = await connect();
    const res = await mkbw.restoreFromFile(withTail(baseline, REAL_TAIL));
    expect(res.ok, res.message).toBe(true);
    expect(ledWrites).toHaveLength(0);
  });

  it('a picked file with a tail restores its last page: only that page is sent, with zeros past the matrix', async () => {
    const { mkbw, mock, baseline, ledWrites } = await connect();
    const file = withTail(baseline, REAL_TAIL);
    // Record 2 of page 8 (bytes 12..15: B, G, R, flag) has a colour of its own in the file.
    lastPage(file).value[2] = { r: 0x12, g: 0x34, b: 0x56, custom: true };
    lastPage(file).hex = `${lastPage(file).hex.slice(0, 36)}56 34 12 ff${lastPage(file).hex.slice(47)}`;

    const res = await mkbw.restoreFromFile(file);
    expect(res.ok, res.message).toBe(true);
    expect(ledWrites.map((f) => f.slice(0, 4))).toEqual([[0x05, 0x04, 0, PAGE]]);
    expect(ledWrites[0].slice(12, 16)).toEqual([0x56, 0x34, 0x12, 0xff]);
    expect(ledWrites[0].slice(28, 64)).toEqual(new Array(36).fill(0));
    expect((await mock.readLedMatrix(0, [PAGE]))[PAGE * LED_RECORDS_PER_PACKET + 2]).toEqual({ r: 0x12, g: 0x34, b: 0x56, custom: true });
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
  });
});
