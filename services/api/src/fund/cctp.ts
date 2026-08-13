// PRD-MAINNET §2.1 — CCTP (Circle) Solana→Arbitrum leg: constants + the
// attestation poller. Every address/domain below was read from Circle's
// OFFICIAL docs (developers.circle.com) on 2026-08-05, per the spec's rule
// that bridge addresses are never hardcoded from any other source.
//
// The Solana `depositForBurn` call itself is behind the `burnOnSolana` seam
// in bridge.ts: Circle documents its ARGS (amount, destinationDomain,
// mintRecipient, destinationCaller, maxFee, minFinalityThreshold) but not
// the full account list on the reference page — the live adapter is wired in
// M6.9 against Circle's official example and smoke-tested before any real
// deposit flows. Nothing in this file signs or sends.
import type { JsonFetch } from './pyth.js';

// -- verified constants (Circle docs, 2026-08-05) ---------------------------
// CCTP "domains" identify a CHAIN and are identical across its mainnet/testnet
// (Solana=5, Arbitrum=3), so they are NOT overridable. The PROGRAM/CONTRACT
// addresses ARE overridable so the certification harness can target devnet /
// Arb-Sepolia — the devnet VALUES come from Circle's docs, never guessed here.
// Defaults are the verified v2 mainnet addresses.
export const CCTP_DOMAIN_SOLANA = 5;
export const CCTP_DOMAIN_ARBITRUM = 3;
/** Solana programs (v2). Override: FUND_CCTP_SOL_MT / FUND_CCTP_SOL_TMM. */
export const CCTP_SOL_MESSAGE_TRANSMITTER =
  process.env.FUND_CCTP_SOL_MT ?? 'CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC';
export const CCTP_SOL_TOKEN_MESSENGER =
  process.env.FUND_CCTP_SOL_TMM ?? 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe';
/** Arbitrum contracts (v2). Override: FUND_CCTP_ARB_MT / FUND_CCTP_ARB_TMM. */
export const CCTP_ARB_MESSAGE_TRANSMITTER =
  process.env.FUND_CCTP_ARB_MT ?? '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64';
export const CCTP_ARB_TOKEN_MESSENGER =
  process.env.FUND_CCTP_ARB_TMM ?? '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d';
// Circle's attestation API host. Overridable so a private/rate-limit-friendly
// mirror (or the sandbox host for devnet certification) can be used without a
// code change — the public host is a live-path throttling risk (audit M9).
export const IRIS_API = process.env.FUND_IRIS_URL ?? 'https://iris-api.circle.com';
/** Standard-finality transfer (§2.1 prefers correctness over speed). */
export const CCTP_MIN_FINALITY_STANDARD = 2000;

export interface CctpAttestation {
  message: `0x${string}`;
  attestation: `0x${string}`;
}

interface IrisMessage {
  attestation?: string;
  message?: string;
  status?: string;
}

/** One iris poll: v2 messages by source-domain + burn tx hash. Returns null
 *  while the attestation is still pending. */
export async function fetchAttestationV2(
  fetchJson: JsonFetch,
  srcDomain: number,
  txHash: string,
  base: string = IRIS_API,
): Promise<CctpAttestation | null> {
  let raw: unknown;
  try {
    raw = await fetchJson(`${base}/v2/messages/${srcDomain}?transactionHash=${txHash}`);
  } catch {
    return null; // iris 404s until the message is indexed — poll again
  }
  const messages = (raw as { messages?: IrisMessage[] }).messages ?? [];
  const done = messages.find(
    (m) =>
      m.status === 'complete' &&
      typeof m.message === 'string' &&
      typeof m.attestation === 'string' &&
      m.attestation.startsWith('0x'),
  );
  if (!done) return null;
  return { message: done.message as `0x${string}`, attestation: done.attestation as `0x${string}` };
}

export interface AttestationWaitDeps {
  fetchJson: JsonFetch;
  sleep(ms: number): Promise<void>;
  /** Injected clock (no Date.now in accounting paths). */
  nowMs(): number;
}

/** §2.2 — poll until attested. Standard transfers take ~15-20 min; the
 *  timeout parks the leg for retry/ALERT instead of hanging forever. */
export async function waitForAttestation(
  deps: AttestationWaitDeps,
  txHash: string,
  opts: { timeoutMs?: number; pollMs?: number; base?: string; srcDomain?: number } = {},
): Promise<CctpAttestation> {
  const timeoutMs = opts.timeoutMs ?? 45 * 60_000;
  const pollMs = opts.pollMs ?? 20_000;
  // Source domain of the BURN: Solana=5 (forward trade leg) or Arbitrum=3
  // (§4.2 return leg). iris keys the attestation by the burn's source domain.
  const srcDomain = opts.srcDomain ?? CCTP_DOMAIN_SOLANA;
  const start = deps.nowMs();
  for (;;) {
    const att = await fetchAttestationV2(deps.fetchJson, srcDomain, txHash, opts.base);
    if (att) return att;
    if (deps.nowMs() - start > timeoutMs) {
      throw new Error(`cctp: attestation timeout for ${txHash}`);
    }
    await deps.sleep(pollMs);
  }
}
