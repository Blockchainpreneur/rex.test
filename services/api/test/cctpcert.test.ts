// C1 certification harness (audit) — the deposit_for_burn / receive_message
// account lists were hand-built from Circle's source; a single wrong account
// SILENTLY BURNS USDC. This file has two tiers:
//   1. STRUCTURAL guards (always run): lock the account count, order, program
//      ids, signer/writable flags and encoding so a future edit can't silently
//      reshape the irreversible burn — and prove the addresses are env-driven
//      so the same code can be pointed at devnet for the live cert.
//   2. LIVE devnet round-trip (RUN_CCTP_CERT=1): actually burns devnet USDC and
//      waits for Circle's attestation — the ONLY thing that truly certifies the
//      list end-to-end. Skipped unless explicitly armed with devnet keys/RPC.
//      This is runbook Stage 2; see MAINNET-GO-LIVE.md.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import {
  depositForBurnIx,
  receiveMessageIx,
  evmAddressToBytes32Pubkey,
} from '../src/fund/cctpSolana.js';
import { CCTP_SOL_TOKEN_MESSENGER, CCTP_SOL_MESSAGE_TRANSMITTER } from '../src/fund/cctp.js';

const DISC_DEPOSIT_FOR_BURN = [215, 60, 61, 46, 114, 55, 128, 176];
const OWNER = new PublicKey('11111111111111111111111111111112');
const RECIP = '0x' + 'ab'.repeat(20);
const EVENT = Keypair.generate().publicKey;

describe('C1 static cert — deposit_for_burn (18 accounts, irreversible burn)', () => {
  const ix = depositForBurnIx({ owner: OWNER, amount: 5_000_000n, recipientEvm: RECIP, messageSentEvent: EVENT });

  it('has exactly 18 accounts under the TokenMessengerMinter program', () => {
    expect(ix.keys).toHaveLength(18);
    expect(ix.programId.toBase58()).toBe(CCTP_SOL_TOKEN_MESSENGER);
  });

  it('locks the signer/writable flags of the load-bearing accounts', () => {
    // The three signers: owner (auth), owner-as-rent-payer, and the fresh event.
    expect(ix.keys[0]).toMatchObject({ isSigner: true, isWritable: false }); // owner
    expect(ix.keys[1]).toMatchObject({ isSigner: true, isWritable: true }); // event_rent_payer
    expect(ix.keys[11]).toMatchObject({ isSigner: true, isWritable: true }); // message_sent_event
    // The debited/written accounts.
    expect(ix.keys[3]!.isWritable).toBe(true); // burn_token_account
    expect(ix.keys[5]!.isWritable).toBe(true); // message_transmitter
    expect(ix.keys[9]!.isWritable).toBe(true); // local_token
    expect(ix.keys[10]!.isWritable).toBe(true); // burn_token_mint (USDC)
    // exactly three signers, no more (a stray signer = a wrong list)
    expect(ix.keys.filter((k) => k.isSigner)).toHaveLength(3);
  });

  it('encodes disc(8)+body(88)=96 bytes with the verified discriminator', () => {
    expect(ix.data).toHaveLength(96);
    expect([...ix.data.subarray(0, 8)]).toEqual(DISC_DEPOSIT_FOR_BURN);
  });

  it('mint_recipient is the left-padded 32-byte EVM address', () => {
    const padded = evmAddressToBytes32Pubkey(RECIP).toBuffer();
    expect(padded.subarray(0, 12).every((b) => b === 0)).toBe(true);
    expect(padded.subarray(12).toString('hex')).toBe('ab'.repeat(20));
  });
});

describe('C1 static cert — receive_message (20 accounts, return-leg mint)', () => {
  const msg = '0x' + '00'.repeat(148);
  const ix = receiveMessageIx(msg, '0xdd', {
    caller: OWNER,
    recipientAta: PublicKey.unique(),
    feeRecipientAta: PublicKey.unique(),
    remoteUsdcBytes32: Buffer.alloc(32),
  });

  it('has exactly 20 accounts under the MessageTransmitter program', () => {
    expect(ix.keys).toHaveLength(20);
    expect(ix.programId.toBase58()).toBe(CCTP_SOL_MESSAGE_TRANSMITTER);
  });

  it('locks the payer/caller signers and the written accounts', () => {
    expect(ix.keys[0]).toMatchObject({ isSigner: true, isWritable: true }); // payer
    expect(ix.keys[1]).toMatchObject({ isSigner: true, isWritable: false }); // caller
    expect(ix.keys[4]!.isWritable).toBe(true); // used_nonce
    expect(ix.keys[15]!.isWritable).toBe(true); // recipient_token_account
    expect(ix.keys[16]!.isWritable).toBe(true); // custody_token_account
    expect(ix.keys.filter((k) => k.isSigner)).toHaveLength(2);
  });
});

