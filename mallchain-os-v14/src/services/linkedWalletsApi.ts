/** Multi-wallet linking API — wraps backend/src/routes/linkedWallets.js. */
import { api, type ApiResult } from './api';
import { signWalletLinkProof } from './auth';

export interface LinkedWalletInfo {
  address: string;
  label: string;
  linkedAt: string | null;
}

export interface LinkedWalletsResponse {
  primary: { address: string; linkedAt: string | null } | null;
  wallets: LinkedWalletInfo[];
  limit: number;
}

export interface AddLinkedWalletResult {
  ok: boolean;
  alreadyLinked?: boolean;
  wallet?: LinkedWalletInfo;
}

class LinkedWalletsApi {
  async list(): Promise<ApiResult<LinkedWalletsResponse>> {
    return api.get('/api/wallet/linked-wallets');
  }

  async add(params: {
    address: string;
    mnemonic: string;
    label?: string;
    challengeId?: string;
    approvalToken?: string;
  }): Promise<ApiResult<AddLinkedWalletResult>> {
    const proof = await signWalletLinkProof(params.address, params.mnemonic);
    return api.post('/api/wallet/linked-wallets', {
      ...proof,
      label: params.label,
      challengeId: params.challengeId,
      approvalToken: params.approvalToken,
    });
  }

  async remove(address: string): Promise<ApiResult<{ ok: boolean; address: string }>> {
    return api.del(`/api/wallet/linked-wallets/${encodeURIComponent(address)}`);
  }
}

export const linkedWalletsApi = new LinkedWalletsApi();
