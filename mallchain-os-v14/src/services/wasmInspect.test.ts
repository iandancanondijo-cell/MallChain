import { describe, expect, test } from 'vitest';
import { MAX_WASM_BYTES, formatBytes, inspectWasm } from './wasmInspect';

/** Unsigned LEB128, the encoding every length in a wasm binary uses. */
function leb(n: number): number[] {
  const out: number[] = [];
  let v = n;
  do {
    const b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) out.push(b | 0x80);
    else out.push(b);
  } while (v !== 0);
  return out;
}

const str = (s: string): number[] => [...leb(s.length), ...Array.from(new TextEncoder().encode(s))];
const section = (id: number, body: number[]): number[] => [id, ...leb(body.length), ...body];
const HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const I32 = 0x7f;
const I64 = 0x7e;

interface FunctionType { params: number[]; results: number[] }
type ExportSpec = [string, number, number];

const ALLOCATE: FunctionType = { params: [I32], results: [I32] };
const REGION: FunctionType = { params: [I32, I32], results: [I32] };
const EMPTY: FunctionType = { params: [], results: [] };
const WRITE: FunctionType = { params: [I32, I32, I32, I32], results: [] };
const WRITE_STATUS: FunctionType = { params: [I32, I32, I32, I32], results: [I32] };
const BALANCE: FunctionType = { params: [I32, I32], results: [I64] };
const PAY: FunctionType = { params: [I32, I32, I64], results: [I32] };
const PULL: FunctionType = { params: [I32, I32, I32, I32, I64], results: [I32] };
const IDENTITY: FunctionType = { params: [], results: [I32] };

/** Every import a contract written against the published MGP-20 ABI uses. */
const DOCUMENTED_HOST_IMPORTS: Array<[string, FunctionType]> = [
  ['db_read', REGION],
  ['db_write', WRITE],
  ['get_balance', BALANCE],
  ['transfer', PAY],
  ['storage_get', REGION],
  ['storage_set', WRITE_STATUS],
  ['mgp20_balance', BALANCE],
  ['mgp20_transfer', PAY],
  ['mgp20_approve', PAY],
  ['mgp20_transfer_from', PULL],
  ['mgp20_allowance', BALANCE],
  ['get_sender', IDENTITY],
  ['get_contract_address', IDENTITY],
];

interface ModuleSpec {
  types?: FunctionType[];
  importModule?: string;
  importName?: string;
  importType?: number;
  importKind?: 'function' | 'memory';
  /** Full import list, overriding importModule/importName/importType/importKind. */
  imports?: Array<[string, FunctionType]>;
  definedTypes?: number[];
  exports?: ExportSpec[];
  memoryPages?: number;
  start?: number;
  version?: number;
  omit?: number[];
  codeCount?: number;
  extra?: number[];
}

/**
 * Builds a section-valid custom-ABI module: env.db_read is imported, four
 * functions are defined, memory is exported, and every callable returns a
 * constant. The inspector does not execute the bodies.
 */
