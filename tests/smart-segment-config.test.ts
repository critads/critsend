import { afterEach, describe, expect, it, vi } from "vitest";
import { getSmartSegmentConfig, SMART_SEGMENT_DEFAULT_MODEL } from "../server/config/smart-segment";

afterEach(() => vi.unstubAllEnvs());

describe("AI model configuration", () => {
  it("defaults to supported Sonnet 4.6 when no override is configured", () => {
    vi.stubEnv("SMART_SEGMENT_MODEL", "");
    expect(SMART_SEGMENT_DEFAULT_MODEL).toBe("claude-sonnet-4-6");
    expect(getSmartSegmentConfig().model).toBe(SMART_SEGMENT_DEFAULT_MODEL);
  });

  it("preserves an explicit operator model override", () => {
    vi.stubEnv("SMART_SEGMENT_MODEL", "custom-supported-model");
    expect(getSmartSegmentConfig().model).toBe("custom-supported-model");
  });
});
