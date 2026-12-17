// Load environment variables - disable dotenvx if present
if (process.env.DOTENVX_LOADED) {
  console.warn('dotenvx detected, using standard dotenv instead');
}
require('dotenv').config();
const express = require('express');
const path = require('path');
const cookieParser = require('cookie-parser');
const mongoose = require('mongoose');
const morgan = require('morgan');
const cors = require('cors');
const helmet = require('helmet');
const { config, getAllowedOrigins, validateRuntimeSecrets } = require('./config');
const passport = require('passport');
const session = require('express-session');
const jwt = require('jsonwebtoken');
const cookie = require('cookie');
const User = require('./models/user');
const Conversation = require('./models/Conversation');
const { createLimiter, createGlobalLimiters, limiters } = require('./middleware/rateLimiter')
const { apiKeyAuth } = require('./middleware/apiKeyAuth')
const { errorHandler } = require('./utils/errorHandler')
const logger = require('./utils/logger')
const correlationId = require('./middleware/correlationId')
const { sloMiddleware } = require('./middleware/sloTracker')
const { cacheControlMiddleware, attachVersionId } = require('./middleware/cacheControl')
const { paginationMiddleware } = require('./utils/pagination')
const { installMongoProfiler } = require('./middleware/mongoProfiler')
const { metricsMiddleware, register, socketErrorsTotal, socketRoomCapRejectionsTotal, recordCspViolation } = require('./utils/metrics')
const { initCacheService } = require('./services/cacheService')
const { maintenanceGuard } = require('./middleware/maintenanceMode')
const { computeBlockStaleness } = require('./utils/chainHealth')

const authRoutes = require('./routes/auth');
const gdprRoutes = require('./routes/gdpr');
const vaultRoutes = require('./routes/vault');
const txRoutes = require('./routes/tx');
const marketRoutes = require('./routes/market');
const fxRoutes = require('./routes/fx');
const sendRoutes = require('./routes/send');
const receiveRoutes = require('./routes/receive');
const blockchainRoutes = require('./routes/blockchain');
const blockchainTxRoutes = require('./routes/blockchainTx');
const walletsRoutes = require('./routes/wallets');
const kycRoutes = require('./routes/kyc');
const { startBlockchainListener } = require('./services/blockchainListener');
const { startBlockBroadcaster, getBroadcastLatestBlock } = require('./services/blockBroadcaster');
const walletConnectionRoutes = require('./routes/walletConnection');
const walletCreationRoutes = require('./routes/walletCreation');
const governanceRoutes = require('./routes/governance');
const liquidityRoutes = require('./routes/liquidity');
const mallpointsRoutes = require('./routes/mallpoints');
const mallpointsPurchaseRoutes = require('./routes/mallpointsPurchase');
const creatorSpaceRoutes = require('./routes/creatorSpace');
const notificationsRoutes = require('./routes/notifications');
const paymentRoutes = require('./routes/payment');
const buyRoutes = require('./routes/buy');
const stakingRoutes = require('./routes/staking');
const keyVaultRoutes = require('./routes/keyVault');
const dexRoutes = require('./routes/dex');
const validatorsRoutes = require('./routes/validators');
const onchainRoutes = require('./routes/onchain');
const historyRoutes = require('./routes/history');
const faucetRoutes = require('./routes/faucet');
const adminPanelRoutes = require('./routes/adminPanel');
const consoleDataRoutes = require('./routes/consoleData');
const maintenanceStatusRoutes = require('./routes/maintenanceStatus');
const contractsRoutes = require('./routes/contracts');
const careersRoutes = require('./routes/careers');
const devhubRoutes = require('./routes/devhub');
const settingsRoutes = require('./routes/settings');
const walletGuardrailsRoutes = require('./routes/walletGuardrails');
const contactsRoutes = require('./routes/contacts');
const rewardsRoutes = require('./routes/rewards');
const addressMapRoutes = require('./routes/addressMap');
const searchRoutes = require('./routes/search');
const axios = require('axios');

const http = require('http')
const net = require('net')
const { Server } = require('socket.io')
const { csrfProtection } = require('./middleware/csrf')

// Real-time services. These four names used to resolve to five-line stubs that
// answered with invented numbers (price 0, empty activity feed, no wallet
// cache) — see the header comment in each module for what it replaced.
const { startPriceFeed, getLatestPriceSnapshot, getPriceFeedStatus, isSnapshotCurrent, buildSnapshot: buildPriceSnapshot } = require('./services/priceEngine');
const { startMarketFeed, getRecentEvents } = require('./services/marketActivityFeed');
const communityFeed = require('./services/communityFeed');
const communityPresence = require('./services/communityPresence');
const walletSyncService = require('./services/walletSync');
const { initializeDefaultBurnPolicies, initializeDefaultDynamicThresholds } = require('./services/burnCalculator');

const app = express();
const PORT = config.port;
const JWT_SECRET = config.secrets.jwt;
const SESSION_SECRET = config.secrets.session;
const ADMIN_API_KEY = config.secrets.adminApiKey;

if (config.isProduction) {
  // Blindly trusting one hop (the default here) means rate-limiting and
  // req.ip both trust whatever X-Forwarded-For the immediate upstream sends
  // — fine behind exactly one known proxy, but if that upstream is itself
  // reachable directly (misconfigured LB/CDN) a client can just set its own
  // X-Forwarded-For and borrow another user's rate-limit bucket or spoof
  // req.ip. TRUST_PROXY should be the actual proxy/CDN CIDR list in any real
  // deployment; the numeric fallback is a same-as-before default for
  // environments that haven't set it yet.
  if (process.env.TRUST_PROXY) {
    const proxies = process.env.TRUST_PROXY.split(',').map(p => p.trim()).filter(Boolean);
    app.set('trust proxy', proxies);
  } else {
    logger.warn('TRUST_PROXY is not set — falling back to trusting exactly one hop. Set TRUST_PROXY to your reverse proxy/CDN CIDR list(s) for production.');
    app.set('trust proxy', 1);
  }
}

if (!JWT_SECRET) logger.warn('JWT_SECRET is not configured; authentication tokens are insecure.');
if (!SESSION_SECRET) logger.warn('SESSION_SECRET is not configured; session cookies are insecure.');
require('./services/treasuryLimitsService').warnIfUnconfigured();

// TRUST_PROXY fail-closed wiring (see config/index.js parseTrustProxy +
// validateRuntimeSecrets): in production a malformed TRUST_PROXY throws at
// require(config) time, an empty one fails validateRuntimeSecrets, and here
// — regardless of env — we pass the parsed list straight through to
// Express's trust proxy setting so req.ip / req.ips are correct for rate
// limiting. The sentinel `null` means "leave it unset" (the Express default
// behaviour of trusting nothing in effect for local dev).
if (config.trustProxy !== null) {
  app.set('trust proxy', config.trustProxy);
}

app.use(helmet({
  contentSecurityPolicy: config.isProduction
    ? {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", "data:", "blob:"],
          connectSrc: ["'self'"],
          fontSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'self'"],
          frameSrc: ["'none'"],
          workerSrc: ["'none'"],
          reportUri: '/csp-report',
        },
      }
    : {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", "data:", "blob:"],
          connectSrc: ["'self'", 'http://localhost:5173', 'ws://localhost:5173'],
          fontSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'self'"],
          frameSrc: ["'none'"],
          workerSrc: ["'none'"],
          reportUri: '/csp-report',
        },
      },
  crossOriginResourcePolicy: { policy: 'same-site' },
  frameguard: { action: 'deny' },
  hsts: config.isProduction ? {
    maxAge: 31536000,
    includeSubDomains: true,
    preload: true,
    force: true,
  } : false,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  permittedCrossDomainPolicies: { policy: 'none' },
}));
app.disable('x-powered-by');
app.use(correlationId);
const { apiVersionMiddleware } = require('./middleware/apiVersioning');
app.use(apiVersionMiddleware);
app.use(sloMiddleware);
app.use(metricsMiddleware);
app.use(attachVersionId);
app.use(cacheControlMiddleware);
app.use(paginationMiddleware);
/**
 * Task 3.1-3.6: CORS (Cross-Origin Resource Sharing) Configuration
 * 
 * CORS allows the frontend (at different domain/port) to make requests to the backend.
 * Without proper CORS configuration, browsers block cross-origin requests.
 * 
 * Configuration:
 * - getAllowedOrigins() reads FRONTEND_URL and CORS_ORIGINS env vars
 * - CORS_ORIGINS: comma-separated list of allowed origins (e.g., "http://localhost:5173,https://app.example.com")
 * - credentials: true allows cookies and Authorization headers in requests
 * 
 * How it works:
 * 1. Browser makes request from origin A to server at origin B
 * 2. Browser checks Access-Control-Allow-Origin response header
 * 3. If origin A matches, browser allows script to access response
 * 4. If no match or missing, browser blocks access (CORS error)
 * 
 * Security considerations:
 * - Only specific origins can access backend (not "*" in production)
 * - credentials: true requires explicit origin (cannot use "*")
 * - Frontend must set Authorization header in requests (handled in API service)
 * - Preflight requests (OPTIONS) are handled automatically by cors middleware
 */
