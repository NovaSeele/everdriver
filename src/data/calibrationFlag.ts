// W-12: calibration lives on the keyboard, not in the page. After `02 06 00`, a reload, a crash or a closed tab leaves the
// keyboard calibrating, and the next page would write travel records to it. The app keeps its own note of the keyboard it put
// into calibration (its serial, or `nos:vid:pid:board` on a serial-less generic board) until a stop is answered; the next
// connection of that keyboard stops it first (device.init / initGeneric).
import { serialReadable } from '../protocol/firmware';
import type { DeviceInfo, SupportLevel, TransportIdentity } from '../protocol';

const KEY = 'ae64.calibrating';

export interface CalibrationFlag {
  /** The serial (hex) or generic fallback key of the keyboard `02 06 00` was sent to. */
  serial: string;
  /** When (ms since the epoch). */
  at: number;
}

/** W-12 flag key for a keyboard: AE64 keeps `serialHex || null`; generic uses readable serial or `nos:vvvv:pppp:boardhex` lowercase. */
export function calibrationFlagKey(
  support: SupportLevel | undefined,
  info: Pick<DeviceInfo, 'serialHex' | 'boardIdHex'> | null | undefined,
  identity?: Pick<TransportIdentity, 'vendorId' | 'productId'> | null,
): string | null {
  if (!info) return null;
  if (support === 'generic') {
    const s = info.serialHex?.toLowerCase() ?? '';
    if (serialReadable(s)) return s;
    if (!identity) return null;
    const vid = (identity.vendorId & 0xffff).toString(16).padStart(4, '0');
    const pid = (identity.productId & 0xffff).toString(16).padStart(4, '0');
    return `nos:${vid}:${pid}:${info.boardIdHex.toLowerCase()}`;
  }
  return info.serialHex || null;
}

export function readCalibrationFlag(): CalibrationFlag | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as { serial?: unknown; at?: unknown } | null;
    return v && typeof v.serial === 'string' && v.serial !== '' ? { serial: v.serial, at: typeof v.at === 'number' ? v.at : 0 } : null;
  } catch {
    return null;
  }
}

/** Set just before `02 06 00` is sent (storage may throw: then only the transport's own lock remains). */
export function writeCalibrationFlag(serial: string | null | undefined): void {
  if (!serial) return;
  try {
    localStorage.setItem(KEY, JSON.stringify({ serial, at: Date.now() } satisfies CalibrationFlag));
  } catch {
    // storage unavailable
  }
}

/** A stop was answered by the keyboard of `serial`: it is out of calibration (a flag naming another keyboard is kept). */
export function clearCalibrationFlag(serial: string | null | undefined): void {
  const f = readCalibrationFlag();
  if (!f || !serial || f.serial !== serial) return;
  try {
    localStorage.removeItem(KEY);
  } catch {
    // storage unavailable
  }
}