function module(spec: ModuleSpec = {}): Uint8Array {
  const omit = new Set(spec.omit ?? []);
  const baseTypes = spec.types ?? [ALLOCATE, REGION, EMPTY];
  const importKind = spec.importKind ?? 'function';
  // The default fixture imports one env function; `imports` replaces it with a
  // full list, and any type it needs is appended after the base three so the
  // indices definedTypes already uses stay valid.
  const sameType = (a: FunctionType, b: FunctionType) =>
    a.params.length === b.params.length && a.results.length === b.results.length
    && a.params.every((v, i) => v === b.params[i]) && a.results.every((v, i) => v === b.results[i]);
  const types = [...baseTypes];
  const typeIndex = (t: FunctionType): number => {
    const found = types.findIndex((x) => sameType(x, t));
    if (found >= 0) return found;
    types.push(t);
    return types.length - 1;
  };
  const importList: Array<[string, FunctionType]> = spec.imports
    ?? [[spec.importName ?? 'db_read', baseTypes[spec.importType ?? 1]]];
  // Resolve every import's type before the type section is emitted — appending
  // while writing the import section would record a type count that is short by
  // however many signatures only the imports needed.
  const importTypeIndices = importList.map(([, type]) => typeIndex(type));
  const importedFunctions = importKind === 'function' ? importList.length : 0;
  const definedTypes = spec.definedTypes ?? [0, 1, 1, 1];
  const exports = spec.exports ?? [
    ['memory', 2, 0],
    ['allocate', 0, importedFunctions],
    ['_instantiate', 0, importedFunctions + 1],
    ['_execute', 0, importedFunctions + 2],
    ['_query', 0, importedFunctions + 3],
  ];
  const version = spec.version ?? 1;
  const parts: number[] = [0x00, 0x61, 0x73, 0x6d, version & 0xff, (version >>> 8) & 0xff, (version >>> 16) & 0xff, (version >>> 24) & 0xff];

  if (!omit.has(1)) {
    const body = [...leb(types.length)];
    for (const type of types) {
      body.push(0x60, ...leb(type.params.length), ...type.params, ...leb(type.results.length), ...type.results);
    }
    parts.push(...section(1, body));
  }
  if (!omit.has(2)) {
    const body = [...leb(importList.length)];
    importList.forEach(([name], i) => {
      body.push(...str(spec.importModule ?? 'env'), ...str(name));
      if (importKind === 'function') body.push(0, ...leb(importTypeIndices[i]));
      else body.push(2, 0, ...leb(1)); // imported memory, minimum one page
    });
    parts.push(...section(2, body));
  }
  if (!omit.has(3)) {
    parts.push(...section(3, [...leb(definedTypes.length), ...definedTypes.flatMap((index) => leb(index))]));
  }
  if (!omit.has(5)) {
    parts.push(...section(5, [1, 0, ...leb(spec.memoryPages ?? 17)]));
  }
  if (!omit.has(7)) {
    const body = [...leb(exports.length)];
    for (const [name, kind, index] of exports) body.push(...str(name), kind, ...leb(index));
    parts.push(...section(7, body));
  }
  // A start function must have type () -> (). The optional fifth definition in
  // the start-section test supplies exactly that signature.
  if (spec.start !== undefined && !omit.has(8)) parts.push(...section(8, leb(spec.start)));
  if (!omit.has(10)) {
    const body = [...leb(spec.codeCount ?? definedTypes.length)];
    for (const typeIndex of definedTypes) {
      const type = types[typeIndex];
      const opcode = type?.results[0] === I64 ? 0x42 : 0x41;
      const instructions = type?.results.length ? [opcode, 0, 0x0b] : [0x0b];
      body.push(...leb(instructions.length + 1), 0, ...instructions);
    }
    parts.push(...section(10, body));
  }
  if (spec.extra) parts.push(...spec.extra);
  return new Uint8Array(parts);
}

const file = (bytes: Uint8Array, name = 'contract.wasm') => new File([bytes], name, { type: 'application/wasm' });
const errors = (issues: Array<{ level: string; text: string }>) => issues.filter((i) => i.level === 'error').map((i) => i.text);
const warns = (issues: Array<{ level: string; text: string }>) => issues.filter((i) => i.level === 'warn').map((i) => i.text);
const infos = (issues: Array<{ level: string; text: string }>) => issues.filter((i) => i.level === 'info').map((i) => i.text);

