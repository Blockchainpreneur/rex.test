'use client';

// AppShell — the wallet-shaped app (PRD §6). Orchestrates: connect gate,
// vault data + WS stream, tabs, sheets, onboarding, referral binding (§6.4),
// and the once-per-day share image trigger (§6.5).

import { useCallback, useEffect, useRef, useState } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import { useWalletModal } from '@solana/wallet-adapter-react-ui';
import { connectWallet } from '@/lib/connectWallet';
import type { StreamMsg, TradePublic, VaultPublic } from '@rexfun/shared';
import { bindReferral, FUND_MODE, getActivity, getFundBalances, getFundStrategy, getHl, getLeaders, getReferrals, getStrategies, getVault } from '@/lib/api';
import { useApi } from '@/lib/useApi';
import { useStream } from '@/lib/ws';
import { useSettings, syncRefCookie } from '@/lib/store';
import { deliverShareImage, renderShareCanvas, shouldFireShare } from '@/lib/share';
import Landing from './Landing';
import TabBar, { type Tab } from './TabBar';
import ClaimBar from './ClaimBar';
import Home from './Home';
import StrategiesTab from './StrategiesTab';
import ActivityTab from './ActivityTab';
import WalletTab from './WalletTab';
import StrategySheet from './StrategySheet';
import DepositSheet from './DepositSheet';
import WithdrawSheet from './WithdrawSheet';
import ReferralsSheet from './ReferralsSheet';
import ShareModal from './ShareModal';
import { CardSkeleton, Skeleton } from './ui';

// Guest mode (§ user directive 2026-08-03): the whole app is browsable with no
// wallet — zero balance, live strategy data — so a visitor understands the
// product before connecting.
const GUEST_VAULT: VaultPublic = {
  exists: false,
  owner: '',
  pda: '',
  freeSol: 0,
  allocBySid: {},
  deployedBySid: {},
  lossCarryBySid: {},
  realizedPnlSol: 0,
  totalBalanceLamports: 0,
  withdrawableLamports: 0,
  claimableSol: 0,
  referredBy: false,
};

export type SheetState =
  | { kind: 'deposit' }
  | { kind: 'withdraw' }
  | { kind: 'strategy'; sid: number }
  | { kind: 'referrals' }
  | null;

