/**
 * Real chain-validator API service — wraps the backend's Cosmos x/staking
 * validator endpoints (distinct from Mines Proof Reviewers, see minesApi.ts).
 * Maps to: GET/POST /api/validators/*
 */
import { api } from './api';
import { type ApiResult } from './api';

export interface ChainValidator {
  id: string;
  operatorAddress: string;
  name: string;
  description: string;
  commission: number;
  apr: number;
  totalStaked: number;
  /** null when the chain's /cosmos/slashing signing record for this validator
   * could not be read — "unknown", not 100 and not 0. */
  uptime: number | null;
  logo: string;
  status: string;
}

export interface ValidatorLeaderboardEntry {
  operatorAddress: string;
  name: string;
  identity: string;
  website: string;
  details: string;
  commission: string;
  totalStaked: number;
  votingPower: number;
  status: string;
  /** null = no signing record readable for this validator, so uptime is
   * unknown rather than perfect. */
  uptime: number | null;
  missedBlocks: number | null;
  jailed: boolean;
  tokens: number;
  reputationScore: number;
  /** Which terms reputationScore was computed from — says so when uptime was
   * missing instead of letting a 55%-uptime score read as if it counted it. */
  reputationBasis: string;
}

/**
 * The chain reports validators as BOND_STATUS_BONDED / BOND_STATUS_NOT_BONDED /
 * BOND_STATUS_UNBONDED…, so a substring test on "BONDED" also matches
 * NOT_BONDED and would send a delegation to a validator that cannot bond it.
 */
export function isBondedValidator(status: string): boolean {
  const s = String(status ?? '').toUpperCase();
  return s.includes('BONDED') && !s.includes('NOT_BONDED') && !s.includes('UNBOND');
}

export interface ValidatorApplication {
  _id: string;
  applicantAddress: string;
  validatorAddress: string;
  moniker: string;
  website: string;
  details: string;
  selfDelegationAmount: string;
  denom: string;
  status: 'pending' | 'approved' | 'rejected';
  isActiveValidator: boolean;
  submittedAt: string;
  reviewedAt?: string;
  reviewer?: string;
  reviewNotes?: string;
}

export interface ApplyPayload {
  applicantAddress: string;
  validatorAddress?: string;
  moniker: string;
  website?: string;
  details?: string;
  selfDelegationAmount?: string;
  denom?: string;
}

class ValidatorsApi {
  async list(): Promise<ApiResult<{ validators: ChainValidator[]; partial?: boolean; partialReasons?: string[] }>> {
    return api.get('/api/validators/list');
  }

  /**
   * `partial` is the completeness of the chain reads this ranking was built
   * from: the bonded validator set, the slashing signing records and the
   * bonded pool are three separate paged reads, and if any of them stopped
   * early or failed, some of the terms in every reputation score are missing
   * from it. A ranking is not the whole truth in that case, and the page has
   * to say so rather than rendering the rows as if nothing had.
   */
  async leaderboard(): Promise<ApiResult<{ validators: ValidatorLeaderboardEntry[]; partial?: boolean; partialReasons?: string[] }>> {
    return api.get('/api/validators/leaderboard');
  }

  async getDetail(operatorAddress: string): Promise<ApiResult<{ validator: ValidatorLeaderboardEntry }>> {
    return api.get(`/api/validators/detail/${encodeURIComponent(operatorAddress)}`);
  }

  async apply(payload: ApplyPayload): Promise<ApiResult<{ application: ValidatorApplication }>> {
    return api.post('/api/validators/apply', payload);
  }

  async myApplication(address: string): Promise<ApiResult<{ application: ValidatorApplication | null; onChainBonded?: boolean }>> {
    if (!address) return { ok: false, error: 'Wallet address is required' };
    return api.get('/api/validators/my-application', { address });
  }
}

export const validatorsApi = new ValidatorsApi();
