// PRD-MAINNET §1.3 — Jupiter swap client.
// DEVIATION (verified live 2026-08-05): the spec pins "Jupiter v6
// (quote-api.jup.ag/v6)" but that hostname no longer resolves; the current
// public endpoint is lite-api.jup.ag/swap/v1 with the SAME quote/swap
// semantics (paid tier: api.jup.ag with key). Base URL is injectable so the
// runbook can pin either.
import type { JsonFetch } from './pyth.js';

export const JUPITER_BASE_URL = 'https://lite-api.jup.ag/swap/v1';

export interface JupQuote {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  slippageBps: number;
  /** Decimal string, e.g. "0.0093" = 0.93%. */
  priceImpactPct: string;
  routePlan: unknown[];
  /** Whole payload — passed back verbatim to POST /swap. */
  raw: Record<string, unknown>;
}

export interface JupSwapTx {
  /** base64-encoded VersionedTransaction, unsigned by the user. */
  swapTransaction: string;
  lastValidBlockHeight?: number;
}

const postJson =
  (fetchJson: JsonFetch) =>
  async (url: string, body: unknown): Promise<unknown> => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`jupiter: HTTP ${res.status} ${url}`);
    return res.json();
  };

export class JupiterClient {
  constructor(
    private readonly fetchJson: JsonFetch,
    private readonly post: (url: string, body: unknown) => Promise<unknown> = postJson(fetchJson),
    private readonly base: string = JUPITER_BASE_URL,
  ) {}

  async quote(p: {
    inputMint: string;
    outputMint: string;
    amountRaw: bigint;
    slippageBps: number;
  }): Promise<JupQuote> {
    const url =
      `${this.base}/quote?inputMint=${p.inputMint}&outputMint=${p.outputMint}` +
      `&amount=${p.amountRaw}&slippageBps=${p.slippageBps}&swapMode=ExactIn`;
    const raw = (await this.fetchJson(url)) as Record<string, unknown>;
    if (raw['error']) throw new Error(`jupiter quote: ${JSON.stringify(raw['error'])}`);
    const q = raw as unknown as Omit<JupQuote, 'raw'>;
    if (!q.outAmount || BigInt(q.outAmount) <= 0n) throw new Error('jupiter quote: zero out');
    return { ...q, raw };
  }

  /** Build the unsigned swap tx. Priority fee delegated to Jupiter's 'auto'
   *  (it runs getRecentPrioritizationFees server-side, §1.3); the M6.9 live
   *  smoke pins the exact accepted body shape before real funds move. */
  async swapTx(quote: JupQuote, userPublicKey: string): Promise<JupSwapTx> {
    const body = {
      quoteResponse: quote.raw,
      userPublicKey,
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: 'auto',
    };
    const res = (await this.post(`${this.base}/swap`, body)) as Record<string, unknown>;
    const tx = res['swapTransaction'];
    if (typeof tx !== 'string' || tx.length === 0) {
      throw new Error(`jupiter swap: no swapTransaction in response`);
    }
    return {
      swapTransaction: tx,
      lastValidBlockHeight: res['lastValidBlockHeight'] as number | undefined,
    };
  }
}
