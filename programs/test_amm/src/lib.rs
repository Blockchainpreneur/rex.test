//! test_amm — constant-product, zero-fee AMM fixture (INTERFACES §3, PRD A3).
//!
//! Devnet builds ONLY: pump.fun/PumpSwap/Raydium/Meteora/Jupiter do not exist
//! on devnet, so the synth harness builds pools here. rexfun_vault whitelists
//! this program id exclusively under its `devnet` feature (I8) — a mainnet
//! build provably excludes it.
//!
//! SOL is held as raw lamports on the Pool PDA. `user` may be a plain wallet
//! (synth leader) or the rexfun_vault Vault PDA signing via invoke_signed.
//! SOL legs:
//!   user → pool: system transfer when `user` is system-owned; when `user` is
//!     a data-carrying program PDA (the vault), the calling program PREPAYS the
//!     pool and this program verifies the prepaid lamports instead (a system
//!     transfer from a data-carrying account is illegal on Solana).
//!   pool → user: direct lamport arithmetic on the pool PDA (this program owns
//!     it), crediting any user account.
//!
//! Permissionless by design (devnet trap fixture): add/remove_liquidity exist
//! to generate LP-op noise on leader wallets (§10.2.5). No LP shares.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke;
use anchor_lang::solana_program::system_instruction;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

declare_id!("BaFepAr14EsgngXvXRqcYbkHNM3fjhobdwABTqyw8CBi");

#[error_code]
pub enum AmmError {
    #[msg("arithmetic overflow")]
    Overflow,
    #[msg("slippage: output below min_out")]
    SlippageExceeded,
    #[msg("insufficient reserves")]
    InsufficientReserves,
    #[msg("zero amount")]
    ZeroAmount,
    #[msg("SOL leg not prepaid by calling program")]
    NotPrepaid,
}

#[account]
#[derive(InitSpace)]
pub struct Pool {
    pub mint: Pubkey,
    pub bump: u8,
    pub sol_reserve: u64,
    pub token_reserve: u64,
}

fn floor_out(reserve_out: u64, amount_in: u64, reserve_in: u64) -> Result<u64> {
    // out = floor(reserve_out * amount_in / (reserve_in + amount_in))
    let den = (reserve_in as u128)
        .checked_add(amount_in as u128)
        .ok_or(AmmError::Overflow)?;
    let num = (reserve_out as u128)
        .checked_mul(amount_in as u128)
        .ok_or(AmmError::Overflow)?;
    Ok((num / den) as u64)
}

/// Debit the pool PDA (owned by this program) and credit `to`.
fn pool_pay(pool: &AccountInfo, to: &AccountInfo, lamports: u64) -> Result<()> {
    let pool_post = pool
        .lamports()
        .checked_sub(lamports)
        .ok_or(AmmError::InsufficientReserves)?;
    let to_post = to
        .lamports()
        .checked_add(lamports)
        .ok_or(AmmError::Overflow)?;
    **pool.try_borrow_mut_lamports()? = pool_post;
    **to.try_borrow_mut_lamports()? = to_post;
    Ok(())
}

#[program]
pub mod test_amm {
    use super::*;

