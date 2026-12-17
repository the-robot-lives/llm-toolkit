import React, { createContext, useContext, useEffect, useState } from "react";

export type AgentHarness = "all" | "claude" | "codex" | "gemini" | "grok" | "agy" | "other";

export const HARNESS_OPTIONS: AgentHarness[] = ["all", "claude", "codex", "gemini", "grok", "agy", "other"];

interface HarnessContextValue {
  harness: AgentHarness;
  setHarness: (harness: AgentHarness) => void;
}

const HarnessContext = createContext<HarnessContextValue | null>(null);

// <REMOVED UUID HERE> HarnessProvider :: auto-generated pointer for public function HarnessProvider
export function HarnessProvider({ children }: { children: React.ReactNode }) {
  const [harness, setHarnessState] = useState<AgentHarness>(() => {
    const stored = readStoredHarness();
    return isAgentHarness(stored) ? stored : "claude";
  });

  const setHarness = (next: AgentHarness) => {
    setHarnessState(next);
    writeStoredHarness(next);
    emitHarnessChanged(next);
  };

  useEffect(() => {
    writeStoredHarness(harness);
  }, [harness]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onSet = (event: Event) => {
      const next = (event as CustomEvent<string>).detail;
      if (isAgentHarness(next)) {
        setHarnessState(next);
        writeStoredHarness(next);
      }
    };
    window.addEventListener("llm-toolkit-set-harness", onSet);
    return () => window.removeEventListener("llm-toolkit-set-harness", onSet);
  }, []);

  return (
    <HarnessContext.Provider value={{ harness, setHarness }}>
      {children}
    </HarnessContext.Provider>
  );
}

// <REMOVED UUID HERE> useHarness :: auto-generated pointer for public function useHarness
export function useHarness(): HarnessContextValue {
  const context = useContext(HarnessContext);
  return context ?? { harness: "claude", setHarness: () => {} };
}

function isAgentHarness(value: string | null): value is AgentHarness {
  return HARNESS_OPTIONS.includes(value as AgentHarness);
}

function readStoredHarness(): string | null {
  if (typeof window === "undefined") return null;
  const storage = window.localStorage;
  if (!storage || typeof storage.getItem !== "function") return null;
  return storage.getItem("agent-watchdog:harness");
}

function writeStoredHarness(harness: AgentHarness): void {
  if (typeof window === "undefined") return;
  const storage = window.localStorage;
  if (!storage || typeof storage.setItem !== "function") return;
  storage.setItem("agent-watchdog:harness", harness);
}

function emitHarnessChanged(harness: AgentHarness): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("llm-toolkit-harness-changed", { detail: harness }));
}
