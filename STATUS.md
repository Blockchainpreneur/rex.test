## USER FONDEADO E2E + root-cause "balances mal" (2026-08-04, noche)
- **El user depositó** (0.051 + 0.939 SOL), luego HIZO withdraw 0.939 (21:44, probando el orb) y re-depositó (21:45). El ledger del engine trackeó el round-trip EXACTO (+148.48 −140.85 +140.83 ⇒ cum_net $148.45; clawback del pool HL funcionó). Los "balances mal" eran: (a) Strategy Bal. mostraba $0 (Home no recibía el pool HL), (b) conversión REX atascada.
- **ROOT CAUSE conversión atascada: EXECUTOR SIN SOL (0.0009)** — el RPC acepta cada send y los líderes lo descartan en silencio (last_send_err=None). Horas de pending_convert ciclando. Fondeado 1 SOL desde ops → conversión aterrizó al minuto ($74.226 / 0.4948 SOL, sig 2ge2eVZ…). Fixes de blindaje: send.rs TimedOut ahora WARN con last_send_err; converter window 5→75 slots; **watchdog fee-payer** en main.rs (WARN + evento EXECUTOR_LOW_SOL si <0.05 SOL, cada 5 min). ⚠️ Ops runbook: mantener executor GPNbpJ…w4U2 fondeado.
- **Split §2.4b COMPLETO para el user**: REX $74.23 on-chain + pool USDC $74.23; **el copy HL YA OPERA** (leader 101 copiado, notional $1.89). Copy Solana requiere SUSCRIPCIÓN (allocBySid vacío) — nuevo CTA "Activate copy-trading" en Home cuando funded sin allocations.
- **Contabilidad Home sin double-count**: /hl expone creditedUsd; Strategy Bal = deployed + equity pool; Available = free − backing del pool (clamp 0); Total = vault + PnL HL. API reiniciado, web deployado.

## BRAND logo-green + FIX fondeo dead-end (2026-08-04, tarde)
- **Iteración diseño (directiva user)**: paleta al verde EXACTO del logo REX `#4ecb6a` (accent/positive/aurora/gift; light AA `#15803d`), TODO −10% (type scale, botones, orbs, tabbar, chips), y **desplegable "How it operates"** bajo cada strategy card (Thesis/Entry/Exit/Risk por arquetipo — mapa client-side en LeaderCard.tsx keyed por el prefijo del desc; 5 arquetipos: Momentum/Scalper/Mean reversion/Breakout/Rotation). Gates verdes, deployado.
- **"No puedo fondear" ROOT CAUSE (commit del fix en DepositSheet.tsx)**: en 6,589 requests del user (Ewo6…2GME) JAMÁS hubo un POST — el botón nunca disparó. El sheet leía el balance UNA vez al montar: con 0 SOL devnet (pre-fondeo de ops) → `overMax` deshabilitaba submit con "max 0.000" PARA SIEMPRE (sin re-poll). Fix: (a) poll de balance cada 5s con el sheet abierto, (b) overMax solo bloquea con balance POSITIVO conocido — 0/fallo queda permisivo (preflight = validador final) + hint "no devnet SOL yet", (c) el error muestra la razón real. **Verificado E2E en PROD dos veces** (burner real fondeada desde ops): flujo normal → vault exists/freeSol 0.0917; y escenario exacto del user (0 SOL → sheet abierto → fondeo → auto-desbloqueo a los ≤5s → deposit LANDED). El user tiene 1 SOL devnet listo; sus tabs recargadas.

## DEEP AUDIT rondas 1-4 CLEAN + RESTYLE lenguaje app-madre (2026-08-04)
- **Loop de auditoría adversarial convergió en ronda 4 con CERO findings** (commits `73d64a0` ronda1 24 fixes, `8084d8e` rondas 2-4). Lo grande:
  - **HWM POR LOTE** (`fund/shares.ts`+`fees.ts`): `Lot{shares,hwmNav}[]` / `UnitLot{units,hwmPrice}[]` por usuario — cierra la evasión ilimitada (1M shares bajo un mark alto ya pagan sobre SU entrada: test ATTACK $297M) Y el double-charge del blend. crystallizeLotsA/B merge-at-mark, epoch rollback deep-copy, split 5/30 sobre el total en bigint. `transferUnits toUser` exige precio en cuentas drenadas (mark 0 = 30% de todo) + crédito-antes-de-débito.
  - **Engine**: RPC-error en re-read ⇒ sell desde estimación del mirror (NUNCA se pierde un sell; el programa clampa on-chain); `has_deposit_event` + first-sighting reconstruye depósito inicial `lamports − flow + rex` (un copy-buy rápido pre-pass ya no under-acredita). Binario reiniciado (/tmp/engine-round3.log).
  - **Web**: `useApi` generation-counter + `activeKey` (clausuras stale muertas; 7 tests React adversariales del verificador).