describe('a module matching the custom chain ABI', () => {
  test('passes local checks and reports every section, import and export from the bytes', async () => {
    const bytes = module();
    const r = await inspectWasm(file(bytes));

    expect(r.ok).toBe(true);
    expect(errors(r.issues)).toEqual([]);
    expect(r.fileName).toBe('contract.wasm');
    expect(r.bytes).toBe(bytes.length);
    expect(r.version).toBe(1);
    expect(r.sections.map((s) => s.id)).toEqual([1, 2, 3, 5, 7, 10]);
    expect(r.sections.map((s) => s.name)).toEqual(['type', 'import', 'function', 'memory', 'export', 'code']);
    expect(r.importModules).toEqual(['env']);
    expect(r.functionCount).toBe(4);
    expect(r.memoryPages).toBe(17);
    expect(r.exports.find((e) => e.name === 'memory')).toEqual({ name: 'memory', kind: 'memory', index: 0 });
    expect(r.exports.find((e) => e.name === 'allocate')).toEqual({ name: 'allocate', kind: 'function', index: 1 });
    expect(r.exports.find((e) => e.name === '_instantiate')).toEqual({ name: '_instantiate', kind: 'function', index: 2 });
    expect(r.data).toEqual(bytes);
  });

  test('is hashed when WebCrypto is available, and says so when it is not', async () => {
    const r = await inspectWasm(file(module()));
    if (globalThis.crypto?.subtle) {
      expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
      const again = await inspectWasm(file(module()));
      expect(again.sha256).toBe(r.sha256);
      const changed = await inspectWasm(file(module({ memoryPages: 18 })));
      expect(changed.sha256).not.toBe(r.sha256);
    } else {
      expect(r.sha256).toBeNull();
    }
  });
});

describe('files that are not a module', () => {
  test('an empty file is refused', async () => {
    const r = await inspectWasm(file(new Uint8Array(0)));
    expect(r.ok).toBe(false);
    expect(errors(r.issues)[0]).toContain('empty');
  });

  test('a few bytes cannot be a module', async () => {
    const r = await inspectWasm(file(new Uint8Array([0, 97, 115])));
    expect(r.ok).toBe(false);
    expect(errors(r.issues)[0]).toContain('8-byte header');
  });

  test('uploaded Rust source is told to compile first', async () => {
    const source = new TextEncoder().encode('use cosmwasm_std::{entry_point, Response};\n');
    const r = await inspectWasm(file(source, 'lib.rs'));
    expect(r.ok).toBe(false);
    expect(errors(r.issues)[0]).toContain('text, not bytecode');
    expect(errors(r.issues)[0]).toContain('wasm32-unknown-unknown');
  });

  test('binary junk reports the missing magic', async () => {
    const r = await inspectWasm(file(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 1, 2])));
    expect(r.ok).toBe(false);
    expect(errors(r.issues)[0]).toContain('magic bytes');
  });

  test('a future wasm version is refused rather than half-read', async () => {
    const r = await inspectWasm(file(module({ version: 2 })));
    expect(r.ok).toBe(false);
    expect(r.version).toBe(2);
    expect(errors(r.issues)[0]).toContain('version 2 is not supported');
    expect(r.sections).toEqual([]);
  });

  test('a file over the chain limit is refused before any parsing', async () => {
    const r = await inspectWasm(file(new Uint8Array(MAX_WASM_BYTES + 1)));
    expect(r.ok).toBe(false);
    expect(errors(r.issues)[0]).toContain('256 KiB contract limit');
    expect(r.sections).toEqual([]);
  });
});

