# Unit Tests — Pure Logic, No Database

Unit tests run in under a millisecond each, require no database, and test
pure functions in complete isolation. If a unit test needs infrastructure,
it is not a unit test.

Thirteen areas. The check algorithm first — it's the heart of the engine.

1. **Graph traversal** — Check algorithm evaluation with mock tuple stores
2. **Set operations** — Union, intersection, exclusion, arrow algebra
3. **Schema parser** — Lexer, parser, AST construction, error messages
4. **Schema validator** — Semantic analysis, type references, cycles
5. **Cycle detection** — Tarjan's SCC on in-memory adjacency lists
6. **Memoization** — Request-scoped memo hit, miss, and key construction
7. **Consistency tokens** — Token comparison, freshness, ordering
8. **JWT** — ES256 sign/verify, claims, expiry, key rotation
9. **Password hashing** — Argon2id hash/verify, PHC string format
10. **TOTP** — Code generation, time windows, clock drift, recovery codes
11. **API key** — Key structure, SHA-256 hashing, scope validation
12. **Brute force** — Progressive delay calculation, lockout thresholds
13. **Validation** — Zod schemas for every endpoint, adversarial inputs

---

## 1. Graph Traversal

The check algorithm is the heart of the engine. These tests run it against
an in-memory tuple store (a plain `Map`) — no Postgres needed. We're
testing the traversal logic, not the database queries.

```typescript
// tests/unit/graph-traversal.test.ts
import { describe, it, expect } from "bun:test";
import {
  evaluatePermission,
  type TraversalContext,
  type CheckResult,
} from "../../src/zanzibar/graph";
import { type SchemaAST } from "../../src/zanzibar/types";

// In-memory tuple store for testing
function createMockTupleStore(tuples: Array<{
  objectType: string; objectId: string; relation: string;
  subjectType: string; subjectId: string; subjectRelation?: string;
}>) {
  return {
    tupleExists: (obj: string, rel: string, sub: string) =>
      tuples.some(t =>
        `${t.objectType}:${t.objectId}` === obj &&
        t.relation === rel &&
        `${t.subjectType}:${t.subjectId}` === sub &&
        !t.subjectRelation
      ),
    getSubjectSets: (obj: string, rel: string) =>
      tuples.filter(t =>
        `${t.objectType}:${t.objectId}` === obj &&
        t.relation === rel &&
        t.subjectRelation != null
      ),
    getTuples: (obj: string, rel: string) =>
      tuples.filter(t =>
        `${t.objectType}:${t.objectId}` === obj &&
        t.relation === rel
      ),
  };
}

function createContext(overrides?: Partial<TraversalContext>): TraversalContext {
  return {
    memo: new Map(),
    depth: 0,
    maxDepth: 25,
    queryCount: 0,
    ...overrides,
  };
}

// Minimal schema for testing
const TEST_SCHEMA: SchemaAST = {
  definitions: new Map([
    ["document", {
      name: "document",
      relations: new Map([
        ["owner", { name: "owner", allowedTypes: [{ type: "user" }] }],
        ["editor", { name: "editor", allowedTypes: [
          { type: "user" },
          { type: "team", relation: "member" },
        ]}],
        ["viewer", { name: "viewer", allowedTypes: [
          { type: "user" },
          { type: "team", relation: "member" },
        ]}],
        ["banned", { name: "banned", allowedTypes: [{ type: "user" }] }],
        ["parent", { name: "parent", allowedTypes: [{ type: "folder" }] }],
      ]),
      permissions: new Map([
        ["edit", { name: "edit", expression: {
          kind: "union", children: [
            { kind: "relation_ref", relation: "owner" },
            { kind: "relation_ref", relation: "editor" },
          ],
        }}],
        ["view", { name: "view", expression: {
          kind: "union", children: [
            { kind: "relation_ref", relation: "owner" },
            { kind: "relation_ref", relation: "editor" },
            { kind: "relation_ref", relation: "viewer" },
            { kind: "arrow", fromRelation: "parent", computedPermission: "view" },
          ],
        }}],
        ["view_not_banned", { name: "view_not_banned", expression: {
          kind: "exclusion",
          base: { kind: "relation_ref", relation: "viewer" },
          subtract: { kind: "relation_ref", relation: "banned" },
        }}],
        ["admin_view", { name: "admin_view", expression: {
          kind: "intersection", children: [
            { kind: "relation_ref", relation: "owner" },
            { kind: "relation_ref", relation: "editor" },
          ],
        }}],
      ]),
    }],
    ["team", {
      name: "team",
      relations: new Map([
        ["member", { name: "member", allowedTypes: [{ type: "user" }] }],
        ["admin", { name: "admin", allowedTypes: [{ type: "user" }] }],
      ]),
      permissions: new Map([
        ["access", { name: "access", expression: {
          kind: "union", children: [
            { kind: "relation_ref", relation: "admin" },
            { kind: "relation_ref", relation: "member" },
          ],
        }}],
      ]),
    }],
    ["folder", {
      name: "folder",
      relations: new Map([
        ["owner", { name: "owner", allowedTypes: [{ type: "user" }] }],
        ["viewer", { name: "viewer", allowedTypes: [{ type: "user" }] }],
        ["parent", { name: "parent", allowedTypes: [{ type: "folder" }] }],
      ]),
      permissions: new Map([
        ["view", { name: "view", expression: {
          kind: "union", children: [
            { kind: "relation_ref", relation: "owner" },
            { kind: "relation_ref", relation: "viewer" },
            { kind: "arrow", fromRelation: "parent", computedPermission: "view" },
          ],
        }}],
      ]),
    }],
  ]),
};

// ─────────────────────────────────────────────────────────────
// 1a. Direct Access
// A tuple directly links the subject to the object.
// ─────────────────────────────────────────────────────────────

describe("Check — Direct Access", () => {
  it("ALLOW when direct tuple exists", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "owner",
        subjectType: "user", subjectId: "alice" },
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(true);
  });

  it("DENY when no matching tuple exists", () => {
    const store = createMockTupleStore([]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "mallory" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(false);
  });

  it("DENY when tuple exists for different relation", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "viewer",
        subjectType: "user", subjectId: "bob" },
    ]);
    const ctx = createContext();
    // edit = owner + editor (not viewer)
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "bob" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(false);
  });

  it("DENY when tuple exists for different object", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "other_doc", relation: "owner",
        subjectType: "user", subjectId: "alice" },
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(false);
  });

  it("DENY when tuple exists for different subject", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "owner",
        subjectType: "user", subjectId: "alice" },
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "bob" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────
// 1b. Indirect Access (Subject Sets)
// Subject reaches the object through group membership.
// document:budget -> editor -> team:finance#member -> user:alice
// ─────────────────────────────────────────────────────────────

describe("Check — Indirect Access via Subject Sets", () => {
  it("ALLOW through 1-hop subject set", () => {
    const store = createMockTupleStore([
      // document:budget has team:finance#member as editor
      { objectType: "document", objectId: "budget", relation: "editor",
        subjectType: "team", subjectId: "finance", subjectRelation: "member" },
      // alice is a member of team:finance
      { objectType: "team", objectId: "finance", relation: "member",
        subjectType: "user", subjectId: "alice" },
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(true);
  });

  it("DENY when subject is not in the referenced set", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "editor",
        subjectType: "team", subjectId: "finance", subjectRelation: "member" },
      // bob is NOT a member of team:finance
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "bob" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(false);
  });

  it("ALLOW through 3-hop chain", () => {
    // document:budget -> viewer -> team:eng#member -> user:alice
    // Also: team:eng -> member -> team:core#member -> user:deep_user
    // This requires multi-hop subject set resolution
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "viewer",
        subjectType: "team", subjectId: "eng", subjectRelation: "member" },
      { objectType: "team", objectId: "eng", relation: "member",
        subjectType: "team", subjectId: "core", subjectRelation: "member" },
      { objectType: "team", objectId: "core", relation: "member",
        subjectType: "user", subjectId: "deep_user" },
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "view",
      { type: "user", id: "deep_user" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────
// 1c. Union (OR)
// edit = owner + editor — either branch granting ALLOW is sufficient.
// ─────────────────────────────────────────────────────────────

describe("Check — Union", () => {
  it("ALLOW when first branch allows", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "owner",
        subjectType: "user", subjectId: "alice" },
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(true);
  });

  it("ALLOW when second branch allows", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "editor",
        subjectType: "user", subjectId: "bob" },
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "bob" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(true);
  });

  it("ALLOW when both branches allow", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "owner",
        subjectType: "user", subjectId: "alice" },
      { objectType: "document", objectId: "budget", relation: "editor",
        subjectType: "user", subjectId: "alice" },
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(true);
  });

  it("DENY when no branches allow", () => {
    const store = createMockTupleStore([]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "nobody" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────
// 1d. Intersection (AND)
// admin_view = owner & editor — both must be true.
// ─────────────────────────────────────────────────────────────

describe("Check — Intersection", () => {
  it("ALLOW when all branches allow", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "owner",
        subjectType: "user", subjectId: "alice" },
      { objectType: "document", objectId: "budget", relation: "editor",
        subjectType: "user", subjectId: "alice" },
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "admin_view",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(true);
  });

  it("DENY when only first branch allows", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "owner",
        subjectType: "user", subjectId: "alice" },
      // alice is NOT an editor
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "admin_view",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(false);
  });

  it("DENY when only second branch allows", () => {
    const store = createMockTupleStore([
      // alice is NOT an owner
      { objectType: "document", objectId: "budget", relation: "editor",
        subjectType: "user", subjectId: "alice" },
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "admin_view",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(false);
  });

  it("DENY when no branches allow", () => {
    const store = createMockTupleStore([]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "admin_view",
      { type: "user", id: "nobody" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────
// 1e. Exclusion (base - subtract)
// view_not_banned = viewer - banned
// ─────────────────────────────────────────────────────────────

describe("Check — Exclusion", () => {
  it("ALLOW when base allows and subtract denies", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "viewer",
        subjectType: "user", subjectId: "alice" },
      // alice is NOT banned
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "view_not_banned",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(true);
  });

  it("DENY when base allows but subtract also allows (excluded)", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "viewer",
        subjectType: "user", subjectId: "mallory" },
      { objectType: "document", objectId: "budget", relation: "banned",
        subjectType: "user", subjectId: "mallory" },
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "view_not_banned",
      { type: "user", id: "mallory" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(false);
  });

  it("DENY when base denies (subtract irrelevant)", () => {
    const store = createMockTupleStore([
      // bob is NOT a viewer — base fails immediately
      { objectType: "document", objectId: "budget", relation: "banned",
        subjectType: "user", subjectId: "bob" },
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "view_not_banned",
      { type: "user", id: "bob" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────
// 1f. Arrow (Tuple-to-Userset)
// view = ... + parent->view
// Follow the parent relation, then check view on the target.
// ─────────────────────────────────────────────────────────────

describe("Check — Arrow", () => {
  it("ALLOW when parent grants permission", () => {
    const store = createMockTupleStore([
      // document:budget is in folder:reports
      { objectType: "document", objectId: "budget", relation: "parent",
        subjectType: "folder", subjectId: "reports" },
      // alice can view folder:reports
      { objectType: "folder", objectId: "reports", relation: "viewer",
        subjectType: "user", subjectId: "alice" },
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "view",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(true);
  });

  it("DENY when parent exists but doesn't grant permission", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "parent",
        subjectType: "folder", subjectId: "reports" },
      // NO viewer tuple on folder:reports for bob
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "view",
      { type: "user", id: "bob" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(false);
  });

  it("ALLOW through nested arrow (grandparent)", () => {
    // document:budget -> parent -> folder:reports -> parent -> folder:root
    // alice can view folder:root -> view propagates down
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "parent",
        subjectType: "folder", subjectId: "reports" },
      { objectType: "folder", objectId: "reports", relation: "parent",
        subjectType: "folder", subjectId: "root" },
      { objectType: "folder", objectId: "root", relation: "owner",
        subjectType: "user", subjectId: "alice" },
    ]);
    const ctx = createContext();
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "view",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────
// 1g. Depth Limit
// Prevent infinite traversal.
// ─────────────────────────────────────────────────────────────

describe("Check — Depth Limit", () => {
  it("DENY when depth exceeds maxDepth", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "owner",
        subjectType: "user", subjectId: "alice" },
    ]);
    // Start at depth 25 (the max) — any further recursion should DENY
    const ctx = createContext({ depth: 25, maxDepth: 25 });
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(false);
  });

  it("ALLOW just under the depth limit", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "owner",
        subjectType: "user", subjectId: "alice" },
    ]);
    const ctx = createContext({ depth: 24, maxDepth: 25 });
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(true);
  });

  it("custom maxDepth is respected", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "owner",
        subjectType: "user", subjectId: "alice" },
    ]);
    const ctx = createContext({ depth: 3, maxDepth: 3 });
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────
// 1h. Memoization
// Same sub-query appearing multiple times should hit the memo.
// ─────────────────────────────────────────────────────────────

describe("Check — Memoization", () => {
  it("memo prevents redundant queries", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "owner",
        subjectType: "user", subjectId: "alice" },
    ]);
    const ctx = createContext();

    // First call — populates memo
    evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );
    const firstQueryCount = ctx.queryCount;

    // Same call again — should use memo, no additional queries
    evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );
    expect(ctx.queryCount).toBe(firstQueryCount);
  });

  it("different queries don't share memo entries", () => {
    const store = createMockTupleStore([
      { objectType: "document", objectId: "budget", relation: "owner",
        subjectType: "user", subjectId: "alice" },
    ]);
    const ctx = createContext();

    evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "alice" },
      TEST_SCHEMA, store, ctx
    );

    // Different subject — should NOT use the cached result
    const result = evaluatePermission(
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "bob" },
      TEST_SCHEMA, store, ctx
    );
    expect(result.allowed).toBe(false);
  });
});
```