- **Verificación**: 4 auditores ronda1 → 2 verificadores adversariales ronda3 (fuzz bigint 5000 trials, signos flow/rex vs SQL real) → ronda4 CLEAN. Gates: api **155/155**+tsc0, engine 11/11, web 13/13+eslint0+tsc0+**Playwright 19/19**, prod proxy 200.
- **RESTYLE (directiva user, imagen referencia)**: la web ahora usa el lenguaje exacto de la app-madre — escenario oliva-negro con aurora superior, acento chartreuse #c6e94a, **Manrope**, dark default, slabs negros r-24/28, hero "Refer & Earn!" full-bleed con gift chartreuse + pill "Earn Now", balance slab (Total Balance 44px con decimales atenuados, sub-tiles Strategy Bal./Available, pill blanca **Deposit** + orb circular withdraw), tabbar icon+label con item activo en píldora, avatares circulares, badges Active quietos con dot lima. Vision-QA loop local+prod (scratchpad/design/*.png). Deploy prod Ready + tabs Chrome recargadas.
- **PRD v3.2** sync (agente): fee v2 pseudocódigo+vectores, sin-mínimos, sells-never-lost §4.5, first-sighting §5, hardening web §6.8/API §7; PRD-MAINNET tabla reconciliación: HWM per-lot CUMPLIDO. ⚠️ Decisiones abiertas: (a) engine PERF_BPS/REFERRAL_BPS aún env-tunable (API ya no; desync solo rompe availability, el require! on-chain protege) — ¿borrar knob?; (b) PRD-MAINNET §7.8 schema persistencia es escalar, mainnet necesitará tabla de lots.

## PRD-MAINNET + fund core (2026-08-04 — spec user fondeo→HL→withdraw)
- **Spec mainnet completa del user persistida en `PRD-MAINNET.md`** (gana sobre PRD.md para mainnet; resuelve PRD §11.4 = 30% total 25/5). Custodial: HD deposit addrs, cuenta HL unificada, participaciones sobre NAV (§3.1), TWAP REX regla 0.5%/tramo contra pool $27K, CCTP, referidos dual-stream HWM.
- **Núcleo implementado `services/api/src/fund/` @aef12e0** (lógica pura, bigint units): shares.ts (NAV multi-clearinghouse — falta un dex ⇒ throw; emisión snapshot atómico; withdraw §4.1 NUNCA cierra el libro), fees.ts (corriente A NAV-HWM devengo semanal/cobro en withdraw + corriente B HWM EN PRECIO con fee-units en aritmética ENTERA escalada 1e12 — tabla §7.4 EXACTA: 114,600/0/88,540 tokens), referrals.ts (binding ACTIVE-only inmutable + anti-abuso §7.7), twap.ts (0.5% reserva, ±30/±15 anti-sandwich, cap 2%, cascada withdraw units→tesorería→mercado), deposits.ts (§2.2 FSM + idempotencia tx_sig + buffer <5 USDC + WithdrawQueue lock global), mirror.ts (posición objetivo, piso $10, factor_exposicion). **34 tests nuevos, api 143/143, tsc 0** (fixed 8 errores strict pre-existentes en leaders.ts/hl.test.ts).
- Integraciones live (Jupiter v6/CCTP/HL API/HD wallet) = M6, detrás de NETWORK=mainnet+MAINNET_CONFIRM=1. Blockers user-only: legal (§6.2), liquidez ≥$500K o cap dinámico, KMS master seed, seed tesorería.

