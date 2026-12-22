import axios from 'axios';
import { Decimal } from '@prisma/client/runtime/library';
import { toDecimal } from '../../utils/decimal.util';
import { AssetPriceSet, PriceProvider } from '../price-provider.interface';

const DEFAULT_MULTI_ASSET_URL = 'https://api.coincap.io/v2/assets?ids=bitcoin,ethereum,stellar';

/** Same default as `ORACLE_REQUEST_TIMEOUT_MS`, used when a caller passes an unusable timeout. */
export const DEFAULT_COINCAP_TIMEOUT_MS = 5000;

/**
 * axios treats a timeout of 0 (or a non-number) as "wait forever", which would
 * let one stalled CoinCap request hold up the whole failover chain. Anything
 * that is not a finite number above zero falls back to the default.
 */
export function resolveCoinCapTimeout(timeoutMs: number): number {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_COINCAP_TIMEOUT_MS;
}

interface CoinCapAsset {
  id: string;
  priceUsd?: string;
}

export class CoinCapProvider implements PriceProvider {
  readonly name = 'coincap';

  private readonly timeoutMs: number;

  constructor(private readonly url: string, timeoutMs: number) {
    this.timeoutMs = resolveCoinCapTimeout(timeoutMs);
  }

  async fetchPrice(): Promise<Decimal> {
    const response = await axios.get(this.url, { timeout: this.timeoutMs });
    const rawPrice = response.data?.data?.priceUsd;
    if (rawPrice === undefined || rawPrice === null) {
      throw new Error('Invalid response from CoinCap: missing data.priceUsd');
    }
    return toDecimal(rawPrice as string | number);
  }

  async fetchAssetPrices(): Promise<AssetPriceSet> {
    const multiAssetUrl = process.env.COINCAP_MULTI_PRICE_URL ?? DEFAULT_MULTI_ASSET_URL;
    const response = await axios.get(multiAssetUrl, { timeout: this.timeoutMs });
    const assets = (response.data?.data ?? []) as CoinCapAsset[];
    const byId = new Map(assets.map((asset) => [asset.id, asset.priceUsd]));

    const btc = byId.get('bitcoin');
    const eth = byId.get('ethereum');
    const xlm = byId.get('stellar');

    if (btc === undefined || btc === null || eth === undefined || eth === null || xlm === undefined || xlm === null) {
      throw new Error('Invalid response from CoinCap: missing BTC, ETH, or XLM price');
    }

    return { BTC: toDecimal(btc), ETH: toDecimal(eth), XLM: toDecimal(xlm) };
  }
}
