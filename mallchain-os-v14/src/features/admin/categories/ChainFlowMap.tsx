/**
 * Blockchain flow map — a live, single-glance topology of the chain window:
 * users and their pings → backend API and its dependencies → the node's
 * REST/RPC interfaces → mempool (memory) → consensus core → application state
 * → peer network and persistent stores. Every displayed value is read from
 * the admin poller's live responses; missing telemetry renders as '—' and the
 * caption says which endpoint did not answer, never as zero.
 */
import type { ReactNode } from 'react';
import type {
  ChainBlock,
  ChainFlow,
  ChainFlowIbc,
  ChainOverview,
  ChainStatus,
  ChainValidator,
  GovernanceStats,
  ObservabilityRealtime,
  ObservabilitySlo,
} from '../../../services/adminApi';

type Tone = 'ok' | 'warn' | 'bad' | 'muted';

function ibcStateLabel(state?: string | null): string {
  if (!state) return '—';
  return state.replace(/^STATE_/, '').toLowerCase();
}

function ibcTone(state?: string | null): Tone {
  const s = (state || '').toUpperCase();
  if (!s) return 'muted';
  if (s === 'STATE_OPEN') return 'ok';
  if (s === 'STATE_CLOSED') return 'bad';
  return 'warn';
}

function toneOf(status?: string | null): Tone {
  const s = (status || '').toLowerCase();
  if (!s) return 'muted';
  if (['ok', 'healthy', 'live', 'unsealed', 'up', 'active'].includes(s)) return 'ok';
  if (['warning', 'degraded', 'syncing', 'sealed', 'standby', 'not-screening', 'unconfigured', 'not_configured'].includes(s)) return 'warn';
  if (['critical', 'down', 'error', 'disconnected'].includes(s)) return 'bad';
  return 'muted';
}

function fmt(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  return n.toLocaleString();
}

function formatBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function shortHash(value?: string | null, head = 10, tail = 6): string {
  if (!value) return '—';
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function age(iso?: string | null): string {
  if (!iso) return '—';
  const sec = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (!Number.isFinite(sec)) return '—';
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.round(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.round(sec / 3600)}h ago`;
  return `${Math.round(sec / 86400)}d ago`;
}

function Row({
  x,
  y,
  w,
  label,
  value,
  tone,
  mono = true,
}: {
  x: number;
  y: number;
  w: number;
  label: string;
  value: string;
  tone?: Tone;
  mono?: boolean;
}) {
  return (
    <>
      <text x={x} y={y} className="chain-flow__row-label">{label}</text>
      <text x={x + w} y={y} className={`chain-flow__row-value${mono ? ' is-mono' : ''}${tone ? ` is-${tone}` : ''}`} textAnchor="end">
        {value}
      </text>
    </>
  );
}

function FlowBox({
  x,
  y,
  w,
  h,
  title,
  sub,
  children,
}: {
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  sub?: string;
  children: ReactNode;
}) {
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} className="chain-flow__box" />
      <text x={x + 16} y={y + 26} className="chain-flow__title">{title}</text>
      {sub && <text x={x + 16} y={y + 42} className="chain-flow__sub">{sub}</text>}
      <line x1={x + 16} y1={y + 52} x2={x + w - 16} y2={y + 52} className="chain-flow__rule" />
      {children}
    </g>
  );
}

function Pill({ x, y, w, label, tone }: { x: number; y: number; w: number; label: string; tone: Tone }) {
  return (
    <g>
      <rect x={x} y={y} width={w} height={24} className={`chain-flow__pill is-${tone}`} />
      <circle cx={x + 12} cy={y + 12} r={3} className={`chain-flow__dot is-${tone}`} />
      <text x={x + 22} y={y + 16} className="chain-flow__pill-text">{clip(label, 18)}</text>
    </g>
  );
}

type Chip = { name: string; x: number; y: number; w: number };

function layoutChips(names: string[], x0: number, y0: number, maxW: number): Chip[] {
  const out: Chip[] = [];
  let x = x0;
  let y = y0;
  for (const name of names) {
    const w = Math.max(28, Math.round(name.length * 5.5 + 14));
    if (x + w > x0 + maxW && x > x0) {
      x = x0;
      y += 28;
    }
    out.push({ name, x, y, w });
    x += w + 5;
  }
  return out;
}

function Link({ d, label, lx, ly }: { d: string; label?: string; lx?: number; ly?: number }) {
  return (
    <g>
      <path d={d} className="chain-flow__edge" markerEnd="url(#chain-flow-arrow)" />
      {label && (
        <text x={lx} y={ly} className="chain-flow__edge-label" textAnchor="middle">{label}</text>
      )}
    </g>
  );
}

export default function ChainFlowMap({
  status,
  blocks,
  overview,
  validators,
  governance,
  flow,
  ibcFallback,
  realtime,
  slo,
  loading,
  flowError,
}: {
  status: ChainStatus | null;
  blocks: ChainBlock[];
  overview: ChainOverview | null;
  validators: ChainValidator[];
  governance: GovernanceStats | null;
  flow: ChainFlow | null;
  ibcFallback?: ChainFlowIbc | null;
  realtime: ObservabilityRealtime | null;
  slo: ObservabilitySlo | null;
  loading: boolean;
  flowError?: string | null;
}) {
  const chain = flow?.chain || null;
  const height = status?.blockHeight ?? chain?.blockHeight ?? null;
  const blockTime = status?.blockTime ?? chain?.blockTime ?? null;
  const peerCount = status?.peerCount ?? chain?.peerCount ?? null;
  const txCount = status?.txCountInBlock ?? chain?.txCountInBlock ?? null;
  const syncing = status?.syncing ?? chain?.syncing ?? null;
  const latestBlockHash = status?.latestBlockHash ?? chain?.latestBlockHash ?? null;
  const appHash = status?.latestAppHash ?? chain?.latestAppHash ?? null;
  const nodeId = status?.nodeId ?? chain?.nodeId ?? null;
  const listenAddr = status?.listenAddr ?? chain?.listenAddr ?? null;
  const txIndex = status?.txIndex ?? chain?.txIndex ?? null;
  const validatorAddress = status?.validatorAddress ?? chain?.validatorAddress ?? null;
  const votingPower = status?.votingPower ?? chain?.votingPower ?? null;
  const mempoolTx = status?.mempoolTxCount ?? chain?.mempoolTxCount ?? null;
  const mempoolBytes = status?.mempoolBytes ?? chain?.mempoolBytes ?? null;
  const rpcReachable = status?.rpcReachable ?? chain?.rpcReachable ?? null;
  const restReachable = status?.restReachable ?? chain?.restReachable ?? null;

  const backend = flow?.backend || null;
  const ibc = flow?.ibc ?? ibcFallback ?? null;
  const traffic = flow?.traffic || null;
  const wsConns = traffic?.websocket.activeConnections ?? realtime?.websocket.activeConnections ?? null;
  const sseClients = traffic?.sse.activeClients ?? realtime?.sse.activeClients ?? null;
  const requests = traffic?.slo?.window.requests ?? slo?.window.requests ?? null;
  const p99 = traffic?.slo?.latency.p99Ms ?? slo?.slos.latency.p99Ms ?? null;
  const availability = traffic?.slo?.availability.current ?? slo?.slos.availability.current ?? null;
  const errorRate = traffic?.slo?.errorRate.current ?? slo?.slos.errorRate.current ?? null;
  const slowQueries = traffic?.database ?? slo?.database ?? null;

  const dbStatus = backend?.database.status ?? null;
  const redisStatus = backend?.redis.status ?? null;
  const vaultStatus = backend?.vault.status ?? null;
  const amlStatus = backend?.aml.status ?? null;
  const backendStatus = backend?.status ?? null;
  const degradations = backend?.degradations ?? null;

  const modules: string[] = [];
  if (overview) {
    if (overview.supply.length > 0) modules.push('bank');
    if (overview.staking) modules.push('staking');
    if (overview.slashing) modules.push('slashing');
    if (overview.mint) modules.push('mint');
    if (overview.distribution) modules.push('distribution');
    if (overview.auth) modules.push('auth');
    if (overview.gov.voting || overview.gov.tallying || overview.gov.deposit) modules.push('gov');
    if (overview.node) modules.push('tendermint');
  }
  const chips = layoutChips(modules, 892, 598, 268);

  const liveSockets = wsConns != null || sseClients != null
    ? `${wsConns ?? 0} WS · ${sseClients ?? 0} SSE`
    : '—';
  const restLabel = restReachable == null ? '—' : restReachable ? ':1317 live' : 'unreachable';
  const rpcLabel = rpcReachable == null ? '—' : rpcReachable ? ':26657 live' : 'unreachable';
  const heightLabel = height != null ? `#${fmt(height)}` : '—';

  const openProposals = overview?.gov.proposals.length ?? null;
  const ibcStateValue = ibc == null ? '—' : ibc.reachable ? 'reachable' : 'unreachable';
  const ibcConnectionsValue = ibc ? `${fmt(ibc.counts.openConnections)}/${fmt(ibc.counts.connections)} open` : '—';
  const ibcChannelsValue = ibc ? `${fmt(ibc.counts.openChannels)}/${fmt(ibc.counts.channels)} open` : '—';
  const ibcHeightValue = ibc?.height != null ? `#${fmt(ibc.height)}` : '—';
  const ibcConnectionRows = ibc ? ibc.connections.slice(0, 3) : [];
  const ibcChannelRows = ibc ? ibc.channels.slice(0, 3) : [];
  const desc = `Live blockchain flow: ${height != null ? `height ${fmt(height)}` : 'height unavailable'}, `
    + `${validators.length} validators, ${peerCount != null ? `${peerCount} peers` : 'peer count unavailable'}, `
    + `mempool ${mempoolTx != null ? `${mempoolTx} pending transactions` : 'unavailable'}, `
    + `client sockets ${liveSockets}, `
    + `IBC ${ibc ? (ibc.reachable ? `${ibc.counts.openConnections} open connections and ${ibc.counts.openChannels} open channels` : 'unreachable') : 'unavailable'}.`;

  return (
    <figure className="chain-flow">
      <div className="chain-flow__canvas" role="region" aria-label="Blockchain flow diagram" tabIndex={0}>
        <svg
          viewBox="0 0 1200 1112"
          role="img"
          aria-labelledby="chain-flow-title chain-flow-desc"
          preserveAspectRatio="xMinYMin meet"
        >
          <title id="chain-flow-title">Mallchain live architecture flow map</title>
          <desc id="chain-flow-desc">{desc}</desc>
          <defs>
            <marker id="chain-flow-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" className="chain-flow__arrowhead" />
            </marker>
          </defs>

          <text x={24} y={44} className="chain-flow__zone">Users, API and node interfaces</text>
          <text x={220} y={388} className="chain-flow__zone">Mempool, consensus and application state</text>
          <text x={24} y={700} className="chain-flow__zone">Peer network and persistent stores</text>

          {/* ── Ingress ─────────────────────────────────────────────── */}
          <FlowBox x={24} y={60} w={210} h={204} title="Users & clients" sub="web · Android · desktop">
            <Row x={40} y={142} w={178} label="Live sockets" value={liveSockets} />
            <Row x={40} y={166} w={178} label="Requests · 30m" value={requests != null ? fmt(requests) : '—'} />
            <Row x={40} y={190} w={178} label="p99 latency" value={p99 != null ? `${fmt(p99)} ms` : '—'} />
            <Row x={40} y={214} w={178} label="Availability" value={availability != null ? `${fmt(availability)}%` : '—'} />
            <Row x={40} y={238} w={178} label="Error rate" value={errorRate != null ? `${fmt(errorRate)}%` : '—'} />
          </FlowBox>

          <FlowBox x={322} y={60} w={300} h={204} title="Backend API" sub="Node.js gateway · :4000">
            <Row x={338} y={140} w={268} label="Status" value={backendStatus ?? '—'} tone={toneOf(backendStatus)} />
            <Pill x={338} y={150} w={128} label={`MongoDB ${dbStatus ?? '—'}`} tone={toneOf(dbStatus)} />
            <Pill x={478} y={150} w={128} label={`Redis ${redisStatus ?? '—'}`} tone={toneOf(redisStatus)} />
            <Pill x={338} y={180} w={128} label={`Vault ${vaultStatus ?? '—'}`} tone={toneOf(vaultStatus)} />
            <Pill x={478} y={180} w={128} label={`AML ${amlStatus ?? '—'}`} tone={toneOf(amlStatus)} />
            <Row
              x={338}
              y={230}
              w={268}
              label="Slow queries"
              value={slowQueries ? `${fmt(slowQueries.slowQueries)} / ${fmt(slowQueries.totalQueries)}` : '—'}
            />
            <Row
              x={338}
              y={252}
              w={268}
              label="Degradations"
              value={degradations == null ? '—' : degradations.length ? `${degradations.length} active` : 'none'}
              tone={degradations == null ? 'muted' : degradations.length ? 'warn' : 'ok'}
            />
          </FlowBox>

          <FlowBox
            x={710}
            y={60}
            w={466}
            h={204}
            title="Chain node"
            sub={clip(`${status?.moniker || chain?.moniker || overview?.node?.moniker || 'unknown node'} · ${status?.chainId || chain?.chainId || overview?.node?.chainId || 'unknown chain'} · CometBFT ${status?.nodeVersion || chain?.nodeVersion || 'unknown'}`, 58)}
          >
            <line x1={928} y1={72} x2={928} y2={252} className="chain-flow__rule is-vertical" />
            <Row x={726} y={144} w={176} label="Height" value={heightLabel} />
            <Row x={726} y={169} w={176} label="Block time" value={age(blockTime)} />
            <Row x={726} y={194} w={176} label="Latest block" value={shortHash(latestBlockHash)} />
            <Row x={726} y={219} w={176} label="App hash" value={shortHash(appHash)} />
            <Row x={726} y={244} w={176} label="Validators" value={String(validators.length)} />

            <Row x={948} y={144} w={212} label="REST :1317" value={restLabel} tone={restReachable == null ? 'muted' : restReachable ? 'ok' : 'bad'} />
            <Row x={948} y={169} w={212} label="RPC :26657" value={rpcLabel} tone={rpcReachable == null ? 'muted' : rpcReachable ? 'ok' : 'bad'} />
            <Row x={948} y={194} w={212} label="Node ID" value={shortHash(nodeId, 10, 6)} />
            <Row x={948} y={219} w={212} label="Listen" value={listenAddr || '—'} />
            <Row x={948} y={244} w={212} label="TX index" value={txIndex || '—'} />
          </FlowBox>

          <Link d="M 234 162 H 322" label="HTTPS / pings" lx={278} ly={152} />
          <Link d="M 622 132 H 710" label="REST :1317" lx={666} ly={122} />
          <Link d="M 622 216 H 710" label="RPC :26657" lx={666} ly={206} />

          {/* ── Chain memory, consensus, state ──────────────────────── */}
          <Link d="M 760 264 V 340 H 174 V 404" label="broadcast_tx → mempool" lx={467} ly={332} />
          <Link d="M 1026 264 V 404" label="abci_query reads" lx={1036} ly={330} />
          <Link d="M 324 532 H 430" label="pending txs" lx={377} ly={522} />
          <Link d="M 770 532 H 876" label="commit block" lx={823} ly={522} />

          <FlowBox x={24} y={404} w={300} h={256} title="Mempool" sub="in-memory unconfirmed transactions">
            <text x={40} y={514} className="chain-flow__hero">{mempoolTx != null ? fmt(mempoolTx) : '—'}</text>
            <text x={40} y={534} className="chain-flow__hero-label">pending txs waiting for a block</text>
            <Row x={40} y={566} w={268} label="Pending bytes" value={formatBytes(mempoolBytes)} />
            <Row x={40} y={590} w={268} label="Txs in latest block" value={txCount != null ? fmt(txCount) : '—'} />
            <Row
              x={40}
              y={614}
              w={268}
              label="Mempool RPC"
              value={rpcReachable == null ? '—' : rpcReachable ? 'answering' : 'unreachable'}
              tone={rpcReachable == null ? 'muted' : rpcReachable ? 'ok' : 'bad'}
            />
            <text x={40} y={640} className="chain-flow__note">source: CometBFT /num_unconfirmed_txs</text>
          </FlowBox>

          <FlowBox x={430} y={404} w={340} h={256} title="Consensus core" sub="CometBFT block production & commit">
            <text x={446} y={512} className="chain-flow__hero">{height != null ? `#${fmt(height)}` : '—'}</text>
            <text x={446} y={532} className="chain-flow__hero-label">latest committed height</text>
            <Row x={446} y={566} w={308} label="Block time" value={age(blockTime)} />
            <Row
              x={446}
              y={590}
              w={308}
              label="Proposer power"
              value={votingPower != null ? fmt(votingPower) : '—'}
            />
            <Row
              x={446}
              y={614}
              w={308}
              label="Catching up"
              value={syncing == null ? '—' : syncing ? 'yes' : 'no'}
              tone={syncing == null ? 'muted' : syncing ? 'warn' : 'ok'}
            />
            <Row x={446} y={638} w={308} label="Active validators" value={validators.length ? fmt(validators.length) : '—'} />
          </FlowBox>

          <FlowBox x={876} y={404} w={300} h={256} title="Application state" sub="ABCI app · x/ modules">
            <Row x={892} y={486} w={268} label="Staking" value={validators.length ? `${fmt(validators.length)} validators` : '—'} />
            <Row
              x={892}
              y={510}
              w={268}
              label="Governance"
              value={governance ? `${fmt(governance.voting)} voting · ${openProposals != null ? openProposals : '—'} props` : '—'}
            />
            <Row x={892} y={534} w={268} label="Bank supply" value={overview ? `${overview.supply.length} denoms` : '—'} />
            <Row
              x={892}
              y={558}
              w={268}
              label="Evidence"
              value={overview?.evidenceCount != null ? `${fmt(overview.evidenceCount)} records` : '—'}
            />
            <text x={892} y={588} className="chain-flow__note">Modules answering</text>
            {chips.map((c) => (
              <g key={c.name}>
                <rect x={c.x} y={c.y} width={c.w} height={22} className="chain-flow__chip" />
                <text x={c.x + 7} y={c.y + 15} className="chain-flow__chip-text">{c.name}</text>
              </g>
            ))}
          </FlowBox>

          {/* ── Network and persistence ─────────────────────────────── */}
          <Link d="M 600 660 V 690 H 304 V 716" label="gossip blocks & votes" lx={430} ly={682} />
          <Link d="M 600 660 V 690 H 908 V 716" label="persist block + state" lx={790} ly={682} />

          <FlowBox x={24} y={716} w={560} h={150} title="Peer network" sub="Tendermint P2P gossip · blocks, votes and txs">
            <line x1={305} y1={728} x2={305} y2={854} className="chain-flow__rule is-vertical" />
            <Row x={40} y={800} w={248} label="Connected peers" value={peerCount != null ? fmt(peerCount) : '—'} />
            <Row x={40} y={824} w={248} label="Listen address" value={listenAddr || '—'} />
            <Row
              x={40}
              y={848}
              w={248}
              label="Sync state"
              value={syncing == null ? '—' : syncing ? 'catching up' : 'caught up'}
              tone={syncing == null ? 'muted' : syncing ? 'warn' : 'ok'}
            />
            <Row x={322} y={800} w={246} label="Node ID" value={shortHash(nodeId, 10, 6)} />
            <Row x={322} y={824} w={246} label="Validator address" value={shortHash(validatorAddress, 10, 6)} />
            <Row x={322} y={848} w={246} label="TX index" value={txIndex || '—'} />
          </FlowBox>

          <FlowBox x={640} y={716} w={536} h={150} title="State & storage" sub="committed app state, block history and off-chain stores">
            <line x1={904} y1={728} x2={904} y2={854} className="chain-flow__rule is-vertical" />
            <Row x={656} y={800} w={236} label="State height" value={heightLabel} />
            <Row x={656} y={824} w={236} label="App hash" value={shortHash(appHash)} />
            <Row x={656} y={848} w={236} label="Latest block" value={shortHash(latestBlockHash)} />
            <Row x={916} y={800} w={244} label="MongoDB" value={dbStatus ?? '—'} tone={toneOf(dbStatus)} />
            <Row x={916} y={824} w={244} label="Redis" value={redisStatus ?? '—'} tone={toneOf(redisStatus)} />
            <Row x={916} y={848} w={244} label="Vault" value={vaultStatus ?? '—'} tone={toneOf(vaultStatus)} />
          </FlowBox>

          {/* ── Interchain (IBC) ─────────────────────────────────────── */}
          <text x={24} y={906} className="chain-flow__zone">Interchain (IBC)</text>
          <Link d="M 908 866 V 916" label="IBC state read" lx={986} ly={896} />

          <FlowBox
            x={24}
            y={916}
            w={1152}
            h={176}
            title="IBC · interchain"
            sub="connection and channel state read from chain REST /ibc/core/*"
          >
            <line x1={340} y1={928} x2={340} y2={1080} className="chain-flow__rule is-vertical" />
            <line x1={776} y1={928} x2={776} y2={1080} className="chain-flow__rule is-vertical" />

            <Row
              x={40}
              y={1000}
              w={284}
              label="IBC state"
              value={ibcStateValue}
              tone={ibc == null ? 'muted' : ibc.reachable ? 'ok' : 'bad'}
            />
            <Row x={40} y={1024} w={284} label="Connections" value={ibcConnectionsValue} />
            <Row x={40} y={1048} w={284} label="Channels" value={ibcChannelsValue} />
            <Row x={40} y={1072} w={284} label="IBC height" value={ibcHeightValue} />

            <text x={356} y={990} className="chain-flow__note">
              Connections{ibc ? ` (${fmt(ibc.counts.connections)})` : ''}
            </text>
            {ibc == null ? (
              <text x={356} y={1016} className="chain-flow__note">IBC telemetry unavailable</text>
            ) : ibcConnectionRows.length === 0 ? (
              <text x={356} y={1016} className="chain-flow__note">no IBC connections</text>
            ) : (
              ibcConnectionRows.map((c, i) => (
                <Row
                  key={c.id || i}
                  x={356}
                  y={1016 + i * 24}
                  w={404}
                  label={clip(c.id || 'connection', 26)}
                  value={`${clip(c.clientId || '—', 14)} · ${ibcStateLabel(c.state)}`}
                  tone={ibcTone(c.state)}
                />
              ))
            )}

            <text x={792} y={990} className="chain-flow__note">
              Channels{ibc ? ` (${fmt(ibc.counts.channels)})` : ''}
            </text>
            {ibc == null ? (
              <text x={792} y={1016} className="chain-flow__note">IBC telemetry unavailable</text>
            ) : ibcChannelRows.length === 0 ? (
              <text x={792} y={1016} className="chain-flow__note">no IBC channels on this node</text>
            ) : (
              ibcChannelRows.map((ch, i) => (
                <Row
                  key={`${ch.portId}/${ch.channelId}/${i}`}
                  x={792}
                  y={1016 + i * 24}
                  w={368}
                  label={clip(`${ch.portId || '?'}/${ch.channelId || '?'}`, 24)}
                  value={
                    ch.counterpartyChannelId
                      ? `${clip(`${ch.counterpartyPortId || '?'}/${ch.counterpartyChannelId}`, 20)} · ${ibcStateLabel(ch.state)}`
                      : ibcStateLabel(ch.state)
                  }
                  tone={ibcTone(ch.state)}
                />
              ))
            )}
          </FlowBox>
        </svg>
      </div>
      <figcaption className="chain-flow__caption">
        <span>
          Live read of chain REST :1317 (incl. IBC /ibc/core/*), CometBFT RPC :26657 and backend telemetry
          {blocks[0] ? ` · last block #${fmt(blocks[0].height)} proposed by ${shortHash(blocks[0].proposer, 8, 4)}` : ''}.
        </span>
        {loading && !status ? (
          <span className="chain-flow__notice">Loading live chain data…</span>
        ) : flowError ? (
          <span className="chain-flow__notice">
            Aggregate flow telemetry unavailable ({flowError}).{' '}
            {flow
              ? 'Last known flow values are shown and may be stale.'
              : 'Showing the chain status and explorer IBC reads only; mempool and dependency fields stay marked —.'}
          </span>
        ) : null}
      </figcaption>
    </figure>
  );
}
