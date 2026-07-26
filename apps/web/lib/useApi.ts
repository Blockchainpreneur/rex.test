'use client';

// Minimal SWR-style polling fetch hook — hand-rolled (no data-fetching dep in the
// approved dependency set). Dedupe by key, interval revalidation, manual mutate.

import { useCallback, useEffect, useRef, useState } from 'react';

export interface ApiState<T> {
  data: T | undefined;
  error: Error | undefined;
  loading: boolean;
  mutate: () => Promise<void>;
  /** optimistic local update */
  setLocal: (updater: (prev: T | undefined) => T | undefined) => void;
}

export function useApi<T>(
  key: string | null,
  fetcher: () => Promise<T>,
  refreshMs = 10_000,
): ApiState<T> {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [loading, setLoading] = useState<boolean>(key != null);
  const inflight = useRef(false);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const revalidate = useCallback(async () => {
    if (key == null || inflight.current) return;
    inflight.current = true;
    try {
      const next = await fetcherRef.current();
      setData(next);
      setError(undefined);
    } catch (e) {
      setError(e as Error);
    } finally {
      inflight.current = false;
      setLoading(false);
    }
  }, [key]);

  useEffect(() => {
    if (key == null) {
      setData(undefined);
      setLoading(false);
      return;
    }
    setLoading(true);
    void revalidate();
    if (refreshMs <= 0) return;
    const id = setInterval(() => void revalidate(), refreshMs);
    return () => clearInterval(id);
  }, [key, refreshMs, revalidate]);

  const setLocal = useCallback((updater: (prev: T | undefined) => T | undefined) => {
    setData((prev) => updater(prev));
  }, []);

  return { data, error, loading, mutate: revalidate, setLocal };
}
