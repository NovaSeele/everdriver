// S3: Every light matrix 2–6 rows x 1–21 columns with a strip of 0/7/38/120 and random page bytes -> all functions on.
// S4: Random key layouts (4–5 rows, 13–20 columns, gaps, every ratio code) -> writes on.
import { describe, expect, it, vi } from 'vitest';
import { quick, rng, setupBoardStandard } from './helpers/boardStandard';

vi.setConfig({ testTimeout: 60_000 });
setupBoardStandard();

describe('S3: every light matrix and strip', () => {
  it.each([
    [2, 1], [2, 11],
    [4, 1], [4, 11],
    [6, 1], [6, 11],
  ] as const)('%i rows, columns from %i', async (rows, from) => {
    const notFullyOn: string[] = [];
    const rowEnd = rows + (rows === 6 ? 1 : 2);
    const colEnd = from + (from === 11 ? 11 : 10);

    for (let rr = rows; rr < rowEnd; rr++) {
      for (let cols = from; cols < colEnd; cols++) {
        for (const strip of [0, 7, 38, 120]) {
          const rnd = rng(rr * 1000 + cols * 10 + strip);
          const got = await quick('gmax', (req, res) => {
            if (req[0] === 2 && req[1] === 8 && res) {
              res.fill(0, 3);
              res[3] = strip ? 2 : 1;
              res.set([0, 12, rr, cols, 1, 5, 1, strip], 4);
              return res;
            }
            if (req[0] === 5 && req[1] === 3) {
              const out = new Uint8Array(64);
              for (let i = 4; i < 64; i++) out[i] = rnd();
              for (let i = 7; i < 64; i += 4) out[i] = rnd() < 90 ? 255 : 0;
              out.set([5, 3, req[2], req[3]]);
              return out;
            }
            return res;
          });
          if (!got.on || got.off.length > 0) {
            notFullyOn.push(
              `${rr}x${cols} strip ${strip} -> ${got.on ? `ON off[${got.off.join(',')}]` : (got.thrown ?? `VIEW ${got.reason}`)}`,
            );
          }
        }
      }
    }

    expect(notFullyOn).toEqual([]);
  });
});

describe('S4: random key layouts', () => {
  it.each([1, 2, 3])('group %i', async (g) => {
    const notOn: string[] = [];

    for (let k = 0; k < 60; k++) {
      const rnd = rng(g * 7919 + k * 31);
      const rows = 4 + (rnd() % 2);
      const colsMax = 13 + (rnd() % 8);
      const got = await quick('g60', (req, res) => {
        if (req[0] === 3 && req[1] === 5 && res) {
          const r = req[2];
          const seedRow = rng(g * 7919 + k * 31 + r * 5);
          res.fill(0, 3);
          if (r >= 1 && r <= rows) {
            let x = 0;
            for (let c = 0; c < colsMax; c++) {
              if (seedRow() < 25) continue;
              const ratio = 1 + (seedRow() % 12);
              const v = ((r * 4) << 11) | ((x & 127) << 4) | ratio;
              res[3 + c * 2] = v & 255;
              res[4 + c * 2] = v >> 8;
              x += 4;
            }
          }
          return res;
        }
        if (!res && (req[0] === 3 || req[0] === 4 || req[0] === 6) && req[1] === 1) {
          const o = new Uint8Array(64);
          o.set(req.slice(0, 4));
          if (req[0] === 4) {
            o.set([1, 0xd0, 7, 0xd0, 7, 0xe8, 3, 0x2c, 1, 0x2c, 1, 0, 0, 0, 0, 1, 0x90, 0x30, 0x75, 0x0c, 0x14, 0x50, 0], 4);
          }
          return o;
        }
        return res;
      });
      if (!got.on) notOn.push(`group ${g} #${k} -> ${got.thrown ?? `VIEW ${got.reason}`}`);
    }

    expect(notOn).toEqual([]);
  });
});
