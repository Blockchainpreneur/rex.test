//! rexfun_vault — non-custodial copy-trading vault (PRD §3, INTERFACES §1–§2).
//!
//! Custody invariant (load-bearing): SOL exits the vault ONLY via (I5)
//!   1. whitelisted-CPI swap (execute_copy / convert_excess_to_rex /
//!      owner_swap / withdraw_as_rex)
//!   2. transfer to Config.fee_collector (execute_copy fee)
//!   3. transfer to a Referral PDA (execute_copy referral fee)
//!   4. owner-signed withdraw
//! REX exits the vault ATA ONLY owner-signed (withdraw_rex / withdraw_as_rex
//! delivery leg / owner_swap input leg).
//! `withdraw` is owner-signature-only, forever. No admin/executor/emergency path.
//!
//! Account orders: owner-facing instructions match services/api/src/anchorIx.ts
//! exactly (contract extension over INTERFACES §2, which pins execute_copy only).
//! Admin instructions match tools/synth/src/lib.ts.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::{invoke, invoke_signed};
use anchor_lang::solana_program::system_instruction;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount};

pub mod errors;
pub mod fee;
pub mod state;
pub mod whitelist;

use errors::RexError;
use state::*;

declare_id!("AnaAkEFCfU3BK4QnPq9PqkXLgK8ZhbQ1vFDbk4nuPPR2");

