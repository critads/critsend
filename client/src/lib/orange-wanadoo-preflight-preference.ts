const STORAGE_KEY = "crit-send:orange-wanadoo-preflight-enabled";
const CHANGE_EVENT = "orange-wanadoo-preflight-preference-change";

let inMemoryValue = false;

function readPreference(): boolean {
  if (typeof window === "undefined") return false;

  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    inMemoryValue = stored === "true";
  } catch {
    // Keep the last in-memory value if storage is unavailable.
  }

  return inMemoryValue;
}

function subscribe(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};

  window.addEventListener(CHANGE_EVENT, listener);
  window.addEventListener("storage", listener);

  return () => {
    window.removeEventListener(CHANGE_EVENT, listener);
    window.removeEventListener("storage", listener);
  };
}

export function getOrangeWanadooPreflightPreference(): boolean {
  return readPreference();
}

export function subscribeToOrangeWanadooPreflightPreference(listener: () => void): () => void {
  return subscribe(listener);
}

export function setOrangeWanadooPreflightPreference(enabled: boolean): void {
  inMemoryValue = enabled;

  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, String(enabled));
    } catch {
      // The current tab still honors the preference for this session.
    }
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }
}