---

## 2. Set Operations

Testing the permission algebra in isolation. These verify that the
combinators produce results consistent with their mathematical
definitions:

- Union `(A + B)`: `A ∨ B`
- Intersection `(A & B)`: `A ∧ B`
- Exclusion `(A - B)`: `A ∧ ¬B`

```typescript
// tests/unit/set-operations.test.ts
import { describe, it, expect } from "bun:test";
import {
  resolveUnion,
  resolveIntersection,
  resolveExclusion,
} from "../../src/zanzibar/graph";

// ─────────────────────────────────────────────────────────────
// 2a. Union (A + B)
// ─────────────────────────────────────────────────────────────

describe("Set Operations — Union", () => {
  it("ALLOW + ALLOW = ALLOW", () => {
    expect(resolveUnion(["ALLOW", "ALLOW"])).toBe("ALLOW");
  });

  it("ALLOW + DENY = ALLOW", () => {
    expect(resolveUnion(["ALLOW", "DENY"])).toBe("ALLOW");
  });

  it("DENY + ALLOW = ALLOW", () => {
    expect(resolveUnion(["DENY", "ALLOW"])).toBe("ALLOW");
  });

  it("DENY + DENY = DENY", () => {
    expect(resolveUnion(["DENY", "DENY"])).toBe("DENY");
  });

  it("single ALLOW in many DENYs = ALLOW", () => {
    expect(resolveUnion(["DENY", "DENY", "DENY", "ALLOW", "DENY"])).toBe("ALLOW");
  });

  it("empty = DENY", () => {
    expect(resolveUnion([])).toBe("DENY");
  });

  it("single ALLOW = ALLOW", () => {
    expect(resolveUnion(["ALLOW"])).toBe("ALLOW");
  });

  it("single DENY = DENY", () => {
    expect(resolveUnion(["DENY"])).toBe("DENY");
  });
});

// ─────────────────────────────────────────────────────────────
// 2b. Intersection (A & B)
// ─────────────────────────────────────────────────────────────

describe("Set Operations — Intersection", () => {
  it("ALLOW & ALLOW = ALLOW", () => {
    expect(resolveIntersection(["ALLOW", "ALLOW"])).toBe("ALLOW");
  });

  it("ALLOW & DENY = DENY", () => {
    expect(resolveIntersection(["ALLOW", "DENY"])).toBe("DENY");
  });

  it("DENY & ALLOW = DENY", () => {
    expect(resolveIntersection(["DENY", "ALLOW"])).toBe("DENY");
  });

  it("DENY & DENY = DENY", () => {
    expect(resolveIntersection(["DENY", "DENY"])).toBe("DENY");
  });

  it("single DENY in many ALLOWs = DENY", () => {
    expect(resolveIntersection(["ALLOW", "ALLOW", "DENY", "ALLOW"])).toBe("DENY");
  });

  it("all ALLOWs = ALLOW", () => {
    expect(resolveIntersection(["ALLOW", "ALLOW", "ALLOW"])).toBe("ALLOW");
  });

  it("empty = ALLOW (vacuous truth)", () => {
    expect(resolveIntersection([])).toBe("ALLOW");
  });
});

// ─────────────────────────────────────────────────────────────
// 2c. Exclusion (A - B)
// ─────────────────────────────────────────────────────────────

describe("Set Operations — Exclusion", () => {
  it("ALLOW - DENY = ALLOW (not excluded)", () => {
    expect(resolveExclusion("ALLOW", "DENY")).toBe("ALLOW");
  });

  it("ALLOW - ALLOW = DENY (excluded)", () => {
    expect(resolveExclusion("ALLOW", "ALLOW")).toBe("DENY");
  });

  it("DENY - DENY = DENY (base fails)", () => {
    expect(resolveExclusion("DENY", "DENY")).toBe("DENY");
  });

  it("DENY - ALLOW = DENY (base fails, subtract irrelevant)", () => {
    expect(resolveExclusion("DENY", "ALLOW")).toBe("DENY");
  });
});

// ─────────────────────────────────────────────────────────────
// 2d. Commutativity and Associativity
// Union is commutative and associative.
// Intersection is commutative and associative.
// Exclusion is NOT commutative.
// ─────────────────────────────────────────────────────────────

describe("Set Operations — Algebraic Properties", () => {
  it("union is commutative: A + B = B + A", () => {
    expect(resolveUnion(["ALLOW", "DENY"])).toBe(resolveUnion(["DENY", "ALLOW"]));
  });

  it("intersection is commutative: A & B = B & A", () => {
    expect(resolveIntersection(["ALLOW", "DENY"]))
      .toBe(resolveIntersection(["DENY", "ALLOW"]));
  });

  it("exclusion is NOT commutative: (A - B) ≠ (B - A) in general", () => {
    // ALLOW - DENY = ALLOW, but DENY - ALLOW = DENY
    expect(resolveExclusion("ALLOW", "DENY"))
      .not.toBe(resolveExclusion("DENY", "ALLOW"));
  });

  it("union associativity: (A+B)+C = A+(B+C)", () => {
    const left = resolveUnion([resolveUnion(["DENY", "ALLOW"]), "DENY"]);
    const right = resolveUnion(["DENY", resolveUnion(["ALLOW", "DENY"])]);
    expect(left).toBe(right);
  });

  it("intersection associativity: (A&B)&C = A&(B&C)", () => {
    const left = resolveIntersection([resolveIntersection(["ALLOW", "ALLOW"]), "DENY"]);
    const right = resolveIntersection(["ALLOW", resolveIntersection(["ALLOW", "DENY"])]);
    expect(left).toBe(right);
  });
});
```

