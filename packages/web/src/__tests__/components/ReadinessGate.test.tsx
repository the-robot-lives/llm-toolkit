import { describe, test, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { ReadinessGate, readinessMessage } from "../../components/ReadinessGate.tsx";

describe("ReadinessGate", () => {
  test("renders children unchanged when ready, with no pill", () => {
    render(
      <ReadinessGate state="ready" blocking={{ label: "Search warming up" }}>
        <button>Go</button>
      </ReadinessGate>,
    );
    expect(screen.getByRole("button", { name: "Go" })).toBeEnabled();
    expect(screen.queryByTestId("readiness-pill")).not.toBeInTheDocument();
    expect(screen.queryByTestId("readiness-gate")).not.toBeInTheDocument();
  });

  test("pending: dims + disables the control and keeps it out of interaction", () => {
    render(
      <ReadinessGate state="pending" blocking={{ label: "Search warming up — scan 342/1024 files" }}>
        <button>Go</button>
      </ReadinessGate>,
    );
    const gate = screen.getByTestId("readiness-gate");
    expect(gate).toHaveAttribute("data-state", "pending");
    const wrapper = screen.getByRole("button", { name: "Go" }).parentElement!;
    expect(wrapper).toHaveAttribute("aria-disabled", "true");
    expect(wrapper).toHaveAttribute("data-disabled", "true");
    expect(wrapper.className).toContain("opacity-50");
    expect(wrapper.className).toContain("pointer-events-none");
  });

  test("pending: shows a visible pill with the blocking label", () => {
    render(
      <ReadinessGate state="pending" blocking={{ label: "Search warming up — scan 342/1024 files" }}>
        <button>Go</button>
      </ReadinessGate>,
    );
    expect(screen.getByTestId("readiness-pill")).toHaveTextContent(
      "Search warming up — scan 342/1024 files",
    );
  });

  test("pending: pill includes human ETA when etaSec is given", () => {
    render(
      <ReadinessGate state="pending" blocking={{ label: "Search warming up — scan 342/1024 files", etaSec: 120 }}>
        <button>Go</button>
      </ReadinessGate>,
    );
    expect(screen.getByTestId("readiness-pill")).toHaveTextContent("~2 min left");
  });

  test("pending: sets a title tooltip with the full message on the control wrapper", () => {
    render(
      <ReadinessGate state="pending" blocking={{ label: "Search warming up", etaSec: 42 }}>
        <button>Go</button>
      </ReadinessGate>,
    );
    const wrapper = screen.getByRole("button", { name: "Go" }).parentElement!;
    expect(wrapper).toHaveAttribute("title", "Search warming up — ~42s left");
  });
});

describe("readinessMessage", () => {
  test("falls back when no blocking reason is provided", () => {
    expect(readinessMessage(undefined)).toBe("Waiting for indexing…");
  });

  test("label only when eta is unknown", () => {
    expect(readinessMessage({ label: "Semantic warming up" })).toBe("Semantic warming up");
  });
});
