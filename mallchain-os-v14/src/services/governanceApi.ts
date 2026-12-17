/** Real governance API — wraps backend/src/routes/governance.js (broadcast lives in governanceTx.ts). */
import { api } from './api';
import { type ApiResult } from './api';

export interface ProposalTally {
  yes: string;
  no: string;
  abstain: string;
  veto?: string;
  total: string;
  yesPct: number;
  noPct: number;
  abstainPct: number;
  vetoPct: number;
}

export interface Proposal {
  id: string;
  status: 'active' | 'passed' | 'rejected' | 'failed' | 'deposit' | 'unknown';
  statusRaw: string;
  title: string;
  summary: string;
  submitTime?: string;
  votingStartTime?: string;
  votingEndTime?: string;
  depositEndTime?: string;
  totalDeposit: Array<{ denom: string; amount: string }>;
  /** Which on-chain governance module the proposal lives in. */
  module?: 'custom' | 'cosmos';
  /** Executable message type URLs attached to the proposal. */
  messages?: string[];
  proposer?: string | null;
  metadata?: string;
  tally: ProposalTally;
  userVote?: {
    voted: boolean;
    option?: string;
    weightedOptions?: Array<{ option: string; weight: string }>;
  };
}

export interface DepositParams {
  min_deposit: Array<{ denom: string; amount: string }>;
  max_deposit_period: string;
}

export interface VotingPower {
  address: string;
  totalStaked: string;
  /** Bank (spendable) balance of the bond denom — what can still be delegated.
   * null means the node could not be asked, which the UI must show as unknown
   * rather than as a zero that blocks delegating. */
  liquidStake: string | null;
  denom: string;
  delegations: Array<{ validatorAddress: string; amount: string; denom: string }>;
}

/** The chain's own governance rules, read live rather than assumed. */
export interface GovRules {
  available: boolean;
  /** Module the live params were read from; null when neither answered. */
  module?: 'custom' | 'cosmos' | null;
  denom: string;
  minDeposit: string | null;
  maxDepositPeriod: string | null;
  votingPeriod: string | null;
  expeditedVotingPeriod: string | null;
  expeditedMinDeposit: string | null;
  quorum: string | null;
  threshold: string | null;
  vetoThreshold: string | null;
  burnVoteVeto: boolean | null;
  unbondingPeriod: string | null;
  bondedStake: string | null;
  /** quorum × bonded stake, in base units — the tally floor in tokens. */
  quorumStake: string | null;
}

/**
 * Reviewer capacity — the off-chain half of this page.
 *
 * Everything above is x/gov: MLCNS delegators voting on chain parameters. The
 * numbers below are a Mines review-work rule (how many reviewers each submission
 * is assigned to, and which already-staked applicants the platform approves),
 * decided by staked Proof Reviewers with their bond as the weight. Same page
 * because it is the same act — being asked to vote — different mechanics, so it
 * is typed and fetched separately rather than folded into Proposal.
 */

/** The measurement that justifies (or refuses) a ballot, from the live queue. */
export interface CapacitySnapshot {
  measured_at: string;
  reviewers_per_task: number;
  ceiling: number;
  staked_reviewers: number;
  /** null = the approval list could not be read, which is not the same answer as 0. */
  eligible_reviewers: number | null;
  open_submissions: number;
  open_vote_slots: number;
  unassigned_submissions: number;
  projected_vote_slots: number;
  votes_per_reviewer: number | null;
  minutes_per_vote: number;
  minutes_to_clear: number | null;
  band_minutes: number;
  trigger_votes: number;
  pending_applicants: number;
  approvable_accounts: string[];
  allow_list_readable: boolean;
  overloaded: boolean;
}

/** What a YES changes, fixed when the poll opens so it cannot widen after. */
export interface CapacityProposal {
  extraReviewersPerTask: number;
  reviewersPerTaskBefore: number;
  reviewersPerTaskAfter: number;
  ceiling: number;
  autoApproveStakedApplicants: boolean;
}

export interface CapacityOutcome {
  approved: boolean | null;
  /** majority_yes | majority_no | tie | no_quorum | admin | …_apply_failed */
  reason: string;
  bonusReviewers: number | null;
  reviewersPerTask: number | null;
  applicantsApproved: number | null;
  approvedAccounts: Array<Record<string, unknown> | string>;
}

/** The measurement recorded when the ballot opened — the claim being voted on. */
export interface CapacityPollTrigger {
  stakedReviewers: number;
  eligibleReviewers: number | null;
  openSubmissions: number;
  openVoteSlots: number;
  votesPerReviewer: number | null;
  minutesPerVote: number;
  minutesToClear: number | null;
  bandMinutes: number;
  triggerVotes: number;
  pendingApplicants: number;
  /** The bonded accounts a yes approves, fixed at open time so the mandate cannot widen. */
  approvableAccounts: string[];
}

