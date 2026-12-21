/**
 * Mailnjoy Check API client (unitary email verification).
 *
 * Supports both Mailnjoy API v1 (GET/POST https://api.mailnjoy.com/v1/unitary)
 * and v2 (POST https://api.mailnjoy.com/v2/unitary) via `MAILNJOY_API_VERSION`,
 * authenticated with `mailnjoy-id` and `mailnjoy-secret` headers (never
 * hardcoded; configured via env vars).
 *
 * Business rule: ONLY hard bounces (invalid / non-existent addresses) and
 * spamtraps are flagged `shouldAddDel = true` so callers append `DEL` to
 * `subscribers.refs`. Valid, risky/catch-all, and unknown results stay clean.
 */

export type MailnjoyApiVersion = "v1" | "v2";

export type MailnjoyVerdict = "valid" | "hard_bounce" | "spamtrap" | "risky" | "unknown";

export interface MailnjoyConfig {
  configured: boolean;
  apiId: string;
  apiSecret: string;
  apiVersion: MailnjoyApiVersion;
  apiUrl: string;
  creditUrl: string;
  checkType: string;
  timeoutMs: number;
}

export interface MailnjoyCheckResult {
  email: string;
  verdict: MailnjoyVerdict;
  shouldAddDel: boolean;
  rawStatus: string | null;
  rawCategory: string | null;
  isSpamtrap: boolean;
  raw: Record<string, unknown>;
}

export class MailnjoyOutOfCreditsError extends Error {
  constructor(message = "Crédits Mailnjoy épuisés") {
    super(message);
    this.name = "MailnjoyOutOfCreditsError";
  }
}