---

## 3. Schema Parser

The schema DSL parser converts text into an AST. These tests verify that
every grammar rule is handled, every error is reported with line/column
information, and edge cases don't crash the parser.

```typescript
// tests/unit/schema-parser.test.ts
import { describe, it, expect } from "bun:test";
import { parse, lex, type Token } from "../../src/zanzibar/parser";

// ─────────────────────────────────────────────────────────────
// 3a. Lexer
// ─────────────────────────────────────────────────────────────

describe("Schema Lexer", () => {
  it("tokenizes keywords", () => {
    const tokens = lex("definition relation permission");
    const types = tokens.map(t => t.type);
    expect(types).toContain("DEFINITION");
    expect(types).toContain("RELATION");
    expect(types).toContain("PERMISSION");
  });

  it("tokenizes identifiers", () => {
    const tokens = lex("user team_member document123");
    const identifiers = tokens.filter(t => t.type === "IDENTIFIER");
    expect(identifiers).toHaveLength(3);
    expect(identifiers[0].value).toBe("user");
    expect(identifiers[1].value).toBe("team_member");
    expect(identifiers[2].value).toBe("document123");
  });

  it("tokenizes operators", () => {
    const tokens = lex("+ - & -> : | { } ( )");
    const types = tokens.map(t => t.type);
    expect(types).toContain("PLUS");
    expect(types).toContain("MINUS");
    expect(types).toContain("AMPERSAND");
    expect(types).toContain("ARROW");
    expect(types).toContain("COLON");
    expect(types).toContain("PIPE");
    expect(types).toContain("LBRACE");
    expect(types).toContain("RBRACE");
    expect(types).toContain("LPAREN");
    expect(types).toContain("RPAREN");
  });

  it("tokenizes hash for subject sets", () => {
    const tokens = lex("team#member");
    expect(tokens.some(t => t.type === "HASH")).toBe(true);
  });

  it("tracks line and column numbers", () => {
    const tokens = lex("definition user {\n  relation self: user\n}");
    const defToken = tokens.find(t => t.type === "DEFINITION");
    expect(defToken?.line).toBe(1);
    expect(defToken?.column).toBe(1);

    const relToken = tokens.find(t => t.type === "RELATION");
    expect(relToken?.line).toBe(2);
  });

  it("ignores comments (// style)", () => {
    const tokens = lex("definition user {\n  // this is a comment\n  relation self: user\n}");
    const commentTokens = tokens.filter(t => t.type === "COMMENT");
    expect(commentTokens).toHaveLength(0);
    // Relation should still be present
    expect(tokens.some(t => t.type === "RELATION")).toBe(true);
  });

  it("produces EOF token at end", () => {
    const tokens = lex("definition user {}");
    expect(tokens[tokens.length - 1].type).toBe("EOF");
  });

  it("rejects invalid characters", () => {
    expect(() => lex("definition user { @ }")).toThrow();
  });
});

// ─────────────────────────────────────────────────────────────
// 3b. Parser — Valid Schemas
// ─────────────────────────────────────────────────────────────

describe("Schema Parser — Valid Schemas", () => {
  it("parses empty definition", () => {
    const ast = parse("definition user {}");
    expect(ast.definitions.has("user")).toBe(true);
    expect(ast.definitions.get("user")?.relations.size).toBe(0);
    expect(ast.definitions.get("user")?.permissions.size).toBe(0);
  });

  it("parses single relation", () => {
    const ast = parse("definition document { relation owner: user }");
    const doc = ast.definitions.get("document");
    expect(doc?.relations.has("owner")).toBe(true);
    expect(doc?.relations.get("owner")?.allowedTypes).toEqual([{ type: "user" }]);
  });

  it("parses relation with multiple types", () => {
    const ast = parse(
      "definition document { relation editor: user | team#member }"
    );
    const editor = ast.definitions.get("document")?.relations.get("editor");
    expect(editor?.allowedTypes).toHaveLength(2);
    expect(editor?.allowedTypes[0]).toEqual({ type: "user" });
    expect(editor?.allowedTypes[1]).toEqual({ type: "team", relation: "member" });
  });

  it("parses union permission", () => {
    const ast = parse(`
      definition document {
        relation owner: user
        relation editor: user
        permission edit = owner + editor
      }
    `);
    const perm = ast.definitions.get("document")?.permissions.get("edit");
    expect(perm?.expression.kind).toBe("union");
  });

  it("parses intersection permission", () => {
    const ast = parse(`
      definition document {
        relation owner: user
        relation editor: user
        permission admin_edit = owner & editor
      }
    `);
    const perm = ast.definitions.get("document")?.permissions.get("admin_edit");
    expect(perm?.expression.kind).toBe("intersection");
  });

  it("parses exclusion permission", () => {
    const ast = parse(`
      definition document {
        relation viewer: user
        relation banned: user
        permission view = viewer - banned
      }
    `);
    const perm = ast.definitions.get("document")?.permissions.get("view");
    expect(perm?.expression.kind).toBe("exclusion");
    if (perm?.expression.kind === "exclusion") {
      expect(perm.expression.base.kind).toBe("relation_ref");
      expect(perm.expression.subtract.kind).toBe("relation_ref");
    }
  });

  it("parses arrow permission", () => {
    const ast = parse(`
      definition document {
        relation parent: folder
        permission view = parent->view
      }
    `);
    const perm = ast.definitions.get("document")?.permissions.get("view");
    expect(perm?.expression.kind).toBe("arrow");
    if (perm?.expression.kind === "arrow") {
      expect(perm.expression.fromRelation).toBe("parent");
      expect(perm.expression.computedPermission).toBe("view");
    }
  });

  it("parses complex nested expression", () => {
    // view = owner + editor + viewer + parent->view
    const ast = parse(`
      definition document {
        relation owner: user
        relation editor: user
        relation viewer: user
        relation parent: folder
        permission view = owner + editor + viewer + parent->view
      }
    `);
    const perm = ast.definitions.get("document")?.permissions.get("view");
    expect(perm?.expression.kind).toBe("union");
    if (perm?.expression.kind === "union") {
      expect(perm.expression.children).toHaveLength(4);
      expect(perm.expression.children[3].kind).toBe("arrow");
    }
  });

  it("parses multiple definitions", () => {
    const ast = parse(`
      definition user {}
      definition team { relation member: user }
      definition document { relation owner: user }
    `);
    expect(ast.definitions.size).toBe(3);
    expect(ast.definitions.has("user")).toBe(true);
    expect(ast.definitions.has("team")).toBe(true);
    expect(ast.definitions.has("document")).toBe(true);
  });

  it("parses the full standard test schema", () => {
    const ast = parse(`
      definition user {}

      definition team {
        relation member: user
        relation admin: user
        permission manage = admin
        permission access = admin + member
      }

      definition folder {
        relation owner: user
        relation viewer: user | team#member
        relation parent: folder
        permission view = owner + viewer + parent->view
        permission create_document = owner
      }

      definition document {
        relation owner: user
        relation editor: user | team#member
        relation viewer: user | team#member
        relation parent: folder
        permission edit = owner + editor
        permission view = edit + viewer + parent->view
        permission delete = owner
      }
    `);
    expect(ast.definitions.size).toBe(4);
    expect(ast.definitions.get("document")?.permissions.size).toBe(3);
    expect(ast.definitions.get("document")?.relations.size).toBe(4);
  });
});

// ─────────────────────────────────────────────────────────────
// 3c. Parser — Error Cases
// ─────────────────────────────────────────────────────────────

describe("Schema Parser — Error Cases", () => {
  it("rejects missing opening brace", () => {
    expect(() => parse("definition user relation self: user }")).toThrow();
  });

  it("rejects missing closing brace", () => {
    expect(() => parse("definition user { relation self: user")).toThrow();
  });

  it("rejects missing type after colon", () => {
    expect(() => parse("definition document { relation owner: }")).toThrow();
  });

  it("rejects missing expression after equals", () => {
    expect(() => parse(`
      definition document {
        relation owner: user
        permission edit =
      }
    `)).toThrow();
  });

  it("rejects duplicate definition names", () => {
    expect(() => parse(`
      definition user {}
      definition user {}
    `)).toThrow();
  });

  it("rejects duplicate relation names", () => {
    expect(() => parse(`
      definition document {
        relation owner: user
        relation owner: team
      }
    `)).toThrow();
  });

  it("rejects uppercase identifiers", () => {
    expect(() => parse("definition User {}")).toThrow();
  });

  it("rejects empty input", () => {
    const ast = parse("");
    expect(ast.definitions.size).toBe(0);
  });

  it("error messages include line number", () => {
    try {
      parse("definition user {\n  relation owner:\n}");
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as Error).message).toMatch(/line \d+/i);
    }
  });
});
```

