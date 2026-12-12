const faucetService = require('../services/faucetService');

// Mock dependencies
// Factory mocks (not auto-mock) so Jest never has to load the real
// @cosmjs/proto-signing module tree — @cosmjs/crypto@0.39's argon2 support
// pulls in an ESM-only transitive dependency that Jest's default CJS
// resolution can't parse, which auto-mocking would otherwise trigger.
jest.mock('../services/blockchainListener');
jest.mock('@cosmjs/proto-signing', () => ({
  DirectSecp256k1Wallet: { fromKey: jest.fn() },
  DirectSecp256k1HdWallet: { fromMnemonic: jest.fn() },
}));
jest.mock('@cosmjs/stargate', () => ({
  SigningStargateClient: { connectWithSigner: jest.fn() },
  GasPrice: { fromString: jest.fn(() => ({})) },
  calculateFee: jest.fn(() => ({ amount: [{ denom: 'stake', amount: '1000' }], gas: '250000' })),
}));

describe('Faucet Service Tests', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('validateFaucetRequest', () => {
    test('should validate valid faucet request', () => {
      const request = {
        walletAddress: 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg',
        amount: 1000
      };
      
      const result = faucetService.validateFaucetRequest(request);
      expect(result.valid).toBe(true);
    });

    test('should reject request with invalid address', () => {
      const request = {
        walletAddress: 'invalid-address',
        amount: 1000
      };
      
      const result = faucetService.validateFaucetRequest(request);
      expect(result.valid).toBe(false);
      expect(result.error).toContain('Invalid address');
    });

    test('should reject request with zero amount', () => {
      const request = {
        walletAddress: 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg',
        amount: 0
      };
      
      const result = faucetService.validateFaucetRequest(request);
      expect(result.valid).toBe(false);
    });

    test('should reject request exceeding max amount', () => {
      const request = {
        walletAddress: 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg',
        amount: 100000
      };
      
      const result = faucetService.validateFaucetRequest(request);
      expect(result.valid).toBe(false);
      expect(result.error).toContain('exceeds maximum');
    });
  });

  describe('checkCooldown', () => {
    test('should allow request if no previous request', () => {
      const lastRequestTime = null;
      const cooldownMs = 60000;
      
      const canRequest = faucetService.checkCooldown(lastRequestTime, cooldownMs);
      expect(canRequest).toBe(true);
    });

    test('should allow request after cooldown period', () => {
      const lastRequestTime = Date.now() - 70000; // 70 seconds ago
      const cooldownMs = 60000;
      
      const canRequest = faucetService.checkCooldown(lastRequestTime, cooldownMs);
      expect(canRequest).toBe(true);
    });

    test('should reject request within cooldown period', () => {
      const lastRequestTime = Date.now() - 30000; // 30 seconds ago
      const cooldownMs = 60000;
      
      const canRequest = faucetService.checkCooldown(lastRequestTime, cooldownMs);
      expect(canRequest).toBe(false);
    });
  });

  // preflightMlcnsPayout is what POST /api/mallpoints/convert consults BEFORE
  // it debits a Mallpoints balance, so an impossible payout surfaces as one
  // actionable answer instead of a debit, a rollback and a 502. These cases
  // cover the checks that answer without reading Redis, Vault or the chain.
  describe('preflightMlcnsPayout', () => {
    const addr = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';

    test('refuses an amount over the per-request cap and reports the cap', async () => {
      const block = await faucetService.preflightMlcnsPayout(addr, 1e9);

      expect(block).toMatchObject({ status: 400, code: 'over_payout_limit' });
      expect(typeof block.maxMlcns).toBe('number');
      expect(block.error).toContain(String(block.maxMlcns));
    });

    test('refuses a malformed address instead of failing later inside the payout', async () => {
      const block = await faucetService.preflightMlcnsPayout('not-an-address', 10);

      expect(block).toMatchObject({ status: 400, code: 'invalid_address' });
    });

    test('refuses a non-positive amount', async () => {
      await expect(faucetService.preflightMlcnsPayout(addr, 0)).resolves.toMatchObject({ code: 'invalid_amount' });
      await expect(faucetService.preflightMlcnsPayout(addr, -5)).resolves.toMatchObject({ code: 'invalid_amount' });
      await expect(faucetService.preflightMlcnsPayout(addr, 'abc')).resolves.toMatchObject({ code: 'invalid_amount' });
    });

    // The shape of the answer is the contract the conversion route renders, so
    // a caller can always tell "cannot pay yet" from "cannot pay this".
    test('every refusal carries a status, a machine code and a readable error', async () => {
      const refusals = await Promise.all([
        faucetService.preflightMlcnsPayout('bogus', 10),
        faucetService.preflightMlcnsPayout(addr, 0),
        faucetService.preflightMlcnsPayout(addr, 1e9),
      ]);

      for (const block of refusals) {
        expect(typeof block.status).toBe('number');
        expect(typeof block.code).toBe('string');
        expect(block.error.length).toBeGreaterThan(10);
      }
    });

    // What production actually gates on is *custody*, not the environment name.
    // The old `if (isProduction) return false` predated this deployment having a
    // secrets manager at all; once Vault held the faucet key it stopped
    // protecting anything and only made every conversion answer `503
    // payout_disabled` to real users (and blocked settling a *paid* purchase,
    // which routes through the same creditMlcns). So: production pays out only
    // when the key can come from Vault, never from a plaintext env var, and free
    // faucet handouts stay off in production regardless.
    const withFaucetIn = async (env, fn) => {
      const original = { ...process.env };
      process.env.NODE_ENV = 'production';
      // config/index.js refuses to load in production without its required
      // secrets, so the reload needs a stand-in set. These are throwaway values
      // for a module that is never connected to anything in this test.
      process.env.MONGO_URI = 'mongodb://127.0.0.1:27020/preflight_test';
      for (const name of ['JWT_SECRET', 'SESSION_SECRET', 'ADMIN_API_KEY', 'MONITORING_API_KEY', 'FIELD_ENCRYPTION_KEY', 'FIELD_BLIND_INDEX_KEY']) {
        process.env[name] = require('crypto').randomBytes(16).toString('hex');
      }
      // A dead-address Vault must fail instantly rather than on a timeout.
      process.env.VAULT_MAX_RETRIES = '1';
      try {
        Object.assign(process.env, env);
        jest.resetModules();
        await fn(require('../services/faucetService'));
      } finally {
        for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
        Object.assign(process.env, original);
        delete process.env.VAULT_ADDR;
        delete process.env.VAULT_TOKEN;
        delete process.env.VAULT_ROLE_ID;
        delete process.env.VAULT_SECRET_ID;
        delete process.env.VAULT_MAX_RETRIES;
        jest.resetModules();
      }
    };

    const VAULT_UP = { VAULT_ADDR: 'http://127.0.0.1:8200', VAULT_TOKEN: 'test-token' };
    const VAULT_DOWN = { VAULT_ADDR: 'http://127.0.0.1:1', VAULT_TOKEN: 'test-token' };
    // backend/.env carries VAULT_ADDR + an AppRole pair, and dotenv does not
    // overwrite a key that already exists — so an empty string is what actually
    // pins "Vault is not the configured source" for the custody test below.
    const NO_VAULT = { VAULT_ADDR: '', VAULT_TOKEN: '', VAULT_ROLE_ID: '', VAULT_SECRET_ID: '' };

    test('production allows payouts only when Vault holds the key', async () => {
      await withFaucetIn(VAULT_UP, (svc) => {
        expect(svc.payoutKeyCustody()).toBe('vault');
        expect(svc.isFaucetEnabled()).toBe(true);
      });
    });

    test('production refuses payouts that could only sign from a plaintext env key', async () => {
      await withFaucetIn(
        { ...NO_VAULT, FAUCET_MNEMONIC: 'abandon '.repeat(11) + 'about', FAUCET_PRIVATE_KEY_HEX: 'aa'.repeat(32) },
        async (svc) => {
          expect(svc.payoutKeyCustody()).toBe('env');
          expect(svc.isFaucetEnabled()).toBe(false);
          expect(svc.payoutDisabledReason()).toMatch(/plaintext env-var key/);
          const block = await svc.preflightMlcnsPayout(addr, 10);
          expect(block).toMatchObject({ status: 503, code: 'payout_disabled' });
        }
      );
    });

    test('a configured-but-unanswering Vault fails closed as payout_key_locked, not as an unconfigured server', async () => {
      await withFaucetIn(VAULT_DOWN, async (svc) => {
        expect(svc.isFaucetEnabled()).toBe(true);
        const block = await svc.preflightMlcnsPayout(addr, 10);
        expect(block).toMatchObject({ status: 503, code: 'payout_key_locked' });
        expect(block.error).toMatch(/unseal/i);
        // preflight must never be the thing that moves a balance.
        await expect(svc.creditMlcns(addr, 10)).rejects.toMatchObject({ status: 503 });
      });
    });

    test('FAUCET_ENABLED=false still wins over Vault custody, and free grants stay off in production', async () => {
      await withFaucetIn({ ...VAULT_UP, FAUCET_ENABLED: 'false' }, (svc) => {
        expect(svc.isFaucetEnabled()).toBe(false);
        expect(svc.payoutDisabledReason()).toMatch(/FAUCET_ENABLED=false/);
      });
      await withFaucetIn(VAULT_UP, (svc) => {
        // Enabling settlement credits in production is not permission to drip
        // free MLCNS/stake to any posted address.
        expect(svc.isFaucetEnabled()).toBe(true);
        expect(svc.isFreeGrantEnabled()).toBe(false);
      });
    });

    test('status reports the custody and the reason so an operator is not guessing', async () => {
      await withFaucetIn(VAULT_DOWN, async (svc) => {
        const status = await svc.getFaucetStatus();
        expect(status.keyCustody).toBe('vault');
        expect(status.enabled).toBe(true);
        // Vault is not answering, so nothing is actually configured for use —
        // and the plaintext FAUCET_PRIVATE_KEY_HEX the box may still carry must
        // not count as a payout source in production.
        expect(status.configured).toBe(false);
        expect(status.source).toBeNull();
      });
    });
  });
});