app.use(cors({
  // getAllowedOrigins() returns array of origins from FRONTEND_URL and CORS_ORIGINS env vars
  // Example: ["http://localhost:5173", "https://app.example.com"]
  origin: getAllowedOrigins(),
  
  // Allow credentials (cookies, auth headers) in cross-origin requests
  // Without this, Authorization: Bearer headers are blocked by browser
  // Task 3.5: credentials: true enables Authorization header passing from frontend
  credentials: true,
  // Rate-limit awareness: 429 responses from the send routes carry Retry-After
  // (+ RateLimit-* policy headers), which the frontend reads to disable the
  // PIN UI for exactly the cool-down window. Browsers hide every non-simple
  // response header on cross-origin reads unless it is explicitly exposed
  // here — without this, api.ts would see the 429 but never its Retry-After.
  exposedHeaders: ['RateLimit', 'RateLimit-Policy', 'Retry-After', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'],
}));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
const sanitizeSensitive = require('./middleware/sanitizeSensitive');
app.use(sanitizeSensitive);
app.use(morgan(config.isProduction ? 'combined' : 'dev'));

// Task 7.1: API Rate Limiting
// 
// Protects backend from abuse by limiting request rate per IP address
// Prevents denial of service (DoS) attacks and runaway client loops
//
// Configuration:
// - windowMs: Time window in milliseconds (e.g., 15 minutes)
// - max: Maximum requests per window per IP
//
// Example: max 100 requests per 15 minutes = 6.7 requests/minute (reasonable for most APIs)
// Rejected requests get 429 Too Many Requests status code
//
// Task 6.3: 429 error handling on frontend - user sees "wait X seconds" message

const apiLimiter = createLimiter({
  windowMs: config.rateLimit.apiWindowMs,
  max: config.rateLimit.txMax,
});

const minesLimiter = createLimiter({
  windowMs: 60000,
  max: 100,
});

// [B9 remediation] Global baseline rate limiter — catches routes that don't
// have an explicit per-route limiter (market, staking, governance,
// notifications, etc.). Applied to all /api/* before route mounting so every
// endpoint has a floor.
//
// Split into two buckets because the previous single IP-keyed limiter was
// both too tight for a signed-in browser session and too blunt to be real
// abuse protection: one open tab polls ~35 req/min across the dashboard,
// price, notification and mines endpoints, so 300/15min per IP was routinely
// exhausted by legitimate use — which surfaced to users as
// "rate_limit_exceeded"/"unavailable" panels inside the admin windows and
// 429s on /api/health. Anonymous traffic keeps the same 300/15min per-IP
// floor; authenticated traffic is keyed by account (verified JWT, resolved at
// the edge — `req.user` is not populated this early, so the old
// `req.user?.id || req.ip` key was dead code) with a budget sized to normal
// use. See middleware/rateLimiter.js's createGlobalLimiters().
const globalLimiter = createGlobalLimiters();

// Apply global limiter to all API routes
app.use('/api', globalLimiter);

app.use((req, res, next) => {
  const start = Date.now()
  res.on('finish', () => {
    const duration = Date.now() - start
    logger.logRequest(req, res, duration)
  })
  next()
})

// Apply rate limiting to specific critical routes
// Task 7.1: Transaction endpoint uses apiLimiter (strict limits on expensive operations)
app.use('/api/tx', apiLimiter);
// Task 7.1: Treasury endpoint uses apiLimiter (financial operations need rate limiting)
app.use('/api/mallwallet/treasury', apiLimiter);
// Task 7.1: Mines endpoint uses minesLimiter (gaming feature, moderate rate limiting)
app.use('/api/mines', minesLimiter);

// Passport for OAuth (Google)
// Session cookies are signed with SESSION_SECRET — mounting this middleware
// with the 'dev-secret' fallback it used to have would let anyone forge a
// session cookie, so refuse to start rather than silently run insecurely.
if (!SESSION_SECRET) {
  logger.error('SESSION_SECRET is not configured; refusing to start session middleware with an insecure default.');
  process.exit(1);
}
// May be a comma-separated list: express-session signs new cookies with the
// first entry but accepts any of them when verifying an existing cookie, so
// a rotation can add the new secret first, let both work while old sessions
// drain out, then remove the old one — instead of invalidating every
// logged-in user's session the instant the secret changes.
const sessionSecrets = SESSION_SECRET.split(',').map(s => s.trim()).filter(Boolean);
app.use(session({
  secret: sessionSecrets.length > 1 ? sessionSecrets : SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: config.isProduction,
    sameSite: 'strict',
    httpOnly: true,
    // This cookie only backs the brief passport OAuth handshake (Google
    // login) — the app's ongoing auth is the separate stateless JWT, not
    // this session — so an unset maxAge (session cookie, cleared on
    // browser close) is intentional rather than a bug. Still, an OAuth
    // redirect that outlives a very short-lived session cookie (slow
    // consent screen, mobile browser backgrounding) fails oddly, so give
    // it a bounded lifetime instead of "until the tab closes".
    maxAge: 1000 * 60 * 30,
    ...(process.env.COOKIE_DOMAIN ? { domain: process.env.COOKIE_DOMAIN } : {})
  }
}));
app.use(passport.initialize());
app.use(passport.session());
require('./utils/passport');

// CSRF token endpoint — the frontend fetches this once per session and
// attaches the result as X-CSRF-Token on every mutating request. Actual
// enforcement now lives in middleware/requireAuth.js (every authenticated
// route checks it automatically); this endpoint just establishes the
// secret cookie and hands back a matching token to start from. Previously
// this csrfProtection instance was defined but never applied to any real
// route, so nothing was actually CSRF-protected despite the scaffolding.
app.get('/api/csrf-token', csrfProtection, (req, res) => {
  res.json({ csrfToken: req.csrfToken() });
});

// Validate critical runtime secrets and configuration early
try {
  if (typeof validateRuntimeSecrets === 'function') validateRuntimeSecrets();
} catch (err) {
  logger.error('Runtime secret validation failed', { error: err.message });
  process.exit(1);
}

const CHAIN_REST = config.chain.rest;
// How stale the latest block can be before we consider consensus halted
// rather than just slow. A REST endpoint that responds but keeps returning
// the same old block (validator down, consensus stuck) previously reported
// as fully healthy — this endpoint responding was the only thing checked.
const CHAIN_STALE_BLOCK_MS = Number(process.env.CHAIN_STALE_BLOCK_MS || 60000);

async function checkChainHealth() {
  const base = CHAIN_REST.replace(/\/$/, '');
  const [nodeRes, blockRes] = await Promise.all([
    axios.get(`${base}/cosmos/base/tendermint/v1beta1/node_info`, { timeout: 5000 }),
    axios.get(`${base}/cosmos/base/tendermint/v1beta1/blocks/latest`, { timeout: 5000 }),
  ]);

  const chainId = nodeRes.data?.default_node_info?.network || 'unknown';
  const moniker = nodeRes.data?.default_node_info?.moniker || 'unknown';
  const latestHeight = blockRes.data?.block?.header?.height || '0';
  const latestBlockTime = blockRes.data?.block?.header?.time || null;

  const { blockAgeMs, isStale } = computeBlockStaleness(latestBlockTime, CHAIN_STALE_BLOCK_MS);

  return {
    status: isStale ? 'stale' : 'ok',
    chainId,
    moniker,
    latestHeight,
    latestBlockTime,
    blockAgeMs,
    restEndpoint: base,
    timestamp: new Date().toISOString(),
  };
}

// [B10 remediation] Health check split into public (status only) and admin
// (full detail). Previously the public endpoint exposed chain REST URL, DB
// status, and Redis status to unauthenticated callers — useful info for
// attackers mapping infrastructure.
async function getDetailedHealthStatus() {
  let chainStatus;
  try {
    chainStatus = await checkChainHealth();
  } catch (err) {
    logger.warn('Chain health check failed', { error: err.message || err });
    chainStatus = { status: 'down', error: err.message || 'chain unavailable' };
  }

  let dbStatus = 'ok';
  try {
    dbStatus = mongoose.connection.readyState === 1 ? 'ok' : 'disconnected';
  } catch (dbErr) {
    dbStatus = 'error';
  }

  let redisStatus = 'ok';
  try {
    if (global.redisClient) {
      await global.redisClient.ping();
      redisStatus = 'ok';
    } else {
      redisStatus = 'not_configured';
    }
  } catch (redisErr) {
    redisStatus = 'error';
  }

  const overallStatus = chainStatus.status === 'ok' && dbStatus === 'ok' && redisStatus === 'ok' ? 'ok' : 'degraded';
  return {
    overallStatus,
    chain: chainStatus,
    database: { status: dbStatus },
    redis: { status: redisStatus },
  };
}

// Public health endpoint — returns only overall status, no infrastructure detail
app.get('/api/health', async (req, res) => {
  const { overallStatus } = await getDetailedHealthStatus();
  return res.status(overallStatus === 'ok' ? 200 : 503).json({
    status: overallStatus,
  });
});

// Admin-only detailed health — exposes chain URL, DB, Redis status to ops
const { requireAdmin } = require('./middleware/adminAuth');
app.get('/api/admin/health', requireAdmin, async (req, res) => {
  const { overallStatus, ...detail } = await getDetailedHealthStatus();
  return res.status(overallStatus === 'ok' ? 200 : 503).json({
    status: overallStatus,
    backend: 'ok',
    ...detail,
  });
});

