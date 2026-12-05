/**
 * Local inspection of a compiled .wasm module.
 *
 * Nothing here compiles, uploads, executes or signs. It reads the bytes in this
 * tab, checks their structure, and compares the exported ABI with x/wasm's
 * custom contract interface. `ok` means those local checks passed; it is not a
 * deployment verdict or proof that the chain will accept the module.
 */

export type IssueLevel = 'error' | 'warn' | 'info';

export interface WasmIssue { level: IssueLevel; text: string }

export interface WasmSection { id: number; name: string; bytes: number; count?: number }

export interface WasmExport { name: string; kind: 'function' | 'table' | 'memory' | 'global'; index: number }

export interface WasmInspection {
  /** True when local structural and custom-ABI checks found no errors. */
  ok: boolean;
  fileName: string;
  bytes: number;
  /** Lowercase hex, or null when WebCrypto is unavailable (non-secure origin). */
  sha256: string | null;
  version: number | null;
  sections: WasmSection[];
  exports: WasmExport[];
  /** Distinct import module names, e.g. ["env"]. */
  importModules: string[];
  /** Number of functions defined by the module, excluding imported functions. */
  functionCount: number;
  memoryPages: number | null;
  issues: WasmIssue[];
  /** Retained only for local inspection and checksum/export metadata. */
  data: Uint8Array;
}

const SECTION_NAMES: Record<number, string> = {
  0: 'custom', 1: 'type', 2: 'import', 3: 'function', 4: 'table', 5: 'memory',
  6: 'global', 7: 'export', 8: 'start', 9: 'element', 10: 'code', 11: 'data', 12: 'data count',
};

const EXPORT_KINDS = ['function', 'table', 'memory', 'global'] as const;
const VALUE_TYPES = new Set([0x7f, 0x7e, 0x7d, 0x7c, 0x7b, 0x70, 0x6f]);
const I32 = 0x7f;
const I64 = 0x7e;

/** x/wasm's validated maximum contract bytecode size. */
export const MAX_WASM_BYTES = 256 * 1024;

const REQUIRED_FUNCTIONS: Record<string, { params: number[]; results: number[] }> = {
  allocate: { params: [I32], results: [I32] },
  _instantiate: { params: [I32, I32], results: [I32] },
  _execute: { params: [I32, I32], results: [I32] },
  _query: { params: [I32, I32], results: [I32] },
};

/**
 * The host functions x/wasm actually registers, mirrored from the single
 * `hostABI()` table in `x/wasm/keeper/host.go`. A contract importing anything
 * outside this list fails to link, so this is what the inspector reports.
 *
 * This is a hand-maintained copy, and that is exactly the shape of the bug it
 * used to have (it listed four names while the chain had wired four different
 * ones, so contracts written from the published ABI were rejected here and on
 * chain). `TestFrontendInspectorMirrorsTheRegisteredABI` in
 * `x/wasm/keeper/host_abi_test.go` parses this block and fails if it drifts
 * from the table the runtime registers.
 */
const HOST_FUNCTIONS: Record<string, { params: number[]; results: number[] }> = {
  // Legacy short names — what the first contracts and fixtures import.
  db_read: { params: [I32, I32], results: [I32] },
  db_write: { params: [I32, I32, I32, I32], results: [] },
  get_balance: { params: [I32, I32], results: [I64] },
  transfer: { params: [I32, I32, I64], results: [I32] },
  // Documented names — what new contracts should target.
  storage_get: { params: [I32, I32], results: [I32] },
  storage_set: { params: [I32, I32, I32, I32], results: [I32] },
  mgp20_balance: { params: [I32, I32], results: [I64] },
  mgp20_transfer: { params: [I32, I32, I64], results: [I32] },
  mgp20_approve: { params: [I32, I32, I64], results: [I32] },
  mgp20_transfer_from: { params: [I32, I32, I32, I32, I64], results: [I32] },
  mgp20_allowance: { params: [I32, I32], results: [I64] },
  get_sender: { params: [], results: [I32] },
  get_contract_address: { params: [], results: [I32] },
};

const STANDARD_COSMWASM_EXPORTS = ['instantiate', 'execute', 'query', 'migrate', 'sudo', 'reply', 'interface_version_8', 'deallocate'];

interface FunctionType { params: number[]; results: number[] }

interface WasmImport {
  module: string;
  name: string;
  kind: 'function' | 'table' | 'memory' | 'global';
  signature?: FunctionType;
}

