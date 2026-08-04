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
  // Generation-counter staleness: every key change bumps the generation, so
  // a late resolution from ANY earlier request (even A→B→A back to an equal
  // key value) can never clobber current data or break the in-flight dedupe.
  const generation = useRef(0);
  const inflightGen = useRef<number | null>(null);
  const activeKey = useRef(key);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const revalidate = useCallback(async () => {
    // A STALE closure (handler captured before a key change) sees an old
    // `key`; the generation guard alone can't catch it at call time because
    // it reads the CURRENT generation. The activeKey check kills it here.
    if (key == null || key !== activeKey.current || inflightGen.current === generation.current) return;
    const gen = generation.current;
    inflightGen.current = gen;
    try {
      const next = await fetcherRef.current();
      if (generation.current !== gen) return; // stale request — drop silently
      setData(next);
      setError(undefined);
    } catch (e) {
      if (generation.current !== gen) return;
      setError(e as Error);
    } finally {
      if (inflightGen.current === gen) inflightGen.current = null;
      if (generation.current === gen) setLoading(false);
    }
  }, [key]);

  useEffect(() => {
    activeKey.current = key;
    generation.current += 1; // invalidate any in-flight request for the previous key
    inflightGen.current = null;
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
