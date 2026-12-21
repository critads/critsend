import { describe, it, expect } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  ensureMandatoryDelRule,
  isMandatoryDelCondition,
  makeMandatoryDelCondition,
  type SegmentRulesV2,
} from "../shared/schema";
import {
  compileCountQuery,
  compileCursorQuery,
  compilePreviewQuery,
} from "../server/services/segment-compiler";

const dialect = new PgDialect();

describe("Mandatory DEL ref exclusion on segments", () => {
  it("prepends refs not_has_ref DEL on AND root and is idempotent", () => {
    const base: SegmentRulesV2 = {
      version: 2,
      root: {
        type: "group",
        combinator: "AND",
        children: [{ type: "condition", field: "email", operator: "contains", value: "@orange.fr", value2: null }],
      },
    };
    const once = ensureMandatoryDelRule(base);
    expect(once.root.combinator).toBe("AND");
    expect(once.root.children).toHaveLength(2);
    expect(isMandatoryDelCondition(once.root.children[0])).toBe(true);

    const twice = ensureMandatoryDelRule(once);
    expect(twice).toBe(once);
  });

  it("wraps an OR root in an AND group so DEL exclusion is strictly enforced", () => {
    const orRules: SegmentRulesV2 = {
      version: 2,
      root: {
        type: "group",
        combinator: "OR",
        children: [
          { type: "condition", field: "email", operator: "contains", value: "@orange.fr", value2: null },
          { type: "condition", field: "email", operator: "contains", value: "@wanadoo.fr", value2: null },
        ],
      },
    };
    const enforced = ensureMandatoryDelRule(orRules);
    expect(enforced.root.combinator).toBe("AND");
    expect(enforced.root.children).toHaveLength(2);
    expect(isMandatoryDelCondition(enforced.root.children[0])).toBe(true);
    expect(enforced.root.children[1]).toEqual(orRules.root);
  });

  it("enforces NOT COALESCE('DEL' = ANY(refs), false) in count, preview, and cursor SQL", () => {
    const rules: SegmentRulesV2 = {
      version: 2,
      root: {
        type: "group",
        combinator: "AND",
        children: [makeMandatoryDelCondition()],
      },
    };
    for (const q of [
      compileCountQuery(rules),
      compilePreviewQuery(rules, 10),
      compileCursorQuery(rules, 50),
      compileCursorQuery(rules, 50, "sub-1"),
    ]) {
      expect(dialect.sqlToQuery(q).sql).toContain("NOT COALESCE('DEL' = ANY(refs), false)");
    }
  });
});
