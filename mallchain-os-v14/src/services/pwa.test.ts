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

async function loadModule(options: { supported: boolean; devFlag?: boolean }) {
  vi.resetModules();
  if (options.devFlag) localStorage.setItem('mallchain_sw_dev', '1');
  else localStorage.removeItem('mallchain_sw_dev');

  const container = {
    ...makeTarget(),
    controller: null as unknown,
    register: vi.fn(),
  };

  if (options.supported) {
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container });
  } else {
    delete (navigator as unknown as Record<string, unknown>).serviceWorker;
  }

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
    await vi.runAllTimersAsync();

    expect(container.register).toHaveBeenCalledTimes(1);
    const [url, opts] = container.register.mock.calls[0];
    expect(String(url)).toMatch(/\/sw\.js$/);
    expect(opts).toEqual({ scope: './' });
  });

  it('does not register outside a production build without the dev flag', async () => {
    const { mod, container } = await loadModule({ supported: true });
    mod.initPwa();
    await vi.runAllTimersAsync();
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
    await vi.runAllTimersAsync();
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
    await vi.runAllTimersAsync();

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
    await vi.runAllTimersAsync();
    mod.applyUpdate();

    expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
  });
});