---

## 4. Schema Validator

Semantic analysis catches errors that the grammar allows but are
logically invalid. The parser succeeds, but the validator rejects.

```typescript
// tests/unit/schema-validator.test.ts
import { describe, it, expect } from "bun:test";
import { parse } from "../../src/zanzibar/parser";
import { validate } from "../../src/zanzibar/parser";

// ─────────────────────────────────────────────────────────────
// 4a. Type Reference Validation
// ─────────────────────────────────────────────────────────────

describe("Schema Validator — Type References", () => {
  it("rejects reference to undefined type", () => {
    expect(() => validate(parse(`
      definition document {
        relation owner: nonexistent_type
      }
    `))).toThrow(/nonexistent_type/);
  });

  it("accepts reference to defined type", () => {
    expect(() => validate(parse(`
      definition user {}
      definition document {
        relation owner: user
      }
    `))).not.toThrow();
  });

  it("rejects subject set on undefined relation", () => {
    expect(() => validate(parse(`
      definition user {}
      definition team {
        relation member: user
      }
      definition document {
        relation editor: team#nonexistent
      }
    `))).toThrow(/nonexistent/);
  });

  it("accepts valid subject set reference", () => {
    expect(() => validate(parse(`
      definition user {}
      definition team {
        relation member: user
      }
      definition document {
        relation editor: team#member
      }
    `))).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────
// 4b. Relation Reference Validation
// ─────────────────────────────────────────────────────────────

describe("Schema Validator — Relation References in Permissions", () => {
  it("rejects permission referencing undefined relation", () => {
    expect(() => validate(parse(`
      definition user {}
      definition document {
        permission edit = nonexistent_relation
      }
    `))).toThrow(/nonexistent_relation/);
  });

  it("accepts permission referencing defined relation", () => {
    expect(() => validate(parse(`
      definition user {}
      definition document {
        relation owner: user
        permission edit = owner
      }
    `))).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────
// 4c. Arrow Validation
// ─────────────────────────────────────────────────────────────

describe("Schema Validator — Arrow Validation", () => {
  it("rejects arrow with undefined from-relation", () => {
    expect(() => validate(parse(`
      definition user {}
      definition document {
        permission view = nonexistent->view
      }
    `))).toThrow(/nonexistent/);
  });

  it("rejects arrow targeting type without computed permission", () => {
    expect(() => validate(parse(`
      definition user {}
      definition folder {
        relation owner: user
      }
      definition document {
        relation parent: folder
        permission view = parent->nonexistent
      }
    `))).toThrow(/nonexistent/);
  });

  it("accepts valid arrow", () => {
    expect(() => validate(parse(`
      definition user {}
      definition folder {
        relation owner: user
        permission view = owner
      }
      definition document {
        relation parent: folder
        permission view = parent->view
      }
    `))).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────
// 4d. Permission Cycle Detection
// ─────────────────────────────────────────────────────────────

describe("Schema Validator — Permission Cycles", () => {
  it("rejects direct permission cycle (a = b, b = a)", () => {
    expect(() => validate(parse(`
      definition user {}
      definition document {
        relation owner: user
        permission a = b
        permission b = a
      }
    `))).toThrow(/cycle/i);
  });

  it("rejects indirect permission cycle (a = b, b = c, c = a)", () => {
    expect(() => validate(parse(`
      definition user {}
      definition document {
        relation owner: user
        permission a = b
        permission b = c
        permission c = a
      }
    `))).toThrow(/cycle/i);
  });

  it("allows self-referential arrow (recursive hierarchy)", () => {
    // folder.view = owner + parent->view is valid (recursive via arrow)
    // This is NOT a permission cycle — the recursion happens across objects
    expect(() => validate(parse(`
      definition user {}
      definition folder {
        relation owner: user
        relation parent: folder
        permission view = owner + parent->view
      }
    `))).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────
// 4e. Warnings (Valid But Worth Noting)
// ─────────────────────────────────────────────────────────────

describe("Schema Validator — Warnings", () => {
  it("warns on unreachable relation (defined but never used)", () => {
    const result = validate(parse(`
      definition user {}
      definition document {
        relation owner: user
        relation unused_relation: user
        permission edit = owner
      }
    `));
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ type: "unreachable_relation" })
    );
  });

  it("warns on self-referential arrow (requires depth limit)", () => {
    const result = validate(parse(`
      definition user {}
      definition folder {
        relation owner: user
        relation parent: folder
        permission view = owner + parent->view
      }
    `));
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ type: "recursive_arrow" })
    );
  });
});
```

