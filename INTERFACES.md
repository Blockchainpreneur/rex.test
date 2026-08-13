# INTERFACES.md — frozen contract (all components code against THIS; PRD.md governs behavior)

Toolchain: anchor-lang/anchor-spl **1.1.2** · solana CLI 4.1.1 (Agave) · rustc 1.97 · Node 20 · pnpm 9.
**Program IDs (keypairs already at `target/deploy/`, never regenerate):**
- `rexfun_vault` = `AnaAkEFCfU3BK4QnPq9PqkXLgK8ZhbQ1vFDbk4nuPPR2`
- `test_amm`     = `BaFepAr14EsgngXvXRqcYbkHNM3fjhobdwABTqyw8CBi`

## 1. rexfun_vault accounts (Anchor, InitSpace)
```rust
Config   ["config"]                { admin: Pubkey, fee_collector: Pubkey, rex_mint: Pubkey, paused: bool, executors: [Pubkey; 4] }  // default() slot = empty
Strategy ["strategy", id_le_u16]   { id: u16, leader: Pubkey, name: [u8;32], risk_band: u8, max_aum: u64, current_aum: u64, active: bool, accepting: bool }
Vault    ["vault", owner]          { owner: Pubkey, referrer: Option<Pubkey>, bump: u8, min_reserve: u64 /*=50_000_000*/, daily_cap: u64 /*0 ⇒ auto = 3×alloc_total*/, daily_used: u64, day_epoch: u32, alloc_total: u64, deployed_total: u64, paused: bool }
Subscription ["sub", vault, sid_le_u16] { vault: Pubkey, sid: u16, allocation: u64, deployed: u64, loss_carry: u64, active: bool, exit_requested: bool }
Position ["pos", subscription, mint]    { sub: Pubkey, mint: Pubkey, qty: u64, wac: u128 /* ×1e9 */ }
Referral ["ref", referrer]         { referrer: Pubkey, accrued: u64, lifetime_accrued: u64, claimed: u64 }
```
Vault SOL lives on the Vault PDA itself. Token ATAs: authority = vault PDA (associated token). `effective_daily_cap = if daily_cap>0 {daily_cap} else {3*alloc_total}`; `day_epoch = unix_ts/86400`, rollover resets `daily_used`.

## 2. rexfun_vault instructions (names exact — discriminators depend on them)
```
init_config(admin: Pubkey)                                  # payer-signed once; fee_collector+rex_mint args
  args: (admin: Pubkey, fee_collector: Pubkey, rex_mint: Pubkey)
init_vault(referrer: Option<Pubkey>)      owner signer      # referrer != owner
deposit(lamports: u64)                    any signer        # system transfer payer→vault PDA
withdraw(lamports: u64)                   owner ONLY        # post ≥ min_reserve + (alloc_total − deployed_total earmark rule per PRD A12): shrink allocations pro-rata (floor deployed_i) across active subs when needed
subscribe(sid: u16, allocation: u64)      owner             # ≥ 0.25 SOL; Σalloc ≤ free
set_allocation(sid: u16, allocation: u64) owner
unsubscribe(sid: u16)                     owner             # active=false, exit_requested=true
request_exit(sid: u16)                    owner
pause_vault(paused: bool)                 owner
execute_copy(args: CopyArgs)              registered executor
convert_excess_to_rex(lamports: u64, min_out: u64)  executor  # CPI swap SOL→REX; I6 post-check; no fee
owner_swap_rex_to_sol(qty: u64, min_out: u64)       owner     # input mint == config.rex_mint; no fee
withdraw_rex(qty: u64)                              owner     # vault REX ATA → owner ATA; no fee (§2.4c)
withdraw_as_rex(lamports: u64, min_out: u64)        owner     # free SOL → REX swap + deliver to owner ATA; no fee (§2.4c)
claim_referral()                          referrer signer   # transfer accrued → referrer; accrued=0
close_position()                          executor or owner # qty==0; rent→vault
register_strategy(id: u16, leader: Pubkey, name: [u8;32], risk_band: u8, max_aum: u64)  admin
set_strategy(id: u16, active: bool, accepting: bool, max_aum: u64)                      admin
set_fee_collector(k: Pubkey) / set_rex_mint(k: Pubkey) / set_paused(p: bool)            admin
register_executor(k: Pubkey) / revoke_executor(k: Pubkey)                                admin
```
```rust
pub struct CopyArgs { pub sid: u16, pub side: u8 /*0=buy,1=sell*/, pub amount_in: u64 /*buy: lamports; sell: token qty*/, pub min_out: u64, pub expected_collector_fee: u64, pub expected_referrer_fee: u64, pub cpi_data: Vec<u8> }
```
`execute_copy` accounts (order): `config, strategy, vault(mut), subscription(mut), position(mut, init_if_needed, payer=executor), mint, vault_token_ata(mut, init_if_needed ATA of vault PDA), executor(signer, mut), fee_collector(mut, address=config.fee_collector), referral(Option, mut, init_if_needed, ["ref", vault.referrer])`, `amm_program(unchecked, whitelist)`, `token_program, associated_token_program, system_program` + `remaining_accounts` forwarded verbatim to the CPI (vault PDA gains signer via seeds where it appears). Fee math re-derived on-chain from post-CPI balance deltas (§1.1 PRD, all floors); `require!(computed == expected_*)`; transfers to collector + referral in same ix.
Whitelist: mainnet list per PRD §3.3 as consts; `#[cfg(feature = "devnet")]` adds TEST_AMM_ID. Feature `devnet` on by default in Anchor.toml build; mainnet build = `--no-default-features`.

