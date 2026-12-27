// CAL-ALL review fixes R1–R7 (base 3a2f458): end-of-session UI stability, refused start,
// post-stop tailError & toast, lost-stop focus/toast/text/R4d, pagehide & lock-off retryStop,
// empty lastSaved (R6), and live.start() waiting through finishing (R7).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Pinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { RouterView, createMemoryHistory, createRouter } from 'vue-router';
import type { Router } from 'vue-router';
import CalibrationView from '../src/components/calibration/CalibrationView.vue';
import TestTab from '../src/components/live/TestTab.vue';
import Toast from '../src/components/ui/Toast.vue';
import GamepadPage from '../src/pages/GamepadPage.vue';
import ProfilesPage from '../src/pages/ProfilesPage.vue';
import { useToast } from '../src/components/ui/toast';
import { useAppSettings } from '../src/data/appSettings';
import { calibrationFlagKey, readCalibrationFlag, writeCalibrationFlag } from '../src/data/calibrationFlag';
import { setLocale } from '../src/i18n/locale';
import { t, vi as viDict } from '../src/i18n/vi';
import { en as enDict } from '../src/i18n/en';
import { zh as zhDict } from '../src/i18n/zh';
import {
  GenericMockTransport, MockTransport, WriteNotAllowedError, createGenericMock,
} from '../src/protocol';
import type { GenericMockName, GenericMockQuirks } from '../src/protocol/mockGeneric';
import { installPerfTabGuard, routes } from '../src/router';
import { useCalibrationStore } from '../src/stores/calibration';
import { useDeviceStore } from '../src/stores/device';
import { useGamepadStore } from '../src/stores/gamepad';
import { useLiveStore } from '../src/stores/live';
import { useMkbwStore } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { useSyncStore } from '../src/stores/sync';
import { useUpdateStore } from '../src/update';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import type { Mut } from './helpers/boardStandard';

vi.setConfig({ testTimeout: 30_000 });

// Disable demoPress keyboard listeners so simulated presses go strictly through simulatePress.
vi.mock('../src/components/live/demoPress', async (orig) => ({ ...(await orig<object>()), attachDemoPress: () => () => {} }));

type HandleFn = (req: number[]) => Uint8Array | null;
type ExchangeFn = (frame: Uint8Array, timeoutMs?: number) => Promise<Uint8Array>;

const mockProto = GenericMockTransport.prototype as unknown as {
  handleGeneric: HandleFn;
  exchange: ExchangeFn;
};
const originalHandleGeneric = mockProto.handleGeneric;
const originalExchange = mockProto.exchange;

let pinia: Pinia;
const mounted: VueWrapper[] = [];
let restorePoll: (() => void) | null = null;
let activeMut: Mut | null = null;

function patchMock(): void {
  mockProto.handleGeneric = function (this: unknown, req: number[]): Uint8Array | null {
    const res = originalHandleGeneric.call(this as never, req);
    return activeMut ? activeMut(req, res) : res;
  };
  mockProto.exchange = function (this: unknown, frame: Uint8Array, _timeoutMs?: number): Promise<Uint8Array> {
    return originalExchange.call(this as never, frame, 0);
  };
}

function unpatchMock(): void {
  mockProto.handleGeneric = originalHandleGeneric;
  mockProto.exchange = originalExchange;
}

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function makeRouter(): Router {
  const r = createRouter({ history: createMemoryHistory(), routes });
  installPerfTabGuard(r);
  return r;
}

const toasts = () => useToast().items.value.map((x) => ({ id: x.id, text: x.text, kind: x.kind, action: x.action }));
function clearToasts(): void {
  const toast = useToast();
  for (const x of [...toast.items.value]) toast.dismiss(x.id);
}

