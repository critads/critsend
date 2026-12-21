import { describe, it, expect } from "vitest";
import {
  classifyMailnjoyResponse,
  MailnjoyOutOfCreditsError,
  type MailnjoyConfig,
} from "../server/services/mailnjoy-client";
import {
  isQuarterlyRunDue,
  MailnjoyCleanupService,
  type MailnjoyQueryable,
} from "../server/services/mailnjoy-cleanup";

describe("Mailnjoy response classification", () => {
  it("flags hard bounces and spamtraps for DEL while preserving valid, risky, and unknown", () => {
    expect(classifyMailnjoyResponse("a@orange.fr", { status: "INVALID", category: "UNKNOWN_USER" })).toMatchObject({
      verdict: "hard_bounce",
      shouldAddDel: true,
    });
    expect(classifyMailnjoyResponse("b@orange.fr", { status: "INCORRECT" })).toMatchObject({
      verdict: "hard_bounce",
      shouldAddDel: true,
    });
    expect(classifyMailnjoyResponse("c@wanadoo.fr", { data: { status: "VALID", spamtrap: true } })).toMatchObject({
      verdict: "spamtrap",
      shouldAddDel: true,
      isSpamtrap: true,
    });
    expect(classifyMailnjoyResponse("d@orange.fr", { status: "VALID" })).toMatchObject({
      verdict: "valid",
      shouldAddDel: false,
    });
    expect(classifyMailnjoyResponse("e@gmail.com", { status: "INSUFFICIENT", catchall: true })).toMatchObject({
      verdict: "risky",
      shouldAddDel: false,
    });
    expect(classifyMailnjoyResponse("f@free.fr", { status: "SOMETHING_ELSE" })).toMatchObject({
      verdict: "unknown",
      shouldAddDel: false,
    });
  });
});

describe("Quarterly schedule rule", () => {
  it("triggers only when >= intervalDays have passed since the last completed run", () => {
    const now = new Date("2026-12-21T08:00:00Z");
    expect(isQuarterlyRunDue(null, 90, now)).toBe(false);
    expect(isQuarterlyRunDue("2026-10-01T08:00:00Z", 90, now)).toBe(false);
    expect(isQuarterlyRunDue("2026-09-20T08:00:00Z", 90, now)).toBe(true);
  });
});

