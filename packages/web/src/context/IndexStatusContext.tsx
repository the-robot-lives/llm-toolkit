import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { apiFetch } from "../hooks/useApi.js";

export interface IndexProgress {
  phase: string;
  current: number;
  total: number;
  currentFile?: string;
  llm?: string;
  // Optional additive fields from the API — treat all as optional.
  startedAtMs?: number;
  phaseStartedAtMs?: number;
  ratePerSec?: number;
}

export interface IndexCapabilities {
  ftsReady?: boolean;
  semanticReady?: boolean;
  listingReady?: boolean;
}

export interface IndexTiers {
  listing?: number;
  full?: number;
}

export interface IndexStatus {
  status: string;
  lastIndexed: string | null;
  conversationCount: number;
  progress?: IndexProgress;
  capabilities?: IndexCapabilities;
  tiers?: IndexTiers;
}

export interface IndexStatusContextValue {
  indexStatus: IndexStatus | null;
  error: string | null;
  refetch: () => void;
}

const ACTIVE_PHASES = new Set(["listing", "scan", "describe", "work-items", "embed"]);
const ACTIVE_INTERVAL_MS = 1500;
const IDLE_INTERVAL_MS = 15000;
const ERROR_INTERVAL_MS = 15000;

/**
 * Adaptive poll cadence: fast while a warm-eligible phase is running, slow
 * once idle/done. Missing progress while status==="indexing" is treated as
 * active (conservative — the UI must not show a silently empty search).
 */
export function pollIntervalMs(status: IndexStatus | null | undefined): number {
  if (status && status.status === "indexing") {
    const phase = status.progress?.phase;
    if (!phase || ACTIVE_PHASES.has(phase)) return ACTIVE_INTERVAL_MS;
  }
  return IDLE_INTERVAL_MS;
}

const IndexStatusContext = createContext<IndexStatusContextValue | null>(null);

/**
 * ONE shared poller for /index/status. Mount a single IndexStatusProvider
 * near the app root; every consumer reads this context — no per-component
 * polling loops.
 */
export function IndexStatusProvider({ children }: { children: React.ReactNode }) {
  const [indexStatus, setIndexStatus] = useState<IndexStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const refetch = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = async () => {
      let nextDelay = ERROR_INTERVAL_MS;
      try {
        const res = await apiFetch<{ data?: IndexStatus } & Partial<IndexStatus>>("/index/status");
        // Endpoint wraps in {data: …}; tolerate an unwrapped payload too.
        const payload = (res && typeof res === "object" && "data" in res && res.data
          ? res.data
          : res) as IndexStatus;
        if (cancelled) return;
        setIndexStatus(payload);
        setError(null);
        nextDelay = pollIntervalMs(payload);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Index status unavailable");
      }
      if (!cancelled) timer = setTimeout(run, nextDelay);
    };

    run();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [tick]);

  return (
    <IndexStatusContext.Provider value={{ indexStatus, error, refetch }}>
      {children}
    </IndexStatusContext.Provider>
  );
}

/**
 * Read the shared index-status poller. Safe to call without a provider
 * (returns a null-status stub) so pages render in isolation/tests.
 */
export function useIndexStatusLive(): IndexStatusContextValue {
  return useContext(IndexStatusContext) ?? { indexStatus: null, error: null, refetch: () => {} };
}
