import { useCallback, useEffect, useRef, useState } from 'react';
import { useStoreVersion, toast } from '../../components/ui';
import { inspectWasm, formatBytes, MAX_WASM_BYTES, type WasmInspection } from '../../services/wasmInspect';

const ABI_EXPORTS = new Set(['memory', 'allocate', '_instantiate', '_execute', '_query']);

const BUILD_STEPS = [
  { n: '01', t: 'Install the target', c: 'rustup target add wasm32-unknown-unknown', m: 'Build a freestanding WebAssembly 1.0 module, not a WASI executable.' },
  { n: '02', t: 'Build a custom-ABI contract', c: 'RUSTFLAGS="-C link-arg=-s" cargo build --release --target wasm32-unknown-unknown', m: 'Your crate must export memory, allocate, _instantiate, _execute and _query with the signatures below. A standard CosmWasm build is not compatible as written.' },
  { n: '03', t: 'Shrink the module', c: 'wasm-opt -Oz target/wasm32-unknown-unknown/release/contract.wasm -o contract.wasm', m: 'Optional. The chain rejects bytecode larger than 256 KiB before compilation.' },
  { n: '04', t: 'Inspect locally', c: 'sha256sum contract.wasm', m: 'Drop the file below. The inspector reads the local bytes and checks their structure and exports; it does not execute or upload them.' },
];

/**
 * Local WASM analysis only. The browser's former standard-CosmWasm signing
 * client was incompatible with this chain, so this bench deliberately has no
 * wallet, mnemonic, transaction or broadcast path.
 */
