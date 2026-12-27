// CAL-ALL piece (c) UI + texts tests: U1–U7, A3 demoPress on generic mocks, texts/64 guard, and 0.9.1 -> 0.10.0 version comparison.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Pinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import { RouterView, createMemoryHistory, createRouter } from 'vue-router';
import type { Router } from 'vue-router';
import CalibrationView from '../src/components/calibration/CalibrationView.vue';
import SwitchTab from '../src/components/switch/SwitchTab.vue';
import OverviewPage from '../src/pages/OverviewPage.vue';
import {
  attachDemoPress,
  genericDemoPressOptions,
  hidUsageForCode,
  keyIdForLayer0,
} from '../src/components/live/demoPress';
import { useToast } from '../src/components/ui/toast';
import {
  WHATS_NEW,
  compareCoreVersions,
  decideWhatsNew,
  entryForHelp,
} from '../src/data/whatsNew';
import { compareVersions, isNewerVersion } from '../src/update/version';
import { setLocale } from '../src/i18n/locale';
import { t, vi as viDict } from '../src/i18n/vi';
import { en as enDict } from '../src/i18n/en';
import { zh as zhDict } from '../src/i18n/zh';
import { GenericMockTransport, MockTransport } from '../src/protocol';
import { WRITE_MOCK_NAMES } from '../src/protocol/mockGeneric';
import type { PhysicalKey } from '../src/protocol';
import { installPerfTabGuard, routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { useCalibrationStore } from '../src/stores/calibration';
import { usePerformanceStore } from '../src/stores/performance';
import { installLocks, removeLocks } from './fake-locks';

vi.setConfig({ testTimeout: 30_000 });

let pinia: Pinia;
const mounted: VueWrapper[] = [];
let restorePoll: (() => void) | null = null;

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function makeRouter(): Router {
  const r = createRouter({ history: createMemoryHistory(), routes });
  installPerfTabGuard(r);
  return r;
}

function clearToasts(): void {
  const toast = useToast();
  toast.items.value.splice(0);
}

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  localStorage.clear();
  sessionStorage.clear();
  setLocale('vi');
  clearToasts();
  restorePoll = pauseProfilePoll();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: (e: unknown[]) => void) {}
    observe() { this.cb([{ contentRect: { width: 1000 } }]); }
    unobserve() {}
    disconnect() {}
  });
});

