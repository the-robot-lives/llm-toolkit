export interface EtaArgs {
  /** Wall-clock now, ms epoch. Defaults to Date.now() at call time. */
  nowMs?: number | null;
  /** When the current phase started, ms epoch. */
  phaseStartedAtMs?: number | null;
  /** Items already processed in this phase. */
  current?: number | null;
  /** Total items in this phase. */
  total?: number | null;
}

/**
 * Estimated seconds remaining in the current indexing phase.
 * etaSec = phaseStartedAtMs && current>0 ? ((now-phaseStartedAtMs)/current)*(total-current) : undefined
 * Returns 0 once current >= total; undefined when any input is missing/invalid
 * or no time has elapsed in the phase yet.
 */
export function computeEtaSec(args: EtaArgs): number | undefined {
  const { nowMs, phaseStartedAtMs, current, total } = args;
  if (phaseStartedAtMs == null || current == null || total == null) return undefined;
  if (!Number.isFinite(phaseStartedAtMs) || !Number.isFinite(current) || !Number.isFinite(total)) {
    return undefined;
  }
  if (current <= 0) return undefined;
  const remaining = total - current;
  if (remaining <= 0) return 0;
  const elapsedMs = (nowMs ?? Date.now()) - phaseStartedAtMs;
  if (elapsedMs <= 0) return undefined;
  return Math.round((elapsedMs / current) * remaining / 1000);
}

/**
 * Human string for an ETA in seconds ("42s", "~2 min" — caller adds the "~").
 * Returns null when the ETA is unknown/invalid.
 */
export function formatEtaSec(sec: number | undefined | null): string | null {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return null;
  if (sec < 60) return `${Math.max(1, Math.round(sec))}s`;
  const mins = Math.round(sec / 60);
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  return `${hours}h ${mins % 60}m`;
}
