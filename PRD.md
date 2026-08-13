# PRD — Rex.fun

**v3.2 · 2026-08-04 (v3.1 2026-07-26) · Luis Telleria / Boring Media · Self-contained: this file references no prior version and no external document.** v3.2 folds in the code as shipped 2026-08-04: fee v2 (§1.1/§1.2/§9b/§11.4), no funding minimums (§2.2/§2.3/§3.1/§6.6), engine sell-safety + converter TTL (§4.5/§4.7/§5), API/web hardening (§6.8/§7).

Wallet-shaped web app. Connect wallet → deposit SOL → allocate to strategies (each = one operator-run wallet executing Luis's quant algos) → every strategy trade mirrored proportionally into the user's vault → fee only on realized profit at close (§1.1 v2: 3000 bps TOTAL; on referred vaults 500 bps of it goes to the referrer) → referrals earn 5% of invitees' profits → deposits auto-split 50% $REX / 50% USDC strategy pool (§2.4b). §10 is the Claude Code run protocol.

## Audit log v3.0 → v3.1 (findings → fixes; all applied below)
| # | Finding | Fix |
|---|---|---|
| A1 | v3.0 referenced v2 sections that no longer exist — not self-contained, breaks one-shot | Everything inlined; zero external references |
| A2 | Fee collector, strategy wallets, REX mint pending → contradicted "100% executable" | §10.2 bootstrap generates devnet defaults for every external input; real values quarantined to M6 (§11) |
| A3 | pump.fun/PumpSwap/Meteora/Jupiter don't exist on devnet → M2/M3/S3 unrunnable | In-repo `test_amm` fixture program, whitelisted only under `devnet` feature; synth harness builds pools; Jupiter path mainnet-feature-only. Mainnet build provably excludes `test_amm` (M1 negative test) |
| A4 | "Exit strategy" via owner-signed sells → wallet simulation shows mints → leaks open positions | Exit is a flag (`request_exit`, owner-signed, reveals nothing); engine market-sells via `execute_copy` ≤5 s, zero further signatures |
| A5 | User pause + hidden positions could silently orphan bags | Pauses (vault, subscription, strategy) block **buys only; sells always mirror**. Only global `Config.paused` halts sells (emergency); resume triggers priority-exit sweep |
| A6 | Free-balance check required iterating subscriptions on-chain | `Vault.alloc_total/deployed_total` aggregates; free = O(1) |
| A7 | Rounding direction unspecified → I1 unprovable | All divisions floor; `user_credit = P − to_collector − to_referrer` → I1 exact by construction |
| A8 | I4 ambiguous when loss_carry absorbs a gain | I4 counts sells with `taxable > 0` only |
| A9 | S9 (no open-position bytes) contradicted strategy sheet's `deployed` figure | S9 forbids mint-level open data + all REX data; permits aggregate `deployed` lamports |
| A10 | Referral PDA rent vs claimable conflated | `accrued` field = claimable; claim zeroes it; rent stays (payer: executor at init_if_needed) |
| A11 | `wac` scale + daily_cap default dropped in v3.0 | `wac` u128 ×1e9; `daily_cap` default 3 × alloc_total per UTC day |
| A12 | Withdraw shrink rule vague | Shrinks allocations pro-rata across active subs, floor `deployed_i` |
| A13 | Devnet executor key vs "keys in KMS" rule conflict | Devnet: local keyfile permitted. Mainnet: KMS only. Stated in CLAUDE.md |
| A14 | No literal first prompt → one-shot start ambiguous | §10.4 kickoff prompt verbatim |

---

## 0. Scope

**In:** Phantom (primary) / MetaMask-Solana / Solflare connect · SOL deposit · 1–4 strategy subscriptions with allocations · proportional mirroring · realized-only reporting · referral earn + claim · daily share image · withdraw incl. REX unwind.
**Out (v1):** manual trading, user leaders, per-position actions, open-position display, non-SOL deposits, perps, native mobile, sizing controls.
**Priority order:** copy fidelity · fee/referral correctness · withdraw always works · reference-image UI (`FullSizeRender.jpeg`).

### 0.1 Executability contract
Human-in-the-loop steps for a full devnet run: **exactly two — connect the test Phantom wallet, and sign when the UI asks.** Every other input has a scripted devnet default (§10.2). Anything requiring a real-world value (mainnet keys, real REX mint, legal) is quarantined in §11 and blocks only M6, never the build. "Guaranteed" means: every behavior in this file is covered by a test that must run green in the §10.6 loops before any milestone closes — the strongest guarantee software admits.

### Locked assumptions
1. Accounting in lamports. USD display at live Jupiter SOL price (10 s refresh); never an input to fee math. $750 threshold is engine-side policy; on-chain enforces free-balance-only (A6).
2. Strategy wallets are operator-controlled, opaque to the app; engine observes their on-chain fills.
3. Custody: vault PDA; `withdraw` owner-signature-only; no admin/executor/emergency path. Load-bearing.
4. `Vault.referrer` set at `init_vault`, immutable, `≠ owner`.
5. `Config` holds fee_collector, rex_mint (mainnet: `CmQJNJ185pjzQoebPbcqZu1kTykHxJbn4gER1Af7pump`), multisig-rotatable.

---

## 1. Economics

### 1.1 The only fee — performance, at close
No fees on: buys, losing sells, deposits, withdrawals, REX conversions/unwinds, claims.
**v2 (user directive 2026-08-04, implemented in program/engine/shared in lockstep):** the user always pays `PERF_BPS = 3000` bps TOTAL on taxable, referred or not. On referred vaults the referrer is paid **from** that total: collector `2500` + referrer `500`. Non-referred: collector `3000`. (v1 history: `2000` collector + `500` referrer *on top* on referred vaults — the invitee-penalty this superseded.)

Per-position state `{qty: u64, wac: u128 ×1e9}` (pure cost average). Per-subscription `loss_carry: u64`.
```
BUY  q for N:  wac = floor((qty*wac + N*1e9)/(qty+q)); qty += q
SELL q, gross P:
  realized = P − floor(q*wac/1e9)                          // signed
  if realized > 0:
      taxable       = max(0, realized − loss_carry)
      collector_bps = referrer ? 2500 : 3000               // v2: referral FROM the total
      to_collector  = floor(taxable*collector_bps/10_000)
      to_referrer   = referrer ? floor(taxable*500/10_000) : 0
      loss_carry   −= min(loss_carry, realized)
  else: to_collector = to_referrer = 0; loss_carry += (−realized)
  user_credit = P − to_collector − to_referrer             // dust → user (A7)
```
Netting: across mints within a subscription; never across strategies/users; survives position closes; forfeited at unsubscribe (sheet discloses "loss credit: X SOL").

### 1.2 Test vectors (verbatim in `tests/invariants/vectors.rs`)
Referred, 1 SOL alloc (fee v2 numbers, 2026-08-04 — `tests/invariants/tests/vectors.rs` is the source of truth): T1 buy 0.4 → sell gross 0.3 ⇒ realized −0.1, carry 0.1, fees 0. T2 buy 0.5 → sell gross 1.1 ⇒ realized 0.6, taxable 0.5, collector 0.125, referrer 0.025, user_credit 0.950, carry 0. Non-referred same path: collector 0.150, referrer 0, credit 0.950. Third: T3 sell realized 0.05 with carry 0.1 ⇒ fees 0, carry 0.05 (A8 case). (v1 vectors — collector 0.100/credit 0.975 referred, credit 1.000 non-referred — retired with the v2 fee.)

### 1.3 Invariants I1–I8 (proptest 10⁵ cases, M1)
I1 `user_credit + to_collector + to_referrer == P` every sell.
I2 fees == 0 when `realized ≤ loss_carry`; buys/conversions/unwinds never fee.
I3 `loss_carry` never ↑ on profitable sell, never ↓ on losing sell.
I4 collector transfers == sells with `taxable > 0`; referrer accruals == same on referred vaults.
I5 SOL exits vault only via: whitelisted-CPI swap · `fee_collector` transfer · `Referral` PDA transfer · owner withdraw.
I6 REX conversion draws free balance only (`lamports − (alloc_total − deployed_total) − min_reserve ≥ 0` post); REX excluded from all strategy accounting.
I7 `referrer` immutable post-init.
I8 mainnet feature build contains no `test_amm` program id (A3).

### 1.4 Disclosure
In-app/marketing fee copy, verbatim and only: **"Variable performance fee on profits — you never pay on losses."** No percentages anywhere in UI. Exact rates in ToS (§9).

---

## 2. Strategies, allocations, $750/REX

### 2.1 Registry
`Strategy["strategy", id]{ id u16, leader Pubkey, name [u8;32], risk_band u8, max_aum, current_aum, active, accepting }`, admin-managed. Adding a strategy = one instruction + metrics backfill.
**Risk bands (rendered verbatim under "What do risk levels mean?"):** Low = target max DD ≤15% (30d), position ≤10% of strategy equity · Medium = DD ≤35%, pos ≤25% · High = uncapped DD, pos ≤50%. Operator declarations, verified monthly; two band breaches in 90 d → re-label.

### 2.2 Subscriptions
`Subscription["sub", vault, sid]{ allocation, deployed, loss_carry, active, exit_requested }`. Min allocation **0.001 SOL** (2026-08-04 user directive "no funding minimums", tester wallets; was 0.25 — negative test now gates below the new floor); Σ allocations ≤ free SOL at subscribe. Allocation increases apply to new entries only (UI: "New funds join on the strategy's next entry"). Unsubscribe = `request_exit` + deactivate: buys stop instantly; engine market-sells every open position ≤5 s via `execute_copy` (normal fee math, zero further signatures, nothing revealed — A4). **No per-position user actions exist anywhere; bulk exit per strategy is the only escape hatch (intended consequence of hidden positions).**

### 2.3 Sizing — one immutable mode
```
ratio_i  = allocation_i / leader_equity_at_fill      // leader equity cached 10 s
buy_i    = leader_notional × ratio_i                 // skip < dust floor → SKIP_DUST
                                                     // floor env DUST_FLOOR_LAMPORTS,
                                                     // default 0.02 SOL (devnet .env.local
                                                     // 0.001 — no-minimums, 2026-08-04)
sell_q_i = user_qty_i × leader_sell_q / leader_pre_q // leader exit ≥98% → sell 100%
```
Sells never skipped/scaled/floored/deprioritized. Per-strategy risk caps are system parameters, not user settings. User controls, total: deposit, withdraw, allocation, subscription toggle, claim, share-card setting.

### 2.4 $750 cap → REX auto-hold
`COPY_CAP_USD = 750` on cumulative net deposits (deposits − withdrawals), each valued at deposit-time price. On deposit confirm: `to_convert_usd = max(0, cum_net_usd − 750) − converted_usd`; if > $1, engine swaps that much **free** SOL → REX ≤ 60 s (no fee; `converted_usd` in Supabase; shortfall retries hourly and on each free-balance event). REX sits in the vault's REX ATA. **Rendered nowhere** — no cards, no activity, no history — but **included in Total Balance at acquisition cost** (a $2,000 depositor seeing $750 is a rug accusation). Withdraw beyond free SOL: sheet composes `owner_swap_rex_to_sol` + `withdraw` in one transaction, one signature — full exit always possible.

### 2.4b Funding split v2 (2026-08-03 user directive — SUPERSEDES the §2.4 threshold policy)
Deposits remain SOL-only. Every deposit auto-splits **50/50**:
- **50% → $REX (Solana).** Same `convert_excess_to_rex` machinery as §2.4 (free-balance-only,
  no fee, I6 post-check, rendered nowhere, included in Total Balance at cost) but the policy is
  now `to_convert_usd = cum_net_usd × REX_SPLIT − converted_usd` (engine env `REX_SPLIT_BPS`,
  default 5000). The $750 threshold no longer gates conversion.
- **50% → USDC strategy pool (Hyperliquid).** The API credits a per-owner pool ledger from the
  same `cum_net_usd` (`hl_pool.credited_usd = cum_net_usd × 0.5`, min $1 per credit) and a copy
  engine mirrors the leader wallets' fills into the pool with **one shared balance across all
  copies**: sizing is equity-proportional (`pool cash / leader accountValue`), position-reducing
  fills ALWAYS mirror (same invariant as sells on Solana), position-increasing fills are
  margin-gated and scale down to remaining free margin; spot fills are skipped; history is never
  replayed (cursor starts at first sighting). Public surface `GET /hl/:owner` serves AGGREGATES
  ONLY (equity, free margin, realized/unrealized, per-leader notional) — no coins, no addresses;
  redaction guard 500s any payload containing a leader address.
- **Sheet line (verbatim, shared const `REX_SPLIT_LINE`):**
  "Auto-split: 50% secured in $REX · 50% USDC to live strategies"
- **Paper-mode boundary (devnet):** the pool ledger runs over LIVE Hyperliquid fills/marks; the
  actual SOL→USDC bridge + HL account custody is the mainnet milestone (out of scope until M6+).

### 2.4c Withdrawals pay out in $REX (2026-08-04 user directive — SUPERSEDES the SOL payout)
Every user withdrawal is delivered to the owner's wallet **as $REX**, one owner-signed
transaction. Two additive owner-only instructions (custody rules unchanged — owner-signature-only,
forever; no admin/executor path):
- `withdraw_rex(qty)` — transfers already-converted REX `vault_rex_ata → owner ATA`
  (init_if_needed, payer owner). No AMM, no slippage, no fee.
- `withdraw_as_rex(lamports, min_out)` — swaps **free** SOL → REX (same whitelist/venue rules
  and free-balance post-check as `convert_excess_to_rex`) and delivers the output to the owner
  ATA in the same instruction. No fee.
Client sends only the TOTAL value (`/tx/prepare` kind `withdraw_rex`, params `{lamports}`);
the **server sizes the legs** from live chain state — converted REX first, free-SOL swap for the
remainder — so raw REX quantities never travel to the client (A9). UI max = `withdrawableLamports`
(new `VaultPublic` aggregate: free SOL + engine-published converted value at the live pool price).
Engine accounting: a vault-ATA REX drop between reconcile passes (no lamport residual) is
`REX_WITHDRAW_DETECTED` — `cum_net_usd` and `converted_usd` shrink by its pool-priced USD value
(both floored at 0), so both §2.4b split targets re-equilibrate on the remaining stake; the
`withdraw_as_rex` SOL leg is a plain `WITHDRAW_DETECTED` residual. Legacy kinds
`withdraw`/`withdraw_with_unwind` remain valid at the API for tests/back-compat; the UI no longer
uses them.

### 2.5 Capacity
`max_aum = 0.25 × median_pool_liquidity(strategy's 90d pools) ÷ typical_position_fraction`; weekly recompute; ratchet only after 14 days of green §8 at current AUM. Card shows capacity bar at ≥90% ("Nearly full" — the scarcity lever).

---

## 3. Program (`programs/rexfun_vault`, Anchor, Rust)

### 3.1 Accounts
| PDA | Seeds | Fields |
|---|---|---|
| `Config` | `["config"]` | admin, fee_collector, rex_mint, paused |
| `Strategy` | `["strategy", id]` | §2.1 |
| `Vault` | `["vault", owner]` | owner, referrer Option, bump, min_reserve = 0.01 SOL (2026-08-04, was 0.05 — rent buffer only, no funding minimum), daily_cap (default 3 × alloc_total / UTC day), daily_used, day_epoch, alloc_total, deployed_total, paused |
| `Subscription` | `["sub", vault, sid]` | §2.2 |
| `Position` | `["pos", sub, mint]` | mint, qty u64, wac u128 ×1e9 |
| `Referral` | `["ref", referrer]` | accrued (claimable), lifetime_accrued, claimed |
| Vault ATAs | auth = vault PDA | lazy; closed at qty == 0 (rent → vault); REX ATA persistent |

### 3.2 Instructions
| Ix | Signer | Notes |
|---|---|---|
| `init_vault(referrer)` | owner | referrer ≠ owner or None; immutable |
| `deposit(l)` | anyone | plain transfers also credited (reconciler) |
| `withdraw(l)` | **owner only** | post ≥ min_reserve + earmarks; shrinks allocations pro-rata to `deployed_i` floor if needed (A12) |
| `subscribe / set_allocation / unsubscribe / request_exit / pause_vault` | owner | §2.2; pauses block buys only (A5) |
| `execute_copy(args)` | registered executor | §3.3 |
| `convert_excess_to_rex(l)` | executor | whitelist CPI; output ATA mint == rex_mint; I6 post-check; no fee |
| `owner_swap_rex_to_sol(q)` | owner | input mint == rex_mint only; whitelist CPI; no fee; composable with `withdraw` |
| `claim_referral` | referrer | transfers `accrued` → referrer; zeroes it; PDA + rent persist (A10) |
| `close_position` | executor or owner | qty == 0 |
| admin: `register_strategy / set_strategy / set_fee_collector / set_rex_mint / set_paused / register_executor / revoke_executor` | multisig | executor rotation needs zero user signatures |

### 3.3 `execute_copy` — every item a `require!`
1. Executor registered; `!Config.paused`. Buys additionally: `!vault.paused && sub.active && !sub.exit_requested && strategy.active`. **Sells run under every pause except `Config.paused`.**
2. CPI ∈ whitelist: Jupiter swap, pump.fun curve, PumpSwap, Raydium AMM v4/CPMM/CLMM, Meteora DLMM/DAMM v2, Orca Whirlpool — plus `test_amm` **only** under `devnet` feature (I8).
3. Token destination authorities == vault PDA. SOL egress per I5 only.
4. `min_out` via post-CPI balance delta, never CPI return values.
5. Fee + referral transfers in the same instruction, atomic; amounts re-derived on-chain per §1.1 and must equal args; `Referral` init_if_needed, payer = executor.
6. Buys: `deployed + notional ≤ allocation`; `daily_used + notional ≤ daily_cap`; post lamports ≥ min_reserve. Aggregates (`deployed_total`, `daily_used`) updated.
7. Mint ∉ blocklist bitmap.

### 3.4 Threat model
Compromised executor: cannot withdraw; worst case grief-swaps within whitelist, bounded by daily_cap + blocklist. KMS keys (mainnet), per-key rate limit, one key per strategy shard, instant multisig revoke. Upgrade authority: Squads multisig + timelock (burn decision post-audit, §11).

---

## 4. Engine (`services/engine`, Rust/tokio)

### 4.1 Detect
Yellowstone gRPC (Helius/Triton), `SubscribeRequestFilterTransactions{account_include: leader_pubkeys}`, commitment `processed`, meta on; slot-replay reconnect. Dedup: Redis `SETNX copy:{leader_sig} EX 300`.
Devnet: RPC websocket `logsSubscribe(mentions=[leader])` per leader; dedup in-process + SQLite.

### 4.2 Extract — balance diff, never instruction parsing
`Δ_SOL = post − pre + fee`; `Δ_m` per mint. One mint ↑ & SOL ↓ → BUY, `leader_fill = |Δ_SOL|/Δ_m`. One mint ↓ & SOL ↑ → SELL. Discard: `|Δ_SOL| < 0.01` · >2 mints changed (LP ops) · token moved with `Δ_SOL ≈ 0` (transfer/airdrop — the phantom-copy trap) · stable/wSOL legs.

### 4.3 Fan-out (n vaults per leader fill; independent txs, never batched)
a) **Impact scale, buys only:** `impact_bps ≈ Σbuy_i / pool_sol_reserve × 10⁴`; if > 200 → all buys × `s = 200/impact_bps` pro-rata, re-floor dust. Sells never scaled.
b) **Fairness:** submission order = sort `sha256(leader_sig ‖ vault_pubkey)` — deterministic, unbiasable; SLO §8.
c) **Chase guard, buys:** abort if live quote > `leader_fill × 1.03` → `MISSED{CHASE}` (surfaces at trade completion).
d) **Sell preemption absolute:** every sell dispatches before any queued buy.