// ─────────────────────────────────────────────────────────────────────────────
// Args
// ─────────────────────────────────────────────────────────────────────────────

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct CopyArgs {
    pub sid: u16,
    pub side: u8, // 0=buy, 1=sell
    /// buy: lamports to spend; sell: token qty to sell.
    pub amount_in: u64,
    pub min_out: u64,
    pub expected_collector_fee: u64,
    pub expected_referrer_fee: u64,
    /// Forwarded verbatim to the whitelisted AMM program.
    pub cpi_data: Vec<u8>,
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/// Move lamports out of a program-owned account (direct arithmetic — the only
/// legal debit for data-carrying PDAs). Callers are the I5 audit surface.
fn move_lamports(from: &AccountInfo, to: &AccountInfo, lamports: u64) -> Result<()> {
    if lamports == 0 {
        return Ok(());
    }
    let from_post = from
        .lamports()
        .checked_sub(lamports)
        .ok_or(RexError::InsufficientFunds)?;
    let to_post = to
        .lamports()
        .checked_add(lamports)
        .ok_or(RexError::Overflow)?;
    **from.try_borrow_mut_lamports()? = from_post;
    **to.try_borrow_mut_lamports()? = to_post;
    Ok(())
}

fn map_fee_err(e: fee::FeeError) -> anchor_lang::error::Error {
    match e {
        fee::FeeError::Overflow => RexError::Overflow.into(),
        fee::FeeError::InsufficientQty => RexError::InsufficientPosition.into(),
    }
}

/// sha256("global:swap")[0..8] — precomputed (anchor-lang 1.x re-exports no
/// runtime hasher on-chain); asserted against sha2 in tests/invariants.
const SWAP_IX_DISCRIMINATOR: [u8; 8] = [248, 198, 158, 145, 225, 117, 135, 200];

/// Compose the devnet test_amm `swap` instruction ABI (INTERFACES §3):
/// accounts: user(vault, s, w), mint, pool(w), pool_ata(w), user_ata(w),
/// token_program, system_program · args: (sol_to_token: bool, amount_in, min_out).
#[allow(clippy::too_many_arguments)]
fn test_amm_swap_ix(
    amm_program: &Pubkey,
    vault: &Pubkey,
    mint: &Pubkey,
    pool: &Pubkey,
    pool_ata: &Pubkey,
    vault_ata: &Pubkey,
    token_program: &Pubkey,
    system_program: &Pubkey,
    sol_to_token: bool,
    amount_in: u64,
    min_out: u64,
) -> Instruction {
    let mut data = Vec::with_capacity(8 + 1 + 8 + 8);
    data.extend_from_slice(&SWAP_IX_DISCRIMINATOR);
    data.push(u8::from(sol_to_token));
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&min_out.to_le_bytes());
    Instruction {
        program_id: *amm_program,
        accounts: vec![
            AccountMeta::new(*vault, true), // vault signs via seeds
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new(*pool, false),
            AccountMeta::new(*pool_ata, false),
            AccountMeta::new(*vault_ata, false),
            AccountMeta::new_readonly(*token_program, false),
            AccountMeta::new_readonly(*system_program, false),
        ],
        data,
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Program
// ─────────────────────────────────────────────────────────────────────────────

#[program]
pub mod rexfun_vault {
    use super::*;

    // ── admin / bootstrap ────────────────────────────────────────────────────

    pub fn init_config(
        ctx: Context<InitConfig>,
        admin: Pubkey,
        fee_collector: Pubkey,
        rex_mint: Pubkey,
    ) -> Result<()> {
        let c = &mut ctx.accounts.config;
        c.admin = admin;
        c.fee_collector = fee_collector;
        c.rex_mint = rex_mint;
        c.paused = false;
        c.executors = [Pubkey::default(); MAX_EXECUTORS];
        Ok(())
    }

    pub fn register_strategy(
        ctx: Context<RegisterStrategy>,
        id: u16,
        leader: Pubkey,
        name: [u8; 32],
        risk_band: u8,
        max_aum: u64,
    ) -> Result<()> {
        let s = &mut ctx.accounts.strategy;
        s.id = id;
        s.leader = leader;
        s.name = name;
        s.risk_band = risk_band;
        s.max_aum = max_aum;
        s.current_aum = 0;
        s.active = true;
        s.accepting = true;
        Ok(())
    }

    pub fn set_strategy(
        ctx: Context<SetStrategy>,
        _id: u16,
        active: bool,
        accepting: bool,
        max_aum: u64,
    ) -> Result<()> {
        let s = &mut ctx.accounts.strategy;
        s.active = active;
        s.accepting = accepting;
        s.max_aum = max_aum;
        Ok(())
    }

    pub fn set_fee_collector(ctx: Context<AdminConfig>, k: Pubkey) -> Result<()> {
        ctx.accounts.config.fee_collector = k;
        Ok(())
    }

    pub fn set_rex_mint(ctx: Context<AdminConfig>, k: Pubkey) -> Result<()> {
        ctx.accounts.config.rex_mint = k;
        Ok(())
    }

    pub fn set_paused(ctx: Context<AdminConfig>, p: bool) -> Result<()> {
        ctx.accounts.config.paused = p;
        Ok(())
    }

    pub fn register_executor(ctx: Context<AdminConfig>, k: Pubkey) -> Result<()> {
        let c = &mut ctx.accounts.config;
        require!(k != Pubkey::default(), RexError::AccountMismatch);
        require!(!c.executors.contains(&k), RexError::ExecutorAlreadyRegistered);
        let slot = c
            .executors
            .iter()
            .position(|e| *e == Pubkey::default())
            .ok_or(RexError::ExecutorListFull)?;
        c.executors[slot] = k;
        Ok(())
    }

    pub fn revoke_executor(ctx: Context<AdminConfig>, k: Pubkey) -> Result<()> {
        let c = &mut ctx.accounts.config;
        let slot = c
            .executors
            .iter()
            .position(|e| *e == k && k != Pubkey::default())
            .ok_or(RexError::ExecutorNotFound)?;
        c.executors[slot] = Pubkey::default();
        Ok(())
    }

    // ── owner: vault lifecycle ───────────────────────────────────────────────

    pub fn init_vault(ctx: Context<InitVault>, referrer: Option<Pubkey>) -> Result<()> {
        if let Some(r) = referrer {
            require!(r != ctx.accounts.owner.key(), RexError::ReferrerIsOwner);
        }
        let v = &mut ctx.accounts.vault;
        v.owner = ctx.accounts.owner.key();
        v.referrer = referrer; // immutable forever (I7): no instruction writes it again
        v.bump = ctx.bumps.vault;
        v.min_reserve = MIN_RESERVE_LAMPORTS;
        v.daily_cap = 0; // 0 ⇒ auto = 3 × alloc_total
        v.daily_used = 0;
        v.day_epoch = (Clock::get()?.unix_timestamp / SECONDS_PER_DAY) as u32;
        v.alloc_total = 0;
        v.deployed_total = 0;
        v.paused = false;
        Ok(())
    }

    pub fn deposit(ctx: Context<Deposit>, lamports: u64) -> Result<()> {
        require!(lamports > 0, RexError::InsufficientFunds);
        invoke(
            &system_instruction::transfer(
                ctx.accounts.payer.key,
                &ctx.accounts.vault.key(),
                lamports,
            ),
            &[
                ctx.accounts.payer.to_account_info(),
                ctx.accounts.vault.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
            ],
        )?;
        Ok(())
    }

    /// Owner-only, forever. Post-balance must cover `min_reserve` plus the
    /// undeployed-allocation earmark; when it can't, allocations of the active
    /// subscriptions passed as `remaining_accounts` are shrunk pro-rata with a
    /// floor at `deployed_i` (PRD A12).
    pub fn withdraw<'info>(
        ctx: Context<'info, Withdraw<'info>>,
        lamports: u64,
    ) -> Result<()> {
        require!(lamports > 0, RexError::InsufficientFunds);
        let vault_info = ctx.accounts.vault.to_account_info();
        let pre = vault_info.lamports();
        let post = pre
            .checked_sub(lamports)
            .ok_or(RexError::InsufficientFunds)?;
        let vault = &mut ctx.accounts.vault;
        require!(post >= vault.min_reserve, RexError::ReserveBreached);

        let earmark = vault.earmark();
        let budget = post - vault.min_reserve; // SOL available to back earmarks
        if (budget as u128) < earmark as u128 {
            // A12 pro-rata shrink across active subscriptions.
            let reduction = earmark - budget;

            // Deserialize + validate remaining accounts.
            let mut subs: Vec<Account<'info, Subscription>> = Vec::new();
            let mut seen: Vec<Pubkey> = Vec::new();
            for info in ctx.remaining_accounts.iter() {
                require!(info.is_writable, RexError::BadSubscriptionAccount);
                require!(
                    !seen.contains(info.key),
                    RexError::DuplicateSubscription
                );
                seen.push(*info.key);
                let sub: Account<'info, Subscription> =
                    Account::try_from(info).map_err(|_| RexError::BadSubscriptionAccount)?;
                require!(
                    sub.vault == vault.key(),
                    RexError::BadSubscriptionAccount
                );
                require!(sub.active, RexError::BadSubscriptionAccount);
                subs.push(sub);
            }

            let shrinkable: Vec<u64> = subs
                .iter()
                .map(|s| s.allocation.saturating_sub(s.deployed))
                .collect();
            let total_shrinkable: u128 = shrinkable.iter().map(|&x| x as u128).sum();
            require!(
                total_shrinkable >= reduction as u128,
                RexError::ShrinkImpossible
            );

            // Floor pro-rata, then distribute the remainder greedily.
            let mut cuts: Vec<u64> = shrinkable
                .iter()
                .map(|&s| ((reduction as u128 * s as u128) / total_shrinkable) as u64)
                .collect();
            let mut leftover = reduction - cuts.iter().sum::<u64>();
            let mut i = 0usize;
            while leftover > 0 {
                // total_shrinkable ≥ reduction guarantees termination.
                if cuts[i] < shrinkable[i] {
                    cuts[i] += 1;
                    leftover -= 1;
                }
                i = (i + 1) % cuts.len();
            }

            for (sub, &cut) in subs.iter_mut().zip(cuts.iter()) {
                sub.allocation -= cut; // floored at deployed by construction
                sub.exit(&crate::ID)?; // write back (remaining account)
            }
            vault.alloc_total = vault
                .alloc_total
                .checked_sub(reduction)
                .ok_or(RexError::Overflow)?;
        }

        move_lamports(
            &vault_info,
            &ctx.accounts.owner.to_account_info(),
            lamports,
        )?;
        Ok(())
    }

    // ── owner: subscriptions ─────────────────────────────────────────────────

    pub fn subscribe(ctx: Context<Subscribe>, sid: u16, allocation: u64) -> Result<()> {
        require!(
            allocation >= MIN_ALLOCATION_LAMPORTS,
            RexError::AllocationTooSmall
        );
        let strategy = &ctx.accounts.strategy;
        require!(strategy.active, RexError::StrategyInactive);
        require!(strategy.accepting, RexError::StrategyNotAccepting);

        let vault_lamports = ctx.accounts.vault.to_account_info().lamports();
        let vault = &mut ctx.accounts.vault;
        let sub = &mut ctx.accounts.subscription;

        let fresh = sub.vault == Pubkey::default();
        if fresh {
            sub.vault = vault.key();
            sub.sid = sid;
            sub.allocation = 0;
            sub.deployed = 0;
            sub.loss_carry = 0;
        } else {
            require!(sub.vault == vault.key(), RexError::AccountMismatch);
            require!(sub.sid == sid, RexError::AccountMismatch);
            require!(!sub.active, RexError::SubscriptionActive);
            // Re-subscribe while an old exit may still be unwinding.
            require!(
                allocation >= sub.deployed,
                RexError::AllocationBelowDeployed
            );
        }

        let new_alloc_total = vault
            .alloc_total
            .checked_sub(sub.allocation)
            .and_then(|t| t.checked_add(allocation))
            .ok_or(RexError::Overflow)?;
        // Undeployed allocations must be backed by SOL in the vault (A6).
        require!(
            (vault_lamports as u128)
                >= vault.min_reserve as u128
                    + new_alloc_total.saturating_sub(vault.deployed_total) as u128,
            RexError::AllocationExceedsFree
        );

        sub.allocation = allocation;
        sub.active = true;
        sub.exit_requested = false;
        vault.alloc_total = new_alloc_total;
        Ok(())
    }

    pub fn set_allocation(ctx: Context<MutateSubscription>, _sid: u16, allocation: u64) -> Result<()> {
        let vault_lamports = ctx.accounts.vault.to_account_info().lamports();
        let vault = &mut ctx.accounts.vault;
        let sub = &mut ctx.accounts.subscription;
        require!(sub.active, RexError::SubscriptionInactive);
        require!(
            allocation >= MIN_ALLOCATION_LAMPORTS,
            RexError::AllocationTooSmall
        );
        require!(allocation >= sub.deployed, RexError::AllocationBelowDeployed);

        let new_alloc_total = vault
            .alloc_total
            .checked_sub(sub.allocation)
            .and_then(|t| t.checked_add(allocation))
            .ok_or(RexError::Overflow)?;
        require!(
            (vault_lamports as u128)
                >= vault.min_reserve as u128
                    + new_alloc_total.saturating_sub(vault.deployed_total) as u128,
            RexError::AllocationExceedsFree
        );

        sub.allocation = allocation;
        vault.alloc_total = new_alloc_total;
        Ok(())
    }

    /// Deactivate + flag for engine bulk exit (A4). Loss carry is forfeited.
    /// The allocation is floored to `deployed`; further shrink happens as the
    /// engine's exit sells reduce `deployed` (execute_copy sell path).
    pub fn unsubscribe(ctx: Context<MutateSubscription>, _sid: u16) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        let sub = &mut ctx.accounts.subscription;
        require!(sub.active, RexError::SubscriptionInactive);
        sub.active = false;
        sub.exit_requested = true;
        sub.loss_carry = 0; // forfeited (PRD §1.1)
        let release = sub.allocation.saturating_sub(sub.deployed);
        sub.allocation = sub.deployed;
        vault.alloc_total = vault.alloc_total.saturating_sub(release);
        Ok(())
    }

    /// Exit flag only (A4): buys stop instantly, engine market-sells ≤5 s.
    /// Reveals nothing; subscription stays active for the unwind sells.
    pub fn request_exit(ctx: Context<MutateSubscription>, _sid: u16) -> Result<()> {
        require!(ctx.accounts.subscription.active, RexError::SubscriptionInactive);
        ctx.accounts.subscription.exit_requested = true;
        Ok(())
    }

    pub fn pause_vault(ctx: Context<PauseVault>, paused: bool) -> Result<()> {
        ctx.accounts.vault.paused = paused; // blocks buys only (A5)
        Ok(())
    }

    // ── executor: copy engine ────────────────────────────────────────────────

    pub fn execute_copy<'info>(
        ctx: Context<'info, ExecuteCopy<'info>>,
        args: CopyArgs,
    ) -> Result<()> {
        let config = &ctx.accounts.config;
        require!(
            config.is_executor(ctx.accounts.executor.key),
            RexError::ExecutorNotRegistered
        );
        // §3.3.1 — only Config.paused halts sells; every other pause blocks buys only.
        require!(!config.paused, RexError::ConfigPaused);
        let is_buy = match args.side {
            0 => true,
            1 => false,
            _ => return err!(RexError::InvalidSide),
        };
        if is_buy {
            require!(!ctx.accounts.vault.paused, RexError::VaultPaused);
            require!(ctx.accounts.subscription.active, RexError::SubscriptionInactive);
            require!(
                !ctx.accounts.subscription.exit_requested,
                RexError::ExitRequested
            );
            require!(ctx.accounts.strategy.active, RexError::StrategyInactive);
        }
        // §3.3.2 whitelist.
        let amm_key = ctx.accounts.amm_program.key();
        require!(whitelist::is_whitelisted(&amm_key), RexError::AmmNotWhitelisted);

        // Day rollover + snapshots.
        let now = Clock::get()?.unix_timestamp;
        ctx.accounts.vault.roll_day(now);
        let vault_key = ctx.accounts.vault.key();
        let vault_owner = ctx.accounts.vault.owner;
        let vault_bump = ctx.accounts.vault.bump;
        let vault_info = ctx.accounts.vault.to_account_info();
        let lamports_pre = vault_info.lamports();
        let tokens_pre = ctx.accounts.vault_token_ata.amount;

        // Devnet fixture glue: the test_amm pool holds SOL as raw lamports and
        // cannot pull from a data-carrying PDA via system transfer, so the buy
        // leg is prepaid: vault → pool (pool = remaining_accounts[2] in the
        // swap account order), then test_amm verifies the prepaid amount.
        if is_buy && whitelist::is_test_amm(&amm_key) {
            require!(ctx.remaining_accounts.len() >= 3, RexError::UnexpectedCpiDelta);
            let pool_info = &ctx.remaining_accounts[2];
            require!(pool_info.owner == &amm_key, RexError::AccountMismatch);
            move_lamports(&vault_info, pool_info, args.amount_in)?;
        }

        // CPI — remaining accounts forwarded verbatim; vault PDA gains signer
        // wherever it appears (§3.3 item 4: outputs verified by balance delta,
        // never CPI return data).
        let metas: Vec<AccountMeta> = ctx
            .remaining_accounts
            .iter()
            .map(|a| AccountMeta {
                pubkey: *a.key,
                is_signer: a.is_signer || *a.key == vault_key,
                is_writable: a.is_writable,
            })
            .collect();
        let ix = Instruction {
            program_id: amm_key,
            accounts: metas,
            data: args.cpi_data.clone(),
        };
        let mut infos: Vec<AccountInfo<'info>> = ctx.remaining_accounts.to_vec();
        infos.push(ctx.accounts.amm_program.to_account_info());
        invoke_signed(
            &ix,
            &infos,
            &[&[b"vault", vault_owner.as_ref(), &[vault_bump]]],
        )?;

        // Post-CPI deltas.
        ctx.accounts.vault_token_ata.reload()?;
        let lamports_post = vault_info.lamports();
        let tokens_post = ctx.accounts.vault_token_ata.amount;

        let vault = &mut ctx.accounts.vault;
        let sub = &mut ctx.accounts.subscription;
        let position = &mut ctx.accounts.position;
        if position.sub == Pubkey::default() {
            position.sub = sub.key();
            position.mint = ctx.accounts.mint.key();
        } else {
            require!(position.sub == sub.key(), RexError::AccountMismatch);
            require!(position.mint == ctx.accounts.mint.key(), RexError::AccountMismatch);
        }

        if is_buy {
            // No fees on buys (I2).
            require!(
                args.expected_collector_fee == 0 && args.expected_referrer_fee == 0,
                RexError::NonZeroFeeOnFeelessPath
            );
            let sol_spent = lamports_pre
                .checked_sub(lamports_post)
                .ok_or(RexError::UnexpectedCpiDelta)?;
            require!(sol_spent > 0, RexError::UnexpectedCpiDelta);
            require!(sol_spent <= args.amount_in, RexError::UnexpectedCpiDelta);
            let tokens_got = tokens_post
                .checked_sub(tokens_pre)
                .ok_or(RexError::UnexpectedCpiDelta)?;
            require!(tokens_got >= args.min_out && tokens_got > 0, RexError::SlippageExceeded);

            // §3.3.6 caps.
            require!(
                sub.deployed
                    .checked_add(sol_spent)
                    .ok_or(RexError::Overflow)?
                    <= sub.allocation,
                RexError::AllocationExceeded
            );
            require!(
                vault
                    .daily_used
                    .checked_add(sol_spent)
                    .ok_or(RexError::Overflow)?
                    <= vault.effective_daily_cap(),
                RexError::DailyCapExceeded
            );
            require!(lamports_post >= vault.min_reserve, RexError::ReserveBreached);

            let pos_state = fee::apply_buy(
                fee::PositionState { qty: position.qty, wac: position.wac },
                tokens_got,
                sol_spent,
            )
            .map_err(map_fee_err)?;
            position.qty = pos_state.qty;
            position.wac = pos_state.wac;
            sub.deployed += sol_spent;
            vault.deployed_total = vault
                .deployed_total
                .checked_add(sol_spent)
                .ok_or(RexError::Overflow)?;
            vault.daily_used += sol_spent;
        } else {
            // SELL — never skipped, scaled, floored, or deprioritized.
            let tokens_sold = tokens_pre
                .checked_sub(tokens_post)
                .ok_or(RexError::UnexpectedCpiDelta)?;
            require!(tokens_sold == args.amount_in, RexError::UnexpectedCpiDelta);
            let gross = lamports_post
                .checked_sub(lamports_pre)
                .ok_or(RexError::UnexpectedCpiDelta)?;
            require!(gross >= args.min_out, RexError::SlippageExceeded);

            // Fee math re-derived on-chain (§1.1); must equal the args.
            let out = fee::apply_sell(
                fee::PositionState { qty: position.qty, wac: position.wac },
                tokens_sold,
                gross,
                sub.loss_carry,
                vault.referrer.is_some(),
            )
            .map_err(map_fee_err)?;
            require!(
                out.to_collector == args.expected_collector_fee
                    && out.to_referrer == args.expected_referrer_fee,
                RexError::FeeMismatch
            );

            position.qty = out.pos.qty;
            position.wac = out.pos.wac;
            sub.loss_carry = out.loss_carry_after;

            // Deployed basis shrinks by the sold cost basis.
            let dep_red = core::cmp::min(sub.deployed, out.basis);
            sub.deployed -= dep_red;
            vault.deployed_total = vault.deployed_total.saturating_sub(dep_red);
            if !sub.active {
                // Unwinding sub: allocation tracks deployed down (see unsubscribe).
                let release = sub.allocation.saturating_sub(sub.deployed);
                sub.allocation = sub.deployed;
                vault.alloc_total = vault.alloc_total.saturating_sub(release);
            }

            // Fee + referral transfers, same instruction, atomic (§3.3.5 / I5).
            if out.to_collector > 0 {
                move_lamports(
                    &vault_info,
                    &ctx.accounts.fee_collector.to_account_info(),
                    out.to_collector,
                )?;
            }
            if out.to_referrer > 0 {
                let referrer = vault.referrer.ok_or(RexError::BadReferralAccount)?;
                let referral_info = ctx
                    .accounts
                    .referral
                    .as_ref()
                    .ok_or(RexError::BadReferralAccount)?
                    .to_account_info();
                accrue_referral(
                    &referral_info,
                    &referrer,
                    &vault_info,
                    &ctx.accounts.executor.to_account_info(),
                    &ctx.accounts.system_program.to_account_info(),
                    out.to_referrer,
                )?;
            }
            // user_credit = gross − fees stays in the vault ⇒ I1 by construction.
        }
        Ok(())
    }

    /// Executor: swap free SOL → REX (§2.4). No fee; I6 post-check; REX is
    /// excluded from all strategy accounting (deployed/alloc untouched).
    pub fn convert_excess_to_rex(
        ctx: Context<ConvertExcessToRex>,
        lamports: u64,
        min_out: u64,
    ) -> Result<()> {
        let config = &ctx.accounts.config;
        require!(
            config.is_executor(ctx.accounts.executor.key),
            RexError::ExecutorNotRegistered
        );
        require!(!config.paused, RexError::ConfigPaused);
        let amm_key = ctx.accounts.amm_program.key();
        require!(whitelist::is_whitelisted(&amm_key), RexError::AmmNotWhitelisted);
        // Devnet composes the test_amm ABI directly; mainnet venue = M6 (§11.3).
        require!(whitelist::is_test_amm(&amm_key), RexError::RouteUnimplemented);

        let vault = &ctx.accounts.vault;
        let vault_info = vault.to_account_info();
        let lamports_pre = vault_info.lamports();
        let rex_pre = ctx.accounts.vault_rex_ata.amount;

        // Buy-leg prepay (see execute_copy note), then CPI with vault as user.
        require!(
            ctx.accounts.pool.owner == &amm_key,
            RexError::AccountMismatch
        );
        move_lamports(&vault_info, &ctx.accounts.pool.to_account_info(), lamports)?;
        let ix = test_amm_swap_ix(
            &amm_key,
            &vault.key(),
            &ctx.accounts.rex_mint.key(),
            ctx.accounts.pool.key,
            ctx.accounts.pool_ata.key,
            &ctx.accounts.vault_rex_ata.key(),
            &ctx.accounts.token_program.key(),
            &ctx.accounts.system_program.key(),
            true,
            lamports,
            min_out,
        );
        invoke_signed(
            &ix,
            &[
                vault_info.clone(),
                ctx.accounts.rex_mint.to_account_info(),
                ctx.accounts.pool.to_account_info(),
                ctx.accounts.pool_ata.to_account_info(),
                ctx.accounts.vault_rex_ata.to_account_info(),
                ctx.accounts.token_program.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
                ctx.accounts.amm_program.to_account_info(),
            ],
            &[&[b"vault", vault.owner.as_ref(), &[vault.bump]]],
        )?;

        ctx.accounts.vault_rex_ata.reload()?;
        let lamports_post = vault_info.lamports();
        let rex_got = ctx
            .accounts
            .vault_rex_ata
            .amount
            .checked_sub(rex_pre)
            .ok_or(RexError::UnexpectedCpiDelta)?;
        require!(rex_got >= min_out && rex_got > 0, RexError::SlippageExceeded);
        require!(
            lamports_pre.checked_sub(lamports_post) == Some(lamports),
            RexError::UnexpectedCpiDelta
        );
        // I6: conversion draws FREE balance only.
        let vault = &ctx.accounts.vault;
        require!(
            (lamports_post as u128) >= vault.min_reserve as u128 + vault.earmark() as u128,
            RexError::ConversionBreaksReserve
        );
        Ok(())
    }

    /// Owner: unwind REX → SOL (§2.4). Input mint == Config.rex_mint; no fee;
    /// composable with `withdraw` in one transaction (withdraw_with_unwind).
    pub fn owner_swap_rex_to_sol(
        ctx: Context<OwnerSwapRexToSol>,
        qty: u64,
        min_out: u64,
    ) -> Result<()> {
        let amm_key = ctx.accounts.amm_program.key();
        require!(whitelist::is_whitelisted(&amm_key), RexError::AmmNotWhitelisted);
        require!(whitelist::is_test_amm(&amm_key), RexError::RouteUnimplemented);

        let vault = &ctx.accounts.vault;
        let vault_info = vault.to_account_info();
        let lamports_pre = vault_info.lamports();
        let rex_pre = ctx.accounts.vault_rex_ata.amount;

        let ix = test_amm_swap_ix(
            &amm_key,
            &vault.key(),
            &ctx.accounts.rex_mint.key(),
            ctx.accounts.pool.key,
            ctx.accounts.pool_ata.key,
            &ctx.accounts.vault_rex_ata.key(),
            &ctx.accounts.token_program.key(),
            &ctx.accounts.system_program.key(),
            false,
            qty,
            min_out,
        );
        invoke_signed(
            &ix,
            &[
                vault_info.clone(),
                ctx.accounts.rex_mint.to_account_info(),
                ctx.accounts.pool.to_account_info(),
                ctx.accounts.pool_ata.to_account_info(),
                ctx.accounts.vault_rex_ata.to_account_info(),
                ctx.accounts.token_program.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
                ctx.accounts.amm_program.to_account_info(),
            ],
            &[&[b"vault", vault.owner.as_ref(), &[vault.bump]]],
        )?;

        ctx.accounts.vault_rex_ata.reload()?;
        let sol_got = vault_info
            .lamports()
            .checked_sub(lamports_pre)
            .ok_or(RexError::UnexpectedCpiDelta)?;
        require!(sol_got >= min_out, RexError::SlippageExceeded);
        require!(
            rex_pre.checked_sub(ctx.accounts.vault_rex_ata.amount) == Some(qty),
            RexError::UnexpectedCpiDelta
        );
        // No fee on unwinds (I2). SOL lands in the vault, not the owner wallet.
        Ok(())
    }

    // ── owner: withdraw in $REX (product default — user directive 2026-08-04)

    /// Owner: withdraw already-converted REX from the vault ATA to the owner's
    /// ATA. Owner-signature-only, forever (same rule as `withdraw`). REX sits
    /// outside strategy accounting (§2.4) — no reserve/earmark interaction.
    pub fn withdraw_rex(ctx: Context<WithdrawRex>, qty: u64) -> Result<()> {
        require!(qty > 0, RexError::InsufficientFunds);
        let owner_key = ctx.accounts.vault.owner;
        let bump = ctx.accounts.vault.bump;
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                token::Transfer {
                    from: ctx.accounts.vault_rex_ata.to_account_info(),
                    to: ctx.accounts.owner_rex_ata.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[&[b"vault", owner_key.as_ref(), &[bump]]],
            ),
            qty,
        )?;
        Ok(())
    }

    /// Owner: withdraw free SOL as REX — swap free SOL → REX (no fee, same
    /// venue rules as convert_excess_to_rex) and deliver the REX to the
    /// owner's ATA in the same instruction. Free balance only: post-swap the
    /// vault must still cover min_reserve + the undeployed earmark.
    pub fn withdraw_as_rex(
        ctx: Context<WithdrawAsRex>,
        lamports: u64,
        min_out: u64,
    ) -> Result<()> {
        require!(lamports > 0, RexError::InsufficientFunds);
        let amm_key = ctx.accounts.amm_program.key();
        require!(whitelist::is_whitelisted(&amm_key), RexError::AmmNotWhitelisted);
        require!(whitelist::is_test_amm(&amm_key), RexError::RouteUnimplemented);

        let owner_key = ctx.accounts.vault.owner;
        let bump = ctx.accounts.vault.bump;
        let vault_info = ctx.accounts.vault.to_account_info();
        let lamports_pre = vault_info.lamports();
        let rex_pre = ctx.accounts.vault_rex_ata.amount;

        // Buy-leg prepay (see execute_copy note), then CPI with vault as user.
        require!(
            ctx.accounts.pool.owner == &amm_key,
            RexError::AccountMismatch
        );
        move_lamports(&vault_info, &ctx.accounts.pool.to_account_info(), lamports)?;
        let ix = test_amm_swap_ix(
            &amm_key,
            &ctx.accounts.vault.key(),
            &ctx.accounts.rex_mint.key(),
            ctx.accounts.pool.key,
            ctx.accounts.pool_ata.key,
            &ctx.accounts.vault_rex_ata.key(),
            &ctx.accounts.token_program.key(),
            &ctx.accounts.system_program.key(),
            true,
            lamports,
            min_out,
        );
        invoke_signed(
            &ix,
            &[
                vault_info.clone(),
                ctx.accounts.rex_mint.to_account_info(),
                ctx.accounts.pool.to_account_info(),
                ctx.accounts.pool_ata.to_account_info(),
                ctx.accounts.vault_rex_ata.to_account_info(),
                ctx.accounts.token_program.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
                ctx.accounts.amm_program.to_account_info(),
            ],
            &[&[b"vault", owner_key.as_ref(), &[bump]]],
        )?;

        ctx.accounts.vault_rex_ata.reload()?;
        let lamports_post = vault_info.lamports();
        let rex_got = ctx
            .accounts
            .vault_rex_ata
            .amount
            .checked_sub(rex_pre)
            .ok_or(RexError::UnexpectedCpiDelta)?;
        require!(rex_got >= min_out && rex_got > 0, RexError::SlippageExceeded);
        require!(
            lamports_pre.checked_sub(lamports_post) == Some(lamports),
            RexError::UnexpectedCpiDelta
        );
        // Free balance only (same shape as convert_excess_to_rex's I6 check).
        {
            let vault = &ctx.accounts.vault;
            require!(
                (lamports_post as u128) >= vault.min_reserve as u128 + vault.earmark() as u128,
                RexError::ConversionBreaksReserve
            );
        }
        // Delivery leg: vault ATA → owner ATA, same instruction (no fee §2.4).
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                token::Transfer {
                    from: ctx.accounts.vault_rex_ata.to_account_info(),
                    to: ctx.accounts.owner_rex_ata.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[&[b"vault", owner_key.as_ref(), &[bump]]],
            ),
            rex_got,
        )?;
        Ok(())
    }

    // ── referrals ────────────────────────────────────────────────────────────

    pub fn claim_referral(ctx: Context<ClaimReferral>) -> Result<()> {
        let amount = ctx.accounts.referral.accrued;
        require!(amount > 0, RexError::NothingToClaim);
        let referral_info = ctx.accounts.referral.to_account_info();
        move_lamports(
            &referral_info,
            &ctx.accounts.referrer.to_account_info(),
            amount,
        )?;
        let referral = &mut ctx.accounts.referral;
        referral.accrued = 0;
        referral.claimed = referral
            .claimed
            .checked_add(amount)
            .ok_or(RexError::Overflow)?;
        // PDA + rent persist (A10).
        Ok(())
    }

    // ── housekeeping ─────────────────────────────────────────────────────────

    pub fn close_position(ctx: Context<ClosePosition>) -> Result<()> {
        let signer = ctx.accounts.signer.key();
        let is_owner = signer == ctx.accounts.vault.owner;
        let is_exec = ctx.accounts.config.is_executor(&signer);
        require!(is_owner || is_exec, RexError::NotOwnerOrExecutor);
        require!(ctx.accounts.position.qty == 0, RexError::PositionNotEmpty);
        // `close = vault` constraint returns rent to the vault.
        Ok(())
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Referral accrual (manual init_if_needed on an optional account)
// ─────────────────────────────────────────────────────────────────────────────

/// Verify/create the `["ref", referrer]` PDA (payer: executor — A10), move the
/// referral fee from the vault onto it, and bump the accrual counters.
fn accrue_referral<'info>(
    referral_info: &AccountInfo<'info>,
    referrer: &Pubkey,
    vault_info: &AccountInfo<'info>,
    executor_info: &AccountInfo<'info>,
    system_program_info: &AccountInfo<'info>,
    amount: u64,
) -> Result<()> {
    let (pda, bump) = Pubkey::find_program_address(&[b"ref", referrer.as_ref()], &crate::ID);
    require!(referral_info.key == &pda, RexError::BadReferralAccount);
    require!(referral_info.is_writable, RexError::BadReferralAccount);

    let space = 8 + Referral::INIT_SPACE;
    if referral_info.data_is_empty() {
        let rent_min = Rent::get()?.minimum_balance(space);
        let seeds: &[&[u8]] = &[b"ref", referrer.as_ref(), &[bump]];
        if referral_info.lamports() == 0 {
            invoke_signed(
                &system_instruction::create_account(
                    executor_info.key,
                    &pda,
                    rent_min,
                    space as u64,
                    &crate::ID,
                ),
                &[
                    executor_info.clone(),
                    referral_info.clone(),
                    system_program_info.clone(),
                ],
                &[seeds],
            )?;
        } else {
            // Pre-funded PDA: top up, allocate, assign.
            if referral_info.lamports() < rent_min {
                invoke(
                    &system_instruction::transfer(
                        executor_info.key,
                        &pda,
                        rent_min - referral_info.lamports(),
                    ),
                    &[
                        executor_info.clone(),
                        referral_info.clone(),
                        system_program_info.clone(),
                    ],
                )?;
            }
            invoke_signed(
                &system_instruction::allocate(&pda, space as u64),
                &[referral_info.clone(), system_program_info.clone()],
                &[seeds],
            )?;
            invoke_signed(
                &system_instruction::assign(&pda, &crate::ID),
                &[referral_info.clone(), system_program_info.clone()],
                &[seeds],
            )?;
        }
        let fresh = Referral {
            referrer: *referrer,
            accrued: 0,
            lifetime_accrued: 0,
            claimed: 0,
        };
        let mut data = referral_info.try_borrow_mut_data()?;
        let mut cursor: &mut [u8] = &mut data[..];
        // try_serialize writes discriminator + fields.
        fresh.try_serialize(&mut cursor)?;
    }

    // Deserialize (discriminator-checked), mutate, write back.
    require!(referral_info.owner == &crate::ID, RexError::BadReferralAccount);
    let mut state: Referral = {
        let data = referral_info.try_borrow_data()?;
        let mut cursor: &[u8] = &data[..];
        Referral::try_deserialize(&mut cursor).map_err(|_| RexError::BadReferralAccount)?
    };
    require!(state.referrer == *referrer, RexError::BadReferralAccount);
    state.accrued = state.accrued.checked_add(amount).ok_or(RexError::Overflow)?;
    state.lifetime_accrued = state
        .lifetime_accrued
        .checked_add(amount)
        .ok_or(RexError::Overflow)?;
    {
        let mut data = referral_info.try_borrow_mut_data()?;
        let mut cursor: &mut [u8] = &mut data[..];
        state.try_serialize(&mut cursor)?;
    }
    // Claimable lamports live on the PDA itself (I5 path 3).
    move_lamports(vault_info, referral_info, amount)?;
    Ok(())
}

