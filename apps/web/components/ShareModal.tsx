'use client';

// Share modal — last link of the §6.5 iOS delivery chain: when neither
// navigator.share nor <a download> is available, show the rendered image for a
// long-press save. Same gesture, no extra taps required.

export default function ShareModal({
  dataUrl,
  onClose,
}: {
  dataUrl: string | null;
  onClose: () => void;
}) {
  if (!dataUrl) return null;
  return (
    <>
      <div className="sheet-backdrop" style={{ zIndex: 60 }} onClick={onClose} aria-hidden="true" />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Save share image"
        className="fixed left-1/2 top-1/2 z-[61] flex w-[min(320px,86vw)] -translate-x-1/2 -translate-y-1/2 flex-col gap-3"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={dataUrl}
          alt="Daily Rex.fun share card"
          className="w-full"
          style={{ borderRadius: 'var(--r-card)' }}
          data-testid="share-image"
        />
        <p className="t-label text-center" style={{ color: '#fff' }}>
          Long-press the image to save
        </p>
        <button type="button" className="btn btn-ghost" onClick={onClose}>
          Done
        </button>
      </div>
    </>
  );
}