### 4.4 Route & build
Same-pool first: leader's pool is in the tx account keys → direct CPI ix. Fallback (mainnet feature only): Jupiter quote/swap-instructions API. Devnet: same-pool builder covers all `test_amm` pools; Jupiter never called (A3).
v0 tx; CU limit = sim × 1.2 cap 400k; CU price = p75 `getRecentPrioritizationFees`, floors 100k µlam buys / 250k sells; blockhash cache 400 ms.

### 4.5 Guards & failure
`min_out`: buys quote × (1 − 200 bps), sells × (1 − 500 bps). Not landed in 3 slots → rebuild once CU×2, re-check chase; 5 slots → `MISSED`, stop — never chase a runner. Post-buy honeypot probe (async): simulate full exit; fail → `TRAPPED`, retry exit via the preempting sell queue **15 s × 40 (~10 min)** (2026-08-04: 15 s > the settle window so at most one attempt is in flight — the original 5 s cadence flooded the queue with duplicates), ops alert (never user-visible).
**Sells are never lost** (2026-08-04, `route.rs`/`exec.rs`): the chain Position is authoritative — `Ok(None)` is re-read once, and a confirmed double-None makes the sell vacuous (`SELL_NOTHING_HELD`, ghost mirror row zeroed; selling 0 is 0, not a skipped sell) with the sell qty clamped to the real on-chain qty; on RPC **error** the engine sells from the mirror estimate instead of dropping the sell ("sells are never skipped" beats mirror precision). Sells arriving while `Config.paused` are **deferred, never dropped**: persisted to `pending_sells` (exact halted qty, partial leader cuts included) and drained by the reconcile sweep on unpause (§5).

