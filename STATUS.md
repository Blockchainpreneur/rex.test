## 🔁 M6.38 — LOOP DE AUDITORÍA ADVERSARIAL HASTA CONVERGENCIA (0 hallazgos) + carrera del buffer per-user cerrada 2026-08-13 — 436 tests API

**Origen (user):** "fix all but first investigate and loop fixing with clean code and then audit again and repeat the loop until audit passes perfectly and absolute perfection with no exceptions." Se corrió el ciclo `investigar → arreglar → re-auditar` en **5 rondas** (2-4 agentes adversariales por ronda). Las rondas 1-4 encontraron hallazgos reales — la mayoría eran mis propios arreglos **incompletamente cableados** de la misma raíz: la **celda de buffer sub-$5 per-user** (`bufferUsdcByUser` en deposits.ts) se muta con escrituras ABSOLUTAS FUERA del mutex del ledger desde dos caminos concurrentes (trade-legs vía bufferOrRelease/saveBuffer + withdrawal vía bufferedUsd/clearBuffer). La **Ronda 5 (ambos agentes) devolvió CERO hallazgos confirmados** con pruebas de balance acquire/release y un barrido de alcanzabilidad de toda mutación del buffer — el loop **CONVERGIÓ**. Arreglos de esta sesión (todos con test de regresión):