export default function AppShell() {
  const { publicKey, connected } = useWallet();
  const owner = connected && publicKey ? publicKey.toBase58() : null;
  const guest = !owner;
  const { setVisible: openWalletModal } = useWalletModal();
  const { shareEnabled } = useSettings();

  const [tab, setTab] = useState<Tab>('home');
  const [sheet, setSheet] = useState<SheetState>(null);
  const [shareDataUrl, setShareDataUrl] = useState<string | null>(null);
  const [balanceBump, setBalanceBump] = useState(0);

  const vault = useApi(owner ? `vault:${owner}` : null, () => getVault(owner as string), 10_000);
  const strategies = useApi('strategies', getStrategies, 15_000);
  const leaders = useApi('leaders', getLeaders, 60_000);
  // §2.4b: the USDC half of deposits, copying leaders with shared balance
  const hlPool = useApi(owner ? `hl:${owner}` : null, () => getHl(owner as string), 15_000);
  // M6 custodial fund (mainnet): the ONLY authoritative balance in FUND_MODE.
  // The devnet `/vault` figures are meaningless on mainnet — Home + WalletTab
  // read these instead so the app never shows two contradictory balances.
  const fundBal = useApi(
    FUND_MODE && owner ? `fund-bal:${owner}` : null,
    () => getFundBalances(owner as string),
    10_000,
  );
  // §6.1 v2 — the ONE live copy strategy (real positions + fills, 10s poll).
  const fundStrategy = useApi(FUND_MODE ? 'fund-strategy' : null, getFundStrategy, 10_000);
  const referrals = useApi(
    owner ? `ref:${owner}` : null,
    () => getReferrals(owner as string),
    30_000,
  );
  const { mutate: mutateVault, setLocal: setVaultLocal } = vault;

  /* ── activity (paginated; AppShell owns the list so Home + share see it) ── */
  const [trades, setTrades] = useState<TradePublic[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [tradesLoaded, setTradesLoaded] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    setTrades([]);
    setCursor(null);
    setTradesLoaded(false);
    if (!owner) return;
    let alive = true;
    getActivity(owner)
      .then((p) => {
        if (!alive) return;
        setTrades(p.items);
        setCursor(p.nextCursor);
      })
      .catch(() => undefined)
      .finally(() => {
        if (alive) setTradesLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [owner]);

  const loadMore = useCallback(async () => {
    if (!owner || !cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const p = await getActivity(owner, cursor);
      setTrades((prev) => [...prev, ...p.items.filter((i) => !prev.some((x) => x.id === i.id))]);
      setCursor(p.nextCursor);
    } catch {
      // keep current page; user can retry by scrolling again
    } finally {
      setLoadingMore(false);
    }
  }, [owner, cursor, loadingMore]);

  /* ── WS stream: completed trades, balance steps, claim updates ─────────── */
  const onStream = useCallback(
    (msg: StreamMsg) => {
      if (msg.type === 'trade') {
        setTrades((prev) =>
          prev.some((t) => t.id === msg.payload.id) ? prev : [msg.payload, ...prev],
        );
        setBalanceBump((b) => b + 1); // balance moves in discrete steps (§6.1)
        void mutateVault();
      } else if (msg.type === 'balance') {
        setVaultLocal((v) =>
          v
            ? {
                ...v,
                totalBalanceLamports: msg.payload.totalBalanceLamports,
                freeSol: msg.payload.freeSol,
              }
            : v,
        );
        setBalanceBump((b) => b + 1);
      } else {
        setVaultLocal((v) => (v ? { ...v, claimableSol: msg.payload.claimableSol } : v));
      }
    },
    [mutateVault, setVaultLocal],
  );
  useStream(owner, onStream);

  /* ── fresh vault: offer the deposit sheet ONCE as a dismissible popup —
        the user can close it and explore the app with a zero balance ──────── */
  const depositPrompted = useRef<string | null>(null);
  const vaultExists = vault.data?.exists;
  useEffect(() => {
    if (!owner || vaultExists !== false) return;
    if (depositPrompted.current === owner) return;
    depositPrompted.current = owner;
    const key = `rex_deposit_prompted_${owner}`;
    try {
      if (window.localStorage.getItem(key)) return; // shown before — never force again
      window.localStorage.setItem(key, '1');
    } catch {
      // storage unavailable — fall back to once-per-session
    }
    setSheet({ kind: 'deposit' });
  }, [owner, vaultExists]);

  /* ── referral binding: cookie → localStorage → server on connect (§6.4) ── */
  useEffect(() => {
    if (!owner) return;
    const code = syncRefCookie();
    if (code) void bindReferral(owner, code); // server-authoritative, non-fatal
  }, [owner]);

  /* ── daily share image: first pointerdown of the session (§6.5) ────────── */
  const shareFired = useRef(false);
  const referralUrl = referrals.data?.url ?? 'https://rex.fun';
  useEffect(() => {
    // Register only once activity has loaded so an early tap can't burn the
    // session before the gate has data to evaluate.
    if (!owner || !tradesLoaded || shareFired.current) return;
    const handler = () => {
      if (shareFired.current) return;
      shareFired.current = true;
      const best = shouldFireShare({
        now: new Date(),
        storage: window.localStorage,
        trades,
        enabled: shareEnabled,
      });
      if (!best) return;
      void (async () => {
        try {
          const canvas = await renderShareCanvas(best, referralUrl);
          await deliverShareImage(canvas, setShareDataUrl);
        } catch {
          // canvas unavailable — never block the tap that triggered us
        }
      })();
    };
    window.addEventListener('pointerdown', handler, { once: true });
    return () => window.removeEventListener('pointerdown', handler);
  }, [owner, tradesLoaded, trades, shareEnabled, referralUrl]);

  /* ── manual share from an activity card (§6.3) ─────────────────────────── */
  const shareTrade = useCallback(
    async (t: TradePublic) => {
      try {
        const canvas = await renderShareCanvas(t, referralUrl);
        await deliverShareImage(canvas, setShareDataUrl);
      } catch {
        // ignore — share is best-effort
      }
    },
    [referralUrl],
  );

  /* ── gates ─────────────────────────────────────────────────────────────── */
  // Landing-only mode (marketing domain): the app is unreachable regardless
  // of any wallet state.
  if (process.env.NEXT_PUBLIC_LANDING_ONLY === '1') return <Landing />;

  // FUND_MODE (custodial mainnet): NEVER gate the app on the devnet program
  // vault. A custodial user has no program vault, and `/vault` reads the chain
  // over the API's Solana RPC — a throttled/public RPC (or a route that simply
  // doesn't apply on mainnet) makes it 500, which must not blank the whole app
  // as "Connection lost". The fund surface (FundPanel) reads the fund ledger,
  // not that RPC, so render the shell on an empty vault and let the fund panel
  // own its own loading/error states. Outside FUND_MODE the vault IS the product,
  // so the strict gate stays.
  const fundFallbackVault: VaultPublic = owner ? { ...GUEST_VAULT, owner } : GUEST_VAULT;
  const v = guest ? GUEST_VAULT : (vault.data ?? (FUND_MODE ? fundFallbackVault : undefined));
  if (!v) {
    return (
      <main className="app-frame pt-6">
        {vault.error ? (
          // API unreachable — say so and keep polling; never shimmer forever
          <div className="card mt-6 flex flex-col items-center gap-2 py-8 text-center">
            <p className="t-card">Connection lost</p>
            <p className="t-label">Reconnecting to the engine…</p>
          </div>
        ) : (
          <>
            <Skeleton className="mb-6 h-10 w-40" />
            <div className="flex flex-col" style={{ gap: 'var(--gap)' }}>
              <CardSkeleton />
              <CardSkeleton />
            </div>
          </>
        )}
      </main>
    );
  }

  const closeSheet = () => setSheet(null);
  // guests: money flows route to the wallet modal; strategy detail stays open
  const openSheet = (s: SheetState) => {
    if (guest && s && s.kind !== 'strategy') {
      connectWallet(openWalletModal);
      return;
    }
    setSheet(s);
  };
  const openStrategy = sheet?.kind === 'strategy'
    ? (strategies.data ?? []).find((s) => s.id === sheet.sid) ?? null
    : null;

  return (
    <>
      <main className="app-frame pt-4">
        {tab === 'home' && (
          <Home
            vault={v}
            hl={hlPool.data}
            fund={fundBal.data}
            leaders={leaders.data}
            trades={trades}
            tradesLoaded={tradesLoaded}
            balanceBump={balanceBump}
            onOpenSheet={openSheet}
            onShareTrade={shareTrade}
            onGoStrategies={() => setTab('strategies')}
            guest={guest}
          />
        )}
        {tab === 'strategies' && (
          <StrategiesTab
            owner={owner ?? ''}
            vault={v}
            strategies={strategies.data}
            leaders={leaders.data}
            trades={trades}
            fundStrategy={FUND_MODE ? fundStrategy.data : undefined}
            fundStrategyLoading={FUND_MODE && fundStrategy.data === undefined && !fundStrategy.error}
            onOpenStrategy={(sid) => setSheet({ kind: 'strategy', sid })}
            onChanged={() => void mutateVault()}
          />
        )}
        {tab === 'activity' && (
          <ActivityTab
            trades={trades}
            loading={!tradesLoaded}
            hasMore={cursor != null}
            loadingMore={loadingMore}
            onLoadMore={() => void loadMore()}
            onShare={shareTrade}
          />
        )}
        {tab === 'wallet' && (
          <WalletTab owner={owner ?? ''} vault={v} trades={trades} hl={hlPool.data} onOpenSheet={openSheet} onTab={setTab} />
        )}
      </main>

      {/* no standalone connect CTA (user directive 2026-08-03): guests reach
          the wallet modal through Fund — the one CTA on screen */}
      {!guest && (
        <ClaimBar owner={owner ?? ''} claimableSol={v.claimableSol} onClaimed={() => void mutateVault()} />
      )}
      <TabBar active={tab} onChange={setTab} />

      <DepositSheet
        open={sheet?.kind === 'deposit'}
        onClose={closeSheet}
        owner={owner ?? ''}
        onDone={() => {
          closeSheet();
          void mutateVault();
        }}
      />
      <WithdrawSheet
        open={sheet?.kind === 'withdraw'}
        onClose={closeSheet}
        owner={owner ?? ''}
        vault={v}
        onDone={() => {
          closeSheet();
          void mutateVault();
        }}
      />
      {openStrategy && (
        <StrategySheet
          open
          onClose={closeSheet}
          owner={owner ?? ''}
          strategy={openStrategy}
          vault={v}
          trades={trades}
          onChanged={() => void mutateVault()}
        />
      )}
      <ReferralsSheet
        open={sheet?.kind === 'referrals'}
        onClose={closeSheet}
        owner={owner ?? ''}
        data={referrals.data}
        onClaimed={() => {
          void referrals.mutate();
          void mutateVault();
        }}
      />
      <ShareModal dataUrl={shareDataUrl} onClose={() => setShareDataUrl(null)} />
    </>
  );
}
