# PRD-MAINNET — Rex.fun: fondeo Solana → copy Hyperliquid → withdraw (M6)

Spec entregada por el user 2026-08-04. **Gana sobre PRD.md donde entren en conflicto para el
producto MAINNET**; el build devnet actual (vault program no-custodial + engine copy Solana)
sigue siendo el harness de test y NO se toca por esta spec.

## Reconciliación con la arquitectura actual (decisiones registradas 2026-08-04)

| Tema | Devnet actual | Esta spec (mainnet) |
|---|---|---|
| Custodia | Vault PDA no-custodial, withdraw owner-only | Custodial: HD deposit address por user, vault wallet de plataforma para REX, cuenta HL unificada |
| Copy | Per-vault en Solana (engine Rust) | Cuenta unificada HL + participaciones sobre NAV (contabilidad de fondo, §3.1) |
| Fee | 30% on-chain al cierre por trade | 30% sobre HWM individual, dual-stream (trading A + apreciación REX B), cristalización semanal, cobro en withdraw |
| Referral | 5% del total, acumula en PDA por sell | 5% del total, ledger interno por epoch, binding en primer fondeo ACTIVE |
| Split REX | 50% engine converter devnet | 50% TWAP Jupiter v6 contra pool PumpSwap real ($27K liquidez — regla 0.5%/tramo) |
| PRD.md §11.4 | pendiente | **RESUELTO**: 30% total, 25/5 referido (fee v2 ya implementado en program/engine/shared) |
| HWM §3.5/§7.4 "`hwm_entrada` por depósito, no global" | n/a (fee on-chain por trade) | **CUMPLIDO 2026-08-04 — implementación POR LOTE** (antes descrito/persistido como escalar por user): corriente A `Lot {shares, hwmNav}[]`, corriente B `UnitLot {units, hwmPrice}[]` en `shares.ts`; cada depósito/compra abre su lote con su mark de entrada; `crystallizeEpoch` corre los kernels §7.4 por lote (`crystallizeLotsA/B`) y mergea los lotes que quedan en el mark nuevo. Un HWM escalar por user era incorrecto en ambas direcciones: blend-down re-cobra suelo ya cristalizado, clamp-up deja capital nuevo bajo el mark sin fee. Nota: el schema §7.8 (verbatim) aún declara `users.hwm_nav`/`hwm_precio_rex` escalares — la persistencia mainnet necesita tabla de lotes (decisión de schema pendiente). |

**Núcleo implementado y testeado** (2026-08-04, `services/api/src/fund/`): shares/NAV (§3),
fees dual-stream HWM (§3.5/§7.4), referrals (§7), TWAP planner (§1.3/§4.3), máquinas de estado
depósito/withdraw (§2.2/§4.1), motor posición-objetivo (§3.4). Todo lógica pura + vitest;
las integraciones live (Jupiter/CCTP/HL API/HD wallet) quedan detrás de NETWORK=mainnet +
MAINNET_CONFIRM=1 y los blockers user-only de abajo.

**Hardening deep-audit rounds 1-4** (2026-08-04, `@73d64a0` + `@8084d8e` — todo en el núcleo
`fund/`; 3 rondas de verificación adversarial, ronda 4 CLEAN; gates api 155/155):
- HWMs **por lote** en ambas corrientes (fila nueva de la tabla): `crystallizeLotsA/B` cobran
  cada lote sobre SU propio gap y lo re-marcan; el split §7.5 del referidor se toma UNA vez
  sobre el fee total (5/30 exacto en bigint, plataforma = resto) para no perder dust por
  flooring por-lote.
- `crystallizeEpoch` **transaccional de verdad** (§7.6): fase de cómputo sin mutación + fase
  apply con snapshot deep-copy de cuentas tocadas + treasury y **rollback completo en cualquier
  throw** — jamás media población con HWM avanzado sin idempotencia marcada.
- `FundLedger.runExclusive`: mutex real (promise chain) que serializa snapshot-de-equity +
  mutación a través del await (el guard síncrono queda de tripwire); guard de wipeout
  (NAV ≤ 0 ⇒ emisión detenida, `planWithdraw` con equity ≤ 0 ⇒ ruta ops).
- `transferUnits('toUser')` sobre cuenta drenada **exige `priceUsdPerRex`** (mark de entrada del
  lote nuevo; un default 0 cobraría 30% de TODO el valor al epoch siguiente).
- FSM de depósito **de dos legs** (trade/rex) con estados terminales inmutables en
  `recordFailure` (un leg SETTLED/ACTIVE/ALERT nunca se reintenta ni degrada; el otro leg
  avanza solo); `WithdrawQueue` con lock global estrictamente secuencial (§4.1).

