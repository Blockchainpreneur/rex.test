// Phantom connect that actually opens the Phantom APP on mobile.
//
// Problem: on a phone's normal browser (Safari/Chrome), Phantom is NOT injected
// (no extension), so the wallet-adapter modal's "Phantom" entry can't hand off
// to the app — tapping it does nothing useful. The universal, iOS+Android fix is
// to re-open the dapp INSIDE Phantom's in-app browser via a `phantom.app/ul/browse`
// deeplink; there `window.solana` IS injected and the normal connect just works.
//
// Desktop (or already inside an injected-wallet browser) → keep the normal modal,
// which triggers the extension / lets the user pick a wallet.

function isMobileUA(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
}

/** True when a wallet provider is already injected (extension or in-app browser). */
export function hasInjectedWallet(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as { solana?: unknown; phantom?: { solana?: unknown } };
  return !!w.solana || !!w.phantom?.solana;
}

/** Open the current page inside Phantom's in-app browser (mobile handoff). */
export function openInPhantom(): void {
  if (typeof window === 'undefined') return;
  const url = window.location.href;
  const ref = window.location.origin;
  // Phantom universal link: /ul/browse/<url>?ref=<ref>. url must be encoded.
  window.location.href = `https://phantom.app/ul/browse/${encodeURIComponent(url)}?ref=${encodeURIComponent(ref)}`;
}

/**
 * Trigger a wallet connection. On mobile WITHOUT an injected wallet, hand off to
 * the Phantom app; otherwise open the standard wallet modal.
 * @param openModal the wallet-adapter `setVisible` from useWalletModal()
 */
export function connectWallet(openModal: (v: boolean) => void): void {
  if (isMobileUA() && !hasInjectedWallet()) {
    openInPhantom();
    return;
  }
  openModal(true);
}