// Deep health — what every load-bearing dependency is actually doing, in one
// call. /api/admin/health answers "is the stack up"; this answers "which
// custody/compliance paths are running in their degraded-by-design mode right
// now". Vault is expected to boot sealed (fails closed); AML without a vendor
// screens nobody. Both are honest states, not incidents — but an operator
// must see them without guessing, so each lands in `degradations` when active.
// Admin-only: it is the same class of infrastructure detail /api/admin/health
// already guards.
const { describeAmlProvider } = require('./services/amlProvider');

async function checkVaultHealth() {
  const addr = process.env.VAULT_ADDR;
  if (!addr) return { status: 'unconfigured', reason: 'VAULT_ADDR not set' };
  // Vault's own health contract: 200 unsealed+active, 429 sealed (but
  // reachable), 503 unsealed standby, 501 not initialized. Non-2xx throw in
  // axios unless validateStatus says otherwise, and those codes ARE the
  // signal, so accept every status and classify here.
  try {
    const { data, status } = await axios.get(`${addr.replace(/\/$/, '')}/v1/sys/health`, { timeout: 3000, validateStatus: () => true });
    if (status === 200) return { status: 'unsealed', version: data?.version || null };
    if (status === 429) return { status: 'sealed', initialized: data?.initialized !== false };
    if (status === 501) return { status: 'not_initialized' };
    if (status === 503) return { status: 'standby', sealed: Boolean(data?.sealed) };
    return { status: 'unknown_http', httpStatus: status };
  } catch (err) {
    return { status: 'down', error: err.message || String(err) };
  }
}

app.get('/api/health/deep', requireAdmin, async (req, res) => {
  const { overallStatus, chain, database, redis } = await getDetailedHealthStatus();

  const vault = await checkVaultHealth();

  let aml;
  try {
    const { mode, screening } = describeAmlProvider();
    aml = { status: screening === 'live' ? 'live' : 'not-screening', mode };
  } catch (err) {
    aml = { status: 'error', mode: null, error: err.message || String(err) };
  }

  const degradations = [];
  if (chain.status !== 'ok') degradations.push(`chain:${chain.status}`);
  if (database.status !== 'ok') degradations.push(`database:${database.status}`);
  if (redis.status !== 'ok') degradations.push(`redis:${redis.status}`);
  if (vault.status === 'sealed') degradations.push('vault:sealed');
  if (vault.status === 'down') degradations.push('vault:down');
  if (vault.status === 'unconfigured') degradations.push('vault:unconfigured');
  if (aml.status === 'not-screening') degradations.push(`aml:${aml.mode}`);
  if (aml.status === 'error') degradations.push('aml:error');

  return res.status(degradations.length === 0 ? 200 : 503).json({
    status: degradations.length === 0 ? 'ok' : overallStatus === 'ok' ? 'degraded' : overallStatus,
    backend: 'ok',
    chain,
    database,
    redis,
    vault,
    aml,
    degradations,
    timestamp: new Date().toISOString(),
  });
});

// Readiness probe - checks if service can accept traffic
app.get('/api/ready', async (req, res) => {
  try {
    // Check if blockchain is responding
    const chainStatus = await checkChainHealth();
    if (chainStatus.status === 'stale') {
      return res.status(503).json({ status: 'not_ready', reason: 'blockchain_stale', blockAgeMs: chainStatus.blockAgeMs });
    }
    if (chainStatus.status !== 'ok') {
      return res.status(503).json({ status: 'not_ready', reason: 'blockchain_unavailable' });
    }

    // Check database
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ status: 'not_ready', reason: 'database_unavailable' });
    }

    return res.json({ status: 'ready' });
  } catch (err) {
    return res.status(503).json({ status: 'not_ready', reason: err.message });
  }
});

// Liveness probe - checks if service is running
app.get('/api/live', (req, res) => {
  res.json({ status: 'alive' });
});

app.get('/api', (req, res) => res.json({
  status: 'ok',
  version: process.env.npm_package_version || '0.1.0',
  routes: ['/api/auth', '/api/vault', '/api/tx', '/api/market', '/api/send', '/api/blockchain', '/api/blockchain/tx', '/api/mallwallet', '/metrics'],
}));

// Serve static uploaded files
app.use('/uploads/badges', express.static(path.join(__dirname, '..', 'uploads', 'badges')));
app.use('/uploads/avatars', express.static(path.join(__dirname, '..', 'uploads', 'avatars')));
app.use('/uploads/products', express.static(path.join(__dirname, '..', 'uploads', 'products')));
app.use('/uploads/store', express.static(path.join(__dirname, '..', 'uploads', 'store')));
app.use('/uploads/courses', express.static(path.join(__dirname, '..', 'uploads', 'courses')));
app.use('/uploads/documents', express.static(path.join(__dirname, '..', 'uploads', 'documents')));
app.use('/uploads/community', express.static(path.join(__dirname, '..', 'uploads', 'community')));
app.use('/uploads/messages', express.static(path.join(__dirname, '..', 'uploads', 'messages')));

// The same tree, reachable under /api as well. The SPA is frequently deployed
// apart from this server, and its dev proxy forwards only /api — so a stored
// '/uploads/avatars/x.jpg' resolves to the page's own origin and 404s there.
// One mount for every category, because a per-directory list is what drifted
// out of sync with the categories routes/upload.js actually writes.
// dotfiles/index are off: a directory listing of every user's uploads is not a
// feature, and the stored paths always name a file.
app.use(
  '/api/uploads',
  express.static(path.join(__dirname, '..', 'uploads'), { index: false, dotfiles: 'ignore' }),
);

app.use('/api/auth', authRoutes);

// There is deliberately no /rpc or /rest mount here. Both used to forward any
// request straight to the node (26657 / 1317) with no auth and no path filter,
// which made the API an open proxy onto chain internals — arbitrary tx
// broadcast, unchecked abci_query, and a same-origin route around every rule in
// routes/*. Chain reads the product actually needs are the purpose-built,
// validated endpoints under /api (tx history, explorer, network, economy), and
// nothing in the app, the static bundle or the explorer called the proxies.

const flagsRoutes = require('./routes/flags');
app.use('/api/flags', flagsRoutes);
app.use('/api/gdpr', gdprRoutes);
const complianceRoutes = require('./routes/compliance');
app.use('/api/compliance', complianceRoutes);
const sessionsRoutes = require('./routes/sessions');
app.use('/api/sessions', sessionsRoutes);
const webauthnRoutes = require('./routes/webauthn');
app.use('/api/webauthn', webauthnRoutes);
const loginActivityRoutes = require('./routes/loginActivity');
app.use('/api/login-activity', loginActivityRoutes);
const emailManagementRoutes = require('./routes/emailManagement');
app.use('/api/email-management', emailManagementRoutes);
const notificationPreferencesRoutes = require('./routes/notificationPreferences');
app.use('/api/notification-preferences', notificationPreferencesRoutes);
const apiKeyRoutes = require('./routes/apiKeys');
app.use('/api/api-keys', apiKeyRoutes);
app.use('/api/vault', maintenanceGuard('vault'), vaultRoutes);
app.use('/api/tx', txRoutes);
app.use('/api/market', marketRoutes);
app.use('/api/fx', fxRoutes);
app.use('/api/send', maintenanceGuard('send'), sendRoutes);
app.use('/api/receive', receiveRoutes);
app.use('/api/blockchain', limiters.lenient, blockchainRoutes);
app.use('/api/blockchain/tx', blockchainTxRoutes);
// Chain identity for the UI's network label, read from the node rather than
// from each surface's own build flag (backend-handoff-2026-11-09 §5).
const networkIdentityRoutes = require('./routes/networkIdentity');
app.use('/api/network', limiters.lenient, networkIdentityRoutes);
app.use('/api/wallets', walletsRoutes);
app.use('/api/kyc', kycRoutes);
const walletPinRoutes = require('./routes/walletPin');
app.use('/api/wallet/pin', walletPinRoutes);
const linkedWalletRoutes = require('./routes/linkedWallets');
app.use('/api/wallet/linked-wallets', linkedWalletRoutes);
app.use('/api/walletConnection', walletConnectionRoutes);
app.use('/api/wallet', walletCreationRoutes);
app.use('/api/governance', governanceRoutes);
app.use('/api/liquidity', liquidityRoutes);
app.use('/api/mallpoints', mallpointsRoutes);
app.use('/api/mallpoints/purchase', mallpointsPurchaseRoutes);
app.use('/api/creator-space', creatorSpaceRoutes);
app.use('/api/notifications', notificationsRoutes);
const referralsRoutes = require('./routes/referrals');
app.use('/api/referrals', referralsRoutes);
const marketplaceEscrowRoutes = require('./routes/marketplace');
app.use('/api/marketplace', maintenanceGuard('marketplace'), marketplaceEscrowRoutes);
const messagingRoutes = require('./routes/messaging');
app.use('/api/messaging', messagingRoutes);
// The open stream. Separate router, separate collection — turning /api/messaging
// into this would have meant relaxing the participant gate that keeps existing
// private threads private.
const communityRoutes = require('./routes/community');
app.use('/api/community', communityRoutes);
const paymentRequestRoutes = require('./routes/paymentRequests');
app.use('/api/payment-requests', maintenanceGuard('payment'), paymentRequestRoutes);
const chamaRoutes = require('./routes/chamas');
app.use('/api/chamas', maintenanceGuard('payment'), chamaRoutes);
const trustPassportRoutes = require('./routes/trustPassport');
app.use('/api/trust-passport', trustPassportRoutes);
app.use('/api/payment', maintenanceGuard('payment'), paymentRoutes);
app.use('/api/buy', maintenanceGuard('buy'), buyRoutes);
const badgeRoutes = require('./routes/badge');
app.use('/api/badge', maintenanceGuard('badge'), badgeRoutes);
const withdrawRoutes = require('./routes/withdraw');
app.use('/api/withdraw', maintenanceGuard('withdraw'), withdrawRoutes);
const withdrawalAmlRoutes = require('./routes/withdrawalAml');
app.use('/api/withdrawals/aml', maintenanceGuard('withdraw'), withdrawalAmlRoutes);
app.use('/api/staking', maintenanceGuard('staking'), stakingRoutes);
app.use('/api/key-vault', maintenanceGuard('key-vault'), keyVaultRoutes);
app.use('/api/dex', maintenanceGuard('dex'), dexRoutes);
app.use('/api/validators', validatorsRoutes);
app.use('/api/onchain', onchainRoutes);
app.use('/api/history', historyRoutes);
app.use('/api/faucet', faucetRoutes);
// /api/treasury and /api/invite were removed: both were unauthenticated
// duplicates of real, properly-gated functionality — treasury operations
// already exist correctly under /api/admin/treasury/* (requireAdmin +
// audit logging), and invite/claim had no legitimate equivalent, no
// frontend caller, and let anyone farm real Mallcoin payouts by creating
// and immediately claiming their own invite with zero auth.
const minesRoutes = require('./routes/mines');
app.use('/api/mines', minesRoutes);
app.use('/api/admin', adminPanelRoutes);
const adminConfigRoutes = require('./routes/adminConfig');
app.use('/api/admin', adminConfigRoutes);
app.use('/api/admin/console', consoleDataRoutes);
// Public read of maintenance status — separate from /api/admin/maintenance
// (which requires admin auth) because regular, unauthenticated users need
// this to show a real banner and disable paused actions.
app.use('/api/maintenance', maintenanceStatusRoutes);
const taskAssignmentRoutes = require('./routes/taskAssignment');
app.use('/api/task-assignment', taskAssignmentRoutes);

