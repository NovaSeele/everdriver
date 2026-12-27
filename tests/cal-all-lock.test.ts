// CAL-ALL R8–R10: the calibration lock is reactive, a stop that is owed is named as such, and an AE64 start refused
// before the frame left leaves nothing locked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { watch } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import BackupSection from '../src/components/profiles/BackupSection.vue';
import DeviceCard from '../src/components/shell/DeviceCard.vue';
import ProfileSelect from '../src/components/shell/ProfileSelect.vue';
import TopBar from '../src/components/shell/TopBar.vue';
import { useToast } from '../src/components/ui/toast';
import { calibrationFlagKey, readCalibrationFlag, writeCalibrationFlag } from '../src/data/calibrationFlag';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { TransportTimeoutError, UnsafeCommandError, WriteNotAllowedError } from '../src/protocol';
import { BaseTransport } from '../src/protocol/client';
import { useBoardOpsStore } from '../src/stores/boardOps';
import { useCalibrationStore } from '../src/stores/calibration';
import { useDeviceStore } from '../src/stores/device';
import { useMkbwStore } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { useUpdateStore } from '../src/update';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

vi.setConfig({ testTimeout: 30_000 });

type Board = 'max' | 'g60';
const BOARDS: Board[] = ['max', 'g60'];
const tracker = createPiniaTracker();
const mounted: VueWrapper[] = [];

beforeEach(() => {
  localStorage.clear();
  installLocks();
  fakeProfilePollInterval();
  setLocale('vi');
});
afterEach(async () => {
  for (const w of mounted.splice(0)) w.unmount();
  try { await tracker.disconnectAll(); } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
    removeLocks();
    const toast = useToast();
    for (const x of [...toast.items.value]) toast.dismiss(x.id);
    localStorage.clear();
  }
});

async function connect(board: Board) {
  const pinia = tracker.freshPinia();
  const device = useDeviceStore();
  if (board === 'max') await device.connectDemo('max');
  else {
    await device.connectGenericMock('g60', { latencyMs: 0 });
    if (!device.staleCalibration) await waitForAutoWrites(useMkbwStore());
  }
  return { pinia, device, cal: useCalibrationStore(), transport: device.transport as BaseTransport };
}

const loseNextStop = () =>
  vi.spyOn(BaseTransport.prototype, 'stopCalibration').mockRejectedValueOnce(new TransportTimeoutError([2, 6, 1]));

/** Which controls of the four places are off, as text. */
async function mountPlaces(pinia: ReturnType<typeof tracker.freshPinia>): Promise<() => string[]> {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { template: '<i/>' } }] });
  await router.push('/profiles');
  const all = Object.entries({ DeviceCard, ProfileSelect, TopBar, BackupSection }).map(([name, c]) => {
    const w = mount(c as never, { global: { plugins: [pinia, router] }, attachTo: document.body }) as VueWrapper;
    mounted.push(w);
    return [name, w] as const;
  });
  await flushPromises();
  await all.find(([name]) => name === 'ProfileSelect')![1].find('.ps__trigger').trigger('click'); // its locks are in the open list
  await flushPromises();
  return () => all.flatMap(([name, w]) => w.findAll('button, [aria-disabled]')
    .filter((b) => b.attributes('disabled') !== undefined || b.attributes('aria-disabled') === 'true')
    .map((b) => `${name}: ${b.attributes('aria-label') ?? b.text()}`));
}