export function WasmLab({ wasm, onInspect }: {
  wasm: WasmInspection | null;
  onInspect: (report: WasmInspection | null) => void;
}) {
  useStoreVersion();
  const [over, setOver] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const cancelled = useRef(false);

  useEffect(() => {
    cancelled.current = false;
    return () => { cancelled.current = true; };
  }, []);

  const takeFile = useCallback(async (file: File | undefined) => {
    if (!file) return;
    setReading(true);
    setError(null);
    try {
      const report = await inspectWasm(file);
      if (cancelled.current) return;
      onInspect(report);
      if (report.ok) toast(`${file.name} inspected — ${formatBytes(report.bytes)}, ${report.exports.length} exports`);
      else toast(report.issues.find((i) => i.level === 'error')?.text.slice(0, 120) || 'The module failed local checks', false);
    } catch (e) {
      if (!cancelled.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!cancelled.current) setReading(false);
    }
  }, [onInspect]);

  const copy = async (value: string, what: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast(`${what} copied`);
    } catch {
      toast('Clipboard is blocked in this browser', false);
    }
  };

  return (
    <div>
      <div className="dh-console">
        <div className="card card-glow bg-gradient-card dh-pane">
          <div className="dh-pane-head">
            <h2>Module</h2>
            <span className="chip" style={{ color: 'var(--dh-magenta)', borderColor: 'rgba(232,121,249,0.4)' }}>local inspection only</span>
          </div>
          <div className="dh-pane-body">
            <input
              ref={fileRef}
              className="dh-file-input"
              type="file"
              accept=".wasm,application/wasm"
              onChange={(e) => { takeFile(e.target.files?.[0]); e.target.value = ''; }}
              aria-label="Choose a compiled .wasm module"
            />
            {!wasm && (
              <div
                className={'dh-drop' + (over ? ' over' : '')}
                onClick={() => fileRef.current?.click()}
                onDragOver={(e) => { e.preventDefault(); setOver(true); }}
                onDragLeave={() => setOver(false)}
                onDrop={(e) => { e.preventDefault(); setOver(false); takeFile(e.dataTransfer.files?.[0]); }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileRef.current?.click(); } }}
              >
                <div className="dh-drop-ico">{reading ? <span className="spin" /> : '⬡'}</div>
                <div className="dh-drop-t">{reading ? 'Reading the module…' : 'Drop a compiled .wasm here'}</div>
                <div className="dh-drop-m">
                  or click to choose a file · max {formatBytes(MAX_WASM_BYTES)}<br />
                  The bytes stay in this tab. Nothing is executed, signed or uploaded.
                </div>
              </div>
            )}

            {wasm && (
              <div className="dh-report">
                <div className="dh-report-head">
                  <span className={'dh-verdict ' + (wasm.ok ? 'ok' : 'bad')}>{wasm.ok ? 'inspection passed' : 'checks failed'}</span>
                  <span className="dh-file-name">{wasm.fileName}</span>
                  <div className="grow" />
                  <button className="btn btn-ghost btn-sm" onClick={() => fileRef.current?.click()}>Replace</button>
                  <button className="btn btn-ghost btn-sm" onClick={() => onInspect(null)}>Remove</button>
                </div>

                <div className="dh-facts">
                  <div className="dh-fact"><div className="dh-fact-k">Size</div><div className="dh-fact-v">{formatBytes(wasm.bytes)}</div></div>
                  <div className="dh-fact"><div className="dh-fact-k">Wasm version</div><div className="dh-fact-v">{wasm.version ?? '—'}</div></div>
                  <div className="dh-fact"><div className="dh-fact-k">Defined functions</div><div className="dh-fact-v">{wasm.functionCount}</div></div>
                  <div className="dh-fact"><div className="dh-fact-k">Initial memory</div><div className="dh-fact-v">{wasm.memoryPages === null ? '—' : `${wasm.memoryPages} pages`}</div></div>
                  <div className="dh-fact"><div className="dh-fact-k">Imports</div><div className="dh-fact-v">{wasm.importModules.join(', ') || 'none'}</div></div>
                  <div className="dh-fact"><div className="dh-fact-k">Exports</div><div className="dh-fact-v">{wasm.exports.length}</div></div>
                </div>

                <div>
                  <h3 className="dh-subhead">SHA-256</h3>
                  {wasm.sha256 ? (
                    <div className="dh-key-secret">
                      <span className="dh-hash grow">{wasm.sha256}</span>
                      <button className="btn btn-ghost btn-sm" onClick={() => copy(wasm.sha256 as string, 'Checksum')}>Copy</button>
                    </div>
                  ) : (
                    <div className="dh-note">Unavailable — this origin has no WebCrypto. Compare the file with <span className="mono">sha256sum</span> locally.</div>
                  )}
                </div>

                {wasm.sections.length > 0 && (
                  <div>
                    <h3 className="dh-subhead">Sections</h3>
                    <div className="dh-sections">
                      {wasm.sections.map((s, i) => (
                        <span className="dh-section-chip" key={`${s.id}-${i}`}>{s.name}{s.count !== undefined ? <> · <b>{s.count}</b></> : null} · {formatBytes(s.bytes)}</span>
                      ))}
                    </div>
                  </div>
                )}

                {wasm.exports.length > 0 && (
                  <div>
                    <h3 className="dh-subhead">Exported symbols</h3>
                    <div className="dh-exports">
                      {wasm.exports.map((x) => (
                        <span className={'dh-export' + (ABI_EXPORTS.has(x.name) ? ' entry' : '')} key={x.name} title={`${x.kind} #${x.index}`}>{x.name}</span>
                      ))}
                    </div>
                  </div>
                )}

                <div>
                  <h3 className="dh-subhead">Findings</h3>
                  <div className="dh-issues">
                    {wasm.issues.length === 0 && <div className="dh-issue dh-issue-info"><span className="dh-issue-mark">·</span><span>No local issues found. This is not a deployment guarantee.</span></div>}
                    {wasm.issues.map((issue, i) => (
                      <div className={'dh-issue dh-issue-' + issue.level} key={i}>
                        <span className="dh-issue-mark">{issue.level === 'error' ? '✕' : issue.level === 'warn' ? '!' : '·'}</span>
                        <span>{issue.text}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
            {error && <div className="dh-error" role="alert" style={{ marginTop: 12 }}>{error}</div>}
          </div>
        </div>

        <div className="card card-glow bg-gradient-card dh-pane">
          <div className="dh-pane-head">
            <h2>Compatibility</h2>
            <span className="chip">signing disabled</span>
          </div>
          <div className="dh-pane-body">
            <div className="dh-note" style={{ marginBottom: 14 }}>
              <b>This lab does not deploy.</b> The former browser client encoded standard <span className="mono">/cosmwasm.wasm.v1.*</span> messages.
              Mallchain registers <span className="mono">/marketplace.wasm.types.v1.*</span> messages with different protobuf fields, so those signatures were not compatible with this chain.
            </div>
            <div className="dh-note" style={{ marginBottom: 14 }}>
              The contract ABI is also custom: export <span className="mono">memory</span>, <span className="mono">allocate(i32) -&gt; i32</span>, and
              <span className="mono"> _instantiate</span>, <span className="mono">_execute</span> and <span className="mono">_query</span>, each <span className="mono">(i32, i32) -&gt; i32</span>.
              Standard CosmWasm exports and the repository's standard mgp20 example do not satisfy that interface as written.
            </div>
            <div className="dh-note" style={{ marginBottom: 14 }}>
              <span className="mono">StoreCode</span> also emits no code-ID event in the inspected keeper path, while the old client expected one.
              A compatible client must resolve the returned code ID and the chain's <span className="mono">wasm_instantiate</span> event correctly.
            </div>
            <div className="dh-note">
              Until that client is implemented and tested, this page cannot ask for a recovery phrase, estimate gas, sign or broadcast.
              Local inspection remains available so developers can check a module's structure, checksum and ABI without claiming it is deployable.
            </div>
          </div>
        </div>
      </div>

      <div className="card mt card-glow bg-gradient-card">
        <div className="sec-title"><h2>Build the module yourself</h2><span className="sub">prepare bytes for local inspection</span></div>
        <div className="dh-note" style={{ marginBottom: 14 }}>
          This page does not compile. No Rust toolchain runs here; run these commands in your own development environment, then inspect the resulting file locally.
        </div>
        <div className="dh-build">
          {BUILD_STEPS.map((s) => (
            <div className="dh-build-step" key={s.n}>
              <div className="dh-build-n">{s.n}</div>
              <div className="dh-build-t">{s.t}</div>
              <div className="dh-build-c">{s.c}</div>
              <div className="dh-build-m">{s.m}</div>
              <button className="btn btn-ghost btn-sm" style={{ marginTop: 9 }} onClick={() => copy(s.c, 'Command')}>Copy</button>
            </div>
          ))}
        </div>
        <div className="dh-note" style={{ marginTop: 12 }}>
          Required exports: <span className="mono">memory</span>, <span className="mono">allocate(i32) -&gt; i32</span>,
          <span className="mono"> _instantiate(i32, i32) -&gt; i32</span>, <span className="mono">_execute(i32, i32) -&gt; i32</span> and
          <span className="mono"> _query(i32, i32) -&gt; i32</span>. The inspector checks those names and signatures, the 256 KiB limit, section structure and host imports.
        </div>
      </div>
    </div>
  );
}