const economyRoutes = require('./routes/economy');
app.use('/api/economy', economyRoutes);
const observabilityRoutes = require('./routes/observability');
app.use('/api/observability', observabilityRoutes);
const securityRoutes = require('./routes/security');
app.use('/api/security', securityRoutes);
const { sseHandler, getSseStats } = require('./routes/sse');
app.get('/api/events', sseHandler);
const eduRoutes = require('./routes/edu');
app.use('/api/edu', eduRoutes);
const mallwalletRoutes = require('./routes/mallwallet');
app.use('/api/mallwallet', mallwalletRoutes);
// Mallwallet integrations (moved from separate project)
const mallwalletTreasury = require('./mallwallet/routes/treasury');
app.use('/api/mallwallet/treasury', mallwalletTreasury);
const uploadRoutes = require('./routes/upload');
app.use('/api/upload', uploadRoutes);

// Transaction routes and explorer
const transactionsRoutes = require('./routes/transactions')
const explorerRoutes = require('./routes/explorer')
app.use('/api/transactions', transactionsRoutes)

// C6: Explorer route consolidation / proxy.
//
// There are two possible explorer backends:
//   A) The in-process Express routes in routes/explorer.js (local, MongoDB,
//      no Postgres or indexer dependency). These are ALWAYS mounted under
//      /api/explorer so basic explorer functionality works out of the box.
//   B) A dedicated standalone Explorer + Indexer backend (uses Postgres —
//      see the POSTGRES_* / EXPLORER_* env block in the root .env.example)
//      which ships heavyweight features: block indexing, EVM events,
//      tx search, validator monitoring, etc.
//
// When EXPLORER_ENABLED=true and EXPLORER_BACKEND_URL is configured, we
// proxy /api/explorer/* sub-routes that the local backend doesn't handle
// (or all of them, per EXPLORER_PROXY_ALL) to the standalone backend.
// This lets clients hit a single URL (the main backend) rather than
// managing a separate host/port for the indexer.
const EXPLORER_ENABLED = process.env.EXPLORER_ENABLED === 'true'
const EXPLORER_BACKEND_URL = (process.env.EXPLORER_BACKEND_URL || '').replace(/\/$/, '')
const EXPLORER_PROXY_PREFIX = process.env.EXPLORER_PROXY_PREFIX || '/api/explorer'
const EXPLORER_PROXY_ALL = process.env.EXPLORER_PROXY_ALL === 'true'

if (EXPLORER_ENABLED && EXPLORER_BACKEND_URL) {
  logger.info(
    'Explorer proxy configured',
    { EXPLORER_BACKEND_URL, EXPLORER_PROXY_PREFIX, EXPLORER_PROXY_ALL },
  )
}

// Verified live against a real explorer/backend instance: this used to list
// the paths that should be PROXIED (blocks, stats, account, liquidity-pools,
// ...) rather than the ones routes/explorer.js actually implements
// (/latest, /block/:height, /tx/:hash) — the exact inverse of what the
// comment above it described. Since Set.has() does exact string equality,
// it also could never have matched a real request path against a
// ":param"-shaped entry anyway. Net effect: every one of those listed paths
// was falling through to the proxy handler's "treat as local, skip
// proxying" branch with no local route left to catch it, so it 404'd
// instead of reaching the real indexer. isExplorerLocalPath() checks the
// paths routes/explorer.js genuinely handles, with real pattern matching for
// the two dynamic ones.
function isExplorerLocalPath(subPath) {
  if (subPath === '/latest') return true
  if (subPath === '/ibc') return true
  if (/^\/block\/[^/]+$/.test(subPath)) return true
  if (/^\/tx\/[^/]+$/.test(subPath)) return true
  return false
}

// Mount local explorer FIRST so the proxy doesn't shadow routes that the
// local backend already handles natively.
// Apply lenient rate limiting to explorer endpoints (read-only data endpoints)
app.use(EXPLORER_PROXY_PREFIX, limiters.lenient, explorerRoutes)

// Only install the proxy forwarder when the standalone backend is
// configured. Use the existing axios dep (no http-proxy-middleware added
// as a new dependency) to keep the dependency tree minimal.
if (EXPLORER_ENABLED && EXPLORER_BACKEND_URL) {
  const EXPLORER_PROXY_TIMEOUT = Number(process.env.EXPLORER_PROXY_TIMEOUT_MS || 15000)
  // 3 consecutive upstream failures → enter 5-minute cool-off, returning an
  // HTTP 503 `explorer_down` immediately instead of hammering the backend
  // through the full 15s timeout on every request. Any successful request
  // during the non-open window resets the failure counter.
  const circuit = {
    failures: 0,
    threshold: 3,
    cooloffMs: 5 * 60 * 1000,
    openUntil: 0,
  }
  function circuitOpenOrTripped() {
    const now = Date.now()
    if (circuit.openUntil && now < circuit.openUntil) return true
    if (circuit.openUntil) { circuit.openUntil = 0; circuit.failures = 0; }
    return false
  }
  function markFailure() {
    circuit.failures += 1
    if (circuit.failures >= circuit.threshold) {
      circuit.openUntil = Date.now() + circuit.cooloffMs
      logger.warn('Explorer proxy circuit breaker OPEN', {
        failures: circuit.failures,
        cooloffMs: circuit.cooloffMs,
        nextRetryAt: new Date(circuit.openUntil).toISOString(),
      })
    }
  }
  function markSuccess() {
    circuit.failures = 0
    circuit.openUntil = 0
  }

  app.use(`${EXPLORER_PROXY_PREFIX}`, async (req, res, next) => {
    const subPath = req.path.startsWith('/') ? req.path : `/${req.path}`
    if (!EXPLORER_PROXY_ALL && isExplorerLocalPath(subPath)) {
      return next()
    }

    if (circuitOpenOrTripped()) {
      const retryAfterSecs = Math.max(1, Math.ceil((circuit.openUntil - Date.now()) / 1000))
      res.set('Retry-After', String(retryAfterSecs))
      return res.status(503).json({
        code: 'EXPLORER_DOWN',
        status: 'not_ready',
        message: 'Explorer backend circuit breaker is open; retry after cool-off',
        path: subPath,
        retryAfterMs: circuit.openUntil - Date.now(),
      })
    }

    try {
      // Forward the FULL prefixed path (not the mount-relative subPath) —
      // explorer/backend/server.js mounts its own routes under
      // EXPLORER_PROXY_PREFIX too (`app.use('/api/explorer', explorerRoutes)`),
      // so stripping the prefix here made every proxied request 404 upstream.
      // Verified live: a real explorer/backend instance on 4100 answers
      // `/api/explorer/blocks` but not bare `/blocks`.
      const upUrl = `${EXPLORER_BACKEND_URL}${EXPLORER_PROXY_PREFIX}${subPath}${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`
      const upstream = await axios.request({
        method: req.method,
        url: upUrl,
        data: Object.keys(req.body || {}).length ? req.body : undefined,
        params: req.query,
        headers: {
          'accept': req.headers.accept || 'application/json',
          'x-request-id': req.id || '',
          'x-forwarded-for': req.ip || '',
          'x-forwarded-host': req.hostname || '',
        },
        timeout: EXPLORER_PROXY_TIMEOUT,
        validateStatus: () => true,
        responseType: 'arraybuffer',
      })
      const upstream5xx = upstream.status >= 500 && upstream.status < 600
      if (upstream5xx) {
        markFailure()
      } else {
        markSuccess()
      }
      if (upstream.headers['content-type']) {
        res.setHeader('content-type', upstream.headers['content-type'])
      }
      return res.status(upstream.status).send(upstream.data)
    } catch (proxyErr) {
      markFailure()
      logger.error(
        'Explorer proxy upstream failed',
        { path: subPath, error: proxyErr.message, circuitFailures: circuit.failures },
      )
      if (circuit.openUntil) {
        const retryAfterSecs = Math.max(1, Math.ceil((circuit.openUntil - Date.now()) / 1000))
        res.set('Retry-After', String(retryAfterSecs))
        return res.status(503).json({
          code: 'EXPLORER_DOWN',
          status: 'not_ready',
          message: 'Explorer backend unreachable and circuit breaker opened',
          upstream: EXPLORER_BACKEND_URL,
          path: subPath,
          detail: proxyErr.message || String(proxyErr),
          retryAfterMs: circuit.openUntil - Date.now(),
        })
      }
      return res.status(502).json({
        error: 'Explorer backend unreachable',
        upstream: EXPLORER_BACKEND_URL,
        path: subPath,
        detail: proxyErr.message || String(proxyErr),
      })
    }
  })
}

