/** Wraps the backend's sponsored-gas (paymaster) endpoints in backend/src/routes/send.js. */
import { api, type ApiResult } from './api';

export interface GasSponsorAllowance {
  granter: string;
  grantee: string | null;
  typeUrl: string;
  spendLimit: { denom: string; amount: string }[];
  expiration: string | null;
  active: boolean;
}

export interface GasSponsorStatus {
  success: boolean;
  configured: boolean;
  keyCustody: string;
  sponsorAddress: string | null;
  costMlpts: number;
  spendLimit: { denom: string; amount: string };
  spendLimitStake: number;
  allowanceTtlSeconds: number;
  gasPrice: string;
  reason: string | null;
  allowance: GasSponsorAllowance | null;
}

export interface GasSponsorGrantResponse {
  success: boolean;
  sponsored: boolean;
  reused: boolean;
  granter: string;
  txHash?: string;
  height?: number;
  costMlpts: number;
  spendLimit?: { denom: string; amount: string };
  expiration?: string | null;
  allowance?: GasSponsorAllowance;
}

export const gasSponsorApi = {
  status(address: string): Promise<ApiResult<GasSponsorStatus>> {
    return api.get(`/api/send/gas/sponsor/${address}`);
  },
  grant(address: string): Promise<ApiResult<GasSponsorGrantResponse>> {
    return api.post('/api/send/gas/sponsor', { address });
  },
};