export interface CapacityPoll {
  _id: string;
  status: 'open' | 'approved' | 'rejected' | 'expired' | 'cancelled';
  question: string;
  openedAt: string;
  closesAt: string;
  cooldownUntil: string | null;
  decidedAt: string | null;
  /** Staked accounts at open time — the denominator for quorum. */
  electorate: number;
  quorum: number;
  proposal: CapacityProposal;
  trigger?: CapacityPollTrigger;
  outcome?: CapacityOutcome;
  votes?: Array<{ validator_id: string; option: 'yes' | 'no'; weight: number; at: string }>;
  /** Weight = bond (MLPTS), count = ballots. Different questions, and they can disagree. */
  yesWeight: number;
  noWeight: number;
  yesCount: number;
  noCount: number;
  /** The signed-in account's own ballot on this poll, if it has one. */
  my_ballot?: 'yes' | 'no' | null;
}

/** A decided poll, as the summary list trims it — the ballot list only matters live. */
export interface RecentCapacityPoll {
  _id: string;
  status: 'approved' | 'rejected' | 'expired' | 'cancelled';
  question: string;
  openedAt: string;
  decidedAt: string | null;
  quorum: number;
  yesWeight: number;
  noWeight: number;
  yesCount: number;
  noCount: number;
  proposal: CapacityProposal;
  outcome?: CapacityOutcome;
  trigger?: { votesPerReviewer?: number; minutesToClear?: number };
}

export interface ReviewerCapacityView {
  snapshot: CapacitySnapshot;
  /** Why there is no ballot on the table right now; null when one is open or due. */
  blocker: string | null;
  bonus_reviewers: number;
  next_poll_at: string | null;
  open_poll: CapacityPoll | null;
  can_vote: boolean;
  recent: RecentCapacityPoll[];
}

/** What the backend confirms after recording a ballot. */
export interface CapacityBallotReceipt {
  poll_id: string;
  option: 'yes' | 'no';
  weight: number;
  yes_weight: number;
  no_weight: number;
  ballots: number;
  quorum: number;
  closes_at: string;
}

/** The reviewer-capacity routes answer through an `ok(data) => {ok, data}` helper. */
interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

async function unwrap<T>(promise: Promise<ApiResult<Envelope<T>>>): Promise<ApiResult<T>> {
  const result = await promise;
  if (!result.ok) {
    // serverCode survives because a refused ballot is one of five different
    // reasons, each needing its own sentence — "already voted" is not "not staked".
    return { ok: false, error: result.error, code: result.code, serverCode: result.serverCode };
  }
  if (result.data && result.data.ok === false) {
    return { ok: false, error: result.data.error || 'Request failed' };
  }
  return { ok: true, data: result.data?.data as T };
}

class GovernanceApi {
  async listProposals(status?: string): Promise<ApiResult<{ proposals: Proposal[]; stats: { total: number; active: number }; source?: 'v1' | 'v1beta1' | 'custom' | 'unavailable' }>> {
    return api.get('/api/governance/proposals', status ? { status } : undefined);
  }

  async getProposal(id: string, voter?: string): Promise<ApiResult<{ proposal: Proposal }>> {
    return api.get(`/api/governance/proposal/${id}`, voter ? { voter } : undefined);
  }

  async getUserVote(id: string, voter: string): Promise<ApiResult<{ userVote: Proposal['userVote'] }>> {
    return api.get(`/api/governance/proposal/${id}/vote/${voter}`);
  }

  async getDepositParams(): Promise<ApiResult<{ params: DepositParams }>> {
    return api.get('/api/governance/deposit-params');
  }

  async getRules(): Promise<ApiResult<{ rules: GovRules }>> {
    return api.get('/api/governance/params');
  }

  async getVotingPower(address: string): Promise<ApiResult<VotingPower>> {
    return api.get(`/api/governance/voting-power/${address}`);
  }

  /** The live queue measurement plus any open ballot. Works signed out. */
  async getReviewerCapacity(): Promise<ApiResult<ReviewerCapacityView>> {
    return unwrap(api.get('/api/governance/reviewer-capacity/current'));
  }

  /** Ballot a staked reviewer on whether the review pool should grow. */
  async voteReviewerCapacity(pollId: string, option: 'yes' | 'no'): Promise<ApiResult<CapacityBallotReceipt>> {
    return unwrap(api.post(`/api/governance/reviewer-capacity/poll/${encodeURIComponent(pollId)}/vote`, { option }));
  }
}

export const governanceApi = new GovernanceApi();