// ─────────────────────────────────────────────────────────────────────────────
// Accounts (orders are contract: anchorIx.ts / synth lib.ts / INTERFACES §2)
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        init,
        payer = payer,
        space = 8 + Config::INIT_SPACE,
        seeds = [b"config"],
        bump
    )]
    pub config: Account<'info, Config>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(id: u16)]
pub struct RegisterStrategy<'info> {
    #[account(mut, address = config.admin @ RexError::AdminOnly)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    #[account(
        init,
        payer = admin,
        space = 8 + Strategy::INIT_SPACE,
        seeds = [b"strategy", id.to_le_bytes().as_ref()],
        bump
    )]
    pub strategy: Account<'info, Strategy>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(id: u16)]
pub struct SetStrategy<'info> {
    #[account(address = config.admin @ RexError::AdminOnly)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [b"strategy", id.to_le_bytes().as_ref()], bump)]
    pub strategy: Account<'info, Strategy>,
}

#[derive(Accounts)]
pub struct AdminConfig<'info> {
    #[account(address = config.admin @ RexError::AdminOnly)]
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
pub struct InitVault<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        init,
        payer = owner,
        space = 8 + Vault::INIT_SPACE,
        seeds = [b"vault", owner.key().as_ref()],
        bump
    )]
    pub vault: Account<'info, Vault>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// Any real Vault (anyone may deposit; plain transfers also credited).
    #[account(mut)]
    pub vault: Account<'info, Vault>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [b"vault", owner.key().as_ref()],
        bump = vault.bump,
        has_one = owner
    )]
    pub vault: Account<'info, Vault>,
    pub system_program: Program<'info, System>,
    // remaining_accounts: active Subscription PDAs (A12 pro-rata shrink).
}