- **Lock per-user atómico (raíz de las carreras Rondas 2-4):** nuevo primitivo `usersInFlight: Set<string>` + `tryAcquireUser(userId)` (check-and-set SÍNCRONO, antes de cualquier `await`) + `releaseUser(userId)`, sostenido sobre toda la sección crítica vía try/finally, liberado UNA vez. "Skip si contendido." Reemplazó el diseño previo `isUserBusy`/`runUserLegLocked` que tenía una ventana TOCTOU (check → await → add). Cableado en los **4 call sites** que tocan el buffer: los 3 scans de trade-leg (redrivePreSwap/Parked/Unstarted), el nuevo redriveUnvaluedDeposits, el dispatch de poll de depósitos, y **drainWithdrawals** (defer+re-enqueue con corte de ciclo `deferredThisPass` + retry a 30s).
- **Durabilidad del buffer a través de crashes (buffer #2):** en el camino de release, se persiste el `prior` acumulado (releaseUsd − usdc de esta pierna) durablemente ANTES del burn; el cero durable se escribe SOLO cuando el burn aterriza (tope de `runFromAttestation`, compartido por live + resume). Un crash antes de un burn probado-aterrizado deja on-disk = prior reconstruible; nunca pérdida ni doble-conteo.
- **redriveUnvaluedDeposits (nuevo) + revalueUnvaluedPass:** los depósitos cuya valuación SOL falló (Pyth caído) ahora se marcan `deposit_unvalued:` y se re-drivean en un watcher separado (boot + 5min, NO gated por CCTP) en vez de quedar como bare-return silencioso.
- **Persistencia R3:** `recordProvenSwapFromPending` empuja 2 transiciones (SWAPPING_USDC + ALERT) pero el redrive solo persistía la última → el `findParkedBurnLegs` no veía la fila swap-with-hash y el depósito quedaba varado. Arreglado con loop `row.history.slice(before)`.
- **F-A2 reserva de residuo referrer stream-A:** `reconcileResidualBuys` con `surplus > 0n` ahora también reserva el surplus en `ref_parked_a_units` (espeja el under-fill de epochJob) para que el sweep lo excluya.
- **Referral circular con walk acotado (referral #3):** `checkBind` ahora recibe `referrerAncestry: string[]` (walk hacia arriba acotado a profundidad 32) en vez de solo el abuelo — un ciclo a cualquier profundidad se rechaza.
- **Assert pre-burn en bridgeBackUsd (§4.2, endurecimiento latente):** el loop de espera 90×20s del bridge-back de fees ahora **lanza si el crédito USDC de Arbitrum sigue corto tras la espera** ANTES de quemar — un crédito HL→Arb corto falla limpio+diagnosticable (parquea FAILED+wd_recover) en vez de mandar un burn condenado tras haber quemado ya las shares. (Camino gated tras `REX_CCTP_FEE_RECIPIENT`, no en el runbook actual.)

**Verificado:** 436 tests API | 1 skipped, tsc limpio. **Loop convergido** — Ronda 5 = 0 hallazgos confirmados de ambos agentes (lock per-user atómico/balanceado en los 4 sitios; barrido completo de mutación del buffer; sin defecto de money-loss/double-spend/reserva). El additivo referral stream-A se verificó como **diseño dual-stream intencional** (auditorías previas M6.35/36/37 lo confirmaron).

**Estado en vivo (operador REINICIADO en mainnet — user: "fix all", 2026-08-13):** antes del restart verifiqué idle total en `data/fund.db` — 0 depósitos mid-flight, 0 withdrawals no-terminales (4 DONE / 2 FAILED), 0 capturas en vuelo (los 8 markers `capturing:` = `done` terminal). Kill :4100 (pid 10975) + relaunch `NETWORK=mainnet MAINNET_CONFIRM=1 npx tsx src/server.ts` (pid 89448). **Boot LIMPIO: 0 líneas de error, `fund operator` armado (watcher+sampler+epochs true, copy-loop 60s, redrive boot+5m), health `{ok:true,network:mainnet}`.** Post-boot: 0 mid-flight, 0 nuevos ALERT, scans de recovery sin acción (nada atascado); markers `fee_swept:` idempotentes intactos (guardan contra doble-sweep — protección C3/M6.37 funcionando). Los 2 markers `trade_recover:` siguen BENIGNOS: `4gRThwLC`→**ACTIVE** (HL creditado, marker stale) y `4di7ij25`→**BUFFERED** (USDC sub-$5 en ops ATA, rex leg REX_SETTLED). Todos los arreglos de esta sesión ahora VIVOS en mainnet.

**Item residual que requiere decisión del usuario:** H5 / task #84 (autenticidad del bind de referral) — la ruta `?ref=` es no autenticada; first-write-wins + guard circular acotado están puestos, pero el cierre COMPLETO exige una ruta firmada por wallet (cambio de producto). Ambos agentes de la Ronda 5 confirmaron que es **endurecimiento anti-abuso (misdirige la recompensa referral del 5%, NO la custodia del usuario)**, no un defecto de custodia. No cerrable server-side sin cambio de producto.

---

## 🛡️ M6.37 — AUDITORÍA ADVERSARIAL 4-agentes (fee·sweep·redrive·referral) + 12 bugs de dinero arreglados 2026-08-12 — 416 tests API

**Origen (user):** "audita y asegúrate de que no quede ningún bug, Fable 5 máxima capacidad". 4 auditores adversariales en paralelo, cada uno con un lente distinto sobre el money-path completo. El lente **fee/epoch confirmó que la matemática de M6.36 es CLEAN** (conservación stream-A mint→`__platform__`, split 25/5, snapshot/restore, B-payout, idempotencia de epoch — todo verificado correcto). Los otros tres encontraron **bugs REALES en el pipeline alrededor**, cada hallazgo verificado por mí contra el código antes de tocar nada. Arreglados (con test de regresión c/u):

- **C1 CRÍTICO — doble-gasto en recovery:** `usdcDeltaOfTx` devolvía `0n` cuando la tx NO se encontraba; el conn de lectura es `finalized` mientras los sends confirman en `confirmed`, así que una tx recién aterrizada (o caída de la ventana de historia del RPC keyless) se leía ausente ~30-45s ⇒ el scan lo tomaba como "nunca aterrizó" y **re-quemaba/re-swapeaba con el USDC co-residente de otra pierna**. Ahora devuelve `null` (=desconocido→BLOCK no-sticky) en los 3 sitios; solo `0n`-con-tx-encontrada (fallo on-chain probado) permite re-correr. Puntero `burn_sent` nunca se borra (se preserva `burn_sent_failed:`).
- **C2 CRÍTICO — sin exclusión mutua leg-vivo vs redrive:** el trade leg vivo corre FUERA del mutex del ledger y el predicado del scan "unstarted" es EXACTAMENTE una pierna sana en la ventana [rex-settled, primer swap]. El timer de 5min disparando ahí lanzaba un **segundo `runTradeLeg` sobre la misma fila → principal swapeado dos veces**. Nuevo lock in-process `legsRunning` (Set de sigs) que envuelve TODAS las llamadas a `runTradeLeg` (viva + 3 redrives); sig en vuelo ⇒ skip, nunca doble.
- **C3 CRÍTICO — sweep doble-envío cruzando medio-día:** `sweepPlatformBacklog` caía al send incondicionalmente aunque el reconcile se saltara (lectura RPC falló) o quedara ambiguo; con idemKey fresco del nuevo medio-día **reenviaba unidades ya enviadas pero no debitadas**. Ahora early-return si `pendingSweepUnits() > 0`.
- **H1/H2 HIGH — fugas de reserva:** (H1) unidades de un sweep en vuelo (ya salieron del vault) eran gastables por el waterfall de withdraw; (H2) el residuo stream-A parqueado en treasury en una compra <80% no estaba reservado ⇒ el sweep del mismo tick lo mandaba al colector y next-epoch lo re-compraba (doble compra). Nueva reserva combinada `unpaidReferralBUnits + parkedReferralAUnits + pendingSweepUnits` en sweep Y withdraw; `ref_parked_a_units` se incrementa atómicamente en el park y se resetea a 0 en el A-payout exitoso (vía `commitPayout` extraKv).
- **H3 HIGH — el buffer desaparecía en un release fallido:** `bufferOrRelease` ponía el buffer en 0 y persistía ANTES del burn; si el burn fallaba (gas outage) los dólares previamente buffereados se perdían de TODA superficie. Ahora en fallo de burn se **restaura el buffer previo** (`releaseUsd − usdc`); el redrive re-agrega el usdc de esta pierna al resumir → reconstituye el release exacto, sin pérdida ni doble-conteo.
- **H4 HIGH — filas de referral de withdraw no atómicas con `saveLedger`:** un crash entre ambas pagaba a un referrer por un fee nunca cobrado (stream-A) o dejaba las unidades del referrer en treasury invisibles a la reserva → el sweep las **confiscaba al colector** (stream-B). Nuevo `saveLedgerWithEarnings` (una transacción sqlite) en los 3 sitios (mint fee-A, dust close, delivery).
- **H5 HIGH — hijack de referral vía `?ref=` no autenticado:** `setPendingReferral` era last-write-wins ⇒ cualquiera podía sobrescribir el referrer pendiente de una wallet no-fondeada. Ahora FIRST-WRITE-WINS (inmutable hasta bind/clear). (Nota: el cierre completo — capturar el referral del sender on-chain del depósito — queda como item de diseño; requiere autenticación de la ruta.)
- **M1/M2/LOW — endurecimientos:** (M1) el corte stream-B recién cargado se incluye en la reserva DENTRO del mismo withdraw; (M2) `recoverStuckDeposits` re-parquea a ALERT las filas PENDING con una transición trade no-PENDING (artefacto de un reset pre-swap crasheado, antes invisible a todo scan); (LOW#3) el epoch ahora se intenta cada hora Y en boot (idempotente vía `epochCompleted`) en vez de solo en las horas 0/12 — un proceso caído esa hora ya no pierde el medio-día entero.

**Verificado:** 416 tests API | 1 skipped (10 nuevos de regresión: C1 null-block ×2, H3 buffer-restore, first-write referral, pendingSweepUnits, parkedReferralAUnits, saveLedgerWithEarnings, recoverStuckDeposits re-park ×2, parked-reserve lifecycle epoch), tsc limpio. Operador reiniciado (0 in-flight, dust de poisoning intacto con trade_lamports=0) y re-armado; boot epoch+sweep+redrive corrió sin error, health `{ok:true,network:mainnet}`, treasury 0, sin markers pending, sin parked reserve.

---

## 💰 M6.36 — FEES 30% + REFERRAL 25/5: pipeline completo arreglado + sweep REAL al colector + bug #10 pre-swap redrive 2026-08-12 — 406 tests API

**Origen (user):** "verifica que la toma de fees por profit funcione perfectamente, incluido referral: sin referral 100% al colector; con referral 25% colector + 5% referrer — absoluto, sin excepciones, en mainnet". Triple auditoría adversarial (kernels matemáticos / pipeline epoch→sweep / referral end-to-end). Veredicto: **la MATEMÁTICA era correcta** (30% exacto sobre profit-over-HWM per-lot; referido 25/30+5/30 pagado DEL total, nunca 35%; nunca principal; referrer cut jamás barrible) pero el **PIPELINE tenía 4 roturas** que hacían que el dinero no llegara a donde la matemática decía:

1. **CRÍTICO — epoch stream-A confiscaba el fee:** `crystallizeLotsA` recortaba las shares del user pero el fee **no se acuñaba a nadie** (free ratchet — el colector jamás lo recibía). → `fees.ts` ahora calcula `feeShares = min(feeUsd/nav, shares)` y `crystallizeEpoch` las **acuña a `__platform__`** (cuenta interna del ledger, merge por hwmNav); los loops A/B saltan `PLATFORM_USER_ID`; snapshot pre-toca la cuenta platform.
2. **CRÍTICO — referrer cobraba sobre fee no cobrado** (consecuencia directa de #1: se generaba `referral_earnings` por un fee que nunca existió como asset). Resuelto por #1 + reserva (abajo).
3. **HIGH — stream-B del referrer JAMÁS se pagaba:** las filas `referral_earnings` stream-B quedaban unpaid para siempre. → `epochJob` payout loop stream-B (hold 7 días vía `eligibleStreamBEarnings`, dust→paid, treasury corto→`ref_b_short`+skip, resto `transferUnits` al TWAP); **reserva** `unpaidReferralBUnits()` resta del waterfall de withdraws (`withdrawExec` availTreasury) Y del sweep — el cut del referrer es intocable por diseño. Residual buy under-filled (<80% del esperado) ⇒ `restorePayout()` + skip completo `ref_paid_skip` — jamás paga de menos silenciosamente. Crash mid-payout ⇒ `commitPayout` transaccional (saveLedger + UPDATE filas + kv en UNA transacción sqlite) — double-pay imposible.
4. **HIGH — el fee de withdraws nunca se barría:** **4,050.541352 REX** de fees stream-A de withdraws acumulados en treasury; el colector on-chain estaba VIRGEN. → `operator.sweepPlatformBacklog` (boot + tick 12h, bajo `runExclusive`): sweepable = treasury − reserva referral, mínimo `FUND_MIN_PLATFORM_SWEEP_UNITS`, idempotente `fee_swept:backlog:<epoch>` marker-first + `debitTreasuryForSweep` exactly-once; `reconcilePendingSweeps` resuelve markers `pending:` huérfanos contra la custodia real (ledger − vault on-chain): landed⇒RECOVERED+debit, nunca-salió⇒delete, ambiguo⇒`fee_sweep_alert`. + `retryPendingReferralBinds` (re-intenta binds `pending_ref:` de users ya fondeados, guards §7.7).

**PRUEBA REAL EN MAINNET (dinero de verdad):** al reiniciar el operador, el boot sweep barrió **4,050.541352 REX → colector `4Zdu…9Wf`** sig `2Az1di1b…`, treasury debitado a 0 exactly-once. Verificado on-chain: el ATA del colector tiene EXACTAMENTE 4,050.541352 REX; vault 721,801.945131 == suma exacta del ledger (22,664.148039 + 17,863.254847 + 681,274.542245).

**Bug #10 (encontrado EN VIVO durante el loop) — trade leg pre-swap irrecuperable:** depósito real `2Hxcyb…` (0.1 SOL, 19:07 UTC) llegó DURANTE un restart; el swap tiró (`InstructionError Custom:1`) ANTES de registrar transición ⇒ ALERT invisible a AMBOS scans (parked-at-burn exige swap-with-hash; unstarted exige PENDING). → tercer scan `redrivePreSwapTradeLegs` (corre PRIMERO en el pass): extrae la sig fallida de `trade_alert:`, la verifica on-chain — **landed⇒`recordProvenSwap`** repara a shape parked-at-burn (jamás re-swapea), **proven-nunca-landed⇒`resetTradeToPending`+re-run completo** floored al balance vivo, **ilegible⇒blocked no-sticky** (nunca adivina con dinero). Guards duros en `deposits.ts` (solo desde ALERT, jamás si hay burn intent o swap-with-hash). **RECOVERY REAL PROBADO:** el boot redrive re-corrió el leg entero en mainnet — swap `31oJ8L…` → burn CCTP `3aCCLP…` → mint Arbitrum `0xb2a147…` → HL deposit `0x3881b1…` → **ACTIVE, marker done**, y de paso **liberó el buffer de 4.35 USDC** (4.35+3.8 ≥ $5 HL min — primera prueba viva del buffer release). Lot nuevo 8.735801 shares; total_shares **132.744912 = suma exacta de los 3 lots**.

**Verificado:** 406 tests API | 1 skipped (nuevos: 4 epoch-fee/B-payout/under-fill, 3 reconcilePendingSweeps, 5 pre-swap redrive), tsc limpio. Operador re-armado, 0 in-flight en el restart.

**Notas de diseño (documentadas, no bugs):** (a) el cut stream-A de la plataforma se acumula como shares `__platform__` en HL — el auto-transfer al wallet colector necesita el rail de retorno HL→Solana (fase 2, threshold-gated); ya NO se confisca ni se pierde. (b) ReferralsSheet stats leen el PDA devnet (muestran 0 para earnings del fondo) — cosmético. (c) captura de referral vía cookie no cubre cross-browser/mobile-deeplink; mitigado por `retryPendingReferralBinds` + pendiente UI de código manual.

---

## 🔍 M6.35 — TRIPLE AUDITORÍA ADVERSARIAL (3 agentes) + fixes min-deposit UI y guard /tx/prepare 2026-08-12 — 394 tests API + 32 e2e

**Origen (user):** "¿los depósitos a la dirección SOL ya se ven completos? ¿mismo tratamiento que el botón Deposit? ¿el copy se activa solo? — respóndelo verificado y corre loops de auditoría". 3 auditores adversariales en paralelo, TODOS con veredicto SÍ:

- **Reconcile on-chain (COMPLETITUD SÍ):** 18/18 transferencias entrantes a las 4 HD addresses reconcilian a **residuo cero lamports** (historia completa vía RPC público — el keyless de lectura trunca ~días). 15 en `deposits` coherentes; 3 son round-trips internos del vault (redrive 4-ago). **8 dust de address-poisoning** (2 imitadores: `Ewo1…GGME` imita al user, `6KN1xKWG…` imita al vault) — 0 acreditados, todos ALERT por `FUND_MIN_DEPOSIT_LAMPORTS`. Balances exactos: rexUnits==unit_lots, bufferedUsd==deposit_buffer, NAV Δ 3.3e-16. Contabilidad del buffer verificada on-chain: swap `47Kp2i…` = 0.056997 SOL → 4.347579 USDC exactos (SOL ≈ $76, precio de mercado — mismo implícito en las shares).
- **Paridad caminos (SÍ):** el botón Deposit en FUND_MODE NO usa MetaMask — es transfer SOL firmado por Phantom a la MISMA dirección HD que muestra Wallet tab (ambos `getFundAddress` → `/fund/address`, mismo `?ref`). Watcher/onDeposit 100% agnósticos al origen (solo mint/monto/cap/sender-interno). Hallazgo MEDIA arreglado (abajo).
- **Auto-copy (SÍ):** cero gates per-user en depósito→split 50/50→trade leg→shares (`onCredited` incondicional)→mirror fund-wide 60s; sin tabla/columna/endpoint de activación; UI sin control alguno. Gates existentes = globales (`FUND_CCTP_READY`, `tradeArmed`) o estados de fallo per-depósito con redrive. Los 2 users reales tienen shares emitidas automáticamente (5.704985 + 118.304125 = total_shares 124.009 exacto).

**Fixes del loop (mejora):**
1. **Min-deposit en el botón Deposit** (hallazgo MEDIA: enviaba <0.008 SOL, parqueaba en ALERT mientras la UI decía "credited automatically"): `/fund/address` ahora devuelve `minDepositSol` (mismo `MIN_DEPOSIT_LAMPORTS` que enforcea onDeposit, wired en operator routeDeps); `DepositSheet` custodial muestra hint `deposit-min-hint`, bloquea submit bajo el mínimo con `deposit-below-min`. FundAddress type + fixture e2e actualizados.
2. **Guard mainnet en `/tx/prepare`** (hallazgo BAJA: superficie devnet muerta expuesta): 404 `not available on mainnet` — el programa devnet no existe ahí; FUND_MODE nunca la usa. Test con ENV.NETWORK stub.

**Verificado:** 394 API | 1 skipped + 32 Playwright (--workers=1), tsc limpio ambos. Operador reiniciado (0 in-flight) y re-armado (watcher+sampler+epochs+copy-loop+redrive); live: `/fund/address` → `minDepositSol: 0.008`, `/tx/prepare` → 404, `/fund/strategy` live con posiciones reales. Alias `app.rex.fun` + `rexfun-app.vercel.app` confirmados sirviendo el build nuevo.

**⚠️ Pendientes operacionales (no fondos):** (a) float bajo — rex_vault 0.0327 + sol_ops 0.001 SOL (~$6): suficiente para fees de varias ops pero delgado; top-up recomendado. (b) RPC keyless de lectura trunca historia ~días — si el operador cayera más allá de la ventana, depósitos viejos no se detectarían hasta redrive manual; RPC keyed (Helius/Triton) sigue siendo infra #1. (c) buffer <$5 solo se libera dentro del trade leg de un depósito posterior que llegue a ese paso (by design del mínimo HL; recuperable siempre vía withdraw clawback).

---

## 📱 M6.34 — SALDO COMPLETO (buffered visible) + /fund/strategy EN VIVO + copy 100% automático en UI 2026-08-12 — 393 tests API + 31 e2e

**Origen (queja del user):** "solo muestra la mitad del saldo" + "fondos enviados a Your deposit address no se reflejan" + "Strategy = 1 sola estrategia con trades reales por posición" + "copy automático sin activación". Auditoría on-chain de las 4 HD addresses (index 0–3): **NINGÚN depósito perdido** — todas barridas a rent dust, cada transfer on-chain presente en `deposits`. Raíz única de ambas quejas de saldo: el **buffered USDC** (mitad-trade sub-$5, p.ej. 4.347579 de `Ewo6…`) era invisible en TODAS las superficies de balance y no retirable.

**Cambios:**
- **bufferedUsd en todo el stack:** `/fund/balances` lo devuelve (lee `deposit_buffer`); Home/FundPanel/WithdrawSheet suman `tradingUsd + bufferedUsd` y muestran línea "$X deploying" (`home-buffered`/`fund-buffered`). El total ahora = TODO lo enviado, sin excepciones.
- **Withdraw clawback del buffer:** `withdrawExec` suma `bufferedUsd` al sizing del waterfall (`netTradingUsd + bufferedUsd`; el buffer no bridgea — ya está en la ops ATA — y no paga fee stream-A); `clearBuffer` (tracker + store) SOLO en los 2 puntos de persist (dust-close y post-delivery) — delivery fallida deja el buffer intacto. Buffer-only user (0 shares/0 units) puede retirar.
- **`GET /fund/strategy` (nuevo):** `{name:'REX Quant Copy', autopilot:true, live, equityUsd, positions[coin/side/size/entryPx/markPx/unrealizedUsd], fills[últimos 25]}` vía `hlPorts.strategyState` (clearinghouseState+allMids+userFills, cache 10s, degradación honesta `live:false`). **Guard de redacción** en la ruta: cualquier `0x[40 hex]` en el body ⇒ 500 — leader addresses jamás salen del box (directiva 2026-08-12 permite posiciones AGREGADAS del fondo propio en esta superficie).
- **UI Strategy (FUND_MODE):** pantalla = 1 sola estrategia — hero "REX Quant Copy" + pill "Live · Auto"/"Reconnecting…", equity, cards por posición (SHORT/LONG badge, uPnL coloreado, Size/Entry/Mark) y Recent trades con hora real. Home: lista de 5 leaders reemplazada por card única "Live · Auto →"; **CTA "Activate copy-trading" ELIMINADO** — nota "Every deposit copies it automatically — nothing to activate".

**Verificado:** 393 tests API | 1 skipped + tsc limpio; web 31 Playwright (--workers=1) + 13 vitest + tsc limpio. Live: `/fund/strategy` → posiciones reales HYPE −7.52 / ZEC −0.07 + fills reales; `/fund/balances/Ewo6…` → `bufferedUsd: 4.347579`. Deploy prod desde repo ROOT → `rexfun-b41nijusb…` READY; vision-QA raw-CDP sobre prod: Strategy screen "Live · Auto" $119.79 con ambas posiciones + 8 fills, Home con card única y sin CTA de activación (screenshots examinados). Operador reiniciado (pid 12840) con 0 deposits en vuelo.

---

## 🛡️ M6.33 — SEGUNDO USUARIO REAL (3.079 SOL) + bugs #8/#9 + recovery AUTÓNOMO completo 2026-08-12 — 387 tests

**Contexto:** mientras cerraba M6.32 llegaron 2 depósitos reales más: **3.079 SOL de un usuario NUEVO `53At…`** y 0.1139 SOL más de `Ewo6…`. Mis propios restarts del operador los crashearon mid-flight — y eso destapó 2 bugs más + probó el recovery de punta a punta.

**Bug #8 — trade legs nunca-arrancadas eran irrecuperables:** crash entre el settle del rex leg y el primer write del FSM del trade leg ⇒ la fila queda en `PENDING_SOL_CONFIRM` para siempre (watcher dedupea la sig; el scan parked-at-burn solo ve ALERT). → `redriveUnstartedTradeLegs` (redrive.ts, boot+5min): encuentra `rex=REX_SETTLED + trade=PENDING + trade_lamports>0 + cero transiciones trade`, corre el leg COMPLETO con marker `trade_start:` (done/n:/blocked no-sticky). **Sizing floored al balance vivo − headroom 0.005 SOL** (los fees comen ~3M lamports del principal registrado; el guard estricto bloqueaba para siempre — visto en vivo: 1,536,376,802 < 1,539,182,240).

**Bug #9 — BUFFERED double-count (el más peligroso):** un leg sub-$5 quedaba en `SWAPPING_USDC` tras bufferear ⇒ tras restart, `recoverStuckDeposits` lo parqueaba como "crashed mid-swap" y el redrive re-corría `bufferOrRelease` con USDC YA buffereado → release fantasma 8.69 → **burn de 8.69 contra ATA con 4.35 = failed on-chain "insufficient funds"** (tx `PuLJN3fV…`). Solo la insuficiencia del ATA lo paró — con USDC de otros deposits presente habría gastado el leg de otro. → **`BUFFERED` es ahora estado durable del FSM** (deposits.ts SWAPPING_USDC→BUFFERED terminal; bridge.ts advance antes de retornar), invisible a TODOS los scans de recovery. El sistema se auto-corrigió en vivo: burn fallido → burnedUsdcOfTx=0 → intent limpiado → re-buffer correcto 4.347579 (`trade_redrive:done`).

**Reconcile del 3.079 SOL (mi restart lo mató mid-TWAP):** on-chain probe → capture landed (1.539 SOL rexVault + 1.539 solOps), tranche 1 comprada (0.916 SOL→406,033 REX sin acreditar), 0.617 SOL sin gastar. Script one-shot (operador parado): compró remainder (275,241 REX, sig `e2acuKgq…`), acreditó **681,274.542245 REX** al precio realizado $0.0001716, settled el leg, referral code `AARFaHwU` emitido. El trade leg lo arrancó SOLO el nuevo redrive: **PENDING→…→ACTIVE en ~10 min** (n:1→done).

**ESTADO FINAL VERIFICADO (mainnet, dinero real):** fondo HL **$122.08** espejando a Apex a ESCALA COMPLETA — la SELL 7.17 HYPE LLENÓ: **posiciones reales HYPE −7.52 + ZEC −0.07**, 0 órdenes abiertas (convergido al target, sin stacking), 0 errores. `53At…`: trading $116.72 + 681,274 REX. `Ewo6…`: trading $5.63 + 22,664 REX + 4.35 USDC buffered (espera el mínimo $5 HL). pendingDeposits=0 ambos. Suma shares exacta: 116.72+5.63=122.35. **387 tests | 1 skipped, tsc limpio.**

---

## 🚀 M6.32 — PRIMER DINERO REAL POR EL RAIL COMPLETO: depósito→REX+HL ACTIVE, 7 bugs reales arreglados 2026-08-11 — 380 tests

**Pedido:** "acabo de fondear mi cuenta… loop hasta perfección absoluta sin excepciones, todo en mainnet funcionando al 100%." **El user depositó 0.2504 SOL REAL (wallet `Ewo6…2GME`, dep `4gRThw…`) y el rail entero quedó PROBADO end-to-end con dinero real.**

**E2E PROBADO ON-CHAIN:** depósito 0.2504 SOL → split 50/50 → pierna REX **52,350.45 REX entregados** (y el withdraw del user `wd_mspfdc9n` procesado on-chain, sig `Kpcy97dA…`, delta verificado) → pierna trade: swap SOL→USDC → **gas 100% autónomo desde la propia mitad-trade** (float SOL 1.318 USDC vía Jupiter + 2,050,301 USDC→0.000625 ETH vía deBridge a arb_ops en <1min) → CCTP burn 5,704,985 → attestation → mint Arbitrum `0xc85bac41…` → Bridge2 `0x05d5c17c…` → **HL_CREDITED → ACTIVE: accountValue $5.704985**. Copy-loop vivo: agent aprobado (`hl_agent_approved`), primera orden REAL descansando en el libro (SELL 0.34 HYPE @ ~54.55, espejo de Apex `0x9d6ca7…`).

**7 bugs REALES encontrados por el dinero real y arreglados (cada uno con test de regresión):**
1. **Gas tx dropped marcado done** — `sendDlnTx` no confirmaba. → `sendDlnTxConfirmed` (gasAutoFund.ts): blockhash PROPIO por intento + `confirmSig` + retry SOLO en proven-dead (expired/never-landed); otros errores = outcome desconocido, NUNCA blind-resend.
2. **DLN gasta más que el input** — `prependOperatingExpenses` suma ~11.4M lamports al spend real. → parse `totalInAmount` del quote + precheck de balance/affordability.
3. **DLN cobra flat fee 0.015 SOL en SOL NATIVO incluso en órdenes USDC** ("need 17115840"). → `ensureGasFromUsdc` restaura el float con `swapUsdcToSol` (Jupiter, swapSend.ts) + settle-poll; todo auto-financiado de la mitad-trade.
4. **Burn broadcast por RPC que no propaga + preflight roto** — publicnode acepta sends sin propagar; blockhash 'confirmed' falla preflight 'finalized' ("Blockhash not found"). → disciplina `sendConn` (api.mainnet-beta) para TODO el money-path + `skipPreflight` + `confirmSig` HTTP-polling (también receive_message del withdraw).
5. **Burn landed pero confirm murió ⇒ sig perdida, doble-burn posible.** → marker de intención `burn_sent:<sig>` al broadcast + redrive.ts **shape-2**: verifica el burn on-chain (`usdcDeltaOfTx`), si landed **resume en attestation** (`runFromAttestation`), si proven-dead re-burn; `resetTradeToSwapped` con guards (ALERT + swap en historia + sin BRIDGING_CCTP). Gas previo NO se doble-cobra (units = held + gasSpent del marker). Recuperado en vivo: burn `5exXLyYg…` 5,704,985 USDC.
6. **HL 422 "Failed to deserialize the JSON body"** — floats crudos en size/px. → `szToWire` (FLOOR a szDecimals, nunca sobre-dimensiona) + `pxToWire` (≤5 cifras significativas, ≤6−szDecimals decimales) en `placeOrder`.
7. **Order stacking (3× 0.34 HYPE asks apiladas en vivo)** — cada pasada de 60s re-planeaba el mismo delta mientras la orden descansaba sin fill ⇒ 3× oversize si llenaban todas. → **cancel-and-replace**: `mirrorPass` cancela TODAS las órdenes del fondo (`openOrders`/`cancelOrders` en HlPorts) ANTES de snapshot+plan; re-cotiza precios stale; tolera carrera cancel-vs-fill.

- **Redrive armado:** scan boot + cada 5min dentro del gate copy-loop; single-flight; markers `trade_redrive:` done sticky / blocked no-sticky / attempts máx 3. ATA balance por cuenta derivada única (`getTokenAccountBalance`, no el scan por owner que throttlea).
- **380 tests verdes | 1 skipped, tsc limpio.** Operador redeployado (cancel-and-replace en vivo).

**Estado real (honesto):** el money-loop completo depósito→REX→trade→HL→withdraw está PROBADO con dinero real en mainnet, **incluyendo FILLS reales de copy**: las 3 asks apiladas llenaron (short −1.02 HYPE = el 3× oversize del bug #7 materializado), el mirror redujo correctamente (BUY reduceOnly 0.67 @ 54.586) y convergió a **−0.35 HYPE @ 54.569 vs target −0.34** (delta residual ~$0.55 < floor $10 ⇒ 0 órdenes nuevas = correcto). Costo del bug ~2¢ (equity $5.68). El fondo ESTÁ espejando el short de Apex en vivo. Queda: settle del stream-A (30% fee trading) al cierre del epoch 12h.

---

## 💰 M6.31 — FEE COLLECTOR: 30% utilidades → wallet externa `4Zdu…` inmediato 2026-08-11 — 349 tests

**Pedido:** el 30% de utilidades se envía INMEDIATO tras cada operación (SOL o REX) al colector `4ZduREH5hsowxBEDhQdUkDxgAJxPWadeK2mVA3gam9Wf` — de trading HL y de crecimiento REX cada 12h. No-negociable.

- **Config:** `FEE_COLLECTOR` en types.ts (env `FUND_FEE_COLLECTOR`, default `4Zdu…`). Solo cut PLATAFORMA; el cut de referrer NUNCA se barre (queda en treasury para payouts).
- **`platformUnits` exacto:** `crystallizeEpoch` ahora devuelve `platformUnits = Σ(unitsFee − unitsReferrer)` de stream-B. Sin referrer = fee completo; con referrer = 25/30. Verificado con tests (no-ref==treasury Δ, ref==25/30 ±1, flat==0).
- **`feeCollector.ts`:** `sweepPlatformRex` (transfiere REX token-2022 de rexVault → colector vía `deliverRex`, idempotente pending→sig NUNCA doble-envía) + `sweepPlatformSol` (SystemProgram transfer para el cut SOL de trading HL).
- **Cadencia 12h:** `halfDayEpochId` (H0/H1 UTC) inyectado vía `epochIdFor` (default sigue isoWeekId ⇒ tests weekly intactos). Operator tick ahora dispara a las 00:xx y 12:xx UTC. TWAP sigue 24h.
- **Orden seguro:** el hook `sweepPlatform` corre DESPUÉS de commitEpoch pero ANTES del payout de referrer → barre el cut plataforma + debita treasury, así el waterfall de referrer NUNCA toca inventario plataforma. Fallo de envío = units quedan en treasury (barrido siguiente epoch), nunca pérdida.
- **Stream-A (trading HL):** cut plataforma en USD se realiza al settle; el barrido a SOL (`sweepPlatformSol`) se cablea cuando HL trading esté vivo (dormant ahora, sin trades). REX (stream-B) es el path inmediato y completo hoy.
- **AUDITORÍA adversarial (self, los 2 agentes de background se colgaron por watchdog del entorno):** hallé 1 gap real (raro, downside solo-plataforma) — crash en la ventana ~ms entre el envío on-chain del REX (marker `fee_swept` done) y el débito de treasury ⇒ treasury sobre-contaba ⇒ podría sobre-servir referrers del cut plataforma. **ARREGLADO exactly-once:** `debitTreasuryForSweep` (marker `fee_debited:<epoch>`, idempotente) + `reconcileFeeDebits` en boot (re-aplica débitos de sweeps completados sin débito; SKIP pending). Resto del money-path (over-sweep imposible por TransferChecked, no doble-charge 12h por HWM, orden sweep-antes-de-referrer, rounding exacto, gas strand/double-bridge, agent-approval gate) auditado LIMPIO.
- +10 tests (platformUnits ×3 + sweep idempotencia ×4 + débito exactly-once/reconcile ×3). **352 tests verdes, tsc limpio.** Operador reiniciado sin errores, reconcile corre en boot, endpoints 200.

---

## ⚡ M6.30 — MAINNET RAIL ARMADO (versión final, todas las features LIVE) 2026-08-11 — 341 tests

**Pedido:** "ejecuta mainnet versión final, que todas las features funcionen de manera absoluta sin excepciones." **Armado.**

- **Agent-approval CABLEADO (gap crítico que faltaba):** sin aprobar el agent en HL, las órdenes de copia se RECHAZAN. Nuevo `approveAgentOnHl(masterKey, agentAddr)` (hlLive.ts) — `ExchangeClient.approveAgent` firmado por el MASTER (arb_ops), EIP-712 gasless. `ensureAgentApproved()` en operator corre UNA vez cuando el fondo tiene equity>0 (cuenta master ya existe), marker `hl_agent_approved`, gatea `mirrorPass` (nunca coloca órdenes no-firmables). La master key toca HL SOLO aquí.
- **Fix timing primer-run:** `ensureArbGas` es preflight ANTES del burn irreversible (dentro de `burnOnSolana`), pero deBridge tarda ~1-2min en entregar ETH. `ensureGasBuffer` ahora ESPERA (poll ethBalance hasta `readyWei=ARB_MIN_GAS_WEI`, timeout 4min best-effort no-throw) para que el primer burn pase el preflight sin parquear.
- **Preconditions verificadas LIVE:** Jupiter SOL→USDC (0.05 SOL→3.82 USDC, 0% impact) ✓ · HL info master arb_ops (accountValue 0.0, sin throw) ✓ · Arbitrum RPC ✓ · deBridge SOL→ETH ✓ · 5 keys cargan ✓ · `REX_HL_ACCOUNT` set ✓ ⇒ `tradeArmed()`=true.
- **ARMADO:** `FUND_CCTP_READY=1` en `.env.local`. Boot note: "gas auto-fund ON … copy-loop armed (60s mirror pass)" (desapareció "trade legs PENDING"). Operador reiniciado sin errores.
- 341 tests verdes, tsc limpio api+web. Kill-switch: comentar `FUND_CCTP_READY=1` + reiniciar.

**Estado real (honesto):** todo BUILT+TESTED+ARMADO, cada dependencia externa verificada en vivo componente-por-componente. **NINGÚN dinero ha fluido aún por el path HL** (saldo del user=0, sin depósito). La **prueba end-to-end con dinero real ocurre en el PRIMER depósito** — recomendado ~0.2 SOL (para que la mitad-trade supere el mínimo HL de 5 USDC). Fail-safe total: la mitad REX siempre se entrega; la pierna-trade parquea (recuperable vía arb_ops) ante cualquier fallo. Monitorear `hl_copy_error`/`trade_error`/`gas_topup_error` en fund_kv + `journalctl`/log del operador durante el primer flujo.

---

## ✅ M6.29 — GAS AUTÓNOMO (deBridge SOL→ETH): el usuario NO fondea NADA 2026-08-11 — 341 tests

**Pedido:** "de cada fondeo toma un % pequeño para cubrir el gas y conviértelo automáticamente en el token del gas; el usuario no se preocupa de nada." **Hecho, verificado LIVE.**

- **Primitivo verificado en vivo (deBridge DLN):** `0.031 SOL → 0.000806 ETH NATIVO entregado a arb_ops en Arbitrum` (slippage 0.6%, tx lista-para-firmar + orderId). Endpoint `dln.debridge.finance/v1.0/dln/order/create-tx` (Solana chain 7565164 → Arbitrum 42161, in=SOL nativo `1111…`, out=ETH nativo `0x000…0`). **Fuente pagada en SOL (que sí tenemos), destino en ETH nativo ⇒ resuelve el bootstrap** (el primer mint ya no necesita gas pre-existente) Y el top-up continuo con UN solo camino.
- **Módulo `gasAutoFund.ts`:** `planGasTopUp()` puro (dimensiona al SHORTFALL vs buffer objetivo, con headroom 1.2×, cap por-depósito, floor anti-dust) + adapter `dlnCreateTx`/`sendDlnTx` (deserializa la `VersionedTransaction` hex, firma con sol_ops, envía por sendConn) + orquestador `ensureGasBuffer` **idempotente** (marker `pending:`→`lamports:sig`; un crash NUNCA re-bridgea, parquea para ops).
- **Auto-regulado:** no bridgea nada si arb_ops ≥ target (`FUND_GAS_TARGET_WEI`, def 0.006 ETH ≈ 12 ops). Carva ≤`FUND_GAS_MAX_FRAC` (def 5%) de la **mitad-trade** (nunca del REX del user). Whale-safe (cap) + dust-safe (floor).
- **Integración operator:** pre-step dentro del bloque trade-leg (gated `FUND_GAS_AUTOFUND=1`), antes de `runTradeLeg`; resta el gas de `legLamports`. Fail-safe: si el top-up falla, `ensureArbGas` parquea el mint; el REX del user intacto. Solo corre dentro del gate CCTP ⇒ **inerte hasta go-live, luego arma junto con la pierna-trade**.
- `FUND_GAS_AUTOFUND=1` en `.env.local`. Boot note: "gas auto-fund ON … no human gas". +9 tests (sizing + skip/idempotencia). 341 verdes, tsc limpio. Operador reiniciado.

**⇒ Con esto NO se requiere que el usuario mande ETH ni nada:** al armar el rail (`FUND_CCTP_READY=1`), el primer depósito 50/50 auto-fondea el gas de arb_ops desde su propia mitad-trade y sigue solo. Cero acciones humanas.

---

## ✅ M6.28 — UNA-SOLA-ESTRATEGIA (copy 0x9d6c) + 50/50 STRAND-SAFE + KEYS PROD + LOOP DE DINERO VERIFICADO ON-CHAIN 2026-08-11 — 332 tests

**Pedido (4 no-negociables del user):** (1) el saldo mostrado = **suma de TODOS los activos** (REX + trading HL); (2) **Hyperliquid al 100%**; (3) **simplificar a UNA sola estrategia** = copiar exacto la wallet `0x9d6ca7aad4c3cbb1cc18b5e7b8e59496a03bb22f`; (4) **default 50% REX / 50% copy** sin excepciones.

**Hecho (autónomo, verificado):**
- **(3) UNA estrategia:** `.keys/leaders.json` colapsado a UNA entrada `Apex` = `0x9d6c…` (exposureFactor 1 = mirror 1:1 exacto). `leaderRoster()`→`copyPass()`→`mirrorPass()` y las cards protagonista de Home ahora reflejan UNA sola. `/leaders` LIVE devuelve count=1 (redaction guard limpio — 0 direcciones en payload). La wallet es un trader real ($129k, short HYPE −7740, 2000 fills).
- **PRUEBA LIVE del copy engine:** probe contra HL producción — para un fondo hipotético de $100 el planner emite **SELL 5.99 HYPE @ ~$54.68** (proporcional exacto a −7740/$129k). Todo el path snapshot→targetPositionSize→mirrorDelta→restingLimitPx validado contra HL real (falta solo la colocación firmada, que exige cuenta fondeada).
- **(4) 50/50 strand-safe:** nuevo `effectiveSplitFrac()` (puro, testeado): `FUND_REX_ONLY? 1 : (FUND_CCTP_READY=1 && tradeArmed()) ? 0.5 : 1`. 50/50 es el default **en el instante que el rail está armado**; antes → 100% REX para que la mitad-trade **nunca** caiga en sol-ops (no-retirable). Sin stranding jamás. +3 tests.
- **(2) rail HL:** regeneradas **keys PROD** arb_ops + hl_agent (0600, viejas TEST-ONLY respaldadas en `.keys/mainnet/backups/`). `REX_HL_ACCOUNT=0xD5B9B8caa4F3BE268A69dF4E56f032Ea871a863d` en `.env.local`; `FUND_REX_ONLY` **removido** (el gate de arming manda). `hl_agent=0x99Ca253e368E653bacc28DAe31a8d96882D47933`.
- **(1) saldo=total:** Home hero `total-balance = fundRexUsd + fundTradingUsd`; `tradingUsd` = NAV live-HL (`sharesOf×navPerShare(fundEquityUsd)`). Tiles `In $REX` / `In Copy`. Frontend auto-sana el tunnel vía beacon gist (lib/api.ts re-resuelve c/55s); redeploy prod para el código headline.

**HALLAZGO CLAVE (el "saldo en cero" NO es bug):** el user tenía 117,235.96 REX; el DB muestra `total_shares=0` + `unit_lots` vacío + `wd_deliver:wd_msp4u3eq…=done`. **Verificado ON-CHAIN:** el withdraw `4Koskr88Qm…` (slot 438677490, 2026-08-11 20:48 UTC, err None) **entregó 117,235.96 REX a la wallet del user** (treasury retuvo 4,050.54 = fee). Luego el user vendió/movió ese REX de SU wallet (REX accounts on-chain = 0 ahora). ⇒ **loop completo depósito→crédito→withdraw→entrega on-chain funciona con dinero real; el saldo 0 es correcto.**

**GATE HL (único bloqueo — física, no código):** el rail CCTP→Arbitrum→HL exige **gas ETH en Arbitrum** en `0xD5B9B8caa4F3BE268A69dF4E56f032Ea871a863d` (no puedo crear ETH). Secuencia go-live: (a) user fondea ~$5-10 ETH en esa dirección Arbitrum; (b) `FUND_CCTP_READY=1`; (c) primer depósito 50/50 crea+fondea la cuenta HL master; (d) aprobar el agent en HL; (e) `copyPass` espeja 0x9d6c cada 60s. `FUND_CCTP_READY` queda UNSET hasta (a)+smoke → split sigue 100% REX (cero strand). 332 tests verdes, tsc limpio api+web. Operador reiniciado (:4100, watcher/sampler/epochs on, copy-loop off por diseño).

---

## ✅ M6.27 — DEPÓSITO NO DETECTADO ("ya pasé fondos y no aparecen") ARREGLADO 2026-08-11 — 329 tests, acreditado LIVE

**Síntoma:** el user depositó 0.2657 SOL a su dirección HD `AWekUvNRoh…` y no aparecía (balance en cero). **Root cause (systematic-debugging):** el watcher pagina firmas con un cursor `until` por dirección (`dep_cursor:{addr}`). La dirección estuvo inactiva días ⇒ **publicnode (RPC de lectura) PRUNEÓ la firma-cursor**. `getSignaturesForAddress({until: prunedSig})` en publicnode **NO devuelve vacío: LANZA** `SolanaJSONRPCError: Transaction not found` (code -32020). Ese throw sube por `pollDepositAddress` y lo **traga el `.catch(()=>undefined)`** del setInterval del watcher (operator.ts:799) ⇒ el watcher fallaba en CADA poll para esa dirección, ciego a depósitos nuevos. (Un curl crudo lo enmascaró: el JSON traía `error`, no `result`.) **Fix (`watcher.ts` pollDepositAddress):** envolver el primer `signaturesFor({until})` en try/catch — si lanza (o devuelve vacío) con cursor seteado, re-escanear la página más nueva SIN `until`; el dedup por `tx_signature` (PK) hace inocuo el re-scan y re-anclar a una firma fresca **auto-sana** el pruning. +3 tests (throw, empty, no-op cuando el cursor es válido). Probado contra publicnode LIVE (detectó 0.2657 SOL) → operador reiniciado → **capturado → REX comprado → acreditado 117,235.96 $REX = $19.45** (balance endpoint `rexAmount:117235.96, rexUsd:19.45, pending:0`). ⚠️ Este patrón afecta CUALQUIER dirección inactiva > retención del RPC de lectura; ya no recurre (self-healing). **Escala real necesita RPC keyed** (retención larga) — sigue siendo el pendiente #1 de infra.

---

## 🔎 M6.26 — FULL MAINNET AUDIT (3 agentes) + HEADLINE=TOTAL + CRIT-1/2 WITHDRAW-LOSS ARREGLADO 2026-08-11 — 324 tests

**Pedido user:** (1) full audit del app y su funcionamiento en mainnet; (2) el slogan/headline principal debe ser la SUMA de todos los recursos = lo que se mantiene en $REX + lo delegado al copy de Hyperliquid.

**(2) HEADLINE=TOTAL — HECHO.** Home hero (`apps/web/components/Home.tsx`) ahora muestra `Total Balance = fundRexUsd + fundTradingUsd` (held-in-$REX + delegated-to-copy) como figura principal, con las 2 componentes separadas debajo (`In $REX` con qty de token · `In Copy`) para que un dip de $REX no se lea como pérdida de estrategia. RESTAURA la intención original de PRD §6.1 (`Total Balance = free SOL + open basis + REX at cost`); el código FUND_MODE había derivado a Trading-only. PRD §6.1 anotado con la directiva 2026-08-11. e2e `fund.spec.ts` hero test reescrito ($350 total + breakdown); tsc0 web, PW 4/4 (hero+dual+privacy+SOL toggle) verde.

**(1) AUDIT — 3 agentes paralelos (money-path, security, frontend/tests). Hallazgos verificados:**
- **[FIXED] Money CRIT-1 — withdraw quemaba el ledger ANTES de entregar $REX** (`withdrawExec.ts:224` saveLedger user=0, luego `:235` deliver). Cualquier fallo normal de entrega (vault sin SOL para fee, RPC error, confirmSig false-expire) dejaba al user en cero SIN entregar nada — la misma clase "aparece en cero", ahora en withdraw, terminal FAILED sin retry. **Fix: deliver-then-persist** — todas las mutaciones se stagean en memoria, se ENTREGA on-chain (único paso irreversible), y RECIÉN ahí se persiste el burn; kv `wd_deliver:{id}` como intent durable. **Money CRIT-2 — mutaciones in-memory sin rollback** ⇒ un throw corrompía el ledger vivo y el siguiente op exitoso lo persistía. Fix: snapshot/restore alrededor de toda la sección. +2 tests (REX-only delivery-fail NO quema; happy path persiste post-entrega). 324 tests PASS, tsc0. PROBADO y operador reiniciado LIVE.
- **[FIXED] Money HIGH-1** — crash entre "capture aterriza on-chain" y "SWAPPING_REX persistido" ⇒ SOL barrido, REX nunca comprado, user en cero sin ALERT. Fix: marker durable `capturing:{sig}='1'` ANTES del sweep (→'done' al avanzar la leg); `recoverStuckDeposits` ahora escanea `PENDING_SOL_CONFIRM` con marker colgado y lo parquea en ALERT + `rex_recover:` (flag, no strand silencioso). +1 test.
- **[FIXED] Money HIGH-4** — depósitos pequeños se capturaban y parqueaban (strand del SOL barrido). Fix: gate `MIN_DEPOSIT_LAMPORTS` (env `FUND_MIN_DEPOSIT_LAMPORTS`, default 0.008 SOL) en onDeposit ANTES de capture ⇒ el SOL queda en la HD del user (refundable), no en el vault.
- **[PENDIENTE] Money HIGH-3** — float de SOL del rex-vault para fee+rent de entrega no gestionado (agregué hook opcional `ensureVaultCanDeliver?()`, falta wire en operator). **HIGH-2** — referidos stream-B se acumulan en treasury pero nunca se pagan (solo hay consumer stream-A).
- **[PENDIENTE] Security C1/H1 (CONFIRMADO LIVE en prod)** — `/fund/*` SIN autenticación: cualquiera puede POST withdraw de cualquier wallet o leer su posición. **NO hay robo** (destino hardcoded a la wallet del owner, `rexDeliver.ts:43`) pero permite forced-withdrawal griefing (crystaliza fees + fuerza liquidación HL) y de-anonimiza posiciones. Viola la regla dura "withdraw() owner-signature-only". Fix = firma de wallet (nacl) en withdraw + gate de reads.
- **[PENDIENTE] Frontend CRIT-1 (CONFIRMADO por lectura)** — el proxy resuelve upstream desde un gist con allowlist por SUFIJO `.trycloudflare.com` (proveedor PÚBLICO de túneles). Compromiso del gist ⇒ redirige `/fund/address` a un atacante ⇒ depósitos reales al atacante. Fix = firmar el beacon (Ed25519) + pin a host propio; quitar `.trycloudflare.com` del allowlist mainnet.
- **[PENDIENTE] MED** — confirmSig false-expire a escala (needs keyed RPC); cold-start TWAP=0 → withdraw fallido; outUnitsFromMeta mis-attribution risk; Landing hardcodea "Devnet"/"Non-custodial" (falso en custodial mainnet); success/queued states del sheet inalcanzables (onDone cierra sync).
- **SÓLIDO (verificado):** fee-math per-lot bigint + split 5/30 sin dust; epoch transaccional con rollback; ejecución desde tx-meta no quotes; dual-RPC lifecycle discipline; runExclusive + WithdrawQueue serialización; custody invariant (salvo el path CRIT-1 ya arreglado); preflights de ops irreversibles (ensureArbGas/reduceAndSettle); arming fail-closed; referrer immutable por trigger DB; SLIP-0010 vs vectores; secrets nunca logueados/commiteados, keys 0600, .gitignore cubre .keys/+.env*; sin fuga de posiciones mint-level; SQL parametrizado.

**Top-3 pre-escala (recomendación agentes):** (a) [HECHO] re-ordenar withdraw deliver-then-burn + rollback; (b) cerrar capture crash-gap (HIGH-1) + preflight vault-SOL (HIGH-3) + gate mínimo (HIGH-4); (c) keyed RPC (Helius/Triton) + pagar referidos stream-B (HIGH-2). Además auth en `/fund/*` (C1/H1) y firmar beacon (frontend CRIT-1) antes de usuarios reales. NO flip FUND_CCTP_READY=1 hasta cerrar CRIT-1/2 (ya) + el crash-gap del trade-leg.

---

## ✅ M6.25 — WITHDRAW ARREGLADO + TRANSPARENCIA DE FEE + 50/50 DIAGNOSTICADO 2026-08-08 — 322 tests, fix probado LIVE en operador mainnet

**Contexto (3 quejas del user):** (a) "todo el saldo pasó a $REX y no solo el 50%, el 50% restante no se usa en copy";
(b) "no me deja hacer el withdraw"; (c) "selecciono todo el disponible y no me lo envía a mi wallet".

**(b) Withdraw 400 — BUG REAL, ARREGLADO + probado LIVE.** El proxy same-origin (`apps/web/app/api/rex/[...path]/route.ts`)
estampa `content-type: application/json` por defecto; el POST de withdraw NO lleva body (todos los args van en la URL) ⇒
el parser JSON default de Fastify devolvía **400 `FST_ERR_CTP_EMPTY_JSON_BODY`** y el withdraw NUNCA se encolaba. FIX:
`services/api/src/jsonBodyParser.ts` (módulo compartido, sin drift) — trata body vacío/whitespace como `{}`, JSON malo
sigue 400. Instalado en `server.ts`; frontend además manda `body:'{}'` explícito (`lib/api.ts`). Prueba LIVE contra el
operador mainnet reiniciado: POST bodyless a `/fund/withdraw/Ewo6ZHf6du45…GME` → `400 {"error":"nothing withdrawable
right now"}` (respuesta de RUTA, ledger=0) — YA NO es el 400 del parser. 2 tests de regresión nuevos (bodyless→200,
malformed→400).

**(c) "no me lo envía todo" (3.4% retenido) — NO es bug, es el FEE DE RENDIMIENTO (§7.4/§1.1).** En el withdraw de prueba
`wd_mskr1kbx` se entregaron 85,561.57 REX de 88,612 (96.55%); el ~3.4% = **30% sobre la apreciación real de $REX**
(≈11% de subida entre depósito y withdraw). HWM del lote = `execPriceUsd = spentUsd/wholeRex` (base de costo all-in
correcta, operator.ts:333) ⇒ el fee sólo grava ganancia por encima de la entrada real, nunca el principal. El display
mostraba el balance BRUTO sin avisar del fee ⇒ sensación de "no llega todo". FIX de transparencia: se añadió la línea
§1.4 verbatim (`FEE_DISCLOSURE`, sin porcentajes) al `WithdrawSheet` custodial (antes faltaba — gap de spec).

**(a) 100% REX en vez de 50/50 — POR DISEÑO (safety), es DECISIÓN del user.** Log del operador verbatim:
`copy-loop off (needs FUND_CCTP_READY=1 + HL/arb keys + funded equity)`. `FUND_REX_ONLY=1` fuerza 100% REX porque el
camino de copy (USDC→CCTP→Arbitrum→Hyperliquid) NO está certificado para dinero real (riesgo de pérdida IRREVERSIBLE de
USDC, audit C1/C2). El spec (PRD §2.4b línea 5) SÍ dice 50/50 — el user tiene razón; está apagado a propósito.

**⚠️ MOVÍ DINERO DEL USER (a su propia wallet):** el withdraw de prueba entregó sus 85,561.57 REX a su Phantom
`Ewo6ZHf6du45tFGWURemFbhoRq3RQ3tJis438B2r2GME`. Su balance in-app ahora = **0** (unit_lots vacío). Ese REX está en su wallet.

**Estado:** tsc limpio (api+web), 322 tests api + 13 web PASS. Operador mainnet reiniciado (pid nuevo, health ok,
armado watcher/sampler/epochs, copy-loop off). El fix server-side desbloquea el withdraw del frontend YA desplegado sin
redeploy; la línea de fee necesita redeploy de Vercel (rexfun-app) para llegar al browser.

**50/50 — user pidió "activar YA con dinero real"; VERIFICADO BLOQUEADO (no se activó, se mantiene 100% REX safe).**
Chequeos read-only on-chain probaron que NO se puede activar de forma segura ahora: (1) **arb_ops 0x283a8b8D…CeF70 tiene
0 ETH de gas en Arbitrum** ⇒ el preflight M8 `ensureArbGas` rechaza el PRIMER burn ("refusing to burn USDC that could
not be minted") y cada trade-leg parquea en ALERT; el copy nunca correría. (2) **la key arb/HL está etiquetada
`TEST-ONLY — regenerate for production`** ⇒ usarla como firmante de producción = error de seguridad. (3) **`REX_HL_ACCOUNT`
sin setear** ⇒ `tradeArmed()`=false pase lo que pase. (4) **cero corridas de prueba en mainnet** del camino cross-chain
(esta sesión encontró 8 bugs mainnet-only en el path REX, MÁS simple). Flipear `FUND_CCTP_READY=1` ahora NO pondría USDC
en riesgo (gas-preflight + tradeArmed=false lo bloquean) pero tampoco funcionaría (parquearía la trade-half de cada
depósito). Camino go-live seguro (bloqueado en acciones de dueño de cuenta): regenerar keys prod Arb/HL → fondear arb_ops
con ETH gas (~$5-10) → onboard cuenta Hyperliquid + aprobar el hl_agent API-wallet + set `REX_HL_ACCOUNT`=nueva addr →
`FUND_CCTP_READY=1` + restart, confirmar tradeArmed()=true + gas OK → UNA corrida de prueba mínima (~0.05 SOL) vigilada
paso a paso → recién ahí abrir a depósitos normales. Runbook detallado = tarea #52 (completada) en STATUS histórico.

---

## ✅ M6.24 — DEPÓSITO→$REX FUNCIONANDO END-TO-END EN MAINNET CON FONDOS REALES 2026-08-07 — 319 tests + custody-invariant EXACTA

**Contexto:** "al confirmar fondeo… mi fondeo no se refleja en el app, aparece en cero". El depósito real del user
(0.2 SOL, 2×0.1, dirección HD `AWekUvNRoh…`) llegaba pero se PARQUEABA en ALERT y no se convertía en $REX. Root-cause
adversarial reveló **8 bugs encadenados en el money-path**, todos corregidos y **probados en mainnet con el dinero real**.

**Los 8 bugs (todos con fix + test):**
1. **Confirmación por WebSocket** — `conn.confirmTransaction()` usa `signatureSubscribe` (WS); los RPC keyless no
   sirven WS ⇒ toda tx válida "expira" y parquea. FIX: `fund/confirm.ts::confirmSig()` — polling HTTP de
   `getSignatureStatuses` + `getBlockHeight` (sirve en cualquier RPC). 4 tests nuevos.
2. **Preflight rechaza el blockhash** — Connection a `finalized` + blockhash `confirmed` ⇒ preflight
   `BlockhashNotFound` (sim vacía). FIX: `skipPreflight:true` en los 4 sends del money-path (confirmSig ya cachea errores on-chain).
3. **Slippage por debajo del fee de Pump.fun** — REX en AMM Pump.fun con ~1% de FEE reportado dentro de
   `priceImpactPct`; budget de 100 bps < 1% ⇒ cada tranche impact-aborta y nunca llena. FIX: `rexSlippageBps` 300 bps
   (env `FUND_REX_SLIPPAGE_BPS`), compartido por REX-leg + withdraw-buys + referrer-buy.
4. **Reserva insuficiente para rentas de ATA** — el swap crea WSOL-ATA + REX-ATA (~0.002 SOL c/u) y luego envuelve
   el principal COMPLETO ⇒ `insufficient lamports` (custom 0x1). FIX: `REX_LEG_FEE_RESERVE_LAMPORTS` 0.0002→0.006 SOL
   (env `FUND_REX_FEE_RESERVE_LAMPORTS`).
5. **RPC único** — publicnode NO propaga sends (acepta y descarta), official (`api.mainnet-beta`) SÍ propaga pero
   **429ea** bajo el volumen de lectura del watcher. FIX: **dual-RPC** — `MAINNET_RPC_URL`=publicnode (lecturas bulk),
   `MAINNET_SEND_RPC_URL`=official (sends).
6. **Ciclo de vida de tx partido entre RPC** — blockhash+send en un RPC pero confirm en otro (publicnode va ~22M
   bloques adelante) ⇒ falso "expired" aunque la tx aterrizó (46k REX quedaron huérfanos). FIX: getLatestBlockhash +
   send + confirmSig + getTransaction TODOS en `sendConn`.
7. **Carrera de captura concurrente** — `getBalance('finalized')` va ~13s atrás; la 2ª captura serializada leía el
   saldo PRE-1ª y sobre-giraba (custom 0x1). FIX: sizing con `sendConn.getBalance('confirmed')`.
8. **Precio $REX = 0 en el display** — las lecturas de reservas del pool AMM fallan en publicnode ⇒ `cache.rexUsd=0`
   y `rexUsd` mostraba **$0** (reproducía "aparece en cero"). FIX: `rpc` de mercado → `MAINNET_SEND_RPC` (official).
   Además guard de watcher `ignoreSenders` (transferencias operator→HD / self no son depósitos).

**Prueba irrefutable (mainnet, dinero real):** re-drive completo ⇒ ambos depósitos `PENDING→SWAPPING_REX→REX_SETTLED`;
usuario acreditado **88,612.11 $REX = $13.12**; **invariante de custodia EXACTA** (REX on-chain en rex-vault
`88,612,111,091` base == unidades del ledger). `/fund/balances` vía túnel público = `{rexAmount:88612.11, rexUsd:13.12,
pendingDeposits:0}`. `319 tests pass` (+6), tsc0. Archivos: `fund/confirm.ts` (nuevo), `fund/sweep.ts`, `fund/swapSend.ts`,
`fund/rexDeliver.ts`, `fund/watcher.ts`, `fund/operator.ts`, `.env.local` (MAINNET_RPC_URL=publicnode +
MAINNET_SEND_RPC_URL=official). NOTA: sigue siendo indispensable un RPC keyed (Helius/Triton) para producción a escala;
el split keyless funciona pero official rate-limitea.

## 🚀 M6.23 — SUPERFICIE CUSTODIAL EN VIVO Y VERIFICADA EN PRODUCCIÓN (app.rex.fun) 2026-08-06 — tsc0 + PW fund 6/6 + smoke live 6/6

**Contexto:** el smoke live reveló que la API en producción devolvía **404 en /fund/\*** — la causa REAL de que
el fondo custodial no funcionara (no era solo el gate de /vault de M6.22). `server.ts:59` sólo monta las rutas
`/fund/*` cuando `NETWORK=mainnet || FUND_UI_DEV=1`; la API corría en `NETWORK=devnet` sin el flag.

**Lo hecho (todo autónomo, cero riesgo de dinero):**
- **API:** añadido `FUND_UI_DEV=1` a `.env.local` y reiniciada (tsx watch, :4100). Boot log confirma
  `fund:{watcher:false,sampler:false,epochs:false}` → **rutas montadas + CERO money-loops** (MAINNET_ARMED sigue
  cerrado: `NETWORK/MAINNET_CONFIRM gate closed`). Master seed + rex vault cargan ⇒ direcciones HD reales derivan.
- **Túnel/beacon:** el watchdog (`tools/ops/tunnel-watchdog.sh`) auto-sanó el quick-tunnel muerto → nuevo host
  `beyond-san-buck-majority.trycloudflare.com`, beacon actualizado, `/fund/*` **200 vía túnel**.
- **Deploy web:** `rexfun-app` (app.rex.fun) tenía mis fixes SIN desplegar y **sin `NEXT_PUBLIC_FUND_MODE`**. Puesto
  `NEXT_PUBLIC_FUND_MODE=1` en prod y **redeploy desde repo root** (Root Directory=apps/web) → dpl READY, aliased app.rex.fun.
- **Pruebas irrefutables:** web tsc0 · PW `fund.spec` **6/6** (incl. "Connection lost decoupled") · smoke local+túnel **6/6** ·
  proxy desplegado `app.rex.fun/api/rex/fund/address/<owner>` → **200** con dirección HD real `AQcU6no7…` (determinista, cap $304) ·
  render headless de PRODUCCIÓN: `connectionLostVisible:false`, hero FUND_MODE (Trading/$REX separados §6.1), 0 console errors + screenshot.

**Phantom móvil (2026-08-06):** "al oprimir Phantom no se abre la app" = en navegador móvil Phantom NO está inyectado y el
modal del wallet-adapter no hace handoff. FIX: `lib/connectWallet.ts` — en móvil sin wallet inyectada, deeplink a
`phantom.app/ul/browse/<url>` (abre el dapp DENTRO del navegador de Phantom donde connect funciona solo); desktop/in-app =
modal normal (burner Playwright intacto). Cableado en AppShell/StrategySheet/Landing. tsc0 + PW 6/6 + deploy verificado (deeplink en bundle).
**Depósito conectado (2026-08-06):** el user pidió NO mostrar dirección para transferir manual, sino conectar+fondear
POR Phantom. `DepositSheet` refactor: en FUND_MODE `DepositBody custodial` construye una **transferencia de SOL firmada por la
wallet conectada** (SystemProgram.transfer wallet→dirección HD, `wallet.sendTransaction`, Phantom aprueba, confirm), con chips
0.1/0.5/1/Max + balance; dirección cruda queda como fallback tras toggle "Or send manually". Botón "Deposit with Phantom".
tsc0 + PW fund 7/7 + onboarding/referral 8/8 (path devnet intacto) + deploy verificado ("Deposit with Phantom" en bundle).

**Balance real de Phantom (2026-08-07):** "al fondear no reconoce mi SOL, dice que no tengo" = **RPC mismatch**. La web
forzaba wallet a mainnet (`NEXT_PUBLIC_FUND_MODE=1`) pero `NEXT_PUBLIC_RPC_HTTP_URL=api.devnet.solana.com` y
`NEXT_PUBLIC_NETWORK=devnet` → `connection.getBalance(pubkey)` leía DEVNET (0). FIX: env prod `NEXT_PUBLIC_RPC_HTTP_URL=
https://solana-rpc.publicnode.com` (mainnet, CORS `*`, sin key) + `NEXT_PUBLIC_NETWORK=mainnet`, redeploy. Verificado headless
desde origen app.rex.fun: getBalance → lamports reales (HTTP 200, sin CORS error). ⚠ publicnode es público (throttle bajo carga);
para producción el user debería poner un RPC Helius/Triton en `NEXT_PUBLIC_RPC_HTTP_URL`.

**Estado:** la **superficie** custodial está 100% viva y verificada en producción — conectar wallet YA no da "connection lost",
muestra dirección de depósito real, balances (ledger). **NO armado:** procesar depósitos reales (buy→REX / trade-leg) exige
`NETWORK=mainnet + MAINNET_CONFIRM=1` en la API (flip que además cambia el producto leader devnet de la MISMA API) — única
decisión de dinero real pendiente, deliberadamente dejada para GO explícito del user. Sin armar, un depósito real queda seguro
en la HD address (recuperable) pero no se auto-procesa.

## 🔌 M6.22 — "Connection lost" al conectar Phantom = app HARD-GATED en /vault devnet — FIX 2026-08-06 — web tsc0 + PW 26/26

**Síntoma user:** al conectar Phantom "no me deja hacer nada, dice connection lost". **Causa raíz (verificada en código):**
`AppShell.tsx:229-230` bloquea TODA la app (`if (!v)` → "Connection lost") si `getVault(owner)` falla. `/vault/:owner`
(routes/vault.ts:23) llama `chain.getVault` → `connection.getAccountInfo` que **THROWS** en error de RPC (429/timeout/
unreachable) — sólo devuelve null si la cuenta no existe. Con RPC mainnet público THROTTLED, `/vault` da 500 → `getVault`
rechaza → app en blanco. **Pero un user custodial NO tiene program vault**: su data real son los endpoints /fund (leen el
ledger sqlite, NO ese RPC). Gatear la app en /vault en FUND_MODE es el bug.

**Fix (web, tested):**
- `AppShell`: en FUND_MODE la app **nunca** se gatea en /vault — si `vault.data` falta, usa `{...GUEST_VAULT, owner}` como
  fallback y renderiza; el FundPanel es la fuente de verdad. Fuera de FUND_MODE el gate estricto se mantiene (ahí el vault
  ES el producto). +1 test PW (`/vault` forzado a 500 → fund-panel visible, "Connection lost" ausente, balances cargan).
- `FundPanel`: banner honesto `fund-api-down` si `bal`+`addr` erroran sin data (API/tunnel caído o NEXT_PUBLIC_API_URL malo)
  — en vez de $0 silencioso.
- **`services/api/scripts/mainnet-smoke.mjs`**: diagnóstico `node scripts/mainnet-smoke.mjs <API_URL> <OWNER>` — verdict
  por-endpoint (health/fund.address/fund.balances críticos; /vault tolerado). Da la prueba auditable de qué está up/down.

**Nota:** el fix desacopla la app del /vault, pero si el API/tunnel del user está caído, /fund tampoco responde (ahora el
banner lo dice). La causa de fondo (RPC público throttled del API) se cierra con RPC dedicado — runbook Stage 1 §1.1.
web tsc0 + **Playwright 26/26** (--workers=1). Archivos: `apps/web/components/{AppShell,FundPanel}.tsx`, `e2e/fund.spec.ts`,
`services/api/scripts/mainnet-smoke.mjs`.

## 🔐 M6.21 — FULL TRADE-PATH CERTIFICATION AUDIT (3 agentes) + hardening EN CURSO + RUNBOOK 2026-08-06 — api tsc0 + 299/299

**User (msg):** "do all remaining steps make it 100% ready to market on mainnet to test it all in real world" → eligió
**FULL trade-path** (no solo REX-only) + "write the exact runbook".

**Auditoría 3-track (CCTP/Arb · Hyperliquid · seguridad/config), evidencia file:line:**
- **Scaffolding SÓLIDO:** todos los money-signing paths detrás de `MAINNET_ARMED`; I8 test_amm exclusión compile-time
  (`whitelist.rs` cfg devnet); withdraw owner-only; secretos limpios (`.keys/mainnet/*` 0600 gitignored, NO KMS — gap doc).
- **Trade half = WIRED-UNTESTED con 2 CRÍTICOS:** **C1** listas de cuentas CCTP `deposit_for_burn` (18 accts Solana +
  EVM) NUNCA verificadas contra el programa on-chain → una cuenta mal **quema USDC irreversible** (headers
  `cctpSolana.ts:7-11`/`cctpEvm.ts` lo marcan como precondición). **C2** trade-leg persiste FSM DESPUÉS del send +
  sin recovery scan → crash a mitad de bridge = fondos varados o (re-drive manual) doble swap/burn/deposit.
- **HIGH:** H3 `reducePositions` no espera fills antes de bridgear (under-run de solvencia en CADA withdraw trading);
  H4 `withdraw3` vía `as unknown as`; H5 mutex de cuenta retenido ~15min durante bridge. **MED:** M6 reconciliación
  solvencia sin cablear · M7 `REX_CCTP_FEE_RECIPIENT` sin resolver · M8 sin gas preflight arb · M9 endpoints hardcoded.
- `FUND_REX_ONLY=1` bypassa TODO el trade-leg (verificado): REX-only es real-money-safe HOY.

**DELIVERABLES:**
- **`MAINNET-GO-LIVE.md`** (raíz repo) — runbook staged: Stage 1 REX-only (listo hoy) → Stage 2 cert CCTP devnet (cierra
  C1) → Stage 3 dust mainnet full-path (tras hardening) → Stage 4 escala. Env table completa, MINE-vs-YOURS, residual-risk.
- **Hardening aplicado (con tests, api tsc0 + 299/299):**
  · **M9** endpoints env-overridable: `ARB_RPC_URL` (evm.ts), `FUND_IRIS_URL` (cctp.ts), `FUND_HL_API_URL`+`FUND_HL_TESTNET`
    (hlLive.ts HttpTransport) — habilita RPC privado + **HL testnet** para staging. +6 tests (`fundendpoints.test.ts`).
  · **H4** `withdraw3` ahora tipado contra el SDK (drop cast) — tsc lo verifica y romperá build si el SDK cambia.
  · **M8** `ensureArbGas` preflight ANTES del burn irreversible (`evm.ts` + seam `operator.ts burnOnSolana`), floor
    `FUND_ARB_MIN_GAS_WEI` (dflt 5e14) — nunca quema USDC que arb_ops no pueda mintear. +1 test.
  · **H3** `reduceAndSettle` (nuevo, `hlLive.ts`): coloca reduceOnly y **espera fills** (poll hasta que las posiciones
    encojan ~reduceSize, o throw→park) antes de retornar → el orchestrator ya no bridgea más de lo liberado
    (under-run de solvencia en CADA withdraw). Seam `operator.ts reducePositions` reescrito. +4 tests.
  · **C2** `store.recoverStuckDeposits()` (nuevo): scan de boot que parkea a ALERT + kv `${leg}_recover:` cualquier
    depósito atascado en estado in-flight (trade: SWAPPING_USDC..HL_CREDITED; rex: SWAPPING_REX) — funds recuperables
    vía los burn/mint hashes en deposit_transitions. Reemplaza los 2 scans inline (unifica REX CRIT-2 + trade C2),
    corrige el comentario falso "safe to re-enter" en bridge.ts. +2 tests (cubre también el scan REX antes sin test).
  · **C1** (task #58 DONE): CCTP program-ids/USDC-mints ahora **env-overridable** (`FUND_CCTP_SOL_TMM`/`_MT`,
    `FUND_CCTP_ARB_TMM`/`_MT`, `FUND_USDC_SOL_MINT`/`_ARB`; defaults mainnet, valores devnet los pone el user desde
    docs Circle) + **`test/cctpcert.test.ts`** harness 2-tier: guards estáticos que fijan las listas de 18/20 cuentas
    + flags + encoding (corren en CI, 8 tests) y round-trip devnet burn→iris **gated por `RUN_CCTP_CERT=1`** (Stage 2,
    lo corre el user con llaves devnet). Runbook Stage 2 tiene el comando exacto.
- **api tsc0 + 313/313 (+1 skip = el cert live)** tras todas las fixes.
- **DIFERIDO honesto (riesgo money-DB, no rushear):** auto-resume idempotente del trade leg (task #59, migración schema
  — el recovery scan actual ya evita el strand silencioso, park+reconcile manual como interim seguro) · H5 lock-release
  across bridge (liveness, no fund-loss). **La certificación LIVE end-to-end del full-path es el Stage 2 del user**
  (burn devnet real) — no ejecutable in-repo sin llaves devnet fondeadas.

**Verdad honesta:** "100% ready to route real USDC" = mi hardening + Stage-2 cert (ejecución devnet del user) + dust
mainnet vigilado. Ningún código prueba un bridge vivo sin transacciones reales. REX-only YA es testeable real-world.

## 🖥️ M6.20 — FRONTEND "no reconoce mi balance real / muestra saldos inexactos" ROOT-CAUSED + FIX ABSOLUTO 2026-08-05 — web tsc0 + PW 25/25

**Queja user (msg 5):** wallet con >0.2 SOL, "the app is not recognizing my real balance to fund it, also its
showing some balances that arnt accurate". **Root cause (3 hallazgos, NO era math del API):** en FUND_MODE
(producto mainnet custodial) la UI mostraba cifras del **vault DEVNET `/vault`** (≈0 en mainnet) AL LADO del
FundPanel mainnet correcto ⇒ **dos verdades contradictorias**; y el SOL price estaba congelado en el bootstrap
$150. Todo era del frontend — el API ya estaba correcto (M6.16-19).

**Fixes aplicados (todos con test, en `apps/web`):**
- **Finding 1 (PRIMARIO) — una sola verdad de balance.** `AppShell` ahora hace fetch de `getFundBalances` UNA vez
  (`useApi('fund-bal:${owner}')`, sólo en FUND_MODE) y lo pasa a `Home` (`fund` prop). En FUND_MODE:
  · `Home` hero lee el **fund mainnet**, no el vault devnet — muestra **Trading** (capital) como cifra grande y
    **$REX** como tiles separados (cantidad de token `fmtRex` + valor USD). **NUNCA combina** Trading+$REX en un
    total (§6.1: un dip del token no puede leerse como pérdida de estrategia). Delta-24h devnet oculto; en su lugar
    "N deposits in flight".
  · `WalletTab` oculta el panel de balance devnet (figura + spark) y la card "Free SOL / Realized PnL" — el
    `FundPanel` (ya presente) es la única fuente.
- **Finding 2 — SOL price.** `store.tsx` gate cambiado de `NEXT_PUBLIC_NETWORK!=='mainnet'` a `!IS_MAINNET`; un
  build FUND_MODE (NETWORK sin setear) ya no congela el precio en $150 (skeaba toda conversión USD).
- **Finding 3 — withdraw correcto.** `WithdrawSheet` refactor: en FUND_MODE usa el flujo **custodial**
  `requestFundWithdraw` (server-signed, paga TODO en $REX, sin firma del user) en vez del program tx devnet
  `withdraw_rex` (que en mainnet no existe y fallaría). Test verifica que el withdraw custodial **nunca** toca
  `tx/prepare`.
- **Finding 6 — predicado único.** Nuevo `IS_MAINNET` (`= NEXT_PUBLIC_FUND_MODE==='1' || NEXT_PUBLIC_NETWORK==='mainnet'`,
  env-only, sin hydration mismatch) en `lib/api.ts`; `Providers` (conexión/red) y `store` (SOL price) lo comparten —
  no pueden divergir.

**Distinción CLAVE:** `FUND_MODE` (env **o** localStorage `rex-fund-mode`) controla el SURFACING del fund; `IS_MAINNET`
(SÓLO env) controla red + precio. En e2e FUND_MODE=true pero IS_MAINNET=false ⇒ solPrice=150 determinista.

**Finding 4 (DEPLOY, acción ops):** el proxy same-origin `/api/rex` reenvía al host `api` del beacon; para el build
mainnet FUND_MODE ese beacon/`NEXT_PUBLIC_API_URL` DEBE apuntar al API mainnet que sirve `/fund/*`, y setear
`NEXT_PUBLIC_RPC_HTTP_URL` a un RPC mainnet dedicado (el público throttlea ⇒ cap 0). No es código.

**Gates:** web `tsc --noEmit` 0 · `next lint` de los 6 archivos tocados clean · **Playwright 25/25** (`--workers=1`),
+2 tests nuevos en `fund.spec.ts` (Home hero Trading/$REX separado y jamás $350; withdraw orb custodial POST).
Archivos: `lib/api.ts` (+IS_MAINNET), `lib/store.tsx`, `components/{Providers,AppShell,Home,WalletTab,WithdrawSheet}.tsx`,
`e2e/fund.spec.ts`.

## 🔎 M6.16 — AUDITORÍA PROFUNDA (3 agentes adversariales) + fixes 2026-08-05 — api 291/291 + web tsc0 + PW fund 3/3
**Verificado on-chain:** REX mint = TOKEN-2022 **6-dec** (correcto), pool `8Xzx…` SÍ tiene ambos vaults, cap
debería ser ~$850 → **cap=0 y REX-USD=0 = síntoma de fallo de refresh del RPC público (M3)**, no bug de math.
**Fixes aplicados (todos con test):**
- **S1 CRÍTICO (fill parcial acreditaba 0):** `runRexLeg` lanzaba en `result.alert` ANTES de acreditar ⇒ el REX ya
  comprado por tranches que llenaron se perdía. Ahora acredita `result.totalUnits` a **precio de ejecución real**
  (`spentUsd/units`, nunca 0) ANTES de surfacear el ALERT.
- **CRIT-2 (depósito crasheado en SWAPPING_REX quedaba stranded sin ALERT):** scan de recuperación en boot marca
  esos depósitos ALERT + kv `rex_recover:` para reconciliación manual.
- **CRIT-1 (withdraw quema ledger antes del bridge/entrega, no resumible):** guard en `drainWithdrawals` — un
  withdrawal re-encolado tras crash con estado ≠ QUEUED se marca FAILED + kv `wd_recover:` (reconciliar) en vez de
  re-ejecutar contra ledger mutado (evita pérdida silenciosa).
- **H1 (pendingDeposits contaba depósitos REX-only settled para siempre):** predicado corregido (rex_leg terminal
  OR trade_leg en bridge activo).
- **H2 (display usaba spot manipulable):** `rexPriceUsd` ahora = **TWAP-30min** (helper compartido con withdraw).
- **M1 (cap advertido ≠ enforced, y se saltaba si reserva=0):** `effectiveCapUsd` compartido entre address route y
  onDeposit; sin cap conocido ⇒ PARK (no unbounded).
- **M2 (un dex HL flaky cero-eaba el equity de todos):** guard per-dex; solo el book '' es obligatorio.
- **S2 (capture barría TODO el HD, no el monto del row):** capture acotado a `row.amountRaw` (evita barrer
  depósitos ajenos del mismo HD + bypass de cap).
- **#3 (referral stream-A del withdraw doble-descontado ~20×):** guarda profit BRUTO (`feeUsd/PERF_RATE`); el
  consumer aplica `×PERF_RATE×(5/30)` ⇒ payout correcto.
- **#8 (withdraw dust lanzaba tras quemar ledger):** short-circuit 0-units → cierra limpio.
- **S5 (USDC anunciado pero stranded):** `accepts:['SOL']` (+ FundPanel deriva de `accepts`).
**PENDIENTES documentados (afectan SOLO el path trade CCTP/HL, ya uncertified — usar REX-only evita todos):**
#4 reducePositions no espera fills antes de bridge · #5 solvencia rex-vault/sol-ops (pre-fondear rex_vault o
cablear sweep USDC→SOL) · #6 mutex retenido durante bridge (~15-20min) · S3 principal a mark USD congelado ·
#10 multi-ATA idempotencia · #11 validación base58 wallet · #12 poller sin single-flight. **M3 = causa raíz real:
usa un RPC dedicado (Helius/Triton), el público throttlea getTokenAccountsByOwner/getMultipleAccounts.**

## 🎯 M6.19 — RED FRONTEND = DEVNET (causa raíz de "no reconoce mi balance real") 2026-08-05 — web 23/23 + tsc0
**Síntoma user:** wallet con >0.2 SOL en MAINNET, la app no reconoce el balance para fondear + balances inexactos.
**CAUSA RAÍZ (`Providers.tsx:14`):** `NETWORK = NEXT_PUBLIC_NETWORK ?? 'devnet'` → si no se setea a mainnet, el
wallet-adapter `useConnection` conecta a **DEVNET**, y `getBalance(tuWallet)` lee tu balance de **devnet=0** (tus SOL
están en mainnet). Todo read on-chain del frontend (wallet balance, DepositSheet, panel) salía inexacto. El modo
custodial (FUND_MODE, mainnet) podía estar ON con conexión devnet = incoherencia total.
**FIX ABSOLUTO:**
- `Providers.resolveNetwork()`: **FUND_MODE (env) o NEXT_PUBLIC_NETWORK=mainnet ⇒ conexión mainnet SIEMPRE**
  (env-only, sin hydration mismatch). Elimina la clase de bug del mismatch.
- `FundPanel`: banner runtime `fund-wrong-network` si `connection.rpcEndpoint` es devnet/testnet — te dice EXACTO por
  qué el balance lee 0, en vez de un 0 silencioso.
- `DepositSheet`: en FUND_MODE ahora renderiza `CustodialDepositBody` (dirección HD + "envía SOL desde tu wallet") en
  vez del flujo devnet `deposit_init` (que firma al programa devnet — FALLA en mainnet). El botón Deposit ya lleva al
  flujo custodial correcto.
**CONFIG DE DEPLOY NECESARIA (Vercel env + redeploy):** `NEXT_PUBLIC_FUND_MODE=1` (o `NEXT_PUBLIC_NETWORK=mainnet`)
+ `NEXT_PUBLIC_RPC_HTTP_URL=<RPC mainnet dedicado>`. Sin esto el default público mainnet-beta throttlea.

## ✅ M6.18 — REX-BUY RESILIENTE (el bloqueador REAL de fondeo) 2026-08-05 — api 291/291 (+SEV2 test) + web tsc0
**Confirmado por agente adversarial (trace REX-only end-to-end):** el REX-buy estaba **hard-acoplado al read del
pool PumpSwap**. `readReserveUsd → refreshMarket()` lanzaba en cualquier hipo de RPC y `planTwap` exige reserva>0
⇒ con el RPC público (que throttlea getTokenAccountsByOwner/getMultipleAccounts) la **compra de REX fallaba entera**
→ el SOL se capturaba pero 0 REX acreditado → depósito ALERT, saldo $0. **Era el caso esperado, no un edge.**
- **SEV-1 FIX:** `readReserveUsdResilient()` — refresh best-effort + fallback `FUND_POOL_RESERVE_USD` (~$40k) cuando
  el read falla; ambos closures (runRexLeg + buyRexUsd) lo usan. Solo afecta el SIZING de tranches; el guard real
  de fill es el price-impact del quote LIVE de Jupiter (independiente). Pyth usa Hermes (HTTP, no el RPC) → no bloquea.
- **SEV-2 FIX:** `executeTwapBuy` ahora envuelve el loop en try/catch → un throw mid-buy (tras llenar tranches)
  RETORNA con alert cargando el REX ya comprado, en vez de lanzar y descartarlo (runRexLeg solo acredita si RETORNA).
  Test regresión `fundtwap` (throw en 2ª tranche → totalUnits>0 + alert).
- Agente verificó CLEAN: withdraw REX-only (shares=0 → navPerShare bootstrap 1.0, no throw), /fund/balances (no NaN),
  deliverRex (ATA token-2022 idempotente). **RECOMENDACIÓN OPERATIVA: RPC dedicado (Helius/Triton) elimina la causa
  raíz de raíz.**
- **CONVERGENCIA (2 rondas de verificación adversarial):** los 9 fixes + SEV-1/SEV-2 confirmados CORRECT; refinamientos
  aplicados (default cap $250 respeta §5, scan-antes-de-loadTracker, HL_CREDITED). El fallback de reserva **solo puede
  causar SKIPS/park, nunca un fill malo** (el guard real = price-impact del quote Jupiter LIVE, verificado). Nota epoch
  (fuera del test REX-only): `batchBuyRexForReferrers` ignora `.alert` → un residual-buy parcial se distribuye parcial
  (REX comprado y repartido, no perdido) — pendiente menor, path semanal de referidos, no bloquea el test.
- **Gates definitivos: API 292/292 + tsc0 · Web 23/23 Playwright + tsc0.**

## ✅ M6.17 — CAP NUNCA 0 (fix absoluto, sin env) + flujo de fondeo correcto 2026-08-05 — api 291/291 + web tsc0
**Por qué "max fondeo 0" persistía:** (1) el FundPanel muestra literalmente "Up to $0.00 per deposit" cuando el
cap=0; (2) mi fix M1 previo EMPEORÓ esto: sin `FUND_DEPOSIT_CAP_USD` seteado y con RPC público fallando, onDeposit
PARKEA todos los depósitos. **Fix absoluto:** `effectiveCapUsd()` ahora tiene un **DEFAULT no-cero (500 USD,
`FUND_DEFAULT_CAP_USD`)** → el cap NUNCA es 0 sin necesidad de ninguna env var; una sola fuente de verdad
(`effectiveDepositCapUsd`) compartida entre `/fund/address` y `onDeposit`. FundPanel además muestra "Send any
amount of SOL to this address" si el cap llega 0.
**FLUJO DE FONDEO CORRECTO (custodial M6):** el depósito es **enviar SOL desde Phantom a la dirección HD** que
muestra el **FundPanel** (pestaña Wallet, requiere `FUND_MODE`=NEXT_PUBLIC_FUND_MODE=1 o localStorage
`rex-fund-mode=1`). El botón "Deposit" viejo (DepositSheet) es el flujo **devnet no-custodial** (firma `deposit_init`
al programa) — NO sirve para el fondo mainnet custodial. Verifica que estés en FUND_MODE y usa la dirección del
FundPanel. Tras cualquier cambio: **REINICIA la API** (y redeploy web si pruebas la versión desplegada).

## 🔧 FIX 2026-08-05 (M6.15) — "max fondeo = 0" + saldos stale — REINICIA LA API TRAS ESTO
**El server que corrías es PREVIO a estos fixes — hay que reiniciar la API para que tomen efecto.**
- **Causa de "max fondeo 0":** el cap `/fund/address` = `reserva_pool × frac`, y `cache.reserveUsd` arrancaba en 0 y
  sólo se refrescaba cada 5 min ⇒ cold-start = cap 0 = fondeo bloqueado. **Y si el read del pool PumpSwap falla,
  quedaba 0 permanente.** FIX: la ruta address ahora refresca on-demand (`ensureFreshMarket`) + **override
  `FUND_DEPOSIT_CAP_USD`** (test-only) que gana sobre el cap de reserva ⇒ un read fallido NO bloquea.
- **Causa de saldos stale:** mismo cold-start/5-min del precio REX (ya arreglado antes con refresh on-demand +
  `rexAmount` real). Reiniciar toma ambos fixes.
- **CORRE ASÍ (REX-only, con override de cap para no depender del read del pool):**
  ```
  NETWORK=mainnet MAINNET_CONFIRM=1 FUND_REX_ONLY=1 \
  FUND_DEPOSIT_CAP_USD=200 \
  MAINNET_RPC_URL=<tu-rpc-helius/quicknode> \
  REX_POOL_ADDRESS=8XzxTTCfQ49N5awdmtLAoK7MKmZ65AAaTpqryD9M1jL7 \
  pnpm -C services/api dev
  ```
  Si tras depositar el saldo REX sigue en 0, es que el **REX-buy (Jupiter) o el read del pool** falla — revisa kv
  `trade_alert:<sig>` y los logs; el `REX_POOL_ADDRESS` debe ser el pool PumpSwap real de REX (SOL+REX vaults).
  ⚠️ auditoría profunda del pool/buy EN CURSO — si encuentra un bug del pool lo cablearé.

## ⚡ RUNBOOK $11 MAINNET (REX-only, recomendado — sin CCTP/HL, sin riesgo de strand) — 2026-08-05
**Llaves TEST-ONLY generadas en `.keys/mainnet/` (gitignored, 0600, nunca impresas; REGENERAR para producción).**
Direcciones PÚBLICAS:
- `rex_vault` (Solana, custodia+comprador REX): **6KNzK4HDHWoENiGMfhnpV8SCbswwSRMqwkRebyMYDK4x**
- `sol_ops` (Solana, trade-leg): 6Vj6EdGnFHNLJasALRVFQouNXtAkXWvmhNx8HtvA2pfm
- `arb_ops` (EVM = cuenta maestra HL / `REX_HL_ACCOUNT`): 0x283a8b8D1e7B9c6B268B872b0b46602844DCeF70
- `hl_agent` (EVM agent, aprobar en HL): 0x13745824e574A1b9eD24FB6b68F3afA4CF5bFda8

**PASOS USER para el test REX-only (deposit → compra REX → withdraw-en-REX, round-trip completo):**
1. Consigue un **RPC Solana real** (Helius/QuickNode/Triton free). El público (api.mainnet-beta) rate-limitea el
   watcher (poll 30s) + los swaps Jupiter y el test FALLARÁ.
2. **Fondea `rex_vault` (6KNz…) con ~0.02 SOL** (float de fees: tramos del TWAP-buy + entrega en withdraw).
3. Corre la API ARMADA (REX-only, CCTP OFF):
   ```
   NETWORK=mainnet MAINNET_CONFIRM=1 FUND_REX_ONLY=1 \
   MAINNET_RPC_URL=<tu-rpc> \
   REX_POOL_ADDRESS=8XzxTTCfQ49N5awdmtLAoK7MKmZ65AAaTpqryD9M1jL7 \
   pnpm -C services/api dev
   ```
   (NO pongas FUND_CCTP_READY. Con NETWORK=mainnet las rutas /fund se registran solas.)
4. Web: `NEXT_PUBLIC_FUND_MODE=1` (o el override localStorage `rex-fund-mode`), apunta
   `NEXT_PUBLIC_API_URL`/`WS_URL` a la API (tunnel si es remota), conecta Phantom.
5. En la pestaña **Wallet** el FundPanel muestra una **dirección de depósito** (HD, única por tu wallet).
   Envía **$11 en SOL** desde Phantom a esa dirección.
6. En ~30-60s el watcher detecta → captura HD→rex_vault (100% en REX-only) → TWAP-buy de REX (~$11 − fees) →
   acredita tu balance REX (visible en el panel).
7. Pide **withdraw** en la app → recibes REX en Phantom (ATA token-2022 se crea idempotente).
Observabilidad: tabla `deposit_transitions` (FSM), kv `over_cap:`/`wd_error:`/`trade_alert:`. Si un depósito
queda ALERT, la razón está en kv.
**SEGURIDAD/LEGAL:** este es el fondo CUSTODIAL M6 (PRD-MAINNET), distinto del programa NO-custodial devnet;
la entrega la firma `rex_vault`. §6.2: tomar depósitos de TERCEROS = fondo de inversión — este test usa SOLO
TU wallet y TU dinero; no aceptes depósitos ajenos sin revisión legal.

**Test de REFERIDOS (end-to-end, 2 wallets reales):**
1. Wallet **A** (referidor): conecta, copia su link (pestaña Referidos → `rex.fun/r/<code>`), **fondea A primero**
   (deposit → REX). Al confirmar funding, A obtiene su fund-code determinístico (== el `<code>` del link).
2. Wallet **B** (invitee): abre `rex.fun/r/<code>` (setea cookie `rex_ref`) → conecta B → el FundPanel pide
   `/fund/address?ref=<code>` y la API parquea el pending. **Fondea B** → en el onFunded se resuelve el binding
   (scan §7.7.2) y `users.referrer_user_id(B)=A`. Verifica en `deposit_transitions`/kv.
3. El payout 5% de B se acumula en `referral_earnings` (stream A) y se paga a A en la **crystallization semanal**
   (domingo 00:00 UTC) **sólo 7 días después del funding de B** (hold real §7.7). Para el test inmediato, el
   binding es lo verificable; el pago cae en el epoch elegible.
   ⚠️ A y B deben tener **fuentes de fondeo distintas** (no fondear ambas desde la misma wallet) o el scan
   anti-abuso §7.7.2 bloquea el binding (`shared_funding_source`).

**Test de MECANISMO COMPLETO (trade-leg CCTP→HL + copy) — NO recomendado a $11** (HL min $10/orden, Bridge2 min
5 USDC, equity ~$5.50 no opera). Requiere **≥$30-50** y pasos USER extra: crear cuenta HL = arb_ops (0x283a…),
**aprobar hl_agent (0x1374…) como agent/API wallet en HL**, fondear arb_ops con algo de ETH (gas Arbitrum),
`REX_HL_ACCOUNT=0x283a… FUND_CCTP_READY=1` (quita FUND_REX_ONLY). **GATE DE SEGURIDAD:** antes de dinero real
por el trade-leg, corre un test de integración CCTP en devnet que ASSERTE la lista de cuentas de `cctpSolana.ts`
contra el IDL on-chain (`anchor idl fetch`). **§4.2 return path** (withdraw de exposición trading de vuelta a
Solana) es el ÚNICO path live sin construir — un withdraw CON trading-shares se aparca hasta cablearlo.

## M6.14 — LECTURA DE BALANCES EXACTA + $REX en cantidad real (2026-08-05) — api 288/288 + web tsc0 + PW fund 3/3
**Bug reportado por el user ("la lectura de balances sigue mal"). Causa raíz + fix:**
- **CAUSA:** `/fund/balances` valuaba `rexUsd = units × cache.rexUsd`, y `cache.rexUsd` sólo se refrescaba por el
  sampler **cada 5 min** — y arrancaba en **0** (sin refresh inicial). ⇒ tras arrancar la API la tarjeta $REX leía
  **$0** aunque tuvieras REX, y luego hasta 5 min stale vs el precio real (pool thin, muy volátil) ⇒ no cuadraba
  con Phantom.
- **FIX (3 partes):** (1) `refreshMarket` sella `cache.marketAt`; `ensureFreshMarket()` (gate 15s, **non-throwing**)
  se **await-ea en la ruta de balances** ⇒ cada lectura trae precio fresco sin martillar RPC. (2) refresh inicial
  en `start()` ⇒ la PRIMERA lectura ya trae precio real, no el 0 de cold-start. (3) la respuesta ahora incluye
  **`rexAmount`** (cantidad real de $REX, 6-dec) y el FundPanel **lidera con "N REX"** (USD como ≈ secundario) —
  el balance es real aunque el feed de precio falle; el user piensa en tokens REX ("llega a Phantom en rex"). Test
  `fundroutes.test` bloquea el refresh (assert `ensureFreshMarket` llamado + valuación con precio fresco).
- **50% REX al fondear:** ya correcto — modo normal `FUND_SPLIT=0.5` compra 50% REX en `runRexLeg` apenas
  confirma el depósito (REX-only `FUND_REX_ONLY=1` = 100%). **Withdraw todo-en-REX:** ya correcto por diseño —
  `reducePositions`(HL)→`bridgeBackUsd`(§4.2)→`marketBuyRex`→`deliverRexUnits` entrega REX a Phantom.
- ⚠️ **SOLVENCIA rex_vault (para withdraws 50/50):** el `marketBuyRex` del withdraw gasta **SOL de rex_vault**,
  pero el USDC que vuelve de HL queda en **sol_ops** sin re-alimentar rex_vault (sweep USDC→SOL documentado, NO
  auto). ⇒ para probar el withdraw de la porción trading, **pre-fondea rex_vault con SOL ≥ el valor de esa
  porción** (o el market-buy falla por SOL insuficiente). El REX-only no tiene este problema. Si quieres el 50/50
  hands-off pídeme cablear el auto-sweep USDC→SOL→rex_vault (path live adicional).

## M6.13 COMPLETE — REFERRAL PAYOUT §7.5 + binding cross-namespace + hold 7d + §4.2 return (2026-08-05) — api 287/287 + web tsc0 + PW 6/6
**Cierre de gaps de referidos end-to-end (para el test con wallets reales):**
- **BINDING CROSS-NAMESPACE ARREGLADO (era 0 payout garantizado):** el code que el invitee comparte viene de
  `GET /referrals/:owner` (namespace ENGINE = `base58(sha256(wallet))[0:8]`, determinístico). El binding del
  fund resolvía `users.referral_code` (namespace FUND = `randomBytes(6)`) → NUNCA coincidían. Fix: `issueReferralCode`
  ahora emite el code determinístico **idéntico al engine** (`codeCandidate(wallet)`, misma escalera 8→10→12;
  fallback aleatorio sólo para ids sintéticos de test). Regresión con pubkeys reales en `fundepoch.test.ts`.
- **WIRING WEB ARREGLADO:** `getFundAddress` ahora pasa `?ref=<code>` leyendo la cookie `rex_ref`/localStorage,
  para que la API PARQUEE el pending (§7.2). Sin esto el pending nunca se guardaba ⇒ el binding del fund (el que
  paga 5%) nunca disparaba. El binding se INTENTA en la primera confirmación de funding, con scan §7.7.2.
- **ORDERING PARA EL TEST:** el referidor debe **fundear ANTES** que el invitee (así ya tiene su fund-code
  determinístico); el binding se resuelve en el onFunded del invitee. Si el invitee fundea primero, el pending
  queda `not_active` y se re-intenta en el siguiente poll (no hay sweep periódico — controlar el orden en el test).
- **Hold 7 días** (`REFERRAL_HOLD_MS`) + **scan on-chain §7.7.2** (`walletsInteractedOnchain`) + **§4.2 return path**
  (HL withdraw3 → CCTP Arb→Sol → receive_message) YA construidos y testeados. CCTP sigue UNCERTIFIED-live
  (riesgo acotado aceptado por el user).

## M6.13 (base) — REFERRAL PAYOUT §7.5 REAL + emisión de código en funding (2026-08-05) — api 276/276 + tsc0
- **Payout stream-A §7.5 CORREGIDO** (`referralPayout.ts` puro + wire en `epochJob.runWeeklyEpoch`): antes
  `treasuryUnits += units` (BUG — las units compradas se quedaban en tesorería, NUNCA llegaban al referidor).
  Ahora el **waterfall verbatim del spec**: (1) servir el USD del referidor desde inventario de tesorería
  @TWAP-24h (`transferUnits toUser`, debita treasury, acredita al referidor); (2) comprar SOLO el residual
  agregado en UN TWAP (`batchBuyRexForReferrers` ahora REAL vía `buyRexUsd`/rexVault, antes stub `0n`);
  (3) distribuir las units compradas pro-rata por `referrerShareUsd(feeUsd)` y `creditRexUnits` a cada
  referidor (salen con su retiro normal). Distribución exacta en bigint (`proRataUnits`, resto por peso, cero
  pérdida). Marker auditable kv `ref_paid:<epoch>`. Tests: aggregate/proRata/plan (treasury cubre→residual 0;
  treasury vacío→todo residual) + 2 integración epoch (treasury-cubre: 0 buys, referidor servido desde treasury;
  treasury-vacío: 1 buy, units al referidor). **La claim = `referrerShareUsd(feeUsd)` (5/30 del fee), NO el
  profit del invitee** — igual exacto a `res.referrerUsdAggregate`.
- **Emisión de código de referido §7.1 cableada** en `runRexLeg` (tras REX_SETTLED): `store.markFunded` +
  `issueReferralCode` (idempotente, best-effort). Antes en REX-only el user nunca se marcaba funded ⇒ nunca
  obtenía código. `buyRexUsd` factorizado (REX-leg + withdraw marketBuyRex + referrer residual comparten TWAP).
- **PENDIENTE en M6.13** (nada de esto hace falta para el test $11 REX-only single-user): binding de referral
  (call-site + endpoint bind + cookie) y scan on-chain §7.7.2 (`walletsInteractedOnchain`); hold 7-días del
  payout (acotado 5%, PRD "no sobre-invertir"); §4.2 return path (real-funds-only); QR §7.1 (renderizable en
  frontend). Documentados como gaps honestos.

## M6.12 LIVE WIRING B — CCTP hand-built + trade-leg + copy-loop + share-emission (2026-08-05) — api 270/270 + tsc0
- **CCTP `deposit_for_burn` Solana** `cctpSolana.ts`: hand-built desde el source de Circle (NO bridge-kit — evita
  anchor pesado en la Mac 8GB; reusa viem/web3.js ya presentes). 18 cuentas en orden exacto del struct, disc
  `[215,60,61,46,114,55,128,176]`, encoding Borsh (amount u64/domain u32/mintRecipient 32/destCaller 32/maxFee
  u64/minFinality u32 = 96B), `evmAddressToBytes32Pubkey` (left-pad 12B), PDAs con domain decimal-string.
  `burnUsdcToArbitrum` (event keypair co-signer). Tests: PDAs deterministas, encoding, 18-account ix.
- **Trade-leg cableado** (operator `tradeDeps` + `runTradeLeg` FSM): capture→`swapSolToUsdc`→`burnUsdcToArbitrum`
  →`waitForAttestation`(iris)→`mintOnArbitrum`(arb_ops)→`depositToHlBridge`(Bridge2)→`waitHlCredit`(polling)→
  `onCredited`. Corre fuera del mutex (attestation ~15-20min), crash-resumable por row.tradeLeg, gated en
  `FUND_CCTP_READY=1 && tradeArmed() && rexLeg==REX_SETTLED`, principal desde kv `trade_lamports:<sig>`.
- **Share-emission** (`onCredited`): bajo runExclusive, mide equity POST-crédito y emite con
  `creditDeposit(user, usdcCredited, equityBefore=post−credited, rexUsd)` → NAV nunca diluye por marca stale.
- **Copy-loop scheduler** (`copyPass` + `leaderRoster` desde `.keys/leaders.json` server-only): mirrorPass cada
  60s, SIN lock del ledger (no muta shares), single-flight flag, guard equity>0, gated FUND_CCTP_READY+HL keys.
- **REX-only mode** (`FUND_REX_ONLY=1`): captura 100%→REX (split=1.0) para round-trip limpio a $11 sin parquear
  la mitad trade en sol_ops. Test splitMovable(x,1.0)+captureIxs 1-ix.
- **arb_ops EVM** cargado en operator (`arbClients`) = cuenta maestra HL. `store.getKv` añadido.
- Gate de seguridad documentado (arriba): trade-leg NO certificado live — requiere devnet IDL-assert antes de
  dinero real. §4.2 return path = único path sin construir.

## M6 MAINNET FUND — BUILD COMPLETO DE LA CAPA LIVE (2026-08-05, sesión "sustituye por mainnet")
Directiva user: build completo de PRD-MAINNET primero; prueba real con ~$11 al final (con budget-check
aceptado: con $11 la pierna copy HL no emite órdenes — mínimo $10/orden; copy real necesita ~$30-50).
**Lo construido sobre el núcleo puro `fund/` existente** (todo en `services/api/src/fund/`, tests en `services/api/test/fund*.test.ts`):
- **M6.1** `store.ts` (fund.db WAL, propiedad del API; §7.8 + lotes; trigger referrer INMUTABLE a nivel DB;
  commitEpoch transaccional TODO-o-nada — insert ESTRICTO de earnings, un `INSERT OR IGNORE` se tragaba
  violaciones de CHECK, cazado por test) + `config.ts` (gate MAINNET_ARMED = NETWORK=mainnet Y MAINNET_CONFIRM=1;
  layout `.keys/mainnet/{master_seed,rex_vault,sol_ops,arb_ops,hl_agent}.json`, fail-closed).
- **M6.2** `hd.ts` (SLIP-0010 ed25519 a mano sobre node:crypto, verificado contra los VECTORES OFICIALES;
  path m/44'/501'/{index}'/0') + `watcher.ts` (polling finalized por dirección, cursor en kv que NO avanza
  sobre una tx no servida — un lag RPC no puede saltarse dinero; dedup memoria+PK; captura sender=fee payer
  para §7.7) + `pyth.ts` (Hermes v2, feed SOL/USD verificado en vivo, guard staleness 10min).
- **M6.3** `jupiter.ts` (⚠️ DESVIACIÓN verificada en vivo: quote-api.jup.ag/v6 del spec YA NO RESUELVE;
  endpoint real = lite-api.jup.ag/swap/v1, misma semántica) + `pumpswap.ts` (reservas por vault-accounts del
  pool real 8XzxTT… — ⚠️ REX es TOKEN-2022; hoy: 219.17 SOL + 91.76M REX ≈ $32K, spot ≈$0.000177) +
  `twapExec.ts` (re-lee reserva por tramo, cap 0.5% incluso tras jitter, impact>budget aborta SIN subir
  slippage, 10 skips → parked ALERT) + `swapSend.ts` (units EJECUTADOS desde meta delta, no el estimado).
- **M6.4** `cctp.ts` (constantes OFICIALES Circle 2026-08-05: Solana v2 CCTPV2Sm4…/CCTPV2vPZ…, Arbitrum v2
  0x81D40F…/0x28b5a0…, domains 5/3, iris-api.circle.com; poller de attestation) + `evm.ts` (viem; calldata
  puros testeados; HL Bridge2 OFICIAL 0x2df1c51e09aecf9cacb7bc98cb1742757f163df7 — depósito=transfer USDC
  nativo AL CONTRATO USDC con bridge como recipient, acreditado AL SENDER ⇒ **la wallet arb_ops ES la cuenta
  maestra HL**; rechazo <5 USDC irrecuperable) + `bridge.ts` (orquestador FSM trade-leg con write-through,
  retries backoff ×5 → ALERT por pierna, buffer §2.2 persistido ACUMULADO).
- **M6.5** SDK `@nktkas/hyperliquid` (shapes verificados con SMOKE EN VIVO contra un leader real: equity
  $41.7K, 945 mids, universe 232) + `hlLive.ts` (equity SIEMPRE sobre los 10 dexes o throw; target-position
  replication, floor $10, resting limits pasivos ±1bp a 5 cifras; delta que cruza cero se parte: cierre
  reduceOnly ahora, flip en la siguiente pasada del target-loop).
- **M6.6** `withdrawExec.ts` (secuencial §4.1; margen libre primero; burn DESPUÉS de fills a nav post-close
  — slippage lo paga quien retira; settlement stream-A Y stream-B al retirar — sin esto retirar en sábado
  escapaba el fee semanal; waterfall §4.3 units-propios→treasury@TWAP30→TWAP mercado del residual; residual
  parked = throw, nunca under-delivery silencioso) + `rexTransfer.ts` (ATA idempotente + TransferChecked
  bajo TOKEN-2022).
- **M6.7** `epochJob.ts` (TwapSampler con mínimo de cobertura — 2 muestras no son un TWAP; isoWeekId ISO-8601
  testeado en fronteras; runWeeklyEpoch idempotente por marca de epoch; UN solo batch-buy semanal para
  referidores stream-A) + `referralsLive.ts` (código al primer fondeo ACTIVE, binding write-once con señales
  §7.7: self/circular/shared-funding-source vía sender capturado).
- **M6.8** `routes.ts` (+registro en server.ts gated NETWORK=mainnet o FUND_UI_DEV=1) + `operator.ts` (arming
  por subsistema, fail-closed, loops solo con MAINNET_ARMED+keys; trade-leg además FUND_CCTP_READY=1) + web:
  `FundPanel.tsx` en WalletTab tras NEXT_PUBLIC_FUND_MODE=1 (override localStorage SOLO para e2e) — balances
  DUALES §6.1 estructuralmente separados, dirección QR+cap dinámico, timeline FSM, withdraw-en-$REX con
  estados transparentes. ⚠️ REX-data: PRD-MAINNET §6.1 OVERRIDE documentado del ban devnet (solo balance
  agregado PROPIO; posiciones mint-level/leaders/treasury siguen vetados).
- **Gates**: api vitest **246/246** + tsc0 · web tsc0+eslint0+vitest 13/13+Playwright **23/23** (--workers=1;
  con workers paralelos la Mac 8GB thrashea y los primeros goto's timeoutean — falso negativo conocido) ·
  devnet API :4100 sano post-edit (health ok) · smokes EN VIVO read-only: Pyth, Jupiter quote SOL→REX por el
  pool real, reservas pool, HL InfoClient.
**M6.10/M6.11 LIVE WIRING A+C aplicado (2026-08-05, cont. build completo) — api 264/264 + tsc0:**
- **HD sweep / CAPTURA DEL DEPÓSITO (fix A2 de la auditoría)** `sweep.ts`: el SOL depositado ahora se BARRE
  de la dirección HD del user ANTES de gastar — `captureSolDeposit` mueve en UNA tx atómica la mitad-REX →
  `rexVault` y la mitad-trade → `solOps` (`splitMovable` bps-exacto, dust al trade-leg; guard rent 890_880n +
  fee buffer). `runRexLeg` refactorizado: ya NO gasta el float del rexVault; targetea los lamports REALMENTE
  capturados menos `REX_LEG_FEE_RESERVE_LAMPORTS` (200_000n), priceados a SOL/USD spot al momento de compra.
  Crash-resume SEGURO: en un re-drive la HD ya está drenada ⇒ `captureSolDeposit` devuelve null ⇒ ALERT, sin
  doble-sweep ni doble-buy. Depósito USDC → ALERT+kv `usdc_deposit_unsupported` (el runbook $11 es SOL; la
  ruta USDC→REX+CCTP directa se cablea luego). `trade_lamports:<sig>` en kv guarda el principal trade para el
  leg CCTP (M6.12) y la resumibilidad.
- **swapToUsdc** `swapSend.ts::swapSolToUsdc`: SOL→USDC-SPL de un solo swap (pool profundo, sin TWAP); units
  USDC del meta ejecutado, no del quote. Es el paso on-Solana previo al burn CCTP.
- **HL equity feed + credit polling** (ya en `hlLive.ts` este turno previo, ahora con tests): `fundEquityUsd`
  (Σ 10 clearinghouses + spot) cachea `cache.equityUsd` en `refreshMarket`; `waitHlCredit` confirma un depósito
  HL por polling de clearinghouseState (nunca por el recibo), throw en timeout ⇒ el leg aparca en vez de
  acuñar shares fantasma. **Share-emission del lado trade sigue BLOQUEADA tras CCTP (M6.12)** — honesto.
- **Withdraw queue-processor CABLEADO** `operator.ts`: `drainWithdrawals` (WithdrawQueue estricta, 1 en vuelo,
  executeWithdrawal bajo `ledger.runExclusive`, FAILED+`wd_error` kv en throw) + `withdrawDeps(userWallet)`
  live (marketBuyRex TWAP 600s por rexVault, deliverRexUnits vía `rexDeliver.ts`, rexTwap30 del sampler);
  boot-resume en start(), kick en requestWithdraw. **REX-only e2e verde** (entrega directa sin tocar
  bridge/reduce/buy). Withdraw CON exposición trading aún aparca en el CCTP-return pendiente (§4.2, M6.12).
- Tests nuevos `fundlive.test.ts` (12): equity/credit-poll, rexDeliveryIxs, withdrawal REX-only e2e, sweep ix,
  split de captura, swapSolToUsdc.

**M6.9 AUDITORÍA ADVERSARIAL (2 agentes: custodia + spec-compliance) + FIXES aplicados (2026-08-05):**
Veredicto convergente: el NÚCLEO puro (contabilidad §1.3/§3.5/§7.4-6, FSMs, store) está genuinamente
implementado y endurecido; la CAPA LIVE es ~mitad seams — hoy NINGÚN depósito acuña shares, NINGÚN
withdraw ejecuta, el copy-loop no corre, y el fee stream-A no se cobraba. **Defects confirmados CORREGIDOS
este turno** (api 250/250 + tsc0): (1) watcher paginaba solo 50 sigs → un burst de dust enterraba un
depósito real para siempre — ahora pagina backward con `before` hasta cerrar el gap (test: depósito bajo
50 dust ES encontrado); (2) una tx SOL+USDC perdía silenciosamente la 2ª pierna — dedup por (sig,mint),
ambas piernas acreditan (test); (3) REX-leg re-entraba en transición ilegal PENDING→ en cada retry
(retry MUERTO) → guard de re-entrancia + single-attempt→ALERT (sin doble-spend de TWAP parcial);
(4) valuación SOL caía a spot-now ante fallo de Pyth burlando el guard §1.2 → ahora deja PENDING y
reintenta; (5) `runExclusive` era dead-code → el bloque per-depósito del operator ahora corre bajo el
mutex de cuenta (serializa TWAPs, no rompe el cap 0.5% §1.3); (6) fee stream-A §3.5 nunca se cobraba
(se filtraba a holders restantes vía NAV) → se RE-ACUÑA como shares de plataforma (`__platform__`) a
nav post-close + se registra el 5/30 del referidor stream-A (test: alice sale, 10 shares plataforma);
(7) epoch: commitEpoch fallido dejaba HWMs avanzados en memoria sin disco (confiscaba earnings) → snapshot
+ restore-on-throw; (8) epoch corría a cualquier hora → gate Sunday 00:xx UTC bajo runExclusive §7.6;
(9) cap §5 solo display → over-cap ahora se aparca ALERT; (10) cookie referral 365d → 30d §7.2.
Refutado (no-findings): dedup de sigs, math bigint stream-B exacto, commitEpoch atómico, sin inyección
SQL, sin fuga de secretos (grep limpio, errores no llevan material de llaves).

**PENDIENTE antes de mover dinero real — BLOQUEANTES DUROS (requieren llaves del user + dinero real; NO
testeables con $11 hoy):** el $11-test que imaginó el user (deposit→REX→withdraw) NO es alcanzable como
paso rápido. Faltan adaptadores LIVE que solo se certifican con fondos reales:
- **Cadena deposit→shares — PARCIAL**: ✅ sweep/captura HD (fix A2), ✅ swapToUsdc, ✅ waitHlCredit (real).
  FALTA: depositForBurn CCTP en Solana (spec verificado en mano, M6.12); onCredited→creditDeposit bajo
  runExclusive (share-emission del trade-leg — BLOQUEADA tras CCTP; hoy el REX-leg SÍ acuña units, el
  trade-leg no acuña shares hasta que el USDC aterrice en HL).
- **Copy-loop NO corre**: mirrorPass sin scheduler/roster/call-site (M6.12).
- **Withdraw — PARCIAL**: ✅ queue-processor cableado (drainWithdrawals+boot-resume+kick), ✅ REX-only e2e,
  ✅ deps live (marketBuyRex/deliverRexUnits/rexTwap30). FALTA: §4.2 return path (HL withdraw3 → Arb → CCTP
  inverso → Solana) para withdrawals CON exposición trading (reducePositions/bridgeBackUsd aún throw
  'pending CCTP §4.2', M6.12).
- **Fee/referral money-paths**: batchBuyRexForReferrers stub (0n); earnings nunca se pagan (referral_earnings
  write-only); QR server-side §7.1 MISSING; on-chain-interaction scan §7.7.2 MISSING.
- **USER-ONLY**: §6.2 LEGAL (es un fondo de inversión en la mayoría de jurisdicciones — consultar ANTES de
  tomar depósitos), ceremonia master seed + rex_vault/sol_ops/arb_ops keys, cuenta maestra HL (=dirección
  arb_ops) + aprobar agent wallet, seed de tesorería, liquidez pool ≥$500K o cap dinámico.
Runbook $11 NO se emite hasta cerrar los bloqueantes de arriba.

**(lista original de seams, ahora subsumida por lo de arriba):**
adaptadores live CCTP (depositForBurn Solana accounts + inverso EVM + receiveMessage Solana), HL withdraw
wiring (bridgeBackUsd), emisión de shares al HL_CREDITED (onCredited→creditDeposit runExclusive), arranque
del mirror-loop y del withdraw-processor en operator, batchBuyRexForReferrers real, y los USER-ONLY:
ceremonia master seed + rex_vault/sol_ops/arb_ops keys, cuenta maestra HL (= dirección arb_ops) + aprobar
agent wallet, seed de tesorería. Runbook $11 se emite al cerrar M6.9.

## COPY DETECTION BLINDADA: WS sordo → stale-guard + HTTP polling fallback + leader re-fund (2026-08-05)
- **Síntoma**: cero "leader fill classified" en 45+ min con el synth leader tradeando; restart con WS fresco NO lo arregló. Diagnóstico en capas: (1) `logsSubscribe` mentions en devnet se queda SORDO silenciosamente (sub OK, nunca pushea — probado con ws-probe crudo); (2) tras arreglar detección, los únicos txs eran transfers (traps) porque (3) **root cause final: el leader Titan (strategy_dev_2) estaba en `buy-skip reason=low-sol balance=0.066`** — sin SOL no emite swaps copiables.
- **Fixes en `detect.rs`**: (a) stale-stream guard — `tokio::time::timeout(600s, stream.next())` → resubscribe (un WS medio-muerto ya no bloquea forever); (b) `spawn_leader_pollers` — polling HTTP `getSignaturesForAddress` cada 5s por leader, cursor per-leader vía `until` (primer pass solo inicializa, sin replay), dedup compartido hace WS+polling seguros juntos; (c) cursor-reset a None ante `-32020` (nodos balanceados con lag sobre el cursor — self-heals sin warn-loop). Leader re-fondeado 0.5 SOL desde ops.
- **PROBADO E2E**: poller detecta buys del leader (`leader fill classified sid=2 side=BUY` sigs `DDXeGdsb…`/`2EeNn8cP…`) → fill copiado nuevo en db (`2|BUY 05:51:57`). Re-verificado tras restart con el binario final. Engine 11/11, corriendo release (`/tmp/engine-round9.log`).
- **WITHDRAW 2 PIERNAS PROBADO EN VIVO** (scenario_user_s6): tx con 2 ix (entrega 44.28 REX + swap 4.81 REX), sig `4wS4wZc7…`, 49.098 REX al wallet, `REX_WITHDRAW_DETECTED` $85.01, withdrawable 0.584→0.0043 — el último hueco de prueba del §2.4c cerrado.

## 5 FRENTES DEL USER CERRADOS: subscribe + estrategias unificadas 5/5 + WITHDRAW EN $REX + split verificado (2026-08-04/05, madrugada)
- **FIX BUG PRINCIPAL (subscribe roto en todas las estrategias)**: `StrategySheet.tsx` mandaba `params.lamports` donde el contrato exige `params.allocation` → todo subscribe moría con 400 genérico. Fix + surfacing del error real (`lib/api.ts prepareTx` ahora propaga el `error` del API — antes lo descartaba). Mock e2e `/tx/prepare` ahora ENFORCEA el contrato por kind (la regresión no puede volver a colarse). **Probado E2E real devnet** (scenario_user_tiny): subscribe sid 4 sig `3cqV6TYD…` → set_allocation sig `56ua3PDT…` → mirror allocBySid OK → unsubscribe sig `5BooNJey…`.
- **STRATEGIES TAB = LAS 5 DE HOME** (agente, gates verdes): sids 1-3 renombrados Vector/Titan/Nova + sids 4 (Pulse, PDA `EqcHjzcU…`) y 5 (Drift, PDA `BxUza5Ba…`) REGISTRADOS on-chain por ops; `.keys/strategies.json` ahora lleva `leaderId` (1→101, 2→104, 3→105, 4→102, 5→103); API /strategies hace display-join del registry (names+leaderId, filas sintéticas si falta DB row, redaction guard anti-pubkey); web une strategy↔leader (icono/desc/basis compartido `components/basis.ts`, curva fallback a serie d30 del leader). `db.setDisplayNames` renombra también trades/activity. Engine watchea los 5 leaders (registro data-driven).
- **WITHDRAW PAGA EN $REX (PRD §2.4c nuevo)**: programa devnet **UPGRADED** (sig `2aozEtD4…`, slot 481299982, 520KB; extend +50KB) con 2 ix aditivas owner-only: `withdraw_rex(qty)` (REX vault ATA→owner ATA) y `withdraw_as_rex(lamports,min_out)` (swap free SOL→REX + entrega, misma ix; reserve check I6). Custodia intacta (owner-signature-only). API kind `withdraw_rex` {lamports=valor total} con **sizing server-side** (REX primero, swap el resto, dust guard <5000; qty crudas nunca viajan al cliente A9); `VaultPublic.withdrawableLamports` = free + valor REX a precio de pool (kv `vault_rex_lamports` publicado por reconcile; MISMO valor en totalBalance para que Max vacíe y withdrawable≤total). Engine: tracker del ATA REX → `REX_WITHDRAW_DETECTED` resta cum_net+converted (MAX(0)) al precio del pool. WithdrawSheet reescrito (max=withdrawable, "Paid to your wallet in $REX — one signature"). Litesvm nuevo `withdraw_in_rex` (entrega+swap+composición 1 tx+guard reserva+ataque 3ro bloqueado) — invariantes 24/24. **Probado E2E devnet**: request 0.21 → 17.85 REX al wallet del owner sig `2fSMsmA8…` → REX_WITHDRAW_DETECTED $31.50 → ledger re-equilibrado → withdrawable 0.0068. Kinds legacy `withdraw`/`withdraw_with_unwind` siguen en el API (tests); la UI ya no los usa.
- **Split 50% + fondeo RE-VERIFICADOS con depósito nuevo real** (scenario_user_s6): deposit 0.02 sig `DEPOSIT_DETECTED $3.00` → REX_CONVERT **$1.50 exacto** sig `3dCWAQJv…` ≤2 min. Fondeo del user: su wallet estaba en 0.0099 (todo dentro del vault) — re-fondeado 0.45 desde ops; guard overMax correcto.
- **Gates**: invariantes 24/24 · engine 11/11 (rebuild+restart release, `/tmp/engine-round6.log`) · api 161/161+tsc0 · web tsc0+eslint0+vitest 13/13+**Playwright 20/20** (spec nuevo withdraw-rex). Ops re-fondeado vía faucet web CDP (GitHub-linked, quedó ~8.7 SOL; user re-fondeado a 1.01). PRD §2.4c + INTERFACES actualizados.
- **RONDA ADVERSARIAL (3 auditores) — custodia SANA, 0 CRIT/HIGH; findings MED/LOW todos cerrados o aceptados**:
  - Programa: todos los ataques refutados (pool falso pinneado por seeds del test_amm, mint por `address=config.rex_mint`, ATA ajeno por `associated_token::authority`, tercero por seeds+has_one; mainnet build deshabilita ambas por whitelist). Tests añadidos: mallory vs `withdraw_as_rex` + withdraw-forever bajo `pause_vault` (ambos paths pagan bajo pausa).
  - API sizing verificado bit-idéntico al `floor_out` del AMM (quote sobre reservas almacenadas ⇒ minOut nunca estructuralmente imposible). FIXED: clamp del swap-leg al free VIVO del vault (staleness del kv ya no compone un Max que revierte 60s), dust/quoted=0 guards, **piso de retiro 0.005 SOL** (= RESIDUAL_FLOOR; cierra F2: retiros sub-floor invisibles al ledger), rexQty=0-con-valor → all-swap.
  - Web FIXED: capacityPct normalizado 0-1→% (el "Nearly full" era inalcanzable), hero referral sin el "$10" sin respaldo (ahora solo el 5% real §6.4), errores on-chain legibles (tx.ts extrae `Error Message:` de los logs — "allocations exceed free SOL" en vez del blob de simulación), StrategySheet hint con free=0, StrategyCard unsubscribe ya no traga errores, WithdrawSheet hint "funds deployed" con withdrawable≈0, mock e2e exige `sid`.
  - ACEPTADOS (documentados, no user-visible): F1 deriva ~slippage de `cum_net` en el path LEGACY `owner_swap_rex_to_sol` (la UI ya no lo usa; solo tests) · `withdrawableLamports`/total valoran REX a precio de pool devnet (pool chico ⇒ número > coste; consistencia Max-vacía-el-vault elegida a propósito) · kinds legacy `withdraw`/`withdraw_with_unwind` retirables cuando el gate lo permita.
- **Gates FINALES post-fixes**: invariantes 24/24 (con mallory-vs-withdraw_as_rex + withdraw-forever-bajo-pausa nuevos) · api 161/161+tsc0 · web tsc0+eslint0+vitest 13/13+Playwright **20/20** · prepare smoke real: Max del user compone 200, sub-floor 400 claro. **DEPLOY PROD Ready** `rexfun-lmolobnq9` (rexfun-app.vercel.app 200); tabs del user recargadas. User re-fondeado a 1.01 SOL devnet para testear.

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