**Blockers user-only antes del primer depósito real:**
1. Legal (§6.2) — la combinación es un fondo de inversión en la mayoría de jurisdicciones.
2. Liquidez pool ≥$500K o lanzar con cap dinámico `reserva*0.02` (§5) — prerrequisito declarado.
3. Custodia: master seed HD + KMS para la cuenta maestra HL (agent wallet para ejecución).
4. Capital de seed para inventario de tesorería REX (§4.3.2).

---

# Especificación técnica (verbatim)

## 0. Constantes

| Clave | Valor |
|---|---|
| `REX_MINT` | `CmQJNJ185pjzQoebPbcqZu1kTykHxJbn4gER1Af7pump` |
| Pool REX | PumpSwap, par REX/SOL |
| Liquidez pool (verificada) | **$27,120 USD** |
| Precio REX | $0.0001236 · FDV $123,640 · vol 24h $5,714 |
| `USDC_SOL_MINT` | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` |
| `USDC_ARB` | `0xaf88d065e77c8cC2239327C5EDb3A432268e5831` (USDC nativo Arbitrum, **no** USDC.e) |
| Depósito mínimo HL | 5 USDC |
| Orden mínima HL | $10 nocional |
| Clearinghouses HL a consultar | default + `xyz`, `flx`, `vntl`, `hyna`, `km`, `abcd`, `cash`, `para`, `mkts` |

## 1. PASO 1 — Fondeo desde Phantom y compra de $REX

### 1.1 Recepción
- Dirección de depósito determinística por usuario (HD desde master seed, índice = `user_id`). No memos.
- Aceptar SOL y USDC-SPL. Confirmar a `finalized`, no `confirmed` (reorg ⇒ participaciones ya emitidas).
- Registrar: `user_id`, `mint`, `amount_raw`, `tx_signature`, `slot`, `block_time`.
- Idempotencia: `tx_signature` clave única — reprocesar jamás acredita dos veces.

### 1.2 Split 50/50
```
lote_rex   = deposito_usd * 0.50
lote_trade = deposito_usd * 0.50
```
Depósitos en SOL se valoran a oráculo Pyth SOL/USD al slot de confirmación, no al spot del swap.

### 1.3 Compra de $REX — TWAP obligatorio
Jupiter v6 (`GET /quote` → `POST /swap`), output `REX_MINT`. Reserva por lado ~$13,560; impacto ≈ `x/R`.
**Regla dura: ningún tramo excede 0.5% de la reserva** (~$68 hoy).
```
n_tramos = ceil(lote_rex / (reserva_actual * 0.005))
intervalo = max(30s, 300s / n_tramos)
```
- Releer reserva antes de CADA tramo (cambia con tus propias compras).
- `slippageBps` 100 por tramo; si el quote excede: abortar tramo y reintentar al siguiente intervalo. Nunca subir slippage para forzar fill.
- Priority fee dinámico vía `getRecentPrioritizationFees`.

### 1.4 Custodia del REX
- Un solo vault wallet de plataforma (no ATA por usuario). Ledger interno `user_id → rex_units` (enteros base, nunca floats).
- La plataforma **no vende REX nunca**; solo sale por transferencia al usuario en withdraw.

## 2. PASO 2 — Puente a Hyperliquid

`lote_trade` debe llegar como USDC nativo Arbitrum.

### 2.1 Ruta
1. Si depósito en SOL: swap SOL→USDC-SPL en Jupiter (liquidez profunda, sin TWAP).
2. Puente Solana→Arbitrum: preferencia **CCTP Circle** (burn/mint nativo, ~15-20 min attestation) > deBridge/Mayan (rápido, riesgo puente + spread).
3. USDC Arbitrum → contrato puente HL. **Dirección del contrato desde docs oficiales HL en tiempo de implementación, jamás hardcodeada de otra fuente.**

### 2.2 Máquina de estados
```
PENDING_SOL_CONFIRM → SWAPPING_REX → REX_SETTLED
                    → SWAPPING_USDC → BRIDGING_CCTP → ARB_RECEIVED
                    → HL_DEPOSIT_SENT → HL_CREDITED → ACTIVE
