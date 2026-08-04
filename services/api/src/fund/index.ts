// PRD-MAINNET fund core — pure accounting/planning logic. No I/O here; the
// live integrations (Jupiter v6, CCTP, HL API, HD wallet) sit behind
// NETWORK=mainnet + MAINNET_CONFIRM=1 adapters (M6).

export * from './types.js';
export * from './shares.js';
export * from './fees.js';
export * from './referrals.js';
export * from './twap.js';
export * from './deposits.js';
export * from './mirror.js';
