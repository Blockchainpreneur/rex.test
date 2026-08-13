# REX — Mainnet Go-Live Runbook (staged, real-money)

> Purpose: take the REX custodial fund from "audited code" to a **real-world mainnet test**,
> staging exposure from zero-risk → dust → scaled. Every step is labelled **[YOU]** (needs your
> credentials/money/clicks) or **[CODE]** (already done or an engine change I own). Nothing here
> asks you to paste a secret to me — keys stay on your box.
>
> Source of truth for the code state: the 3-track certification audit (2026-08-06) + `STATUS.md`.
> This runbook is the *execution* companion; `STATUS.md` is the *state* record.

---

## 0. The one thing to understand before you spend a dollar

There are **two independent paths**, and they are NOT equally ready:

| Path | What it exercises | Readiness | Real-money safe today? |
|------|-------------------|-----------|------------------------|
| **REX-only** (`FUND_REX_ONLY=1`) | deposit SOL → 100% auto-buys $REX → exact balance → withdraw all as $REX to Phantom | ✅ audited + already run at $11 | **Yes** — Stage 1 below |
| **Full trade path** (`FUND_CCTP_READY=1`) | + 50% USDC → CCTP burn → Arbitrum → Hyperliquid copy-trade → trading withdraw | ⚠️ wired, **never executed on mainnet** | **No** — gated on Stage 2 cert + code hardening |

**Two CRITICAL blockers stand between you and a safe full-path test** (both from the audit):

- **C1 — CCTP burn account lists are uncertified.** The Solana `deposit_for_burn` 18-account list
  and the EVM calldata were hand-assembled and have **never been asserted against the live CCTP
  program**. A single wrong account **irreversibly burns USDC**. Code headers themselves flag this
  as a hard precondition (`cctpSolana.ts:7-11`, `cctpEvm.ts:5-8`). → **Stage 2 closes this.**
- **C2 — trade-leg is not crash-safe.** The pipeline persists each FSM state *after* the on-chain
  send, and there is no recovery scan for stuck bridge states → a crash mid-bridge either strands
  funds or (on manual re-drive) re-sends a swap/burn/deposit. → **code hardening (my track) closes
  this before Stage 3.**

Everything else (guards, secret hygiene, I8 test_amm exclusion, owner-only withdraw, REX delivery)
the audit found **solid**.

---

## Stage 1 — REX-only mainnet test  ✅ ready now (do this first)

Proves the custodial core end-to-end with **zero bridge risk**: real SOL in → real $REX bought on
PumpSwap → exact balance shown → withdraw everything back to Phantom as $REX. Budget: ~$20–40.

> ### ⚡ AS OF 2026-08-06 — live audit results (what's done vs what only YOU can do)
> **DONE (automated, verified):** custodial **surface is live on app.rex.fun** (FUND_MODE deployed,
> tsc0 + PW fund 6/6 + smoke 6/6; connecting Phantom no longer shows "Connection lost"; real HD deposit
> addresses derive). API serves `/fund/*` with **money-loops OFF**.
> **Real mainnet $REX mint (verified on-chain):** `CmQJNJ185pjzQoebPbcqZu1kTykHxJbn4gER1Af7pump`
> (Token-2022, 6 dec, ~1B fixed supply). `.env.local` currently points at the **devnet** mint `B1Q7…` —
> the arm script swaps it to the real one automatically.
> **The 3 irreducibly-YOURS blockers (real capital / accounts I cannot provide):**
> | Wallet | Address | Needs | Now |
> |---|---|---|---|
> | `sol_ops` | `6Vj6EdGnFHNLJasALRVFQouNXtAkXWvmhNx8HtvA2pfm` | ~0.1–0.3 SOL (tx fees) | **0 SOL** |
> | `rex_vault` | `6KNzK4HDHWoENiGMfhnpV8SCbswwSRMqwkRebyMYDK4x` | ~0.1 SOL (fees) + holds bought $REX | **0 SOL** |
> | `arb_ops` (only `--full`) | `0x283a8b8D1e7B9c6B268B872b0b46602844DCeF70` | ~0.003–0.01 ETH on Arbitrum (CCTP/HL gas) | **0 ETH** |
> | `hl_agent` (only `--full`) | `0x13745824e574A1b9eD24FB6b68F3afA4CF5bFda8` | approved as agent on Hyperliquid mainnet | manual |
>
> Plus: **one dedicated mainnet Solana RPC URL** (public throttles). Then arm is **one fail-safe command**
> (refuses if any wallet is still empty — never arms into a broken state):
> ```bash
> tools/ops/arm-mainnet.sh --rpc "https://<your-mainnet-rpc>"            # REX-only (Stage 1)
> tools/ops/arm-mainnet.sh --rpc "https://…" --full                     # full trade-path (CCTP→Arb→HL)
> ```
> It writes the correct env (`RPC_HTTP_URL`, real `REX_MINT`, `NETWORK=mainnet`, `MAINNET_CONFIRM=1`),
> restarts the API, and verifies the operator armed + smoke passes. Rollback: restore `.env.local.bak.*`.

