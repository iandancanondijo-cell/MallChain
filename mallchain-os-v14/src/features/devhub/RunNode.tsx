import { useEffect, useState } from 'react';
import { toast } from '../../components/ui';
import { config } from '../../services/config';

/**
 * Live bundle listing served by backend/src/routes/downloads.js at
 * /downloads/node/. The backend discovers the newest artifacts by mtime, so
 * this page must never hardcode a version string — after every
 * scripts/build-validator-bundle.sh run the names, sizes and checksums change.
 */
interface DownloadEntry {
  fileName?: string;
  bytes?: number;
  sha256?: string;
  exists?: boolean;
  servedFrom?: 'per-arch-bundle' | 'full-bundle-fallback';
}

interface NodeDownloads {
  bundles?: Record<string, DownloadEntry>;
  fullBundle?: DownloadEntry;
  setupGuide?: { exists?: boolean };
  checksums?: { exists?: boolean };
}

type ArtifactState = 'checking' | 'unknown' | 'available' | 'unavailable';

const NODE_DOWNLOAD_BASE = `${config.apiBaseUrl.replace(/\/$/, '')}/downloads/node`;

const mb = (bytes?: number) => (bytes ? `${Math.round(bytes / 1024 / 1024)} MB` : '—');
const dirOf = (zip?: string) => (zip ? zip.replace(/\.zip$/, '') : 'the unpacked folder');

/** 'mallchain-node-v3cdd575d-pricing-band-linux-amd64.zip' → the middle part, which is what `marketplaced version` prints. */
const versionOf = (zip?: string) => {
  const m = /^mallchain-node-(.+?)(?:-linux-[a-z0-9]+)?\.zip$/.exec(zip || '');
  return m ? m[1] : 'live listing unavailable';
};

