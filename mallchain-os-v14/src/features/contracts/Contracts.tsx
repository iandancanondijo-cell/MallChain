import { useCallback, useEffect, useState } from 'react';
import { store } from '../../store/store';
import { useStoreVersion, toast, Modal } from '../../components/ui';
import { contractsApi, type ContractOfferStatus, type ContractRecord } from '../../services/contractsApi';
import { requestMnemonic } from '../../services/mnemonicAccess';
import { deployContract, executeContract, queryContract, WasmTxError } from '../../services/wasmTx';
import { MAX_WASM_CODE_SIZE } from '../../services/wasmProto';

const fmtDate = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString() : null);

/**
 * What the record stores as its `code`. The bytes themselves live on the chain
 * under the code id, so the record keeps a provenance line instead of a copy of
 * the module: size plus sha256 identifies exactly the file that was uploaded,
 * which is what a later re-deploy has to match to reuse the same code id.
 */
async function describeModule(bytes: Uint8Array): Promise<string> {
  const size = `${bytes.length.toLocaleString()} bytes`;
  if (!globalThis.crypto?.subtle) return `wasm module, ${size}`;
  try {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    return `wasm module, ${size}, sha256 ${hex}`;
  } catch {
    return `wasm module, ${size}`;
  }
}

/** `{ "tip": { "to": … } }` from an action name plus its JSON arguments. */
function parseArgs(raw: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const text = raw.trim();
  if (!text) return { ok: true, value: {} };
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Arguments must be a JSON object, like {"to":"mall1…","amount":5}' };
    }
    return { ok: true, value: parsed };
  } catch (e) {
    return { ok: false, error: `That is not JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * One sentence per offer state. A contract that was never shared returns null
 * rather than a sentence about an offer that never happened.
 */
function offerSentence(c: ContractRecord): { label: string; detail: string } | null {
  const status: ContractOfferStatus = c.offerStatus ?? '';
  const to = c.counterpartyAddress || 'the account you named';
  const on = fmtDate(c.respondedAt || c.offeredAt);
  switch (status) {
    case 'offered':
      return { label: `Offered to ${to}`, detail: `waiting on their answer${on ? `, sent ${on}` : ''}. Nothing about the contract changes until they accept.` };
    case 'accepted':
      return { label: `Accepted by ${to}`, detail: `${on ? `on ${on}. ` : ''}Mallchain records that they took it on; accepting signed no transaction.` };
    case 'declined':
      return { label: `Declined by ${to}`, detail: `${on ? `on ${on}. ` : ''}You can offer this contract record to another account.` };
    case 'revoked':
      return { label: 'Offer withdrawn', detail: `${on ? `on ${on} ` : ''}before they answered.` };
    default:
      return null;
  }
}

const NO_CHAIN_ADDRESS_TEXT = 'no recorded chain address';

/**
 * A record may carry no address because nothing was broadcast, or because the
 * instantiate transaction could not be found on the node when the record was
 * written. Say what the record contains instead of inventing an address.
 */
function AddressChip({ contract }: { contract: ContractRecord }) {
  if (!contract.address) {
    return (
      <span
        className="chip"
        style={{ fontSize: 11, marginLeft: 8, opacity: 0.75 }}
        title="No chain address is recorded for this contract record."
      >
        {NO_CHAIN_ADDRESS_TEXT}
      </span>
    );
  }
  return (
    <span
      className="chip mono"
      style={{ fontSize: 11, marginLeft: 8 }}
      title="Address taken from the contract_address attribute of this instance's wasm_instantiate event."
    >
      {contract.address}
    </span>
  );
}

/**
 * Contract records, off-chain offers, and the chain itself: a deploy runs
 * MsgStoreCode then MsgInstantiateContract signed on this device, and the address
 * recorded is the one the chain emitted. Records whose instantiate never
 * happened legitimately carry a null address, and those show as such.
 */
export default function Contracts() {
  useStoreVersion();
  const st = store.state;
  const address = st.wallet.address as string;
  const [contracts, setContracts] = useState<ContractRecord[] | null>(null);
  const [offers, setOffers] = useState<ContractRecord[] | null>(null);
  const [offersError, setOffersError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<'share' | 'deploy' | 'call' | null>(null);
  const [active, setActive] = useState<ContractRecord | null>(null);
  const [busy, setBusy] = useState(false);
  const [shareTo, setShareTo] = useState('');
  const [shareNote, setShareNote] = useState('');
  const [shareError, setShareError] = useState<string | null>(null);
  // Deployment. The module is picked as a file: its bytes are what gets stored,
  // so there is no way to describe a contract the chain never received.
  const [form, setForm] = useState({ name: '', description: '', label: '', init: '{}', file: null as File | null });
  const [deployError, setDeployError] = useState<string | null>(null);
  const [deployStep, setDeployStep] = useState<string | null>(null);
  // Running or reading an instance: one dialog, two shapes of answer.
  const [call, setCall] = useState<{ mode: 'run' | 'read'; action: string; args: string }>({ mode: 'run', action: '', args: '{}' });
  const [callError, setCallError] = useState<string | null>(null);
  const [callResult, setCallResult] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setOffersError(null);
    const [mine, incoming] = await Promise.all([contractsApi.list(), contractsApi.offers()]);
    if (mine.ok && mine.data) setContracts(mine.data);
    else setError(mine.error || 'Failed to load contracts');
    // An offer read that failed is not "nothing is waiting", so it keeps its
    // own error slot instead of an empty list.
    if (incoming.ok) setOffers(incoming.data || []);
    else {
      setOffers(null);
      setOffersError(incoming.error || 'Failed to load contract offers');
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const share = async () => {
    if (!active) return;
    if (!shareTo.trim()) return toast('Enter the wallet address to share with', false);
    setBusy(true);
    setShareError(null);
    const res = await contractsApi.share(active._id, shareTo.trim(), shareNote.trim() || undefined);
    setBusy(false);
    if (res.ok) {
      toast(`Offered to ${shareTo.trim()} — they have to accept it themselves`);
      setOpen(null);
      setShareTo('');
      setShareNote('');
      load();
    } else {
      // The server owns the reason (no account has that address linked, own
      // account, already accepted), so it is shown as it answered.
      setShareError(res.error || 'Could not share this contract');
    }
  };

  const respond = async (c: ContractRecord, action: 'accept' | 'decline') => {
    setBusy(true);
    const res = action === 'accept' ? await contractsApi.accept(c._id) : await contractsApi.decline(c._id);
    setBusy(false);
    if (res.ok) toast(action === 'accept' ? `Accepted ${c.name}` : `Declined ${c.name}`);
    else toast(res.error || 'Could not record your answer', false);
    load();
  };

  const revoke = async (c: ContractRecord) => {
    setBusy(true);
    const res = await contractsApi.revoke(c._id);
    setBusy(false);
    if (res.ok) toast('Offer withdrawn');
    else toast(res.error || 'Could not withdraw the offer', false);
    load();
  };

  const openDeploy = () => {
    setForm({ name: '', description: '', label: '', init: '{}', file: null });
    setDeployError(null);
    setDeployStep(null);
    setOpen('deploy');
  };

  /**
   * Store the module, instantiate it, then ask Mallchain to record what the
   * chain produced. The address is never one this browser proposed: /deploy reads
   * it from the instantiate event and overwrites anything claimed here.
   */
  const deploy = async () => {
    const name = form.name.trim();
    if (!name) {
      setDeployError('Give the contract a name — it is what the record and the on-chain label both carry.');
      return;
    }
    if (!form.file) {
      setDeployError('Pick the compiled .wasm module. Nothing can be deployed without the bytes.');
      return;
    }
    const init = parseArgs(form.init);
    if (!init.ok) {
      setDeployError(init.error);
      return;
    }
    const bytes = new Uint8Array(await form.file.arrayBuffer());
    if (!bytes.length) {
      setDeployError(`${form.file.name} is empty.`);
      return;
    }
    if (bytes.length > MAX_WASM_CODE_SIZE) {
      setDeployError(
        `${form.file.name} is ${bytes.length.toLocaleString()} bytes. The chain stores modules up to ${MAX_WASM_CODE_SIZE.toLocaleString()} bytes.`
      );
      return;
    }

    const mnemonic = await requestMnemonic();
    if (!mnemonic) {
      setDeployError('Unlock was cancelled, so nothing was signed or sent.');
      return;
    }

    setBusy(true);
    setDeployError(null);
    try {
      setDeployStep('Storing the module on chain…');
      const label = form.label.trim() || name;
      const result = await deployContract({
        mnemonic,
        sender: address,
        wasmByteCode: bytes,
        label,
        initMsg: init.value,
      });
      setDeployStep('Recording the deployment…');
      const res = await contractsApi.deploy({
        name,
        type: 'wasm',
        code: await describeModule(bytes),
        description: form.description.trim(),
        storeTxHash: result.storeTxHash || undefined,
        txHash: result.instantiateTxHash,
        label,
        address: result.address || undefined,
      });
      if (!res.ok) {
        // The transactions are already on chain and cannot be undone, so say so
        // with the hashes rather than letting the failure read as "nothing
        // happened". Re-deploying the same bytes recovers the code id.
        setDeployError(
          `The contract is on chain (code id ${result.codeId}, instantiate ${result.instantiateTxHash.slice(0, 16)}…) but Mallchain could not record it: ${res.error || 'the deploy route refused'}`
        );
        return;
      }
      toast(result.address ? `Deployed ${result.address}` : `Instantiated, but the chain returned no address for it`);
      setOpen(null);
      load();
    } catch (e) {
      setDeployError(e instanceof WasmTxError ? e.message : e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setDeployStep(null);
    }
  };

  const openCall = (c: ContractRecord, mode: 'run' | 'read') => {
    setActive(c);
    setCall({ mode, action: mode === 'run' ? 'wasm_execute' : 'get', args: '{}' });
    setCallError(null);
    setCallResult(null);
    setOpen('call');
  };

  const sendCall = async () => {
    if (!active?.address) return;
    const action = call.action.trim();
    if (!action) {
      setCallError(call.mode === 'run' ? 'Name the action to run.' : 'Name the field to read.');
      return;
    }
    const args = parseArgs(call.args);
    if (!args.ok) {
      setCallError(args.error);
      return;
    }

    if (call.mode === 'read') {
      setBusy(true);
      setCallError(null);
      setCallResult(null);
      try {
        const readArgs = args.value as Record<string, unknown>;
        // `balance` and `owner` are answered by the x/wasm module itself; the
        // backend defaults any other body to the wasm_query entry point.
        const query = action === 'balance' || action === 'owner'
          ? { ...readArgs, query: action }
          : { [action]: args.value };
        const res = await queryContract(active.address, query);
        setCallResult(JSON.stringify(res.data ?? res.raw, null, 2));
      } catch (e) {
        setCallError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
      return;
    }

    const mnemonic = await requestMnemonic();
    if (!mnemonic) {
      setCallError('Unlock was cancelled, so nothing was signed or sent.');
      return;
    }
    setBusy(true);
    setCallError(null);
    setCallResult(null);
    try {
      const { txHash, result } = await executeContract({
        mnemonic,
        sender: address,
        contractAddress: active.address,
        action,
        operation: args.value as Record<string, unknown>,
      });
      const res = await contractsApi.interact(active._id, action, args.value, txHash);
      if (!res.ok) {
        setCallError(
          `The execution is on chain (${txHash.slice(0, 16)}…) but Mallchain did not count it: ${res.error || 'the interact route refused'}`
        );
      } else {
        setCallResult(result ? `Recorded.\nChain answer: ${result}` : 'Recorded.');
        toast(`${action} confirmed on ${active.name}`);
        load();
      }
    } catch (e) {
      setCallError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!address) {
    return (
      <div>
        <div className="view-head"><h1 className="text-gradient">Smart Contracts</h1></div>
        <div className="card card-glow bg-gradient-card">
          <div className="empty-state">
            <div className="es-ico">📜</div>
            <div className="es-t">No wallet connected</div>
            <div className="es-m">Connect a wallet to view the contract records and offers linked to your account.</div>
          </div>
        </div>
      </div>
    );
  }

  const own = contracts || [];
  const incoming = offers || [];
  const waiting = incoming.filter((c) => c.offerStatus === 'offered');
  const acceptedIncoming = incoming.filter((c) => c.offerStatus === 'accepted');

  return (
    <div>
      <div className="view-head">
        <h1 className="text-gradient">Smart Contracts</h1>
        <span className="sub">Deploy a module to the chain, run it, and offer the record to another account</span>
      </div>

      <div className="card mb" style={{ borderColor: 'rgba(255,200,61,0.3)', padding: 16 }}>
        <div className="row" style={{ gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <div className="grow tiny" style={{ minWidth: 260 }}>
            <b>Deploying is a real transaction.</b> A deploy signs two messages on this device — MsgStoreCode, then
            MsgInstantiateContract — and the code stays on the chain permanently once it is in a block. Running a contract
            is a third. Each one pays gas from {address.slice(0, 12)}…, and each one needs the wallet unlocked.
          </div>
          <button className="btn btn-primary btn-sm" onClick={openDeploy}>Deploy contract</button>
        </div>
      </div>

      {error && (
        <div className="card" style={{ backgroundColor: 'var(--red-dark)', borderColor: 'var(--red)', padding: 16, marginBottom: 16 }}>
          <div style={{ color: 'var(--red)', fontSize: 13 }}>{error}</div>
        </div>
      )}

      <div className="earn-grid" style={{ marginBottom: 14 }}>
        <div className="card earn-card">
          <div className="lbl">Your contract records</div>
          <div className="num">{contracts ? contracts.length : '—'}</div>
          <div className="def">
            {contracts
              ? 'Mallchain metadata. A record may carry a chain address and transaction hash, or contain no on-chain reference.'
              : 'This list could not be read, so the count is unknown — not zero.'}
          </div>
          <div className="src">contracts · userId = you</div>
        </div>
        <div className="card earn-card">
          <div className="lbl">Waiting on your answer</div>
          <div className="num">{offers ? waiting.length : '—'}</div>
          <div className="def">
            {offersError
              ? 'The offers could not be read, so nothing is being claimed about them.'
              : 'Accepting records your answer in Mallchain and signs no transaction. It does not grant on-chain execution permission.'}
          </div>
          <div className="src">contracts · counterpartyUserId = you · offerStatus</div>
        </div>
        <div className="card earn-card">
          <div className="lbl">Offers you accepted</div>
          <div className="num">{offers ? acceptedIncoming.length : '—'}</div>
          <div className="def">
            {acceptedIncoming.length
              ? 'Acceptance is an off-chain record. The contract’s own on-chain permissions still decide any call.'
              : 'No accepted offers are listed. Acceptance changes the Mallchain record, not the contract on chain.'}
          </div>
          <div className="src">contracts · offerStatus = accepted</div>
        </div>
      </div>

      <div className="sec-title mt"><h2>Shared with you</h2></div>

      {offersError && (
        <div className="card mb" style={{ borderColor: 'var(--red)', padding: 16 }}>
          <div style={{ color: 'var(--red)', fontSize: 13 }}>⚠ {offersError}</div>
          <div className="tiny mt">This is a read that failed, not an empty inbox — an offer may still be waiting.</div>
          <div className="row mt"><button className="btn btn-ghost btn-sm" onClick={load}>Re-check offers</button></div>
        </div>
      )}

      {!offersError && offers?.length === 0 && (
        <div className="card mb card-glow bg-gradient-card">
          <div className="empty-state">
            <div className="es-ico">📥</div>
            <div className="es-t">No contracts shared with you</div>
            <div className="es-m">An account with a contract record can offer it to the wallet address you have linked. Nothing appears here by itself.</div>
          </div>
        </div>
      )}

      {waiting.map((c) => (
        <div key={`wait-${c._id}`} className="card mb card-glow bg-gradient-card card-hover" style={{ borderColor: 'var(--gold)' }}>
          <div className="row">
            <div className="grow">
              <b>{c.name}</b>
              <AddressChip contract={c} />
            </div>
            <span className="chip">offered</span>
          </div>
          <div className="tiny mt" style={{ opacity: 0.75 }}>
            From {c.ownerAddress || 'an account with no linked wallet'} · offered to {address}
            {c.offeredAt ? ` · ${new Date(c.offeredAt).toLocaleString()}` : ''}
          </div>
          {c.offerNote && <div className="tiny mt">“{c.offerNote}”</div>}
          {c.description && <div className="tiny mt" style={{ opacity: 0.7 }}>{c.description}</div>}
          <div className="def mt">
            Accepting records your answer in Mallchain. It does not change the contract on chain, grant execution permission or move funds —
            the wasm still only obeys signed transactions.
          </div>
          <div className="row mt">
            <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => respond(c, 'accept')}>Accept contract</button>
            <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => respond(c, 'decline')}>Decline</button>
          </div>
          <div className="src">contracts · offerStatus = offered · counterpartyAddress</div>
        </div>
      ))}

      {acceptedIncoming.map((c) => (
        <div key={`acc-${c._id}`} className="card mb card-glow bg-gradient-card">
          <div className="row">
            <div className="grow">
              <b>{c.name}</b>
              <AddressChip contract={c} />
            </div>
            <span className="chip green">accepted</span>
          </div>
          <div className="tiny mt" style={{ opacity: 0.75 }}>
            Offered by {c.ownerAddress || 'an account with no linked wallet'}
            {c.respondedAt ? ` · you accepted ${new Date(c.respondedAt).toLocaleDateString()}` : ''}
          </div>
          <div className="def mt">
            Your acceptance is stored by Mallchain; it signed nothing and changed no permission on the contract. What it
            does is record you as the counterparty, which is what lets an execution you run be counted against this record.
          </div>
          {c.address && (
            <div className="row mt">
              <button className="btn btn-primary btn-sm" onClick={() => openCall(c, 'run')}>Execute</button>
              <button className="btn btn-ghost btn-sm" onClick={() => openCall(c, 'read')}>Read</button>
            </div>
          )}
          {!c.address && (
            <div className="tiny mt" style={{ opacity: 0.6 }}>
              This record has no chain address or instantiation transaction behind it.
            </div>
          )}
        </div>
      ))}

      <div className="sec-title mt"><h2>Your contract records</h2></div>

      {!loading && contracts?.length === 0 && (
        <div className="empty-state">
          <div className="es-ico">📜</div>
          <div className="es-t">No contract records yet</div>
          <div className="es-m">Deploy a compiled .wasm module to put one on chain, or wait for another account to offer you theirs.</div>
          <div className="row mt"><button className="btn btn-primary btn-sm" onClick={openDeploy}>Deploy contract</button></div>
        </div>
      )}

      {own.map((c) => {
        const offer = offerSentence(c);
        return (
          <div key={c._id} className="card mb card-glow bg-gradient-card card-hover">
            <div className="row">
              <div className="grow">
                <b>{c.name}</b>
                <AddressChip contract={c} />
              </div>
              <span className="chip">{c.type}</span>
            </div>
            {c.description && <div className="tiny mt" style={{ opacity: 0.7 }}>{c.description}</div>}
            {c.txHash ? (
              <div className="tiny mt mono" style={{ opacity: 0.5 }}>recorded instantiate tx: {c.txHash.slice(0, 18)}...</div>
            ) : (
              <div className="tiny mt" style={{ opacity: 0.5 }}>
                No instantiation transaction recorded, so this entry is metadata only.
              </div>
            )}
            {c.codeId && (
              <div className="tiny mt mono" style={{ opacity: 0.5 }}>
                code id {c.codeId}{c.label ? ` · label ${c.label}` : ''} · {c.txs} recorded execution{c.txs === 1 ? '' : 's'}
              </div>
            )}
            {offer && (
              <div className="tiny mt">
                <b>{offer.label}</b> — {offer.detail}
              </div>
            )}
            <div className="row mt">
              {c.address && (
                <>
                  <button className="btn btn-primary btn-sm" onClick={() => openCall(c, 'run')}>Execute</button>
                  <button className="btn btn-ghost btn-sm" onClick={() => openCall(c, 'read')}>Read</button>
                </>
              )}
              {c.offerStatus === 'offered' ? (
                <>
                  <button className="btn btn-ghost btn-sm" onClick={() => { setActive(c); setShareError(null); setOpen('share'); }}>Change offer</button>
                  <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => revoke(c)}>Withdraw offer</button>
                </>
              ) : c.offerStatus === 'accepted' ? null : (
                <button className="btn btn-ghost btn-sm" onClick={() => { setActive(c); setShareError(null); setShareTo(''); setShareNote(''); setOpen('share'); }}>Share</button>
              )}
            </div>
            {c.offerStatus === 'accepted' && (
              <div className="tiny mt" style={{ opacity: 0.6 }}>
                One contract record holds one counterparty, and their answer is a settled fact — it cannot be re-pointed or withdrawn from here.
                Sharing another record does not transfer wasm or change on-chain permissions.
              </div>
            )}
          </div>
        );
      })}

      {open === 'share' && active && (
        <Modal title={`Share — ${active.name}`} onClose={() => setOpen(null)}>
          <div className="field">
            <label>Wallet address to offer it to</label>
            <input className="input mono" value={shareTo} onChange={(e) => setShareTo(e.target.value)} placeholder="mall1…" />
            <div className="hint">
              The account that has this address linked is the one asked to accept. A shared contract record is not public — only that account and you can read it.
            </div>
          </div>
          <div className="field">
            <label>Note for them (optional)</label>
            <textarea className="input" rows={2} value={shareNote} onChange={(e) => setShareNote(e.target.value)} placeholder="What this contract is for" />
          </div>
          {shareError && (
            <div className="card mb" style={{ backgroundColor: 'var(--red-dark)', borderColor: 'var(--red)', padding: 12 }}>
              <div style={{ color: 'var(--red)', fontSize: 13 }}>⚠ {shareError}</div>
            </div>
          )}
          <div className="tiny mt" style={{ marginBottom: 12, opacity: 0.6 }}>
            Nothing about the contract changes when you offer it. Their acceptance is stored by Mallchain against their own account, and it is not
            a signature or a grant of on-chain permissions.
          </div>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => setOpen(null)}>Cancel</button>
            <button className="btn btn-primary" disabled={busy} onClick={share}>
              {busy && <span className="spin" />} Send offer
            </button>
          </div>
        </Modal>
      )}

      {open === 'deploy' && (
        <Modal title="Deploy a contract" onClose={() => setOpen(null)}>
          <div className="field">
            <label>Name</label>
            <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Payment router" />
          </div>
          <div className="field">
            <label>Compiled module (.wasm)</label>
            <input
              className="input"
              type="file"
              accept=".wasm,application/wasm+octet-stream,application/octet-stream"
              onChange={(e) => setForm({ ...form, file: e.target.files?.[0] ?? null })}
            />
            <div className="hint">
              The chain runs its own wazero engine, not CosmWasm: a module built for wasmd will be stored and then fail to
              instantiate. The file is capped at {MAX_WASM_CODE_SIZE.toLocaleString()} bytes.
            </div>
          </div>
          <div className="field">
            <label>Label (optional)</label>
            <input className="input" value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder={form.name || 'Defaults to the name'} />
            <div className="hint">Stored on the instantiate event. This is what the chain records, not what this page asserts.</div>
          </div>
          <div className="field">
            <label>Init message (JSON)</label>
            <textarea className="input mono" rows={3} value={form.init} onChange={(e) => setForm({ ...form, init: e.target.value })} placeholder='{}' />
            <div className="hint">Handed to the module&apos;s init entry point verbatim.</div>
          </div>
          <div className="field">
            <label>Description (optional)</label>
            <textarea className="input" rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="What this contract is for" />
          </div>

          <div className="tiny mt" style={{ marginBottom: 12, opacity: 0.6 }}>
            Two transactions go out: the module is stored, then an instance is created. Uploading is permanent — the code
            stays on the chain for good — and both messages pay gas from this wallet. You will be asked to unlock it once.
          </div>

          {deployError && (
            <div className="card mb" style={{ backgroundColor: 'var(--red-dark)', borderColor: 'var(--red)', padding: 12 }}>
              <div style={{ color: 'var(--red)', fontSize: 13 }}>⚠ {deployError}</div>
            </div>
          )}

          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => setOpen(null)}>Cancel</button>
            <button className="btn btn-primary" disabled={busy} onClick={deploy}>
              {busy && <span className="spin" />} {deployStep || 'Sign and deploy'}
            </button>
          </div>
        </Modal>
      )}

      {open === 'call' && active?.address && (
        <Modal title={`${call.mode === 'run' ? 'Execute' : 'Read'} — ${active.name}`} onClose={() => setOpen(null)}>
          <div className="field">
            <label>{call.mode === 'run' ? 'Action' : 'Field'}</label>
            <input
              className="input mono"
              value={call.action}
              onChange={(e) => setCall({ ...call, action: e.target.value })}
              placeholder={call.mode === 'run' ? 'wasm_execute' : 'get'}
            />
            <div className="hint">
              {call.mode === 'run'
                ? 'wasm_execute runs the module’s own entry point with the arguments below. transfer and approve are answered by the MGP-20 bridge instead.'
                : 'get, summary and allowance_from are answered by the module. balance and owner are answered by the contract engine itself.'}
            </div>
          </div>
          <div className="field">
            <label>Arguments (JSON)</label>
            <textarea
              className="input mono"
              rows={4}
              value={call.args}
              onChange={(e) => setCall({ ...call, args: e.target.value })}
              placeholder='{"to":"mall1…","amount":5}'
            />
          </div>

          {callResult && (
            <pre
              className="input mono"
              style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', fontSize: 12, marginTop: 8, maxHeight: 240, overflow: 'auto' }}
            >
              {callResult}
            </pre>
          )}
          {callError && (
            <div className="card mb" style={{ backgroundColor: 'var(--red-dark)', borderColor: 'var(--red)', padding: 12, marginTop: 8 }}>
              <div style={{ color: 'var(--red)', fontSize: 13 }}>⚠ {callError}</div>
            </div>
          )}

          <div className="tiny mt" style={{ marginBottom: 12, opacity: 0.6 }}>
            {call.mode === 'run'
              ? `Signed by ${address.slice(0, 12)}… as an MsgExecuteContract against ${active.address.slice(0, 14)}…. A host call acts as the contract, so it can only move what the contract itself holds or has been granted.`
              : 'A read costs nothing and signs nothing: the backend asks the node and returns the answer verbatim.'}
          </div>

          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => setOpen(null)}>Close</button>
            <button className="btn btn-primary" disabled={busy} onClick={sendCall}>
              {busy && <span className="spin" />} {call.mode === 'run' ? 'Sign and execute' : 'Run read'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