## 3. test_amm (constant product, zero fee; SOL held as lamports on Pool PDA)
```rust
Pool ["pool", mint] { mint: Pubkey, bump: u8, sol_reserve: u64, token_reserve: u64 }
init_pool(sol_amount: u64, token_amount: u64)
  accounts: payer(s,mut), mint, pool(init,mut), pool_ata(init ATA of pool,mut), payer_ata(mut), token_program, associated_token_program, system_program
swap(sol_to_token: bool, amount_in: u64, min_out: u64)
  accounts: user(signer,mut), mint, pool(mut), pool_ata(mut), user_ata(mut), token_program, system_program
  out = floor(reserve_out*amount_in/(reserve_in+amount_in)); require out ≥ min_out; update reserves; SOL legs = system-owned lamport transfers user↔pool (pool→user via direct lamport arithmetic on PDA)
add_liquidity/remove_liquidity(sol_amount, token_amount)   # for LP-op traps; payer-signed, same accounts as init minus init
```
`user` may be the vault PDA (signing via rexfun_vault invoke_signed) or a plain wallet (synth leader).

## 4. Filesystem & env contracts
`.keys/` (gitignored): `ops_dev.json` (funder), `collector_dev.json`, `executor_dev.json`, `referrer_dev.json`, `strategy_dev_1..3.json`, `strategies.json`:
```json
{ "rexMint": "…", "strategies": [{ "sid": 1, "leader": "…", "name": "Momentum", "riskBand": 0, "keyfile": ".keys/strategy_dev_1.json" }], "mints": [{ "mint": "…", "symbol": "SYN1", "pool": "…" }] }
```
Root `.env.local` (written by boot; read by engine/api/synth via dotenv):
`NETWORK=devnet RPC_HTTP_URL RPC_WS_URL PROGRAM_ID TEST_AMM_ID REX_MINT FEE_COLLECTOR_PUBKEY EXECUTOR_KEY=.keys/executor_dev.json DB_PATH=data/rex.db API_PORT=4100 COPY_CAP_USD=750 PERF_BPS=2000 REFERRAL_BPS=500 POOL_DEPTH_SOL=2 MIN_POOL_SOL=0.25 SOL_PRICE_USD=150`
`apps/web/.env.local` (boot writes): `NEXT_PUBLIC_API_URL=http://localhost:4100 NEXT_PUBLIC_WS_URL=ws://localhost:4100 NEXT_PUBLIC_RPC_HTTP_URL NEXT_PUBLIC_PROGRAM_ID NEXT_PUBLIC_NETWORK=devnet`
Devnet blocklist thresholds scale: `MIN_POOL_SOL` replaces the 10-SOL mainnet floor.