#[derive(Accounts)]
#[instruction(sid: u16)]
pub struct Subscribe<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [b"vault", owner.key().as_ref()],
        bump = vault.bump,
        has_one = owner
    )]
    pub vault: Account<'info, Vault>,
    #[account(seeds = [b"strategy", sid.to_le_bytes().as_ref()], bump)]
    pub strategy: Account<'info, Strategy>,
    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + Subscription::INIT_SPACE,
        seeds = [b"sub", vault.key().as_ref(), sid.to_le_bytes().as_ref()],
        bump
    )]
    pub subscription: Account<'info, Subscription>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(sid: u16)]
pub struct MutateSubscription<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [b"vault", owner.key().as_ref()],
        bump = vault.bump,
        has_one = owner
    )]
    pub vault: Account<'info, Vault>,
    #[account(
        mut,
        seeds = [b"sub", vault.key().as_ref(), sid.to_le_bytes().as_ref()],
        bump
    )]
    pub subscription: Account<'info, Subscription>,
}

#[derive(Accounts)]
pub struct PauseVault<'info> {
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [b"vault", owner.key().as_ref()],
        bump = vault.bump,
        has_one = owner
    )]
    pub vault: Account<'info, Vault>,
}

/// Order FROZEN by INTERFACES §2.
#[derive(Accounts)]
#[instruction(args: CopyArgs)]
pub struct ExecuteCopy<'info> {
    #[account(seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    #[account(seeds = [b"strategy", args.sid.to_le_bytes().as_ref()], bump)]
    pub strategy: Account<'info, Strategy>,
    #[account(mut)]
    pub vault: Account<'info, Vault>,
    #[account(
        mut,
        seeds = [b"sub", vault.key().as_ref(), args.sid.to_le_bytes().as_ref()],
        bump
    )]
    pub subscription: Account<'info, Subscription>,
    #[account(
        init_if_needed,
        payer = executor,
        space = 8 + Position::INIT_SPACE,
        seeds = [b"pos", subscription.key().as_ref(), mint.key().as_ref()],
        bump
    )]
    pub position: Account<'info, Position>,
    pub mint: Account<'info, Mint>,
    #[account(
        init_if_needed,
        payer = executor,
        associated_token::mint = mint,
        associated_token::authority = vault
    )]
    pub vault_token_ata: Account<'info, TokenAccount>,
    #[account(mut)]
    pub executor: Signer<'info>,
    /// CHECK: lamport destination only; pinned to Config.fee_collector.
    #[account(mut, address = config.fee_collector)]
    pub fee_collector: UncheckedAccount<'info>,
    /// CHECK: ["ref", vault.referrer] PDA — verified + init_if_needed manually
    /// in `accrue_referral` (payer: executor, A10). Optional: required only
    /// when a referral fee is due.
    #[account(mut)]
    pub referral: Option<UncheckedAccount<'info>>,
    /// CHECK: whitelist-verified in the handler (§3.3.2 / I8).
    pub amm_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    // remaining_accounts: forwarded verbatim to the AMM CPI.
}