export class MailnjoyRateLimitError extends Error {
  readonly retryAfterMs: number;
  constructor(message = "Limite de débit Mailnjoy atteinte (429)", retryAfterMs = 5_000) {
    super(message);
    this.name = "MailnjoyRateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

export class MailnjoyAuthError extends Error {
  constructor(message = "Authentification Mailnjoy refusée (401/403)") {
    super(message);
    this.name = "MailnjoyAuthError";
  }
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function getMailnjoyConfig(): MailnjoyConfig {
  const apiId = (process.env.MAILNJOY_API_ID ?? "").trim();
  const apiSecret = (process.env.MAILNJOY_API_SECRET ?? "").trim();
  const rawVersion = (process.env.MAILNJOY_API_VERSION ?? "v1").trim().toLowerCase();
  const apiVersion: MailnjoyApiVersion = rawVersion === "v2" ? "v2" : "v1";
  const defaultApiUrl =
    apiVersion === "v2"
      ? "https://api.mailnjoy.com/v2/unitary"
      : "https://api.mailnjoy.com/v1/unitary";
  const apiUrl = (process.env.MAILNJOY_API_URL ?? "").trim() || defaultApiUrl;
  const creditUrl = (process.env.MAILNJOY_CREDIT_URL ?? "").trim() || "https://api.mailnjoy.com/v1/credit";
  const checkType = (process.env.MAILNJOY_CHECK_TYPE ?? "simple").trim() || "simple";
  const timeoutMs = envInt("MAILNJOY_TIMEOUT_MS", 15_000, 2_000, 60_000);

  return {
    configured: Boolean(apiId && apiSecret),
    apiId,
    apiSecret,
    apiVersion,
    apiUrl,
    creditUrl,
    checkType,
    timeoutMs,
  };
}

const HARD_BOUNCE_STATUSES = new Set([
  "INVALID",
  "INCORRECT",
  "HARD_BOUNCE",
  "HARDBOUNCE",
  "BOUNCE",
  "DOES_NOT_EXIST",
  "NON_EXISTENT",
  "BAD",
  "UNDELIVERABLE",
]);

const HARD_BOUNCE_CATEGORIES = new Set([
  "INVALID",
  "INCORRECT",
  "HARD_BOUNCE",
  "HARDBOUNCE",
  "BOUNCE",
  "NO_MX",
  "INVALID_DOMAIN",
  "INVALID_MAILBOX",
  "INVALID_SYNTAX",
  "SYNTAX_ERROR",
  "UNKNOWN_USER",
  "MAILBOX_NOT_FOUND",
  "DOMAIN_NOT_FOUND",
]);

const SPAMTRAP_TOKENS = new Set(["SPAMTRAP", "SPAM_TRAP", "TRAP", "HONEYPOT"]);

const VALID_STATUSES = new Set(["VALID", "OK", "DELIVERABLE", "SAFE"]);

const RISKY_STATUSES = new Set([
  "RISKY",
  "INSUFFICIENT",
  "ACCEPT_ALL",
  "CATCH_ALL",
  "CATCHALL",
  "SUSPECT",
  "PROTECTED",
]);

function normalizeToken(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const cleaned = val.trim().toUpperCase().replace(/[\s-]+/g, "_");
  return cleaned.length > 0 ? cleaned : null;
}

function asRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  return input as Record<string, unknown>;
}

/**
 * Classifies a raw Mailnjoy v1 or v2 JSON response into our internal verdict.
 * Only `hard_bounce` and `spamtrap` set `shouldAddDel = true`.
 */
export function classifyMailnjoyResponse(email: string, rawPayload: unknown): MailnjoyCheckResult {
  const top = asRecord(rawPayload);
  // Some v2 responses wrap the payload under `data` or `result`.
  const body =
    top.data && typeof top.data === "object" && !Array.isArray(top.data)
      ? asRecord(top.data)
      : top.result && typeof top.result === "object" && !Array.isArray(top.result)
        ? asRecord(top.result)
        : top;

  const rawStatus = normalizeToken(body.status ?? body.state ?? body.result);
  const rawCategory = normalizeToken(body.category ?? body.reason ?? body.subStatus ?? body.sub_status);

  const spamtrapFlag =
    body.spamtrap === true ||
    body.is_spamtrap === true ||
    body.isSpamtrap === true ||
    (rawStatus !== null && SPAMTRAP_TOKENS.has(rawStatus)) ||
    (rawCategory !== null && SPAMTRAP_TOKENS.has(rawCategory));

  if (spamtrapFlag) {
    return {
      email,
      verdict: "spamtrap",
      shouldAddDel: true,
      rawStatus,
      rawCategory,
      isSpamtrap: true,
      raw: body,
    };
  }

  if (
    (rawStatus !== null && HARD_BOUNCE_STATUSES.has(rawStatus)) ||
    (rawCategory !== null && HARD_BOUNCE_CATEGORIES.has(rawCategory))
  ) {
    return {
      email,
      verdict: "hard_bounce",
      shouldAddDel: true,
      rawStatus,
      rawCategory,
      isSpamtrap: false,
      raw: body,
    };
  }

  if (rawStatus !== null && VALID_STATUSES.has(rawStatus)) {
    return {
      email,
      verdict: "valid",
      shouldAddDel: false,
      rawStatus,
      rawCategory,
      isSpamtrap: false,
      raw: body,
    };
  }

  if (
    (rawStatus !== null && RISKY_STATUSES.has(rawStatus)) ||
    body.catchall === true ||
    body["catch-all"] === true ||
    body.suspect === true
  ) {
    return {
      email,
      verdict: "risky",
      shouldAddDel: false,
      rawStatus,
      rawCategory,
      isSpamtrap: false,
      raw: body,
    };
  }

  return {
    email,
    verdict: "unknown",
    shouldAddDel: false,
    rawStatus,
    rawCategory,
    isSpamtrap: false,
    raw: body,
  };
}

function looksLikeOutOfCredits(status: number, bodyText: string): boolean {
  if (status === 402) return true;
  const lower = bodyText.toLowerCase();
  return (
    lower.includes("credit") &&
    (lower.includes("insufficient") ||
      lower.includes("not enough") ||
      lower.includes("exhausted") ||
      lower.includes("no credit") ||
      lower.includes("epuise") ||
      lower.includes("épuisé") ||
      lower.includes("quota"))
  );
}

export async function checkEmailWithMailnjoy(
  email: string,
  config: MailnjoyConfig = getMailnjoyConfig(),
): Promise<MailnjoyCheckResult> {
  if (!config.configured) {
    throw new MailnjoyAuthError(
      "Mailnjoy n'est pas configuré : définis MAILNJOY_API_ID et MAILNJOY_API_SECRET dans .env",
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    const headers: Record<string, string> = {
      "mailnjoy-id": config.apiId,
      "mailnjoy-secret": config.apiSecret,
      Accept: "application/json",
    };

    let url = config.apiUrl;
    let init: RequestInit;

    if (config.apiVersion === "v2") {
      headers["Content-Type"] = "application/json";
      init = {
        method: "POST",
        headers,
        body: JSON.stringify({ email, type: config.checkType }),
        signal: controller.signal,
      };
    } else {
      const sep = url.includes("?") ? "&" : "?";
      url = `${url}${sep}email=${encodeURIComponent(email)}`;
      init = {
        method: "GET",
        headers,
        signal: controller.signal,
      };
    }

    const res = await fetch(url, init);
    const text = await res.text();

    if (res.status === 401 || res.status === 403) {
      throw new MailnjoyAuthError(`Mailnjoy HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    if (looksLikeOutOfCredits(res.status, text)) {
      throw new MailnjoyOutOfCreditsError(`Mailnjoy crédits épuisés (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
    if (res.status === 429) {
      const retryAfterSec = Number.parseInt(res.headers.get("retry-after") ?? "", 10);
      const retryAfterMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 5_000;
      throw new MailnjoyRateLimitError(`Mailnjoy rate-limited (HTTP 429)`, retryAfterMs);
    }
    if (!res.ok) {
      throw new Error(`Mailnjoy HTTP ${res.status}: ${text.slice(0, 200)}`);
    }

    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`Mailnjoy réponse JSON invalide: ${text.slice(0, 200)}`);
    }

    return classifyMailnjoyResponse(email, json);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchMailnjoyCredits(
  config: MailnjoyConfig = getMailnjoyConfig(),
): Promise<{ available: number | null; raw?: unknown }> {
  if (!config.configured) return { available: null };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(config.timeoutMs, 8_000));
  try {
    const res = await fetch(config.creditUrl, {
      method: "GET",
      headers: {
        "mailnjoy-id": config.apiId,
        "mailnjoy-secret": config.apiSecret,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!res.ok) return { available: null };
    const json: any = await res.json().catch(() => null);
    if (typeof json === "number" && Number.isFinite(json)) return { available: json, raw: json };
    const candidate = json?.credit ?? json?.credits ?? json?.remaining ?? json?.balance ?? json?.data?.credit;
    const num = typeof candidate === "number" ? candidate : Number(candidate);
    return { available: Number.isFinite(num) ? num : null, raw: json };
  } catch {
    return { available: null };
  } finally {
    clearTimeout(timer);
  }
}
