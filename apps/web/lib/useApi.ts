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
  // Keyed in-flight guard: a key switch (e.g. wallet A → B) must neither be
  // blocked by A's pending fetch nor let A's late resolution clobber B's data.
  const inflightKey = useRef<string | null>(null);
  const activeKey = useRef<string | null>(key);
  activeKey.current = key;
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const revalidate = useCallback(async () => {
    if (key == null || inflightKey.current === key) return;
    inflightKey.current = key;
    try {
      const next = await fetcherRef.current();
      if (activeKey.current !== key) return; // stale key — drop silently
      setData(next);
      setError(undefined);
    } catch (e) {
      if (activeKey.current !== key) return;
      setError(e as Error);
    } finally {
      if (inflightKey.current === key) inflightKey.current = null;
      if (activeKey.current === key) setLoading(false);
    }
  }, [key]);

  useEffect(() => {
    if (key == null) {
      setData(undefined);
      setLoading(false);
      return;
    }
    setData(undefined); // never show the previous key's data under a new key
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