    pub fn init_pool(ctx: Context<InitPool>, sol_amount: u64, token_amount: u64) -> Result<()> {
        require!(sol_amount > 0 && token_amount > 0, AmmError::ZeroAmount);
        // SOL leg: payer is a normal wallet.
        invoke(
            &system_instruction::transfer(
                ctx.accounts.payer.key,
                &ctx.accounts.pool.key(),
                sol_amount,
            ),
            &[
                ctx.accounts.payer.to_account_info(),
                ctx.accounts.pool.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
            ],
        )?;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.payer_ata.to_account_info(),
                    to: ctx.accounts.pool_ata.to_account_info(),
                    authority: ctx.accounts.payer.to_account_info(),
                },
            ),
            token_amount,
        )?;
        let pool = &mut ctx.accounts.pool;
        pool.mint = ctx.accounts.mint.key();
        pool.bump = ctx.bumps.pool;
        pool.sol_reserve = sol_amount;
        pool.token_reserve = token_amount;
        Ok(())
    }

    pub fn swap(
        ctx: Context<Swap>,
        sol_to_token: bool,
        amount_in: u64,
        min_out: u64,
    ) -> Result<()> {
        require!(amount_in > 0, AmmError::ZeroAmount);
        let mint_key = ctx.accounts.mint.key();
        let pool_info = ctx.accounts.pool.to_account_info();
        let rent_min = Rent::get()?.minimum_balance(pool_info.data_len());

        if sol_to_token {
            let out = floor_out(
                ctx.accounts.pool.token_reserve,
                amount_in,
                ctx.accounts.pool.sol_reserve,
            )?;
            require!(out >= min_out, AmmError::SlippageExceeded);

            // SOL in.
            if ctx.accounts.user.owner == &anchor_lang::system_program::ID {
                invoke(
                    &system_instruction::transfer(
                        ctx.accounts.user.key,
                        &ctx.accounts.pool.key(),
                        amount_in,
                    ),
                    &[
                        ctx.accounts.user.to_account_info(),
                        pool_info.clone(),
                        ctx.accounts.system_program.to_account_info(),
                    ],
                )?;
            } else {
                // Data-carrying PDA user (rexfun vault): calling program must
                // have prepaid `amount_in` on top of rent + booked reserve.
                let expected = rent_min
                    .checked_add(ctx.accounts.pool.sol_reserve)
                    .and_then(|v| v.checked_add(amount_in))
                    .ok_or(AmmError::Overflow)?;
                require!(pool_info.lamports() >= expected, AmmError::NotPrepaid);
            }

            // Token out (pool authority signs).
            let pool_bump = ctx.accounts.pool.bump;
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    Transfer {
                        from: ctx.accounts.pool_ata.to_account_info(),
                        to: ctx.accounts.user_ata.to_account_info(),
                        authority: pool_info.clone(),
                    },
                    &[&[b"pool", mint_key.as_ref(), &[pool_bump]]],
                ),
                out,
            )?;

            let pool = &mut ctx.accounts.pool;
            pool.sol_reserve = pool
                .sol_reserve
                .checked_add(amount_in)
                .ok_or(AmmError::Overflow)?;
            pool.token_reserve = pool
                .token_reserve
                .checked_sub(out)
                .ok_or(AmmError::InsufficientReserves)?;
        } else {
            let out = floor_out(
                ctx.accounts.pool.sol_reserve,
                amount_in,
                ctx.accounts.pool.token_reserve,
            )?;
            require!(out >= min_out, AmmError::SlippageExceeded);
            require!(
                ctx.accounts.pool.sol_reserve >= out,
                AmmError::InsufficientReserves
            );

            // Token in (user authority — signer directly or via caller's
            // invoke_signed; signer privileges propagate through CPI).
            token::transfer(
                CpiContext::new(
                    ctx.accounts.token_program.to_account_info(),
                    Transfer {
                        from: ctx.accounts.user_ata.to_account_info(),
                        to: ctx.accounts.pool_ata.to_account_info(),
                        authority: ctx.accounts.user.to_account_info(),
                    },
                ),
                amount_in,
            )?;

            // SOL out: direct arithmetic (works for any user, incl. vault PDA).
            pool_pay(&pool_info, &ctx.accounts.user.to_account_info(), out)?;

            let pool = &mut ctx.accounts.pool;
            pool.token_reserve = pool
                .token_reserve
                .checked_add(amount_in)
                .ok_or(AmmError::Overflow)?;
            pool.sol_reserve -= out;
        }
        Ok(())
    }

    /// LP-op trap fixture (payer-signed wallet only).
    pub fn add_liquidity(
        ctx: Context<Liquidity>,
        sol_amount: u64,
        token_amount: u64,
    ) -> Result<()> {
        if sol_amount > 0 {
            invoke(
                &system_instruction::transfer(
                    ctx.accounts.payer.key,
                    &ctx.accounts.pool.key(),
                    sol_amount,
                ),
                &[
                    ctx.accounts.payer.to_account_info(),
                    ctx.accounts.pool.to_account_info(),
                    ctx.accounts.system_program.to_account_info(),
                ],
            )?;
        }
        if token_amount > 0 {
            token::transfer(
                CpiContext::new(
                    ctx.accounts.token_program.to_account_info(),
                    Transfer {
                        from: ctx.accounts.payer_ata.to_account_info(),
                        to: ctx.accounts.pool_ata.to_account_info(),
                        authority: ctx.accounts.payer.to_account_info(),
                    },
                ),
                token_amount,
            )?;
        }
        let pool = &mut ctx.accounts.pool;
        pool.sol_reserve = pool
            .sol_reserve
            .checked_add(sol_amount)
            .ok_or(AmmError::Overflow)?;
        pool.token_reserve = pool
            .token_reserve
            .checked_add(token_amount)
            .ok_or(AmmError::Overflow)?;
        Ok(())
    }

    /// LP-op trap fixture. Permissionless on purpose — devnet only.
    pub fn remove_liquidity(
        ctx: Context<Liquidity>,
        sol_amount: u64,
        token_amount: u64,
    ) -> Result<()> {
        if sol_amount > 0 {
            require!(
                ctx.accounts.pool.sol_reserve >= sol_amount,
                AmmError::InsufficientReserves
            );
            pool_pay(
                &ctx.accounts.pool.to_account_info(),
                &ctx.accounts.payer.to_account_info(),
                sol_amount,
            )?;
        }
        if token_amount > 0 {
            let mint_key = ctx.accounts.mint.key();
            let pool_bump = ctx.accounts.pool.bump;
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    Transfer {
                        from: ctx.accounts.pool_ata.to_account_info(),
                        to: ctx.accounts.payer_ata.to_account_info(),
                        authority: ctx.accounts.pool.to_account_info(),
                    },
                    &[&[b"pool", mint_key.as_ref(), &[pool_bump]]],
                ),
                token_amount,
            )?;
        }
        let pool = &mut ctx.accounts.pool;
        pool.sol_reserve = pool
            .sol_reserve
            .checked_sub(sol_amount)
            .ok_or(AmmError::InsufficientReserves)?;
        pool.token_reserve = pool
            .token_reserve
            .checked_sub(token_amount)
            .ok_or(AmmError::InsufficientReserves)?;
        Ok(())
    }
}

// Account orders FROZEN by INTERFACES §3 / tools/synth/src/lib.ts.

#[derive(Accounts)]
pub struct InitPool<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub mint: Account<'info, Mint>,
    #[account(
        init,
        payer = payer,
        space = 8 + Pool::INIT_SPACE,
        seeds = [b"pool", mint.key().as_ref()],
        bump
    )]
    pub pool: Account<'info, Pool>,
    #[account(
        init,
        payer = payer,
        associated_token::mint = mint,
        associated_token::authority = pool
    )]
    pub pool_ata: Account<'info, TokenAccount>,
    #[account(mut, token::mint = mint)]
    pub payer_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Swap<'info> {
    /// Wallet or vault PDA (signer via caller's invoke_signed).
    #[account(mut)]
    pub user: Signer<'info>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [b"pool", mint.key().as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, Pool>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = pool
    )]
    pub pool_ata: Account<'info, TokenAccount>,
    #[account(mut, token::mint = mint)]
    pub user_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Liquidity<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [b"pool", mint.key().as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, Pool>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = pool
    )]
    pub pool_ata: Account<'info, TokenAccount>,
    #[account(mut, token::mint = mint)]
    pub payer_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}