### 4.6 Landing
Devnet: plain RPC send, `skipPreflight true, maxRetries 0`, self-rebroadcast 200 ms × 3 slots. Mainnet: staked sender + Jito fallback. Sign once; identical bytes both paths; signature dedup ⇒ no double-fill.

### 4.7 `rex_converter` job
On deposit-confirmed: apply §2.4/§2.4b; route via Jupiter (mainnet) / test_amm (devnet); log `REX_CONVERT{usd, lamports, sig}` to `events` — ops-only. A timed-out conversion parks its signature and is **resolved before any rebuild** (`PENDING_TTL` 120 s ≈ blockhash validity, 2026-08-04): landed-late → credited; expired → safe to retry — neither over-converts nor under-counts.

### 4.8 Latency budget (leader broadcast → copies submitted)
Geyser notify 220/450 ms (p50/p95) · extract 3/8 · size+scale n=200 4/10 · build+sign 12/30 · submit 15/40 ⇒ **~254/~538 ms**. Landing target ≥90% ≤ leader_slot+3. Devnet (public RPC ws): latency budget informational only.

### 4.9 Signal-bus upgrade stub
`src/signal.rs`: signed intents `{leader, mint, side, notional, nonce}` from the quant engine — interface only in v1; implementation P2.

---

## 5. Ledger & reconciliation
On-chain PDAs are truth; DB mirrors for UI. Per active vault every 60 s: fetch lamports + ATAs + Positions + Subscriptions + Referrals → diff → mismatch: overwrite DB + `LEDGER_DIVERGENCE` alert. Orphan ATA (balance > 0, no Position) → rebuild basis from tx history, repair. Asserts: I4 counts; `Referral.accrued == Σaccruals − claimed`.
**A5 sweeps are periodic, not edge-triggered** (2026-08-04): every unpaused pass runs (a) the leader-flat priority-exit sweep — leader flat + we still hold → exit; catches sells lost to ANY race (pause windows, fan-out misses, RPC hiccups), sizing bulk exits from CHAIN `all_positions` and repairing stale mirror rows in the same pass — and (b) the `pending_sells` drain: sells halted under `Config.paused` were persisted with their exact qty and re-enqueue here on unpause.
**First sighting of a never-credited vault** (2026-08-04 root fix): `deposit_init` funds rent + reserve + free in one owner tx, so the initial net deposit is reconstructed as `lamports − landed_flow_since(0) + rex_lamports_since(0)` and credited to `cum_net_usd` once — guarded on `cum_net_usd == 0` **and** no prior `DEPOSIT_DETECTED` event (`has_deposit_event`, which replaced the earlier landed-activity check), so a kv wipe can never double-count. Without this, every new user's first deposit missed the §2.4b split.

