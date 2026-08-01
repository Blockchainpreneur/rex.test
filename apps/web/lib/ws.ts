'use client';

// WS /stream/:owner — completed trades, balance steps, claim updates (INTERFACES §6).
// Reconnects with capped backoff; parses StreamMsg only.

import { useEffect, useRef } from 'react';
import type { StreamMsg } from '@rexfun/shared';
import { currentWsUrl } from './api';

export function useStream(owner: string | null, onMsg: (msg: StreamMsg) => void): void {
  const onMsgRef = useRef(onMsg);
  onMsgRef.current = onMsg;

  useEffect(() => {
    if (!owner) return;
    let ws: WebSocket | null = null;
    let closed = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout>;

    const connect = () => {
      if (closed) return;
      try {
        // resolved per attempt so reconnects follow a rotated endpoint
        ws = new WebSocket(`${currentWsUrl()}/stream/${owner}`);
      } catch {
        schedule();
        return;
      }
      ws.onopen = () => {
        attempt = 0;
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as StreamMsg;
          if (msg && (msg.type === 'trade' || msg.type === 'balance' || msg.type === 'claim')) {
            onMsgRef.current(msg);
          }
        } catch {
          // ignore malformed frames
        }
      };
      ws.onclose = schedule;
      ws.onerror = () => ws?.close();
    };

    const schedule = () => {
      if (closed) return;
      attempt += 1;
      const delay = Math.min(10_000, 500 * 2 ** attempt);
      timer = setTimeout(connect, delay);
    };

    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      ws?.close();
    };
  }, [owner]);
}
