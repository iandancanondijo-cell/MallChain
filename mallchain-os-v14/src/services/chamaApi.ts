/** Chama / ROSCA savings circles — wraps backend/src/routes/chamas.js. */
import { api, type ApiResult } from './api';

export interface ChamaMember {
  address: string;
  name: string;
  joinedAt?: string;
  isCreator: boolean;
  isMe: boolean;
}

export interface ChamaContribution {
  memberAddress: string;
  txHash: string;
  amount: number;
  paidAt?: string;
}

export interface ChamaCircle {
  id: string;
  name: string;
  description: string;
  contributionMlcns: number;
  memberCap: number;
  cycleIntervalDays: number;
  status: 'open' | 'active' | 'completed' | 'cancelled';
  inviteCode: string | null;
  memberCount: number;
  members: ChamaMember[];
  currentCycle: number;
  totalCycles: number;
  currentRecipientAddress: string | null;
  cycleStartedAt: string | null;
  cycleContributions: ChamaContribution[];
  paidCount: number;
  requiredCount: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface ChamaPreview {
  name: string;
  description: string;
  contributionMlcns: number;
  memberCap: number;
  memberCount: number;
  cycleIntervalDays: number;
  status: string;
  creatorName: string;
}

export interface CreateChamaInput {
  name: string;
  description?: string;
  contributionMlcns: number;
  memberCap: number;
  cycleIntervalDays: number;
  walletAddress: string;
}

class ChamaApi {
  async mine(): Promise<ApiResult<{ circles: ChamaCircle[] }>> {
    return api.get('/api/chamas/mine');
  }

  async create(input: CreateChamaInput): Promise<ApiResult<{ success: boolean; chama: ChamaCircle }>> {
    return api.post('/api/chamas', input);
  }

  async join(input: { inviteCode: string; walletAddress: string; name?: string }): Promise<ApiResult<{ success: boolean; chama: ChamaCircle }>> {
    return api.post('/api/chamas/join', input);
  }

  async preview(code: string): Promise<ApiResult<{ circle: ChamaPreview }>> {
    return api.get(`/api/chamas/invite/${encodeURIComponent(code)}`);
  }

  async get(id: string): Promise<ApiResult<{ chama: ChamaCircle }>> {
    return api.get(`/api/chamas/${encodeURIComponent(id)}`);
  }

  async start(id: string): Promise<ApiResult<{ success: boolean; chama: ChamaCircle }>> {
    return api.post(`/api/chamas/${encodeURIComponent(id)}/start`, {});
  }

  async contribute(id: string, input: { fromAddress: string; txHash: string }): Promise<ApiResult<{ success: boolean; cycleComplete: boolean; chama: ChamaCircle }>> {
    return api.post(`/api/chamas/${encodeURIComponent(id)}/contributions`, input);
  }

  async cancel(id: string): Promise<ApiResult<{ success: boolean; chama: ChamaCircle }>> {
    return api.post(`/api/chamas/${encodeURIComponent(id)}/cancel`, {});
  }

  async leave(id: string): Promise<ApiResult<{ success: boolean; chama: ChamaCircle | null }>> {
    return api.post(`/api/chamas/${encodeURIComponent(id)}/leave`, {});
  }
}

export const chamaApi = new ChamaApi();