### 1.1 Prerequisites **[YOU]**
- [ ] A **dedicated mainnet Solana RPC** (Helius / Triton / QuickNode paid tier). The public
      `api.mainnet-beta.solana.com` throttles and was the direct cause of the "max fondeo 0" / REX-USD-0
      symptoms. You need one URL.
- [ ] The 5 key files present on the API box under `.keys/mainnet/` (already provisioned per audit):
      `master_seed.json`, `rex_vault.json`, `sol_ops.json`, `arb_ops.json`, `hl_agent.json` (all `0600`).
      For REX-only, **`rex_vault` must hold enough SOL** to seat the REX buys + fees. `sol_ops`/`arb`/`hl`
      are unused in this stage.
- [ ] A Phantom wallet with a little mainnet SOL (your <$150 test wallet).

### 1.2 API + engine env (server-side `.env.local`) **[YOU]**
```bash
NETWORK=mainnet
MAINNET_CONFIRM=1
FUND_REX_ONLY=1            # 100% → REX; provably bypasses ALL CCTP/HL code (operator.ts:416)
# DO NOT set FUND_CCTP_READY in this stage — leaving it unset keeps the trade leg + copy loop dead
MAINNET_RPC_URL=<your dedicated mainnet Solana RPC>
REX_MINT=<REX token-2022 mint>
REX_POOL_ADDRESS=<PumpSwap REX/SOL pool>          # or rely on the hardcoded default if correct
FUND_DEPOSIT_CAP_USD=50    # keep the cap tiny for the test
```

### 1.3 Web build env (Vercel project `rexfun-app`, then redeploy) **[YOU]**
```bash
NEXT_PUBLIC_FUND_MODE=1                 # custodial UI + forces mainnet everywhere
NEXT_PUBLIC_NETWORK=mainnet
NEXT_PUBLIC_RPC_HTTP_URL=<your dedicated mainnet Solana RPC>
NEXT_PUBLIC_API_URL=<your API URL / leave for beacon>
# ensure NEXT_PUBLIC_LANDING_ONLY is UNSET on this deployment
```
These are **build-time** — you must redeploy for them to take effect.

### 1.4 Bring it up **[YOU]**
```bash
# from repo root, with .env.local loaded
cargo build -p engine --release --no-default-features   # mainnet build: I8 makes test_amm physically absent
# start engine (release), then the API :4100, then the cloudflared tunnel + beacon update
```
Verify the operator armed correctly — the boot log must say money loops are **armed** (not
"NETWORK/MAINNET_CONFIRM gate closed", `operator.ts:730`) and must **not** mention CCTP.

### 1.5 Execute + verify **[YOU]**
1. Open the app, connect Phantom. The FundPanel must show your **deposit address** (per-user HD).
   If you see the red `fund-wrong-network` banner, the web build isn't mainnet — fix 1.3 and redeploy.
2. Send a small amount of SOL (e.g. 0.1) to that address.
3. **Within ~30s** (deposit poll) the pipeline should: sweep → buy REX → show a **non-zero $REX
   balance** with the **exact token quantity** and a USD estimate. Trading = $0 (expected; REX-only).
4. **Verification checks:**
   - [ ] `$REX` balance token quantity matches what a block explorer shows landing in the custodial path.
   - [ ] No combined Trading+REX total anywhere (Home hero shows Trading only; $REX separate).
   - [ ] Deposit pipeline row reaches `$REX secured`.
5. Hit **Withdraw all — paid in $REX**. Verify $REX arrives in your Phantom wallet, exact amount,
   one payout. Pipeline reaches `Paid in $REX`.

**Stage 1 pass = the custodial core is real-world-proven.** This alone may be all you need to
"test it in the real world" safely. Only proceed to the full path if you specifically want the
Hyperliquid copy-trading leg live.

---

## Stage 2 — CCTP account-list certification (devnet)  ⚠️ gates the full path — closes C1

You cannot safely burn real USDC until the burn instruction's accounts are proven correct against
the **live CCTP program**. This is done on **devnet** (Circle runs CCTP on Solana devnet + Arbitrum
Sepolia), where a mistake costs test dollars, not real ones.

### 2.1 What I delivered **[CODE — done]**
- **`services/api/test/cctpcert.test.ts`** — a two-tier certification harness:
  - **Static guards (run in CI now):** lock the `deposit_for_burn` (18) and `receive_message` (20)
    account counts, order, program ids, signer/writable flags and encoding, and prove every CCTP
    address is env-overridable so the SAME code can be pointed at devnet. A future edit that reshapes
    the irreversible burn now fails the build.
  - **Live devnet round-trip (armed by env):** burns real devnet USDC and waits for Circle's
    attestation — if any account is wrong the burn tx **fails** (funds untouched), so a green run
    certifies the list end-to-end.