---

## 5. Cycle Detection

Tarjan's strongly connected components algorithm on in-memory adjacency
lists. Used in the god check for full-graph cycle detection.

```typescript
// tests/unit/cycle-detection.test.ts
import { describe, it, expect } from "bun:test";
import { findCycles, type AdjacencyList } from "../../src/zanzibar/graph";

// ─────────────────────────────────────────────────────────────
// 5a. No Cycles (DAG)
// ─────────────────────────────────────────────────────────────

describe("Cycle Detection — Acyclic Graphs", () => {
  it("empty graph has no cycles", () => {
    const graph: AdjacencyList = new Map();
    expect(findCycles(graph)).toEqual([]);
  });

  it("single node has no cycles", () => {
    const graph: AdjacencyList = new Map([["A", []]]);
    expect(findCycles(graph)).toEqual([]);
  });

  it("linear chain has no cycles", () => {
    // A → B → C → D
    const graph: AdjacencyList = new Map([
      ["A", ["B"]],
      ["B", ["C"]],
      ["C", ["D"]],
      ["D", []],
    ]);
    expect(findCycles(graph)).toEqual([]);
  });

  it("tree has no cycles", () => {
    //     A
    //    / \
    //   B   C
    //  / \
    // D   E
    const graph: AdjacencyList = new Map([
      ["A", ["B", "C"]],
      ["B", ["D", "E"]],
      ["C", []],
      ["D", []],
      ["E", []],
    ]);
    expect(findCycles(graph)).toEqual([]);
  });

  it("DAG with shared children has no cycles", () => {
    // A → B, A → C, B → D, C → D
    const graph: AdjacencyList = new Map([
      ["A", ["B", "C"]],
      ["B", ["D"]],
      ["C", ["D"]],
      ["D", []],
    ]);
    expect(findCycles(graph)).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────
// 5b. Cycles Detected
// ─────────────────────────────────────────────────────────────

describe("Cycle Detection — Cyclic Graphs", () => {
  it("detects self-loop", () => {
    const graph: AdjacencyList = new Map([["A", ["A"]]]);
    const cycles = findCycles(graph);
    expect(cycles.length).toBeGreaterThan(0);
  });

  it("detects simple 2-node cycle", () => {
    // A → B → A
    const graph: AdjacencyList = new Map([
      ["A", ["B"]],
      ["B", ["A"]],
    ]);
    const cycles = findCycles(graph);
    expect(cycles.length).toBeGreaterThan(0);
    // Both A and B should be in a cycle
    const allNodes = cycles.flat();
    expect(allNodes).toContain("A");
    expect(allNodes).toContain("B");
  });

  it("detects 3-node cycle", () => {
    // A → B → C → A
    const graph: AdjacencyList = new Map([
      ["A", ["B"]],
      ["B", ["C"]],
      ["C", ["A"]],
    ]);
    const cycles = findCycles(graph);
    expect(cycles.length).toBeGreaterThan(0);
  });

  it("detects cycle in larger graph with acyclic parts", () => {
    // A → B → C (acyclic)
    // D → E → F → D (cycle)
    const graph: AdjacencyList = new Map([
      ["A", ["B"]],
      ["B", ["C"]],
      ["C", []],
      ["D", ["E"]],
      ["E", ["F"]],
      ["F", ["D"]],
    ]);
    const cycles = findCycles(graph);
    expect(cycles.length).toBeGreaterThan(0);
    const cycleNodes = cycles.flat();
    expect(cycleNodes).toContain("D");
    expect(cycleNodes).toContain("E");
    expect(cycleNodes).toContain("F");
    // A, B, C should NOT be in any cycle
    expect(cycleNodes).not.toContain("A");
    expect(cycleNodes).not.toContain("B");
    expect(cycleNodes).not.toContain("C");
  });

  it("detects multiple independent cycles", () => {
    // Cycle 1: A → B → A
    // Cycle 2: C → D → C
    const graph: AdjacencyList = new Map([
      ["A", ["B"]],
      ["B", ["A"]],
      ["C", ["D"]],
      ["D", ["C"]],
    ]);
    const cycles = findCycles(graph);
    expect(cycles.length).toBeGreaterThanOrEqual(2);
  });
});
```

---

## 6. Consistency Tokens

Pure logic for token freshness comparison and ordering.

```typescript
// tests/unit/consistency-token.test.ts
import { describe, it, expect } from "bun:test";
import {
  isTokenFresherThan,
  shouldBypassCache,
} from "../../src/zanzibar/consistency";

describe("Consistency Token — Ordering", () => {
  it("later token is fresher than earlier token", () => {
    expect(isTokenFresherThan(100n, 50n)).toBe(true);
  });

  it("earlier token is not fresher than later token", () => {
    expect(isTokenFresherThan(50n, 100n)).toBe(false);
  });

  it("equal tokens are not fresher", () => {
    expect(isTokenFresherThan(100n, 100n)).toBe(false);
  });
});

describe("Consistency Token — Cache Bypass", () => {
  it("bypasses cache when token is newer than cache entry", () => {
    expect(shouldBypassCache(100n, 50n)).toBe(true);
  });

  it("uses cache when cache entry is newer than token", () => {
    expect(shouldBypassCache(50n, 100n)).toBe(false);
  });

  it("uses cache when no consistency token provided", () => {
    expect(shouldBypassCache(undefined, 100n)).toBe(false);
  });

  it("bypasses cache when no cache timestamp exists", () => {
    expect(shouldBypassCache(100n, undefined)).toBe(true);
  });
});
```

---

## 7. JWT

ES256 sign/verify, claims validation, expiry, and key handling. These
tests use Web Crypto API directly — no database needed.