afterEach(async () => {
  while (mounted.length) mounted.pop()!.unmount();
  await useDeviceStore().disconnect({ flush: false }).catch(() => undefined);
  await flushPromises();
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

// ================================================================== 1. U1: tab, route, redirect & shortcut on all WRITE_MOCK_NAMES and AE64

describe('U1: Calibration tab, route, redirect and Overview shortcut on every write mock and AE64', () => {
  const BOARDS = [...WRITE_MOCK_NAMES, 'ae64'] as const;

  it.each(BOARDS)('%s: Performance has Calibration tab, /calibration & /switch?tab=calibration redirect, Overview has shortcut', async (board) => {
    const device = useDeviceStore();
    if (board === 'ae64') {
      await device.connectDemo('max');
    } else {
      await device.connectGenericMock(board, { latencyMs: 0 });
    }
    const router = makeRouter();

    // /calibration -> /performance?tab=calibration
    await router.push('/calibration');
    expect(router.currentRoute.value.path).toBe('/performance');
    expect(router.currentRoute.value.query.tab).toBe('calibration');

    // /switch?tab=calibration -> /performance?tab=calibration
    await router.push('/switch?tab=calibration');
    expect(router.currentRoute.value.path).toBe('/performance');
    expect(router.currentRoute.value.query.tab).toBe('calibration');

    // /performance?tab=calibration mounts Calibration tab and lists it in tablist
    await router.push('/performance?tab=calibration');
    await router.isReady();
    const perfW = mount(RouterView, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(perfW);
    await flushPromises();
    const tabIds = perfW.findAll('[role="tab"]').map((el) => el.attributes('data-id'));
    expect(tabIds).toContain('calibration');
    expect(perfW.find('[role="tab"][data-id="calibration"]').attributes('aria-selected')).toBe('true');
    perfW.unmount();
    mounted.pop();

    // Overview shortcut present on every board; Overview status tile stays AE64 only
    await router.push('/overview');
    const ovW = mount(OverviewPage, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(ovW);
    await flushPromises();
    expect(ovW.find('.ovl a[href="/performance?tab=calibration"]').exists()).toBe(true);
    expect(ovW.findAll('.ovs > li')).toHaveLength(board === 'ae64' ? 4 : 3);
  });
});

// ================================================================== 2. U2: View mode & reading backup & begin() refusal

describe('U2: Start button disabled with startRefusal reason in view mode and while reading backup', () => {
  // No Web Locks here, so writes stay off: the page names that reason, not "view only" (G8).
  it('generic with writes off: opens, shows key states, disables Start, displays startRefusal reason', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const cal = useCalibrationStore();
    const router = makeRouter();
    await router.push('/performance?tab=calibration');

    const w = mount(CalibrationView, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(w);
    await vi.waitFor(() => expect(cal.loaded).toBe(true), { timeout: 10_000 });
    await flushPromises();

    // States are visible on keycaps
    const caps = w.findAll('[data-key] .cap');
    expect(caps).toHaveLength(device.keys.length);
    expect(caps[0].classes()).toContain('cap--glow');

    // Start button is disabled and startRefusal text is shown
    const startBtn = w.findAll('.ses__top .actions button').find((b) => b.text() === t('calibration.start'))!;
    expect((startBtn.element as HTMLButtonElement).disabled).toBe(true);
    expect(cal.startRefusal).toBe(t('mkbw.e6.noLocks'));
    expect(w.find('[data-testid="cal-start-refusal"]').text()).toBe(t('mkbw.e6.noLocks'));
  });

  it('reading the backup: disables Start and shows the backup-reading refusal reason', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const cal = useCalibrationStore();
    const refusal = ref<string | null>(t('mkbw.feat.notRead'));
    vi.spyOn(cal, 'startRefusal', 'get').mockImplementation(() => refusal.value);

    const router = makeRouter();
    await router.push('/performance?tab=calibration');
    const w = mount(CalibrationView, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(w);
    await vi.waitFor(() => expect(cal.loaded).toBe(true), { timeout: 10_000 });
    await flushPromises();

    const startBtn = w.findAll('.ses__top .actions button').find((b) => b.text() === t('calibration.start'))!;
    expect((startBtn.element as HTMLButtonElement).disabled).toBe(true);
    expect(w.find('[data-testid="cal-start-refusal"]').text()).toBe(t('mkbw.feat.notRead'));

    // Once backup reading finishes (refusal clears), Start becomes enabled
    refusal.value = null;
    await nextTick();
    expect((startBtn.element as HTMLButtonElement).disabled).toBe(false);
    expect(w.find('[data-testid="cal-start-refusal"]').exists()).toBe(false);
  });

  it('begin() copes when start() refuses: shows error toast and stays idle', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    const cal = useCalibrationStore();
    const router = makeRouter();
    await router.push('/performance?tab=calibration');

    const w = mount(CalibrationView, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(w);
    await vi.waitFor(() => expect(cal.loaded).toBe(true), { timeout: 10_000 });
    await flushPromises();

    vi.spyOn(cal, 'start').mockImplementation(async () => {
      cal.error = t('mkbw.feat.notRead');
      cal.phase = 'idle';
    });

    const startBtn = w.findAll('.ses__top .actions button').find((b) => b.text() === t('calibration.start'))!;
    await startBtn.trigger('click');
    await flushPromises();
    const confirmStart = [...document.body.querySelectorAll<HTMLButtonElement>('.dlg__foot button')]
      .find((b) => b.textContent?.trim() === t('calibration.start'))!;
    confirmStart.click();
    await flushPromises();

    expect(cal.phase).toBe('idle');
    expect(useToast().items.value.some((x) => x.kind === 'error' && x.text.includes(t('mkbw.feat.notRead')))).toBe(true);
  });
});

// ================================================================== 3. U3: Counters and bar on 61, 81, 100+ and 0 keys

describe('U3: Counters, progress text and bar divide by real key count (61, 81, 104, 0 keys)', () => {
  function makeKeys(count: number): PhysicalKey[] {
    return Array.from({ length: count }, (_, id) => ({
      id,
      name: `K${id}`,
      row: Math.floor(id / 18),
      col: id % 18,
      x: id % 18,
      y: Math.floor(id / 18),
      w: 1,
      uiRow: Math.floor(id / 18),
    }));
  }

  it.each([
    { label: 'g60 (61 keys)', mock: 'g60' as const, expectedTotal: 61, doneCount: 30 },
    { label: 'g75 (81 keys)', mock: 'g75' as const, expectedTotal: 81, doneCount: 45 },
    { label: '104-key fullsize', mock: '104' as const, expectedTotal: 104, doneCount: 52 },
  ])('$label: CalStats, progress, allDone and bar scaleX use real total', async ({ mock, expectedTotal, doneCount }) => {
    const device = useDeviceStore();
    if (mock === '104') {
      await device.connectGenericMock('g75', { latencyMs: 0 });
      device.keys = makeKeys(104);
    } else {
      await device.connectGenericMock(mock, { latencyMs: 0 });
    }
    expect(device.keys).toHaveLength(expectedTotal);

    const cal = useCalibrationStore();
    vi.spyOn(cal, 'refresh').mockResolvedValue(undefined);
    const router = makeRouter();
    await router.push('/performance?tab=calibration');

    const status = Array.from({ length: expectedTotal }, (_, i) => (i < doneCount ? 1 : 0));
    cal.frame = { adc: Array(expectedTotal).fill(2600), route: Array(expectedTotal).fill(0), status };
    cal.loaded = true;

    const w = mount(CalibrationView, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(w);
    await flushPromises();

    expect(cal.total).toBe(expectedTotal);
    expect(w.find('.ses__stats .sub').text()).toBe(t('calibration.progress', { n: doneCount, total: expectedTotal }));
    const barStyle = w.find('.bar span').attributes('style') ?? '';
    const scaleMatch = /scaleX\(([^)]+)\)/.exec(barStyle);
    expect(scaleMatch).not.toBeNull();
    expect(Number(scaleMatch![1])).toBeCloseTo(doneCount / expectedTotal, 5);
    expect(Number(scaleMatch![1])).not.toBeCloseTo(doneCount / 64, 2);
    expect(barStyle).not.toContain('NaN');

    // All calibrated: allDone shows real count (never 64) and bar is scaleX(1)
    cal.frame = { adc: Array(expectedTotal).fill(2600), route: Array(expectedTotal).fill(0), status: Array(expectedTotal).fill(1) };
    await nextTick();
    expect(w.find('.ses__state .done').text()).toBe(t('calibration.allDone', { n: expectedTotal }));
    expect(w.find('.bar span').attributes('style')).toContain('scaleX(1)');

    // During a session: CalStats pressed counter shows /{expectedTotal}
    cal.phase = 'running';
    await nextTick();
    expect(w.find('.cs dd small').text()).toBe(`/${expectedTotal}`);
    cal.phase = 'idle';
  });

  it('0-key layout: bar scaleX is 0, never NaN', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    device.keys = [];
    const cal = useCalibrationStore();
    vi.spyOn(cal, 'refresh').mockResolvedValue(undefined);
    cal.frame = { adc: [], route: [], status: [] };
    cal.loaded = true;

    const router = makeRouter();
    await router.push('/performance?tab=calibration');
    const w = mount(CalibrationView, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(w);
    await flushPromises();

    expect(cal.total).toBe(0);
    const barStyle = w.find('.bar span').attributes('style') ?? '';
    expect(barStyle).toContain('scaleX(0)');
    expect(barStyle).not.toContain('NaN');
  });
});

// ================================================================== 4. stopFailed retry button, staleCalibration dedupe, tailError, odd statuses

describe('stopFailed retry button, tailError warning, and U5 odd statuses', () => {
  it.each(['ae64', 'g60'] as const)('%s: a failed read of the state never says that a calibration failed or was stopped', async (board) => {
    const device = useDeviceStore();
    if (board === 'ae64') await device.connectDemo('max');
    else await device.connectGenericMock('g60', { latencyMs: 0 });
    const cal = useCalibrationStore();
    const read = vi.spyOn(device.transport!, 'getAxisData').mockRejectedValue(new Error('no answer'));

    const router = makeRouter();
    await router.push('/performance?tab=calibration');
    const w = mount(CalibrationView, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(w);
    await vi.waitFor(() => expect(cal.error).not.toBeNull());
    await flushPromises();

    const failedHead = t('calibration.failed', { error: '' }).trim();
    const readText = () => t('calibration.loadFailed', { error: cal.error! });
    // Nothing read yet: said once, on the card's first line.
    expect(w.text().split(readText())).toHaveLength(2);
    expect(w.text()).not.toContain(failedHead);
    expect(w.text()).not.toContain(t('calibration.stoppedNotSaved'));

    // Read once, then a later read fails: the same, in the notes.
    read.mockRestore();
    await cal.refresh();
    expect([cal.loaded, cal.error]).toEqual([true, null]);
    vi.spyOn(device.transport!, 'getAxisData').mockRejectedValue(new Error('no answer'));
    await cal.refresh();
    await flushPromises();
    expect(w.find('.ses__notes .alert').text()).toBe(readText());
    expect(w.text()).not.toContain(t('calibration.stoppedNotSaved'));
  });

  it.each(['ae64', 'g60'] as const)('%s: stopFailed shows calibration.leftRetry button; failure keeps message, success shows leftStoppedRetry; hidden when staleCalibration is on', async (board) => {
    const device = useDeviceStore();
    if (board === 'ae64') await device.connectDemo('max');
    else await device.connectGenericMock('g60', { latencyMs: 0 });

    const cal = useCalibrationStore();
    vi.spyOn(cal, 'refresh').mockResolvedValue(undefined);
    cal.frame = { adc: Array(device.keys.length).fill(2600), route: Array(device.keys.length).fill(0), status: Array(device.keys.length).fill(1) };
    cal.loaded = true;
    cal.error = 'timeout';
    device.transport!.lockCalibration(); // the keyboard may still be calibrating
    cal.stopFailed = true;

    const router = makeRouter();
    await router.push('/performance?tab=calibration');
    const w = mount(CalibrationView, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(w);
    await flushPromises();

    const retryBtn = () => w.find('[data-testid="cal-retry-stop"]');
    expect(retryBtn().exists()).toBe(true);
    expect(retryBtn().text()).toBe(t('calibration.leftRetry'));
    expect(w.find('.ses__notes .alert').text()).toContain(t('calibration.stopFailed'));

    // Failure keeps the error message and button
    const retrySpy = vi.spyOn(device.transport!, 'stopCalibration').mockRejectedValueOnce(new Error('timeout'));
    await retryBtn().trigger('click');
    await flushPromises();
    expect(retrySpy).toHaveBeenCalledTimes(1);
    expect(retryBtn().exists()).toBe(true);
    expect(w.find('.ses__notes .alert').text()).toContain(t('calibration.stopFailed'));
    expect(useToast().items.value).toHaveLength(0);

    // A left-over stop (W-12): the button stays here too, because the device card hides its own when narrow. One text, not two.
    device.staleCalibration = true;
    await nextTick();
    expect(retryBtn().exists()).toBe(true);
    expect(w.find('.ses__notes .alert .alert__text').text()).toBe(t('calibration.leftStopFailed'));
    expect(w.find('[data-testid="cal-start-refusal"]').exists()).toBe(false);
    expect((w.findAll('.ses__top .actions button').find((b) => b.text() === t('calibration.start'))!.element as HTMLButtonElement).disabled).toBe(true);
    const left = vi.spyOn(device, 'retryLeftCalibration').mockResolvedValue(false);
    await retryBtn().trigger('click');
    await flushPromises();
    expect(left).toHaveBeenCalledTimes(1);
    expect(retrySpy).toHaveBeenCalledTimes(1);
    device.staleCalibration = false;
    await nextTick();
    expect(retryBtn().exists()).toBe(true);

    // Success clears stopFailed and shows calibration.leftStoppedRetry toast
    await retryBtn().trigger('click');
    await vi.waitFor(() => expect(useToast().items.value).not.toHaveLength(0));
    expect(retrySpy).toHaveBeenCalledTimes(2);
    expect(cal.stopFailed).toBe(false);
    expect(useToast().items.value.map((x) => x.text)).toContain(t('calibration.leftStoppedRetry'));
    expect(retryBtn().exists()).toBe(false);
  });

  it('cal.tailError shows as a warning in ses__notes while idle', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const cal = useCalibrationStore();
    vi.spyOn(cal, 'refresh').mockResolvedValue(undefined);
    cal.loaded = true;
    cal.tailError = `${t('perf.loadFailed')} read timeout`;

    const router = makeRouter();
    await router.push('/performance?tab=calibration');
    const w = mount(CalibrationView, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(w);
    await flushPromises();

    const warn = w.find('[data-testid="cal-tail-error"]');
    expect(warn.exists()).toBe(true);
    expect(warn.classes()).toContain('warn');
    expect(warn.text()).toBe(cal.tailError);

    // Hidden while running
    cal.phase = 'running';
    await nextTick();
    expect(w.find('[data-testid="cal-tail-error"]').exists()).toBe(false);
    cal.phase = 'idle';
  });

  it('U5: odd statuses (3, 255, 0x0102) show as calibrated (info), never newly calibrated or uncalibrated, and do not touch neighbours', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const cal = useCalibrationStore();
    vi.spyOn(cal, 'refresh').mockResolvedValue(undefined);

    const status = Array(device.keys.length).fill(1);
    status[0] = 3;
    status[1] = 255;
    status[2] = 0x0102;
    status[3] = 0; // neighbouring uncalibrated key stays uncalibrated
    cal.frame = { adc: Array(device.keys.length).fill(2600), route: Array(device.keys.length).fill(0), status };
    cal.loaded = true;

    const router = makeRouter();
    await router.push('/performance?tab=calibration');
    const w = mount(CalibrationView, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(w);
    await flushPromises();

    for (const id of [0, 1, 2]) {
      const keyWrap = w.find(`[data-key="${id}"]`);
      expect(keyWrap.find('.cap').attributes('style'), `key ${id}`).toContain('--led: var(--info)');
      expect(keyWrap.attributes('aria-label'), `key ${id}`).toContain(t('calibration.legendDone'));
      expect(keyWrap.attributes('aria-label'), `key ${id}`).not.toContain(t('calibration.legendNew'));
      expect(keyWrap.attributes('aria-label'), `key ${id}`).not.toContain(t('calibration.legendNone'));
    }
    // Neighbouring status 0 is untouched
    expect(w.find('[data-key="3"] .cap').attributes('style')).toContain('--led: var(--danger)');
    expect(w.find('[data-key="3"]').attributes('aria-label')).toContain(t('calibration.legendNone'));
    expect(w.find('.ses__stats .sub').text()).toBe(t('calibration.progress', { n: device.keys.length - 1, total: device.keys.length }));
  });
});

// ================================================================== 5. U6: Switch tab recal line with both buttons

describe('U6: Switch tab recal line on generic shows sw.uncalStatus + sw.recalGo + quieter swl.recalDone', () => {
  it('generic shows both buttons; sw.recalGo opens Calibration tab and swl.recalDone clears needsCal', async () => {
    installLocks();
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const perf = usePerformanceStore();
    await perf.load(true);
    perf.addRecal([device.keys[0].id, device.keys[1].id]);

    const router = makeRouter();
    await router.push('/performance?tab=switch');
    await router.isReady();
    const w = mount(SwitchTab, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(w);
    await flushPromises();

    const strip = w.find('[data-testid="switch-generic-recal"]');
    expect(strip.exists()).toBe(true);
    const keyList = `${device.legend(device.keys[0])}, ${device.legend(device.keys[1])}`;
    expect(strip.text()).toContain(t('sw.uncalStatus', { n: 2, keys: keyList }));

    const goBtn = strip.find('.swp__recal-go');
    expect(goBtn.exists()).toBe(true);
    expect(goBtn.text()).toBe(t('sw.recalGo'));

    const clearBtn = strip.find('[data-testid="switch-recal-clear-all"]');
    expect(clearBtn.exists()).toBe(true);
    expect(clearBtn.text()).toBe(t('swl.recalDone'));
    expect(clearBtn.classes()).toContain('btn--ghost');

    // Clicking sw.recalGo opens the calibration tab
    await goBtn.trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.query.tab).toBe('calibration');

    // Clicking swl.recalDone clears all recal marks
    await clearBtn.trigger('click');
    await flushPromises();
    expect(perf.needsCal).toEqual([]);
    expect(w.find('[data-testid="switch-generic-recal"]').exists()).toBe(false);
  });
});

// ================================================================== 6. A3: Demo press on generic mocks (including row 0)

describe('A3: demoPress on generic mock matches layer-0 HID usage, includes row 0, picks lowest id, respects own range', () => {
  it('g75: presses row-0 F1 key to 3.5 mm, ignores unmatched keys without swallowing, picks lowest id on duplicate', async () => {
    vi.useFakeTimers();
    const device = useDeviceStore();
    await device.connectGenericMock('g75', { latencyMs: 0 });
    const perf = usePerformanceStore();
    await perf.load(true);
    const mock = device.transport as GenericMockTransport;

    const f1Key = device.keys.find((k) => k.row === 0 && device.layer0[k.id] === 0x3a)!;
    expect(f1Key).toBeDefined();
    expect(f1Key.row).toBe(0);
    expect(hidUsageForCode('F1')).toBe(0x3a);

    const calls: { id: number; mm: number }[] = [];
    const origPress = mock.simulatePress.bind(mock);
    vi.spyOn(mock, 'simulatePress').mockImplementation((id, mm) => {
      calls.push({ id, mm });
      origPress(id, mm);
    });

    const detach = attachDemoPress(mock, genericDemoPressOptions(device, perf));
    try {
      // Press F1 (row 0 on g75): prevented, presses f1Key to its own 3.5 mm bottom
      const f1Ev = new KeyboardEvent('keydown', { code: 'F1', key: 'F1', bubbles: true, cancelable: true });
      document.body.dispatchEvent(f1Ev);
      expect(f1Ev.defaultPrevented).toBe(true);
      vi.advanceTimersByTime(400);
      expect(calls.some((c) => c.id === f1Key.id && c.mm === 3.5)).toBe(true);
      document.body.dispatchEvent(new KeyboardEvent('keyup', { code: 'F1', key: 'F1', bubbles: true, cancelable: true }));
      vi.advanceTimersByTime(500);
      expect(calls.at(-1)).toEqual({ id: f1Key.id, mm: 0 });

      // Press unmatched key (Numpad9 is not on g75): does nothing, event NOT swallowed
      calls.length = 0;
      const npEv = new KeyboardEvent('keydown', { code: 'Numpad9', key: '9', bubbles: true, cancelable: true });
      document.body.dispatchEvent(npEv);
      vi.advanceTimersByTime(400);
      expect(npEv.defaultPrevented).toBe(false);
      expect(calls).toHaveLength(0);

      // Duplicate layer-0 usage: picks lowest key id
      const layer = [...device.layer0];
      layer[5] = 0x59; // Numpad1
      layer[10] = 0x59;
      expect(keyIdForLayer0('Numpad1', device.keys, layer)).toBe(5);
    } finally {
      detach();
    }
  });

  it('godd: uses key own range (4.5 mm) when perf loaded, and reaches mock maximum when perf is not loaded', async () => {
    vi.useFakeTimers();
    const device = useDeviceStore();
    await device.connectGenericMock('godd', { latencyMs: 0 });
    const perf = usePerformanceStore();
    const mock = device.transport as GenericMockTransport;
    const escKey = device.keys.find((k) => device.layer0[k.id] === 0x29)!; // key 0 has 4500 um (4.5 mm)

    // 1. Before perf.load(): fallback reaches mock's maximum (4500 um)
    const detachBefore = attachDemoPress(mock, genericDemoPressOptions(device, perf));
    try {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true, cancelable: true }));
      vi.advanceTimersByTime(400);
      const route = (await mock.getAxisData('route', escKey.row)).values[escKey.col];
      expect(route).toBe(4500);
      document.body.dispatchEvent(new KeyboardEvent('keyup', { code: 'Escape', key: 'Escape', bubbles: true, cancelable: true }));
      vi.advanceTimersByTime(500);
    } finally {
      detachBefore();
    }

    // 2. After perf.load(): presses to key's exact 4.5 mm from performance store
    await perf.load(true);
    const seen: number[] = [];
    const origPress = mock.simulatePress.bind(mock);
    vi.spyOn(mock, 'simulatePress').mockImplementation((id, mm) => {
      if (id === escKey.id) seen.push(mm);
      origPress(id, mm);
    });
    const detachAfter = attachDemoPress(mock, genericDemoPressOptions(device, perf));
    try {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true, cancelable: true }));
      vi.advanceTimersByTime(400);
      expect(seen).toContain(4.5);
      expect(Math.max(...seen)).toBe(4.5);
    } finally {
      detachAfter();
    }
  });

  it('AE64 MockTransport keeps its exact 3.31 mm mapping', () => {
    vi.useFakeTimers();
    const mock = new MockTransport({ latencyMs: 0 });
    const seen: { id: number; mm: number }[] = [];
    vi.spyOn(mock, 'simulatePress').mockImplementation((id, mm) => { seen.push({ id, mm }); });
    const detach = attachDemoPress(mock);
    try {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW', key: 'w', bubbles: true, cancelable: true }));
      vi.advanceTimersByTime(400);
      expect(seen.some((s) => s.mm === 3.31)).toBe(true);
    } finally {
      detach();
    }
  });
});