- CCTP program ids / USDC mints are now env-overridable: `FUND_CCTP_SOL_TMM`, `FUND_CCTP_SOL_MT`,
  `FUND_CCTP_ARB_TMM`, `FUND_CCTP_ARB_MT`, `FUND_USDC_SOL_MINT`, `FUND_USDC_ARB`, plus
  `FUND_IRIS_URL` (sandbox). Defaults are the verified mainnet values; **you supply the devnet values
  from Circle's docs** (they are never guessed in code).

### 2.2 What you run **[YOU]**
- [ ] Get the **devnet** CCTP program ids + devnet USDC mint from Circle's docs (developers.circle.com).
- [ ] Fund a devnet `sol_ops` keypair with devnet USDC (Circle faucet) + devnet SOL for fees.
- [ ] Run the live cert:
```bash
cd services/api
RUN_CCTP_CERT=1 \
FUND_CERT_RPC=<devnet Solana RPC> \
FUND_CERT_SOLOPS_PATH=<path to the funded devnet keypair .json> \
FUND_CERT_ARB_RECIPIENT=<0x your Arb-Sepolia recipient> \
FUND_CCTP_SOL_TMM=<devnet TokenMessengerMinter> FUND_CCTP_SOL_MT=<devnet MessageTransmitter> \
FUND_USDC_SOL_MINT=<devnet USDC mint> FUND_IRIS_URL=https://iris-api-sandbox.circle.com \
./node_modules/.bin/vitest run test/cctpcert.test.ts
```
- [ ] **Green (burn confirmed + attestation returned) = C1 certified.** Red = the account list is
      wrong and would have burned real funds on mainnet — do NOT proceed to Stage 3.

**Do not skip this.** It is the single highest-value safety gate for the full path.

---

## Stage 3 — Full-path dust mainnet test  (after Stage 2 green + code hardening)

### 3.1 Code hardening I must land first **[CODE]** (tracked, in progress)
- **C2** — make `runTradeLeg` resume-aware (skip completed steps by `row.tradeLeg`; persist the
  bridged USDC amount) + add a boot recovery scan for stuck trade states. → no double-send / no strand.
- **H3** — `reducePositions` must **await fills** (poll NAV settle) before `bridgeBack`, or a withdraw
  can bridge more than realized (solvency under-run). Every trading withdraw hits this.
- **H4** — replace the `withdraw3` `as unknown as` cast with the typed SDK surface + a shape guard.
- **H5** — release the account mutex across the ~15-min bridge so deposits/epochs don't stall.
- **M8/M9** — Arbitrum `arb_ops` **gas preflight** before mint/deposit; **env overrides** for the
  currently-hardcoded Iris / Arbitrum RPC / HL endpoints so you can point them at private RPCs.

### 3.2 Prerequisites **[YOU]**
- [ ] Everything from Stage 1, **plus**:
- [ ] `arb_ops` (= your HL master account) funded with **ETH for Arbitrum gas**.
- [ ] Hyperliquid account created for `arb_ops`; **`hl_agent` approved as an agent/API wallet** in the
      HL UI (manual, not code-enforceable).