/** Run a node — the bundle listing is read from the backend, never hardcoded. */
export function RunNode() {
  const [nodeDl, setNodeDl] = useState<NodeDownloads | null>(null);
  const [listingFailed, setListingFailed] = useState(false);
  const [copied, setCopied] = useState('');

  useEffect(() => {
    // Best-effort: the listing is public, but this tab must still render if the
    // backend is offline, so a failure only affects the bundle-name line.
    fetch(`${NODE_DOWNLOAD_BASE}/`)
      .then((r) => (r.ok ? (r.json() as Promise<NodeDownloads>) : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d) => { setNodeDl(d); setListingFailed(false); })
      .catch(() => setListingFailed(true));
  }, []);

  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(value);
      setTimeout(() => setCopied(''), 1600);
      toast('Copied');
    } catch {
      toast('Clipboard is blocked in this browser', false);
    }
  };

  const artifactState = (entry?: DownloadEntry, reportedExists?: boolean): ArtifactState => {
    if (!nodeDl) return listingFailed ? 'unknown' : 'checking';
    if (entry?.exists === false || reportedExists === false) return 'unavailable';
    if (entry?.fileName || entry?.exists === true || reportedExists === true) return 'available';
    return 'unknown';
  };

  const amd64 = nodeDl?.bundles?.amd64;
  const arm64 = nodeDl?.bundles?.arm64;
  const full = nodeDl?.fullBundle;
  const states = {
    amd64: artifactState(amd64),
    arm64: artifactState(arm64),
    full: artifactState(full),
    docs: artifactState(undefined, nodeDl?.setupGuide?.exists),
    checksums: artifactState(undefined, nodeDl?.checksums?.exists),
  };

  const stateText = (state: ArtifactState) => state === 'available'
    ? ''
    : state === 'unavailable' ? ' — unavailable' : state === 'checking' ? ' — checking…' : ' — availability unknown';
  const fallbackText = (entry?: DownloadEntry) => entry?.servedFrom === 'full-bundle-fallback' ? ' — combined bundle' : '';
  const factValue = (entry: DownloadEntry | undefined, state: ArtifactState) => state === 'available'
    ? mb(entry?.bytes)
    : state === 'unavailable' ? 'Unavailable' : 'Unknown';
  const verifyFile = amd64?.fileName ?? full?.fileName ?? 'mallchain-node-<version>.zip';

  const artifactLink = (
    label: string,
    href: string,
    state: ArtifactState,
    entry?: DownloadEntry,
    options?: { download?: boolean; newTab?: boolean },
  ) => {
    const text = `${label}${fallbackText(entry)}${stateText(state)}`;
    const className = `btn ${options?.download ? 'btn-primary' : 'btn-ghost'}`;
    if (state === 'unavailable' || state === 'checking') {
      return <button type="button" className={className} disabled title="The live download index does not report this artifact as available.">{text}</button>;
    }
    return (
      <a
        className={className}
        href={href}
        download={options?.download ? true : undefined}
        target={options?.newTab ? '_blank' : undefined}
        rel={options?.newTab ? 'noreferrer' : undefined}
      >
        {text}
      </a>
    );
  };

  const snippets = [
    {
      lang: 'Verify the download',
      code: `unzip ${verifyFile} && cd ${dirOf(verifyFile)}\nsha256sum -c SHA256SUMS.txt   # every file must report OK`,
    },
    {
      lang: 'Verify chain data yourself',
      code: `# your own node, your own truth — no Mallchain web backend involved\nRPC="http://127.0.0.1:26657"; API="http://127.0.0.1:1317"\ncurl -s $RPC/status | jq '.result.sync_info'          # height + latest_app_hash\ncurl -s $API/cosmos/staking/v1beta1/validators | jq '.validators|length'\ncurl -s $API/cosmos/bank/v1beta1/supply | jq          # real supply, straight from state`,
    },
    {
      lang: 'Point the console at your own node',
      code: `# Once your node is synced, its REST gateway answers the same queries\n# the developer API does — no account, no key, no rate limit.\ncurl -s http://127.0.0.1:1317/cosmos/base/tendermint/v1beta1/blocks/latest | jq '.block.header | {height,chain_id,time}'`,
    },
  ];

  return (
    <div>
      <div className="card card-glow bg-gradient-card" style={{ padding: 16 }}>
        <div className="sec-title"><h2>Run a node</h2><span className="sub">don't trust, verify</span></div>
        <div className="dh-note" style={{ marginBottom: 14 }}>
          Anyone can run a Mallchain validator or full node on their own hardware. A node needs
          <b> only</b> the chain binary, <span className="mono">genesis.json</span> and a peer list — never our
          Express backend or MongoDB (those are the web app's off-chain API layer, not consensus). Your node
          re-executes every block itself and checks app hashes, so you verify the ledger instead of trusting it.
          The reference node currently has no stable public peer address, so initial peer onboarding is
          operator-assisted; the public Run a Node guide explains the workaround.
        </div>
        <div className="dh-note" style={{ marginBottom: 14 }}>
          <b>In the bundle:</b> <span className="mono">marketplaced</span> + <span className="mono">gen-node-home</span> binaries (linux/amd64 &amp; arm64, statically linked),
          a <span className="mono">genesis.json</span> captured from the running chain when the builder can reach it (otherwise the committed copy),
          config templates (correct ports, gRPC safely disabled), the reference node ID for operator-dial setup (not a stable public peer),
          <span className="mono">INSTALL.md</span>, <span className="mono">PEERS.md</span>, <span className="mono">CREATE_VALIDATOR.sh</span>, <span className="mono">VERSION.txt</span> and <span className="mono">SHA256SUMS.txt</span>.
        </div>
        <div className="dh-rail-row">
          {artifactLink('linux / amd64', `${NODE_DOWNLOAD_BASE}/amd64.zip`, states.amd64, amd64, { download: true })}
          {artifactLink('linux / arm64', `${NODE_DOWNLOAD_BASE}/arm64.zip`, states.arm64, arm64, { download: true })}
          {artifactLink('Combined zip', `${NODE_DOWNLOAD_BASE}/full.zip`, states.full, full, { download: true })}
          {artifactLink('SHA256 checksums', `${NODE_DOWNLOAD_BASE}/sha256sums.txt`, states.checksums)}
          {artifactLink('Setup guide', `${NODE_DOWNLOAD_BASE}/docs`, states.docs, undefined, { newTab: true })}
        </div>
        <div className="dh-facts" style={{ marginTop: 14 }}>
          <div className="dh-fact"><div className="dh-fact-k">Build</div><div className="dh-fact-v mono">{states.amd64 === 'available' ? versionOf(amd64?.fileName ?? full?.fileName) : states.amd64 === 'unavailable' ? 'Unavailable' : 'Unknown'}</div></div>
          <div className="dh-fact"><div className="dh-fact-k">amd64</div><div className="dh-fact-v">{factValue(amd64, states.amd64)}</div></div>
          <div className="dh-fact"><div className="dh-fact-k">arm64</div><div className="dh-fact-v">{factValue(arm64, states.arm64)}</div></div>
          <div className="dh-fact"><div className="dh-fact-k">Combined</div><div className="dh-fact-v">{factValue(full, states.full)}</div></div>
        </div>
        <div className="dh-hintline" style={{ marginTop: 10 }}>
          {listingFailed
            ? <>The live listing at <span className="mono">{NODE_DOWNLOAD_BASE}/</span> did not answer. Artifact availability, build name and sizes are unknown; the links remain as direct attempts and can return 404.</>
            : !nodeDl
              ? <>Checking live artifact availability at <span className="mono">{NODE_DOWNLOAD_BASE}/</span>…</>
              : <>The backend reports each artifact separately. Missing artifacts are disabled; an architecture link marked “combined bundle” serves the full bundle because its per-architecture zip is unavailable.</>}
          {' '}If an available route 404s, the staged artifact may have changed. Rebuild with <span className="mono">scripts/build-validator-bundle.sh</span> on the backend host.
        </div>
      </div>

      {snippets.map((s) => (
        <div className="card mt card-glow bg-gradient-card" key={s.lang} style={{ padding: 16 }}>
          <div className="code-block" style={{ margin: 0 }}>
            <div className="code-head"><span className="chip">{s.lang}</span><button className="btn btn-ghost btn-sm" onClick={() => copy(s.code)}>{copied === s.code ? '✓ copied' : 'Copy'}</button></div>
            <pre>{s.code}</pre>
          </div>
        </div>
      ))}
    </div>
  );
}