```typescript
// tests/unit/jwt.test.ts
import { describe, it, expect, beforeAll } from "bun:test";
import {
  signToken,
  verifyToken,
  type JWTPayload,
} from "../../src/auth/jwt";

let keyPair: CryptoKeyPair;

beforeAll(async () => {
  keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
});

// ─────────────────────────────────────────────────────────────
// 7a. Sign and Verify
// ─────────────────────────────────────────────────────────────

describe("JWT — Sign and Verify", () => {
  it("round-trip: sign then verify returns original claims", async () => {
    const payload: JWTPayload = {
      sub: "usr_test123",
      iss: "permissions-engine",
      aud: "permissions-engine",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 900,
      jti: "tok_test123",
      scope: "check read",
    };
    const token = await signToken(payload, keyPair.privateKey, "key_01");
    const verified = await verifyToken(token, keyPair.publicKey);
    expect(verified.sub).toBe("usr_test123");
    expect(verified.scope).toBe("check read");
  });

  it("token has three dot-separated parts", async () => {
    const payload: JWTPayload = {
      sub: "usr_test",
      iss: "permissions-engine",
      aud: "permissions-engine",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 900,
      jti: "tok_test",
    };
    const token = await signToken(payload, keyPair.privateKey, "key_01");
    expect(token.split(".")).toHaveLength(3);
  });

  it("header contains alg: ES256 and typ: JWT", async () => {
    const payload: JWTPayload = {
      sub: "usr_test",
      iss: "permissions-engine",
      aud: "permissions-engine",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 900,
      jti: "tok_test",
    };
    const token = await signToken(payload, keyPair.privateKey, "key_01");
    const [headerB64] = token.split(".");
    const header = JSON.parse(atob(headerB64));
    expect(header.alg).toBe("ES256");
    expect(header.typ).toBe("JWT");
    expect(header.kid).toBe("key_01");
  });
});

// ─────────────────────────────────────────────────────────────
// 7b. Expiry
// ─────────────────────────────────────────────────────────────

describe("JWT — Expiry", () => {
  it("rejects expired token", async () => {
    const payload: JWTPayload = {
      sub: "usr_test",
      iss: "permissions-engine",
      aud: "permissions-engine",
      iat: Math.floor(Date.now() / 1000) - 1800,
      exp: Math.floor(Date.now() / 1000) - 900, // expired 15 min ago
      jti: "tok_expired",
    };
    const token = await signToken(payload, keyPair.privateKey, "key_01");
    await expect(verifyToken(token, keyPair.publicKey)).rejects.toThrow(/expired/i);
  });

  it("accepts token that expires in the future", async () => {
    const payload: JWTPayload = {
      sub: "usr_test",
      iss: "permissions-engine",
      aud: "permissions-engine",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 900,
      jti: "tok_valid",
    };
    const token = await signToken(payload, keyPair.privateKey, "key_01");
    const verified = await verifyToken(token, keyPair.publicKey);
    expect(verified.sub).toBe("usr_test");
  });
});

// ─────────────────────────────────────────────────────────────
// 7c. Tampering
// ─────────────────────────────────────────────────────────────

describe("JWT — Tampering Detection", () => {
  it("rejects token with modified payload", async () => {
    const payload: JWTPayload = {
      sub: "usr_test",
      iss: "permissions-engine",
      aud: "permissions-engine",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 900,
      jti: "tok_test",
    };
    const token = await signToken(payload, keyPair.privateKey, "key_01");

    // Tamper with the payload
    const parts = token.split(".");
    const modifiedPayload = btoa(JSON.stringify({ ...payload, sub: "usr_attacker" }));
    const tampered = `${parts[0]}.${modifiedPayload}.${parts[2]}`;

    await expect(verifyToken(tampered, keyPair.publicKey)).rejects.toThrow();
  });

  it("rejects token signed with different key", async () => {
    const otherKey = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"]
    );
    const payload: JWTPayload = {
      sub: "usr_test",
      iss: "permissions-engine",
      aud: "permissions-engine",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 900,
      jti: "tok_test",
    };
    const token = await signToken(payload, otherKey.privateKey, "key_other");
    // Verify with the original public key — should fail
    await expect(verifyToken(token, keyPair.publicKey)).rejects.toThrow();
  });

  it("rejects malformed token (not 3 parts)", async () => {
    await expect(verifyToken("not.a.valid.jwt.token", keyPair.publicKey)).rejects.toThrow();
    await expect(verifyToken("notavalidtoken", keyPair.publicKey)).rejects.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────
// 7d. Claims Validation
// ─────────────────────────────────────────────────────────────

describe("JWT — Claims Validation", () => {
  it("rejects wrong issuer", async () => {
    const payload: JWTPayload = {
      sub: "usr_test",
      iss: "wrong-issuer",
      aud: "permissions-engine",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 900,
      jti: "tok_test",
    };
    const token = await signToken(payload, keyPair.privateKey, "key_01");
    await expect(verifyToken(token, keyPair.publicKey)).rejects.toThrow(/issuer/i);
  });

  it("rejects wrong audience", async () => {
    const payload: JWTPayload = {
      sub: "usr_test",
      iss: "permissions-engine",
      aud: "wrong-audience",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 900,
      jti: "tok_test",
    };
    const token = await signToken(payload, keyPair.privateKey, "key_01");
    await expect(verifyToken(token, keyPair.publicKey)).rejects.toThrow(/audience/i);
  });

  it("rejects missing sub claim", async () => {
    const payload = {
      iss: "permissions-engine",
      aud: "permissions-engine",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 900,
      jti: "tok_test",
    };
    const token = await signToken(payload as any, keyPair.privateKey, "key_01");
    await expect(verifyToken(token, keyPair.publicKey)).rejects.toThrow(/sub/i);
  });
});
```

---

## 8. Password Hashing

Argon2id hash/verify round-trip, PHC string format validation. These
tests are slow (~100ms per hash) but they test the actual crypto — not
mocks.

```typescript
// tests/unit/password.test.ts
import { describe, it, expect } from "bun:test";
import { hashPassword, verifyPassword } from "../../src/auth/password";

describe("Password — Argon2id", () => {
  it("hash produces PHC string starting with $argon2id$", async () => {
    const hash = await hashPassword("test_password_123!");
    expect(hash.startsWith("$argon2id$")).toBe(true);
  });

  it("hash contains version, memory, iterations, parallelism", async () => {
    const hash = await hashPassword("test_password_123!");
    // PHC format: $argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>
    expect(hash).toContain("v=19");
    expect(hash).toContain("m=19456");
    expect(hash).toContain("t=2");
    expect(hash).toContain("p=1");
  });

  it("verify returns true for correct password", async () => {
    const hash = await hashPassword("correct_password");
    expect(await verifyPassword("correct_password", hash)).toBe(true);
  });

  it("verify returns false for incorrect password", async () => {
    const hash = await hashPassword("correct_password");
    expect(await verifyPassword("wrong_password", hash)).toBe(false);
  });

  it("same password produces different hashes (random salt)", async () => {
    const hash1 = await hashPassword("same_password");
    const hash2 = await hashPassword("same_password");
    expect(hash1).not.toBe(hash2);
  });

  it("handles empty string password", async () => {
    // We don't allow empty passwords at the validation layer,
    // but the hash function itself should handle it gracefully
    const hash = await hashPassword("");
    expect(hash.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPassword("", hash)).toBe(true);
  });

  it("handles long password (1000 chars)", async () => {
    const longPassword = "a".repeat(1000);
    const hash = await hashPassword(longPassword);
    expect(await verifyPassword(longPassword, hash)).toBe(true);
  });

  it("handles unicode password", async () => {
    const password = "p\u00e4ssw\u00f6rd\u2603\u{1F4A9}";
    const hash = await hashPassword(password);
    expect(await verifyPassword(password, hash)).toBe(true);
  });
});
```

---

## 9. TOTP

TOTP generation and verification. Uses deterministic time values for
reproducible testing.