describe('structural damage', () => {
  test('a truncated download is reported, not thrown', async () => {
    const bytes = module();
    const r = await inspectWasm(file(bytes.subarray(0, bytes.length - 4)));
    expect(r.ok).toBe(false);
    expect(errors(r.issues).join(' ')).toContain('structurally broken');
  });

  test('a section claiming more bytes than exist is reported', async () => {
    const bytes = new Uint8Array([...HEADER, 1, 0x7f, 0x7f, 0x7f, 0x7f, 0x0f]);
    const r = await inspectWasm(file(bytes));
    expect(r.ok).toBe(false);
    expect(errors(r.issues).join(' ')).toMatch(/malformed|more bytes than/);
  });

  test('out-of-order sections are rejected', async () => {
    const bytes = new Uint8Array([...HEADER, ...section(7, [0]), ...section(3, [0])]);
    const r = await inspectWasm(file(bytes));
    expect(r.ok).toBe(false);
    expect(errors(r.issues).join(' ')).toContain('out of order');
  });

  test('repeating a non-custom section is rejected', async () => {
    const bytes = new Uint8Array([...HEADER, ...section(1, [0]), ...section(1, [0])]);
    const r = await inspectWasm(file(bytes));
    expect(r.ok).toBe(false);
    expect(errors(r.issues).join(' ')).toContain('more than once');
  });

  test('repeating custom sections are legal', async () => {
    const bytes = module({ extra: [...section(0, str('producers')), ...section(0, str('name'))] });
    const r = await inspectWasm(file(bytes));
    expect(r.ok).toBe(true);
    expect(r.sections.filter((s) => s.id === 0)).toHaveLength(2);
  });

  test('duplicate export names are rejected', async () => {
    const r = await inspectWasm(file(module({ exports: [['memory', 2, 0], ['memory', 2, 0]] })));
    expect(r.ok).toBe(false);
    expect(errors(r.issues).join(' ')).toContain('appears more than once');
  });

  test('an export pointing at a missing function is rejected', async () => {
    const r = await inspectWasm(file(module({ exports: [['memory', 2, 0], ['allocate', 0, 99]] })));
    expect(r.ok).toBe(false);
    expect(errors(r.issues).join(' ')).toContain('missing function');
  });

  test('function and code counts must agree', async () => {
    const r = await inspectWasm(file(module({ codeCount: 3 })));
    expect(r.ok).toBe(false);
    expect(errors(r.issues).join(' ')).toContain('different function counts');
  });
});

describe('a wasm build that does not match this chain', () => {
  test('standard CosmWasm exports do not satisfy the custom ABI', async () => {
    const r = await inspectWasm(file(module({
      definedTypes: [0, 1, 1, 1, 1, 1],
      exports: [
        ['memory', 2, 0], ['allocate', 0, 1], ['deallocate', 0, 2], ['interface_version_8', 0, 3],
        ['instantiate', 0, 4], ['execute', 0, 5], ['query', 0, 6],
      ],
    })));
    expect(r.ok).toBe(false);
    const text = errors(r.issues).join(' ');
    expect(text).toContain('Missing custom ABI function exports');
    expect(text).toContain('_instantiate');
    expect(text).toContain('_execute');
    expect(text).toContain('_query');
    expect(infos(r.issues).join(' ')).toContain('Standard CosmWasm exports found');
  });

  test('missing custom entry points names every required function', async () => {
    const r = await inspectWasm(file(module({ exports: [['memory', 2, 0], ['_start', 0, 1]] })));
    expect(r.ok).toBe(false);
    const text = errors(r.issues).join(' ');
    expect(text).toContain('allocate');
    expect(text).toContain('_instantiate');
    expect(text).toContain('_execute');
    expect(text).toContain('_query');
  });

  test('a required function with the wrong signature is an error', async () => {
    const r = await inspectWasm(file(module({ definedTypes: [1, 1, 1, 1] })));
    expect(r.ok).toBe(false);
    expect(errors(r.issues).join(' ')).toContain('allocate has signature (i32, i32) -> i32');
    expect(errors(r.issues).join(' ')).toContain('x/wasm calls (i32) -> i32');
  });

  test('no exported memory is an error, not a warning', async () => {
    const r = await inspectWasm(file(module({
      exports: [['allocate', 0, 1], ['_instantiate', 0, 2], ['_execute', 0, 3], ['_query', 0, 4]],
    })));
    expect(r.ok).toBe(false);
    expect(errors(r.issues).join(' ')).toContain('Missing exported memory named “memory”');
  });

  test('no export section is an error', async () => {
    const r = await inspectWasm(file(module({ omit: [7] })));
    expect(r.ok).toBe(false);
    expect(errors(r.issues).join(' ')).toContain('No export section');
  });

  test('no executable sections is an error', async () => {
    const r = await inspectWasm(file(module({ omit: [1, 2, 3, 7, 10] })));
    expect(r.ok).toBe(false);
    expect(errors(r.issues).join(' ')).toContain('no executable code');
  });
});