describe("MailnjoyCleanupService execution order, DEL updates, and credit-pause resume", () => {
  const configured: MailnjoyConfig = {
    configured: true,
    apiId: "test-id",
    apiSecret: "test-secret",
    apiVersion: "v1",
    apiUrl: "https://api.mailnjoy.com/v1/unitary",
    creditUrl: "https://api.mailnjoy.com/v1/credit",
    checkType: "simple",
    timeoutMs: 5_000,
  };

  function createFakeDb(initialSubs: Array<{ id: string; email: string; refs: string[]; lastEngagedAt: string | null }>) {
    const subs = initialSubs.map((s) => ({ ...s, refs: [...s.refs] }));
    const runs = new Map<string, any>();
    let seq = 1;

    const db: MailnjoyQueryable = {
      async query(text: string, values: any[] = []) {
        const sql = text.replace(/\s+/g, " ").trim();
        if (sql.startsWith("CREATE TABLE") || sql.startsWith("CREATE INDEX")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.startsWith("SELECT api_id_enc, api_secret_enc")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.startsWith("INSERT INTO mailnjoy_cleanup_leader")) {
          return { rows: [{ holder: values[1] }], rowCount: 1 };
        }
        if (sql.startsWith("UPDATE mailnjoy_cleanup_leader") || sql.startsWith("DELETE FROM mailnjoy_cleanup_leader")) {
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith("UPDATE mailnjoy_cleanup_runs SET status = 'interrupted'")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.startsWith("INSERT INTO mailnjoy_cleanup_runs")) {
          const id = `run-${seq++}`;
          const row = {
            id,
            status: "running",
            triggered_by: values[0],
            holder: values[1],
            phase: "orange_wanadoo",
            cursor_id: "",
            inactive_cutoff_at: values[2],
            started_at: new Date(),
            completed_at: null,
            heartbeat_at: new Date(),
            pause_requested: false,
            cancel_requested: false,
            checked_count: 0,
            valid_count: 0,
            hard_bounce_count: 0,
            spamtrap_count: 0,
            del_added_count: 0,
            risky_count: 0,
            unknown_count: 0,
            error_count: 0,
            orange_checked_count: 0,
            orange_del_added_count: 0,
            last_error: null,
          };
          runs.set(id, row);
          return { rows: [row], rowCount: 1 };
        }
        if (sql.startsWith("SELECT id, status, triggered_by")) {
          if (sql.includes("WHERE id = $1 AND status IN ('paused', 'interrupted')")) {
            const r = runs.get(values[0]);
            return { rows: r && (r.status === "paused" || r.status === "interrupted") ? [r] : [], rowCount: 1 };
          }
          if (sql.includes("WHERE id = $1")) {
            const r = runs.get(values[0]);
            return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
          }
          if (sql.includes("WHERE status = 'running'")) {
            const found = [...runs.values()].filter((r) => r.status === "running");
            return { rows: found.slice(0, 1), rowCount: found.length };
          }
          if (sql.includes("WHERE status IN ('paused', 'interrupted')")) {
            const found = [...runs.values()].filter((r) => r.status === "paused" || r.status === "interrupted");
            return { rows: found.slice(0, 1), rowCount: found.length };
          }
          if (sql.includes("WHERE status = 'completed'")) {
            const found = [...runs.values()].filter((r) => r.status === "completed");
            return { rows: found.slice(0, 1), rowCount: found.length };
          }
          return { rows: [...runs.values()], rowCount: runs.size };
        }
        if (sql.startsWith("SELECT id, email FROM subscribers")) {
          const isOrangePhase = sql.includes("LIKE '%@orange.fr' OR lower(email) LIKE '%@wanadoo.fr'");
          const cutoffMs = Date.parse(String(values[0]));
          const cursorId = String(values[1] ?? "");
          const limit = Number(values[2] ?? 50);
          const filtered = subs
            .filter((s) => {
              const lower = s.email.toLowerCase();
              const orange = lower.endsWith("@orange.fr") || lower.endsWith("@wanadoo.fr");
              if (isOrangePhase ? !orange : orange) return false;
              if (s.refs.includes("DEL")) return false;
              if (s.lastEngagedAt && Date.parse(s.lastEngagedAt) >= cutoffMs) return false;
              if (cursorId && s.id <= cursorId) return false;
              return true;
            })
            .sort((a, b) => a.id.localeCompare(b.id))
            .slice(0, limit)
            .map((s) => ({ id: s.id, email: s.email }));
          return { rows: filtered, rowCount: filtered.length };
        }
        if (sql.startsWith("UPDATE subscribers SET refs = array_append")) {
          const ids: string[] = values[0];
          let changed = 0;
          for (const s of subs) {
            if (ids.includes(s.id) && !s.refs.includes("DEL")) {
              s.refs.push("DEL");
              changed++;
            }
          }
          return { rows: [], rowCount: changed };
        }
        if (sql.startsWith("UPDATE mailnjoy_cleanup_runs SET phase = $2")) {
          const r = runs.get(values[0]);
          r.phase = values[1];
          r.cursor_id = "";
          return { rows: [r], rowCount: 1 };
        }
        if (sql.startsWith("UPDATE mailnjoy_cleanup_runs SET cursor_id = $2")) {
          const r = runs.get(values[0]);
          r.cursor_id = values[1];
          r.checked_count += values[2];
          r.valid_count += values[3];
          r.hard_bounce_count += values[4];
          r.spamtrap_count += values[5];
          r.del_added_count += values[6];
          r.risky_count += values[7];
          r.unknown_count += values[8];
          r.error_count += values[9];
          r.orange_checked_count += values[10];
          r.orange_del_added_count += values[11];
          return { rows: [r], rowCount: 1 };
        }
        if (sql.startsWith("UPDATE mailnjoy_cleanup_runs SET status = 'completed'")) {
          const r = runs.get(values[0]);
          r.status = "completed";
          r.completed_at = new Date();
          return { rows: [r], rowCount: 1 };
        }
        if (sql.startsWith("UPDATE mailnjoy_cleanup_runs SET status = $2, last_error = $3")) {
          const r = runs.get(values[0]);
          r.status = values[1];
          r.last_error = values[2];
          return { rows: [r], rowCount: 1 };
        }
        if (sql.startsWith("UPDATE mailnjoy_cleanup_runs SET status = 'running'")) {
          const r = runs.get(values[0]);
          r.status = "running";
          r.pause_requested = false;
          r.cancel_requested = false;
          r.last_error = null;
          return { rows: [r], rowCount: 1 };
        }
        throw new Error(`Unexpected SQL in fake DB: ${sql}`);
      },
    };
    return { db, subs, runs };
  }

  it("processes Orange/Wanadoo before other domains, adds DEL only to hard bounces and spamtraps, and resumes after credit exhaustion", async () => {
    const { db, subs } = createFakeDb([
      { id: "01", email: "user1@gmail.com", refs: ["1AB"], lastEngagedAt: null },
      { id: "02", email: "bounce@orange.fr", refs: ["1AB"], lastEngagedAt: "2026-01-01T00:00:00Z" },
      { id: "03", email: "trap@wanadoo.fr", refs: [], lastEngagedAt: null },
      { id: "04", email: "active@orange.fr", refs: [], lastEngagedAt: "2026-12-10T00:00:00Z" }, // engaged < 90d -> skipped
      { id: "05", email: "already@orange.fr", refs: ["DEL"], lastEngagedAt: null }, // already DEL -> skipped
      { id: "06", email: "valid@free.fr", refs: [], lastEngagedAt: null },
    ]);

    const order: string[] = [];
    let outOfCreditsOnce = true;

    const svc = new MailnjoyCleanupService({
      db,
      getConfig: () => configured,
      now: () => new Date("2026-12-21T08:00:00Z"),
      sleep: async () => {},
      batchSize: 10,
      concurrency: 1,
      batchPauseMs: 0,
      checkEmail: async (email) => {
        if (email === "valid@free.fr" && outOfCreditsOnce) {
          outOfCreditsOnce = false;
          throw new MailnjoyOutOfCreditsError("Out of credits");
        }
        order.push(email);
        if (email === "bounce@orange.fr") return classifyMailnjoyResponse(email, { status: "INVALID" });
        if (email === "trap@wanadoo.fr") return classifyMailnjoyResponse(email, { status: "VALID", spamtrap: true });
        return classifyMailnjoyResponse(email, { status: "VALID" });
      },
    });

    const first = await svc.startRun({ triggeredBy: "admin", waitForCompletion: true });
    expect(first.started).toBe(true);
    expect(first.run?.status).toBe("paused");
    expect(order).toEqual(["bounce@orange.fr", "trap@wanadoo.fr", "user1@gmail.com"]);

    // Resume after topping up credits: only valid@free.fr remains, no re-check of earlier emails
    const resumed = await svc.resumeRun({ runId: first.run!.id, waitForCompletion: true });
    expect(resumed.started).toBe(true);
    expect(resumed.run?.status).toBe("completed");
    expect(order).toEqual(["bounce@orange.fr", "trap@wanadoo.fr", "user1@gmail.com", "valid@free.fr"]);
    expect(resumed.run?.counters).toMatchObject({
      checkedCount: 4,
      orangeCheckedCount: 2,
      orangeDelAddedCount: 2,
      hardBounceCount: 1,
      spamtrapCount: 1,
      delAddedCount: 2,
      validCount: 2,
    });

    expect(subs.find((s) => s.email === "bounce@orange.fr")?.refs).toContain("DEL");
    expect(subs.find((s) => s.email === "trap@wanadoo.fr")?.refs).toContain("DEL");
    expect(subs.find((s) => s.email === "user1@gmail.com")?.refs).not.toContain("DEL");
    expect(subs.find((s) => s.email === "valid@free.fr")?.refs).not.toContain("DEL");
  });
});
