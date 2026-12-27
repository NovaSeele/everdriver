// Calibration session (DESIGN §6.7, AE64_PROTOCOL "Calibration", CAL-ALL): 02 06 00 enters calibration mode, the
// ADC / route / calibration matrices are polled for every row (~15 Hz) while the user presses each key to
// the bottom, then 02 06 01 finishes (AE64 also commits SAVE_GROUP.CALIBRATION; generic sends no 02 02).
// Status per key: 0 uncalibrated, 1 (or other non-zero) calibrated, 2 newly calibrated in this session (kept once seen).
//
// Visual calibration (DESIGN D §3.1) adds no HID command: the deepest route per key in the session (`peakRoute`), the
// keys a saved session calibrated (`lastSaved`) and the lists the page shows are all read from the frames polled here.
import { defineStore } from 'pinia';
import { computed, ref, shallowRef, watch } from 'vue';
import { BaseTransport, SAVE_GROUP, TransportTimeoutError, UnsafeCommandError, WriteNotAllowedError } from '../protocol';
import type { Ae64Transport, AxisDataType } from '../protocol';
import { useDeviceStore } from './device';
import { DEFAULT_RANGE_MM, usePerformanceStore } from './performance';
import { isReported, useSyncStore } from './sync';
import { FULL_TRAVEL, PRESSED_MM, useLiveStore } from './live';
import { useFirmwareStore } from './firmware';
import { useMkbwStore } from './mkbw';
import { useToast } from '../components/ui/toast';
import { t as tr } from '../i18n/vi';
import { MkbwSentenceError, readErrorText } from '../lib/readErrorText';
import { calibrationFlagKey, clearCalibrationFlag, writeCalibrationFlag } from '../data/calibrationFlag';
import { holdWindowClose } from '../data/desktopClose';

export type CalibrationPhase = 'idle' | 'starting' | 'running' | 'finishing';
export type CalibrationErrorFrom = 'read' | 'refused' | 'session' | null;

export interface CalibrationFrame {
  adc: number[];
  route: number[];
  status: number[];
}

const FRAME_MS = 66; // ~15 Hz
const TYPES: AxisDataType[] = ['adc', 'route', 'calibration'];
/** CAL-ALL S4: retry a timed-out poll read up to 3 tries in a row on generic connections. */
const GENERIC_POLL_RETRIES = 3;
/** Failed checks that make a keyboard view only: not generic, protocol, denylist, layout (DESIGN MKB §14.3.1). */
const VIEW_ONLY_CHECKS: ReadonlySet<string> = new Set(['E1', 'E2', 'E3', 'E4']);
const CANCELLED = Symbol('calibration-cancelled');

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** "Pressed" and "back at rest", in µm of route: part C's 0.3 mm, so the two pages mean the same. */
const PRESSED_UM = PRESSED_MM * 1000;

/** A new peak array: the deeper of the old peak and this frame's route, for every key of the board. */
function raisePeaks(peak: Uint32Array, next: CalibrationFrame, keys: { id: number }[]): Uint32Array<ArrayBuffer> {
  const size = Math.max(peak.length, next.route.length);
  const out = new Uint32Array(size);
  out.set(peak);
  for (const k of keys) if ((next.route[k.id] ?? 0) > out[k.id]) out[k.id] = next.route[k.id];
  return out;
}