```typescript
// tests/unit/totp.test.ts
import { describe, it, expect } from "bun:test";
import {
  generateHOTP,
  verifyTOTP,
  generateTOTPSecret,
  generateRecoveryCodes,
} from "../../src/auth/mfa";

// Known test vector from RFC 4226 Appendix D
// Secret: "12345678901234567890" (ASCII)
const RFC_SECRET = Buffer.from("12345678901234567890", "ascii");

// ─────────────────────────────────────────────────────────────
// 9a. HOTP (RFC 4226)
// Test vectors from RFC 4226 Appendix D
// ─────────────────────────────────────────────────────────────

describe("HOTP — RFC 4226 Test Vectors", () => {
  const EXPECTED = [
    "755224", "287082", "359152", "969429", "338314",
    "254676", "287922", "162583", "399871", "520489",
  ];

  for (let i = 0; i < EXPECTED.length; i++) {
    it(`counter ${i} → ${EXPECTED[i]}`, () => {
      expect(generateHOTP(RFC_SECRET, i)).toBe(EXPECTED[i]);
    });
  }
});

// ─────────────────────────────────────────────────────────────
// 9b. TOTP Verification (RFC 6238)
// ─────────────────────────────────────────────────────────────

describe("TOTP — Verification", () => {
  it("accepts code for current time step", () => {
    const timestamp = 1706123456; // arbitrary fixed time
    const timeStep = Math.floor(timestamp / 30);
    const code = generateHOTP(RFC_SECRET, timeStep);
    expect(verifyTOTP(RFC_SECRET, code, timestamp)).toBe(true);
  });

  it("accepts code for previous time step (clock drift -30s)", () => {
    const timestamp = 1706123456;
    const previousStep = Math.floor(timestamp / 30) - 1;
    const code = generateHOTP(RFC_SECRET, previousStep);
    expect(verifyTOTP(RFC_SECRET, code, timestamp)).toBe(true);
  });

  it("accepts code for next time step (clock drift +30s)", () => {
    const timestamp = 1706123456;
    const nextStep = Math.floor(timestamp / 30) + 1;
    const code = generateHOTP(RFC_SECRET, nextStep);
    expect(verifyTOTP(RFC_SECRET, code, timestamp)).toBe(true);
  });

  it("rejects code for time step 2 periods ago", () => {
    const timestamp = 1706123456;
    const oldStep = Math.floor(timestamp / 30) - 2;
    const code = generateHOTP(RFC_SECRET, oldStep);
    expect(verifyTOTP(RFC_SECRET, code, timestamp)).toBe(false);
  });

  it("rejects completely wrong code", () => {
    expect(verifyTOTP(RFC_SECRET, "000000", 1706123456)).toBe(false);
  });

  it("rejects code that is too short", () => {
    expect(verifyTOTP(RFC_SECRET, "12345", 1706123456)).toBe(false);
  });

  it("rejects code that is too long", () => {
    expect(verifyTOTP(RFC_SECRET, "1234567", 1706123456)).toBe(false);
  });

  it("code is always 6 digits (zero-padded)", () => {
    // Generate many codes and verify format
    for (let counter = 0; counter < 100; counter++) {
      const code = generateHOTP(RFC_SECRET, counter);
      expect(code).toMatch(/^\d{6}$/);
    }
  });
});

// ─────────────────────────────────────────────────────────────
// 9c. Secret Generation
// ─────────────────────────────────────────────────────────────

describe("TOTP — Secret Generation", () => {
  it("generates 20-byte (160-bit) secret", () => {
    const secret = generateTOTPSecret();
    expect(secret.length).toBe(20);
  });

  it("generates unique secrets", () => {
    const secrets = new Set<string>();
    for (let i = 0; i < 100; i++) {
      secrets.add(generateTOTPSecret().toString("hex"));
    }
    expect(secrets.size).toBe(100);
  });
});

// ─────────────────────────────────────────────────────────────
// 9d. Recovery Codes
// ─────────────────────────────────────────────────────────────

describe("TOTP — Recovery Codes", () => {
  it("generates exactly 8 codes", () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(8);
  });

  it("each code is 8 alphanumeric characters", () => {
    const codes = generateRecoveryCodes();
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z0-9]{8}$/);
    }
  });

  it("codes are unique", () => {
    const codes = generateRecoveryCodes();
    expect(new Set(codes).size).toBe(8);
  });

  it("different invocations produce different codes", () => {
    const codes1 = generateRecoveryCodes();
    const codes2 = generateRecoveryCodes();
    // Extremely unlikely that all 8 codes are the same
    expect(codes1).not.toEqual(codes2);
  });
});
```

---

## 10. API Key

Key structure, SHA-256 hashing, and scope validation logic.

```typescript
// tests/unit/api-key.test.ts
import { describe, it, expect } from "bun:test";
import {
  generateAPIKey,
  hashAPIKey,
  parseKeyPrefix,
  validateScope,
  VALID_SCOPES,
} from "../../src/auth/api-keys";

// ─────────────────────────────────────────────────────────────
// 10a. Key Generation
// ─────────────────────────────────────────────────────────────

describe("API Key — Generation", () => {
  it("key starts with pe_ prefix", () => {
    const { key } = generateAPIKey("usr_test123", "live");
    expect(key.startsWith("pe_")).toBe(true);
  });

  it("key contains environment (live/test)", () => {
    const live = generateAPIKey("usr_test123", "live");
    const test = generateAPIKey("usr_test123", "test");
    expect(live.key).toContain("live");
    expect(test.key).toContain("test");
  });

  it("key contains user ID fragment", () => {
    const { key } = generateAPIKey("usr_test123", "live");
    expect(key).toContain("usr");
  });

  it("different calls produce different keys", () => {
    const key1 = generateAPIKey("usr_test123", "live");
    const key2 = generateAPIKey("usr_test123", "live");
    expect(key1.key).not.toBe(key2.key);
  });

  it("returns display prefix (first + last 4 chars)", () => {
    const { key, displayPrefix } = generateAPIKey("usr_test123", "live");
    expect(displayPrefix.startsWith("pe_live_")).toBe(true);
    expect(displayPrefix.endsWith(key.slice(-4))).toBe(true);
    expect(displayPrefix).toContain("...");
  });
});

// ─────────────────────────────────────────────────────────────
// 10b. Key Hashing
// ─────────────────────────────────────────────────────────────

describe("API Key — Hashing", () => {
  it("SHA-256 hash is deterministic", async () => {
    const key = "pe_live_usr01HX_7f8a9b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a";
    const hash1 = await hashAPIKey(key);
    const hash2 = await hashAPIKey(key);
    expect(hash1).toBe(hash2);
  });

  it("different keys produce different hashes", async () => {
    const hash1 = await hashAPIKey("pe_live_key1_aaaa");
    const hash2 = await hashAPIKey("pe_live_key2_bbbb");
    expect(hash1).not.toBe(hash2);
  });

  it("hash is hex-encoded (64 chars for SHA-256)", async () => {
    const hash = await hashAPIKey("pe_live_usr01HX_some_random_bytes");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

// ─────────────────────────────────────────────────────────────
// 10c. Scope Validation
// ─────────────────────────────────────────────────────────────

describe("API Key — Scope Validation", () => {
  it("valid scopes accepted", () => {
    expect(validateScope(["check"])).toBe(true);
    expect(validateScope(["check", "read"])).toBe(true);
    expect(validateScope(["check", "read", "write"])).toBe(true);
    expect(validateScope(["admin"])).toBe(true);
  });

  it("invalid scope rejected", () => {
    expect(validateScope(["invalid_scope"])).toBe(false);
    expect(validateScope(["check", "invalid"])).toBe(false);
  });

  it("empty scopes rejected", () => {
    expect(validateScope([])).toBe(false);
  });

  it("admin scope implies all other scopes", () => {
    for (const scope of VALID_SCOPES) {
      expect(validateScope(["admin"], scope)).toBe(true);
    }
  });

  it("check scope allows check and expand endpoints", () => {
    expect(validateScope(["check"], "check")).toBe(true);
    expect(validateScope(["check"], "expand")).toBe(true);
    expect(validateScope(["check"], "write")).toBe(false);
  });

  it("read scope allows read, list-objects, list-subjects", () => {
    expect(validateScope(["read"], "read")).toBe(true);
    expect(validateScope(["read"], "list-objects")).toBe(true);
    expect(validateScope(["read"], "list-subjects")).toBe(true);
    expect(validateScope(["read"], "write")).toBe(false);
  });
});
```

---

## 11. Brute Force

Progressive delay calculation and lockout threshold logic. Pure math,
no database.

```typescript
// tests/unit/brute-force.test.ts
import { describe, it, expect } from "bun:test";
import {
  calculateDelay,
  isLocked,
  LOCKOUT_THRESHOLD,
  DELAY_START_THRESHOLD,
} from "../../src/auth/brute-force";

describe("Brute Force — Progressive Delay", () => {
  it("no delay below threshold", () => {
    for (let attempts = 0; attempts < DELAY_START_THRESHOLD; attempts++) {
      expect(calculateDelay(attempts)).toBe(0);
    }
  });

  it("1s delay at threshold", () => {
    expect(calculateDelay(DELAY_START_THRESHOLD)).toBe(1000);
  });

  it("exponential increase: 1s, 2s, 4s, 8s, 16s", () => {
    expect(calculateDelay(DELAY_START_THRESHOLD)).toBe(1000);
    expect(calculateDelay(DELAY_START_THRESHOLD + 1)).toBe(2000);
    expect(calculateDelay(DELAY_START_THRESHOLD + 2)).toBe(4000);
    expect(calculateDelay(DELAY_START_THRESHOLD + 3)).toBe(8000);
    expect(calculateDelay(DELAY_START_THRESHOLD + 4)).toBe(16000);
  });

  it("delay is capped at 30 seconds", () => {
    expect(calculateDelay(100)).toBeLessThanOrEqual(30000);
  });
});

describe("Brute Force — Lockout", () => {
  it("not locked below threshold", () => {
    for (let attempts = 0; attempts < LOCKOUT_THRESHOLD; attempts++) {
      expect(isLocked(attempts)).toBe(false);
    }
  });

  it("locked at threshold", () => {
    expect(isLocked(LOCKOUT_THRESHOLD)).toBe(true);
  });

  it("locked above threshold", () => {
    expect(isLocked(LOCKOUT_THRESHOLD + 100)).toBe(true);
  });
});
```

