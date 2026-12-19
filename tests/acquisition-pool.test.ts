import { describe, it, expect } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  compileCountQuery,
  compileCursorQuery,
  compilePreviewQuery,
  NOT_IN_ACQUISITION_POOL_SQL,
} from "../server/services/segment-compiler";
import { tierMixSql, recencyMixSql } from "../server/services/smart-segment-evidence";
import {
  normalizeAndValidateEmail,
  parseAcquisitionPoolCsvText,
} from "../server/services/acquisition-pool";
import {
  createAcquisitionPoolSourceSchema,
  shouldDefaultEnableAcquisitionPool,
  updateAcquisitionPoolSourceStatusSchema,
} from "../shared/acquisition-pool";
import type { SegmentRulesV2 } from "../shared/schema";

const dialect = new PgDialect();

const broadRules: SegmentRulesV2 = {
  version: 2,
  root: {
    type: "group",
    combinator: "AND",
    children: [],
  },
};

describe("Acquisition pool CSV parser", () => {
  it("parses headerless single-column email lists with normalization and dedup", () => {
    const csv = [
      "\uFEFFAlice@Example.FR",
      "bob@orange.fr",
      "alice@example.fr",
      "not-an-email",
      "",
      '"Charlie@Wanadoo.fr"',
    ].join("\n");

    const parsed = parseAcquisitionPoolCsvText(csv);
    expect(parsed.emails).toEqual([
      "alice@example.fr",
      "bob@orange.fr",
      "charlie@wanadoo.fr",
    ]);
    expect(parsed.totalRowsRead).toBe(5);
    expect(parsed.skippedDuplicateInFileCount).toBe(1);
    expect(parsed.skippedInvalidCount).toBe(1);
  });

  it("detects email column in semicolon-delimited CSV with header", () => {
    const csv = [
      "prenom;email;source",
      "Jean;Jean.Dupont@Free.fr;concours",
      "Marie;marie@gmail.com;concours",
      "Bad;invalid_address;concours",
    ].join("\r\n");

    const parsed = parseAcquisitionPoolCsvText(csv);
    expect(parsed.emails).toEqual(["jean.dupont@free.fr", "marie@gmail.com"]);
    expect(parsed.totalRowsRead).toBe(3);
    expect(parsed.skippedInvalidCount).toBe(1);
    expect(parsed.skippedDuplicateInFileCount).toBe(0);
  });

  it("rejects empty and malformed emails", () => {
    expect(normalizeAndValidateEmail("")).toBeNull();
    expect(normalizeAndValidateEmail("foo@bar")).toBeNull();
    expect(normalizeAndValidateEmail("foo bar@baz.fr")).toBeNull();
    expect(normalizeAndValidateEmail("  OK@Domain.FR  ")).toBe("ok@domain.fr");
  });
});

describe("Acquisition pool ordinary-segment isolation SQL", () => {
  it("excludes non-qualified pool members in compileCountQuery, compilePreviewQuery, and compileCursorQuery", () => {
    const countSql = dialect.sqlToQuery(compileCountQuery(broadRules)).sql;
    const previewSql = dialect.sqlToQuery(compilePreviewQuery(broadRules, 10)).sql;
    const cursorSql = dialect.sqlToQuery(compileCursorQuery(broadRules, 100)).sql;
    const cursorAfterSql = dialect.sqlToQuery(compileCursorQuery(broadRules, 100, "abc")).sql;

    for (const query of [countSql, previewSql, cursorSql, cursorAfterSql]) {
      expect(query).toContain(NOT_IN_ACQUISITION_POOL_SQL);
    }
  });

  it("excludes non-qualified pool members in smart-segment evidence queries", () => {
    expect(tierMixSql("true")).toContain(NOT_IN_ACQUISITION_POOL_SQL);
    expect(recencyMixSql("true")).toContain(NOT_IN_ACQUISITION_POOL_SQL);
  });
});

describe("Acquisition pool validation schemas", () => {
  it("validates source creation and manual status updates", () => {
    expect(createAcquisitionPoolSourceSchema.safeParse({ name: "Co-reg Déc 2026" }).success).toBe(true);
    expect(createAcquisitionPoolSourceSchema.safeParse({ name: "   " }).success).toBe(false);
    expect(updateAcquisitionPoolSourceStatusSchema.safeParse({ status: "paused" }).success).toBe(true);
    expect(updateAcquisitionPoolSourceStatusSchema.safeParse({ status: "active" }).success).toBe(true);
    expect(updateAcquisitionPoolSourceStatusSchema.safeParse({ status: "deleted" }).success).toBe(false);
  });

  it("enables acquisition pool by default only when From Name is Critelab presente", () => {
    expect(shouldDefaultEnableAcquisitionPool("Critelab presente")).toBe(true);
    expect(shouldDefaultEnableAcquisitionPool("Critelab présente")).toBe(true);
    expect(shouldDefaultEnableAcquisitionPool("  CRITELAB   PRESENTE  ")).toBe(true);
    expect(shouldDefaultEnableAcquisitionPool("")).toBe(false);
    expect(shouldDefaultEnableAcquisitionPool(null)).toBe(false);
    expect(shouldDefaultEnableAcquisitionPool(undefined)).toBe(false);
    expect(shouldDefaultEnableAcquisitionPool("Autre Marque")).toBe(false);
    expect(shouldDefaultEnableAcquisitionPool("Critelab presente - Promo")).toBe(false);
  });
});
