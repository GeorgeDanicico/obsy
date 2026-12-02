"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type Polled<T> = { data: T | null; error: string | null; status: number | null; reload: () => void };

/**
 * Fetches `url` as JSON now and every `intervalMs` (0 = once). Polling pauses while the tab is hidden
 * and catches up when it becomes visible. Data from a previous `url` is never returned for a new one.
 */
export function usePolling<T>(url: string | null, intervalMs: number): Polled<T> {
  const [state, setState] = useState<{ url: string | null; data: T | null; error: string | null; status: number | null }>({ url: null, data: null, error: null, status: null });
  const load = useRef<() => void>(() => {});

  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    let controller: AbortController | undefined;
    let timer: number | undefined;

    const run = async () => {
      controller?.abort();
      const own = new AbortController();
      controller = own;
      try {
        const response = await fetch(url, { cache: "no-store", signal: own.signal });
        const body = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
        // Aborted while reading the body (a newer request started): json() rejected, so `body` is null; drop it.
        if (cancelled || own.signal.aborted) return;
        if (!response.ok) setState((s) => ({ url, data: s.url === url ? s.data : null, error: body?.error ?? `Request failed (${response.status})`, status: response.status }));
        else setState({ url, data: body, error: null, status: response.status });
      } catch (error) {
        if (cancelled || (error instanceof DOMException && error.name === "AbortError")) return;
        setState((s) => ({ url, data: s.url === url ? s.data : null, error: "Could not reach the server", status: null }));
      }
    };
    load.current = () => void run();

    const schedule = () => {
      if (!intervalMs) return;
      timer = window.setInterval(() => { if (!document.hidden) void run(); }, intervalMs);
    };
    const onVisible = () => { if (!document.hidden) void run(); };
    void run();
    schedule();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      controller?.abort();
      if (timer) window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [url, intervalMs]);

  const reload = useCallback(() => load.current(), []);
  const current = state.url === url;
  return { data: current ? state.data : null, error: current ? state.error : null, status: current ? state.status : null, reload };
}