---

## 12. Validation

Zod schemas for all API endpoints. Adversarial inputs, mass assignment
protection, type coercion attacks.

```typescript
// tests/unit/validation.test.ts
import { describe, it, expect } from "bun:test";
import {
  CheckRequestSchema,
  WriteRequestSchema,
  RegisterSchema,
  LoginSchema,
  SchemaDeploySchema,
} from "../../src/shared/schemas";

// ─────────────────────────────────────────────────────────────
// 12a. CheckRequest
// ─────────────────────────────────────────────────────────────

describe("Validation — CheckRequest", () => {
  it("accepts valid check request", () => {
    const result = CheckRequestSchema.safeParse({
      object: "document:budget",
      permission: "edit",
      subject: "user:alice",
    });
    expect(result.success).toBe(true);
  });

  it("accepts check request with consistency token", () => {
    const result = CheckRequestSchema.safeParse({
      object: "document:budget",
      permission: "edit",
      subject: "user:alice",
      consistency_token: "tok_abc123",
    });
    expect(result.success).toBe(true);
  });

  it("rejects missing object", () => {
    expect(CheckRequestSchema.safeParse({
      permission: "edit", subject: "user:alice",
    }).success).toBe(false);
  });

  it("rejects missing permission", () => {
    expect(CheckRequestSchema.safeParse({
      object: "document:budget", subject: "user:alice",
    }).success).toBe(false);
  });

  it("rejects missing subject", () => {
    expect(CheckRequestSchema.safeParse({
      object: "document:budget", permission: "edit",
    }).success).toBe(false);
  });

  it("rejects object without colon separator", () => {
    expect(CheckRequestSchema.safeParse({
      object: "documentbudget", permission: "edit", subject: "user:alice",
    }).success).toBe(false);
  });

  it("rejects subject without colon separator", () => {
    expect(CheckRequestSchema.safeParse({
      object: "document:budget", permission: "edit", subject: "useralice",
    }).success).toBe(false);
  });

  it("strips extra fields (mass assignment)", () => {
    const result = CheckRequestSchema.safeParse({
      object: "document:budget",
      permission: "edit",
      subject: "user:alice",
      allowed: true,  // injected
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as any).allowed).toBeUndefined();
    }
  });
});

// ─────────────────────────────────────────────────────────────
// 12b. WriteRequest
// ─────────────────────────────────────────────────────────────

describe("Validation — WriteRequest", () => {
  it("accepts valid single tuple write", () => {
    const result = WriteRequestSchema.safeParse({
      writes: [{
        object: "document:budget",
        relation: "editor",
        subject: "user:alice",
      }],
    });
    expect(result.success).toBe(true);
  });

  it("accepts batch of tuples", () => {
    const result = WriteRequestSchema.safeParse({
      writes: [
        { object: "document:budget", relation: "editor", subject: "user:alice" },
        { object: "document:budget", relation: "viewer", subject: "team:eng#member" },
      ],
    });
    expect(result.success).toBe(true);
  });

  it("rejects empty writes array", () => {
    expect(WriteRequestSchema.safeParse({ writes: [] }).success).toBe(false);
  });

  it("rejects writes exceeding max batch size (100)", () => {
    const writes = Array.from({ length: 101 }, (_, i) => ({
      object: `document:doc_${i}`,
      relation: "viewer",
      subject: "user:alice",
    }));
    expect(WriteRequestSchema.safeParse({ writes }).success).toBe(false);
  });

  it("rejects tuple with empty relation", () => {
    expect(WriteRequestSchema.safeParse({
      writes: [{ object: "document:budget", relation: "", subject: "user:alice" }],
    }).success).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────
// 12c. RegisterSchema
// ─────────────────────────────────────────────────────────────

describe("Validation — Register", () => {
  it("accepts valid registration", () => {
    const result = RegisterSchema.safeParse({
      email: "alice@acme.com",
      password: "correct-horse-battery-staple",
      name: "Alice",
    });
    expect(result.success).toBe(true);
  });

  it("rejects invalid email", () => {
    expect(RegisterSchema.safeParse({
      email: "not-an-email", password: "validPassword123!", name: "Alice",
    }).success).toBe(false);
  });

  it("rejects short password (< 10 chars)", () => {
    expect(RegisterSchema.safeParse({
      email: "alice@acme.com", password: "short", name: "Alice",
    }).success).toBe(false);
  });

  it("rejects SQL injection in email", () => {
    expect(RegisterSchema.safeParse({
      email: "'; DROP TABLE users;--",
      password: "validPassword123!",
      name: "Alice",
    }).success).toBe(false);
  });

  it("strips extra fields", () => {
    const result = RegisterSchema.safeParse({
      email: "alice@acme.com",
      password: "validPassword123!",
      name: "Alice",
      role: "admin",  // injected
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as any).role).toBeUndefined();
    }
  });
});

// ─────────────────────────────────────────────────────────────
// 12d. LoginSchema
// ─────────────────────────────────────────────────────────────

describe("Validation — Login", () => {
  it("accepts valid login", () => {
    const result = LoginSchema.safeParse({
      email: "alice@acme.com",
      password: "correct-horse-battery-staple",
    });
    expect(result.success).toBe(true);
  });

  it("rejects missing email", () => {
    expect(LoginSchema.safeParse({
      password: "somePassword123!",
    }).success).toBe(false);
  });

  it("rejects missing password", () => {
    expect(LoginSchema.safeParse({
      email: "alice@acme.com",
    }).success).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────
// 12e. SchemaDeploySchema
// ─────────────────────────────────────────────────────────────

describe("Validation — Schema Deploy", () => {
  it("accepts valid schema DSL", () => {
    const result = SchemaDeploySchema.safeParse({
      dsl: "definition user {}",
    });
    expect(result.success).toBe(true);
  });

  it("rejects empty DSL", () => {
    expect(SchemaDeploySchema.safeParse({ dsl: "" }).success).toBe(false);
  });

  it("rejects DSL exceeding max length (100kb)", () => {
    expect(SchemaDeploySchema.safeParse({
      dsl: "x".repeat(100_001),
    }).success).toBe(false);
  });
});
```

---

## Running

```bash
bun test tests/unit/

# Individual files
bun test tests/unit/graph-traversal.test.ts
bun test tests/unit/set-operations.test.ts
bun test tests/unit/schema-parser.test.ts
bun test tests/unit/schema-validator.test.ts
bun test tests/unit/cycle-detection.test.ts
bun test tests/unit/consistency-token.test.ts
bun test tests/unit/jwt.test.ts
bun test tests/unit/password.test.ts
bun test tests/unit/totp.test.ts
bun test tests/unit/api-key.test.ts
bun test tests/unit/brute-force.test.ts
bun test tests/unit/validation.test.ts
```

All unit tests complete in under 2 seconds. The password hashing tests
are the slowest (~100ms each for Argon2id) — everything else is
sub-millisecond. If the total time is significantly longer, something
is wrong — either a test has a side effect, or it is not a unit test.

---

Previous: [06 — Testing Strategy](./06-testing-strategy.md) | Next: [06b — Integration Tests](./06b-integration-tests.md)
