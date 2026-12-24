import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useGetMe } from "@tesseract/api-client";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";

describe("api-client hooks", () => {
  it("share the app's React Query context", () => {
    // Two copies of react-query would throw "No QueryClient set" here.
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useGetMe({ query: { enabled: false } }), { wrapper });
    expect(result.current.fetchStatus).toBe("idle");
  });
});
