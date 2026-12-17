import React from "react";
import { formatEtaSec } from "../lib/eta.js";

export interface BlockingReason {
  label: string;
  etaSec?: number;
}

export interface ReadinessGateProps {
  state: "ready" | "pending";
  blocking?: BlockingReason;
  children: React.ReactNode;
}

/** Tooltip/pill text for a pending gate: "label — ~2 min left". */
export function readinessMessage(blocking?: BlockingReason): string {
  if (!blocking) return "Waiting for indexing…";
  const eta = formatEtaSec(blocking.etaSec);
  return eta ? `${blocking.label} — ~${eta} left` : blocking.label;
}

/**
 * Wraps a control that must not be used until something is ready.
 * When pending, the wrapped control is disabled (aria-disabled + inert
 * wrapper), dimmed, carries a title tooltip, and shows a visible pill with
 * the blocking reason and ETA. When ready, children render unchanged.
 */
export function ReadinessGate({ state, blocking, children }: ReadinessGateProps) {
  if (state === "ready") return <>{children}</>;

  const message = readinessMessage(blocking);
  return (
    <span className="inline-flex items-center gap-2" data-testid="readiness-gate" data-state="pending">
      <span
        aria-disabled="true"
        title={message}
        data-disabled="true"
        className="inline-flex items-center gap-2 opacity-50 select-none cursor-not-allowed pointer-events-none"
      >
        {children}
      </span>
      <span
        data-testid="readiness-pill"
        className="shrink-0 whitespace-nowrap rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-300"
      >
        {message}
      </span>
    </span>
  );
}
