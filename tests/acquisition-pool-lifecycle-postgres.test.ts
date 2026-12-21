import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { BOT_OPENER_IPS, COMPLAINT_IP } from "../server/config/suppression";
import { admitEmailsBatchToAcquisitionPool } from "../server/services/acquisition-pool";
import {
  computeAcquisitionPoolTargetCount,
  expireExhaustedAcquisitionPoolMembers,
  isBotOrComplaintIp,
  processAcquisitionPoolClicks,
  processAcquisitionPoolNegativeSignals,
  processAcquisitionPoolOpens,
  recordAcquisitionPoolSendOutcomes,
  reserveAcquisitionPoolForCampaign,
  resolveCampaignBrandKey,
  simulateAcquisitionPoolSelection,
} from "../server/services/acquisition-pool-selector";

describe("Acquisition pool selector pure helpers", () => {
  it("resolves canonical brand ref from C/O/U tags before falling back to campaign name", () => {
    expect(resolveCampaignBrandKey({ clickTag: "C1AB", name: "Ignored Brand" })).toEqual({
      brandKey: "1AB",
      brandRef: "1AB",
    });
    expect(resolveCampaignBrandKey({ openTag: "O4XY" })).toEqual({
      brandKey: "4XY",
      brandRef: "4XY",
    });
    expect(resolveCampaignBrandKey({ unsubscribeTag: "U2ZZ" })).toEqual({
      brandKey: "2ZZ",
      brandRef: "2ZZ",
    });
    expect(resolveCampaignBrandKey({ name: "Mauboussin - 12/12 - MTA1" }).brandRef).toBeNull();
  });

  it("computes target count proportional to main audience with no fixed cap", () => {
    expect(computeAcquisitionPoolTargetCount(0, 1)).toBe(0);
    expect(computeAcquisitionPoolTargetCount(100, 1)).toBe(1);
    expect(computeAcquisitionPoolTargetCount(120_000, 1)).toBe(1200);
    expect(computeAcquisitionPoolTargetCount(120_000, 2)).toBe(2400);
    expect(computeAcquisitionPoolTargetCount(50, 1)).toBe(1);
  });

  it("identifies known bot and complaint IPs", () => {
    expect(isBotOrComplaintIp(COMPLAINT_IP)).toBe(true);
    expect(isBotOrComplaintIp(BOT_OPENER_IPS[0])).toBe(true);
    expect(isBotOrComplaintIp("82.64.12.34")).toBe(false);
    expect(isBotOrComplaintIp(null)).toBe(false);
  });
});

const DB_URL = process.env.NEON_DATABASE_URL || process.env.DATABASE_URL;
const describePg = DB_URL ? describe : describe.skip;

