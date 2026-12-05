import { useCallback, useEffect, useState } from 'react';
import { store } from '../../store/store';
import { useStoreVersion, toast, Modal } from '../../components/ui';
import { contractsApi, type ContractOfferStatus, type ContractRecord } from '../../services/contractsApi';

const fmtDate = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString() : null);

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
 * backend could not verify one. Say what the record contains instead of
 * inventing an address or claiming independent on-chain verification.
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
      title="Address recorded by Mallchain; this page does not independently verify it on-chain."
    >
      {contract.address}
    </span>
  );
}

/**
 * Contract records and offers are managed off-chain here. Browser deployment
 * and execution remain disabled because the former standard-CosmWasm client
 * does not match this chain's custom message schema or contract ABI.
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
  const [open, setOpen] = useState<'share' | null>(null);
  const [active, setActive] = useState<ContractRecord | null>(null);
  const [busy, setBusy] = useState(false);
  const [shareTo, setShareTo] = useState('');
  const [shareNote, setShareNote] = useState('');
  const [shareError, setShareError] = useState<string | null>(null);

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
        <span className="sub">Manage Mallchain contract records and off-chain offers</span>
      </div>

      <div className="card mb" style={{ borderColor: 'rgba(255,200,61,0.3)', padding: 16 }}>
        <div className="tiny">
          <b>Browser deployment and execution are unavailable.</b> This chain uses custom WASM messages and a custom contract ABI;
          the former standard-CosmWasm client was incompatible. The records and offers below are managed by Mallchain and do not themselves sign a transaction.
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
          <div className="def mt">Your acceptance is stored by Mallchain. It is not a signature and does not change the contract’s on-chain permissions.</div>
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
          <div className="es-m">Browser deployment is unavailable while the custom WASM client is incomplete. Existing records and offers remain manageable here.</div>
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
            {offer && (
              <div className="tiny mt">
                <b>{offer.label}</b> — {offer.detail}
              </div>
            )}
            <div className="row mt">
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
    </div>
  );
}
