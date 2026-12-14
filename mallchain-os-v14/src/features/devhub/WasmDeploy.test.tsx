/**
 * The WASM lab is an inspector, not a deployment bench.
 *
 * The fixture below matches x/wasm's custom ABI. These tests use the real
 * inspector and pin that the page never offers a recovery phrase, confirmation,
 * signing, broadcast or console hand-off.
 */
import { useState } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { WasmLab } from './WasmDeploy';
import { ToastHost } from '../../components/ui';
import { formatBytes, MAX_WASM_BYTES, type WasmInspection } from '../../services/wasmInspect';

vi.mock('./devhub.css', () => ({}));

const confirmMock = vi.fn<(message?: string) => boolean>();
const PHRASE = 'a recovery phrase that must never be printed';

function leb(n: number): number[] {
  const out: number[] = [];
  let v = n;
  do {
    const b = v & 0x7f;
    v >>>= 7;
    out.push(v !== 0 ? b | 0x80 : b);
  } while (v !== 0);
  return out;
}
const str = (s: string) => [...leb(s.length), ...Array.from(new TextEncoder().encode(s))];
const section = (id: number, body: number[]) => [id, ...leb(body.length), ...body];

/** A section-valid module with env.db_read and the chain's four custom exports. */
function moduleBytes(standardCosmWasm = false): Uint8Array {
  const definedTypes = standardCosmWasm ? [0, 1, 1, 1, 1, 1] : [0, 1, 1, 1];
  const names: Array<[string, number, number]> = standardCosmWasm
    ? [
      ['memory', 2, 0], ['allocate', 0, 1], ['deallocate', 0, 2], ['interface_version_8', 0, 3],
      ['instantiate', 0, 4], ['execute', 0, 5], ['query', 0, 6],
    ]
    : [
      ['memory', 2, 0], ['allocate', 0, 1], ['_instantiate', 0, 2],
      ['_execute', 0, 3], ['_query', 0, 4],
    ];
  const exports = [...leb(names.length)];
  for (const [name, kind, index] of names) exports.push(...str(name), kind, ...leb(index));
  const code = [...leb(definedTypes.length)];
  for (let i = 0; i < definedTypes.length; i++) code.push(3, 0, 0x41, 0, 0x0b);
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, [
      3,
      0x60, 1, 0x7f, 1, 0x7f,
      0x60, 2, 0x7f, 0x7f, 1, 0x7f,
      0x60, 0, 0,
    ]),
    ...section(2, [1, ...str('env'), ...str('db_read'), 0, 1]),
    ...section(3, [...leb(definedTypes.length), ...definedTypes]),
    ...section(5, [1, 0, 17]),
    ...section(7, exports),
    ...section(10, code),
  ]);
}

const BYTES = moduleBytes();
const wasmFile = (bytes: Uint8Array = BYTES, name = 'counter.wasm') => new File([bytes], name, { type: 'application/wasm' });

let onInspect = vi.fn();

function Harness({ initial = null }: { initial?: WasmInspection | null }) {
  const [wasm, setWasm] = useState<WasmInspection | null>(initial);
  return <WasmLab wasm={wasm} onInspect={(r) => { onInspect(r); setWasm(r); }} />;
}

function mount(initial: WasmInspection | null = null) {
  return render(<><Harness initial={initial} /><ToastHost /></>);
}

async function drop(file = wasmFile()) {
  const input = screen.getByLabelText('Choose a compiled .wasm module');
  await act(async () => { fireEvent.change(input, { target: { files: [file] } }); });
  // Wait for the report THIS file produced, not for any report: dropping a second
  // module while the first one's card is still mounted satisfied a bare
  // ".dh-report exists" check, so the assertions after it read the previous
  // inspection — green on its own, flaky under parallel load.
  await waitFor(() => expect(screen.getByText(file.name)).toBeTruthy());
}

const report = (): WasmInspection => onInspect.mock.calls[onInspect.mock.calls.length - 1][0] as WasmInspection;
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  onInspect = vi.fn();
  Object.defineProperty(window, 'confirm', { value: confirmMock, configurable: true, writable: true });
  confirmMock.mockReturnValue(true);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true, writable: true });
});