```
- Cada transición con timestamp y tx hash. Reintentos backoff exponencial máx 5 → alerta manual.
- **`HL_CREDITED` se confirma por polling de `clearinghouseState`, no por recibo del envío.**
- Depósitos < 5 USDC tras fees: buffer hasta acumular el mínimo, no enviar.

## 3. PASO 3 — Cuenta unificada y participaciones

### 3.1 Corrección obligatoria
Una sola cuenta unificada ⇒ los usuarios tienen **participaciones sobre NAV**, no posiciones propias. Contabilidad de fondo.

### 3.2 NAV
```
equity_total = Σ accountValue de TODOS los clearinghouses (default + los 9 builder DEX) + USDC libre en spot
nav_por_participacion = equity_total / participaciones_totales
```
**No omitir los DEX de builder** (parámetro `dex` en `clearinghouseState`; omitirlos oculta posiciones sin error).

### 3.3 Emisión
```
participaciones_emitidas = usdc_acreditado / nav_por_participacion
```
NAV snapshot atómico en el instante de acreditación; depósitos simultáneos serializados con lock. Init: `nav = 1.0`.

### 3.4 Motor de copia
- WS `userFills` por líder. **Replicar posición objetivo, no fills** (fills acumulan deriva; objetivo la corrige por ciclo).
```
tamaño_objetivo = (posicion_lider / equity_lider) * equity_total * factor_exposicion
delta = tamaño_objetivo - posicion_actual
si |delta * precio| < 10 USD: no emitir (piso HL)
```
- `factor_exposicion` por líder, default 1.0 (no heredar apalancamiento). `equity_lider` suma TODOS sus clearinghouses.
- Órdenes **límite en descanso**, no market. Ejecución con **agent wallet** HL (trading sin retiro); la key maestra nunca toca el servidor de ejecución.

### 3.5 Comisión
30% sobre profit realizado, por usuario, sobre HWM individual.
```
hwm[user] = max(hwm[user], nav_por_participacion_actual)
profit = participaciones[user] * (nav_actual - hwm_entrada[user])
comision = max(0, profit * 0.30)
```
Se devenga/cobra **solo en withdraw**. `hwm_entrada` por depósito, no global.

## 4. PASO 4 — Withdraw

### 4.1 Corrección obligatoria
**No cerrar el libro completo** (liquidaría a los demás usuarios).
```
monto_retiro = participaciones[user] * nav_por_participacion - comision
SI margen_libre >= monto_retiro: pagar de margen libre, no tocar posiciones
SINO:
    fraccion = (monto_retiro - margen_libre) / equity_total
    reducir cada posición en (tamaño * fraccion) con orden límite; esperar fills, pagar
```
- Quemar participaciones **después** de confirmar fills, con NAV recalculado post-cierre (si no, el slippage lo pagan los demás).
- Cola de retiros secuencial, lock global (concurrencia ⇒ sobre-cierre).

### 4.2 Ruta de salida
HL→Arbitrum (fee fijo) → CCTP inverso → Solana → usuario.

### 4.3 Conversión final a $REX
El retiro completo se entrega en REX. La plataforma nunca vende REX: presión monotónicamente compradora.
Fuentes en orden: **(1) units ya atribuidos** (su 50%, transferencia directa, cero AMM) → **(2) inventario de tesorería** (comisiones USDC convertidas por TWAP en horas valle; servir a oráculo TWAP-30min) → **(3) compra en mercado (TWAP §1.3)** solo del residual.
```
residual = rex_a_entregar_usd - min(rex_a_entregar_usd, inventario_tesoreria_usd)
n_tramos  = ceil(residual / (reserva_actual * 0.005)); intervalo = max(30s, 600s / n_tramos)
```
UX obligatoria: barra de progreso de tramos + monto restante en tiempo real (retiro lento y transparente > retiro que parece colgado).
Precio de referencia: **TWAP 30 min**, no spot (spot ⇒ precios distintos por tramo, disputas irresolubles).
Anti-sandwich: randomizar intervalo ±30% y tamaño ±15%; ejecutar vía Jito bundles.

## 5. Umbrales de viabilidad
| Métrica | Actual | Objetivo |
|---|---|---|
| Liquidez pool REX | $27,120 | ≥ $500,000 |
| Depósito/retiro máx sin TWAP (0.5%) | **$136** | $2,500 |

Prerrequisito de lanzamiento: sembrar liquidez al objetivo **o** cap dinámico por usuario `cap = reserva_actual * 0.02` (~$270 hoy), subiendo con el pool. El cap hace crecer la profundidad antes que los depósitos.

## 6. Decisiones pre-código
1. **UI: dos balances separados "Trading" y "$REX", nunca PnL combinado** (si no, cada caída del token se lee como fallo de estrategias). No opcional.
2. **Legal**: fondo de inversión en la mayoría de jurisdicciones — consultar ANTES de tomar depósitos.
3. **`factor_exposicion` default**: líderes al 273% de exposición heredan riesgo de liquidación a todos.

## 7. Programa de referidos

### 7.1 Link
- Trigger: **primer fondeo confirmado (ACTIVE)**, no el registro (anti-farmeo de códigos).
- `referral_code`: 6 bytes aleatorios base58 (~2^48), único, inmutable, uno de por vida.
- URL `https://rex.fun/r/{code}`. QR PNG 1024×1024 + SVG server-side al emitir, cache en object storage, logo centrado, corrección de error H (30% oclusión). Deep link móvil que sobrevive la instalación.