## USER WALLET TESTING + tiny chips + vacuous sells (2026-08-04, sesión live-test)
- **User Phantom = Ewo6ZHf6…2GME fondeada con 1 SOL devnet desde ops** (su balance devnet era 0 — root cause de "no puedo fondear"; su SOL mainnet intacto). Vault aún exists:false — pendiente su primer depósito. Identificada vía 2,020 polls GET /vault en api-run13.log.
- **DepositSheet**: chips 1/5/10 → **0.1/0.5/1/Max + input custom libre** (testid deposit-custom; sentinel E2E deposit-chip-1). QR del referral link YA existía (qrcode npm, 220px, ReferralsSheet). Playwright 19/19, deploy prod READY — **alias app.rex.fun ACTIVO** (el CNAME GoDaddy ya resolvió).
- **FIX engine (route.rs/exec.rs @bfce040)**: `chain.position → Ok(None)` es AUTORITATIVO (nada held) — antes caía al mirror stale y error-loopeaba ("no position for sell" / "apply_sell qty>0"). Ahora: venta vacua `Build::NothingHeld` (evento SELL_NOTHING_HELD, NO es sell skipped — vender 0 es 0), ceroa el ghost row del mirror, y clamp del sell al qty real del chain; mirror-fallback SOLO en Err RPC. Engine 11/11.
- ⚠️ `next build` con dev server vivo en :3000 CLOBBEREA `.next` → 18/19 Playwright fallan fantasma; restart dev server = fix (mismo footgun que expert).

## SIN MÍNIMOS DE FONDEO (2026-08-04, directiva user — tester wallets chicas)
- min allocation 0.25 → **0.001 SOL** (programa+shared+UI; negative gate prueba bajo el floor nuevo); min reserve 0.05 → **0.01 SOL**; dust floor del engine env-tunable `DUST_FLOOR_LAMPORTS` (devnet .env.local=1000000 = 0.001 SOL). Programa devnet UPGRADED (sig 3SnF4wf…).
- **FIX raíz (reconcile)**: primer avistamiento de un vault nuevo NO acreditaba el depósito inicial a cum_net_usd ⇒ el primer depósito de todo usuario nuevo se perdía del split §2.4b. Ahora acredita el balance completo una vez (guard cum_net_usd==0 evita doble conteo tras kv wipe).
- **E2E tiny wallet REAL** (.keys/scenario_user_tiny.json, DaXqRCtK…): 0.1 SOL fondeada → deposit 0.06 (sig 67e5L2Y…) → subscribe 0.03 sid=2 (sig 4KBCMyU…, imposible bajo el mínimo viejo) → crédito inicial $9.26 → REX $3.26 on-chain (free-balance-limited, correcto §2.4; retry automático) → HL pool $4.63 = 50% exacto. Leader Breakout estaba SIN SOL (0.0018, buy-skip low-sol; devnet-ops no pudo re-fondear con ops seco) → re-fondeado 0.45 desde ops.
- vectors.rs T2 actualizado a fee v2 (seguía en 20/5 — el FAILED 3/2 previo era este binario, no engine).

## AUDIT 100/100 (2026-08-04) — fee v2 30% + programa UPGRADED + matriz 8/8 RE-GREEN
- **Fee §1.1 v2 (directiva user)**: TOTAL 3000 bps sobre taxable; referidos = 2500 collector + 500 referrer (el referral sale DEL total, no encima). Cambiado en lockstep: programa fee.rs (PERF_BPS=3_000 + collector_bps condicional), engine fee.rs + config (env PERF_BPS default 3000, .env.local actualizado), shared feeMath/constants, invariantes prop_fees (floor taxable≥4), S4 vectors. Suites: invariantes litesvm 3/3 (incl. referred E2E lamport-exact) + prop 12, engine 11/11, api 101, web 13.
- **Programa devnet UPGRADED** al fee v2: sig 5unCWNmdXcA4raRcs7EhBeUpPCQdwkC8rV4kAhFJpSqBssvyFc9tbU1rUiiPG1fyh8fBnz48BfLWALUF8vawqL1X (ops=authority; SOL vía faucet web CDP — 2×5 SOL/8h GitHub-unlocked; buffer rent se devuelve).
- **Matriz 8/8 GREEN post-cambios** (S1 S2 S4 S6 S7 S9 S10 S13). FIX raíz en S7: exit_watch_pass ahora dimensiona bulk-exits desde CHAIN all_positions (verdad §5) y repara/ceroa el mirror sqlite stale en el paso (reconcile.rs) — un mirror stale-alto abortaba el exit con fee::apply_sell qty>pos.
- **§2.4b VERIFICADO EN VIVO**: depósitos de escenarios ⇒ conversiones REX on-chain ratio EXACTO 0.500 (rex_conversions sigs 3EiaFCbXb…/34zKn3Ey…) + pool HL acreditado $3.996 = 50% restante. hl_positions vacío = leaders sin fills nuevos desde el cursor (5-68h idle); núcleo copy probado por 15 vitest.

