Milestone: M0 · Gate: red · Last green suites: none · Current task: scaffold + toolchain · Next: M1 program · Blockers: none

## Toolchain deviations (documented, engineering-forced)
- Anchor: PRD pins 0.30 / Rust ≥1.79. anchor-cli 0.30.1 does NOT compile under rustc 1.97 (E0282 in `time` crate). Using latest anchor-cli + matching anchor-lang. Behavior spec unchanged.
- Machine: M2 8GB / limited disk — builds run serialized, never parallel.
- Devnet faucet is rate-limited: pool depths scale via `POOL_DEPTH_SOL` env (default fits faucet yield; §10.2 depths of 10–100 SOL unreachable on faucet — ratios preserved).
- `FullSizeRender.jpeg` not present on this machine; UI built to §6.0 token spec (the textual encoding of that reference). Pixel-match gate deferred until the image exists.
- Supabase: no credentials in devnet zero-input boot → storage layer defaults to local SQLite with identical schema; `SUPABASE_URL` present switches driver. (§0.1 executability contract requires a scripted default for every external input.)

## services/api (written, not yet installed/run — orchestrator builds serially)
- Full Fastify service per INTERFACES §6 + tests (s9/prepare/referrals). `pnpm install` + `pnpm -C services/api test` pending on orchestrator.
- ⚠ CONTRACT EXTENSION: INTERFACES §2 pins account order only for `execute_copy`. Owner-ix account orders (init_vault, deposit, withdraw, subscribe, set_allocation, unsubscribe, claim_referral, owner_swap_rex_to_sol) are DEFINED in `services/api/src/anchorIx.ts` — the M1 program MUST adopt these orders or anchorIx.ts must change in lockstep.
- withdraw ix appends active-subscription PDAs as remaining accounts (A12 pro-rata shrink needs them on-chain).
- Units: `*Sol` response fields are SOL floats; `allocBySid/deployedBySid/lossCarryBySid` are lamports integers; `totalBalanceLamports` lamports (INTERFACES §6 doesn't pin units — flagged).
- `completed_trades.vault` / `subscriptions.vault` matched against BOTH owner and vault PDA (engine writer should standardize; API tolerates either).
