import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { admitEmailsBatchToAcquisitionPool } from "../server/services/acquisition-pool";

const DB_URL = process.env.NEON_DATABASE_URL || process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

describeDb("Acquisition pool Postgres isolation & non-reset invariants", () => {
  const schemaName = `acq_pool_it_${Date.now()}_${Math.floor(Math.random() * 10_000)}`;
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = new pg.Pool({
      connectionString: DB_URL,
      ssl: DB_URL!.includes("localhost") || DB_URL!.includes("127.0.0.1")
        ? undefined
        : { rejectUnauthorized: false },
    });

    await pool.query(`CREATE SCHEMA ${schemaName}`);
    await pool.query(`
      CREATE TABLE ${schemaName}.subscribers (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        email text NOT NULL UNIQUE,
        tags text[] NOT NULL DEFAULT ARRAY[]::text[],
        refs text[] NOT NULL DEFAULT ARRAY[]::text[],
        suppressed_until timestamp,
        import_date timestamp NOT NULL DEFAULT now()
      );
      CREATE INDEX ON ${schemaName}.subscribers (lower(email));

      CREATE TABLE ${schemaName}.acquisition_pool_sources (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        name varchar(255) NOT NULL,
        description text,
        status varchar(32) NOT NULL DEFAULT 'active',
        paused_at timestamp,
        imported_total integer NOT NULL DEFAULT 0,
        added_count integer NOT NULL DEFAULT 0,
        skipped_existing_count integer NOT NULL DEFAULT 0,
        skipped_invalid_count integer NOT NULL DEFAULT 0,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );

      CREATE TABLE ${schemaName}.acquisition_pool_members (
        subscriber_id varchar PRIMARY KEY REFERENCES ${schemaName}.subscribers(id) ON DELETE CASCADE,
        source_id varchar NOT NULL REFERENCES ${schemaName}.acquisition_pool_sources(id) ON DELETE RESTRICT,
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

      CREATE INDEX ON ${schemaName}.acquisition_pool_members (subscriber_id)
        WHERE status <> 'qualified';
    `);
  }, 30_000);

  afterAll(async () => {
    if (pool) {
      await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => {});
      await pool.end().catch(() => {});
    }
  });

  it("admits only brand-new emails and never resets or alters existing/suppressed/BCK/DEL/pool contacts", async () => {
    const srcRes = await pool.query<{ id: string }>(
      `INSERT INTO ${schemaName}.acquisition_pool_sources (name) VALUES ('Lot Test 1') RETURNING id`,
    );
    const source1 = srcRes.rows[0].id;

    const src2Res = await pool.query<{ id: string }>(
      `INSERT INTO ${schemaName}.acquisition_pool_sources (name) VALUES ('Lot Test 2') RETURNING id`,
    );
    const source2 = src2Res.rows[0].id;

    // Pre-existing subscribers in various states
    await pool.query(`
      INSERT INTO ${schemaName}.subscribers (email, tags, refs, suppressed_until) VALUES
        ('General.Active@Example.fr', ARRAY['C1AB'], ARRAY['1AB'], NULL),
        ('unsub@example.fr', ARRAY['U1AB'], ARRAY[]::text[], NOW() + INTERVAL '20 days'),
        ('bck@example.fr', ARRAY['BCK'], ARRAY[]::text[], NULL),
        ('del@example.fr', ARRAY[]::text[], ARRAY['DEL'], NULL)
    `);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const firstBatch = await admitEmailsBatchToAcquisitionPool(
        client,
        source1,
        [
          "general.active@example.fr",
          "unsub@example.fr",
          "bck@example.fr",
          "del@example.fr",
          "new1@example.fr",
          "new2@example.fr",
          "new3@example.fr",
          "new4@example.fr",
          "new5@example.fr",
        ],
        schemaName,
      );
      await client.query("COMMIT");

      expect(firstBatch.addedCount).toBe(5);
      expect(firstBatch.skippedExistingCount).toBe(4);
    } finally {
      client.release();
    }

    // Transition pool members to each lifecycle state
    await pool.query(`
      UPDATE ${schemaName}.acquisition_pool_members apm
      SET status = CASE s.email
        WHEN 'new1@example.fr' THEN 'pending'
        WHEN 'new2@example.fr' THEN 'active'
        WHEN 'new3@example.fr' THEN 'qualified'
        WHEN 'new4@example.fr' THEN 'exhausted'
        WHEN 'new5@example.fr' THEN 'excluded'
      END,
      sends_count = CASE s.email
        WHEN 'new4@example.fr' THEN 5
        ELSE 1
      END
      FROM ${schemaName}.subscribers s
      WHERE apm.subscriber_id = s.id
    `);

    // Re-importing the exact same emails into a second source must skip ALL of them
    // and never reset statuses, sends_count, tags, refs, or suppressed_until.
    const client2 = await pool.connect();
    try {
      await client2.query("BEGIN");
      const reimport = await admitEmailsBatchToAcquisitionPool(
        client2,
        source2,
        [
          "general.active@example.fr",
          "unsub@example.fr",
          "bck@example.fr",
          "del@example.fr",
          "new1@example.fr",
          "new2@example.fr",
          "new3@example.fr",
          "new4@example.fr",
          "new5@example.fr",
          "brandnew6@example.fr",
        ],
        schemaName,
      );
      await client2.query("COMMIT");

      expect(reimport.addedCount).toBe(1);
      expect(reimport.skippedExistingCount).toBe(9);
    } finally {
      client2.release();
    }

    // Verify existing subscribers were untouched
    const unsubCheck = await pool.query(
      `SELECT tags, refs, suppressed_until IS NOT NULL AS suppressed FROM ${schemaName}.subscribers WHERE email = 'unsub@example.fr'`,
    );
    expect(unsubCheck.rows[0].suppressed).toBe(true);
    expect(unsubCheck.rows[0].tags).toEqual(["U1AB"]);

    const exhaustedCheck = await pool.query(
      `SELECT apm.status, apm.sends_count, apm.source_id
       FROM ${schemaName}.acquisition_pool_members apm
       JOIN ${schemaName}.subscribers s ON s.id = apm.subscriber_id
       WHERE s.email = 'new4@example.fr'`,
    );
    expect(exhaustedCheck.rows[0]).toEqual({
      status: "exhausted",
      sends_count: 5,
      source_id: source1,
    });

    // Verify broad-segment isolation query: ONLY general active + qualified pool member are eligible!
    const isolatedRes = await pool.query<{ email: string }>(`
      SELECT s.email
      FROM ${schemaName}.subscribers s
      WHERE NOT COALESCE('BCK' = ANY(s.tags), false)
        AND (s.suppressed_until IS NULL OR s.suppressed_until < NOW())
        AND NOT EXISTS (
          SELECT 1 FROM ${schemaName}.acquisition_pool_members apm
          WHERE apm.subscriber_id = s.id
            AND apm.status <> 'qualified'
        )
      ORDER BY s.email
    `);

    expect(isolatedRes.rows.map((r) => r.email)).toEqual([
      "General.Active@Example.fr",
      "del@example.fr",
      "new3@example.fr",
    ]);
  }, 30_000);
});