## Funding split v2 + HL copy pool (2026-08-03 — PRD §2.4b)
- Engine converter: 50% de cum_net_usd → REX (REX_SPLIT_BPS=5000 default; ya no hay umbral $750). cargo test 11/11.
- API `src/hl/engine.ts`: pool USDC (50% restante) + copy engine paper sobre fills LIVE de los 5 leaders con saldo compartido (reduces siempre, increases margin-gated, spot skip, cursor sin replay). Loop 20s (HL_MIRROR=0 apaga). GET /hl/:owner agregados-only + redaction guard. Canary vivo: owner 'hltest-canary' ($1000 → $500 pool) para observar copies reales.
- UI: DepositSheet línea = REX_SPLIT_LINE verbatim; WalletTab card "Strategy pool · USDC".

## Deploy (2026-07-30 — topología actual)
- **https://rex.fun** (+www) → landing ORIGINAL de Rex (deployment `rex-income-3d0f8ghfv`, alias directo; el plan free no permite rollback profundo, se usó `vercel alias set`). La app NO está en el dominio.
- **https://rexfun-app.vercel.app** → la app de autotrading COMPLETA (proyecto Vercel `rexfun-app`, rootDirectory=apps/web), en dominio vercel hasta que el user la apruebe. Env NEXT_PUBLIC_{API,WS}_URL → túnel cloudflared (relanzado con `--no-autoupdate`: el auto-update de cloudflared mató el túnel anterior el 28-jul). API local CORS: WEB_ORIGINS incluye https://rexfun-app.vercel.app.
- Túnel AUTO-CURADO (2026-08-01): `tools/ops/tunnel-watchdog.sh` corre en background (relanzar tras reboot: `nohup tools/ops/tunnel-watchdog.sh &`), health-checkea cada 30s, relanza el túnel muerto y publica la URL nueva en el beacon gist `4c4c3bd72135e51918429ba0e41eb715` (cuenta Blockchainpreneur). El web resuelve la URL del API en RUNTIME desde el beacon (apps/web/lib/api.ts) con retry-on-failure ⇒ una muerte de túnel se cura en <60s SIN redeploy. Los env NEXT_PUBLIC_{API,WS}_URL son solo el default de primer intento. Log del watchdog: /tmp/tunnel-watchdog.log.
- Para promover la app a rex.fun tras aprobación: `vercel alias set <deployment-de-rexfun-app> rex.fun`.