// Previously-written but unmounted routes: registering existing, already-
// implemented handlers — no new backend logic.
app.use('/api/contracts', contractsRoutes);
app.use('/api/careers', careersRoutes);
app.use('/api/devhub', devhubRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/wallet-guardrails', walletGuardrailsRoutes);
app.use('/api/contacts', contactsRoutes);
const whatsappWebhookRoutes = require('./routes/whatsappWebhook');
app.use('/api/whatsapp', whatsappWebhookRoutes);
app.use('/api/rewards', rewardsRoutes);
app.use('/api/address', addressMapRoutes);
// Wallet address → public display identity (name + picture), the lookup the
// transaction lists use to show a face beside an address. See
// routes/identity.js for what it does and deliberately does not reveal.
const identityRoutes = require('./routes/identity');
app.use('/api/identity', identityRoutes);
app.use('/api/search', limiters.standard, searchRoutes);

// Public node-download bundles (landing-page CTAs hit ${API_BASE}/downloads/node/...).
// Mounted outside /api on purpose: no auth, no API limiter, same-origin with the
// backend origin. Artifacts come from scripts/build-validator-bundle.sh.
const downloadsRoutes = require('./routes/downloads');
app.use('/downloads', downloadsRoutes);

// Global error handling middleware
app.use(errorHandler())

function probeRedisOnce(host, port, timeoutMs) {
  return new Promise(resolve => {
    const socket = new net.Socket()
    const onDone = available => {
      socket.destroy()
      resolve(available)
    }

    socket.setTimeout(timeoutMs)
    socket.once('connect', () => onDone(true))
    socket.once('timeout', () => onDone(false))
    socket.once('error', () => onDone(false))

    socket.connect(port, host)
  })
}

/**
 * Redis reachability probe, retried.
 *
 * This used to be one 2s `net.connect` attempt, and on a cold start that is
 * not a measurement of Redis — it is a measurement of how busy the machine
 * is. Observed on 2026-11-12: redis-server was answering `PING` in under a
 * millisecond the whole time, the backend's log simultaneously reported a
 * 4.5s Mongo query, and this probe timed out, so `startBackgroundWorkers`
 * logged "Redis is unavailable" and returned. Every queue worker, the
 * liquidity-release scanner, the recurring-withdrawal runner and the reward
 * sweeps then silently stayed off until someone restarted the process — the
 * kind of "that part is not working" that reappears after each reboot rather
 * than being fixed. Attempts get a longer budget (2s, 4s, 6s) with a short
 * backoff, which costs nothing when Redis is healthy (the first probe
 * returns immediately) and turns a startup race into a log line.
 */
async function checkRedisAvailable(host, port, timeoutMs = 2000, attempts = 3) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- sequential probe by design
    const available = await probeRedisOnce(host, port, timeoutMs * attempt)
    if (available) {
      if (attempt > 1) {
        logger.info(`Redis became reachable on probe attempt ${attempt}/${attempts}`, { host, port })
      }
      return true
    }
    logger.warn(`Redis probe attempt ${attempt}/${attempts} timed out or failed`, {
      host,
      port,
      budgetMs: timeoutMs * attempt,
    })
    if (attempt < attempts) {
      // eslint-disable-next-line no-await-in-loop -- backoff between probes
      await new Promise(resolve => setTimeout(resolve, 1000 * attempt))
    }
  }
  return false
}

async function startBackgroundWorkers() {
  try {
    const redisHost = config.redis.host
    const redisPort = config.redis.port
    const redisReady = await checkRedisAvailable(redisHost, redisPort)

    if (!redisReady) {
      logger.warn('Redis is unavailable after every probe; background workers will remain disabled — queues will build up and nothing scheduled will run until this process restarts with Redis reachable')
      return
    }

    require('./mallwallet/workers/transactionWorker');
    require('./mallwallet/workers/paymentCallbackWorker');
    // C2 RETIRED: the convert-liquidity-dlq BullMQ worker
    // (mallwallet/workers/convertLiquidityWorker.js) is no longer started —
    // it only ever retried the dead operator on-chain MsgAddLiquidity, which
    // can never succeed (unfunded operator account; MLCNS is an internal
    // x/mlcoin ledger token the bank-coin dex can't hold — see comments in
    // routes/mallpoints.js). The convert flow now settles liquidity in the
    // Mongo ledger directly ('mallpoints_convert' rows), and nothing enqueues
    // to the queue anymore (grep: no enqueueConvertLiquidityFailure callers).
    // The file is kept, marked deprecated, for dead-letter forensics.
    // Recurring scan releasing withdrawals held in queued_liquidity once
    // the MLCN/KES pool's reserve recovers enough to cover them — see
    // withdrawalLiquidityQueueService.js. Schedules its own repeatable job.
    require('./mallwallet/workers/withdrawalLiquidityWorker');
    logger.info('Background workers started')
  } catch (err) {
    logger.warn('Background workers were not started', { error: err.message || err })
  }
}

// Prometheus metrics endpoint. There used to be a SECOND, identical
// app.get('/metrics', ...) registered much earlier in this file (using only
// `register` from utils/metrics) — Express matches routes in registration
// order and that earlier handler never called next(), so it silently won
// every request: /metrics was served with NO auth at all, and this
// apiKeyAuth-gated handler was dead code that never ran. Requiring
// mallwallet/monitoring/prometheus registers marketplace_tx_job_status_total
// onto this same shared registry (see that file) — it no longer keeps its
// own separate one, so there's nothing left to merge.
try {
  require('./mallwallet/monitoring/prometheus');
  app.get('/metrics', apiKeyAuth(), async (_req, res) => {
    res.set('Content-Type', register.contentType);
    res.end(await register.metrics());
  });
} catch (err) {
  logger.warn('Prometheus monitoring not available', { error: err.message || err });
}

app.get('/api/protected', require('./middleware/auth'), (req, res) => {
  res.json({ msg: 'protected', user: req.user });
});

// Browser CSP/HSTS violation report endpoint. Helmet registers `reportUri:
// /csp-report` on the CSP directives above, which sends a POST every time a
// directive is violated. Without this handler the browser calls fire into a
// 404 (defeating the purpose of having a report URI) — and without the
// dedupe below a single user running a Chrome extension that CSP blocks
// would hammer this endpoint at 100+/sec and blow up our backend counter.
// Must be registered BEFORE helmet's `reportOnly` or after the directives.
app.post('/csp-report', express.json({ limit: '128kb', type: ['application/csp-report', 'application/reports+json', 'application/json'] }), (req, res) => {
  try {
    const body = req.body || {};
    const report = body['csp-report'] || body[0]?.body || body;
    if (report && typeof report === 'object') {
      recordCspViolation({
        blockedUri: report['blocked-uri'] || report.blocked_uri || report.blockedUri,
        violatedDirective: report['violated-directive'] || report.violated_directive || report.violatedDirective,
        documentUri: report['document-uri'] || report.document_uri || report.documentUri,
      });
    }
  } catch (_err) {
    // A malformed report from a weird browser should never produce a 5xx on
    // our side; we simply discard it.
  }
  res.status(204).end();
});