---

## 6. Frontend (`apps/web`, Next.js 15 + TS + Tailwind + wallet-adapter, PWA, Vercel) — locked to `FullSizeRender.jpeg`, both themes ship

### 6.0 Tokens
| | Dark | Light |
|---|---|---|
| bg | #0A0A0A | #FFFFFF |
| surface / surface-2 | #151517 / #1B1B1E | #F7F8F8 / #F1F2F2 |
| border | rgba(255,255,255,.06) | rgba(0,0,0,.07) |
| text-1 / text-2 | #FFFFFF / #8A8A90 | #0A0A0A / #6B6B70 |
| accent = positive / negative | #22C55E / #EF4444 | #16A34A / #DC2626 |

Radii 16/14/12/999 (card/tile/avatar/pill) · gutter 16, card gap 12, padding 16 · one grotesk (Inter/Geist): balance 40/700, section 17/600, card title 16/600, metric 15/600, label 12/500, pill 11/500 · **all numerals `tabular-nums`** · motion 150–220 ms spring on state change only · green/red = PnL only (sole green fills: toggle-on, active tab).

### 6.1 Home
Header `Rex.fun` + bell. Balance: `Total Balance` + privacy eye (masks app-wide); USD figure (tap ↔ SOL, persisted) = free SOL + open basis + REX at cost, at live SOL price. **Mainnet custodial fund (FUND_MODE), user directive 2026-08-11: `Total Balance` = the SUM of all resources = $REX value (held) + Copy/Hyperliquid equity (delegated). The two components render SEPARATELY in the two tiles beneath (`In $REX` with token qty · `In Copy`), so a $REX price move never reads as a strategy loss — the headline is a portfolio SUM, never a combined PnL (§6.1 dual-stream reasoning preserved; the Wallet panel keeps the strict split).** **24h Δ and sparkline = realized only** — balance moves in discrete steps at trade close ("the app pays you in events" — intended mechanic). Tiles ×4: `Deposit · Withdraw · Referrals · History`. Sections: `Strategies` (subscribed; `Discover` below) · `Recent trades` (completed only). **CLAIM bar** sticky above tabs when `accrued > 0`: `CLAIM ◆ 0.42 SOL` → tap → one signature → balance step-up. Tabs: `Home · Strategies · Activity · Wallet`.

