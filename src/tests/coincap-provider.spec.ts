import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import axios from 'axios';
import {
  CoinCapProvider,
  DEFAULT_COINCAP_TIMEOUT_MS,
  resolveCoinCapTimeout,
} from '../services/providers/coincap.provider';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

const URL = 'https://coincap.example/v2/assets/stellar';

describe('CoinCapProvider timeout (#1025)', () => {
  beforeEach(() => {
    mockedAxios.get.mockReset();
  });

  it('passes the configured timeout to axios for a single price', async () => {
    mockedAxios.get.mockResolvedValueOnce({ data: { data: { priceUsd: '0.12345678' } } });
    await new CoinCapProvider(URL, 1234).fetchPrice();
    expect(mockedAxios.get).toHaveBeenCalledWith(URL, { timeout: 1234 });
  });

  it('passes the same timeout to axios for the multi-asset request', async () => {
    mockedAxios.get.mockResolvedValueOnce({
      data: {
        data: [
          { id: 'bitcoin', priceUsd: '1' },
          { id: 'ethereum', priceUsd: '2' },
          { id: 'stellar', priceUsd: '3' },
        ],
      },
    });
    await new CoinCapProvider(URL, 1234).fetchAssetPrices();
    expect(mockedAxios.get).toHaveBeenCalledWith(expect.any(String), { timeout: 1234 });
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'replaces the unusable timeout %p with the default so a request can never hang',
    async (bad) => {
      expect(resolveCoinCapTimeout(bad)).toBe(DEFAULT_COINCAP_TIMEOUT_MS);
      mockedAxios.get.mockResolvedValueOnce({ data: { data: { priceUsd: '1' } } });
      await new CoinCapProvider(URL, bad).fetchPrice();
      expect(mockedAxios.get).toHaveBeenCalledWith(URL, { timeout: DEFAULT_COINCAP_TIMEOUT_MS });
    },
  );

  it('keeps a valid timeout unchanged', () => {
    expect(resolveCoinCapTimeout(250)).toBe(250);
  });
});

describe('CoinCapProvider failures (#1025)', () => {
  beforeEach(() => {
    mockedAxios.get.mockReset();
  });

  it('rejects with the axios timeout error instead of swallowing it', async () => {
    const timeout = Object.assign(new Error('timeout of 5000ms exceeded'), { code: 'ECONNABORTED' });
    mockedAxios.get.mockRejectedValueOnce(timeout);
    await expect(new CoinCapProvider(URL, 5000).fetchPrice()).rejects.toThrow(/timeout of 5000ms/);
  });

  it('rejects on a network error for the multi-asset request', async () => {
    mockedAxios.get.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    await expect(new CoinCapProvider(URL, 5000).fetchAssetPrices()).rejects.toThrow(/ECONNREFUSED/);
  });

  it('rejects when data.priceUsd is missing or null', async () => {
    const provider = new CoinCapProvider(URL, 5000);
    mockedAxios.get.mockResolvedValueOnce({ data: { data: {} } });
    await expect(provider.fetchPrice()).rejects.toThrow(/missing data.priceUsd/);
    mockedAxios.get.mockResolvedValueOnce({ data: { data: { priceUsd: null } } });
    await expect(provider.fetchPrice()).rejects.toThrow(/missing data.priceUsd/);
    mockedAxios.get.mockResolvedValueOnce({ data: {} });
    await expect(provider.fetchPrice()).rejects.toThrow(/missing data.priceUsd/);
  });

  it('returns an exact Decimal for a valid single price', async () => {
    mockedAxios.get.mockResolvedValueOnce({ data: { data: { priceUsd: '0.12345678' } } });
    const price = await new CoinCapProvider(URL, 5000).fetchPrice();
    expect(price.toString()).toBe('0.12345678');
  });
});
