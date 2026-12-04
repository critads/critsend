import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  storageLoaded: vi.fn(),
  dbLoaded: vi.fn(),
  getCampaign: vi.fn(),
  getSubscribersForSegmentsCursor: vi.fn(),
  getOpenersForParentCampaignCursor: vi.fn(),
  query: vi.fn(),
}));

vi.mock("../server/storage", () => {
  mocks.storageLoaded();
  return { storage: mocks };
});
vi.mock("../server/db", () => {
  mocks.dbLoaded();
  return { pool: { query: mocks.query } };
});

import { campaignRiskPreflight } from "../server/services/orange-wanadoo-risk";

describe("optional Orange/Wanadoo audience preflight", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("explicit opt-out avoids loading storage or acquiring a database connection", async () => {
    expect(await campaignRiskPreflight({ campaignId: "existing-campaign", enabled: false }))
      .toEqual({ enabled: false, mode: "disabled" });
    expect(await campaignRiskPreflight({
      segmentIds: ["segment"], excludeSegmentIds: ["excluded"], enabled: false,
    })).toEqual({ enabled: false, mode: "disabled" });
    expect(mocks.storageLoaded).not.toHaveBeenCalled();
    expect(mocks.dbLoaded).not.toHaveBeenCalled();
    expect(mocks.getCampaign).not.toHaveBeenCalled();
    expect(mocks.getSubscribersForSegmentsCursor).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it.each([undefined, true])("runs the real audience analysis with enabled=%s", async (enabled) => {
    mocks.getCampaign.mockResolvedValue({
      segmentIds: ["segment"], excludeSegmentIds: ["excluded"],
    });
    mocks.getSubscribersForSegmentsCursor.mockResolvedValue([
      { id: "subscriber", email: "reader@orange.fr" },
    ]);
    mocks.query.mockResolvedValue({ rows: [] });
    const result = await campaignRiskPreflight({ campaignId: "campaign", enabled });
    expect(result).toMatchObject({ enabled: true, countsByTier: { safe: 1 } });
    expect(mocks.getSubscribersForSegmentsCursor)
      .toHaveBeenCalledWith(["segment"], 10_000, undefined, ["excluded"], true);
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });

  it("retains a missing-campaign result when analysis is enabled", async () => {
    mocks.getCampaign.mockResolvedValue(null);
    expect(await campaignRiskPreflight({ campaignId: "missing", enabled: true })).toBeNull();
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("does not turn an enabled analysis failure into a safe result", async () => {
    mocks.getSubscribersForSegmentsCursor.mockRejectedValue(new Error("database unavailable"));
    await expect(campaignRiskPreflight({ segmentIds: ["segment"], enabled: true }))
      .rejects.toThrow("database unavailable");
  });
});