### 7.2 Atribución
- `/r/{code}` → localStorage + cookie primera parte, TTL 30 días.
- **Binding en primer fondeo confirmado**, no al conectar wallet. `referrer_user_id` **inmutable a nivel de base de datos**. Un solo nivel, sin MLM.

### 7.3 Split
Sale de la comisión de plataforma; el invitado paga 30% siempre. Sin referidor: 30% plataforma. Con: 25% plataforma + **5% referidor**. Permanente; sobrevive a que el referidor retire todo.

### 7.4 Dos corrientes de profit (cada una con su HWM)
**A — Trading**: `profit_A = participaciones[user] * (nav - hwm_nav[user])`
**B — Apreciación REX**: `profit_B = units_rex[user] * (precio_rex - hwm_precio_rex[user])`
**El HWM de B se lleva en PRECIO por unit, nunca en valor total** (los units bajan al cobrar; HWM sobre valor total cobra de más el siguiente ciclo).

Verificación numérica (30%, HWM por precio):
| Ciclo | Precio | Units antes | Ganancia | Fee USD | Units cobrados | Units después | HWM nuevo |
|---|---|---|---|---|---|---|---|
| 0 | $0.0001236 | 1,000,000 | — | — | — | 1,000,000 | $0.0001236 |
| 1 | $0.0002 | 1,000,000 | $76.40 | $22.92 | 114,600 | 885,400 | $0.0002 |
| 2 | $0.0001236 | 885,400 | negativa | $0 | 0 | 885,400 | $0.0002 |
| 3 | $0.0003 | 885,400 | $88.54 | $26.56 | 88,533 | 796,867 | $0.0003 |

Ciclo 3: usuario $239.06 vs $300 sin comisión = retiene 79.7%. **Sin HWM estricto el mecanismo destruye al usuario** (token oscilante cobraría 12 veces la misma subida).

### 7.5 Cobro en units, sin mercado
**B**: ya denominada en REX — transferencia de units del ledger user → plataforma. Cero swaps.
```
units_fee      = (profit_B * 0.30) / precio_rex
units_platform = units_fee * (25/30)   // 5/6
units_referrer = units_fee * (5/30)    // 1/6
```
**A**: comisión en USDC dentro de la cuenta unificada; el 5% del referidor se acredita en REX: (1) inventario tesorería a TWAP-24h; (2) solo el residual agregado de TODOS los referidores de la semana en UN TWAP por lote — nunca compra por referidor. Earnings al ledger interno (salen con su retiro normal).

### 7.6 Job semanal de cristalización
- Cron domingos 00:00 UTC. `epoch_id` = semana ISO. Idempotente por `(user_id, epoch_id)`.
- Secuencia: lock cuenta unificada (bloquea depósitos/retiros) → snapshot `nav` y `precio_rex` = **TWAP 24h** (no spot: una vela de 1 min cobraría una subida inexistente) → iterar usuarios, corrientes A/B, HWMs, asientos → actualizar HWMs → agregar residual referidores + encolar TWAP → liberar lock.
- Transaccional: fallo a mitad ⇒ rollback completo (nunca media población con HWM actualizado).

### 7.7 Anti-abuso
Vector principal: auto-referido (comisión efectiva 30%→25%). Mitigaciones en orden:
1. Rechazar binding si la **dirección de origen del fondeo** ya fondeó la cuenta del referidor (señal más fuerte).
2. Rechazar si la wallet del invitado ya interactuó con la del referidor on-chain.
3. Rechazar binding circular (A→B ⇒ no B→A).
4. Fondeo mínimo mantenido **7 días** antes del primer pago (corta depósito-retiro).
5. Device/IP como señal secundaria, nunca bloqueo automático.
**No sobre-invertir**: el peor caso está acotado a un descuento del 5%.

### 7.8 Estado a persistir
```
users.referral_code     text unique not null
users.referrer_user_id  uuid null, INMUTABLE
users.hwm_nav           numeric
users.hwm_precio_rex    numeric
users.rex_units         bigint   -- unidades base, entero, nunca float

referral_earnings(
  id, referrer_user_id, invitee_user_id, epoch_id,
  corriente char(1),        -- 'A' | 'B'
  profit_usd numeric, units_rex bigint, created_at,
  unique(invitee_user_id, epoch_id, corriente)
)
```
Todos los montos de REX en **enteros de unidades base** (un float en el ledger de un token de 6 decimales produce descuadres inauditables meses después).
