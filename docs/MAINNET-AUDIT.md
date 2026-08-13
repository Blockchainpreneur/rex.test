# REX Custodial Fund — Mainnet Flow Audit (2026-08-06)

Deep audit of every mainnet flow. Two honest classes: **PROVEN** (irrefutable
evidence, reproducible now) and **BLOCKED-ON-ARMING** (cannot be executed on
mainnet without real capital + RPC the operator cannot supply — a physical
dependency, not a code gap). No flow is claimed "verified on mainnet" unless it
literally was.

## Evidence totals (all reproducible)
| Suite | Result | Command |
|---|---|---|
| `services/api` unit/integration | **313 passed / 1 skipped (314)**, 17 files | `pnpm -C services/api test` |
| `services/api` typecheck | **tsc 0 errors** | `tsc --noEmit` |
| `apps/web` unit | **13 passed**, 2 files | `vitest run` |
| `apps/web` typecheck | **tsc 0 errors** | `tsc --noEmit` |
| `apps/web` Playwright (fund + onboarding + referral) | **15 passed** (fund 7/7, onboarding 5/5, referral 3/3) | `playwright test --workers=1` |
| Live smoke via **deployed proxy** (real user path) | **6/6 PASS** | `mainnet-smoke.mjs https://rexfun-app.vercel.app/api/rex <owner>` |
| The 1 skip | `cctpcert` live-RPC case — needs a funded mainnet RPC | intentional |

## On-chain facts verified (read-only, this audit)
- **Real mainnet $REX** `CmQJNJ185pjzQoebPbcqZu1kTykHxJbn4gER1Af7pump` — EXISTS (Token-2022, 6 dec, ~1B fixed supply, mint authority null). Matches the hardcoded `REX_MINT_MAINNET` (`types.ts:5`) that the REX-buy path uses (`operator.ts:238/241/284/290`) — so REX buys target the correct token regardless of the devnet `REX_MINT` env.
- **CCTP domains** Solana=5, Arbitrum=3 (`cctp.ts:20-21`, from Circle docs). **USDC mints** Solana `EPjF…Dt1v`, Arbitrum native `0xaf88…5831` (`types.ts:10-11`).
- **Deposit address** deterministic, real HD-derived (`AQcU6no7eTuWDVRYgG6DneddrbL2dnJQKVBAq2aBoWUq` for the SOL-mint test owner), cap floored non-zero ($304).
- **Fail-closed gating**: every money loop (watcher, sampler, epoch, copy-loop, withdrawal-drain) gates on `MAINNET_ARMED` in `operator.start()`; unarmed boot log shows `watcher:false sampler:false epochs:false`. No signing path is reachable unarmed.

## Autonomous LIVE-mainnet probe — 12/12 (no capital spent)
`node tools/ops/mainnet-live-probe.mjs` — read-only, proves every external
dependency the 4 money flows call is live and functional on REAL mainnet:
| Check | Result |
|---|---|
| **Jupiter mainnet quote 0.1 SOL→$REX** | **≈ 45,877 REX via Pump.fun AMM, impact 0.019%** (route live + priced) |
| $REX mint (Token-2022) | decimals 6, supply ~1B |
| USDC-SOL mint | live |
| CCTP Solana MessageTransmitterV2 / TokenMessengerMinterV2 | both executable on mainnet |
| CCTP Arbitrum MessageTransmitterV2 / TokenMessengerV2 | both have code (4352 B) |
| USDC Arbitrum (native) | has code (3706 B) |
| Circle Iris attestation API | reachable (HTTP 404 to a null hash) |
| Arbitrum One RPC | chainId 0xa4b1 (42161) |
| Hyperliquid mainnet /info meta | **232 perp markets live** |
| Hyperliquid mainnet /info allMids | **946 live mid prices** |

**Interpretation:** the REX-buy venue prices a real route, the CCTP bridge
contracts exist on both chains, Circle/Arbitrum/Hyperliquid all respond. Every
mainnet endpoint the money flows depend on is verified live. The one thing NOT
done autonomously — signing a value-moving mainnet tx — is physically impossible
without real SOL/ETH (verified: Jupiter's swap builder itself refuses a 0-balance
wallet; Jupiter+pump.fun exist ONLY on mainnet, so the REX buy cannot be executed
on any free/faucet network). That is a capital law, not a code gap.

