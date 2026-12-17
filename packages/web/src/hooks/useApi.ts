import { useState, useEffect, useCallback } from "react";

const API_BASE = "/api";

// <REMOVED UUID HERE> apiFetch :: auto-generated pointer for public function apiFetch
export async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    headers: { "Content-Type": "application/json", ...options?.headers },
    ...options,
  });
  if (!response.ok) {
    let detail = "";
    try {
      const body = await response.json() as { error?: string };
      if (body.error) detail = body.error;
    } catch {}
    throw new Error(detail || `API error: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

interface UseApiState<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  refetch: () => void;
}

function useApiQuery<T>(path: string | null): UseApiState<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const refetch = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    if (!path) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    apiFetch<T>(path)
      .then((result) => {
        setData(result);
        setLoading(false);
      })
      .catch((err) => {
        setError(err.message);
        setLoading(false);
      });
  }, [path, tick]);

  return { data, loading, error, refetch };
}

interface ConversationsResponse {
  data: Array<{
    id: string;
    harness: string;
    title: string;
    slug: string | null;
    description: string | null;
    projectPath: string;
    messageCount: number;
    startedAt: string;
    updatedAt: string;
    status: string;
    tags: string[];
    firstMessage?: string;
    lastMessage?: string;
    enrichment?: "full" | "listing";
  }>;
  meta: { total: number; limit: number; offset: number };
}

// <REMOVED UUID HERE> useConversations :: auto-generated pointer for public function useConversations
export function useConversations(options?: { sort?: string; limit?: number; offset?: number; project?: string; harness?: string }) {
  const params = new URLSearchParams();
  if (options?.sort) params.set("sort", options.sort);
  if (options?.limit) params.set("limit", String(options.limit));
  if (options?.offset) params.set("offset", String(options.offset));
  if (options?.project) params.set("project", options.project);
  if (options?.harness) params.set("harness", options.harness);
  const query = params.toString();
  return useApiQuery<ConversationsResponse>(`/conversations${query ? `?${query}` : ""}`);
}

interface SearchResponse {
  data: Array<{
    conversation: {
      id: string;
      harness: string;
      title: string;
      projectPath: string;
      updatedAt: string;
      messageCount: number;
      tags?: string[];
    };
    snippet: string;
    relevance: number;
  }>;
  meta: { total: number; query: string; mode: string };
}

// <REMOVED UUID HERE> useSearch :: auto-generated pointer for public function useSearch
export function useSearch(query: string, mode: "fts" | "semantic" = "fts", filters?: { project?: string; harness?: string }) {
  const params = new URLSearchParams({ q: query, mode });
  if (filters?.project) params.set("project", filters.project);
  if (filters?.harness) params.set("harness", filters.harness);
  const path = query ? `/search?${params}` : null;
  return useApiQuery<SearchResponse>(path);
}

export type LlmProfileProvider =
  | "anthropic"
  | "alibaba"
  | "openai-compatible"
  | "ollama"
  | "lmstudio"
  | "llamacpp";

export interface LlmProfile {
  id: string;
  name: string;
  provider: LlmProfileProvider;
  apiType?: "openai" | "anthropic";
  baseUrl?: string;
  model: string;
  apiKey?: string; // masked "••••" in GET — sending it back keeps the stored key
  local: boolean;
}

export interface LlmIndexingConfig {
  preferLocal: boolean;
  deepWindowDays: number;
}

export interface LlmProfilesResponse {
  profiles: LlmProfile[];
  defaultProfileId: string;
  defaultLocalProfileId?: string;
  indexing: LlmIndexingConfig;
}

// ⟦𓍿𓄿𓋹𓎡⟧ useLlmProfiles :: profiles + defaults + indexing config
export function useLlmProfiles() {
  const query = useApiQuery<{ data: LlmProfilesResponse }>("/llm/profiles");
  return { ...query, data: query.data?.data ?? null };
}

export function testLlmProfile(profile: LlmProfile): Promise<{ ok: boolean; models?: string[]; error?: string }> {
  return apiFetch("/llm/test-profile", {
    method: "POST",
    body: JSON.stringify({ profile }),
  });
}

export function analyzeConversation(id: string): Promise<{ ok: boolean; items: number }> {
  return apiFetch(`/conversations/${encodeURIComponent(id)}/analyze`, {
    method: "POST",
  });
}

export function rebuildIndex(options: { useLocalLlm?: boolean; deepWindowDays?: number; force?: boolean } = {}) {
  return apiFetch("/index/rebuild", {
    method: "POST",
    body: JSON.stringify({
      useLocalLlm: options.useLocalLlm ?? false,
      deepWindowDays: options.deepWindowDays,
      force: options.force ?? false,
    }),
  });
}

interface IndexStatusResponse {
  data: {
    status: string;
    lastIndexed: string | null;
    conversationCount: number;
    progress?: {
      phase: string;
      current: number;
      total: number;
      currentFile?: string;
      llm?: string;
    };
  };
}

// <REMOVED UUID HERE> useIndexStatus :: auto-generated pointer for public function useIndexStatus
export function useIndexStatus() {
  return useApiQuery<IndexStatusResponse>("/index/status");
}

interface StatsResponse {
  conversationCount: number;
  projectCount: number;
  lastIndexed: string | null;
}

// <REMOVED UUID HERE> useStats :: auto-generated pointer for public function useStats
export function useStats() {
  const convs = useConversations({ limit: 1 });
  const idx = useIndexStatus();

  const data: StatsResponse | null =
    convs.data && idx.data
      ? {
          conversationCount: convs.data.meta.total,
          projectCount: 0, // Derived from browse grouping — not critical here
          lastIndexed: idx.data.data.lastIndexed,
        }
      : null;

  return {
    data,
    loading: convs.loading || idx.loading,
    error: convs.error || idx.error,
  };
}