interface WalkedModule {
  sections: WasmSection[];
  exports: WasmExport[];
  imports: WasmImport[];
  importModules: string[];
  functionCount: number;
  memoryPages: number | null;
  exportSignatures: Map<string, FunctionType>;
}

class Cursor {
  private pos = 0;
  constructor(private readonly buf: Uint8Array) {}

  get offset(): number { return this.pos; }
  get remaining(): number { return this.buf.length - this.pos; }

  byte(): number {
    if (this.pos >= this.buf.length) throw new Error('the file ends in the middle of a section');
    return this.buf[this.pos++];
  }

  /** Unsigned LEB128, capped at 5 bytes so a corrupt length cannot loop forever. */
  u32(): number {
    let result = 0;
    for (let i = 0; i < 5; i++) {
      const b = this.byte();
      result |= (b & 0x7f) << (7 * i);
      if ((b & 0x80) === 0) return result >>> 0;
    }
    throw new Error('a length field in this file is malformed');
  }

  take(n: number): Uint8Array {
    if (n < 0 || this.pos + n > this.buf.length) throw new Error('a section claims more bytes than the file contains');
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  string(): string {
    return new TextDecoder('utf-8', { fatal: false }).decode(this.take(this.u32()));
  }
}

function valueType(c: Cursor): number {
  const type = c.byte();
  if (!VALUE_TYPES.has(type)) throw new Error(`unsupported value type 0x${type.toString(16)}`);
  return type;
}

function readFunctionType(c: Cursor): FunctionType {
  if (c.byte() !== 0x60) throw new Error('a type entry is not a function type');
  const paramCount = c.u32();
  const params: number[] = [];
  for (let i = 0; i < paramCount; i++) params.push(valueType(c));
  const resultCount = c.u32();
  const results: number[] = [];
  for (let i = 0; i < resultCount; i++) results.push(valueType(c));
  return { params, results };
}

function readLimits(c: Cursor): { initial: number; maximum: number | null } {
  const flags = c.byte();
  if ((flags & ~0x03) !== 0) throw new Error(`unsupported limits flags 0x${flags.toString(16)}`);
  const initial = c.u32();
  const hasMaximum = (flags & 0x01) !== 0 || (flags & 0x02) !== 0;
  const maximum = hasMaximum ? c.u32() : null;
  if (maximum !== null && maximum < initial) throw new Error('a memory limit declares a maximum below its initial size');
  return { initial, maximum };
}

function sameSignature(a: FunctionType | undefined, b: FunctionType): boolean {
  return !!a
    && a.params.length === b.params.length
    && a.results.length === b.results.length
    && a.params.every((v, i) => v === b.params[i])
    && a.results.every((v, i) => v === b.results[i]);
}

function signatureText(signature: FunctionType): string {
  const names: Record<number, string> = { [I32]: 'i32', [I64]: 'i64', 0x7d: 'f32', 0x7c: 'f64', 0x7b: 'v128', 0x70: 'funcref', 0x6f: 'externref' };
  return `(${signature.params.map((v) => names[v] || `0x${v.toString(16)}`).join(', ')}) -> ${signature.results.map((v) => names[v] || `0x${v.toString(16)}`).join(', ') || 'void'}`;
}

async function sha256Hex(data: Uint8Array): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  try {
    const digest = await subtle.digest('SHA-256', data as unknown as ArrayBuffer);
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

/** Walks the section list and resolves exported function signatures. */
function readSections(data: Uint8Array): WalkedModule {
  const c = new Cursor(data);
  c.take(8); // magic + version, already checked by the caller

  const sections: WasmSection[] = [];
  const exports: WasmExport[] = [];
  const imports: WasmImport[] = [];
  const importModules = new Set<string>();
  const types: FunctionType[] = [];
  const importedFunctionTypes: number[] = [];
  const definedFunctionTypes: number[] = [];
  const exportSignatures = new Map<string, FunctionType>();
  let memoryPages: number | null = null;
  let codeCount: number | null = null;
  let lastId = 0;

  while (c.remaining > 0) {
    const id = c.byte();
    const size = c.u32();
    const body = c.take(size);
    const section: WasmSection = { id, name: SECTION_NAMES[id] ?? `unknown (${id})`, bytes: size };
    sections.push(section);

    // Custom sections may repeat anywhere; every other section is ordered and unique.
    if (id !== 0) {
      if (id < lastId) throw new Error(`section ${section.name} appears out of order — the file is not a valid module`);
      if (id === lastId) throw new Error(`section ${section.name} appears more than once`);
      lastId = id;
    }

    const b = new Cursor(body);
    if (id === 1) {
      const n = b.u32();
      section.count = n;
      for (let i = 0; i < n; i++) types.push(readFunctionType(b));
    } else if (id === 2) {
      const n = b.u32();
      section.count = n;
      for (let i = 0; i < n; i++) {
        const module = b.string();
        const name = b.string();
        importModules.add(module);
        const kind = b.byte();
        if (kind === 0) {
          const typeIndex = b.u32();
          if (typeIndex >= types.length) throw new Error(`import ${module}.${name} refers to a missing function type`);
          importedFunctionTypes.push(typeIndex);
          imports.push({ module, name, kind: 'function', signature: types[typeIndex] });
        } else if (kind === 1) {
          valueType(b); // table element type
          readLimits(b);
          imports.push({ module, name, kind: 'table' });
        } else if (kind === 2) {
          readLimits(b);
          imports.push({ module, name, kind: 'memory' });
        } else if (kind === 3) {
          valueType(b);
          b.byte(); // mutability
          imports.push({ module, name, kind: 'global' });
        } else {
          throw new Error(`unknown import kind ${kind}`);
        }
      }
    } else if (id === 3) {
      const n = b.u32();
      section.count = n;
      for (let i = 0; i < n; i++) {
        const typeIndex = b.u32();
        if (typeIndex >= types.length) throw new Error('a defined function refers to a missing function type');
        definedFunctionTypes.push(typeIndex);
      }
    } else if (id === 5) {
      const n = b.u32();
      section.count = n;
      if (n > 0) memoryPages = readLimits(b).initial;
    } else if (id === 7) {
      const n = b.u32();
      section.count = n;
      const seen = new Set<string>();
      for (let i = 0; i < n; i++) {
        const name = b.string();
        if (seen.has(name)) throw new Error(`export name “${name}” appears more than once`);
        seen.add(name);
        const kind = b.byte();
        const index = b.u32();
        if (kind > 3) throw new Error(`unknown export kind ${kind}`);
        exports.push({ name, kind: EXPORT_KINDS[kind], index });
      }
    } else if (id === 10) {
      codeCount = b.u32();
      section.count = codeCount;
    }
  }

  if (codeCount !== null && codeCount !== definedFunctionTypes.length) {
    throw new Error('the function and code sections declare different function counts');
  }

  const allFunctionTypes = [...importedFunctionTypes, ...definedFunctionTypes];
  for (const exp of exports) {
    if (exp.kind !== 'function') continue;
    const typeIndex = allFunctionTypes[exp.index];
    if (typeIndex === undefined) throw new Error(`export ${exp.name} refers to a missing function`);
    exportSignatures.set(exp.name, types[typeIndex]);
  }

  return {
    sections,
    exports,
    imports,
    importModules: [...importModules],
    functionCount: definedFunctionTypes.length,
    memoryPages,
    exportSignatures,
  };
}

/**
 * Reads a .wasm file and reports what is actually in it. Never throws for a bad
 * file — a rejected upload is a normal outcome and belongs in `issues`.
 */
export async function inspectWasm(file: File): Promise<WasmInspection> {
  const data = new Uint8Array(await file.arrayBuffer());
  const issues: WasmIssue[] = [];
  const base: WasmInspection = {
    ok: false, fileName: file.name, bytes: data.length, sha256: null, version: null,
    sections: [], exports: [], importModules: [], functionCount: 0, memoryPages: null,
    issues, data,
  };

  if (data.length === 0) {
    issues.push({ level: 'error', text: 'That file is empty.' });
    return base;
  }
  if (data.length > MAX_WASM_BYTES) {
    issues.push({ level: 'error', text: `${data.length.toLocaleString()} bytes exceeds the chain's 256 KiB contract limit. Build with --release and strip the module.` });
    return base;
  }
  if (data.length < 8) {
    issues.push({ level: 'error', text: 'Too short to be a WebAssembly module — a .wasm file starts with an 8-byte header.' });
    return base;
  }

  const magicOk = data[0] === 0x00 && data[1] === 0x61 && data[2] === 0x73 && data[3] === 0x6d;
  if (!magicOk) {
    const head = new TextDecoder('utf-8', { fatal: false }).decode(data.subarray(0, 24));
    issues.push({
      level: 'error',
      text: /[\x20-\x7e]{6,}/.test(head)
        ? `This is text, not bytecode (it starts “${head.slice(0, 16).trim()}”). Compile it for wasm32-unknown-unknown first.`
        : 'Missing the \\0asm magic bytes — this is not a WebAssembly module.',
    });
    return base;
  }

  const version = data[4] | (data[5] << 8) | (data[6] << 16) | (data[7] << 24);
  base.version = version >>> 0;
  if (base.version !== 1) {
    issues.push({ level: 'error', text: `WebAssembly version ${base.version} is not supported — the chain runs version 1 modules.` });
    return base;
  }

  base.sha256 = await sha256Hex(data);

  let walked: WalkedModule;
  try {
    walked = readSections(data);
  } catch (e) {
    issues.push({ level: 'error', text: `The module is structurally broken: ${(e as Error).message}.` });
    return base;
  }

  base.sections = walked.sections;
  base.exports = walked.exports;
  base.importModules = walked.importModules;
  base.functionCount = walked.functionCount;
  base.memoryPages = walked.memoryPages;

  const hasSection = (id: number) => walked.sections.some((s) => s.id === id);
  const functionExports = new Set(walked.exports.filter((e) => e.kind === 'function').map((e) => e.name));

  if (!hasSection(1) || !hasSection(3) || !hasSection(10)) {
    issues.push({ level: 'error', text: 'No type/function/code sections — this module contains no executable code.' });
  }
  if (!hasSection(7)) {
    issues.push({ level: 'error', text: 'No export section, so x/wasm has no entry point to call.' });
  }

  const missing = Object.keys(REQUIRED_FUNCTIONS).filter((name) => !functionExports.has(name));
  if (missing.length) {
    issues.push({ level: 'error', text: `Missing custom ABI function export${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}. Standard CosmWasm entry points do not satisfy this chain.` });
  }
  for (const [name, expected] of Object.entries(REQUIRED_FUNCTIONS)) {
    const actual = walked.exportSignatures.get(name);
    if (actual && !sameSignature(actual, expected)) {
      issues.push({ level: 'error', text: `${name} has signature ${signatureText(actual)}; x/wasm calls ${signatureText(expected)}.` });
    }
  }

  if (!walked.exports.some((e) => e.kind === 'memory' && e.name === 'memory')) {
    issues.push({ level: 'error', text: 'Missing exported memory named “memory”. x/wasm reads and writes the contract’s linear memory through that export.' });
  }

  for (const imp of walked.imports) {
    if (imp.module !== 'env') {
      issues.push({ level: 'error', text: `Import ${imp.module}.${imp.name} cannot link: x/wasm provides only the “env” host module.` });
      continue;
    }
    if (imp.kind !== 'function') {
      issues.push({ level: 'error', text: `Import env.${imp.name} is a ${imp.kind}; the chain’s env module provides functions only.` });
      continue;
    }
    const expected = HOST_FUNCTIONS[imp.name];
    if (!expected) {
      issues.push({ level: 'error', text: `Import env.${imp.name} is not provided by this chain. Available host functions: ${Object.keys(HOST_FUNCTIONS).join(', ')}.` });
      continue;
    }
    const actual = imp.signature;
    if (actual && !sameSignature(actual, expected)) {
      issues.push({ level: 'error', text: `Import env.${imp.name} has signature ${signatureText(actual)}; the host provides ${signatureText(expected)}.` });
    }
  }

  const standard = STANDARD_COSMWASM_EXPORTS.filter((name) => functionExports.has(name));
  if (standard.length) {
    issues.push({ level: 'info', text: `Standard CosmWasm exports found (${standard.join(', ')}). They do not replace the required custom _instantiate, _execute and _query exports.` });
  }
  if (walked.sections.some((s) => s.id === 8)) {
    issues.push({ level: 'info', text: 'Has a start section, which runs when the module is instantiated. This inspector does not execute it.' });
  }
  if (walked.memoryPages !== null && walked.memoryPages > 1024) {
    issues.push({ level: 'warn', text: `Declares ${(walked.memoryPages * 64 / 1024).toFixed(1)} MiB of initial memory. MaxWasmMemoryPages is declared but not applied through runtime configuration, so this inspector cannot claim an enforced memory cap.` });
  }
  if (data.length < 2048) {
    issues.push({ level: 'warn', text: `Only ${data.length} bytes — small enough to be a stub rather than a compiled contract.` });
  }
  if (walked.sections.some((s) => s.id === 0 && s.bytes > data.length * 0.5)) {
    issues.push({ level: 'info', text: 'Most of the file is custom sections (debug info / producers). Run wasm-opt or strip to reduce its byte size.' });
  }

  base.ok = !issues.some((i) => i.level === 'error');
  return base;
}

export const formatBytes = (n: number): string =>
  n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(2)} MiB`;