### 6.2 Strategy card (reference grammar exact)
Name · `Spot` pill · toggle top-right (subscription; copy under toggle-off: "Pausing stops new entries; exits keep mirroring" — A5) · sparkline = strategy realized equity 7d + thin line = your realized copy equity when subscribed · metrics `ROI (7D)` / `Win rate` / `Risk` (tap → §2.1 definition). Sheet: allocation stepper, aggregate deployed/free (A9 — aggregate lamports only, never mint-level), your realized PnL, fidelity % + median match ms, loss credit, last 10 completed strategy trades, fee line §1.4 verbatim, unsubscribe (+ loss-credit forfeit disclosure). Capacity bar ≥90%.

### 6.3 Activity / History — completed round-trips only
Card: token avatar · `$WIF via Momentum` · `entry → exit · 2h 14m` · `PnL +31.2%` / `Size` / `matched 412 ms` · `[Solscan ↗][Share]`. Slam-in 180 ms + haptic; **the latency figure is the only element allowed to animate for attention.** Zero rows for open positions, REX conversions, REX unwinds — enforced at the API layer (§7/S9), not hidden client-side.

### 6.4 Referrals
Link `rex.fun/r/{code}`, `code` = first 8 chars base58(sha256(wallet)), unique-indexed, collision → 10 chars. QR · copy · stats (invited, active, lifetime, claimable) · claim · "Earn 5% of your invitees' profits, forever, on-chain."
Binding: `/r/{code}` sets cookie+localStorage `rex_ref` → **first-ever** wallet connect writes `referrals(wallet → referrer)` → `/tx/prepare` injects it into `init_vault`. Existing wallets never re-bind; no ref at first connect = permanently none.