const until = async (cond: () => boolean, ms = 5000, label?: string) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`until() timeout${label ? `: ${label}` : ''}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

const bodyButton = (label: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent?.trim() === label).pop();
const actionButton = (w: VueWrapper, label: string) =>
  w.findAll('.ses__top .actions button').find((b) => b.text() === label);

async function connectGeneric(name: GenericMockName = 'g60', quirks?: GenericMockQuirks) {
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await device.connectGenericMock(name, { latencyMs: 0, quirks });
  await waitForAutoWrites(mkbw);
  const mock = device.transport as GenericMockTransport;
  return {
    device,
    mkbw,
    mock,
    cal: useCalibrationStore(),
    perf: usePerformanceStore(),
    sync: useSyncStore(),
    live: useLiveStore(),
  };
}

async function connectUncalibrated(name: 'g60' | 'g75' = 'g60', nextQuirks: GenericMockQuirks = {}) {
  const seed = createGenericMock(name, { latencyMs: 0, quirks: { calResets: true } });
  await seed.getDeviceInfo();
  await seed.getProtocolVersion();
  seed.setSupport('generic');
  seed.grantGenericWrites(['perf']);
  await seed.startCalibration();
  await seed.stopCalibration();
  const mock = seed.reconnect({ latencyMs: 0, quirks: nextQuirks });

  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await (device as unknown as { adoptFromFirmware(t: GenericMockTransport, isDemo: boolean): Promise<void> }).adoptFromFirmware(mock, true);
  await waitForAutoWrites(mkbw);
  return {
    device,
    mkbw,
    mock,
    cal: useCalibrationStore(),
    perf: usePerformanceStore(),
    sync: useSyncStore(),
    live: useLiveStore(),
  };
}

async function mountCalView(router?: Router) {
  const r = router ?? makeRouter();
  await r.push('/performance?tab=calibration');
  await r.isReady();
  const w = mount(CalibrationView, { global: { plugins: [r, pinia] }, attachTo: document.body });
  mounted.push(w);
  const cal = useCalibrationStore();
  await until(() => cal.loaded, 5000, 'cal.loaded');
  await flushPromises();
  return { w, router: r, cal };
}

async function startViaUi(w: VueWrapper) {
  await actionButton(w, t('calibration.start'))!.trigger('click');
  await flushPromises();
  bodyButton(t('calibration.start'))!.click();
  const cal = useCalibrationStore();
  await until(() => cal.phase === 'running', 5000, 'cal running');
  await flushPromises();
}

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  localStorage.clear();
  sessionStorage.clear();
  setLocale('vi');
  clearToasts();
  installLocks();
  restorePoll = pauseProfilePoll();
  patchMock();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: (e: unknown[]) => void) {}
    observe() { this.cb([{ contentRect: { width: 1000 } }]); }
    unobserve() {}
    disconnect() {}
  });
});

afterEach(async () => {
  activeMut = null;
  while (mounted.length) mounted.pop()!.unmount();
  useLiveStore().stop();
  await useDeviceStore().disconnect({ flush: false }).catch(() => undefined);
  await flushPromises();
  unpatchMock();
  restorePoll?.();
  restorePoll = null;
  removeLocks();
  clearToasts();
  document.body.innerHTML = '';
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ================================================================== R1

describe('R1: while finishing runs, result stays stable and status line says calibration.ending', () => {
  it('R1a (Finish): lastSaved keeps green keys, count and okline during settleGeneric tail; status line is calibration.ending in vi/en/zh', async () => {
    expect(viDict['calibration.ending']).toBe('Đang kết thúc hiệu chuẩn…');
    expect(enDict['calibration.ending']).toBe('Ending calibration…');
    expect(zhDict['calibration.ending']).toBe('正在结束校准…');

    const { device, mock, cal } = await connectGeneric('g60');
    const { w } = await mountCalView();
    await startViaUi(w);

    const k0 = device.keys[0];
    const k1 = device.keys[1];
    mock.simulatePress(k0.id, 3.5);
    mock.simulatePress(k1.id, 3.5);
    await until(() => cal.frame.status[k0.id] === 2 && cal.frame.status[k1.id] === 2);
    mock.simulatePress(k0.id, 0);
    mock.simulatePress(k1.id, 0);
    await until(() => cal.frame.route[k0.id] === 0 && cal.frame.route[k1.id] === 0);

    // Pause settleGeneric at 02 03 01 (right AFTER post-stop 04 03 sets lastSaved and maps frame 2 -> 1).
    let releaseTail!: () => void;
    const origGetProfile = mock.getActiveProfile.bind(mock);
    vi.spyOn(mock, 'getActiveProfile').mockImplementationOnce(async () => {
      await new Promise<void>((r) => { releaseTail = r; });
      return origGetProfile();
    });

    await actionButton(w, t('calibration.finish'))!.trigger('click');
    await until(() => typeof releaseTail === 'function' && cal.lastSaved !== null);
    await flushPromises();

    // Still finishing, post-stop read already mapped frame.status back to 1.
    expect(cal.phase).toBe('finishing');
    expect(cal.frame.status[k0.id]).toBe(1);
    expect(cal.lastSaved).toEqual([k0.id, k1.id]);
    expect(cal.isNew(k0.id)).toBe(true);
    expect(cal.isNew(k1.id)).toBe(true);
    expect(cal.sessionNewCount).toBe(2);
    expect(cal.waitIds).toEqual([]);
    expect(cal.shallowIds).toEqual([]);

    // Page: ending status line (not running), green keys stay green, fresh count stays 2, no waitConfirm column.
    expect(w.find('.running').text()).toBe(t('calibration.ending'));
    expect(w.find('.running').text()).not.toBe(t('calibration.running'));
    expect(w.findAll('.cs dd')[1].text()).toBe('2');
    expect(w.find(`[data-key="${k0.id}"] .cap`).attributes('style')).toContain('--led: var(--ok)');
    expect(w.find(`[data-key="${k1.id}"] .cap`).attributes('style')).toContain('--led: var(--ok)');
    expect(w.find('.okline--wait').exists()).toBe(false);
    expect(w.find('.okline').text()).toBe(t('calibration.allDeep'));
    expect(w.find('.ses__stats .sub').text()).toBe(t('calibration.progressSession', { n: 2, total: device.keys.length }));

    releaseTail();
    await until(() => cal.phase === 'idle');
    await flushPromises();
    expect(w.find('.result__t').text()).toBe(t('calibration.result', { n: 2 }));
    expect(toasts().some((x) => x.kind === 'success' && x.text === t('calibration.saved'))).toBe(true);
  });

  it('R1b (Cancel): no 2 -> 1 drop during finishing, status line is calibration.ending, no key-press ask', async () => {
    const { device, mock, cal } = await connectGeneric('g60');
    const { w } = await mountCalView();
    await startViaUi(w);

    const k0 = device.keys[0];
    const k1 = device.keys[1];
    mock.simulatePress(k0.id, 3.5);
    await until(() => cal.frame.status[k0.id] === 2);
    mock.simulatePress(k0.id, 0);
    // Shallow press on k1 so attention chips are visible during running.
    mock.simulatePress(k1.id, 2.0);
    await until(() => cal.frame.route[k1.id] === 2000);
    mock.simulatePress(k1.id, 0);
    await until(() => cal.frame.route[k1.id] === 0 && cal.shallowIds.includes(k1.id));

    let releaseTail!: () => void;
    const origGetProfile = mock.getActiveProfile.bind(mock);
    vi.spyOn(mock, 'getActiveProfile').mockImplementationOnce(async () => {
      await new Promise<void>((r) => { releaseTail = r; });
      return origGetProfile();
    });

    await actionButton(w, t('calibration.cancel'))!.trigger('click');
    await until(() => typeof releaseTail === 'function');
    await flushPromises();

    expect(cal.phase).toBe('finishing');
    // 2 -> 1 has NOT happened yet while finishing, so fresh count and green key do not jump to 0/blue.
    expect(cal.frame.status[k0.id]).toBe(2);
    expect(cal.sessionNewCount).toBe(1);
    expect(w.find('.running').text()).toBe(t('calibration.ending'));
    expect(w.findAll('.cs dd')[1].text()).toBe('1');
    expect(w.find(`[data-key="${k0.id}"] .cap`).attributes('style')).toContain('--led: var(--ok)');
    expect(w.find('.attn__hint').exists()).toBe(false);
    expect(w.text()).not.toContain(t('calibration.attentionHint'));
    expect(w.text()).not.toContain(t('calibration.waitConfirm', { n: 1 }));

    releaseTail();
    await until(() => cal.phase === 'idle');
    await flushPromises();
    expect(cal.frame.status[k0.id]).toBe(1);
    expect(cal.lastSaved).toBeNull();
    expect(cal.sessionNewCount).toBe(0);
  });
});

// ================================================================== R2

describe('R2: refused start (02 06 00 never sent) shows reason toast only, no failed/stopped, no lingering note', () => {
  it('R2a (generic): busy starts while confirm dialog is open -> reason-only toast, no alert note that outlives refusal', async () => {
    const { mkbw, mock, cal } = await connectGeneric('g60');
    const { w } = await mountCalView();

    await actionButton(w, t('calibration.start'))!.trigger('click');
    await flushPromises();

    // Something begins while the confirm dialog is open.
    const releaseSwitch = mkbw.beginSwitchOp()!;
    expect(cal.startRefusal).toBe(t('mkbw.refusal.switching'));
    const from = mock.frameLog.length;

    bodyButton(t('calibration.start'))!.click();
    await flushPromises();

    expect(mock.frameLog.slice(from).some((f) => f.req[0] === 0x02 && f.req[1] === 0x06)).toBe(false);
    expect(cal.phase).toBe('idle');
    expect(cal.errorFrom).toBe('refused');
    expect(cal.error).toBe(t('mkbw.refusal.switching'));

    const errToasts = toasts().filter((x) => x.kind === 'error');
    expect(errToasts).toHaveLength(1);
    expect(errToasts[0].text).toBe(t('mkbw.refusal.switching'));
    expect(errToasts[0].text).not.toContain(t('calibration.failed', { error: '' }).trim());
    expect(errToasts[0].text).not.toContain(t('calibration.stoppedNotSaved'));
    expect(w.find('.ses__notes .alert').exists()).toBe(false);

    // Once the refusal clears, nothing lingers on the page.
    releaseSwitch();
    await nextTick();
    expect(cal.startRefusal).toBeNull();
    expect(w.find('.ses__notes .alert').exists()).toBe(false);
    expect(w.find('[data-testid="cal-start-refusal"]').exists()).toBe(false);
  });

  it('R2b (AE64): failed pre-start flush and transport refusal set errorFrom="refused", toast = reason only, no note', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    const { w, cal } = await mountCalView();

    // 1. Failed flush before 02 06 00
    vi.spyOn(useSyncStore(), 'flush').mockRejectedValueOnce(new Error('flush failed'));
    const stopSpy = vi.spyOn(mock, 'stopCalibration');
    await actionButton(w, t('calibration.start'))!.trigger('click');
    await flushPromises();
    bodyButton(t('calibration.start'))!.click();
    await flushPromises();

    expect(cal.phase).toBe('idle');
    expect(cal.errorFrom).toBe('refused');
    expect(cal.error).toBe('flush failed');
    expect(stopSpy).not.toHaveBeenCalled();
    expect(toasts().map((x) => x.text)).toEqual(['flush failed']);
    expect(w.find('.ses__notes .alert').exists()).toBe(false);

    // 2. Transport refusal (WriteNotAllowedError)
    clearToasts();
    vi.spyOn(mock, 'startCalibration').mockRejectedValueOnce(new WriteNotAllowedError());
    await actionButton(w, t('calibration.start'))!.trigger('click');
    await flushPromises();
    bodyButton(t('calibration.start'))!.click();
    await flushPromises();

    expect(cal.phase).toBe('idle');
    expect(cal.errorFrom).toBe('refused');
    expect(cal.stopFailed).toBe(false);
    expect(stopSpy).not.toHaveBeenCalled();
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0].text).toBe(cal.error);
    expect(toasts()[0].text).not.toContain(t('calibration.failed', { error: '' }).trim());
    expect(w.find('.ses__notes .alert').exists()).toBe(false);
  });
});

// ================================================================== R3

describe('R3: Finish succeeds, post-stop read fails -> warn toast, focus Start, finished tailError', () => {
  it('R3a: dropped 04 03 after answered stop -> calibration.loadFailed tailError, warn toast, focus on Start', async () => {
    const { device, mock, cal } = await connectGeneric('g60');
    const { w } = await mountCalView();
    await startViaUi(w);

    const k0 = device.keys[0];
    mock.simulatePress(k0.id, 3.5);
    await until(() => cal.frame.status[k0.id] === 2);
    mock.simulatePress(k0.id, 0);
    await until(() => cal.frame.route[k0.id] === 0);

    // Drop every 04 03 after the answered 02 06 01 (post-stop matrix read fails).
    let stopped = false;
    activeMut = (req, res) => {
      if (req[0] === 0x02 && req[1] === 0x06 && req[2] === 0x01) {
        stopped = true;
        return res;
      }
      if (stopped && req[0] === 0x04 && req[1] === 0x03) return null;
      return res;
    };

    clearToasts();
    await actionButton(w, t('calibration.finish'))!.trigger('click');
    await until(() => cal.phase === 'idle');
    await flushPromises();
    await nextTick();

    const expectedTail = t('calibration.loadFailed', { error: t('mkbw.readWhy.timeout') });
    expect(cal.stopFailed).toBe(false);
    expect(cal.lastSaved).toBeNull();
    expect(cal.tailError).toBe(expectedTail);
    expect(w.find('[data-testid="cal-tail-error"]').text()).toBe(expectedTail);
    expect(w.find('[data-testid="cal-tail-error"]').text()).not.toContain(t('perf.loadFailed'));

    const warn = toasts().find((x) => x.kind === 'warn');
    expect(warn?.text).toBe(`${t('calibration.stoppedNotSaved')} ${expectedTail}`);
    expect(document.activeElement?.textContent?.trim()).toBe(t('calibration.start'));
  });

  it('R3b: profile read failure uses reason alone and wins over later perf.load failure; perf.load failure alone uses perf.loadFailed + reason', async () => {
    const { device, mock, cal, perf } = await connectGeneric('g60');
    const k0 = device.keys[0];

    // 1. Both 02 03 01 and 04 01 fail -> profile read fails first -> reason alone wins.
    await cal.start();
    mock.simulatePress(k0.id, 3.5);
    await until(() => cal.frame.status[k0.id] === 2);
    let stopped = false;
    activeMut = (req, res) => {
      if (req[0] === 0x02 && req[1] === 0x06 && req[2] === 0x01) { stopped = true; return res; }
      if (stopped && ((req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x01) || (req[0] === 0x04 && req[1] === 0x01))) return null;
      return res;
    };
    expect(await cal.finish()).toBe(true);
    expect(cal.tailError).toBe(t('mkbw.readWhy.timeout'));

    // 2. Only 04 01 fails -> perf.loadFailed + perf.loadError, printed verbatim on the page.
    activeMut = null;
    await cal.start();
    stopped = false;
    activeMut = (req, res) => {
      if (req[0] === 0x02 && req[1] === 0x06 && req[2] === 0x01) { stopped = true; return res; }
      if (stopped && req[0] === 0x04 && req[1] === 0x01) return null;
      return res;
    };
    expect(await cal.cancel()).toBe(true);
    expect(perf.loadError).not.toBeNull();
    expect(cal.tailError).toBe(`${t('perf.loadFailed')} ${perf.loadError}`);
  });
});

// ================================================================== R4

describe('R4: lost stop focus (R4a), toast dismiss (R4b), stopFailed text (R4c), and four R4d texts', () => {
  it('R4c: calibration.stopFailed names both retry button and replug in vi, en and zh', () => {
    for (const [loc, dict] of [['vi', viDict], ['en', enDict], ['zh', zhDict]] as const) {
      expect(dict['calibration.stopFailed'], `${loc} names leftRetry`).toContain(dict['calibration.leftRetry']);
    }
    expect(viDict['calibration.stopFailed']).toBe('Chưa dừng được hiệu chuẩn. Bấm “Thử dừng lại”, hoặc rút cáp rồi cắm lại.');
    expect(enDict['calibration.stopFailed']).toBe('Calibration could not be stopped. Click “Try stopping again”, or unplug the cable and plug it back in.');
    expect(zhDict['calibration.stopFailed']).toBe('无法停止校准。请点击「重试停止」，或拔下键盘重新插入。');
  });

  it('R4a & R4b (page Finish & Cancel): lost stop focuses Try again; successful retry dismisses error toast and focuses Start', async () => {
    const { device, mock, cal } = await connectGeneric('g60', { calTimeout: 'stop' });
    const { w } = await mountCalView();
    const k0 = device.keys[0];

    // Finish with lost stop
    await startViaUi(w);
    mock.simulatePress(k0.id, 3.5);
    await until(() => cal.frame.status[k0.id] === 2);
    mock.simulatePress(k0.id, 0);
    await until(() => cal.frame.route[k0.id] === 0);

    clearToasts();
    await actionButton(w, t('calibration.finish'))!.trigger('click');
    await until(() => cal.phase === 'idle');
    await flushPromises();
    await nextTick();

    expect(cal.stopFailed).toBe(true);
    expect(cal.stopOwed).toBe(true);
    expect(toasts().some((x) => x.kind === 'error' && x.text.includes(t('calibration.stopFailed')))).toBe(true);
    // R4a: focus lands on "Try again", not body or disabled Start.
    const retryBtn = w.find('[data-testid="cal-retry-stop"]');
    expect(document.activeElement).toBe(retryBtn.element);

    // Retry succeeds -> R4b old error toast is dismissed, only success toast remains; R4a focus moves to Start.
    await retryBtn.trigger('click');
    await until(() => cal.phase === 'idle' && !cal.stopFailed);
    await flushPromises();
    await nextTick();

    expect(toasts().some((x) => x.kind === 'error')).toBe(false);
    expect(toasts().map((x) => [x.kind, x.text])).toEqual([['success', t('calibration.leftStoppedRetry')]]);
    expect(document.activeElement?.textContent?.trim()).toBe(t('calibration.start'));
    expect((document.activeElement as HTMLButtonElement).disabled).toBe(false);

    // Cancel with lost stop (simulate stop timeout once)
    await startViaUi(w);
    vi.spyOn(mock, 'stopCalibration').mockRejectedValueOnce(new Error('timeout'));
    clearToasts();
    await actionButton(w, t('calibration.cancel'))!.trigger('click');
    await until(() => cal.phase === 'idle');
    await flushPromises();
    await nextTick();

    expect(cal.stopFailed).toBe(true);
    expect(toasts().some((x) => x.kind === 'error' && x.text.includes(t('calibration.stopFailed')))).toBe(true);
    const retryAfterCancel = w.find('[data-testid="cal-retry-stop"]');
    expect(document.activeElement).toBe(retryAfterCancel.element);

    await retryAfterCancel.trigger('click');
    await until(() => cal.phase === 'idle' && !cal.stopFailed);
    await flushPromises();
    await nextTick();
    expect(toasts().some((x) => x.kind === 'error')).toBe(false);
    expect(toasts().map((x) => [x.kind, x.text])).toEqual([['success', t('calibration.leftStoppedRetry')]]);
    expect(document.activeElement?.textContent?.trim()).toBe(t('calibration.start'));
  });

  it('R4b (W-12 connect toast): successful retry dismisses the 20 s connect error toast', async () => {
    const seed = createGenericMock('g60', { latencyMs: 0 });
    const info = await seed.getDeviceInfo();
    await seed.getProtocolVersion();
    seed.setSupport('generic');
    seed.grantGenericWrites(['perf']);
    await seed.startCalibration();
    writeCalibrationFlag(calibrationFlagKey('generic', info, seed.identity)!);

    const mock = seed.reconnect({ latencyMs: 0, quirks: { calTimeout: 'stop' } });
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await (device as unknown as { adoptFromFirmware(t: GenericMockTransport, isDemo: boolean): Promise<void> }).adoptFromFirmware(mock, true);
    await waitForAutoWrites(mkbw);

    expect(device.staleCalibration).toBe(true);
    expect(toasts().some((x) => x.kind === 'error' && x.text === t('calibration.leftStopFailed'))).toBe(true);

    expect(await device.retryLeftCalibration()).toBe(true);
    expect(device.staleCalibration).toBe(false);
    expect(toasts().some((x) => x.kind === 'error')).toBe(false);
    expect(toasts().map((x) => [x.kind, x.text])).toEqual([['success', t('calibration.leftStoppedRetry')]]);
  });

  it('R4d: all four texts show calibration.leftStopFailed while stopOwed, and keep their session texts while running', async () => {
    const { device, cal } = await connectGeneric('g60', { calTimeout: 'stop' });
    await cal.start();
    expect(await cal.cancel()).toBe(false);
    expect(cal.stopFailed).toBe(true);
    expect(cal.stopOwed).toBe(true);

    const owed = t('calibration.leftStopFailed');

    // 1. PerformancePage (ptab.locked: lock bar + disabled tab hint + refused tab switch toast)
    const router = makeRouter();
    await router.push('/performance?tab=calibration');
    await router.isReady();
    const perfW = mount(RouterView, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(perfW);
    await flushPromises();
    expect(perfW.find('.ph__lock').text()).toBe(owed);
    expect(perfW.find('[role="tab"][data-id="travel"]').attributes('title')).toBe(owed);
    clearToasts();
    await router.push('/performance?tab=travel');
    await flushPromises();
    expect(router.currentRoute.value.query.tab).toBe('calibration');
    expect(toasts().map((x) => [x.kind, x.text])).toEqual([['warn', owed]]);

    // 2. ProfilesPage (pf.locked)
    const profW = mount(ProfilesPage, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(profW);
    await flushPromises();
    expect(profW.find('.pfs__lock').text()).toBe(owed);

    // 3. appSettings (appcfg.busyCal)
    const app = useAppSettings();
    expect(app.busyReason.value).toBe(owed);
    expect(app.busyNow()).toBe(owed);

    // 4. update store: its own text stays true here (update.busyCalibration)
    const update = useUpdateStore();
    update.availableInfo = { version: '99.0.0', builtAt: '' };
    expect(update.busyReason).toBe(t('update.busyCalibration'));
    await update.apply();
    expect(update.error).toBe(t('update.busyCalibration'));

    // 5. calibration.closeBlocked
    clearToasts();
    cal.onCloseBlocked();
    expect(toasts().map((x) => [x.kind, x.text])).toEqual([['warn', owed]]);

    // Session running: all four keep their original session texts.
    cal.phase = 'running';
    await nextTick();
    expect(cal.stopOwed).toBe(false);
    expect(perfW.find('.ph__lock').text()).toBe(t('ptab.locked'));
    expect(perfW.find('[role="tab"][data-id="travel"]').attributes('title')).toBe(t('ptab.locked'));
    clearToasts();
    await router.push('/performance?tab=travel');
    await flushPromises();
    expect(toasts().map((x) => [x.kind, x.text])).toEqual([['warn', t('ptab.locked')]]);
    expect(profW.find('.pfs__lock').text()).toBe(t('pf.locked'));
    expect(app.busyNow()).toBe(t('appcfg.busyCal'));
    expect(update.busyReason).toBe(t('update.busyCalibration'));
    clearToasts();
    cal.onCloseBlocked();
    expect(toasts().map((x) => [x.kind, x.text])).toEqual([['warn', t('calibration.closeBlocked', { finish: t('calibration.finish'), cancel: t('calibration.cancel') })]]);

    cal.phase = 'idle';
    // Everything else that refuses while the stop is owed: the short text, which never replaces the toast with "Try again".
    clearToasts();
    cal.onCloseBlocked();
    expect(device.calibratingText()).toBe(t('calibration.leftStopFailedShort'));
    useToast().show(device.calibratingText(), 'warn');
    const withRetry = toasts().find((x) => x.text === owed);
    expect(withRetry?.action?.label).toBe(t('calibration.leftRetry'));
    withRetry!.action!.run();
    await until(() => cal.phase === 'idle' && !device.calibrationLocked());
    expect(cal.stopOwed).toBe(false);
    expect(device.calibratingText()).toBe(t('device.calibrating'));
    await until(() => toasts().some((x) => x.text === t('calibration.leftStoppedRetry')));
    expect(toasts().some((x) => x.text === owed)).toBe(false);
  });
});

// ================================================================== R5

describe('R5: pagehide after lost stop clears stopFailed and runs tail; retryStop with lock off sends no stop', () => {
  it('R5a: pagehide after lost stop (answered) clears stopFailed, runs generic tail, leaves Start usable and next edit lands cleanly', async () => {
    const { device, mkbw, mock, cal, perf, sync } = await connectUncalibrated('g60', { calTimeout: 'stop' });
    await perf.load(true);
    const k0 = device.keys[0];
    expect(perf.values[k0.id]?.calibrate).toBe(0);

    await cal.start();
    mock.simulatePress(k0.id, 3.5);
    await until(() => cal.frame.status[k0.id] === 2);

    // First stop drops -> idle with stopFailed + lock on.
    expect(await cal.finish()).toBe(false);
    expect([cal.phase, cal.stopFailed, device.calibrationLocked()]).toEqual(['idle', true, true]);

    // Pagehide fires while idle with lock on, and the page survives!
    cal.onPageHide();
    await until(() => cal.phase === 'idle' && !device.calibrationLocked());

    expect(cal.stopFailed).toBe(false);
    expect(device.staleCalibration).toBe(false);
    expect(cal.stopOwed).toBe(false);
    expect(cal.startRefusal).toBeNull();
    expect(readCalibrationFlag()).toBeNull();
    // Tail ran (perf.load(true) picked up calibrate = 1).
    expect(perf.values[k0.id]?.calibrate).toBe(1);

    // Next edit lands with NO session stop (04 01 facts were refreshed by the tail).
    expect(perf.apply([k0.id], () => ({ normalPress: 1.5 }), 'after-pagehide')).toBe(1);
    await sync.flush();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.boardStop).toBeNull();
    expect((await mock.getPerformance(k0)).normalPress).toBeCloseTo(1.5, 2);

    // Start is usable again.
    await cal.start();
    expect(cal.phase).toBe('running');
    expect(await cal.cancel()).toBe(true);
  });

  it('R5c: pagehide after W-12 lost stop at connect clears staleCalibration, dismisses connect toast, and runs tail', async () => {
    const seed = createGenericMock('g60', { latencyMs: 0 });
    const info = await seed.getDeviceInfo();
    await seed.getProtocolVersion();
    seed.setSupport('generic');
    seed.grantGenericWrites(['perf']);
    await seed.startCalibration();
    writeCalibrationFlag(calibrationFlagKey('generic', info, seed.identity)!);

    const mock = seed.reconnect({ latencyMs: 0, quirks: { calTimeout: 'stop' } });
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await (device as unknown as { adoptFromFirmware(t: GenericMockTransport, isDemo: boolean): Promise<void> }).adoptFromFirmware(mock, true);
    await waitForAutoWrites(mkbw);

    const cal = useCalibrationStore();
    const perf = usePerformanceStore();
    const sync = useSyncStore();
    expect(device.staleCalibration).toBe(true);
    expect(cal.stopOwed).toBe(true);
    expect(toasts().some((x) => x.kind === 'error' && x.text === t('calibration.leftStopFailed'))).toBe(true);

    cal.onPageHide();
    await until(() => cal.phase === 'idle' && !device.calibrationLocked());

    expect(device.staleCalibration).toBe(false);
    expect(cal.stopFailed).toBe(false);
    expect(cal.stopOwed).toBe(false);
    expect(readCalibrationFlag()).toBeNull();
    expect(toasts().some((x) => x.kind === 'error')).toBe(false);
    expect(perf.loadedProfile).toBe(device.activeProfile);

    const k0 = device.keys[0];
    expect(perf.apply([k0.id], () => ({ normalPress: 1.5 }), 'after-w12-pagehide')).toBe(1);
    await sync.flush();
    expect([mkbw.sessionStop, mkbw.boardStop]).toEqual([null, null]);
  });

  it('R5b: retryStop() with lock already off sends no 02 06 01, clears stopFailed, and runs generic tail', async () => {
    const { device, mock, cal, perf } = await connectGeneric('g60');
    cal.stopFailed = true;
    expect(device.calibrationLocked()).toBe(false);

    const from = mock.frameLog.length;
    expect(await cal.retryStop()).toBe(true);

    const out = mock.frameLog.slice(from).map((f) => f.req);
    expect(out.some((f) => f[0] === 0x02 && f[1] === 0x06 && f[2] === 0x01)).toBe(false);
    expect(out.some((f) => f[0] === 0x02 && f[1] === 0x03 && f[2] === 0x01)).toBe(true);
    expect(out.some((f) => f[0] === 0x04 && f[1] === 0x01)).toBe(true);
    expect(cal.stopFailed).toBe(false);
    expect(cal.stopOwed).toBe(false);
    expect(cal.phase).toBe('idle');
    expect(perf.loadedProfile).toBe(device.activeProfile);
  });
});

// ================================================================== R6

describe('R6: lastSaved.length === 0 shows neutral calibration.stoppedNotSaved, no green row, no calibration.saved', () => {
  it('R6a (generic calNeverNew): neutral info toast and card line, no .result green row, focus on Start', async () => {
    const { device, mock, cal } = await connectGeneric('g60', { calNeverNew: true });
    const { w } = await mountCalView();
    await startViaUi(w);

    const k0 = device.keys[0];
    mock.simulatePress(k0.id, 3.5);
    await until(() => cal.peakRoute[k0.id] >= 3150);
    mock.simulatePress(k0.id, 0);
    await until(() => cal.frame.route[k0.id] === 0);
    expect(cal.newCount).toBe(0);

    clearToasts();
    await actionButton(w, t('calibration.finish'))!.trigger('click');
    await flushPromises();
    bodyButton(t('calibration.saveAnyway'))!.click();
    await until(() => cal.phase === 'idle');
    await flushPromises();
    await nextTick();

    expect(cal.lastSaved).toEqual([]);
    expect(w.find('.result').exists()).toBe(false);
    expect(w.find('.done').exists()).toBe(false);
    expect(w.find('.ses__state .stopped').text()).toBe(t('calibration.stoppedNotSaved'));
    expect(w.text()).not.toContain(t('calibration.result', { n: 0 }));
    expect(toasts().map((x) => [x.kind, x.text])).toEqual([['info', t('calibration.stoppedNotSaved')]]);
    expect(toasts().some((x) => x.text === t('calibration.saved'))).toBe(false);
    expect(document.activeElement?.textContent?.trim()).toBe(t('calibration.start'));
  });

  it('R6b (AE64): Finish anyway with nothing pressed shows neutral calibration.stoppedNotSaved and no green row (frames unchanged)', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    const { w, cal } = await mountCalView();
    await startViaUi(w);

    const out: string[] = [];
    const off = mock.onPacketRaw((dir, bytes) => {
      if (dir === 'out') out.push(Array.from(bytes.slice(0, 3), (b) => b.toString(16).padStart(2, '0')).join(' '));
    });
    clearToasts();
    await actionButton(w, t('calibration.finish'))!.trigger('click');
    await flushPromises();
    bodyButton(t('calibration.saveAnyway'))!.click();
    await until(() => cal.phase === 'idle');
    await flushPromises();
    await nextTick();
    off();

    expect(cal.lastSaved).toEqual([]);
    expect(out).toContain('02 06 01');
    expect(out).toContain('02 02 01');
    expect(w.find('.result').exists()).toBe(false);
    expect(w.find('.ses__state .stopped').text()).toBe(t('calibration.stoppedNotSaved'));
    expect(toasts().map((x) => [x.kind, x.text])).toEqual([['info', t('calibration.stoppedNotSaved')]]);
    expect(toasts().some((x) => x.text === t('calibration.saved'))).toBe(false);
    expect(document.activeElement?.textContent?.trim()).toBe(t('calibration.start'));
  });
});

// ================================================================== R7

describe('R7: live.start() during calibration finishing waits for idle and starts automatically', () => {
  it('R7a (TestTab): opened during finishing -> no toast/error, starts automatically when idle', async () => {
    const { device, mock, cal, live } = await connectGeneric('g60');
    await cal.start();

    let releaseTail!: () => void;
    const origGetProfile = mock.getActiveProfile.bind(mock);
    vi.spyOn(mock, 'getActiveProfile').mockImplementationOnce(async () => {
      await new Promise<void>((r) => { releaseTail = r; });
      return origGetProfile();
    });

    const cancelP = cal.cancel();
    await until(() => cal.phase === 'finishing' && typeof releaseTail === 'function');

    clearToasts();
    const router = makeRouter();
    await router.push('/performance?tab=test');
    await router.isReady();
    const w = mount(TestTab, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(w);
    await flushPromises();

    // Waiting: no toast, no error, not yet running.
    expect(live.running).toBe(false);
    expect(live.lastError).toBeNull();
    expect(toasts()).toEqual([]);

    releaseTail();
    await cancelP;
    await until(() => live.running, 5000, 'live.running after idle');
    await flushPromises();

    expect(live.lastError).toBeNull();
    expect(toasts()).toEqual([]);
    expect(w.text()).not.toContain(t('live.stopped'));

    // Poller really reads travel.
    const k0 = device.keys[0];
    mock.simulatePress(k0.id, 2.0);
    await until(() => live.data.travel[k0.id] > 1.5, 5000, 'live travel sample');
    mock.simulatePress(k0.id, 0);
  });

  it('R7b (GamepadPage): reading switch enabled during finishing starts automatically once idle', async () => {
    const device = useDeviceStore();
    await device.connectDemo('pro-xinput');
    const mock = device.transport as MockTransport;
    const cal = useCalibrationStore();
    const live = useLiveStore();

    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const router = makeRouter();
    await router.push('/gamepad');
    await router.isReady();
    const w = mount(GamepadPage, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(w);
    const gp = useGamepadStore();
    await until(() => gp.travelKnown && w.find('.gpo').exists(), 5000, 'gamepad ready');

    // Put calibration into finishing (held at stopCalibration).
    await cal.start();
    let releaseStop!: () => void;
    const origStop = mock.stopCalibration.bind(mock);
    vi.spyOn(mock, 'stopCalibration').mockImplementationOnce(async () => {
      await new Promise<void>((r) => { releaseStop = r; });
      return origStop();
    });
    const cancelP = cal.cancel();
    await until(() => cal.phase === 'finishing' && typeof releaseStop === 'function');

    clearToasts();
    const sw = w.findAll('button[role="switch"]').find((b) => b.attributes('aria-label') === t('gp.appRead'))!;
    await sw.trigger('click');
    await flushPromises();

    expect(live.running).toBe(false);
    expect(live.lastError).toBeNull();
    expect(toasts()).toEqual([]);

    releaseStop();
    await cancelP;
    await until(() => live.running, 5000, 'gamepad live.running after idle');
    expect(toasts()).toEqual([]);
    expect(sw.attributes('aria-checked')).toBe('true');
    expect(w.find('[data-test="gp-read-error"]').exists()).toBe(false);
  });

  it('R7c: owed stop after finishing refuses as today; live.stop(), disconnect and new connection cancel the wish', async () => {
    // 1. Finishing ends with an owed stop -> refuses with toast + lastError
    const { device, mock, cal, live } = await connectGeneric('g60', { calTimeout: 'stop' });
    await cal.start();
    let releaseStop!: () => void;
    const origStop = mock.stopCalibration.bind(mock);
    vi.spyOn(mock, 'stopCalibration').mockImplementationOnce(async () => {
      await new Promise<void>((r) => { releaseStop = r; });
      return origStop();
    });
    const cancelP = cal.cancel();
    await until(() => cal.phase === 'finishing' && typeof releaseStop === 'function');

    clearToasts();
    live.start();
    expect(live.running).toBe(false);
    expect(toasts()).toEqual([]);

    releaseStop();
    expect(await cancelP).toBe(false);
    await flushPromises();
    expect(cal.stopOwed).toBe(true);
    expect(live.running).toBe(false);
    expect(live.lastError).toBe(t('calibration.leftStopFailedShort'));
    expect(toasts().map((x) => [x.kind, x.text])).toEqual([['warn', t('calibration.leftStopFailedShort')]]);
    expect(await cal.retryStop()).toBe(true);

    // 2. live.stop() cancels the wish
    clearToasts();
    cal.phase = 'finishing';
    await nextTick();
    live.start();
    expect(live.running).toBe(false);
    live.stop();
    cal.phase = 'idle';
    await nextTick();
    await nextTick();
    await flushPromises();
    expect(live.running).toBe(false);
    expect(toasts()).toEqual([]);

    // 3. Disconnect cancels the wish
    cal.phase = 'finishing';
    await nextTick();
    live.start();
    expect(live.running).toBe(false);
    await device.disconnect({ flush: false });
    await nextTick();
    await flushPromises();
    expect(cal.phase).toBe('idle');
    expect(live.running).toBe(false);

    // 4. New connection cancels the wish
    await device.connectDemo('max');
    cal.phase = 'finishing';
    await nextTick();
    live.start();
    expect(live.running).toBe(false);
    await device.connectDemo('pro');
    await nextTick();
    await flushPromises();
    expect(cal.phase).toBe('idle');
    expect(live.running).toBe(false);
  });
});

// ================================================================== G-CAL-9..15

describe('G-CAL-9..15: review gap closures', () => {
  it('G-CAL-9: a late stop answer from an old connection leaves the new connection stopFailed, staleCalibration and stop toast alone', async () => {
    // 1. New connection has stopFailed + tracked stop toast from showStopOwed()
    const first = await connectGeneric('g60', { serial: '111111111111111111111111' });
    await first.cal.start();
    const origStop1 = first.mock.stopCalibration.bind(first.mock);
    let releaseStop1!: () => void;
    vi.spyOn(first.mock, 'stopCalibration').mockImplementationOnce(async () => {
      await origStop1();
      await new Promise<void>((r) => { releaseStop1 = r; });
    });
    const cancel1 = first.cal.cancel();
    await until(() => typeof releaseStop1 === 'function');

    const second = await connectGeneric('g75', { serial: '222222222222222222222222', calTimeout: 'stop' });
    await second.cal.start();
    expect(second.cal.phase).toBe('running');
    expect(await second.cal.cancel()).toBe(false);
    clearToasts();
    second.cal.showStopOwed();
    expect(second.cal.stopFailed).toBe(true);
    expect(toasts().some((x) => x.text === t('calibration.leftStopFailed'))).toBe(true);

    releaseStop1();
    await cancel1;
    await flushPromises();

    expect(second.cal.stopFailed).toBe(true);
    expect(second.cal.stopOwed).toBe(true);
    expect(toasts().some((x) => x.text === t('calibration.leftStopFailed'))).toBe(true);
    expect(await second.cal.retryStop()).toBe(true);

    // 2. New connection has staleCalibration + tracked W-12 connect toast
    const third = await connectGeneric('g60', { serial: '111111111111111111111111' });
    await third.cal.start();
    const origStop3 = third.mock.stopCalibration.bind(third.mock);
    let releaseStop3!: () => void;
    vi.spyOn(third.mock, 'stopCalibration').mockImplementationOnce(async () => {
      await origStop3();
      await new Promise<void>((r) => { releaseStop3 = r; });
    });
    const cancel3 = third.cal.cancel();
    await until(() => typeof releaseStop3 === 'function');

    const seed = createGenericMock('g75', { latencyMs: 0, quirks: { serial: '333333333333333333333333' } });
    const info = await seed.getDeviceInfo();
    await seed.getProtocolVersion();
    seed.setSupport('generic');
    seed.grantGenericWrites(['perf']);
    await seed.startCalibration();
    writeCalibrationFlag(calibrationFlagKey('generic', info, seed.identity)!);

    const mock4 = seed.reconnect({ latencyMs: 0, quirks: { serial: '333333333333333333333333', calTimeout: 'stop' } });
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    clearToasts();
    await (device as unknown as { adoptFromFirmware(t: GenericMockTransport, isDemo: boolean): Promise<void> }).adoptFromFirmware(mock4, true);
    await waitForAutoWrites(mkbw);

    expect(device.staleCalibration).toBe(true);
    expect(toasts().some((x) => x.kind === 'error' && x.text === t('calibration.leftStopFailed'))).toBe(true);

    releaseStop3();
    await cancel3;
    await flushPromises();

    expect(device.staleCalibration).toBe(true);
    expect(third.cal.stopOwed).toBe(true);
    expect(toasts().some((x) => x.kind === 'error' && x.text === t('calibration.leftStopFailed'))).toBe(true);
  });

  it('G-CAL-10: showStopOwed() retry button brings the toast back when the retry fails, then removes it once answered', async () => {
    const { device, mock, cal } = await connectGeneric('g60', { calTimeout: 'stop' });
    await cal.start();
    expect(await cal.cancel()).toBe(false);
    expect(cal.stopOwed).toBe(true);

    const w = mount(Toast, { global: { plugins: [pinia] }, attachTo: document.body });
    mounted.push(w);
    clearToasts();
    cal.showStopOwed();
    await nextTick();

    expect(w.find('.toast__act').exists()).toBe(true);
    expect(w.find('.toast__act').text()).toBe(t('calibration.leftRetry'));

    let stopCalls = 0;
    const origStop = mock.stopCalibration.bind(mock);
    vi.spyOn(mock, 'stopCalibration').mockImplementation(async () => {
      stopCalls++;
      if (stopCalls === 1) throw new Error('timeout');
      return origStop();
    });

    // First click: retry stop fails too -> toast with the retry button comes back
    await w.find('.toast__act').trigger('click');
    await until(() => stopCalls === 1 && cal.phase === 'idle');
    await flushPromises();
    await nextTick();

    expect(cal.stopOwed).toBe(true);
    const back = toasts().find((x) => x.text === t('calibration.leftStopFailed'));
    expect(back?.action?.label).toBe(t('calibration.leftRetry'));
    expect(w.find('.toast__act').exists()).toBe(true);
    expect(w.find('.toast__act').text()).toBe(t('calibration.leftRetry'));

    // Second click: stop answers -> toast is removed and success toast appears
    await w.find('.toast__act').trigger('click');
    await until(() => stopCalls === 2 && cal.phase === 'idle' && !cal.stopOwed);
    await flushPromises();
    await nextTick();

    expect(cal.stopOwed).toBe(false);
    expect(cal.stopFailed).toBe(false);
    expect(device.calibrationLocked()).toBe(false);
    expect(toasts().some((x) => x.text === t('calibration.leftStopFailed'))).toBe(false);
    expect(w.find('.toast__act').exists()).toBe(false);
    expect(toasts().map((x) => [x.kind, x.text])).toEqual([['success', t('calibration.leftStoppedRetry')]]);
  });

  it('G-CAL-12a (N32): Cancel with a deep unconfirmed key hides .okline--wait while finishing', async () => {
    const { device, mock, cal } = await connectGeneric('g60', { calNeverNew: true });
    const { w } = await mountCalView();
    await startViaUi(w);

    const k0 = device.keys[0];
    mock.simulatePress(k0.id, 3.5);
    await until(() => cal.peakRoute[k0.id] >= 3150);
    mock.simulatePress(k0.id, 0);
    await until(() => cal.frame.route[k0.id] === 0 && cal.waitIds.includes(k0.id));
    await flushPromises();
    await nextTick();

    // Before Cancel (while running): waiting-for-confirm line is shown
    expect(cal.phase).toBe('running');
    expect(w.find('.okline--wait').exists()).toBe(true);
    expect(w.find('.okline--wait').text()).toBe(t('calibration.waitConfirm', { n: 1 }));

    let releaseTail!: () => void;
    const origGetProfile = mock.getActiveProfile.bind(mock);
    vi.spyOn(mock, 'getActiveProfile').mockImplementationOnce(async () => {
      await new Promise<void>((r) => { releaseTail = r; });
      return origGetProfile();
    });

    await actionButton(w, t('calibration.cancel'))!.trigger('click');
    await until(() => typeof releaseTail === 'function');
    await flushPromises();
    await nextTick();

    // During finishing: .okline--wait is gone
    expect(cal.phase).toBe('finishing');
    expect(w.find('.okline--wait').exists()).toBe(false);
    expect(w.text()).not.toContain(t('calibration.waitConfirm', { n: 1 }));

    releaseTail();
    await until(() => cal.phase === 'idle');
    await flushPromises();
  });

  it('G-CAL-12b (N33): Cancel with nothing pressed hides the "no key pressed yet" line while finishing', async () => {
    const { mock, cal } = await connectGeneric('g60');
    const { w } = await mountCalView();
    await startViaUi(w);
    await flushPromises();
    await nextTick();

    // Before Cancel (while running): "no key pressed yet" line is shown
    expect(cal.phase).toBe('running');
    expect(cal.pressedIds).toEqual([]);
    expect(w.find('.empty').exists()).toBe(true);
    expect(w.find('.empty').text()).toBe(t('calibration.noneYet'));

    let releaseTail!: () => void;
    const origGetProfile = mock.getActiveProfile.bind(mock);
    vi.spyOn(mock, 'getActiveProfile').mockImplementationOnce(async () => {
      await new Promise<void>((r) => { releaseTail = r; });
      return origGetProfile();
    });

    await actionButton(w, t('calibration.cancel'))!.trigger('click');
    await until(() => typeof releaseTail === 'function');
    await flushPromises();
    await nextTick();

    // During finishing: "no key pressed yet" line is gone
    expect(cal.phase).toBe('finishing');
    expect(w.find('.empty').exists()).toBe(false);
    expect(w.text()).not.toContain(t('calibration.noneYet'));

    releaseTail();
    await until(() => cal.phase === 'idle');
    await flushPromises();
  });

  it('G-CAL-13 (N38): failed poll keeps status 2, sessionNewCount 1 and green key until the generic tail finishes', async () => {
    const { device, mock, cal } = await connectGeneric('g60');
    const { w } = await mountCalView();
    await startViaUi(w);

    const k0 = device.keys[0];
    mock.simulatePress(k0.id, 3.5);
    await until(() => cal.frame.status[k0.id] === 2);
    mock.simulatePress(k0.id, 0);
    await until(() => cal.frame.route[k0.id] === 0);

    let releaseTail!: () => void;
    const origGetProfile = mock.getActiveProfile.bind(mock);
    vi.spyOn(mock, 'getActiveProfile').mockImplementationOnce(async () => {
      await new Promise<void>((r) => { releaseTail = r; });
      return origGetProfile();
    });
    vi.spyOn(mock, 'getAxisData').mockRejectedValueOnce(new Error('poll read failed'));

    await until(() => cal.phase === 'finishing' && typeof releaseTail === 'function');
    await flushPromises();
    await nextTick();

    // While tail is held: status stays 2, sessionNewCount stays 1, key stays green
    expect(cal.phase).toBe('finishing');
    expect(cal.frame.status[k0.id]).toBe(2);
    expect(cal.sessionNewCount).toBe(1);
    expect(w.findAll('.cs dd')[1].text()).toBe('1');
    expect(w.find(`[data-key="${k0.id}"] .cap`).attributes('style')).toContain('--led: var(--ok)');

    releaseTail();
    await until(() => cal.phase === 'idle');
    await flushPromises();
    await nextTick();

    // After tail finishes: settled to status 1 and count 0
    expect(cal.phase).toBe('idle');
    expect(cal.frame.status[k0.id]).toBe(1);
    expect(cal.sessionNewCount).toBe(0);
    expect(cal.lastSaved).toBeNull();
  });

  it('G-CAL-15 (N37): a failed refresh sets errorFrom "read" and the next good refresh clears both error and errorFrom', async () => {
    const { mock, cal } = await connectGeneric('g60');
    vi.spyOn(mock, 'getAxisData').mockRejectedValueOnce(new Error('read failed'));

    await cal.refresh();
    expect(cal.error).not.toBeNull();
    expect(cal.errorFrom).toBe('read');

    await cal.refresh();
    expect(cal.error).toBeNull();
    expect(cal.errorFrom).toBeNull();
  });
});
