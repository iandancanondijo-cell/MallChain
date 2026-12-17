import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import PostCard from './PostCard';
import { store } from '../../store/store';
import { communityApi, type CommunityPost } from '../../services/communityApi';
import { requestMnemonic } from '../../services/mnemonicAccess';
import { sendMallcoinTransfer } from '../../services/mallcoinTx';

vi.mock('../../services/communityApi', () => ({
  communityApi: {
    like: vi.fn(),
    bookmark: vi.fn(),
    repost: vi.fn(),
    remove: vi.fn(),
    vote: vi.fn(),
    voteReview: vi.fn(),
    block: vi.fn(),
    tip: vi.fn(),
    tipTarget: vi.fn(),
    tipOnchain: vi.fn(),
  },
}));

vi.mock('../../services/mnemonicAccess', () => ({ requestMnemonic: vi.fn() }));
vi.mock('../../services/mallcoinTx', () => ({ sendMallcoinTransfer: vi.fn() }));

const TX_HASH = 'b'.repeat(64);
const AUTHOR_ADDRESS = 'mallchain1authorauthorauthorauthorauthorauthorauthor';

function makePost(over: Partial<CommunityPost> = {}): CommunityPost {
  return {
    id: 'p1',
    text: 'Fresh maize harvest',
    ts: '2026-01-01T00:00:00.000Z',
    authorId: 'author-1',
    author: 'Jane Doe',
    username: 'jane',
    avatarUrl: null,
    deleted: false,
    likes: 0,
    liked: false,
    bookmarked: false,
    reposted: false,
    replies: 0,
    reposts: 0,
    quotes: 0,
    media: [],
    hashtags: [],
    poll: null,
    parentId: null,
    rootId: null,
    kind: 'post',
    status: 'published',
    rewardPoints: 0,
    tips: { total: 0, myTotal: 0, onchainTotal: 0 },
    review: null,
    repostOf: null,
    ...over,
  };
}

beforeEach(() => {
  store.reset();
  store.state.user.authed = true;
  store.state.user.id = 'viewer-1';
  store.state.user.name = 'Viewer';
  store.state.user.role = 'user';
  store.state.wallet.address = 'mallchain1viewerviewerviewerviewerviewerviewervi';
  store.state.balances.MALL = 12.5;
  store.state.balances.MLPTS = 4;
  store.commit();

  vi.mocked(requestMnemonic).mockResolvedValue('test test test test test test test test test test test junk');
  vi.mocked(sendMallcoinTransfer).mockResolvedValue({
    txHash: TX_HASH,
    from: store.state.wallet.address,
    to: AUTHOR_ADDRESS,
    amount: 2.5,
  });
  vi.mocked(communityApi.tipTarget).mockResolvedValue({
    ok: true,
    data: {
      success: true,
      target: {
        address: AUTHOR_ADDRESS,
        memoPrefix: 'tip-post:p1',
        decimals: 6,
        min: 0.01,
        max: 100,
      },
    },
  });
  vi.mocked(communityApi.tipOnchain).mockResolvedValue({
    ok: true,
    data: {
      success: true,
      id: 'p1',
      duplicate: false,
      amount: 2.5,
      tipId: 'tip-1',
      txHash: TX_HASH,
      tips: { total: 0, myTotal: 0, onchainTotal: 2.5 },
    },
  });
});

afterEach(() => {
  cleanup();
});

describe('PostCard on-chain tipping', () => {
  test('signs an MLCNS transfer, records it, and shows the on-chain total', async () => {
    render(<PostCard post={makePost()} navigate={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Tip the author' }));
    fireEvent.click(screen.getByRole('button', { name: 'MLCNS on-chain' }));
    fireEvent.change(screen.getByLabelText('Tip amount in MLCNS'), { target: { value: '2.5' } });
    fireEvent.change(screen.getByLabelText('Tip note'), { target: { value: 'thanks' } });
    fireEvent.click(screen.getByRole('button', { name: /Send tip/ }));

    await waitFor(() => expect(communityApi.tipTarget).toHaveBeenCalledWith('p1'));
    await waitFor(() =>
      expect(sendMallcoinTransfer).toHaveBeenCalledWith({
        mnemonic: 'test test test test test test test test test test test junk',
        fromAddress: store.state.wallet.address,
        toAddress: AUTHOR_ADDRESS,
        amountMlcns: 2.5,
        memo: 'tip-post:p1: thanks',
      })
    );
    await waitFor(() =>
      expect(communityApi.tipOnchain).toHaveBeenCalledWith('p1', {
        txHash: TX_HASH,
        amount: 2.5,
        memo: 'thanks',
        key: expect.any(String),
      })
    );
    expect(await screen.findByText(/MLCNS tipped on-chain/)).toBeInTheDocument();
    expect(screen.getByText('2.5')).toBeInTheDocument();
  });

  test('retries a confirmation without signing a second transfer', async () => {
    vi.mocked(communityApi.tipOnchain)
      .mockResolvedValueOnce({ ok: false, error: 'tx_not_found' })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          success: true,
          id: 'p1',
          duplicate: false,
          amount: 1,
          tipId: 'tip-1',
          txHash: TX_HASH,
          tips: { total: 0, myTotal: 0, onchainTotal: 1 },
        },
      });

    render(<PostCard post={makePost()} navigate={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Tip the author' }));
    fireEvent.click(screen.getByRole('button', { name: 'MLCNS on-chain' }));
    fireEvent.click(screen.getByRole('button', { name: '1' }));
    fireEvent.click(screen.getByRole('button', { name: /Send tip/ }));

    expect(await screen.findByText(/Send tip again in a few seconds/)).toBeInTheDocument();
    expect(sendMallcoinTransfer).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /Send tip/ }));

    await waitFor(() => expect(communityApi.tipOnchain).toHaveBeenCalledTimes(2));
    expect(sendMallcoinTransfer).toHaveBeenCalledTimes(1);
    const [firstPost, firstInput] = vi.mocked(communityApi.tipOnchain).mock.calls[0];
    const [secondPost, secondInput] = vi.mocked(communityApi.tipOnchain).mock.calls[1];
    expect(firstPost).toBe('p1');
    expect(secondPost).toBe('p1');
    expect(secondInput.txHash).toBe(firstInput.txHash);
    expect(secondInput.key).toBe(firstInput.key);
    expect(screen.queryByText(/Send tip again in a few seconds/)).not.toBeInTheDocument();
  });
});