describe('what the page admits', () => {
  test('it says plainly that it neither compiles nor deploys', () => {
    mount();
    expect(screen.getByText(/This page does not compile/)).toBeTruthy();
    expect(screen.getByText(/No Rust toolchain runs here/)).toBeTruthy();
    expect(screen.getByText(/This lab does not deploy/)).toBeTruthy();
    expect(screen.getByText('signing disabled')).toBeTruthy();
  });

  test('it names the incompatible message families instead of implying standard CosmWasm support', () => {
    mount();
    expect(document.body.textContent).toContain('/cosmwasm.wasm.v1.*');
    expect(document.body.textContent).toContain('/marketplace.wasm.types.v1.*');
    expect(document.body.textContent).toContain('contract ABI is also custom');
    expect(document.body.textContent).toContain('mgp20');
    expect(document.body.textContent).toContain('emits no code-ID event');
  });

  test('the build steps are commands you can actually run, each copyable', () => {
    mount();
    expect(screen.getByText('rustup target add wasm32-unknown-unknown')).toBeTruthy();
    expect(screen.getByText(/cargo build --release --target wasm32-unknown-unknown/)).toBeTruthy();
    expect(screen.getByText(/wasm-opt -Oz/)).toBeTruthy();
    expect(screen.getByText('sha256sum contract.wasm')).toBeTruthy();
    const steps = document.querySelectorAll('.dh-build-step');
    expect(steps.length).toBe(4);
    fireEvent.click(steps[0].querySelector('button') as HTMLButtonElement);
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('rustup target add wasm32-unknown-unknown');
  });

  test('it never points at the unpublished SDK packages', () => {
    mount();
    expect(document.body.textContent).not.toContain('@mallchain/sdk');
    expect(document.body.textContent).not.toContain('pip install mallchain');
  });

  test('the drop zone states the real limit and that the bytes stay local', () => {
    mount();
    expect(screen.getByText('Drop a compiled .wasm here')).toBeTruthy();
    expect(document.querySelector('.dh-drop-m')?.textContent).toContain(`max ${formatBytes(MAX_WASM_BYTES)}`);
    expect(screen.getByText(/The bytes stay in this tab. Nothing is executed, signed or uploaded/)).toBeTruthy();
  });

  test('the required custom exports and signatures are named', () => {
    mount();
    for (const name of ['memory', 'allocate(i32) -> i32', '_instantiate(i32, i32) -> i32', '_execute(i32, i32) -> i32', '_query(i32, i32) -> i32']) {
      expect(document.body.textContent).toContain(name);
    }
    expect(document.body.textContent).not.toContain('interface_version_8');
  });
});