## 5. SQLite schema (`data/rex.db`, WAL; engine = sole writer, api = reader + tx-prepare)
```sql
strategies(id INTEGER PRIMARY KEY, leader TEXT, name TEXT, risk_band INTEGER, max_aum INTEGER, current_aum INTEGER DEFAULT 0, active INTEGER DEFAULT 1, accepting INTEGER DEFAULT 1);
vaults(owner TEXT PRIMARY KEY, pda TEXT, referrer TEXT, converted_usd REAL DEFAULT 0, cum_net_usd REAL DEFAULT 0, created_at INTEGER);
subscriptions(vault TEXT, sid INTEGER, allocation INTEGER, deployed INTEGER DEFAULT 0, loss_carry INTEGER DEFAULT 0, active INTEGER, exit_requested INTEGER DEFAULT 0, PRIMARY KEY(vault,sid));
positions_mirror(vault TEXT, sid INTEGER, mint TEXT, qty INTEGER, wac TEXT, updated_at INTEGER, PRIMARY KEY(vault,sid,mint)); -- server-only, NEVER exposed
fills(id INTEGER PRIMARY KEY AUTOINCREMENT, leader_sig TEXT, vault TEXT, sid INTEGER, mint TEXT, side TEXT, leader_fill REAL, our_fill REAL, qty INTEGER, sol_amount INTEGER, latency_ms INTEGER, fidelity_bps INTEGER, to_collector INTEGER DEFAULT 0, to_referrer INTEGER DEFAULT 0, sig TEXT, slot_delta INTEGER, status TEXT, ts INTEGER); -- status: LANDED|MISSED_CHASE|MISSED_SLOT|SKIP_DUST|TRAPPED|FAILED
completed_trades(id INTEGER PRIMARY KEY AUTOINCREMENT, vault TEXT, sid INTEGER, mint TEXT, symbol TEXT, entry_ts INTEGER, exit_ts INTEGER, duration_s INTEGER, size_sol REAL, pnl_pct REAL, pnl_sol INTEGER, matched_ms INTEGER, sig_entry TEXT, sig_exit TEXT); -- engine writes at position close ONLY
referrals(wallet TEXT PRIMARY KEY, referrer TEXT, code TEXT UNIQUE, bound_at INTEGER);
claims(id INTEGER PRIMARY KEY AUTOINCREMENT, referrer TEXT, amount INTEGER, sig TEXT, ts INTEGER);
rex_conversions(id INTEGER PRIMARY KEY AUTOINCREMENT, vault TEXT, usd REAL, lamports INTEGER, sig TEXT, ts INTEGER); -- ops-only
strategy_metrics_daily(sid INTEGER, day TEXT, roi_7d REAL, win_rate REAL, equity REAL, PRIMARY KEY(sid,day));
events(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, payload TEXT, ts INTEGER);
```

## 6. API (Fastify, port 4100) — S9: response TYPES cannot represent open positions or REX
```
GET /strategies            → [{ id, name, riskBand, roi7d, winRate, capacityPct, active, accepting, spark: number[], lastTrades: TradePublic[] }]
GET /vault/:owner          → { exists, owner, pda, freeSol, allocBySid, deployedBySid, lossCarryBySid, realizedPnlSol, totalBalanceLamports, claimableSol, referredBy: boolean }
GET /activity/:owner?cursor→ { items: TradePublic[], nextCursor }
GET /referrals/:owner      → { code, url, invited, active, lifetimeSol, claimableSol }
POST /tx/prepare           → body { kind: 'deposit_init'|'withdraw'|'withdraw_with_unwind'|'withdraw_rex'|'subscribe'|'set_allocation'|'unsubscribe'|'claim', owner, params } → { txBase64, blockhash, lastValidBlockHeight }
                             # withdraw_rex (§2.4c): params {lamports: total value}; server sizes REX-delivery + free-SOL-swap legs from chain state
WS  /stream/:owner         → { type: 'trade'|'balance'|'claim', payload }
TradePublic = { id, mint, symbol, strategyName, entryTs, exitTs, durationS, pnlPct, sizeSol, matchedMs, sigEntry, sigExit }   // completed round-trips ONLY
```
`totalBalanceLamports` = free + open basis + REX at cost (single opaque number). No other REX surface.

## 7. Sizing & fee reference
Sizing per PRD §2.3; `leader_equity` = leader SOL + Σ(leader ATA qty × pool price), cached 10 s. Dust floor 0.02 SOL. Fee math per PRD §1.1 exactly (all floors); reference TS impl in `packages/shared/src/feeMath.ts` (BigInt); Rust source of truth `programs/rexfun_vault/src/fee.rs` (pure module, no anchor deps — proptest target).

## 8. Ports & processes
solana devnet RPC (public) · API :4100 · web :3000 · engine = daemon (no port) · synth leader = daemon. Boot orchestrates: build→deploy→init→spawn synth+engine+api+web→print `http://localhost:3000`.

## 9. Build discipline (8 GB machine)
Agents write code; they NEVER run `cargo build/test`, `pnpm install`, `next build`, or dev servers — the orchestrator builds serially. Tests are written to be run later.