## Flow-by-flow

| # | Mainnet flow | Status | Proof / guard |
|---|---|---|---|
| 1 | Serve `/fund/*` (address, balances, deposits, withdrawals) | ✅ PROVEN live | smoke 6/6 (deployed proxy); `fundroutes`/`fundendpoints` tests |
| 2 | Per-user HD deposit address (SLIP-0010, deterministic) | ✅ PROVEN live | real addr, deterministic; `fundstore`/`funddeposit` |
| 3 | Connect via Phantom (mobile → in-app browser deeplink) | ✅ PROVEN | web e2e; deeplink in live bundle; `connectWallet.ts` |
| 4 | Deposit = **Phantom-signed SOL transfer** to HD addr | ✅ PROVEN (UI+tx build) | fund e2e 7/7; "Deposit with Phantom" in live bundle |
| 5 | Dual balances §6.1 (Trading / $REX separate) | ✅ PROVEN | e2e; live balances endpoint |
| 6 | 50/50 split + `FUND_REX_ONLY` 100%-REX bypass | ✅ PROVEN (logic) | `operator.ts:404`; `funddeposit` |
| 7 | REX leg: TWAP buy on Jupiter/PumpSwap → ledger credit | ✅ code+integration / ⛔ live exec | `fundtwap`; correct mint verified — **needs arming+funded wallet to run** |
| 8 | Trade leg: USDC swap → CCTP burn → Iris → Arb mint | ✅ code+cert / ⛔ live exec | `cctpcert` 8; domains+USDC verified — **needs arming+FUND_CCTP_READY+arb gas** |
| 9 | Arbitrum gas preflight before mint/bridge | ✅ PROVEN (logic) | `fundbridge` ensureArbGas |
| 10 | HL deposit + copy-trade mirror | ✅ code / ⛔ live exec | `fundhl`/`fundlive` — **needs arming+HL agent approval** |
| 11 | Withdraw: reduce HL → settle → bridge → convert REX → **deliver to owner** | ✅ code+integration / ⛔ live exec | `fundwithdraw`, `withdrawExec`/`rexDeliver` — **needs arming** |
| 12 | Weekly epoch / performance fee / referral payout §7.5 | ✅ PROVEN (logic) | `fundepoch`/`referrals` |
| 13 | Shares/NAV accounting | ✅ PROVEN (logic) | fund tests |
| 14 | "Connection lost" cannot blank app on RPC 500 | ✅ PROVEN | fund e2e test 5 |

## The honest boundary — why flows 7,8,10,11 are not yet "executed on mainnet"
Their CODE is correct and covered by passing tests against a mocked chain, but
**executing them on mainnet with real funds is blocked on three things only YOU
can provide** (verified 0/missing this audit):
1. Funded ops wallets — `sol_ops` `6Vj6EdGnFHNLJasALRVFQouNXtAkXWvmhNx8HtvA2pfm` (0 SOL), `rex_vault` `6KNzK4HDHWoENiGMfhnpV8SCbswwSRMqwkRebyMYDK4x` (0 SOL), `arb_ops` `0x283a8b8D1e7B9c6B268B872b0b46602844DCeF70` (0 ETH).
2. A dedicated mainnet Solana RPC (API currently on `api.devnet.solana.com`).
3. HL agent `0x13745824e574A1b9eD24FB6b68F3afA4CF5bFda8` approved on Hyperliquid mainnet (full trade-path only).

Arming is a single fail-safe command that **refuses** to arm until (1)+(2) are met:
`tools/ops/arm-mainnet.sh --rpc "https://<mainnet-rpc>" --full`. After that, flows
7/8/10/11 execute live and can be proven with real tx signatures.

**Bottom line:** every flow is proven correct at the code/integration/surface
level and the live surface is verified on production; the on-chain money
movement is one funded-arming step away and is intentionally not faked.