describe('inspecting a module', () => {
  test('choosing a valid file reports the bytes, not a canned deployment summary', async () => {
    mount();
    await drop();
    const r = report();
    expect(r.ok).toBe(true);
    expect(r.fileName).toBe('counter.wasm');
    expect(r.bytes).toBe(BYTES.length);
    expect(r.functionCount).toBe(4);
    expect(r.memoryPages).toBe(17);
    expect(r.importModules).toEqual(['env']);
    expect(screen.getByText('inspection passed')).toBeTruthy();
    expect(screen.getByText(formatBytes(BYTES.length))).toBeTruthy();
    expect(screen.getByText('17 pages')).toBeTruthy();
    expect(screen.getByText(/counter\.wasm inspected/)).toBeTruthy();
    expect(document.querySelector('.dh-report')?.textContent).not.toMatch(/deployment succeeded|instantiated|txHash/i);
  });

  test('the export table is listed and the custom entry points are marked', async () => {
    mount();
    await drop();
    const marked = Array.from(document.querySelectorAll('.dh-export.entry')).map((n) => n.textContent);
    expect(marked).toEqual(expect.arrayContaining(['memory', 'allocate', '_instantiate', '_execute', '_query']));
    expect(document.querySelectorAll('.dh-export').length).toBe(5);
    expect(document.querySelectorAll('.dh-section-chip').length).toBe(6);
  });

  test('a dropped file takes the same path as a chosen one', async () => {
    mount();
    const zone = screen.getByText('Drop a compiled .wasm here').closest('.dh-drop') as HTMLElement;
    await act(async () => { fireEvent.drop(zone, { dataTransfer: { files: [wasmFile(BYTES, 'dropped.wasm')] } }); });
    await waitFor(() => expect(report().fileName).toBe('dropped.wasm'));
    expect(report().ok).toBe(true);
  });

  test('dragging over highlights the zone and leaving clears it', () => {
    mount();
    const zone = screen.getByText('Drop a compiled .wasm here').closest('.dh-drop') as HTMLElement;
    fireEvent.dragOver(zone);
    expect(zone.className).toContain('over');
    fireEvent.dragLeave(zone);
    expect(zone.className).not.toContain('over');
  });

  test('Rust source is refused with the instruction to build it first', async () => {
    mount();
    await drop(wasmFile(new TextEncoder().encode('fn main() {}'), 'lib.rs'));
    expect(report().ok).toBe(false);
    expect(screen.getByText('checks failed')).toBeTruthy();
    expect(document.querySelector('.dh-issues')?.textContent).toContain('wasm32-unknown-unknown');
  });

  test('a standard CosmWasm module is reported as incompatible, not deployable', async () => {
    mount();
    await drop(wasmFile(moduleBytes(true), 'standard.wasm'));
    expect(report().ok).toBe(false);
    expect(document.querySelector('.dh-issues')?.textContent).toContain('Missing custom ABI function exports');
    expect(document.querySelector('.dh-issues')?.textContent).toContain('Standard CosmWasm exports found');
  });

  test('a module missing its entry points is rejected and told which ones', async () => {
    mount();
    const bytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...section(1, [1, 0x60, 0, 0])]);
    await drop(wasmFile(bytes, 'empty.wasm'));
    expect(report().ok).toBe(false);
    expect(document.querySelector('.dh-issues')?.textContent).toContain('allocate');
    expect(document.querySelector('.dh-issues')?.textContent).toContain('_instantiate');
  });

  test('the checksum is shown, or its absence is explained — never faked', async () => {
    mount();
    await drop();
    const r = report();
    if (r.sha256) {
      expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(screen.getByText(r.sha256)).toBeTruthy();
      fireEvent.click(within(document.querySelector('.dh-key-secret') as HTMLElement).getByRole('button', { name: 'Copy' }));
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(r.sha256);
    } else {
      expect(screen.getByText(/this origin has no WebCrypto/)).toBeTruthy();
      expect(screen.getByText('sha256sum')).toBeTruthy();
    }
  });

  test('Remove clears the report and returns the drop zone', async () => {
    mount();
    await drop();
    fireEvent.click(button('Remove'));
    expect(onInspect).toHaveBeenLastCalledWith(null);
    expect(screen.getByText('Drop a compiled .wasm here')).toBeTruthy();
    expect(document.querySelector('.dh-report')).toBeNull();
  });

  test('a second file replaces the first rather than stacking reports', async () => {
    mount();
    await drop();
    await drop(wasmFile(BYTES, 'second.wasm'));
    expect(document.querySelectorAll('.dh-report').length).toBe(1);
    expect(screen.getByText('second.wasm')).toBeTruthy();
    expect(screen.queryByText('counter.wasm')).toBeNull();
  });
});

describe('there is no signing path', () => {
  test('no wallet, label, init-message, upload or console hand-off controls exist', async () => {
    mount();
    await drop();
    for (const name of ['Store code only', 'Store & instantiate', 'store wasm', 'deploy label …', 'Call it in the console']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryByLabelText('Instance label')).toBeNull();
    expect(screen.queryByLabelText('Instantiate message (JSON)')).toBeNull();
    expect(screen.queryByText('Or drive it from a sentence')).toBeNull();
    expect(document.body.textContent).not.toContain(PHRASE);
    expect(confirmMock).not.toHaveBeenCalled();
  });
});