// ================================================================== 7. No literal "64" in calibration texts or calibration components

describe('No literal 64 in calibration texts (vi, en, zh) or calibration UI files', () => {
  it('no calibration.* text in vi, en or zh contains "64"', () => {
    const hits: string[] = [];
    for (const [loc, dict] of [['vi', viDict], ['en', enDict], ['zh', zhDict]] as const) {
      for (const [key, val] of Object.entries(dict)) {
        if (key.startsWith('calibration.') && val.includes('64')) {
          hits.push(`${loc}:${key} => ${val}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it('no file under src/components/calibration contains literal 64', () => {
    const dir = resolve('src/components/calibration');
    const hits: string[] = [];
    for (const name of readdirSync(dir)) {
      const text = readFileSync(join(dir, name), 'utf8');
      if (/\b64\b/.test(text)) hits.push(name);
    }
    expect(hits).toEqual([]);
  });
});

// ================================================================== 8. Version comparison & WHATS_NEW: 0.9.1 -> 0.10.0

describe('compareVersions / WHATS_NEW: 0.9.1 -> 0.10.0 is newer numerically (web toast, web updater, sw.js & desktop)', () => {
  it('WHATS_NEW has 0.10.0 first with news.v0100.1 matching real Performance & Calibration labels in vi, en and zh', () => {
    expect(WHATS_NEW.length).toBeLessThanOrEqual(3);
    expect(WHATS_NEW[0]).toEqual({ version: '0.10.0', items: ['news.v0100.1'] });
    for (const [loc, dict] of [['vi', viDict], ['en', enDict], ['zh', zhDict]] as const) {
      const line = dict['news.v0100.1'];
      expect(line, `${loc} perf label`).toContain(dict['page.performance']);
      expect(line, `${loc} cal label`).toContain(dict['swp.tabCalibration']);
    }
  });

  it('web toast / WHATS_NEW compares 0.9.1 -> 0.10.0 as numbers, not strings', () => {
    expect(compareCoreVersions('0.10.0', '0.9.1')).toBeGreaterThan(0);
    expect(compareCoreVersions('0.9.1', '0.10.0')).toBeLessThan(0);
    expect(entryForHelp('0.9.1')).toEqual({ version: '0.9.1', items: ['news.v091.1'] });
    expect(entryForHelp('0.10.0')).toEqual({ version: '0.10.0', items: ['news.v0100.1'] });
    expect(decideWhatsNew('0.10.0', '0.9.1', true)).toEqual({
      kind: 'toast',
      version: '0.10.0',
      entry: { version: '0.10.0', items: ['news.v0100.1'] },
    });
    expect(decideWhatsNew('0.9.1', '0.10.0', true)).toEqual({ kind: 'none' });
  });

  it('updater version comparison (src/update/version.ts and public/sw.js) treats 0.10.0 as newer than 0.9.1 numerically', () => {
    // src/update/version.ts (used by web updater and desktop JS side)
    expect(compareVersions('0.10.0', '0.9.1')).toBeGreaterThan(0);
    expect(compareVersions('0.9.1', '0.10.0')).toBeLessThan(0);
    expect(isNewerVersion('0.10.0', '0.9.1')).toBe(true);
    expect(isNewerVersion('0.9.1', '0.10.0')).toBe(false);
    expect(isNewerVersion('0.10.0+20261228000000', '0.9.1+20261228999999')).toBe(true);

    // public/sw.js (service worker's own copy)
    const swSrc = readFileSync(resolve('public/sw.js'), 'utf8');
    const swExports = new Function('self', `${swSrc}\nreturn { compareVersions, isNewerVersion };`)({
      addEventListener: () => {},
    }) as {
      compareVersions: (a: string, b: string) => number;
      isNewerVersion: (c: string, cur: string) => boolean;
    };
    expect(swExports.compareVersions('0.10.0', '0.9.1')).toBeGreaterThan(0);
    expect(swExports.compareVersions('0.9.1', '0.10.0')).toBeLessThan(0);
    expect(swExports.isNewerVersion('0.10.0', '0.9.1')).toBe(true);
    expect(swExports.isNewerVersion('0.9.1', '0.10.0')).toBe(false);
  });

  it('desktop updater uses tauri-plugin-updater (semver) with numeric 0.9.1 -> 0.10.0', () => {
    const cargo = readFileSync(resolve('src-tauri/Cargo.toml'), 'utf8');
    expect(cargo).toMatch(/tauri-plugin-updater/);
    // Also verify tauri-plugin-updater's Cargo.lock semver dependency is present (numeric semver comparison, never lexicographic)
    const lock = readFileSync(resolve('src-tauri/Cargo.lock'), 'utf8');
    expect(lock).toContain('name = "tauri-plugin-updater"');
    expect(lock).toContain('name = "semver"');
  });
});