export const useCalibrationStore = defineStore('calibration', () => {
  const device = useDeviceStore();
  const perf = usePerformanceStore();

  /** CAL-ALL S2: at least 64 slots, else highest key id + 1 so boards with >64 keys keep every key. */
  const slots = (): number => Math.max(64, ...device.keys.map((k) => k.id + 1));
  const emptyFrame = (): CalibrationFrame => {
    const n = slots();
    return { adc: Array(n).fill(0), route: Array(n).fill(0), status: Array(n).fill(0) };
  };
  const emptyPeak = (): Uint32Array<ArrayBuffer> => new Uint32Array(slots());

  const phase = ref<CalibrationPhase>('idle');
  /** Latest matrices by PhysicalKey.id; replaced once per polled frame. */
  const frame = shallowRef<CalibrationFrame>(emptyFrame());
  const error = ref<string | null>(null);
  /** Where `error` came from (null when `error` is null): page read, refused start (`02 06 00` never sent), or session failure. */
  const errorFrom = ref<CalibrationErrorFrom>(null);
  /** The session ended, but reading the keyboard afterwards failed (CAL-ALL S5 / G2). */
  const tailError = ref<string | null>(null);
  /** True once a real frame was read from the keyboard; before that `frame` is only a zeroed placeholder. */
  const loaded = ref(false);
  /** The last failure may have left the keyboard in calibration mode (the stop command itself failed). */
  const stopFailed = ref(false);
  /** Deepest route per key (µm) since the last successful start(); kept after the session ends, until the next start. */
  const peakRoute = shallowRef<Uint32Array<ArrayBuffer>>(emptyPeak());
  /** Keys newly calibrated by the last session that finished. null: no saved session
   *  since the last start, a cancel, a failed end, or a new connection. */
  const lastSaved = ref<number[] | null>(null);

  let generation = 0;
  let loopDone: Promise<void> = Promise.resolve();
  /** Toast ids of lost-stop error toasts (page + W-12 connect toast); dismissed once any stop answers (R4b). */
  const stopToastIds = new Set<number>();

  function trackStopToast(id: number): void {
    stopToastIds.add(id);
  }

  function dismissStopToasts(): void {
    if (!stopToastIds.size) return;
    const toast = useToast();
    for (const id of stopToastIds) toast.dismiss(id);
    stopToastIds.clear();
  }

  const settleStatus = (): void => {
    frame.value = { ...frame.value, status: frame.value.status.map((s) => (s === 2 ? 1 : s)) };
  };

  // A new connection (demo → real keyboard): the old frame and phase belong to another keyboard.
  watch(() => device.connection, () => {
    generation++;
    phase.value = 'idle';
    frame.value = emptyFrame();
    loaded.value = false;
    error.value = null;
    errorFrom.value = null;
    tailError.value = null;
    stopFailed.value = false;
    stopToastIds.clear();
    peakRoute.value = emptyPeak();
    lastSaved.value = null;
  }, { flush: 'sync' });

  // Disconnect never bumps `connection`: reset phase so it is never stuck; on connect resize for >64-key boards.
  watch(() => device.connected, (on) => {
    if (on) {
      const n = slots();
      if (!loaded.value && frame.value.status.length < n) frame.value = emptyFrame();
      if (peakRoute.value.length < n) peakRoute.value = emptyPeak();
      return;
    }
    generation++;
    if (phase.value !== 'idle') phase.value = 'idle';
    stopFailed.value = false;
  }, { flush: 'sync' });

  // CAL-ALL G5: every count goes over `device.keys`, never over the raw padded arrays.
  const newCount = computed(() => device.keys.filter((k) => frame.value.status[k.id] === 2).length);
  const calibratedCount = computed(() => device.keys.filter((k) => (frame.value.status[k.id] ?? 0) > 0).length);
  const uncalibratedCount = computed(() => device.keys.filter((k) => (frame.value.status[k.id] ?? 0) === 0).length);
  /** Keys of this keyboard: every counter and bar uses it. */
  const total = computed(() => device.keys.length);

  // ---- What the page shows of a session (DESIGN D §3.1). All from the polled frames: no HID command of their own.
  const inSession = computed(() => phase.value === 'running' || phase.value === 'finishing');
  /** A session is running, or the last one was saved (its numbers stay on screen to look back at). */
  const hasSession = computed(() => inSession.value || lastSaved.value !== null);
  const savedSet = computed(() => new Set(lastSaved.value ?? []));
  /** Newly calibrated: `lastSaved` as soon as it is set (also while finishing); otherwise the firmware's 2 in a session (R1). */
  function isNew(id: number): boolean {
    if (lastSaved.value !== null) return savedSet.value.has(id);
    return inSession.value && frame.value.status[id] === 2;
  }
  /** Last travel read per key: Finish reloads the performance store (its values are empty for a second or two), and a
   *  key of a shorter switch must not turn "too shallow" against the 3.31 mm default meanwhile. Same keyboard only. */
  /** The travel is per profile (a switch change writes it to the active profile only): `${profile}:${keyId}` → µm. */
  const knownRange = new Map<string, number>();
  /** The performance store's values, when they are the active profile's (it may still hold the profile left on another tab). */
  const activeValues = (): Record<number, { axisRangeMax?: number } | undefined> | null => (perf.loadedProfile === device.activeProfile ? perf.values : null);
  watch(() => [perf.values, perf.loadedProfile] as const, ([v, profile]) => {
    if (profile === null || profile !== device.activeProfile) return;
    for (const [id, p] of Object.entries(v)) if (p?.axisRangeMax) knownRange.set(`${profile}:${id}`, p.axisRangeMax);
  }, { immediate: true });
  watch(() => device.connection, () => knownRange.clear(), { flush: 'sync' });
  /** The key's travel in µm (its switch's axisRangeMax in the active profile), as the keyboard's fill uses it. */
  function rangeUm(id: number): number {
    return activeValues()?.[id]?.axisRangeMax || knownRange.get(`${device.activeProfile}:${id}`) || DEFAULT_RANGE_MM * 1000;
  }
  /** % and ⤓ are a reading of `route`, not the firmware's word (status 2 is): one switch to turn them off after the real
   *  keyboard test (PLAN, deferred list item 8). Every place that shows them goes through this. `trustPeaks` is that
   *  switch (on today). */
  const trustPeaks = ref(true);
  const peakTrusted = computed(() => trustPeaks.value);
  /** Keys pressed past 0.3 mm in the session, in keyboard order. A status-0 key may report route 0 all session long: it
   *  is then never "pressed" (on purpose, DESIGN D §10); it stays red with its "not calibrated" chip. */
  const pressedIds = computed(() => (hasSession.value ? device.keys.filter((k) => peakRoute.value[k.id] > PRESSED_UM).map((k) => k.id) : []));
  /** Pressed, not newly calibrated, deepest under 95 % of the key's travel, and back at rest (a key on its way down is
   *  not "too shallow" yet). Empty when the % is not trusted. */
  const shallowIds = computed(() => {
    if (!peakTrusted.value) return [];
    const f = frame.value;
    return pressedIds.value.filter((id) => !isNew(id) && peakRoute.value[id] < FULL_TRAVEL * rangeUm(id) && f.route[id] < PRESSED_UM);
  });
  /** Pressed, not newly calibrated, not too shallow: waiting for the firmware (or, after saving, kept the old calibration). */
  const waitIds = computed(() => {
    const shallow = new Set(shallowIds.value);
    return pressedIds.value.filter((id) => !isNew(id) && !shallow.has(id));
  });
  /** "Newly calibrated" of the session: the saved keys as soon as `lastSaved` is set, else live count while in a session (R1). */
  const sessionNewCount = computed(() => (lastSaved.value !== null ? lastSaved.value.length : inSession.value ? newCount.value : 0));

  /**
   * Uncached S3 start check: shared by `startRefusal` (reactive) and `start()` (live transport state before and after flush).
   * Never instantiates the MKB-W store on AE64.
   */
  function computeStartRefusal(allowInFlightSync = false): string | null {
    // The keyboard may still be calibrating: "Try again" comes first (G7).
    if (device.staleCalibration || stopFailed.value || device.calibrationLocked()) return tr('calibration.leftStopFailed');
    if (device.support !== 'generic') {
      return device.boardAllowed ? null : tr('calibration.readOnly');
    }
    void device.statsTick;
    void device.addressFailureTick;
    void device.exclusiveActive;
    const mkbw = useMkbwStore();
    // "View only" is a fact about the keyboard (E1–E4); everything else has a reason of its own (G8).
    const why = (): string => {
      if (mkbw.globalChecks.some((c) => !c.ok && VIEW_ONLY_CHECKS.has(c.id))) return tr('calibration.readOnly');
      const reason = mkbw.refusalReason('perf');
      // Its last resort talks about a value that was not saved; here nothing was typed, something is still running.
      return reason === tr('mkbw.refusal.blocked') ? tr('device.busy') : reason;
    };
    if (
      mkbw.restoreRunning
      || mkbw.switchOpRunning
      || mkbw.backupReading
      || mkbw.replugChecking
      || mkbw.factsTaskRunning
      || mkbw.boardStop !== null
      || mkbw.sessionStop !== null
    ) {
      return why();
    }
    if (!mkbw.canWriteKind('perf')) return why();
    const syncState = useSyncStore().state;
    if (!allowInFlightSync || syncState !== 'writing') {
      const t = device.transport;
      if (!(t instanceof BaseTransport) || t.genericCalibrationStartRefusal() !== null) {
        return why();
      }
    }
    return null;
  }

  /** Why a session may not start now, or null (CAL-ALL S3). An edit still being written is no reason: start() flushes it first. */
  const startRefusal = computed<string | null>(() => (
    phase.value !== 'idle' ? null : computeStartRefusal(true)
  ));

  const currentFlagKey = (): string | null => calibrationFlagKey(device.support, device.info, device.transport?.identity);
  const isSameConn = (conn: number, t0: Ae64Transport | null): boolean =>
    device.connected && device.connection === conn && device.transport === t0;

  async function readFrame(
    t: Ae64Transport,
    latch: boolean,
    opts?: { isGeneric: boolean; pollGen?: number; isLive?: () => boolean },
  ): Promise<CalibrationFrame> {
    const prev = frame.value;
    const next = emptyFrame();
    const isGeneric = opts?.isGeneric ?? false;
    const pollGen = opts?.pollGen;
    const isLive = opts?.isLive;
    for (const row of device.rows) {
      const rows: number[][] = [];
      for (const type of TYPES) {
        if (!isGeneric || pollGen === undefined) {
          rows.push((await t.getAxisData(type, row)).values);
          continue;
        }
        // CAL-ALL S4: retry a timed-out poll read up to 3 tries in a row; exit promptly if stopped/disconnected.
        let values: number[] | undefined;
        for (let attempt = 1; attempt <= GENERIC_POLL_RETRIES; attempt++) {
          if (pollGen !== generation || (isLive && !isLive())) throw CANCELLED;
          try {
            values = (await t.getAxisData(type, row)).values;
            break;
          } catch (err) {
            if (!(err instanceof TransportTimeoutError) || attempt >= GENERIC_POLL_RETRIES) throw err;
            if (pollGen !== generation || (isLive && !isLive())) throw CANCELLED;
          }
        }
        rows.push(values!);
      }
      for (const key of device.keys) {
        if (key.row !== row) continue;
        next.adc[key.id] = rows[0][key.col] ?? 0;
        next.route[key.id] = rows[1][key.col] ?? 0;
        const s = rows[2][key.col] ?? 0;
        // The firmware may drop back to 1 once a key is released; keep "newly calibrated" for the session.
        next.status[key.id] = latch && prev.status[key.id] === 2 ? 2 : s;
      }
    }
    return next;
  }

  /** One read of all matrices (page open, outside a session) so the keyboard shows the current state. */
  async function refresh(): Promise<void> {
    if (phase.value !== 'idle') return;
    const conn = device.connection;
    const t0 = device.transport;
    const isGeneric = device.support === 'generic';
    try {
      const next = await device.withTransport((t) => readFrame(t, false));
      if (device.connection !== conn || device.transport !== t0) return;
      frame.value = next;
      loaded.value = true;
      error.value = null;
      errorFrom.value = null;
    } catch (err) {
      if (device.connection !== conn || device.transport !== t0) return;
      errorFrom.value = 'read';
      error.value = isGeneric ? readErrorText(err) : (err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Shared cleanup for every answered stop (R4b, R5): clears the flag for `flagKey`, and when this connection is still
   * current clears `stopFailed` and `device.staleCalibration`, dismisses lost-stop error toasts, and forgets generic caches.
   */
  function noteStopAnswered(conn: number, t0: Ae64Transport, flagKey: string | null, isGeneric: boolean): void {
    clearCalibrationFlag(flagKey);
    if (device.connection !== conn || device.transport !== t0) return;
    stopFailed.value = false;
    device.staleCalibration = false;
    dismissStopToasts();
    if (isGeneric) device.forgetGenericPerfCaches();
  }

  /** Best-effort 02 06 01 without committing; runs shared answered-stop cleanup when answered. */
  async function tryStopFor(conn: number, t0: Ae64Transport, flagKey: string | null, isGeneric: boolean): Promise<boolean> {
    try {
      await device.withTransport(async (t) => {
        if (t !== t0) throw new Error(tr('error.notConnected'));
        await t.stopCalibration();
      });
      noteStopAnswered(conn, t0, flagKey, isGeneric);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * CAL-ALL S5 steps 3–4 / G2: after any answered generic stop, follow a moved profile (02 03 01),
   * await any facts read it started, and await perf.load(true) before phase returns to 'idle'.
   * Errors here set `tailError` (finished sentence, first failure wins — R3) and never `stopFailed`.
   */
  async function settleGeneric(conn: number, t0: Ae64Transport): Promise<void> {
    if (!isSameConn(conn, t0)) return;
    try {
      const real = await device.withTransport((t) => {
        if (t !== t0) throw new Error(tr('error.notConnected'));
        return t.getActiveProfile();
      });
      if (!isSameConn(conn, t0)) return;
      if (real !== device.activeProfile) {
        await device.profileChangedOnKeyboard(real, 0, device.activeProfile);
        if (!isSameConn(conn, t0)) return;
      }
    } catch (err) {
      if (!isSameConn(conn, t0)) return;
      if (!tailError.value) tailError.value = readErrorText(err);
    }
    await useMkbwStore().waitForFactsRead();
    if (!isSameConn(conn, t0)) return;
    await perf.load(true);
    if (!isSameConn(conn, t0)) return;
    if (perf.loadError && !tailError.value) tailError.value = `${tr('perf.loadFailed')} ${perf.loadError}`;
  }

  /** Holds `phase = 'finishing'` while running a generic stop (e.g. W-12 retry or idle pagehide) followed by `settleGeneric` (G2, R5). */
  async function runStopWithTail(conn: number, t0: Ae64Transport, doStop: () => Promise<boolean>): Promise<boolean> {
    if (phase.value !== 'idle' || !isSameConn(conn, t0)) return false;
    phase.value = 'finishing';
    tailError.value = null;
    try {
      const ok = await doStop();
      if (!isSameConn(conn, t0)) return ok;
      if (ok) {
        await settleGeneric(conn, t0);
        if (isSameConn(conn, t0)) settleStatus();
      }
      return ok;
    } finally {
      if (isSameConn(conn, t0)) phase.value = 'idle';
    }
  }

  /** Idle, yet the keyboard may still be calibrating (no running session; only "Try again" or replug — R4d, R5). */
  const stopOwed = computed(() =>
    phase.value === 'idle' && (stopFailed.value || device.staleCalibration || device.calibrationLocked()),
  );

  /**
   * The keyboard may be calibrating (a session, a failed stop, or a stop left over from the previous page): the desktop window
   * holds its close (reader A's point), and the Performance tabs stay locked.
   */
  const holdsWindow = computed(() => phase.value !== 'idle' || stopOwed.value);
  watch(holdsWindow, (on) => {
    if (typeof window === 'undefined') return;
    holdWindowClose(on || useFirmwareStore().active); // no-op on the web
  });

  /** The desktop shell refused a window close while calibrating: say why (the firmware page asks for its own session). */
  function onCloseBlocked(): void {
    if (holdsWindow.value && !useFirmwareStore().active) {
      if (phase.value === 'idle') showStopOwed();
      else useToast().show(tr('calibration.closeBlocked', { finish: tr('calibration.finish'), cancel: tr('calibration.cancel') }), 'warn');
    }
  }

  /**
   * `pagehide` (W-12, R5): a last try at `02 06 01` while calibrating, nothing committed. On generic, an idle owed stop
   * still runs the tail so a surviving page keeps valid 04 01 facts. It may not get out before the page is gone;
   * the flag covers that (the next connection stops it).
   */
  function onPageHide(): void {
    if (phase.value === 'running') {
      void end(false);
      return;
    }
    const t0 = device.transport;
    if (!t0) return;
    const conn = device.connection;
    const flagKey = currentFlagKey();
    const isGeneric = device.support === 'generic';
    if (phase.value === 'idle' && device.calibrationLocked()) {
      if (isGeneric) {
        void runStopWithTail(conn, t0, () => tryStopFor(conn, t0, flagKey, true));
      } else {
        void tryStopFor(conn, t0, flagKey, false).then((ok) => {
          if (!ok || !isSameConn(conn, t0)) return;
          settleStatus();
          if (perf.loadedProfile !== null) void perf.load(true);
        });
      }
      return;
    }
    if (phase.value === 'starting') {
      void tryStopFor(conn, t0, flagKey, isGeneric);
    }
  }

  async function poll(gen: number, conn: number, t0: Ae64Transport, flagKey: string | null, isGeneric: boolean): Promise<void> {
    const live = () => isSameConn(conn, t0);
    while (gen === generation) {
      if (!live()) return;
      const started = performance.now();
      try {
        const next = await device.withTransport((t) => {
          if (t !== t0) throw CANCELLED;
          return readFrame(t, true, { isGeneric, pollGen: gen, isLive: live });
        });
        if (gen !== generation || !live()) return;
        frame.value = next;
        // after the generation check: a frame read once Finish / Cancel was pressed is not the session's
        peakRoute.value = raisePeaks(peakRoute.value, next, device.keys);
        loaded.value = true;
      } catch (err) {
        if (err === CANCELLED || gen !== generation || !live()) return;
        error.value = isGeneric ? readErrorText(err) : (err instanceof Error ? err.message : String(err));
        errorFrom.value = 'session';
        generation++;
        if (isGeneric) {
          phase.value = 'finishing';
          tailError.value = null;
        }
        // Never leave the keyboard in calibration mode: best-effort stop, nothing committed.
        const ok = await tryStopFor(conn, t0, flagKey, isGeneric);
        if (!live()) return;
        if (!ok && t0.calibrationLocked) stopFailed.value = true;
        if (ok && isGeneric) {
          await settleGeneric(conn, t0);
          if (!live()) return;
          lastSaved.value = null;
          settleStatus();
        }
        phase.value = 'idle';
        return;
      }
      await sleep(Math.max(0, FRAME_MS - (performance.now() - started)));
    }
  }

  /** Enter calibration mode and start polling. Pending writes are flushed and live pollers stopped first. */
  async function start(): Promise<void> {
    if (phase.value !== 'idle') return;
    const isGeneric = device.support === 'generic';
    const preRefusal = computeStartRefusal(true);
    if (preRefusal !== null) {
      error.value = preRefusal;
      errorFrom.value = 'refused';
      return;
    }
    const conn = device.connection;
    const t0 = device.transport;
    if (!device.connected || !t0) {
      error.value = tr('error.notConnected');
      errorFrom.value = 'refused';
      return;
    }
    const flagKey = currentFlagKey();

    phase.value = 'starting';
    error.value = null;
    errorFrom.value = null;
    tailError.value = null;
    stopFailed.value = false;
    let sent = false;
    try {
      useLiveStore().stop();
      await useSyncStore().flush();
      if (!isSameConn(conn, t0)) return;
      const postRefusal = computeStartRefusal(false);
      if (postRefusal !== null) {
        error.value = postRefusal;
        errorFrom.value = 'refused';
        phase.value = 'idle';
        return;
      }
      await device.withTransport(async (t) => {
        if (t !== t0) throw new Error(tr('error.notConnected'));
        if (isGeneric && (!(t instanceof BaseTransport) || t.genericCalibrationStartRefusal() !== null)) {
          throw new MkbwSentenceError(computeStartRefusal(false) ?? tr('device.busy'));
        }
        // W-12: noted before it is sent (a reload may come before its reply); cleared when a stop is answered.
        writeCalibrationFlag(flagKey);
        sent = true;
        try {
          await t.startCalibration();
        } finally {
          if (isGeneric && t.calibrationLocked && isSameConn(conn, t0)) device.forgetGenericPerfCaches();
        }
      });
    } catch (err) {
      // Refused before the frame left: drop the flag we wrote. AE64 locks before it checks, so there the error tells.
      const transportRefused = err instanceof WriteNotAllowedError || err instanceof UnsafeCommandError;
      if (sent && (!t0.calibrationLocked || (!isGeneric && transportRefused))) {
        clearCalibrationFlag(flagKey);
        sent = false;
      }
      if (!isSameConn(conn, t0)) return;
      error.value = isGeneric
        ? (isReported(err) && err instanceof Error ? err.message : readErrorText(err))
        : (err instanceof Error ? err.message : String(err));
      errorFrom.value = sent ? 'session' : 'refused';
      // The start reply may be lost while the keyboard did enter calibration: then try to stop. Not when `02 06 00` was never
      // sent (the flush before it failed, W-14, or refused before send, R2).
      if (sent) {
        if (isGeneric) phase.value = 'finishing';
        const ok = await tryStopFor(conn, t0, flagKey, isGeneric);
        if (!isSameConn(conn, t0)) return;
        if (!ok && t0.calibrationLocked) stopFailed.value = true;
        if (ok && isGeneric) {
          lastSaved.value = null;
          await settleGeneric(conn, t0);
        }
        if (!isSameConn(conn, t0)) return;
      }
      phase.value = 'idle';
      return;
    }
    if (!isSameConn(conn, t0)) return;
    phase.value = 'running';
    peakRoute.value = emptyPeak();
    lastSaved.value = null;
    settleStatus();
    const gen = ++generation;
    loopDone = poll(gen, conn, t0, flagKey, isGeneric);
  }

  /** Resolves true when the session ended as asked (stopped, and saved when `save`); false when it did not. */
  async function end(save: boolean): Promise<boolean> {
    if (phase.value !== 'running') return true;
    const conn = device.connection;
    const t0 = device.transport;
    if (!device.connected || !t0) {
      phase.value = 'idle';
      return false;
    }
    const isGeneric = device.support === 'generic';
    const flagKey = currentFlagKey();

    phase.value = 'finishing';
    tailError.value = null;
    generation++;
    await loopDone;
    if (!isSameConn(conn, t0)) return false;

    if (!isGeneric) {
      let stopped = false;
      try {
        await device.withTransport(async (t) => {
          if (t !== t0) throw new Error(tr('error.notConnected'));
          await t.stopCalibration();
          stopped = true;
          noteStopAnswered(conn, t0, flagKey, false);
          if (save) await t.commit(SAVE_GROUP.CALIBRATION);
        });
        if (!isSameConn(conn, t0)) return true;
        // What this session saved, read before the 2 → 1 below (after it no key is 2). Only here: proof of a commit.
        const saved = save ? device.keys.filter((k) => frame.value.status[k.id] === 2).map((k) => k.id) : null;
        lastSaved.value = saved;
        // Only a saved session clears the app's swapped-switch recal list, and only for the keys it actually saved (§10.1).
        if (saved?.length) perf.clearRecal(saved);
        // The calibrate flag lives in the performance record; reload so later writes preserve the new value.
        if (perf.loadedProfile !== null) void perf.load(true);
        // As the factory driver does: once the session ends, "newly calibrated" is just "calibrated".
        settleStatus();
        return true;
      } catch (err) {
        if (!isSameConn(conn, t0)) return false;
        error.value = err instanceof Error ? err.message : String(err);
        errorFrom.value = 'session';
        stopFailed.value = !stopped && t0.calibrationLocked;
        return false;
      } finally {
        if (isSameConn(conn, t0)) phase.value = 'idle';
      }
    }

    // Generic path (CAL-ALL S5, G1, G2, S8): stop (no 02 02), post-stop matrix read on Finish, profile follow, perf.load(true).
    const wasNew = save ? new Set(device.keys.filter((k) => frame.value.status[k.id] === 2).map((k) => k.id)) : null;
    let mapFrameAtIdle = false;
    try {
      try {
        await device.withTransport(async (t) => {
          if (t !== t0) throw new Error(tr('error.notConnected'));
          await t.stopCalibration();
          noteStopAnswered(conn, t0, flagKey, true);
        });
      } catch (err) {
        if (!isSameConn(conn, t0)) return false;
        error.value = readErrorText(err);
        errorFrom.value = 'session';
        if (t0.calibrationLocked) stopFailed.value = true;
        return false;
      }
      if (!isSameConn(conn, t0)) return true;

      if (save) {
        try {
          const post = await device.withTransport((t) => {
            if (t !== t0) throw new Error(tr('error.notConnected'));
            return readFrame(t, false);
          });
          if (!isSameConn(conn, t0)) return true;
          const saved = device.keys
            .filter((k) => wasNew!.has(k.id) && (post.status[k.id] ?? 0) !== 0)
            .map((k) => k.id);
          lastSaved.value = saved;
          if (saved.length) perf.clearRecal(saved);
          frame.value = { ...post, status: post.status.map((s) => (s === 2 ? 1 : s)) };
        } catch (err) {
          if (!isSameConn(conn, t0)) return true;
          if (!tailError.value) tailError.value = tr('calibration.loadFailed', { error: readErrorText(err) });
          lastSaved.value = null;
          mapFrameAtIdle = true;
        }
      } else {
        lastSaved.value = null;
        mapFrameAtIdle = true;
      }

      await settleGeneric(conn, t0);
      return true;
    } finally {
      if (isSameConn(conn, t0)) {
        if (mapFrameAtIdle) settleStatus();
        phase.value = 'idle';
      }
    }
  }

  /** "Try again" after a stop that got no answer (CAL-ALL S6 / G2, R5). */
  async function retryStop(): Promise<boolean> {
    if (!stopFailed.value && !device.calibrationLocked()) return true;
    if (phase.value !== 'idle') return false;
    const conn = device.connection;
    const t0 = device.transport;
    if (!device.connected || !t0) return false;
    const isGeneric = device.support === 'generic';
    const flagKey = currentFlagKey();
    if (isGeneric) {
      phase.value = 'finishing';
      tailError.value = null;
    }
    let mapFrameAtIdle = false;
    try {
      const ok = t0.calibrationLocked
        ? await tryStopFor(conn, t0, flagKey, isGeneric)
        : (noteStopAnswered(conn, t0, flagKey, isGeneric), true);
      if (!isSameConn(conn, t0)) return ok;
      if (!ok) return false;
      error.value = null;
      errorFrom.value = null;
      if (isGeneric) {
        mapFrameAtIdle = true;
        await settleGeneric(conn, t0);
      } else {
        settleStatus();
        if (perf.loadedProfile !== null) void perf.load(true);
      }
      return true;
    } finally {
      if (isGeneric && isSameConn(conn, t0)) {
        if (mapFrameAtIdle) settleStatus();
        phase.value = 'idle';
      }
    }
  }

  /** "Try again" wherever it is pressed: the stop left over from connect, or the one a session lost. Shows the success text. */
  async function retryOwedStop(): Promise<boolean> {
    if (device.staleCalibration) return device.retryLeftCalibration(); // shows its own message
    const ok = await retryStop();
    if (ok) useToast().show(tr('calibration.leftStoppedRetry'), 'success');
    return ok;
  }

  /** The keyboard is still calibrating with no session left: say so, always with "Try again" (it may replace a toast that has it). */
  function showStopOwed(): void {
    trackStopToast(useToast().show(tr('calibration.leftStopFailed'), 'warn', 20000, {
      label: tr('calibration.leftRetry'),
      run: () => { void retryOwedStop().then((ok) => { if (!ok && stopOwed.value) showStopOwed(); }); },
    }));
  }

  /** Stop calibration and save (AE64: 02 06 01 + commit group 1; generic: 02 06 01 + post-stop read + tail). */
  function finish(): Promise<boolean> {
    return end(true);
  }

  /** Stop calibration without committing. Also used when the page unmounts mid-session. */
  function cancel(): Promise<boolean> {
    return end(false);
  }

  return {
    phase, frame, error, errorFrom, loaded, stopFailed, stopOwed, holdsWindow, onCloseBlocked, onPageHide, newCount, calibratedCount, uncalibratedCount, refresh, start, finish, cancel,
    peakRoute, lastSaved, hasSession, isNew, rangeUm, trustPeaks, peakTrusted, pressedIds, shallowIds, waitIds, sessionNewCount,
    startRefusal, total, tailError, retryStop, retryOwedStop, showStopOwed, runStopWithTail, noteStopAnswered, trackStopToast,
  };
});
