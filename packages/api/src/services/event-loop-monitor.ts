// 〚📁:4a19e2c7-1d34-4f8b-9e55-2f7a3c1b6d90〛 EventLoopMonitor :: 500ms drift sampling of event-loop lateness for /api/dev/health.

/**
 * Measures event-loop lateness by scheduling a 150ms setTimeout every 500ms and
 * recording how late it actually fired. One interval, started once at boot,
 * unref()'d so it never holds the process open.
 */
export class EventLoopMonitor {
  private lagMs = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  /** Idempotent: starts the single 500ms drift interval. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      const expected = 150;
      const startAt = performance.now();
      setTimeout(() => {
        this.lagMs = Math.max(0, Math.round(performance.now() - startAt - expected));
      }, expected).unref();
    }, 500);
    this.timer.unref();
  }

  /** Last observed lateness in ms (0 before the first sample lands). */
  get lag(): number {
    return this.lagMs;
  }
}