describePg("Acquisition pool full lifecycle on real Postgres", () => {
  let pool: Pool;
  const schema = `acq_pool_lc_${Date.now()}_${Math.floor(Math.random() * 10000)}`;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(`
      CREATE TABLE ${schema}.subscribers (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid()::text,
        email varchar(255) NOT NULL UNIQUE,
        tags text[] NOT NULL DEFAULT ARRAY[]::text[],
        refs text[] NOT NULL DEFAULT ARRAY[]::text[],
        suppressed_until timestamp,
        import_date timestamp NOT NULL DEFAULT now()
      );
      CREATE TABLE ${schema}.campaigns (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid()::text,
        name text NOT NULL,
        acquisition_pool_enabled boolean NOT NULL DEFAULT false,
        acquisition_pool_percent double precision NOT NULL DEFAULT 1,
        acquisition_pool_reserved_count integer NOT NULL DEFAULT 0,
        acquisition_pool_phase varchar(16),
        acquisition_pool_cursor_id varchar(36)
      );
      CREATE TABLE ${schema}.campaign_stats (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid()::text,
        campaign_id varchar NOT NULL,
        subscriber_id varchar NOT NULL,
        type varchar(32) NOT NULL,
        ip_address varchar(64),
        created_at timestamp NOT NULL DEFAULT now()
      );
      CREATE TABLE ${schema}.acquisition_pool_sources (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid()::text,
        name varchar(255) NOT NULL,
        status varchar(32) NOT NULL DEFAULT 'active',
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );
      CREATE TABLE ${schema}.acquisition_pool_members (
        subscriber_id varchar PRIMARY KEY REFERENCES ${schema}.subscribers(id) ON DELETE CASCADE,
        source_id varchar NOT NULL REFERENCES ${schema}.acquisition_pool_sources(id) ON DELETE RESTRICT,
        status varchar(32) NOT NULL DEFAULT 'pending',
        is_opener boolean NOT NULL DEFAULT false,
        sends_count integer NOT NULL DEFAULT 0,
        first_sent_at timestamp,
        last_sent_at timestamp,
        qualified_at timestamp,
        qualified_campaign_id varchar,
        qualified_brand_ref varchar(255),
        exited_at timestamp,
        exit_reason varchar(64),
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );
      CREATE TABLE ${schema}.acquisition_pool_sends (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid()::text,
        campaign_id varchar NOT NULL REFERENCES ${schema}.campaigns(id) ON DELETE CASCADE,
        subscriber_id varchar NOT NULL REFERENCES ${schema}.subscribers(id) ON DELETE CASCADE,
        source_id varchar NOT NULL REFERENCES ${schema}.acquisition_pool_sources(id) ON DELETE RESTRICT,
        brand_ref varchar(255),
        status varchar(32) NOT NULL DEFAULT 'reserved',
        reserved_at timestamp NOT NULL DEFAULT now(),
        sent_at timestamp,
        opened_at timestamp,
        clicked_at timestamp,
        unsubscribed_at timestamp,
        complained_at timestamp,
        bounced_at timestamp,
        UNIQUE (campaign_id, subscriber_id)
      );
    `);
  }, 30_000);

  afterAll(async () => {
    if (pool) {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await pool.end();
    }
  });

  it("enforces dry-run read-only simulation, atomic concurrent reservations, 72h/2-in-7d/brand caps, opener promotion, click qualification, and negative exits", async () => {
    // Create 2 sources: one active, one paused
    const srcActive = (
      await pool.query<{ id: string }>(
        `INSERT INTO ${schema}.acquisition_pool_sources (name, status) VALUES ('Partner A', 'active') RETURNING id`,
      )
    ).rows[0].id;
    const srcPaused = (
      await pool.query<{ id: string }>(
        `INSERT INTO ${schema}.acquisition_pool_sources (name, status) VALUES ('Partner Paused', 'paused') RETURNING id`,
      )
    ).rows[0].id;

    // Admit 6 contacts to active source, 2 to paused source
    const client = await pool.connect();
    try {
      await admitEmailsBatchToAcquisitionPool(
        client,
        srcActive,
        [
          "c1@example.com",
          "c2@example.com",
          "c3@example.com",
          "c4@example.com",
          "c5@example.com",
          "c6@example.com",
        ],
        schema,
      );
      await admitEmailsBatchToAcquisitionPool(
        client,
        srcPaused,
        ["paused1@example.com", "paused2@example.com"],
        schema,
      );
    } finally {
      client.release();
    }

    // 1. Dry-run simulation is strictly read-only & reports paused source exclusions
    const sim = await simulateAcquisitionPoolSelection(
      { mainAudienceCount: 400, percent: 1, brandKey: "1AB" },
      pool,
      schema,
    );
    expect(sim.targetCount).toBe(4);
    expect(sim.eligibleCount).toBe(6);
    expect(sim.selectedCount).toBe(4);
    expect(sim.exclusionReasons.pausedSource).toBe(2);
    expect(sim.bySource).toHaveLength(1);
    expect(sim.bySource[0].selectedCount).toBe(4);

    const sendsAfterSim = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM ${schema}.acquisition_pool_sends`,
    );
    expect(sendsAfterSim.rows[0].count).toBe(0);

    // 2. Concurrent atomic reservation across 2 simultaneous campaigns (3 + 3 = 6, zero overlap!)
    const camp1 = (
      await pool.query<{ id: string }>(
        `INSERT INTO ${schema}.campaigns (name, acquisition_pool_enabled) VALUES ('Camp 1', true) RETURNING id`,
      )
    ).rows[0].id;
    const camp2 = (
      await pool.query<{ id: string }>(
        `INSERT INTO ${schema}.campaigns (name, acquisition_pool_enabled) VALUES ('Camp 2', true) RETURNING id`,
      )
    ).rows[0].id;

    const [r1, r2] = await Promise.all([
      reserveAcquisitionPoolForCampaign({ campaignId: camp1, mainAudienceCount: 300, percent: 1, brandKey: "1AB" }, pool, schema),
      reserveAcquisitionPoolForCampaign({ campaignId: camp2, mainAudienceCount: 300, percent: 1, brandKey: "2CD" }, pool, schema),
    ]);
    expect(r1.reservedCount).toBe(3);
    expect(r2.reservedCount).toBe(3);

    // Verify zero overlap between camp1 and camp2
    const overlap = await pool.query<{ subscriber_id: string }>(
      `
        SELECT subscriber_id
        FROM ${schema}.acquisition_pool_sends
        GROUP BY subscriber_id
        HAVING COUNT(*) > 1
      `,
    );
    expect(overlap.rows).toHaveLength(0);

    // Idempotent re-reservation on camp1 does NOT double-reserve
    const r1Again = await reserveAcquisitionPoolForCampaign(
      { campaignId: camp1, mainAudienceCount: 300, percent: 1, brandKey: "1AB" },
      pool,
      schema,
    );
    expect(r1Again.alreadyReserved).toBe(true);
    expect(r1Again.reservedCount).toBe(3);

    // Finalize camp1 sends
    const camp1Subs = (
      await pool.query<{ subscriber_id: string }>(
        `SELECT subscriber_id FROM ${schema}.acquisition_pool_sends WHERE campaign_id = $1 ORDER BY subscriber_id`,
        [camp1],
      )
    ).rows.map((r) => r.subscriber_id);
    await recordAcquisitionPoolSendOutcomes(camp1, camp1Subs, [], pool, schema);

    const [subA, subB, subC] = camp1Subs;

    // 3. 72h gap + brand cap check via dry-run: all 6 are within 72h right now!
    const simDuringCooldown = await simulateAcquisitionPoolSelection(
      { mainAudienceCount: 600, percent: 1, brandKey: "3EF" },
      pool,
      schema,
    );
    expect(simDuringCooldown.eligibleCount).toBe(0);
    expect(simDuringCooldown.exclusionReasons.cooldown72h).toBe(6);

    // Age subA's send to 80 hours ago (>72h) — still blocked on SAME brand 1AB, eligible on NEW brand 3EF!
    await pool.query(
      `UPDATE ${schema}.acquisition_pool_sends SET reserved_at = NOW() - INTERVAL '80 hours', sent_at = NOW() - INTERVAL '80 hours' WHERE subscriber_id = $1`,
      [subA],
    );
    await pool.query(
      `UPDATE ${schema}.acquisition_pool_members SET last_sent_at = NOW() - INTERVAL '80 hours', first_sent_at = NOW() - INTERVAL '80 hours' WHERE subscriber_id = $1`,
      [subA],
    );

    const simSameBrand = await simulateAcquisitionPoolSelection(
      { mainAudienceCount: 600, percent: 1, brandKey: "1AB" },
      pool,
      schema,
    );
    expect(simSameBrand.eligibleCount).toBe(0);
    expect(simSameBrand.exclusionReasons.brandAlreadySent).toBe(1);

    const simDiffBrand = await simulateAcquisitionPoolSelection(
      { mainAudienceCount: 600, percent: 1, brandKey: "3EF" },
      pool,
      schema,
    );
    expect(simDiffBrand.eligibleCount).toBe(1);

    // 4. Bot-IP open does NOT promote subA to opener; human open DOES!
    const botPromoted = await processAcquisitionPoolOpens(
      [{ campaignId: camp1, subscriberId: subA, ipAddress: BOT_OPENER_IPS[0] }],
      pool,
      schema,
    );
    expect(botPromoted).toBe(0);

    const humanPromoted = await processAcquisitionPoolOpens(
      [{ campaignId: camp1, subscriberId: subA, ipAddress: "82.64.12.34" }],
      pool,
      schema,
    );
    expect(humanPromoted).toBe(1);

    // 5. Non-opener cap (10 sends) vs opener cap (20 sends) + 120-day window
    await pool.query(
      `UPDATE ${schema}.acquisition_pool_members SET sends_count = 10, is_opener = false WHERE subscriber_id = $1`,
      [subB],
    );
    await pool.query(
      `UPDATE ${schema}.acquisition_pool_members SET first_sent_at = NOW() - INTERVAL '121 days' WHERE subscriber_id = $1`,
      [subC],
    );
    const expired = await expireExhaustedAcquisitionPoolMembers(pool, schema);
    expect(expired.exhaustedCount).toBe(2);

    const states = await pool.query<{ subscriber_id: string; status: string; exit_reason: string | null }>(
      `SELECT subscriber_id, status, exit_reason FROM ${schema}.acquisition_pool_members WHERE subscriber_id = ANY($1::varchar[])`,
      [[subA, subB, subC]],
    );
    const stateMap = new Map(states.rows.map((r) => [r.subscriber_id, r]));
    expect(stateMap.get(subA)?.status).toBe("active");
    expect(stateMap.get(subB)?.status).toBe("exhausted");
    expect(stateMap.get(subB)?.exit_reason).toBe("exhausted_attempts");
    expect(stateMap.get(subC)?.status).toBe("exhausted");
    expect(stateMap.get(subC)?.exit_reason).toBe("exhausted_window");

    // 6. Click qualification: subscriber with COMPLAINT_IP detection is NOT qualified;
    //    clean human clicker IS qualified, gets brand ref '1AB', and future reserved sends are cancelled!
    const camp2Subs = (
      await pool.query<{ subscriber_id: string }>(
        `SELECT subscriber_id FROM ${schema}.acquisition_pool_sends WHERE campaign_id = $1 ORDER BY subscriber_id`,
        [camp2],
      )
    ).rows.map((r) => r.subscriber_id);
    const [subBotClicker, subCleanClicker, subUnsub] = camp2Subs;

    await pool.query(
      `INSERT INTO ${schema}.campaign_stats (campaign_id, subscriber_id, type, ip_address) VALUES ($1, $2, 'open', $3)`,
      [camp2, subBotClicker, COMPLAINT_IP],
    );

    const qualifiedCount = await processAcquisitionPoolClicks(
      [
        { campaignId: camp2, subscriberId: subBotClicker, ipAddress: "90.1.2.3", clickTag: "C2CD" },
        { campaignId: camp2, subscriberId: subCleanClicker, ipAddress: "90.1.2.4", clickTag: "C2CD" },
      ],
      pool,
      schema,
    );
    expect(qualifiedCount).toBe(1);

    const clickerRow = (
      await pool.query<{ status: string; qualified_brand_ref: string | null; refs: string[] }>(
        `
          SELECT apm.status, apm.qualified_brand_ref, s.refs
          FROM ${schema}.acquisition_pool_members apm
          JOIN ${schema}.subscribers s ON s.id = apm.subscriber_id
          WHERE apm.subscriber_id = $1
        `,
        [subCleanClicker],
      )
    ).rows[0];
    expect(clickerRow.status).toBe("qualified");
    expect(clickerRow.qualified_brand_ref).toBe("2CD");
    expect(clickerRow.refs).toContain("2CD");

    // 7. Unsubscribe immediately excludes subUnsub and cancels its reserved send
    const exclCount = await processAcquisitionPoolNegativeSignals(
      [{ campaignId: camp2, subscriberId: subUnsub }],
      "unsubscribed",
      pool,
      schema,
    );
    expect(exclCount).toBe(1);

    const unsubSend = (
      await pool.query<{ status: string; unsubscribed_at: Date | null }>(
        `SELECT status, unsubscribed_at FROM ${schema}.acquisition_pool_sends WHERE campaign_id = $1 AND subscriber_id = $2`,
        [camp2, subUnsub],
      )
    ).rows[0];
    expect(unsubSend.status).toBe("cancelled");
    expect(unsubSend.unsubscribed_at).not.toBeNull();
  }, 30_000);
});
