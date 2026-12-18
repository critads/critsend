import { describe, expect, it, vi } from "vitest";
import { getOrangeTestConfig } from "../server/config/orange-test";
import { runDailyOrangeTestAutoPass, startOfDayInTzUtc } from "../server/services/orange-test-jobs";

describe("Daily automatic Orange Test scheduler", () => {
  it("computes 00:00 Europe/Paris accurately in both winter (CET) and summer (CEST)", () => {
    // Winter: 2026-12-18 03:00 CET = 2026-12-18 02:00 UTC -> midnight CET is 2026-12-17 23:00 UTC
    const winter = startOfDayInTzUtc(new Date("2026-12-18T02:00:00.000Z"), "Europe/Paris");
    expect(winter.toISOString()).toBe("2026-12-17T23:00:00.000Z");

    // Summer: 2026-07-15 03:00 CEST = 2026-07-15 01:00 UTC -> midnight CEST is 2026-07-14 22:00 UTC
    const summer = startOfDayInTzUtc(new Date("2026-07-15T01:00:00.000Z"), "Europe/Paris");
    expect(summer.toISOString()).toBe("2026-07-14T22:00:00.000Z");
  });

  it("tests every active MTA not yet tested today, skips already-tested MTAs, and isolates failures", async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    const started: string[] = [];
    const baseConfig = { ...getOrangeTestConfig(), enabled: true, dailyAutoEnabled: true, dailyAutoHour: 3, dailyAutoSpacingMs: 0 };

    const stats = await runDailyOrangeTestAutoPass({
      getConfig: () => baseConfig,
      now: () => new Date("2026-12-18T02:00:05.000Z"),
      acquireLease: async () => ({ release }),
      listEligibleMtas: async () => [
        { id: "mta-1", name: "Kammaspeed.com" },
        { id: "mta-2", name: "Rndaserver.com" },
        { id: "mta-3", name: "Broken.com" },
        { id: "mta-4", name: "Verysent" },
      ],
      hasTestSince: async (mtaId) => mtaId === "mta-1",
      startOrangeTest: async (mtaId, requestedBy) => {
        expect(requestedBy).toBe("daily-auto");
        if (mtaId === "mta-3") throw new Error("SMTP timeout");
        started.push(mtaId);
        return { test: {} as any, reused: false };
      },
      sleep: async () => {},
    });

    expect(stats).toEqual({
      skippedDisabled: false,
      skippedLease: false,
      eligibleMtas: 4,
      started: 2,
      reused: 0,
      skippedAlreadyTestedToday: 1,
      failed: 1,
    });
    expect(started).toEqual(["mta-2", "mta-4"]);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("skips when another PM2 instance holds the daily lease", async () => {
    const baseConfig = { ...getOrangeTestConfig(), enabled: true, dailyAutoEnabled: true, dailyAutoHour: 3, dailyAutoSpacingMs: 0 };
    const startOrangeTest = vi.fn();

    const stats = await runDailyOrangeTestAutoPass({
      getConfig: () => baseConfig,
      acquireLease: async () => null,
      startOrangeTest,
    });

    expect(stats.skippedLease).toBe(true);
    expect(startOrangeTest).not.toHaveBeenCalled();
  });
});
