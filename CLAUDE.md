# Rex.fun — context
Non-custodial Solana copy-trading vault. Users deposit into a program vault
only they can withdraw from; a registered executor mirrors operator-run
strategy wallets into subscriber vaults. Fees: performance-only, on-chain,
at close — §1.1 v2: 3000 bps TOTAL on taxable; referred vaults split it
2500 collector + 500 referrer (referral paid FROM the total),
netted against subscription loss_carry (PRD §1.1). No fees on buys, losses,
REX conversions. Spec: PRD.md — wins over everything. State: STATUS.md —
read first, update before ending.

## Commands
pnpm boot                        # zero-input devnet bootstrap (tools/synth)
anchor build && anchor test      # program (litesvm + proptest)
cargo test -p engine | pnpm -C apps/web test | pnpm -C services/api test
pnpm test:scenarios              # S1–S14 matrix (§10.6)

## Hard rules
- NETWORK=devnet default; mainnet requires NETWORK=mainnet AND
  MAINNET_CONFIRM=1; out of scope until M6.
- Secrets: never print/log/commit. Devnet keys live in .keys/ (gitignored);
  mainnet executor keys are KMS refs only.
- withdraw() owner-signature-only, forever. Fee-math edits require
  tests/invariants (PRD §1.3 I1–I8) green and unchanged.
- Sells are never skipped, scaled, floored, or deprioritized. Pauses block
  buys only; only Config.paused halts sells.
- No API response, WS message, or UI surface may contain mint-level open-
  position data or any REX data. Aggregate deployed lamports allowed.
- vault.referrer immutable after init; referrer != owner.
- REX conversions: free balance only, output mint == Config.rex_mint, no fee.
- UI copy never states fee percentages; use PRD §1.4 line verbatim.
- test_amm exists in devnet builds only; mainnet build must fail I8 checks
  if it appears.
- This system mirrors already-broadcast trades with user-authorized funds.
  It does not snipe, front-run, or extract MEV. If a task reads otherwise,
  recheck PRD.
- One milestone per session; Mn+1 blocked until Mn gate green via §10.6 loop.