describe('host imports that would fail to link', () => {
  test('a non-env import is an error', async () => {
    const r = await inspectWasm(file(module({ importModule: 'wasi_snapshot_preview1' })));
    expect(r.ok).toBe(false);
    expect(errors(r.issues).join(' ')).toContain('cannot link');
    expect(errors(r.issues).join(' ')).toContain('only the “env” host module');
  });

  test('an unknown env function is an error naming every registered one', async () => {
    const r = await inspectWasm(file(module({ importName: 'db_delete' })));
    expect(r.ok).toBe(false);
    const text = errors(r.issues).join(' ');
    expect(text).toContain('env.db_delete is not provided');
    for (const [name] of DOCUMENTED_HOST_IMPORTS) expect(text).toContain(name);
  });

  // The defect this replaced: the inspector only knew the four legacy names, so a
  // contract written against the published MGP-20 ABI was reported as unlinkable
  // here even though x/wasm registers those imports today. The Go side pins the
  // same list against the registration table
  // (x/wasm/keeper/host_abi_test.go, TestFrontendInspectorMirrorsTheRegisteredABI).
  test('a contract built on the documented MGP-20 surface links', async () => {
    const r = await inspectWasm(file(module({ imports: DOCUMENTED_HOST_IMPORTS })));
    expect(errors(r.issues)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.importModules).toEqual(['env']);
  });

  test('a documented name with the wrong signature is still an error', async () => {
    const wrong = DOCUMENTED_HOST_IMPORTS.map(([name, type]) =>
      [name, name === 'mgp20_approve' ? REGION : type] as [string, FunctionType]);
    const r = await inspectWasm(file(module({ imports: wrong })));
    expect(r.ok).toBe(false);
    const text = errors(r.issues).join(' ');
    expect(text).toContain('Import env.mgp20_approve has signature (i32, i32) -> i32');
    expect(text).toContain('the host provides (i32, i32, i64) -> i32');
  });

  test('a host function with the wrong signature is an error', async () => {
    const r = await inspectWasm(file(module({ importType: 0 })));
    expect(r.ok).toBe(false);
    expect(errors(r.issues).join(' ')).toContain('Import env.db_read has signature (i32) -> i32');
    expect(errors(r.issues).join(' ')).toContain('the host provides (i32, i32) -> i32');
  });

  test('a non-function env import is an error', async () => {
    const r = await inspectWasm(file(module({ importKind: 'memory', importName: 'memory', omit: [5] })));
    expect(r.ok).toBe(false);
    expect(errors(r.issues).join(' ')).toContain('Import env.memory is a memory');
  });
});

describe('findings that do not pretend to be chain guarantees', () => {
  test('a start section is informational because this inspector does not execute it', async () => {
    const r = await inspectWasm(file(module({ definedTypes: [0, 1, 1, 1, 2], start: 5 })));
    expect(r.ok).toBe(true);
    expect(infos(r.issues).join(' ')).toContain('start section');
    expect(infos(r.issues).join(' ')).toContain('does not execute it');
  });

  test('an oversized initial memory is warned about without claiming an enforced cap', async () => {
    const r = await inspectWasm(file(module({ memoryPages: 1025 })));
    expect(r.ok).toBe(true);
    expect(r.memoryPages).toBe(1025);
    expect(warns(r.issues).join(' ')).toContain('64.1 MiB');
    expect(warns(r.issues).join(' ')).toContain('cannot claim an enforced memory cap');
  });

  test('a module that exports memory is not warned about missing memory', async () => {
    const r = await inspectWasm(file(module()));
    expect(r.exports.some((e) => e.kind === 'memory' && e.name === 'memory')).toBe(true);
    expect(warns(r.issues).join(' ')).not.toContain('No exported memory');
  });

  test('a tiny module is called out as a possible stub', async () => {
    const r = await inspectWasm(file(module()));
    expect(warns(r.issues).join(' ')).toContain('small enough to be a stub');
  });
});

describe('formatBytes', () => {
  test('scales the unit it prints', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KiB');
    expect(formatBytes(3 * 1048576)).toBe('3.00 MiB');
  });
});