describe('C1 — CCTP program addresses are env-overridable (devnet targeting)', () => {
  const SAVED = { ...process.env };
  afterEach(() => {
    process.env = { ...SAVED };
    vi.resetModules();
  });

  it('FUND_CCTP_SOL_TMM re-homes the whole burn account list', async () => {
    // any valid program id — the user supplies the real devnet id at run time
    const devnetTmm = Keypair.generate().publicKey.toBase58();
    process.env.FUND_CCTP_SOL_TMM = devnetTmm;
    vi.resetModules();
    const { depositForBurnIx: freshIx } = await import('../src/fund/cctpSolana.js');
    const ix = freshIx({ owner: OWNER, amount: 5_000_000n, recipientEvm: RECIP, messageSentEvent: EVENT });
    expect(ix.programId.toBase58()).toBe(devnetTmm);
  });

  it('defaults to the verified mainnet program when unset', async () => {
    delete process.env.FUND_CCTP_SOL_TMM;
    vi.resetModules();
    const { CCTP_SOL_TOKEN_MESSENGER: def } = await import('../src/fund/cctp.js');
    expect(def).toBe('CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe');
  });
});

// ── LIVE devnet round-trip (runbook Stage 2) ────────────────────────────────
// Arm with:
//   RUN_CCTP_CERT=1 \
//   FUND_CERT_RPC=<devnet Solana RPC> \
//   FUND_CERT_SOLOPS_PATH=<path to a devnet-USDC-funded keypair json> \
//   FUND_CCTP_SOL_TMM=<devnet TokenMessengerMinter> FUND_CCTP_SOL_MT=<devnet MessageTransmitter> \
//   FUND_USDC_SOL_MINT=<devnet USDC mint> FUND_IRIS_URL=https://iris-api-sandbox.circle.com \
//   ./node_modules/.bin/vitest run test/cctpcert.test.ts
// A green here = the burn account list is certified against the LIVE program.
const LIVE = process.env.RUN_CCTP_CERT === '1';
(LIVE ? describe : describe.skip)('C1 LIVE devnet burn → iris attestation round-trip', () => {
  it('burns devnet USDC and Circle attests the message (certifies the account list)', async () => {
    const { burnUsdcToArbitrum } = await import('../src/fund/cctpSolana.js');
    const { waitForAttestation, CCTP_DOMAIN_SOLANA } = await import('../src/fund/cctp.js');
    const { readFileSync } = await import('node:fs');
    const rpc = process.env.FUND_CERT_RPC;
    const keyPath = process.env.FUND_CERT_SOLOPS_PATH;
    if (!rpc || !keyPath) throw new Error('set FUND_CERT_RPC and FUND_CERT_SOLOPS_PATH');
    const conn = new Connection(rpc, 'confirmed');
    const solOps = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keyPath, 'utf8'))));
    const recipient = process.env.FUND_CERT_ARB_RECIPIENT ?? RECIP;

    // 1 USDC (6-dec) — a wrong account here makes the tx FAIL (funds untouched).
    const { sig } = await burnUsdcToArbitrum(conn, solOps, 1_000_000n, recipient);
    expect(sig).toMatch(/^[1-9A-HJ-NP-Za-km-z]+$/);

    // 2) Circle must index + attest the burn message — proves it was well-formed.
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const att = await waitForAttestation(
      { fetchJson: async (u: string) => (await fetch(u)).json(), sleep, nowMs: () => Date.now() },
      sig,
      { srcDomain: CCTP_DOMAIN_SOLANA },
    );
    expect(att.attestation).toMatch(/^0x[0-9a-fA-F]+$/);
    expect(att.message).toMatch(/^0x[0-9a-fA-F]+$/);
  }, 30 * 60_000); // iris standard-finality can take many minutes
});
