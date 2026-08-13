// PRD-MAINNET §1.2 — SOL/USD valuation oracle (Pyth Hermes).
// Deposits in SOL are valued at the Pyth price AT THE CONFIRMATION TIME of
// the deposit, never at the later swap's spot. Feed id verified live against
// hermes.pyth.network (Crypto.SOL/USD).
export const PYTH_SOL_USD_FEED = 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d';
export const HERMES_URL = 'https://hermes.pyth.network';

interface HermesPriceEntry {
  id: string;
  price: { price: string; conf: string; expo: number; publish_time: number };
}
interface HermesResponse {
  parsed?: HermesPriceEntry[];
}

export interface OraclePrice {
  priceUsd: number;
  publishTimeSec: number;
}

function parseEntry(entry: HermesPriceEntry): OraclePrice {
  const p = Number(entry.price.price) * 10 ** entry.price.expo;
  if (!(p > 0) || !Number.isFinite(p)) throw new Error('pyth: non-positive price');
  return { priceUsd: p, publishTimeSec: entry.price.publish_time };
}

/** Fetcher indirection so tests inject canned Hermes payloads. */
export type JsonFetch = (url: string) => Promise<unknown>;

export const defaultJsonFetch: JsonFetch = async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`pyth: HTTP ${res.status} ${url}`);
  return res.json();
};

export class PythOracle {
  constructor(
    private readonly fetchJson: JsonFetch = defaultJsonFetch,
    private readonly base: string = HERMES_URL,
    private readonly feed: string = PYTH_SOL_USD_FEED,
  ) {}

  /** Price at (or immediately after) a unix timestamp — deposit valuation. */
  async solUsdAt(unixSec: number): Promise<OraclePrice> {
    const url = `${this.base}/v2/updates/price/${Math.floor(unixSec)}?ids%5B%5D=${this.feed}&parsed=true`;
    return this.first(await this.fetchJson(url), unixSec);
  }

  async solUsdLatest(): Promise<OraclePrice> {
    const url = `${this.base}/v2/updates/price/latest?ids%5B%5D=${this.feed}&parsed=true`;
    return this.first(await this.fetchJson(url), null);
  }

  private first(raw: unknown, wantedSec: number | null): OraclePrice {
    const parsed = (raw as HermesResponse).parsed;
    const entry = parsed?.find((e) => e.id === this.feed) ?? parsed?.[0];
    if (!entry) throw new Error('pyth: empty Hermes response');
    const price = parseEntry(entry);
    // Staleness guard: a valuation more than 10 min from the deposit's
    // confirmation is not "price at confirmation" any more — fail loud, the
    // deposit stays PENDING and retries rather than mis-valuing shares.
    if (wantedSec != null && Math.abs(price.publishTimeSec - wantedSec) > 600) {
      throw new Error(
        `pyth: stale price (publish ${price.publishTimeSec} vs wanted ${wantedSec})`,
      );
    }
    return price;
  }
}