/// Executor-facing; order defined HERE (engine M2 must compose exactly this —
/// INTERFACES §2 does not pin it).
#[derive(Accounts)]
pub struct ConvertExcessToRex<'info> {
    #[account(mut)]
    pub executor: Signer<'info>,
    #[account(seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub vault: Account<'info, Vault>,
    #[account(address = config.rex_mint)]
    pub rex_mint: Account<'info, Mint>,
    #[account(
        init_if_needed,
        payer = executor,
        associated_token::mint = rex_mint,
        associated_token::authority = vault
    )]
    pub vault_rex_ata: Account<'info, TokenAccount>,
    /// CHECK: test_amm pool PDA — ownership checked against amm_program.
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: pool ATA — validated by the AMM itself.
    #[account(mut)]
    pub pool_ata: UncheckedAccount<'info>,
    /// CHECK: whitelist-verified in the handler.
    pub amm_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

/// Order FROZEN by services/api/src/anchorIx.ts (ownerSwapRexToSolIx).
#[derive(Accounts)]
pub struct OwnerSwapRexToSol<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [b"vault", owner.key().as_ref()],
        bump = vault.bump,
        has_one = owner
    )]
    pub vault: Account<'info, Vault>,
    /// Input mint == Config.rex_mint, always (§3.2).
    #[account(address = config.rex_mint)]
    pub rex_mint: Account<'info, Mint>,
    #[account(
        mut,
        token::mint = rex_mint,
        token::authority = vault
    )]
    pub vault_rex_ata: Account<'info, TokenAccount>,
    /// CHECK: test_amm pool PDA — the AMM validates it against its own seeds.
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: pool ATA — validated by the AMM itself.
    #[account(mut)]
    pub pool_ata: UncheckedAccount<'info>,
    /// CHECK: whitelist-verified in the handler.
    pub amm_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// Order FROZEN by services/api/src/anchorIx.ts (withdrawRexIx).
