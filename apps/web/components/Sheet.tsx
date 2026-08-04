'use client';

// Bottom sheet with drag-dismiss — hand-rolled, 220 ms spring (§6.0).

import { useCallback, useEffect, useRef, type ReactNode, type PointerEvent } from 'react';
import { Icons } from './ui';

export default function Sheet({
  open,
  onClose,
  title,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title?: string;
  children: ReactNode;
}) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ startY: number; dy: number; active: boolean }>({ startY: 0, dy: 0, active: false });

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [open, onClose]);

  const onPointerDown = useCallback((e: PointerEvent<HTMLDivElement>) => {
    const el = sheetRef.current;
    if (!el) return;
    // only start a dismiss-drag when the sheet body is scrolled to top
    if (el.scrollTop > 0) return;
    drag.current = { startY: e.clientY, dy: 0, active: true };
  }, []);

  const onPointerMove = useCallback((e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    const el = sheetRef.current;
    if (!d.active || !el) return;
    d.dy = Math.max(0, e.clientY - d.startY);
    if (d.dy > 0) {
      el.style.transition = 'none';
      el.style.transform = `translate(-50%, ${d.dy}px)`;
    }
  }, []);

  const onPointerUp = useCallback(() => {
    const d = drag.current;
    const el = sheetRef.current;
    if (!d.active || !el) return;
    d.active = false;
    el.style.transition = 'transform 220ms var(--spring)';
    if (d.dy > 110) {
      el.style.transform = 'translate(-50%, 100%)';
      setTimeout(onClose, 180);
    } else {
      el.style.transform = 'translate(-50%, 0)';
    }
    d.dy = 0;
  }, [onClose]);

  if (!open) return null;

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={title ?? 'Sheet'}
        className="sheet"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <div className="sheet-handle" aria-hidden="true" />
        <div className="mb-3 flex items-center justify-between">
          <h2 className="t-section">{title ?? ''}</h2>
          <button
            type="button"
            aria-label="Close"
            data-testid="sheet-close"
            className="icon-lens"
            style={{ width: 30, height: 30 }}
            onClick={onClose}
          >
            {Icons.close(15)}
          </button>
        </div>
        {children}
      </div>
    </>
  );
}