### 6.5 Daily share image
```
on first pointerdown of the session:
  if !localStorage['rex_share_'+YYYYMMDD]
  and ≥1 completed trade today with pnl_pct > 0:
    canvas 1080×1920 dark: wordmark · "+{best.pnl_pct}% today" · strategy
      name · QR(referral URL) · rex.fun/r/{code}          // percent only, never size
    navigator.share({files}) → else <a download>.click() same gesture
      → else modal long-press-save                          // iOS chain
    set key
```
Once per day. Settings toggle `Daily share card`, default ON.

### 6.6 Onboarding — 4 taps
Connect → deposit chip **0.1/0.5/1/Max + free custom input** (2026-08-04, tester wallets; was 1/5/10/Max) (one signature incl. `init_vault`; sheet line = `REX_SPLIT_LINE` verbatim per §2.4b — the "$750 auto-secured" line retired with the threshold — no further in-app explanation) → strategy list (7D · Win rate · Risk; last 5 completed trades stream under each card) → allocate + toggle ON, fee line §1.4 above the toggle. Empty states instruct ("Deposit SOL to start copying"), never mood.

### 6.7 Landing = reference left panel 1:1
`Smart wallet. Smarter trading.` (second clause accent). Rows: **Copy, exactly** — same token, same side, same second, sized to your allocation · **Millisecond matching** — median match time published live, not claimed · **Non-custodial** — only you can withdraw; the engine can trade your vault, never empty it (true per §3; pull the line if architecture changes) · **Performance-only pricing** — §1.4 line verbatim. Trust strip `On-chain by Solana`; audit badge only after M6 audit exists.

### 6.8 Web hardening (2026-08-04 deep-audit round; all shipped)
- `useApi` staleness guard: generation counter + `activeKey` ref — a response for a superseded key or generation is dropped silently; no cross-owner/tab data bleed.
- Runtime API/WS resolution via the beacon gist is **untrusted input**: upstream hosts must match a suffix allowlist (`.trycloudflare.com`, `.rex.fun`; env-overridable `REX_UPSTREAM_SUFFIXES` / `NEXT_PUBLIC_WS_SUFFIXES`) on both the proxy route and the WS client — a poisoned beacon cannot redirect traffic.
- Privacy eye masks **app-wide including the sticky CLAIM bar** (§6.1 "masks app-wide" now explicit in `ClaimBar`).
- PWA: real icons 192/512 + maskable + iOS meta; pinch-zoom restored; 36px tab targets; trades skeleton (no spinner).

---

## 7. Data · API · env