- [ ] `REX_CCTP_FEE_RECIPIENT` resolved — the Solana USDC ATA of the CCTP TokenMessenger `fee_recipient`
      (I'll provide a derivation helper; you set the env). The **return leg refuses to run without it**
      (`operator.ts:584`).
- [ ] A dedicated Arbitrum RPC (once M9 lands) — the public `arb1.arbitrum.io/rpc` will throttle.

### 3.3 Env delta from Stage 1 **[YOU]**
```bash
# remove FUND_REX_ONLY (or set to 0) so deposits split 50/50
FUND_CCTP_READY=1                        # ARMS the CCTP/HL trade leg + copy loop
REX_HL_ACCOUNT=<0x your HL master = arb_ops address>
REX_CCTP_FEE_RECIPIENT=<derived Solana USDC ATA>
FUND_COPY_EXPOSURE=<leave default 1 for first test>
```

### 3.4 Execute — one dust deposit, watched **[YOU]**
1. Deposit the **smallest amount that clears the mins** (HL ≥ $10/order, Bridge2 ≥ $5 → deposit ≈
   $30–40 of SOL so the 50% trade half ≥ $15–20). Below that the copy engine places nothing.
2. Watch the deposit FSM advance through: `SWAPPING_USDC → BRIDGING_CCTP → ARB_RECEIVED →
   HL_DEPOSIT_SENT → HL_CREDITED → Live`. Each transition is real; do not walk away.
3. **Verify at each stop** (block explorer + HL UI): USDC burned on Solana = expected; minted on
   Arbitrum; landed on HL; HL equity reflects the credit; a copy order appears when a leader trades.
4. Then test the **trading withdraw**: reduce HL → bridge back → convert to $REX → arrives in Phantom.
   Confirm the amount reconciles (no under/over-run — this is what H3 protects).

### 3.5 If anything stalls
- A leg parks in **ALERT** after 5 retries by design — it does **not** silently lose funds, it stops.
  Check the `rex_recover:` / `wd_recover:` KV entries for manual reconciliation pointers.
- Kill-switches: unset `FUND_CCTP_READY` (stops new trade legs) / set `FUND_REX_ONLY=1` (100% REX).
  `AURA`-level: none needed. Program-level: `Config.paused` blocks buys (never sells).

---

## Stage 4 — Scale & monitor (only after Stage 3 clean, repeatedly)

- Raise `FUND_DEPOSIT_CAP_USD` gradually; watch `arb_ops` ETH gas and `rex_vault`/`sol_ops` SOL/USDC
  solvency (M6 reconciliation is documented-but-unwired — monitor manually until it lands).
- Promote the domain only when you're satisfied: `vercel alias set <rexfun-app deployment> rex.fun`
  (this replaces the landing-only site — reversible by re-aliasing).

---

## Appendix A — Full mainnet env var reference (from the audit)

**Arm gates (all required for full path):** `NETWORK=mainnet`, `MAINNET_CONFIRM=1`, `FUND_CCTP_READY=1`.
**REX-only:** the first two + `FUND_REX_ONLY=1`, and leave `FUND_CCTP_READY` unset.

| Var | Where | For | Notes |
|-----|-------|-----|-------|
| `MAINNET_RPC_URL` | API | Solana RPC (fund operator) | **use a dedicated paid RPC**; public throttles |
| `REX_MINT` / `REX_POOL_ADDRESS` | API/ENG | REX venue | pool has hardcoded default |
| `REX_HL_ACCOUNT` | API | HL master (0x) | full path only |
| `REX_CCTP_FEE_RECIPIENT` | API | return-leg USDC ATA | full path only; return leg refuses if unset |
| `FUND_DEPOSIT_CAP_USD` | API | per-deposit cap | keep small for tests |
| `FUND_COPY_EXPOSURE` | API | leader exposure | test-only lever, default 1 |
| `RPC_HTTP_URL` / `RPC_WS_URL` / `EXECUTOR_KEY` | ENG | engine copy path | engine needs these |
| `NEXT_PUBLIC_FUND_MODE=1` | WEB | custodial UI + mainnet | build-time, redeploy |
| `NEXT_PUBLIC_NETWORK=mainnet` | WEB | network predicate | build-time |
| `NEXT_PUBLIC_RPC_HTTP_URL` | WEB | wallet-adapter RPC | build-time; use paid RPC |
| `NEXT_PUBLIC_LANDING_ONLY` | WEB | must be UNSET on app | set only on rex.fun landing |

**Key files** (gitignored, `0600`, `.keys/mainnet/`): `master_seed.json` (HD addrs), `rex_vault.json`
(REX payout), `sol_ops.json` (Solana trade wallet), `arb_ops.json` (= HL master, needs ETH gas),
`hl_agent.json` (HL signer, approve as agent in HL UI).

> **Reconcile before go-live:** project CLAUDE.md states mainnet keys are "KMS refs only," but the
> implementation loads raw JSON keypairs from disk. That's a documentation/impl gap to decide on
> (KMS migration vs. accept disk keys with 0600 + box hardening) — not a blocker, but own the decision.

## Appendix B — What's MINE vs YOURS

- **MINE (code, tracked):** C2 resume-safety + recovery scan · H3 await-fills · H4 typed withdraw3 ·
  H5 lock-release · M8 gas preflight · M9 endpoint env-overrides · the Stage-2 CCTP cert harness ·
  `REX_CCTP_FEE_RECIPIENT` derivation helper. All land with tests.
- **YOURS (irreducible — needs credentials/money/clicks):** dedicated RPCs · funding keys (SOL/ETH/USDC) ·
  HL account + agent approval · running the devnet cert · executing each staged deposit/withdraw ·
  Vercel env + redeploy · domain promotion.

## Appendix C — Honest residual-risk statement

Even after all my code lands and Stage 2 is green, the **first real-money full-path deposit is still a
first**: no amount of code proves a live bridge until USDC actually flows. That's why Stage 3 is a
single watched dust deposit, not a launch. "Ready to **market** to the public" is a higher bar again
(scale, monitoring, and the legal/compliance posture of a custodial fund + volatile token +
copy-trading) and is explicitly **out of scope** of this runbook, which covers *your* controlled
real-world test.
