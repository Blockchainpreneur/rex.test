use anchor_lang::prelude::*;

#[error_code]
pub enum RexError {
    #[msg("arithmetic overflow")]
    Overflow,
    #[msg("config is paused")]
    ConfigPaused,
    #[msg("vault is paused (buys only)")]
    VaultPaused,
    #[msg("subscription is not active")]
    SubscriptionInactive,
    #[msg("subscription already active")]
    SubscriptionActive,
    #[msg("exit requested; buys blocked")]
    ExitRequested,
    #[msg("strategy is not active")]
    StrategyInactive,
    #[msg("strategy is not accepting")]
    StrategyNotAccepting,
    #[msg("signer is not a registered executor")]
    ExecutorNotRegistered,
    #[msg("executor list is full")]
    ExecutorListFull,
    #[msg("executor already registered")]
    ExecutorAlreadyRegistered,
    #[msg("executor not found")]
    ExecutorNotFound,
    #[msg("admin signature required")]
    AdminOnly,
    #[msg("referrer must differ from owner")]
    ReferrerIsOwner,
    #[msg("CPI target is not whitelisted")]
    AmmNotWhitelisted,
    #[msg("insufficient vault funds")]
    InsufficientFunds,
    #[msg("withdrawal would breach min_reserve + earmarks")]
    ReserveBreached,
    #[msg("allocation below 0.25 SOL minimum")]
    AllocationTooSmall,
    #[msg("allocation below deployed basis")]
    AllocationBelowDeployed,
    #[msg("allocations exceed free SOL")]
    AllocationExceedsFree,
    #[msg("daily cap exceeded")]
    DailyCapExceeded,
    #[msg("buy exceeds subscription allocation")]
    AllocationExceeded,
    #[msg("slippage: output below min_out")]
    SlippageExceeded,
    #[msg("CPI consumed unexpected amounts")]
    UnexpectedCpiDelta,
    #[msg("fee args do not match on-chain re-derivation")]
    FeeMismatch,
    #[msg("expected zero fees on this path")]
    NonZeroFeeOnFeelessPath,
    #[msg("position quantity insufficient")]
    InsufficientPosition,
    #[msg("position not empty")]
    PositionNotEmpty,
    #[msg("referral account missing or wrong PDA")]
    BadReferralAccount,
    #[msg("nothing to claim")]
    NothingToClaim,
    #[msg("invalid side (0=buy, 1=sell)")]
    InvalidSide,
    #[msg("remaining account is not a valid active subscription of this vault")]
    BadSubscriptionAccount,
    #[msg("duplicate subscription in remaining accounts")]
    DuplicateSubscription,
    #[msg("cannot shrink allocations enough to cover this withdrawal")]
    ShrinkImpossible,
    #[msg("free balance check failed post-conversion (I6)")]
    ConversionBreaksReserve,
    #[msg("route not implemented on this build (M6 mainnet routing pending)")]
    RouteUnimplemented,
    #[msg("signer is neither vault owner nor registered executor")]
    NotOwnerOrExecutor,
    #[msg("account mismatch")]
    AccountMismatch,
}