**DB** (devnet default: local SQLite, identical schema; Supabase when env present; RLS: users read own rows): `strategies` · `vaults(owner, pda, referrer, converted_usd)` · `subscriptions` · `positions_mirror` (server-only table — never exposed) · `fills(leader_sig, vault, sid, mint, side, leader_fill, our_fill, latency_ms, fidelity_bps, to_collector, to_referrer, sig, slot_delta, status)` · `completed_trades` (view: paired entry/exit, pnl_pct, duration) · `referrals(wallet, referrer, code, bound_at)` · `claims` · `rex_conversions` (ops-only) · `strategy_metrics_daily` · `events`.
**API (Fastify):** `GET /strategies` · `GET /vault/:owner` (free, deployed aggregate, realized PnL, REX-inclusive total — **no mint-level open data, no REX fields**) · `GET /activity/:owner?cursor` (completed only) · `GET /referrals/:owner` · `WS /stream/:owner` (completed trades, balance steps, claim updates) · `POST /tx/prepare` kinds: `deposit_init, withdraw, withdraw_with_unwind, subscribe, set_allocation, unsubscribe, claim` (server composes; never holds user keys). S9 asserts at schema level: response types cannot represent open positions or REX.
API hardening (2026-08-04): global rate limit **300 req/min** (~10× the heaviest legitimate client); sqlite indexes `idx_referrals_referrer` + `idx_claims_referrer`; referral code generation retries the `UNIQUE(code)` insert race with longer codes (8 → 10 → 12-char schema cap); mirror-loop re-entrancy guard; `/hl/:owner` pubkey-shape guard on top of the leader-address redaction guard (§2.4b).
**Env (names only; values never in repo or sessions):** `NETWORK=devnet|mainnet` (+`MAINNET_CONFIRM=1`), `RPC_HTTP_URL, RPC_WS_URL, GEYSER_GRPC_URL, GEYSER_TOKEN, JUP_API_KEY`(mainnet), `SENDER_URL, EXECUTOR_KEY` (devnet: local keyfile path; mainnet: KMS ARN — A13), `FEE_COLLECTOR_PUBKEY, REX_MINT, PROGRAM_ID, TEST_AMM_ID, DB_PATH, SUPABASE_URL, SUPABASE_SERVICE_ROLE, REDIS_URL, COPY_CAP_USD=750, REX_SPLIT_BPS=5000` (§2.4b), `DUST_FLOOR_LAMPORTS` (engine buy dust floor, default 0.02 SOL), `POOL_DEPTH_SOL`.
Fee bps evolution (2026-08-04): the **API takes no fee bps from env by design** — it mirrors the on-chain program via `@rexfun/shared` constants (`PERF_BPS=3000`, `REFERRAL_BPS=500`); an env override would silently desync the preview from what the program charges. The engine still reads `PERF_BPS`/`REFERRAL_BPS` (defaults 3000/500) only to pre-derive the `execute_copy` fee args, which the program re-derives and `require!`s on-chain — the env values must mirror the program constants. (The old `PERF_BPS=2000` env default was v1.)

---

## 8. SLOs (from `fills`; dashboard M4)
| Metric | Target |
|---|---|
| Buy fidelity `|our−leader|/leader` median / p90 | ≤ 2.0% / ≤ 5.0% |
| Sell fidelity median | ≤ 2.5% |
| Fill rate attempted→landed | ≥ 97% |
| Landed ≤ leader_slot+3 | ≥ 90% |
| Missed events (excl. dust/chase) | ≤ 1% |
| Fee + referral capture (I4) | 100%, reconciler-verified |
| Fairness: any vault in worst-fill decile | ≤ 2× expected freq / 30d |
| REX conversion ≤ 60 s of deposit | ≥ 99% |
| Ledger divergence | 0 sustained; repair ≤ 60 s |

---

## 9. Risk & compliance
**Blocklist (pre-trade, <1 ms):** Token-2022 TransferHook/TransferFeeConfig/PermanentDelegate → reject · freeze authority non-null → reject unless allowlisted · pool liquidity < 10 SOL → reject · mint age < 30 s → reject + operator alert (a strategy buying <30 s mints is a strategy bug).
**Operational:** `Config.paused` kill switch (only control that halts sells; resume sweep §5) · vault/sub/strategy pauses (buys only) · daily_cap · multisig executor revoke.
**Flags (decided by Luis, recorded once):** (a) rates absent in-app but public on-chain — exact rates required in ToS; (b) **RESOLVED 2026-08-04 (fee v2, §1.1):** every user pays the same 30% total; the referrer's 5% is paid FROM it — no invitee penalty exists anymore (historical flag: v1 charged referred users 25% vs 20%); (c) routing overflow into the operator's own token = conflict-of-interest disclosure for the same ToS.

---

## 10. Claude Code protocol

### 10.1 Repo
```
rexfun/
  CLAUDE.md  PRD.md  STATUS.md
  programs/rexfun_vault/        # Anchor; `devnet` feature gates test_amm whitelist
  programs/test_amm/            # ~80-line constant-product fixture, devnet builds only
  services/engine/              # detect, extract, fanout, route, send, rex_converter, signal.rs
  services/api/                 # Fastify
  apps/web/                     # Next.js
  packages/shared/              # Fill, Strategy, Subscription types (TS + Rust codegen)
  tools/synth/                  # bootstrap + synthetic leader (§10.2)
  tests/                        # invariants, fidelity harness, scenarios S1–S14
  infra/
```