async function start() {
  const mongo = config.mongoUri;
  mongoose.set('strictQuery', false);
  // autoIndex builds/checks every schema index on every connect — safe and
  // convenient in dev, but a real production data volume turns that into an
  // unpredictable startup-time (and, if a new index is ever added on
  // deploy, mid-traffic) collection scan. Index changes there should be a
  // deliberate migration step, not an implicit side effect of restarting.
  // TLS was previously not supported at all here (production-readiness E3)
  // — not just left off, there was no option to turn it on. Disabled by
  // default so local dev against a plain mongod keeps working; a
  // mongodb+srv:// Atlas URI already implies TLS on its own, but a
  // self-hosted TLS-enabled mongod (or a plain mongodb:// Atlas-style URI)
  // needs this explicitly. MONGO_TLS_CA_FILE is for a self-signed or
  // private-CA server; omit it to verify against the system trust store.
  const mongoTlsOptions = String(process.env.MONGO_TLS).toLowerCase() === 'true'
    ? {
      tls: true,
      tlsCAFile: process.env.MONGO_TLS_CA_FILE || undefined,
      tlsCertificateKeyFile: process.env.MONGO_TLS_CERT_KEY_FILE || undefined,
      tlsAllowInvalidCertificates: String(process.env.MONGO_TLS_ALLOW_INVALID_CERTIFICATES).toLowerCase() === 'true',
    }
    : {};

  try {
    await mongoose.connect(mongo, {
      maxPoolSize: Number(process.env.MONGO_MAX_POOL_SIZE || 20),
      minPoolSize: Number(process.env.MONGO_MIN_POOL_SIZE || 2),
      serverSelectionTimeoutMS: Number(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS || 10000),
      socketTimeoutMS: Number(process.env.MONGO_SOCKET_TIMEOUT_MS || 45000),
      autoIndex: !config.isProduction,
      retryWrites: true,
      ...mongoTlsOptions,
    });
    logger.info('Mongo connected', { mongo });
    installMongoProfiler();
    await initializeDefaultBurnPolicies();
    await initializeDefaultDynamicThresholds();
  } catch (err) {
    if (config.isProduction) {
      logger.error('MongoDB is required in production — refusing to start without it.', { error: err.message || err });
      process.exit(1);
    }
    logger.warn('MongoDB unavailable; starting server in degraded mode (dev only)', { error: err.message || err });
  }

  // global.redisClient backs both /api/health's Redis check and the cache
  // service below — previously neither was ever wired to a real client, so
  // /api/health always reported Redis as "not_configured" regardless of
  // whether it was actually running, and the cache service never
  // initialized at all. Redis is also what BullMQ (faucet cooldowns,
  // background jobs) and the auth cache use for state shared across
  // instances, so — unlike Mongo above — treat it as required, not
  // optional, in production: a Redis-less prod deployment silently falls
  // back to per-instance in-memory state for all of that.
  try {
    // getConnection() creates a fresh ioredis instance per call; this one
    // is kept as a long-lived singleton for /api/health and the cache service.
    global.redisClient = require('./mallwallet/queue/redis')();
    if (global.redisClient.status === 'wait') {
      await global.redisClient.connect();
    }
    await global.redisClient.ping();
    logger.info('Redis connected');
  } catch (err) {
    logger.warn('Redis unavailable at startup', { error: err.message || err });
    if (config.isProduction) {
      logger.error('Redis is required in production (shared BullMQ/faucet/auth-cache state) — refusing to start without it.');
      process.exit(1);
    }
  }

  // Initialize Redis cache service if Redis is available
  if (global.redisClient) {
    try {
      initCacheService(global.redisClient);
      logger.info('Redis cache service initialized');
    } catch (err) {
      logger.warn('Failed to initialize cache service', { error: err.message });
    }

    // Initialize event persistence (Redis Streams) for real-time event durability
    try {
      const { getInstance: getEventPersistence } = require('./services/eventPersistence');
      const eventPersistence = getEventPersistence(global.redisClient);
      await eventPersistence.initialize();
      global.eventPersistence = eventPersistence;
      logger.info('Event persistence (Redis Streams) initialized');
    } catch (err) {
      logger.warn('Failed to initialize event persistence', { error: err.message });
    }
  }

  // Task 5.1-5.12: Socket.IO Real-Time Communication Setup
// 
// Socket.IO provides WebSocket connection for real-time updates:
// - Wallet balance changes
// - New blocks mined
// - Market activity
// - Price updates
//
// Connection flow:
// 1. Frontend connects to backend Socket.IO server on app startup
// 2. Socket.IO handles fallback to polling if WebSocket unavailable
// 3. Backend broadcasts events to subscribed rooms (e.g., wallet:address)
// 4. Frontend listens on event listeners to update UI
//
// Room isolation:
// - Each wallet address gets its own room (wallet:mall1abc...)
// - Multiple clients can subscribe to same wallet
// - Server broadcasts wallet:update only to subscribed clients
// - Prevents unauthorized access to other wallets' data
const server = http.createServer(app)
// One CORS policy for the whole process. This used to build its own copy of the
// FRONTEND_URL/CORS_ORIGINS list, which drifted from getAllowedOrigins(): REST
// accepted any localhost port while the socket accepted only 5173, so a page
// served from `vite preview` (:4173) or a second dev port loaded, made API
// calls, and sat at "Disconnected" forever with nothing in the logs to explain
// it. Handing Socket.IO the same delegate removes that class of failure.
const configuredOrigins = [config.frontendUrl, ...(config.corsOrigins || [])].filter(Boolean);
const onlyLoopbackOrigins = configuredOrigins.every(
  (origin) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)
);
if (config.isProduction && onlyLoopbackOrigins) {
  // `frontendUrl` defaults to the vite dev port, so a production process can
  // come up answering "allowed origins: localhost:5173" and refuse every real
  // browser. That failure looks like a dead app, not a config problem, so say
  // which it is at boot.
  logger.warn(
    `NODE_ENV=production but every configured origin is loopback (${configuredOrigins.join(', ')}): real users' origins will be refused by CORS. Set FRONTEND_URL / CORS_ORIGINS to the deployed app origin.`,
    { context: 'cors' }
  )
}
const io = new Server(server, {
  // CORS configuration for Socket.IO connections
  // Must match frontend origin to allow WebSocket handshake
  cors: {
    origin: getAllowedOrigins(),
    methods: ['GET', 'POST'],
    credentials: true
  },
  // Support both WebSocket and HTTP long-polling transports
  // Polling fallback ensures connections work even with restrictive proxies
  transports: ['websocket', 'polling']
})

global.io = io

// Decodes a JWT if the client sent one (socket.handshake.auth.token) and
// attaches the user id to socket.data.userId — non-blocking, so anonymous
// connections still work for the genuinely public feeds (market/price/
// blocks). Per-room subscription handlers below are what actually enforce
// ownership for anything wallet/user/conversation-specific; previously they
// only validated that the requested id/address was well-formed, not that
// the connecting socket had any right to it — any client that knew (or
// guessed a format-valid) address/id could subscribe to another account's
// balance updates, notifications, or private messages.
io.use((socket, next) => {
  // The JWT now normally lives in an httpOnly cookie, invisible to the
  // frontend JS that used to hand it to socket.io-client via `auth.token`.
  // The initial Socket.IO handshake is a plain HTTP request, so the browser
  // attaches cookies to it the same as any other request — as long as the
  // client connects with `withCredentials: true` (matching fetch's
  // `credentials: 'include'`) and this origin is in the CORS allowlist above
  // (it can't be `*` for a credentialed request; it already isn't). Still
  // honors `auth.token` first for any non-browser client that authenticates
  // via bearer token instead.
  let token = socket.handshake.auth?.token
  if (!token && socket.handshake.headers.cookie) {
    try {
      token = cookie.parse(socket.handshake.headers.cookie).auth_token
    } catch {
      // malformed cookie header — fall through, connection stays anonymous
    }
  }
  if (token) {
    try {
      const decoded = jwt.verify(token, JWT_SECRET)
      socket.data.userId = decoded.userId || decoded.id
    } catch (err) {
      logger.warn('Socket JWT verification failed', { socketId: socket.id, error: err.message })
    }
  }
  next()
})

// Task 5.1: Main connection handler for new Socket.IO clients
// Per-socket cap on total joined rooms, across every subscription type
// (wallet/market/price/blocks/user/conversation). Wallet subscriptions are
// already limited to one (the caller's own address) by the ownership check
// below, but per-conversation subscriptions have no such natural ceiling —
// a socket left open across many chat threads could otherwise accumulate
// rooms indefinitely.
const MAX_ROOMS_PER_SOCKET = 20

// Global connection backpressure: cap total concurrent Socket.IO connections
// to prevent resource exhaustion under load or connection storms.
const MAX_IO_CONNECTIONS = Number(process.env.MAX_IO_CONNECTIONS || 5000)
let activeIoConnections = 0

function joinRoomWithCap(socket, room) {
  if (socket.rooms.has(room)) return true // already joined, not a new room
  if (socket.rooms.size >= MAX_ROOMS_PER_SOCKET) {
    socketRoomCapRejectionsTotal.inc()
    logger.warn('Socket room cap exceeded', { socketId: socket.id, room, roomCount: socket.rooms.size })
    socket.emit('error', { message: 'Too many active subscriptions on this connection' })
    return false
  }
  socket.join(room)
  return true
}

