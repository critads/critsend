import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("browser-wide preflight preference", () => {
  it("defaults on, persists changes, and notifies all subscribed panels", async () => {
    const target = new EventTarget();
    const storage = new Map<string, string>();
    vi.stubGlobal("window", Object.assign(target, {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
      },
    }));
    const preference = await import("../client/src/lib/orange-wanadoo-preflight-preference");
    const listener = vi.fn();
    const unsubscribe = preference.subscribeToOrangeWanadooPreflightPreference(listener);
    expect(preference.getOrangeWanadooPreflightPreference()).toBe(true);
    preference.setOrangeWanadooPreflightPreference(true);
    expect(preference.getOrangeWanadooPreflightPreference()).toBe(true);
    expect([...storage.values()]).toEqual(["true"]);
    expect(listener).toHaveBeenCalledTimes(1);
    preference.setOrangeWanadooPreflightPreference(false);
    expect(preference.getOrangeWanadooPreflightPreference()).toBe(false);
    target.dispatchEvent(new Event("storage"));
    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
    preference.setOrangeWanadooPreflightPreference(true);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("remains usable when browser storage is blocked", async () => {
    vi.stubGlobal("window", Object.assign(new EventTarget(), {
      localStorage: {
        getItem: () => { throw new Error("blocked"); },
        setItem: () => { throw new Error("blocked"); },
      },
    }));
    const preference = await import("../client/src/lib/orange-wanadoo-preflight-preference");
    expect(preference.getOrangeWanadooPreflightPreference()).toBe(true);
    preference.setOrangeWanadooPreflightPreference(false);
    expect(preference.getOrangeWanadooPreflightPreference()).toBe(false);
    preference.setOrangeWanadooPreflightPreference(true);
    expect(preference.getOrangeWanadooPreflightPreference()).toBe(true);
    preference.setOrangeWanadooPreflightPreference(false);
    expect(preference.getOrangeWanadooPreflightPreference()).toBe(false);
  });

  it("honours an explicitly saved off preference", async () => {
    vi.stubGlobal("window", Object.assign(new EventTarget(), {
      localStorage: { getItem: () => "false" },
    }));
    const preference = await import("../client/src/lib/orange-wanadoo-preflight-preference");
    expect(preference.getOrangeWanadooPreflightPreference()).toBe(false);
  });

  it("defaults on outside the browser", async () => {
    vi.stubGlobal("window", undefined);
    const preference = await import("../client/src/lib/orange-wanadoo-preflight-preference");
    expect(preference.getOrangeWanadooPreflightPreference()).toBe(true);
  });
});