### 10.2 `pnpm boot` — zero-input devnet bootstrap (M0 deliverable; makes §0.1 true)
1. Generate keypairs → `.keys/` (gitignored): `collector_dev`, `executor_dev`, 3 × `strategy_dev`, `referrer_dev`; airdrop all.
2. Deploy `rexfun_vault` (devnet feature) + `test_amm`; write `PROGRAM_ID` to `.env.local`.
3. Init `Config{fee_collector: collector_dev, rex_mint: REXdev}` where `REXdev` = fresh SPL mint; create `test_amm` pool REXdev/SOL 50 SOL depth (scaled by `POOL_DEPTH_SOL`).
4. Create 6 synth tokens + `test_amm` pools (10–100 SOL depth, scaled); register 3 strategies (Low/Med/High) with `strategy_dev` leaders, `max_aum` per §2.5.
5. Register `executor_dev`. Start synth leader loop: randomized buys/sells across pools **plus traps** — airdrops, transfers-in/out, LP ops — at configurable rate (default 1 trade/20 s).
6. Print localhost URL. Remaining human steps: connect Phantom (devnet), sign.

### 10.3–10.4 CLAUDE.md verbatim + session discipline — see CLAUDE.md in repo root.

### 10.5 Milestones & gates
**M0** repo + CI + boot → gate: CI green; `pnpm boot` completes on a clean machine, prints URL.
**M1** program §3 → gate: litesvm suite; proptest 10⁵ proving I1–I8 incl. §1.2 vectors to the lamport; negative tests each fail: non-owner withdraw, non-whitelisted CPI, wrong fee args, referrer mutation, conversion from deployed funds, mainnet-feature test_amm CPI (I8); red-team session "move SOL out without the owner key" ⇒ zero paths.
**M2** engine core → gate: ≥500 copied fills vs synth leader (traps active), 10 vaults; §8 fidelity/latency/fill-rate met; zero phantom copies.
**M3** fan-out → gate: 200 vaults; fairness SLO over ≥100 events; forced high-impact event scales pro-rata; mixed burst dispatches all sells first.
**M3.5** referral + REX → gate: bind → accrue → claim on devnet, amounts exact (S5); $1,500 synth deposit converts ≤60 s (S3); unwind works.
**M4** api + mirror + reconciler → gate: 72 h zero sustained divergence; kill −9 mid-fan-out → repair ≤60 s; S9 schema leak-tests green.
**M5** web → gate: pixel-match both themes vs `FullSizeRender.jpeg`; Playwright: onboarding, referred onboarding, claim, withdraw-with-unwind single-sig, exit-strategy, daily image once-only, privacy mask, pause copy (A5 text).
**M5.5** V-loop (§10.6) → gate: 3 consecutive all-green full-matrix runs.
**M6** mainnet pilot → real values from §11; audit booked on M1 program; caps 5 SOL/vault · 100 vaults · 2 strategies · invite-only. Lift after: 14 green days on §8 + audit criticals/highs resolved + legal opinion + ToS (exact rates + conflicts) live.

### 10.6 Verification loops
```
Per milestone:
  implement → run CUMULATIVE suites (all prior + current)
  → fail: capture exact error → hypothesize → fix → rerun     [until green]
  → audit pass: subagent reviews full diff vs CLAUDE.md Hard rules + I1–I8
    + §3.3 → finding: fix → rerun suites                      [until green+clean]
  → STATUS.md → gate closed
M5.5 matrix (devnet, scripted):
  S1 non-referred lifecycle deposit→copies→withdraw · S2 referred lifecycle
  incl. claim, lamport-exact · S3 $1,500 deposit → REX ≤60 s, balance math ·
  S4 §1.2 vectors end-to-end · S5 fee split exact on-chain (v2: 25/5 of 30
  total, 2026-08-04; was 20/25) · S6 withdraw-
  with-unwind one signature · S7 unsubscribe → engine bulk exit ≤5 s, no
  extra signatures · S8 daily image: fires once, right trade, right QR ·
  S9 zero mint-level-open/REX bytes in any API/WS payload (schema assert;
  aggregate deployed allowed) · S10 REX absent from activity/history, total
  balance correct · S11 compromised-executor sim: damage ≤ §3.4 bounds ·
  S12 kill/restore → repair ≤60 s · S13 losing streak ⇒ zero fee events ·
  S14 200-vault fan-out fairness + pro-rata scaling
  run full matrix → any fail: fix → rerun ENTIRE matrix from S1
  exit: 3 consecutive full-matrix runs all green, zero flakes
```

---

## 11. M6-only pendings (nothing here blocks the devnet build)
> **M6 blueprint completo: `PRD-MAINNET.md`** (spec user 2026-08-04 — fondeo Phantom→TWAP REX→
> CCTP→HL unificada con participaciones/NAV, fees dual-stream HWM, referidos §7). Gana sobre
> este PRD para el producto mainnet; resuelve el punto 4 de abajo (30% total, 25/5 referido).
1. Real `FEE_COLLECTOR` pubkey (devnet: `collector_dev`).
2. Real strategy wallets + names + bands + `max_aum` from their 90d liquidity profiles (devnet: 3 synth strategies).
3. Real REX routing venue check — bonding curve vs PumpSwap migration state of `CmQJ…pump` (devnet: REXdev pool).
4. ~~Referral economics decision~~ **RESOLVED 2026-08-04 (fee v2, §1.1 + PRD-MAINNET reconciliation): 30% total for everyone, referred split 25/5 FROM the total.** Implemented in program/engine/shared; vectors + invariants green. (Historical options: 25% invitee total vs flat-20.)
5. ToS with exact rates + REX conflict disclosure; legal opinion (§9).
6. Mainnet infra values: Geyser, sender, KMS, Jito region (colocate per §4.8).
7. Upgrade authority end-state: multisig + timelock (recommended) vs burn — post-audit.