io.on('connection', socket => {
  if (activeIoConnections >= MAX_IO_CONNECTIONS) {
    logger.warn('Socket.IO connection cap reached, rejecting', { socketId: socket.id, active: activeIoConnections, max: MAX_IO_CONNECTIONS })
    socket.emit('error', { message: 'Server at capacity, try again later' })
    socket.disconnect(true)
    return
  }
  activeIoConnections++

  // A live authenticated socket is how the community review vote knows who is
  // present. The id comes from the JWT verified in io.use() above, so a socket
  // that never presented a valid token is counted as nobody. Registered once per
  // socket and removed on close — a user with two tabs is still one voter.
  if (socket.data.userId) communityPresence.add(socket.data.userId, socket.id)

  socket.on('disconnect', () => {
    activeIoConnections = Math.max(0, activeIoConnections - 1)
    if (socket.data.userId) communityPresence.remove(socket.data.userId, socket.id)
  })

  logger.info('Socket connected', { socketId: socket.id, activeConnections: activeIoConnections })

  // Send initial connection message to notify client of successful connection
  // Timestamp helps detect connection delays in real-time debug scenarios
  socket.emit('system', {
    message: 'Connected to Mallcoin realtime network',
    timestamp: Date.now()
  })

  // Task 5.3: Handle wallet subscription requests
  // Clients emit 'subscribe:wallet' with their address to receive balance updates
  socket.on('subscribe:wallet', async (address) => {
    // Task 8.7: Validate wallet address before allowing subscription
    // Prevents malformed subscriptions from filling server memory or causing errors
    if (!address || typeof address !== 'string') {
      logger.warn('Invalid wallet subscription attempt', { socketId: socket.id, address })
      socket.emit('error', { message: 'Invalid wallet address format' })
      return
    }

    // Validate Mallchain address format: mall1<38-58 lowercase alphanumeric>
    // Format requirement prevents subscription to arbitrary room names
    // Malformed addresses like "mail1abc" or "mall1ABC" are rejected
    const addressPattern = /^mall1[a-z0-9]{38,58}$/
    if (!addressPattern.test(address)) {
      logger.warn('Invalid wallet address format', { socketId: socket.id, address })
      socket.emit('error', { message: 'Invalid wallet address: must be mall1...' })
      return
    }

    // Ownership check: a valid-looking address alone used to be enough to
    // join the room and receive that wallet's live balance updates.
    if (!socket.data.userId) {
      logger.warn('Unauthenticated wallet subscription attempt', { socketId: socket.id, address })
      socket.emit('error', { message: 'Sign in required to subscribe to wallet updates' })
      return
    }
    const owner = await User.findById(socket.data.userId).select('walletAddress')
    if (!owner || User.decryptUserPii(owner).walletAddress !== address) {
      logger.warn('Wallet subscription address mismatch', { socketId: socket.id, userId: socket.data.userId, address })
      socket.emit('error', { message: 'You can only subscribe to your own wallet' })
      return
    }

    // Add socket to named room
    // Socket.IO automatically handles room broadcast (e.g., io.to('wallet:address').emit())
    if (!joinRoomWithCap(socket, `wallet:${address}`)) return
    logger.info('Socket subscribed to wallet', { socketId: socket.id, address })

    // Task 5.6: Send cached wallet data if available
    // Prevents initial UI flicker by providing immediate data. The cache is
    // real now (services/walletSync.js) and holds an entry only for as long as
    // mallcoinService's own 30s chain cache can still be called current; no
    // entry means the client fetches, which is the honest answer.
    const cached = walletSyncService.getCachedWallet(address)
    if (cached) {
      socket.emit('wallet:update', cached)
    } else {
      // Nothing current in the cache: read the balance once and let the
      // service emit to the room this socket just joined. Deliberately not
      // awaited — a slow chain read must not delay the subscription ack, and
      // the client's own fetch covers the gap if this returns nothing.
      walletSyncService.publish(address, io)
    }
  })

  // Task 5.4: Handle wallet unsubscription requests
  // Clients emit 'unsubscribe:wallet' when leaving a wallet view
  socket.on('unsubscribe:wallet', (address) => {
    // Task 8.7: Validate wallet address before unsubscribing
    // Same validation as subscribe to prevent room injection
    if (!address || typeof address !== 'string') {
      logger.warn('Invalid wallet unsubscribe attempt', { socketId: socket.id, address })
      return
    }

    const addressPattern = /^mall1[a-z0-9]{38,58}$/
    if (!addressPattern.test(address)) {
      logger.warn('Invalid wallet address format for unsubscribe', { socketId: socket.id, address })
      return
    }

    // Remove socket from room - stops receiving updates for this wallet
    socket.leave(`wallet:${address}`)
    logger.info('Socket unsubscribed from wallet', { socketId: socket.id, address })
  })

  // Task 5.5: Market feed subscription
  // All clients subscribe to single "market:feed" room for market-wide updates
  socket.on('subscribe:market', async () => {
    if (!joinRoomWithCap(socket, 'market:feed')) return
    // Backlog of real activity, read from the ledger and the catalog (see
    // services/marketActivityFeed.js for what is deliberately not published
    // here). Live rows arrive separately as `market:event`.
    try {
      socket.emit('market:feed', await getRecentEvents(50))
    } catch (err) {
      // A failed read must look like "no data yet", not like "nothing has
      // happened": the client treats an empty array as a valid backlog, so
      // surface the failure in the log and let the page fall back to REST.
      logger.warn('Socket', 'Market backlog read failed', err, { socketId: socket.id })
    }
  })

  // The Community stream — one open room, no per-thread gate.
  //
  // `subscribe:conversation` three handlers down refuses anyone who is not a
  // participant, which is exactly the check this feature exists to not have. The
  // JWT from io.use() is still required: the stream is for members of the
  // platform, and an anonymous socket has no one to attribute a post to.
  // Structurally this is market:feed — join, take a bounded backlog, then deltas.
  socket.on('subscribe:community', async () => {
    if (!socket.data.userId) {
      logger.warn('Unauthenticated community subscription attempt', { socketId: socket.id })
      return
    }
    if (!joinRoomWithCap(socket, communityFeed.ROOM)) return
    try {
      socket.emit('community:feed', await communityFeed.listPosts({ limit: communityFeed.BACKLOG, viewerId: socket.data.userId }))
    } catch (err) {
      // Same rule as the market backlog: a failed read must not be dressed up as
      // an empty stream, because the client takes [] to mean "nothing posted yet".
      logger.warn('Socket', 'Community backlog read failed', err, { socketId: socket.id })
    }
  })

  // Task 5.5: Price updates subscription
  // All clients subscribe to "price:updates" room for price data
  socket.on('subscribe:price', async () => {
    if (!joinRoomWithCap(socket, 'price:updates')) return
    // The feed's cached snapshot, so joining is instant — but only while it is
    // still current. The feed stops talking to the chain when the room empties
    // (priceEngine's shouldPoll), so `latest` on a room that has been empty for
    // a while is exactly as old as that gap; observed live at 11 minutes.
    // Stale beats a moment's delay nowhere, so past one poll interval the
    // joiner reads a fresh snapshot — and the timer that restarts on this
    // socket joining keeps it current from then on.
    const snapshot = getLatestPriceSnapshot()
    if (isSnapshotCurrent(snapshot, getPriceFeedStatus().pollMs)) {
      socket.emit('price:current', snapshot)
      return
    }
    try {
      socket.emit('price:current', await buildPriceSnapshot())
    } catch (err) {
      logger.warn('Socket', 'Price snapshot failed', err, { socketId: socket.id })
    }
  })

  // Task 5.5: Live blocks subscription
  // All clients subscribe to "blocks:live" room for new blockchain blocks
  socket.on('subscribe:blocks', () => {
    if (!joinRoomWithCap(socket, 'blocks:live')) return
    // Mirror the market/price handlers and answer the subscription with
    // something: a page that joins between two blocks would otherwise show no
    // live data at all until the next height lands.
    const latest = getBroadcastLatestBlock()
    if (latest) socket.emit('block:new', latest)
    logger.info('Socket subscribed to block updates', { socketId: socket.id })
  })

  // Per-user notification subscription — mirrors the wallet room pattern.
  // Clients emit 'subscribe:user' with their Mongo user id to receive
  // live 'notification' events (see services/notify.js).
  socket.on('subscribe:user', (userId) => {
    if (!userId || typeof userId !== 'string' || !/^[0-9a-fA-F]{24}$/.test(userId)) {
      logger.warn('Invalid user subscription attempt', { socketId: socket.id, userId })
      return
    }
    // A well-formed Mongo id was previously enough to join another
    // account's notification room — this only allows subscribing to your
    // own, verified via the JWT decoded in io.use() above.
    if (!socket.data.userId || socket.data.userId !== userId) {
      logger.warn('User subscription id mismatch', { socketId: socket.id, authedUserId: socket.data.userId, requestedUserId: userId })
      return
    }
    if (!joinRoomWithCap(socket, `user:${userId}`)) return
    logger.info('Socket subscribed to user notifications', { socketId: socket.id, userId })
  })

  socket.on('unsubscribe:user', (userId) => {
    if (!userId || typeof userId !== 'string' || !/^[0-9a-fA-F]{24}$/.test(userId)) return
    socket.leave(`user:${userId}`)
  })

  // Per-conversation messaging subscription — joined while a chat thread is
  // open so both participants receive 'message:new' pushes in real time.
  socket.on('subscribe:conversation', async (conversationId) => {
    if (!conversationId || typeof conversationId !== 'string' || !/^[0-9a-fA-F]{24}$/.test(conversationId)) {
      logger.warn('Invalid conversation subscription attempt', { socketId: socket.id, conversationId })
      return
    }
    // A well-formed conversation id used to be enough to receive both
    // participants' live messages — now requires actually being one of them.
    if (!socket.data.userId) {
      logger.warn('Unauthenticated conversation subscription attempt', { socketId: socket.id, conversationId })
      return
    }
    const convo = await Conversation.findOne({ _id: conversationId, participants: socket.data.userId }).select('_id')
    if (!convo) {
      logger.warn('Conversation subscription denied — not a participant', { socketId: socket.id, userId: socket.data.userId, conversationId })
      return
    }
    if (!joinRoomWithCap(socket, `conversation:${conversationId}`)) return
    logger.info('Socket subscribed to conversation', { socketId: socket.id, conversationId })
  })

  socket.on('unsubscribe:conversation', (conversationId) => {
    if (!conversationId || typeof conversationId !== 'string' || !/^[0-9a-fA-F]{24}$/.test(conversationId)) return
    socket.leave(`conversation:${conversationId}`)
  })

  // Task 5.1: Handle socket disconnection
  // Cleanup: Socket.IO automatically removes socket from all rooms
  socket.on('disconnect', () => {
    logger.info('Socket disconnected', { socketId: socket.id })
  })

  // Handle socket errors
  // Logs errors for debugging connection issues
  socket.on('error', (error) => {
    socketErrorsTotal.inc()
    logger.error('Socket error', { socketId: socket.id, error })
  })
})

  return new Promise((resolve) => {
    server.listen(PORT, () => {
      logger.info('Server listening', { port: PORT });
      resolve();
    });
  }).then(() => {
    // Start background workers (non-blocking)
    startBackgroundWorkers().catch(err => logger.error('workers', 'Background workers failed', err));

    // Each job below reads its own schedule from the environment, so one bad
    // REVIEW_CAPACITY_CRON value used to take the whole API with it: `start()` is a
    // bare call in this chain, a throw rejected it, the catch at the bottom logged
    // "Server startup failed" and exited 1 — every route offline because one timer
    // could not be parsed. A failing schedule should cost that schedule, not the
    // process. (`{"error":{}}` in that log line is pino finding no enumerable
    // message on the thrown value, which is why the failure looked unexplained.)
    const startJob = (name) => {
      try {
        require(`./jobs/${name}`).start();
      } catch (err) {
        // logger.error takes (context, message, error, data) — the error goes in the
        // third slot, which is what fills in errorMessage/errorStack.
        logger.error('job-boot', `${name} failed to start, its schedule is not running`, err, { job: name });
      }
    };

    // Reconciles pending/failed transactions against the chain (pull-based;
    // despite the name it emits no socket events).
    const stopBlockListener = startBlockchainListener();

    // Pushes every new block to the `blocks:live` room as `block:new`. Without
    // this the clients that subscribe to blocks sat on a poll and nothing ever
    // arrived — see services/blockBroadcaster.js.
    const stopBlockBroadcast = startBlockBroadcaster(io);

    // Pushes the on-chain market price, the Mallpoint peg and 24h traded volume
    // to the `price:updates` room. This used to be a `setInterval` that called a
    // no-op `priceEngine.resetDailyVolume()` and logged "Daily volume reset" —
    // a job that described work nothing did. Volume is now measured from the
    // ledger instead of being reset anywhere. See services/priceEngine.js.
    const stopPriceFeed = startPriceFeed(io);

    // Holds the io reference for the `market:feed` room so settled purchases
    // and new listings can be published as they are recorded.
    const stopMarketFeed = startMarketFeed(io);

    // Monthly badge snapshot (14th of each month, see jobs/badgeSnapshot.js).
    // Not Redis-gated like startBackgroundWorkers() above — it's a plain
    // node-cron schedule, and the streak check it depends on already
    // degrades gracefully (reads as "no badge") when Redis is unavailable.
    startJob('badgeSnapshot');

    // Records who led the task economy each hour — both the all-time board at
    // that instant and who earned the most inside the hour (see
    // jobs/participationSnapshots.js). This is the only way the leaderboard's
    // history exists at all: the board is derived from current totals, so an
    // hour that passed unrecorded can never be redrawn afterwards.
    startJob('participationSnapshots');

    // Auto-tops-up the operator wallet's gas balance from the treasury before
    // it runs dry (see jobs/operatorStakeWatcher.js) — badge issuance,
    // Mallpoints awards, and EDU chain anchoring all sign with the operator
    // key and fail together the moment it hits zero.
    startJob('operatorStakeWatcher');

    // Claims the treasury's staking rewards (x/mint inflation via
    // x/distribution) back into its liquid balance — see
    // jobs/treasuryRewardsSweeper.js. This is what makes the treasury a real
    // ongoing source of stake in production rather than something that only
    // ever depletes. No-ops harmlessly until scripts/delegate-treasury.js has
    // bonded some treasury stake to a validator.
    startJob('treasuryRewardsSweeper');

    // Hourly liquidity-pool reconciliation (see jobs/liquidityReconciliation.js):
    // previously runReconciliationJob was only reachable via
    // POST /api/admin/reconciliation/run, so failed liquidity bookkeeping
    // lingered until an operator noticed. The cron run makes discrepancies
    // self-heal; skipped entirely when DISABLE_CRON=1.
    startJob('liquidityReconciliation');

    // Daily on-chain anchoring of the tamper-evident audit ledger's head
    // hash (see jobs/auditChainAnchor.js): broadcasts a tx whose memo
    // commits to the current AuditChain head, so even a raw-DBA rewrite of
    // MongoDB is contradicted by a public on-chain witness. Skipped when
    // DISABLE_CRON=1; degrades to logged anchor intents when no system
    // signer mnemonic is configured.
    startJob('auditChainAnchor');

    // Hourly pending-task email digests to the category admins who own each
    // open queue (validator / kyc / treasury / mining), plus a combined digest
    // to every super admin — see jobs/pendingTaskNotifier.js. Counts mirror the
    // adminPanel.js pending filters exactly, and a changed-counts/reminder
    // cooldown keeps "always notify" responsive to new work without re-mailing
    // an unchanged queue every hour. Skipped when DISABLE_CRON=1.
    startJob('pendingTaskNotifier');

    // Hourly chain↔ledger balance check (see jobs/chainParityMonitor.js):
    // recomputes x/mlcoin's own supply identity from the raw store read,
    // compares every on-chain per-activity position with this backend's
    // durable record of the same movement, stores the report, and emails
    // treasury/super admins when the two disagree or a component missed a flow.
    // Read-only — it moves nothing. Skipped when DISABLE_CRON=1.
    startJob('chainParityMonitor');

    // Hourly refund of cash-outs whose sell broadcast went through but whose
    // M-Pesa payout died (see jobs/withdrawalRefundSweeper.js): signs the MLCNS
    // back to the holder from the treasury wallet and marks the row `refunded`,
    // then emails the treasury admins the refunds it could not sign. Gated on
    // WITHDRAWAL_AUTO_REFUND_ENABLED and skipped when DISABLE_CRON=1.
    startJob('withdrawalRefundSweeper');

    // Every five minutes (see jobs/buyCreditSweeper.js): credits purchases an
    // M-Pesa callback marked 'confirmed' when the browser never called
    // /api/buy/credit (closed tab, or a failed attempt when Vault/chain was
    // unavailable). Uses the same atomic claim as the HTTP route.
    startJob('buyCreditSweeper');

    // Every minute (see jobs/heldTransferReleaseJob.js): broadcasts signed
    // transactions that spent their 24-hour guardrails cooling-off hold, and
    // marks a release failed (never debits again) when the chain rejects it.
    startJob('heldTransferReleaseJob');

    // Hourly reviewer rotation (see jobs/reviewerTerm.js): a Proof Reviewer seat
    // is held for 19 days, then this gives it up, returns the holder's FULL stake
    // to their MLPTS balance, takes them off the rounds they had not voted in, and
    // starts their 12-hour restake cooldown — with an email, because both the seat
    // and the balance changed. Read-and-refund only; it never slashes. Gated on
    // MINES_REVIEWER_TERM_ENFORCEMENT and skipped when DISABLE_CRON=1.
    startJob('reviewerTerm');

    // Every 10 minutes (see jobs/reviewCapacityPoll.js): measures how many review
    // votes each staked reviewer owes and how long the backlog would take to
    // clear; past the threshold it opens a Governance poll asking the reviewers
    // themselves whether to raise reviewers-per-task and approve the staked
    // accounts waiting on approval, then tallies it by stake weight when it
    // closes. Gated on REVIEW_CAPACITY_POLLS and skipped when DISABLE_CRON=1.
    startJob('reviewCapacityPoll');

    // Every minute (see jobs/communityReviewSweep.js): new community posts spend
    // twelve minutes in a live agree/disagree vote; a vote that crosses the
    // majority is resolved on the request itself, so this sweep exists for the
    // windows that simply lapse. The expiry rule is shared with the route
    // (services/communityReview.js) so a missed live decision and a swept one
    // cannot disagree.
    startJob('communityReviewSweep');

    // Nightly KYC retention sweep (see jobs/kycRetentionCleanup.js): deletes
    // KYC records whose retention period has lapsed AND whose PII was already
    // erased. Deletion is the second half of the retention promise — without
    // it, "expires at" dates were written but never acted on, so records
    // accumulated forever. Set KYC_RETENTION_DRY_RUN=1 to observe before the
    // first live sweep. Skipped when DISABLE_CRON=1.
    startJob('kycRetentionCleanup');

    // Cleanup on shutdown. SIGTERM is what `kill`, nodemon, systemd and PM2
    // actually send — handling only SIGINT meant the ordinary restart path
    // exited without stopping any of these loops.
    const shutdown = (signal) => {
      logger.info('Shutting down...', { signal })
      if (stopBlockListener) stopBlockListener()
      if (stopBlockBroadcast) stopBlockBroadcast()
      if (stopPriceFeed) stopPriceFeed()
      if (stopMarketFeed) stopMarketFeed()
      process.exit(0)
    }
    process.on('SIGINT', () => shutdown('SIGINT'))
    process.on('SIGTERM', () => shutdown('SIGTERM'))
  });
}

start().catch(err => { logger.error('startup', 'Server startup failed', err); process.exit(1); });