#[derive(Accounts)]
pub struct WithdrawRex<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    #[account(
        seeds = [b"vault", owner.key().as_ref()],
        bump = vault.bump,
        has_one = owner
    )]
    pub vault: Account<'info, Vault>,
    #[account(address = config.rex_mint)]
    pub rex_mint: Account<'info, Mint>,
    #[account(
        mut,
        token::mint = rex_mint,
        token::authority = vault
    )]
    pub vault_rex_ata: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = owner,
        associated_token::mint = rex_mint,
        associated_token::authority = owner
    )]
    pub owner_rex_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

/// Order FROZEN by services/api/src/anchorIx.ts (withdrawAsRexIx).
#[derive(Accounts)]
pub struct WithdrawAsRex<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [b"vault", owner.key().as_ref()],
        bump = vault.bump,
        has_one = owner
    )]
    pub vault: Account<'info, Vault>,
    #[account(address = config.rex_mint)]
    pub rex_mint: Account<'info, Mint>,
    #[account(
        mut,
        token::mint = rex_mint,
        token::authority = vault
    )]
    pub vault_rex_ata: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = owner,
        associated_token::mint = rex_mint,
        associated_token::authority = owner
    )]
    pub owner_rex_ata: Account<'info, TokenAccount>,
    /// CHECK: test_amm pool PDA — ownership checked against amm_program.
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: pool ATA — validated by the AMM itself.
    #[account(mut)]
    pub pool_ata: UncheckedAccount<'info>,
    /// CHECK: whitelist-verified in the handler.
    pub amm_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

/// Order FROZEN by services/api/src/anchorIx.ts (claimReferralIx).
#[derive(Accounts)]
pub struct ClaimReferral<'info> {
    #[account(mut)]
    pub referrer: Signer<'info>,
    #[account(
        mut,
        seeds = [b"ref", referrer.key().as_ref()],
        bump,
        has_one = referrer
    )]
    pub referral: Account<'info, Referral>,
}

#[derive(Accounts)]
pub struct ClosePosition<'info> {
    pub signer: Signer<'info>,
    #[account(seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub vault: Account<'info, Vault>,
    #[account(constraint = subscription.vault == vault.key() @ RexError::AccountMismatch)]
    pub subscription: Account<'info, Subscription>,
    #[account(
        mut,
        constraint = position.sub == subscription.key() @ RexError::AccountMismatch,
        close = vault
    )]
    pub position: Account<'info, Position>,
}
