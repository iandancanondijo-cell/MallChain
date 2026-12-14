import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeWorker extends EventTarget {
  state: string;
}

type Handler = (event: unknown) => void;

function makeTarget() {
  const handlers = new Map<string, Handler[]>();
  return {
    addEventListener: vi.fn((type: string, handler: Handler) => {
      const list = handlers.get(type) ?? [];
      list.push(handler);
      handlers.set(type, list);
    }),
    fire(type: string, event: unknown = {}) {
      for (const handler of handlers.get(type) ?? []) handler(event);
    },
  };
}

const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');

async function loadModule(options: { supported: boolean; devFlag?: boolean; native?: boolean; standalone?: boolean }) {
  vi.resetModules();
  if (options.devFlag) localStorage.setItem('mallchain_sw_dev', '1');
  else localStorage.removeItem('mallchain_sw_dev');

  const container = {
    ...makeTarget(),
    controller: null as unknown,
    register: vi.fn(),
    getRegistration: vi.fn(async () => null as unknown),
  };

  if (options.supported) {
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container });
  } else {
    delete (navigator as unknown as Record<string, unknown>).serviceWorker;
  }

  // Stamped before ./pwa is imported: platform is computed once at module load and
  // pwa reads it when initPwa runs, so this is how a case says "installed app" or
  // "native shell" without reaching into the module.
  const plat = (await import('./platform')).platform;
  plat.native = options.native ?? false;
  plat.standalone = options.standalone ?? false;

  const mod = await import('./pwa');
  return { mod, container };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.removeItem('mallchain_sw_dev');
  if (originalServiceWorker) Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker);
  else delete (navigator as unknown as Record<string, unknown>).serviceWorker;
});

describe('pwa service', () => {
  it('stays inert in a browser without service workers', async () => {
    const { mod, container } = await loadModule({ supported: false });
    mod.initPwa();
    mod.initPwa(); // idempotent
    expect(mod.getPwaState().supported).toBe(false);
    expect(container.register).not.toHaveBeenCalled();
    await expect(mod.promptInstall()).resolves.toBe(false);
  });

  it('registers the shell worker relative to the served base', async () => {
    const { mod, container } = await loadModule({ supported: true, devFlag: true });
    const registration = { ...makeTarget(), waiting: null, installing: null, update: vi.fn(async () => {}) };
    container.register.mockResolvedValue(registration);

    mod.initPwa();
    await vi.advanceTimersByTimeAsync(1);

    expect(container.register).toHaveBeenCalledTimes(1);
    const [url, opts] = container.register.mock.calls[0];
    expect(String(url)).toMatch(/\/sw\.js$/);
    expect(opts).toEqual({ scope: './' });
  });

  it('does not register outside a production build without the dev flag', async () => {
    const { mod, container } = await loadModule({ supported: true });
    mod.initPwa();
    await vi.advanceTimersByTimeAsync(1);
    // Vitest runs with import.meta.env.PROD === false.
    expect(container.register).not.toHaveBeenCalled();
  });

  it('holds the install prompt only after the browser offers one', async () => {
    const { mod } = await loadModule({ supported: false });
    mod.initPwa();
    expect(mod.getPwaState().canInstall).toBe(false);

    const prompt = vi.fn(async () => {});
    const event = Object.assign(new Event('beforeinstallprompt'), {
      prompt,
      userChoice: Promise.resolve({ outcome: 'accepted' as const, platform: 'web' }),
    });
    window.dispatchEvent(event);

    expect(mod.getPwaState().canInstall).toBe(true);
    await expect(mod.promptInstall()).resolves.toBe(true);
    expect(prompt).toHaveBeenCalled();
    expect(mod.getPwaState().canInstall).toBe(false);
  });

  it('reports an update only when a new worker installs over an existing controller', async () => {
    const { mod, container } = await loadModule({ supported: true, devFlag: true });
    const registration = { ...makeTarget(), waiting: null, installing: null, update: vi.fn(async () => {}) };
    container.register.mockResolvedValue(registration);
    container.controller = {};

    mod.initPwa();
    await vi.advanceTimersByTimeAsync(1);
    expect(mod.getPwaState().updateReady).toBe(false);

    const worker = makeTarget() as unknown as FakeWorker;
    worker.state = 'installing';
    registration.installing = worker;
    const onUpdateFound = registration.addEventListener.mock.calls.find(([type]) => type === 'updatefound')?.[1] as Handler;
    expect(onUpdateFound).toBeTypeOf('function');
    onUpdateFound({});

    worker.state = 'installed';
    (worker as unknown as ReturnType<typeof makeTarget>).fire('statechange');
    expect(mod.getPwaState().updateReady).toBe(true);
  });

  it('does not treat the first install as an update', async () => {
    const { mod, container } = await loadModule({ supported: true, devFlag: true });
    const registration = { ...makeTarget(), waiting: null, installing: null, update: vi.fn(async () => {}) };
    container.register.mockResolvedValue(registration);
    container.controller = null;

    mod.initPwa();
    await vi.advanceTimersByTimeAsync(1);

    const worker = makeTarget() as unknown as FakeWorker;
    worker.state = 'installed';
    registration.installing = worker;
    const onUpdateFound = registration.addEventListener.mock.calls.find(([type]) => type === 'updatefound')?.[1] as Handler;
    onUpdateFound({});
    (worker as unknown as ReturnType<typeof makeTarget>).fire('statechange');

    expect(mod.getPwaState().updateReady).toBe(false);
  });

  it('asks the waiting worker to take over when an update is applied', async () => {
    const { mod, container } = await loadModule({ supported: true, devFlag: true });
    const waiting = { postMessage: vi.fn() };
    container.controller = {};
    const registration = { ...makeTarget(), waiting, installing: null, update: vi.fn(async () => {}) };
    container.register.mockResolvedValue(registration);

    mod.initPwa();
    await vi.advanceTimersByTimeAsync(1);
    mod.applyUpdate();

    expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
  });
});

