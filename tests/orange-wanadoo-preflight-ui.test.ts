import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const state = vi.hoisted(() => ({
  enabled: false,
  useQuery: vi.fn(),
  apiRequest: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => boolean) => getSnapshot(),
}));
vi.mock("@tanstack/react-query", () => ({ useQuery: state.useQuery }));
vi.mock("../client/src/lib/queryClient", () => ({ apiRequest: state.apiRequest }));
vi.mock("../client/src/lib/orange-wanadoo-preflight-preference", () => ({
  getOrangeWanadooPreflightPreference: () => state.enabled,
  subscribeToOrangeWanadooPreflightPreference: vi.fn(),
  setOrangeWanadooPreflightPreference: vi.fn(),
}));
import { OrangeWanadooRiskSummary } from "../client/src/components/orange-wanadoo-risk-summary";

describe("Orange/Wanadoo optional preflight panel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.enabled = false;
    state.useQuery.mockReturnValue({ data: undefined, isLoading: false, isError: false });
  });

  it("does not request an audience analysis by default, even with an existing report", () => {
    const html = renderToStaticMarkup(createElement(OrangeWanadooRiskSummary, {
      campaignId: "campaign",
      preflight: { mode: "observe", total: 100, projectedRate: 0.001 },
    }));
    expect(state.useQuery.mock.calls[0][0].enabled).toBe(false);
    expect(state.apiRequest).not.toHaveBeenCalled();
    expect(html).toContain('card-orange-wanadoo-risk-disabled');
    expect(html).toContain("Send-time protections remain unchanged");
    expect(html).not.toContain("Projected");
    expect(html).toContain('type="checkbox"');
  });

  it("explicitly opts in and forwards cancellation when switched on", async () => {
    state.enabled = true;
    state.apiRequest.mockResolvedValue({ json: async () => ({ enabled: true, mode: "observe" }) });
    renderToStaticMarkup(createElement(OrangeWanadooRiskSummary, { campaignId: "campaign" }));
    const options = state.useQuery.mock.calls[0][0];
    expect(options.enabled).toBe(true);
    expect(options.queryKey.at(-1)).toBe(true);
    const signal = new AbortController().signal;
    await options.queryFn({ signal });
    expect(state.apiRequest).toHaveBeenCalledWith(
      "GET", "/api/campaigns/campaign/orange-wanadoo-preflight?enabled=true", undefined, signal,
    );
  });

  it("never presents a disabled server response as a safe audience", () => {
    state.enabled = true;
    state.useQuery.mockReturnValue({
      data: { enabled: false, mode: "disabled" }, isLoading: false, isError: false,
    });
    const html = renderToStaticMarkup(createElement(OrangeWanadooRiskSummary, { campaignId: "campaign" }));
    expect(html).toContain("No risk result is available");
    expect(html).not.toContain("Projected");
    expect(html).not.toContain("0.00%");
  });
});
