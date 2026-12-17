import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
import {
  IndexStatusProvider,
  useIndexStatusLive,
  pollIntervalMs,
  type IndexStatus,
} from "../../context/IndexStatusContext.tsx";

function Probe({ onValue }: { onValue?: (v: ReturnType<typeof useIndexStatusLive>) => void }) {
  const value = useIndexStatusLive();
  onValue?.(value);
  return (
    <div>
      <span data-testid="status">{value.indexStatus?.status ?? "none"}</span>
      <span data-testid="count">{value.indexStatus?.conversationCount ?? -1}</span>
      <button onClick={value.refetch}>refetch</button>
    </div>
  );
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function statusResponse(status: string, phase?: string) {
  return {
    ok: true,
    json: () =>
      Promise.resolve({
        data: {
          status,
          lastIndexed: null,
          conversationCount: 7,
          ...(phase ? { progress: { phase, current: 1, total: 10 } } : {}),
        },
      }),
  };
}

describe("pollIntervalMs", () => {
  test("fast (1.5s) while an active phase runs", () => {
    for (const phase of ["listing", "scan", "describe", "work-items", "embed"]) {
      const s = { status: "indexing", progress: { phase, current: 1, total: 2 } } as IndexStatus;
      expect(pollIntervalMs(s)).toBe(1500);
    }
  });

  test("slow (15s) when idle/done", () => {
    expect(pollIntervalMs({ status: "idle" } as IndexStatus)).toBe(15000);
    expect(
      pollIntervalMs({ status: "indexing", progress: { phase: "done", current: 1, total: 1 } } as IndexStatus),
    ).toBe(15000);
  });

  test("fast when indexing with no progress detail (conservative)", () => {
    expect(pollIntervalMs({ status: "indexing" } as IndexStatus)).toBe(1500);
    expect(pollIntervalMs(null)).toBe(15000);
  });
});

describe("IndexStatusProvider", () => {
  test("shares one status payload with consumers and survives refetch", async () => {
    fetchMock.mockResolvedValue(statusResponse("idle"));
    let latest: ReturnType<typeof useIndexStatusLive> | undefined;
    render(
      <IndexStatusProvider>
        <Probe onValue={(v) => (latest = v)} />
        <Probe />
      </IndexStatusProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    // Exactly one fetch for two consumers (shared poller, not per-component).
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/index/status");
    expect(screen.getAllByTestId("status")[0]).toHaveTextContent("idle");
    expect(latest?.indexStatus?.conversationCount).toBe(7);
    expect(latest?.refetch).toBeTypeOf("function");
  });

  test("polls again after 1.5s while listing is active, then backs off when done", async () => {
    fetchMock.mockResolvedValue(statusResponse("indexing", "scan"));
    render(
      <IndexStatusProvider>
        <Probe />
      </IndexStatusProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockResolvedValue(statusResponse("done"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // "done" is not an active phase → next poll only after 15s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(13500);
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  test("keeps polling on fetch failure instead of dying", async () => {
    fetchMock.mockRejectedValue(new Error("boom"));
    render(
      <IndexStatusProvider>
        <Probe />
      </IndexStatusProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId("status")).toHaveTextContent("none");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("useIndexStatusLive without a provider", () => {
  test("returns a null stub instead of throwing", async () => {
    vi.useRealTimers();
    render(<Probe />);
    await waitFor(() => {
      expect(screen.getByTestId("status")).toHaveTextContent("none");
    });
    vi.useFakeTimers();
  });
});