describe('pwa updates in an installed app', () => {
  /**
   * An installed PWA registers nothing of its own — the tab it was installed from
   * already did, and a registration belongs to the origin. If the installed window
   * does not adopt that registration it cannot see a waiting build, and Reload
   * would re-read the page while the new one stayed parked underneath it.
   */
  it('adopts the registration this origin already has', async () => {
    const { mod, container } = await loadModule({ supported: true, standalone: true });
    const waiting = { postMessage: vi.fn() };
    container.controller = {};
    container.getRegistration.mockResolvedValue({ ...makeTarget(), waiting, installing: null, update: vi.fn(async () => {}) });

    mod.initPwa();
    await vi.advanceTimersByTimeAsync(1);

    expect(container.register).not.toHaveBeenCalled();
    expect(container.getRegistration).toHaveBeenCalledTimes(1);
    expect(mod.getPwaState().updateReady).toBe(true);

    // With the adopted registration in hand, applying the update skips waiting
    // rather than merely reloading the old build.
    mod.applyUpdate();
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
  });

  it('registers nothing inside a native shell, and adopts nothing either', async () => {
    const { mod, container } = await loadModule({ supported: true, native: true });
    container.getRegistration.mockResolvedValue({ ...makeTarget(), waiting: { postMessage: vi.fn() }, installing: null, update: vi.fn() });

    mod.initPwa();
    await vi.advanceTimersByTimeAsync(1);

    expect(container.register).not.toHaveBeenCalled();
    expect(container.getRegistration).not.toHaveBeenCalled();
    expect(mod.getPwaState().updateReady).toBe(false);
  });

  it('checks again on a timer, so a window left open is not pinned to one build', async () => {
    const { mod, container } = await loadModule({ supported: true, devFlag: true });
    const update = vi.fn(async () => {});
    container.register.mockResolvedValue({ ...makeTarget(), waiting: null, installing: null, update });

    mod.initPwa();
    await vi.advanceTimersByTimeAsync(1);
    expect(update).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(update).toHaveBeenCalledTimes(1);

    // Returning to the window asks too, but through the same half-hour throttle: a
    // person tabbing away and back must not turn into a request per switch.
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1);
    expect(update).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(update).toHaveBeenCalledTimes(2);
  });

  it('answers a manual check with whether a build is waiting', async () => {
    const { mod, container } = await loadModule({ supported: true, devFlag: true });
    const registration = { ...makeTarget(), waiting: null, installing: null, update: vi.fn(async () => {}) };
    container.register.mockResolvedValue(registration);
    container.controller = {};

    mod.initPwa();
    await vi.advanceTimersByTimeAsync(1);
    expect(await mod.checkShellUpdate()).toBe(false);

    registration.waiting = { postMessage: vi.fn() };
    expect(await mod.checkShellUpdate()).toBe(true);
  });
});
