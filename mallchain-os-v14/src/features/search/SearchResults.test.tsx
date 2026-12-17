import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import SearchResults from './SearchResults';
import { search, type SearchResults as SearchResultsData } from '../../services/searchApi';

vi.mock('../../services/searchApi', () => ({ search: vi.fn() }));

function results(over: Partial<SearchResultsData> = {}): SearchResultsData {
  return {
    query: 'maize',
    blocks: [],
    txs: [],
    validators: [],
    campaigns: [],
    listings: [],
    posts: [],
    eduResources: [],
    ...over,
  };
}

beforeEach(() => {
  vi.mocked(search).mockReset();
  window.location.hash = '#/search?q=maize';
});

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('SearchResults', () => {
  test('renders listings, posts and EDU resources and navigates to them', async () => {
    vi.mocked(search).mockResolvedValue({
      ok: true,
      data: results({
        listings: [
          {
            id: 'l1',
            title: 'Maize seeds',
            description: 'Improved seed',
            category: 'agriculture',
            kind: 'product',
            price: 500,
            sellerName: 'Jane',
          },
        ],
        posts: [{ id: 'p1', text: 'Maize harvest tips', authorId: 'u1' }],
        eduResources: [{ id: 'e1', title: 'Maize guide', category: 'agriculture', authorName: 'Dr. Mwangi' }],
      }),
    });

    const navigate = vi.fn();
    render(<SearchResults navigate={navigate} />);

    expect(await screen.findByText('Maize seeds')).toBeInTheDocument();
    expect(screen.getByText('Marketplace listings')).toBeInTheDocument();
    expect(screen.getByText('Community posts')).toBeInTheDocument();
    expect(screen.getByText('Maize harvest tips')).toBeInTheDocument();
    expect(screen.getByText('EDU resources')).toBeInTheDocument();
    expect(screen.getByText('Maize guide')).toBeInTheDocument();
    expect(screen.queryByText(/No results for/)).not.toBeInTheDocument();

    const buttons = screen.getAllByRole('button', { name: 'View →' });
    fireEvent.click(buttons[0]);
    expect(navigate).toHaveBeenCalledWith('/marketplace');
    fireEvent.click(buttons[1]);
    expect(navigate).toHaveBeenCalledWith('/community/post/p1');
    fireEvent.click(buttons[2]);
    expect(navigate).toHaveBeenCalledWith('/edu');
  });

  test('deep-links block hits to the explorer block and tx hits to the receipt', async () => {
    vi.mocked(search).mockResolvedValue({
      ok: true,
      data: results({
        blocks: [{
          block: { height: 329241, hash: 'A'.repeat(64), blockTime: { iso: null, unix: null }, proposer: 'proposer', txCount: 2 },
        }],
        txs: [{
          transaction: { txHash: 'B'.repeat(64), height: 329241, time: '', success: true },
        }],
      }),
    });

    const navigate = vi.fn();
    render(<SearchResults navigate={navigate} />);

    const blockBtn = await screen.findByRole('button', { name: 'View block →' });
    const txBtn = await screen.findByRole('button', { name: 'View receipt →' });
    fireEvent.click(blockBtn);
    expect(navigate).toHaveBeenCalledWith('/explorer?height=329241');
    fireEvent.click(txBtn);
    expect(navigate).toHaveBeenCalledWith(`/receipt/${'B'.repeat(64)}`);
  });

  test('a listing hit alone counts as a result, not an empty search', async () => {
    vi.mocked(search).mockResolvedValue({
      ok: true,
      data: results({
        listings: [{ id: 'l1', title: 'Maize seeds', description: '', category: 'agriculture', kind: 'product', price: null, sellerName: '' }],
      }),
    });

    render(<SearchResults navigate={vi.fn()} />);

    expect(await screen.findByText('Maize seeds')).toBeInTheDocument();
    expect(screen.queryByText(/No results for/)).not.toBeInTheDocument();
  });

  test('shows the empty state when every bucket is empty', async () => {
    vi.mocked(search).mockResolvedValue({ ok: true, data: results() });

    render(<SearchResults navigate={vi.fn()} />);

    await waitFor(() => expect(screen.getByText(/No results for "maize"/)).toBeInTheDocument());
  });

  test('surfaces a search failure instead of an empty result', async () => {
    vi.mocked(search).mockResolvedValue({ ok: false, error: 'Search failed' });

    render(<SearchResults navigate={vi.fn()} />);

    expect(await screen.findByText(/Search failed/)).toBeInTheDocument();
  });
});