Milestone: M1 GATE GREEN E2E (2026-07-26). Full devnet stack LIVE + **scenario matrix 8/8** (S1 S2 S4 S6 S7 S9 S10 S13) + Playwright 16/16 + invariants 23/23+I8 + engine 11/11 + api vitest 85/85 + web vitest 13/13. anchor build GREEN (anchor-lang 1.1.2 port: CpiContext takes program_id Pubkey, pubkey! at solana_program::pubkey::pubkey, SWAP_IX_DISCRIMINATOR precomputed, Context<'info,T> single lifetime). Stack: engine (target/debug/engine), api :4100, web :3000, leader loop (`LEADER_ONLY=Breakout`). Manual Phantom test: fund from ops (`solana transfer <PHANTOM> 0.55 -k .keys/ops_dev.json -u devnet --allow-unfunded-recipient`), then http://localhost:3000 → deposit ≥0.5 → subscribe Breakout (alloc ≥0.45) → copies land ≤40 s.

## Deploy rex.fun (2026-07-27; landing-only desde 2026-07-30)
rex.fun corre en MODO LANDING-ONLY: `NEXT_PUBLIC_LANDING_ONLY=1` (Vercel prod env) oculta todo acceso a la app (connect → "Launching soon"). Para reactivar la app completa en el dominio: `vercel env rm NEXT_PUBLIC_LANDING_ONLY production` + redeploy.

### (histórico) Web LIVE at https://rex.fun — Vercel project `rex-income` (scope luis-57bf63a5, owns the domain), rootDirectory=apps/web, framework nextjs, remote build. NEXT_PUBLIC_API_URL/WS_URL point at a cloudflared quick tunnel to the LOCAL devnet API (:4100). API CORS via WEB_ORIGINS env (includes https://rex.fun). FRAGILITY (by design of the devnet stack): the tunnel URL is ephemeral — if the Mac/tunnel/API die, rex.fun renders but shows no data; on tunnel restart the URL changes ⇒ update NEXT_PUBLIC_{API,WS}_URL (vercel env) + redeploy (`vercel deploy --prod --scope luis-57bf63a5` from repo root). Redeploy bakes env at build time. AUDIT (2026-07-27): deployed bundle carries only public-by-design NEXT_PUBLIC values (0 secret matches); tunnel exposes the unauthenticated devnet API publicly — read-only aggregates + unsigned tx building, no signing/secrets server-side; abuse ceiling = devnet spam (accepted; engine takes no API input). www.rex.fun also 200.

## Devnet guard-window engineering (2026-07-26 — REQUIRED READING before re-running scenarios)
The §4.3/§4.4 guard chain only admits copies inside a narrow window; the devnet env is TUNED to it:
- Chase guard reduces to **(leader_in + copy_in) ≤ 3% × pool_sol** (copy quotes on the post-leader pool; own impact included). Copy = leader_in × alloc/leader_equity, dust floor 0.02 SOL, impact cap 2% of pool.
- Tuning: leader notional **0.021–0.023** (leader.ts), Breakout equity pinned **≈0.45 pure SOL** (inventory dumped; traps shrunk to 0.002–0.006 so they don't bleed equity), SYN3/SYN5 pools **≈1.9 SOL**, scenario alloc 0.55/0.50. Equity tolerance ≈ [0.37, 0.55]. Leader loop MUST run with `LEADER_ONLY=Breakout` — idle leaders sell one-directionally and drain pool SOL below the window.
- Scenarios use PERSISTENT users (`.keys/scenario_user_<label>.json`, 0600) + `ensureFreshVault` (reset stale sub → adaptive deposit). Throwaway users orphan on-chain subscriptions that split the impact budget forever — 8 orphan vaults on sid 1/3 hold ~3.5 devnet SOL (unrecoverable by design: withdraw is owner-only). **sid=2 is the only clean sid — keep scenarios on it.**
- KNOWN WART (program, backlog): `apply_sell` basis truncation (qty×wac/SCALE floors) leaves a few-lamport `deployed` residue after a full unwind (observed: 67 lamports). Scenario checks treat deployed ≤1000 as flat / >10M as a real copy. Root fix = derive dep_red exactly on full-close; needs program redeploy (~3 SOL buffer rent) — deferred.
- SOL budget: faucet.solana.com via user Chrome CDP (GitHub OAuth), 2×5 SOL per 8h window; next window ~03:45 UTC Jul 27. ops_dev holds the tester float.
- MAINTENANCE RUNBOOK: matrix runs float deposits from ops and park SOL in the persistent scenario vaults; when ops runs low (S2/S6 fail with "Transfer: insufficient lamports"), run `tsx tools/synth/src/devnet-ops.ts all` (reclaim scenario vaults → ops via owner-signed withdraws + re-pin sid=2 leader/pools), then re-run the matrix.

## Audit findings applied (2026-07-26, pre-resume)
- convert_excess_to_rex + close_position: engine ix builders reconciled to the program's account orders (program side is constraint-validated; engine edited, rustfmt-parse clean, cargo check queued on resume).

## Toolchain deviations (documented, engineering-forced)
- Anchor: PRD pins 0.30 / Rust ≥1.79. anchor-cli 0.30.1 does NOT compile under rustc 1.97 (E0282 in `time` crate). Using latest anchor-cli + matching anchor-lang. Behavior spec unchanged.
- Machine: M2 8GB / limited disk — builds run serialized, never parallel.
- Devnet faucet is rate-limited: pool depths scale via `POOL_DEPTH_SOL` env (default fits faucet yield; §10.2 depths of 10–100 SOL unreachable on faucet — ratios preserved).
- `FullSizeRender.jpeg` not present on this machine; UI built to §6.0 token spec (the textual encoding of that reference). Pixel-match gate deferred until the image exists.
- Supabase: no credentials in devnet zero-input boot → storage layer defaults to local SQLite with identical schema; `SUPABASE_URL` present switches driver. (§0.1 executability contract requires a scripted default for every external input.)

## apps/web (written, not yet installed/run — orchestrator builds serially)
- COMPLETE per PRD §6 + INTERFACES §6: app/ (layout, page, manifest, /r/[code] cookie route), lib/ (api, useApi, ws, tx, share, store, format), 17 components (AppShell, Home, StrategyCard/Sheet, StrategiesTab, ActivityTab, WalletTab, Deposit/Withdraw/Referrals sheets, Onboarding, ShareModal, ClaimBar, TabBar, Sheet, Landing, ui, Providers), 2 vitest suites (fee-copy §1.4 source-scan, share-once §6.5 gate), 6 Playwright specs (onboarding, privacy-mask, claim, pause-copy A5, daily-image once-only, referral bind) + e2e/helpers.ts API mocks.
- Units per API decision: `*Sol` = SOL floats; `allocBySid/deployedBySid/lossCarryBySid` = lamports ints; `totalBalanceLamports` lamports.
- Deviations built-to (coordinator-resolved): POST /referrals/bind consumed non-fatally; fidelity renders "—" + client-side median matchedMs; card toggle-off ⇒ `unsubscribe` with A5 copy; entry→exit rendered as timestamps; devnet SOL price fixed 150 (mainnet: Jupiter lite 10 s).
- e2e specs run UI-level against `pnpm dev` + route mocks; full-flow (signatures landing) is the S1–S14 devnet matrix. UnsafeBurner adapter enabled devnet-only for Playwright connects.
- Pending orchestrator: `pnpm install`, `pnpm -C apps/web test`, `next build`, pixel pass vs FullSizeRender.jpeg (image still absent).

## services/engine (written, NOT compiled — orchestrator builds serially, per §9 discipline)
- Full Rust/tokio daemon per PRD §4/§5: `types/config/fee/accounts/rpc` (foundation) +
  `db` (sqlite writer, INTERFACES §5 schema) · `ix` (execute_copy per frozen §2 order;
  test_amm swap cpi_data+metas per §3) · `chain` (GPA snapshots, pool/equity caches) ·
  `blocklist` (§9: T22 hook/fee/delegate TLV scan, freeze auth, MIN_POOL_SOL floor, 30s age) ·
  `detect` (logsSubscribe per leader + HashSet+sqlite dedup; yellowstone = mainnet-feature stub) ·
  `extract` (§4.2 balance-diff only, all traps) · `fanout` (§4.3 sizing/impact-scale/sha256
  fairness) · `route` (§4.4 same-pool quote, chase guard, expected-fee derivation, CU sim×1.2,
  p75 priority fee; Jupiter = mainnet stub) · `send` (§4.5/4.6 skipPreflight+rebroadcast 200ms,
  3-slot → rebuild CU×2 → 5-slot MISSED; blockhash cache 400ms; staked sender = mainnet stub) ·
  `exec` (biased-select sell preemption; settle from tx meta deltas; honeypot probe → TRAPPED
  retry 5s×10min; completed_trades at close ONLY, derived from the fills cycle) ·
  `converter` (§2.4/§4.7, 30s pass ⇒ ≤60s SLO, free-balance-only) · `reconcile` (§5 60s
  divergence sweep + deposit/withdraw residual detection + orphan-ATA repair + referral asserts +
  A5 resume sweep; 5s exit watcher for A4 ≤5s bulk exits) · `signal` (§4.9 interface stub) · `main`.
- CONTRACT DECISIONS applied (coordinator 2026-07-26): every `vault` column in fills/
  completed_trades/subscriptions/positions_mirror/rex_conversions = vault OWNER base58 (not PDA);
  `completed_trades.matched_ms` = measured latency of the EXIT fill.
- ⚠ CONTRACT EXTENSIONS (M1 program must adopt, or engine changes in lockstep — same class as
  the api anchorIx.ts note below): account orders for `convert_excess_to_rex`
  (config, vault, executor(s), rex_mint, vault_rex_ata, amm, token, ata, system + swap remaining)
  and `close_position` (vault, subscription, position, executor(s)) — defined in
  `services/engine/src/ix.rs`. `referral` Option account = program id when None.
  DB gains one engine-PRIVATE table `engine_kv` (crash-safe cursors; server-only, never exposed).
- Cargo.toml: added `solana-account-decoder = "4"`. Build/test pending on orchestrator
  (`cargo test -p engine`; unit tests included in fee/accounts/db/ix/route/blocklist).

## programs + tests/invariants (written, NOT compiled — orchestrator builds serially)
- `programs/rexfun_vault` (state/fee/whitelist/errors/lib) + `programs/test_amm` + `tests/invariants`
  (vectors §1.2 lamport-exact · proptest I1–I4 100k cases · litesvm lifecycle + negative/red-team ·
  I8 dual-flavor via `cargo test -p invariants` / `--no-default-features`). litesvm tests load
  target/deploy/*.so ⇒ `anchor build` first.
- Owner-ix account orders adopted VERBATIM from services/api/src/anchorIx.ts (incl. withdraw
  remaining-accounts = active sub PDAs for A12 pro-rata shrink, consumed on-chain). execute_copy
  per INTERFACES §2. Admin ixs per tools/synth/src/lib.ts. NO conflicts found between anchorIx.ts
  and INTERFACES.md (anchorIx only extends unpinned orders).
- ⚠ ENGINEERING DEVIATION (spec-forced): INTERFACES §3 "SOL legs = system transfers user↔pool"
  is impossible when user = vault PDA (system transfer from a data-carrying account is illegal).
  Buy legs are PREPAID: rexfun_vault moves lamports vault→pool pre-CPI (devnet/test_amm only,
  pool = remaining_accounts[2], ownership-checked); test_amm verifies prepaid amount when user
  is not system-owned. Sell legs unchanged (pool pays via direct arithmetic).
- ⚠ CONTRACT EXTENSION: `convert_excess_to_rex` account order is DEFINED in the program
  (executor, config, vault, rex_mint, vault_rex_ata init_if_needed, pool, pool_ata, amm_program,
  token, ata, system) — engine M2 must compose exactly this.
- `owner_swap_rex_to_sol`/`convert_excess_to_rex` compose the test_amm swap ABI directly;
  non-test_amm venues return RouteUnimplemented until M6 (PRD §11.3 devnet quarantine).
- §3.3.7 mint-blocklist is engine-side only (no blocklist account exists in INTERFACES §1);
  Strategy.current_aum not updated at subscribe (anchorIx pins strategy read-only) — admin/engine
  maintain it via set_strategy.
- Version pins in tests/invariants/Cargo.toml (litesvm/spl-token/solana-sdk) are best-effort;
  orchestrator adjusts to the installed toolchain at first build.

## services/api (written, not yet installed/run — orchestrator builds serially)
- Full Fastify service per INTERFACES §6 + tests (s9/prepare/referrals). `pnpm install` + `pnpm -C services/api test` pending on orchestrator.
- ⚠ CONTRACT EXTENSION: INTERFACES §2 pins account order only for `execute_copy`. Owner-ix account orders (init_vault, deposit, withdraw, subscribe, set_allocation, unsubscribe, claim_referral, owner_swap_rex_to_sol) are DEFINED in `services/api/src/anchorIx.ts` — the M1 program MUST adopt these orders or anchorIx.ts must change in lockstep.
- withdraw ix appends active-subscription PDAs as remaining accounts (A12 pro-rata shrink needs them on-chain).
- Units: `*Sol` response fields are SOL floats; `allocBySid/deployedBySid/lossCarryBySid` are lamports integers; `totalBalanceLamports` lamports (INTERFACES §6 doesn't pin units — flagged).
- `completed_trades.vault` / `subscriptions.vault` matched against BOTH owner and vault PDA (engine writer should standardize; API tolerates either).

## tools/synth (written, not yet installed/run — orchestrator builds serially)
- boot.ts (idempotent zero-input devnet bootstrap), leader.ts (buy 55 / sell 30 / trap 15 loop), run-all.ts (spawns leader+engine+api+web), lib.ts, anchorIx.ts (IDL-less Anchor ix builder), package.json, tsconfig. `pnpm install` + `pnpm -C tools/synth typecheck` pending on orchestrator.
- ⚠ CONTRACT EXTENSION (mirrors the API one): admin-ix account orders (init_config, register_strategy, register_executor) are DEFINED in `tools/synth/src/lib.ts` (signer, PDAs, system_program) — the M1 program MUST adopt them or lib.ts changes in lockstep. Owner ix are NOT built by synth; the API's anchorIx.ts owns those orders.
- Budget reality (ops_dev holds ~10 devnet SOL): defaults deviate from the INTERFACES §4 example — `POOL_DEPTH_SOL=0.5` (not 2), `STRATEGY_SOL=0.8`, new `OPS_BUFFER_SOL=1` keeps ≥1 SOL in ops for the human tester's Phantom (hard funding gate = actual needs, soft gate = buffer). Every synth pool depth is floored at 1.2×`MIN_POOL_SOL` so no seeded pool lands on the engine blocklist.