describe('R8: everything is usable again once a lost stop is answered', () => {
  const lose = {
    finish: async (cal: ReturnType<typeof useCalibrationStore>) => { await cal.start(); loseNextStop(); expect(await cal.finish()).toBe(false); },
    cancel: async (cal: ReturnType<typeof useCalibrationStore>) => { await cal.start(); loseNextStop(); expect(await cal.cancel()).toBe(false); },
    poll: async (cal: ReturnType<typeof useCalibrationStore>, tr: BaseTransport) => {
      await cal.start();
      expect(cal.phase).toBe('running');
      loseNextStop();
      const read = vi.spyOn(tr, 'getAxisData').mockRejectedValue(new TransportTimeoutError([4, 3]));
      await vi.waitFor(() => expect(cal.phase).toBe('idle'), { timeout: 5000 });
      read.mockRestore();
    },
  };

  for (const board of BOARDS) {
    for (const [name, run] of Object.entries(lose)) {
      it(`${board}: lost stop on ${name}`, async () => {
        const { pinia, device, cal, transport } = await connect(board);
        const off = await mountPlaces(pinia);
        const before = off();
        await run(cal, transport);
        await flushPromises();
        expect([cal.stopOwed, device.calibrationLocked(), cal.holdsWindow]).toEqual([true, true, true]);
        const locked = off();
        expect(locked.length).toBeGreaterThan(before.length);
        // BackupSection is the AE64 one: always off on other keyboards
        for (const place of board === 'max' ? ['DeviceCard', 'ProfileSelect', 'BackupSection'] : ['DeviceCard', 'ProfileSelect']) expect(locked.some((x) => x.startsWith(place)), place).toBe(true);

        const phases: string[] = [];
        watch(() => cal.phase, (p) => phases.push(p), { flush: 'sync' });
        expect(await cal.retryOwedStop()).toBe(true);
        await flushPromises();
        if (board === 'max') expect(phases).toEqual([]); // nothing but the lock tells the page
        expect([cal.stopOwed, device.calibrationLocked(), cal.holdsWindow, cal.startRefusal]).toEqual([false, false, false, null]);
        expect(off()).toEqual(before);
      });
    }

    it(`${board}: lost stop at connect`, async () => {
      const first = await connect(board);
      const off0 = await mountPlaces(first.pinia);
      const before = off0();
      const key = calibrationFlagKey(first.device.support, first.device.info, first.transport.identity);
      for (const w of mounted.splice(0)) w.unmount();
      await first.device.disconnect();
      writeCalibrationFlag(key);
      loseNextStop();

      const { pinia, device, cal } = await connect(board);
      const off = await mountPlaces(pinia);
      expect(device.staleCalibration).toBe(true);
      expect(off().length).toBeGreaterThan(before.length);
      expect(await cal.retryOwedStop()).toBe(true);
      if (board === 'g60') await waitForAutoWrites(useMkbwStore());
      await flushPromises();
      expect([cal.stopOwed, device.calibrationLocked(), cal.holdsWindow]).toEqual([false, false, false]);
      await vi.waitFor(() => expect(off()).toEqual(before));
    });
  }

  it('undo comes back too, and the update reason follows the lock alone', async () => {
    const { pinia, device, cal, transport } = await connect('max');
    const { useHistoryStore } = await import('../src/stores/history');
    useHistoryStore().push({ label: 'edit', undo() {}, redo() {} });
    await mountPlaces(pinia);
    const undoBtn = document.body.querySelectorAll<HTMLButtonElement>('.top__hist button')[0];
    expect(undoBtn).toBeDefined();
    expect(undoBtn.disabled).toBe(false);
    const update = useUpdateStore();
    expect(update.busyReason).toBeNull();

    transport.lockCalibration();
    await flushPromises();
    expect(update.busyReason).toBe(t('update.busyCalibration'));
    expect(undoBtn.disabled).toBe(true);
    expect(undoBtn.getAttribute('aria-label')).toBe(t('history.disabledCalibrating'));

    await transport.stopCalibration();
    await flushPromises();
    expect(update.busyReason).toBeNull();
    expect(undoBtn.disabled).toBe(false);
    expect(cal.stopOwed).toBe(false);
    expect(device.calibrationLocked()).toBe(false);
  });
});

describe('R9: a refusal never asks to finish a session that is gone', () => {
  it('g60: back up again, keep current values and restore', async () => {
    const { cal } = await connect('g60');
    const mkbw = useMkbwStore();
    const texts = async () => [
      await mkbw.rebackupProfile().then(() => '', (e: Error) => e.message),
      (await mkbw.keepCurrentValues()).reason,
      (await mkbw.restoreFromFile({})).message,
    ];
    await cal.start();
    expect(await texts()).toEqual(Array(3).fill(t('device.calibrating')));
    loseNextStop();
    await cal.cancel();
    expect(await texts()).toEqual(Array(3).fill(t('calibration.leftStopFailedShort')));
  });

  it('AE64: backup is refused with its own reason', async () => {
    const { cal } = await connect('max');
    const ops = useBoardOpsStore();
    await cal.start();
    expect(await ops.read()).toEqual({ code: 'refused', reason: 'calibrating' });
    loseNextStop();
    await cal.cancel();
    expect(await ops.read()).toEqual({ code: 'refused', reason: 'stopOwed' });
  });
});

describe('R10: AE64 start and the lock', () => {
  const refusals = { WriteNotAllowedError: () => new WriteNotAllowedError(), UnsafeCommandError: () => new UnsafeCommandError([2, 6, 0], 'refused') };
  for (const [name, make] of Object.entries(refusals)) {
    it(`${name} before the frame left: lock off, flag gone, no stop sent, Start usable`, async () => {
      const { device, cal, transport } = await connect('max');
      await useSyncStore().flush();
      const stop = vi.spyOn(transport, 'stopCalibration');
      vi.spyOn(transport as unknown as { write(p: number[]): Promise<Uint8Array> }, 'write').mockRejectedValueOnce(make());
      await cal.start();
      expect(cal.errorFrom).toBe('refused');
      expect([cal.phase, device.calibrationLocked(), cal.stopOwed, cal.holdsWindow, cal.startRefusal]).toEqual(['idle', false, false, false, null]);
      expect(stop).not.toHaveBeenCalled();
      expect(readCalibrationFlag()).toBeNull();
    });
  }

  it('any other error keeps the lock', async () => {
    const { transport } = await connect('max');
    vi.spyOn(transport as unknown as { write(p: number[]): Promise<Uint8Array> }, 'write').mockRejectedValueOnce(new TransportTimeoutError([2, 6, 0]));
    await expect(transport.startCalibration()).rejects.toThrow();
    expect(transport.calibrationLocked).toBe(true);
    await transport.stopCalibration();
  });

  it('a refused start never lifts a lock that was already on', async () => {
    const { transport } = await connect('max');
    transport.lockCalibration();
    vi.spyOn(transport as unknown as { write(p: number[]): Promise<Uint8Array> }, 'write').mockRejectedValueOnce(new WriteNotAllowedError());
    await expect(transport.startCalibration()).rejects.toThrow();
    expect(transport.calibrationLocked).toBe(true);
    await transport.stopCalibration();
  });
});
