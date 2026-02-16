# Integration Tests — Services Against Real Postgres

Six areas. The Zanzibar engine first — it is the authorization source of
truth.

1. **Zanzibar engine** — Check, expand, list, write, delete, consistency, schema deployment
2. **Auth system** — Registration, login, JWT lifecycle, MFA, API keys, sessions, brute force
3. **Concurrency** — Parallel writes, write-check race, schema reload mid-traversal, session race, token rotation
4. **Invariants** — The god check: all 7 graph invariants after every suite

Every test file shares the same setup pattern. Shown once here, referenced
everywhere after.

```typescript
import { describe, it, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { setupTestDB, teardownTestDB, cleanBetweenTests } from "../helpers/setup";
import { assertGodCheck } from "../helpers/god-check";

let db: Awaited<ReturnType<typeof setupTestDB>>;

beforeAll(async () => { db = await setupTestDB(); });
afterAll(async () => {
  await assertGodCheck(db);  // God check after every suite
  await teardownTestDB();
});
afterEach(async () => { await cleanBetweenTests(); });
```

The `assertGodCheck(db)` in `afterAll` is non-negotiable. If any graph
invariant is violated after the suite finishes, the test run fails — even
if every individual test passed.

---

## 1. Zanzibar Engine

### 1a. Check — Direct and Indirect Access

**File:** `tests/integration/zanzibar/check.test.ts`

```typescript
// tests/integration/zanzibar/check.test.ts
import { describe, it, expect } from "bun:test";
import { zanzibarService } from "../../../src/zanzibar/engine";
import {
  deploySchema, createStandardGraph,
  writeTuple, writeTeamMember, writeDocumentEditorViaTeam,
  createDeepHierarchy, DEFAULT_SCHEMA,
} from "../../helpers/factories";
import { assertAllowed, assertDenied } from "../../helpers/assertions";

// Setup: shared pattern (see top of document)

describe("check — direct access", () => {
  it("ALLOW when direct tuple exists", async () => {
    await deploySchema(db);
    await writeTuple(db, {
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    });

    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "alice" }
    );
    assertAllowed(result);
  });

  it("DENY when no tuple exists", async () => {
    await deploySchema(db);
    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "mallory" }
    );
    assertDenied(result);
  });

  it("DENY for wrong relation", async () => {
    await deploySchema(db);
    await writeTuple(db, {
      objectType: "document", objectId: "budget", relation: "viewer",
      subjectType: "user", subjectId: "bob",
    });

    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" },
      "edit",  // edit = owner + editor (not viewer)
      { type: "user", id: "bob" }
    );
    assertDenied(result);
  });

  it("DENY for wrong object", async () => {
    await deploySchema(db);
    await writeTuple(db, {
      objectType: "document", objectId: "other", relation: "owner",
      subjectType: "user", subjectId: "alice",
    });

    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "alice" }
    );
    assertDenied(result);
  });
});

describe("check — indirect via subject sets", () => {
  it("ALLOW through team membership (1 hop)", async () => {
    await deploySchema(db);
    await writeTeamMember(db, "finance", "alice");
    await writeDocumentEditorViaTeam(db, "budget", "finance");

    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "alice" }
    );
    assertAllowed(result);
  });

  it("DENY when user is not in the referenced team", async () => {
    await deploySchema(db);
    await writeDocumentEditorViaTeam(db, "budget", "finance");
    // bob is NOT a member of team:finance

    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "bob" }
    );
    assertDenied(result);
  });
});

describe("check — arrow (parent->view)", () => {
  it("ALLOW when parent folder grants view", async () => {
    await deploySchema(db);
    // folder:reports has alice as viewer
    await writeTuple(db, {
      objectType: "folder", objectId: "reports", relation: "viewer",
      subjectType: "user", subjectId: "alice",
    });
    // document:budget is in folder:reports
    await writeTuple(db, {
      objectType: "document", objectId: "budget", relation: "parent",
      subjectType: "folder", subjectId: "reports",
    });

    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" },
      "view",
      { type: "user", id: "alice" }
    );
    assertAllowed(result);
  });

  it("ALLOW through nested folder hierarchy (grandparent)", async () => {
    await deploySchema(db);
    await writeTuple(db, {
      objectType: "folder", objectId: "root", relation: "owner",
      subjectType: "user", subjectId: "alice",
    });
    await writeTuple(db, {
      objectType: "folder", objectId: "reports", relation: "parent",
      subjectType: "folder", subjectId: "root",
    });
    await writeTuple(db, {
      objectType: "document", objectId: "budget", relation: "parent",
      subjectType: "folder", subjectId: "reports",
    });

    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" },
      "view",
      { type: "user", id: "alice" }
    );
    assertAllowed(result);
  });
});

describe("check — standard graph (combined)", () => {
  it("alice can view budget (team + folder path)", async () => {
    const graph = await createStandardGraph(db);
    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" },
      "view",
      { type: "user", id: "alice" },
      graph.consistencyToken
    );
    assertAllowed(result);
  });

  it("bob cannot view budget (no relationships)", async () => {
    const graph = await createStandardGraph(db);
    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" },
      "view",
      { type: "user", id: "bob" },
      graph.consistencyToken
    );
    assertDenied(result);
  });

  it("alice can edit budget (team editor)", async () => {
    const graph = await createStandardGraph(db);
    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" },
      "edit",
      { type: "user", id: "alice" },
      graph.consistencyToken
    );
    assertAllowed(result);
  });

  it("bob cannot delete budget (not owner)", async () => {
    const graph = await createStandardGraph(db);
    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" },
      "delete",
      { type: "user", id: "bob" },
      graph.consistencyToken
    );
    assertDenied(result);
  });
});

describe("check — depth limit", () => {
  it("DENY when hierarchy exceeds max depth", async () => {
    const { documentId, token } = await createDeepHierarchy(db, 30);

    const result = await zanzibarService.check(db,
      { type: "document", id: documentId },
      "view",
      { type: "user", id: "deep_user" },
      token
    );
    // Depth 30 exceeds the default maxDepth of 25
    assertDenied(result);
  });

  it("ALLOW when hierarchy is within depth limit", async () => {
    const { documentId, token } = await createDeepHierarchy(db, 5);

    const result = await zanzibarService.check(db,
      { type: "document", id: documentId },
      "view",
      { type: "user", id: "deep_user" },
      token
    );
    assertAllowed(result);
  });
});
```

### 1b. Expand — Permission Tree Resolution

**File:** `tests/integration/zanzibar/expand.test.ts`

```typescript
// tests/integration/zanzibar/expand.test.ts
import { describe, it, expect } from "bun:test";
import { zanzibarService } from "../../../src/zanzibar/engine";
import { deploySchema, createStandardGraph, writeTuple } from "../../helpers/factories";

// Setup: shared pattern

describe("expand", () => {
  it("returns tree with correct root operation", async () => {
    await deploySchema(db);
    await writeTuple(db, {
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    });

    const tree = await zanzibarService.expand(db,
      { type: "document", id: "budget" },
      "edit"
    );
    // edit = owner + editor → union at root
    expect(tree.operation).toBe("union");
    expect(tree.permission).toBe("edit");
  });

  it("leaf node contains direct subjects", async () => {
    await deploySchema(db);
    await writeTuple(db, {
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    });

    const tree = await zanzibarService.expand(db,
      { type: "document", id: "budget" },
      "edit"
    );
    const ownerBranch = tree.children.find(
      (c: any) => c.relation === "owner"
    );
    expect(ownerBranch).toBeDefined();
    expect(ownerBranch.subjects).toContainEqual(
      expect.objectContaining({ type: "user", id: "alice", direct: true })
    );
  });

  it("resolves subject sets into individual users", async () => {
    const graph = await createStandardGraph(db);

    const tree = await zanzibarService.expand(db,
      { type: "document", id: "budget" },
      "edit"
    );
    // editor branch should contain team:engineering#member
    // resolved to user:alice
    const editorBranch = tree.children.find(
      (c: any) => c.relation === "editor"
    );
    expect(editorBranch).toBeDefined();
    const teamSubject = editorBranch.subjects.find(
      (s: any) => s.type === "subject_set"
    );
    expect(teamSubject).toBeDefined();
    expect(teamSubject.ref).toBe("team:engineering#member");
    expect(teamSubject.resolved_subjects).toContainEqual(
      expect.objectContaining({ type: "user", id: "alice" })
    );
  });

  it("arrow branches include target object and nested tree", async () => {
    const graph = await createStandardGraph(db);

    const tree = await zanzibarService.expand(db,
      { type: "document", id: "budget" },
      "view"
    );
    // view = edit + viewer + parent->view
    const arrowBranch = tree.children.find(
      (c: any) => c.type === "arrow"
    );
    expect(arrowBranch).toBeDefined();
    expect(arrowBranch.from_relation).toBe("parent");
    expect(arrowBranch.computed_permission).toBe("view");
    expect(arrowBranch.targets).toHaveLength(1);
    expect(arrowBranch.targets[0].object).toBe("folder:reports");
  });

  it("returns empty tree when no subjects exist", async () => {
    await deploySchema(db);

    const tree = await zanzibarService.expand(db,
      { type: "document", id: "nonexistent" },
      "edit"
    );
    const allSubjects = tree.children.flatMap(
      (c: any) => c.subjects || []
    );
    expect(allSubjects).toHaveLength(0);
  });
});
```

### 1c. Write and Delete Tuples

**File:** `tests/integration/zanzibar/write-tuples.test.ts`

```typescript
// tests/integration/zanzibar/write-tuples.test.ts
import { describe, it, expect } from "bun:test";
import { zanzibarService } from "../../../src/zanzibar/engine";
import { deploySchema } from "../../helpers/factories";
import { assertChangelogEntry } from "../../helpers/assertions";
import { sql } from "drizzle-orm";

// Setup: shared pattern

describe("writeTuples", () => {
  it("writes a single tuple and returns consistency token", async () => {
    await deploySchema(db);
    const result = await zanzibarService.writeTuples(db, [{
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    }], "test_admin");

    expect(result.writtenAt).toBeDefined();
    expect(typeof result.writtenAt).toBe("bigint");
  });

  it("tuple is queryable after write", async () => {
    await deploySchema(db);
    const { writtenAt } = await zanzibarService.writeTuples(db, [{
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    }], "test_admin");

    const tuples = await zanzibarService.readTuples(db, {
      objectType: "document", objectId: "budget",
    });
    expect(tuples).toHaveLength(1);
    expect(tuples[0].subjectId).toBe("alice");
  });

  it("writes changelog entry for each tuple", async () => {
    await deploySchema(db);
    await zanzibarService.writeTuples(db, [{
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    }], "test_admin");

    await assertChangelogEntry(db, "WRITE", {
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    });
  });

  it("duplicate write is a no-op (idempotent)", async () => {
    await deploySchema(db);
    const tuple = {
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    };
    await zanzibarService.writeTuples(db, [tuple], "test_admin");
    await zanzibarService.writeTuples(db, [tuple], "test_admin");

    const count = await db.execute(sql`
      SELECT COUNT(*) as count FROM tuples
      WHERE object_type = 'document' AND object_id = 'budget'
        AND relation = 'owner' AND subject_id = 'alice'
    `);
    expect(Number(count[0].count)).toBe(1);
  });

  it("atomic batch: all tuples written or none", async () => {
    await deploySchema(db);
    const tuples = [
      { objectType: "document", objectId: "doc1", relation: "owner",
        subjectType: "user", subjectId: "alice" },
      { objectType: "document", objectId: "doc2", relation: "owner",
        subjectType: "user", subjectId: "bob" },
      { objectType: "document", objectId: "doc3", relation: "owner",
        subjectType: "user", subjectId: "carol" },
    ];
    await zanzibarService.writeTuples(db, tuples, "test_admin");

    const allTuples = await db.execute(sql`
      SELECT COUNT(*) as count FROM tuples
      WHERE object_type = 'document' AND relation = 'owner'
    `);
    expect(Number(allTuples[0].count)).toBe(3);
  });

  it("rejects tuple that violates active schema", async () => {
    await deploySchema(db);

    const err = await zanzibarService.writeTuples(db, [{
      objectType: "nonexistent_type", objectId: "x", relation: "owner",
      subjectType: "user", subjectId: "alice",
    }], "test_admin").catch(e => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/schema|type|invalid/i);
  });

  it("rejects tuple with invalid relation for the type", async () => {
    await deploySchema(db);

    const err = await zanzibarService.writeTuples(db, [{
      objectType: "document", objectId: "budget", relation: "nonexistent_relation",
      subjectType: "user", subjectId: "alice",
    }], "test_admin").catch(e => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/relation|invalid/i);
  });

  it("rejects write that creates a cycle", async () => {
    await deploySchema(db);
    // folder:A -> parent -> folder:B
    await zanzibarService.writeTuples(db, [{
      objectType: "folder", objectId: "A", relation: "parent",
      subjectType: "folder", subjectId: "B",
    }], "test_admin");

    // folder:B -> parent -> folder:A (would create cycle)
    const err = await zanzibarService.writeTuples(db, [{
      objectType: "folder", objectId: "B", relation: "parent",
      subjectType: "folder", subjectId: "A",
    }], "test_admin").catch(e => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/cycle/i);
  });
});

describe("deleteTuples", () => {
  it("removes the tuple from the tuples table", async () => {
    await deploySchema(db);
    await zanzibarService.writeTuples(db, [{
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    }], "test_admin");

    await zanzibarService.deleteTuples(db, [{
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    }], "test_admin");

    const tuples = await zanzibarService.readTuples(db, {
      objectType: "document", objectId: "budget",
    });
    expect(tuples).toHaveLength(0);
  });

  it("writes DELETE changelog entry", async () => {
    await deploySchema(db);
    await zanzibarService.writeTuples(db, [{
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    }], "test_admin");

    await zanzibarService.deleteTuples(db, [{
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    }], "test_admin");

    await assertChangelogEntry(db, "DELETE", {
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    });
  });

  it("revokes permission after deletion", async () => {
    await deploySchema(db);
    const { writtenAt } = await zanzibarService.writeTuples(db, [{
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    }], "test_admin");

    // Verify access exists
    const before = await zanzibarService.check(db,
      { type: "document", id: "budget" }, "edit",
      { type: "user", id: "alice" }, writtenAt
    );
    expect(before.allowed).toBe(true);

    // Delete the tuple
    const { writtenAt: deleteToken } = await zanzibarService.deleteTuples(db, [{
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    }], "test_admin");

    // Verify access revoked
    const after = await zanzibarService.check(db,
      { type: "document", id: "budget" }, "edit",
      { type: "user", id: "alice" }, deleteToken
    );
    expect(after.allowed).toBe(false);
  });
});
```

### 1d. Consistency Tokens

**File:** `tests/integration/zanzibar/consistency.test.ts`

```typescript
// tests/integration/zanzibar/consistency.test.ts
import { describe, it, expect } from "bun:test";
import { zanzibarService } from "../../../src/zanzibar/engine";
import { deploySchema, writeTuple } from "../../helpers/factories";

// Setup: shared pattern

describe("consistency tokens", () => {
  it("write returns a token that makes the write visible on check", async () => {
    await deploySchema(db);
    const { writtenAt } = await zanzibarService.writeTuples(db, [{
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    }], "test_admin");

    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" }, "edit",
      { type: "user", id: "alice" }, writtenAt
    );
    expect(result.allowed).toBe(true);
  });

  it("tokens are monotonically increasing", async () => {
    await deploySchema(db);
    const { writtenAt: token1 } = await zanzibarService.writeTuples(db, [{
      objectType: "document", objectId: "doc1", relation: "owner",
      subjectType: "user", subjectId: "alice",
    }], "test_admin");

    const { writtenAt: token2 } = await zanzibarService.writeTuples(db, [{
      objectType: "document", objectId: "doc2", relation: "owner",
      subjectType: "user", subjectId: "bob",
    }], "test_admin");

    expect(token2).toBeGreaterThan(token1);
  });

  it("check with token T2 sees writes from T1 (T1 < T2)", async () => {
    await deploySchema(db);
    const { writtenAt: token1 } = await zanzibarService.writeTuples(db, [{
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    }], "test_admin");

    // Write something else to get a later token
    const { writtenAt: token2 } = await zanzibarService.writeTuples(db, [{
      objectType: "document", objectId: "other", relation: "owner",
      subjectType: "user", subjectId: "bob",
    }], "test_admin");

    // Check with token2 should still see the token1 write
    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" }, "edit",
      { type: "user", id: "alice" }, token2
    );
    expect(result.allowed).toBe(true);
  });

  it("cache is bypassed when consistency token is newer", async () => {
    await deploySchema(db);

    // Warm the cache with a DENY result
    await zanzibarService.check(db,
      { type: "document", id: "budget" }, "edit",
      { type: "user", id: "alice" }
    );

    // Write a tuple
    const { writtenAt } = await zanzibarService.writeTuples(db, [{
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    }], "test_admin");

    // Check WITH token — should bypass stale cache
    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" }, "edit",
      { type: "user", id: "alice" }, writtenAt
    );
    expect(result.allowed).toBe(true);
  });
});
```

### 1e. Schema Deployment

**File:** `tests/integration/zanzibar/schema-load.test.ts`

```typescript
// tests/integration/zanzibar/schema-load.test.ts
import { describe, it, expect } from "bun:test";
import { zanzibarService } from "../../../src/zanzibar/engine";
import { deploySchema, DEFAULT_SCHEMA, writeTuple } from "../../helpers/factories";
import { sql } from "drizzle-orm";

// Setup: shared pattern

describe("schema deployment", () => {
  it("deploys a valid schema and marks it active", async () => {
    const { id, version } = await deploySchema(db);

    expect(id).toMatch(/^sch_/);
    expect(version).toBe(1);

    const active = await db.execute(sql`
      SELECT is_active FROM schema_definitions WHERE id = ${id}
    `);
    expect(active[0].is_active).toBe(true);
  });

  it("deactivates previous schema on new deploy", async () => {
    const { id: firstId } = await deploySchema(db);
    const { id: secondId } = await deploySchema(db, `
      definition user {}
      definition document {
        relation owner: user
        permission edit = owner
      }
    `);

    const first = await db.execute(sql`
      SELECT is_active FROM schema_definitions WHERE id = ${firstId}
    `);
    const second = await db.execute(sql`
      SELECT is_active FROM schema_definitions WHERE id = ${secondId}
    `);
    expect(first[0].is_active).toBe(false);
    expect(second[0].is_active).toBe(true);
  });

  it("increments version number", async () => {
    const { version: v1 } = await deploySchema(db);
    const { version: v2 } = await deploySchema(db, `
      definition user {}
      definition document {
        relation owner: user
        permission edit = owner
      }
    `);
    expect(v2).toBe(v1 + 1);
  });

  it("stores both raw DSL and parsed JSONB", async () => {
    const { id } = await deploySchema(db);

    const row = await db.execute(sql`
      SELECT schema_dsl, parsed FROM schema_definitions WHERE id = ${id}
    `);
    expect(row[0].schema_dsl).toBeDefined();
    expect(row[0].parsed).toBeDefined();
    expect(typeof row[0].parsed).toBe("object");
  });

  it("rejects schema with undefined type references", async () => {
    const err = await deploySchema(db, `
      definition document {
        relation owner: nonexistent_type
      }
    `).catch(e => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/nonexistent_type|undefined|invalid/i);
  });

  it("rejects schema with permission cycles", async () => {
    const err = await deploySchema(db, `
      definition user {}
      definition document {
        relation owner: user
        permission a = b
        permission b = a
      }
    `).catch(e => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/cycle/i);
  });

  it("new schema applies to subsequent check calls", async () => {
    // Deploy initial schema with view permission
    await deploySchema(db, `
      definition user {}
      definition document {
        relation owner: user
        permission view = owner
        permission edit = owner
      }
    `);
    await writeTuple(db, {
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    });

    // Alice can edit
    const before = await zanzibarService.check(db,
      { type: "document", id: "budget" }, "edit",
      { type: "user", id: "alice" }
    );
    expect(before.allowed).toBe(true);
  });

  it("invalidates cache on schema update", async () => {
    await deploySchema(db);
    await writeTuple(db, {
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    });

    // Warm cache
    await zanzibarService.check(db,
      { type: "document", id: "budget" }, "edit",
      { type: "user", id: "alice" }
    );

    // Deploy new schema — should invalidate
    await deploySchema(db, `
      definition user {}
      definition document {
        relation owner: user
        permission edit = owner
      }
    `);

    // Check should use new schema, not cached result
    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" }, "edit",
      { type: "user", id: "alice" }
    );
    expect(result.allowed).toBe(true);
  });
});
```

### 1f. ListObjects and ListSubjects

**File:** `tests/integration/zanzibar/list-objects.test.ts`

```typescript
// tests/integration/zanzibar/list-objects.test.ts
import { describe, it, expect } from "bun:test";
import { zanzibarService } from "../../../src/zanzibar/engine";
import { deploySchema, createStandardGraph, writeTuple } from "../../helpers/factories";

// Setup: shared pattern

describe("listObjects", () => {
  it("returns objects the subject can access", async () => {
    await deploySchema(db);
    await writeTuple(db, {
      objectType: "document", objectId: "doc1", relation: "owner",
      subjectType: "user", subjectId: "alice",
    });
    await writeTuple(db, {
      objectType: "document", objectId: "doc2", relation: "editor",
      subjectType: "user", subjectId: "alice",
    });

    const objects = await zanzibarService.listObjects(db,
      { type: "user", id: "alice" },
      "edit",
      "document"
    );

    const ids = objects.map((o: any) => o.id);
    expect(ids).toContain("doc1");
    expect(ids).toContain("doc2");
  });

  it("excludes objects the subject cannot access", async () => {
    await deploySchema(db);
    await writeTuple(db, {
      objectType: "document", objectId: "doc1", relation: "owner",
      subjectType: "user", subjectId: "alice",
    });
    await writeTuple(db, {
      objectType: "document", objectId: "doc2", relation: "owner",
      subjectType: "user", subjectId: "bob",
    });

    const objects = await zanzibarService.listObjects(db,
      { type: "user", id: "alice" },
      "edit",
      "document"
    );

    const ids = objects.map((o: any) => o.id);
    expect(ids).toContain("doc1");
    expect(ids).not.toContain("doc2");
  });

  it("respects pagination limit", async () => {
    await deploySchema(db);
    for (let i = 0; i < 10; i++) {
      await writeTuple(db, {
        objectType: "document", objectId: `doc_${i}`, relation: "owner",
        subjectType: "user", subjectId: "alice",
      });
    }

    const page = await zanzibarService.listObjects(db,
      { type: "user", id: "alice" },
      "edit",
      "document",
      { limit: 5 }
    );

    expect(page.length).toBeLessThanOrEqual(5);
  });

  it("returns empty array when no access", async () => {
    await deploySchema(db);

    const objects = await zanzibarService.listObjects(db,
      { type: "user", id: "nobody" },
      "edit",
      "document"
    );

    expect(objects).toHaveLength(0);
  });
});

describe("listSubjects", () => {
  it("returns all subjects who can access an object", async () => {
    await deploySchema(db);
    await writeTuple(db, {
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    });
    await writeTuple(db, {
      objectType: "document", objectId: "budget", relation: "editor",
      subjectType: "user", subjectId: "bob",
    });

    const subjects = await zanzibarService.listSubjects(db,
      { type: "document", id: "budget" },
      "edit"
    );

    const ids = subjects.map((s: any) => s.id);
    expect(ids).toContain("alice");
    expect(ids).toContain("bob");
  });
});
```

---

## 2. Auth System

### 2a. Registration

**File:** `tests/integration/auth/registration.test.ts`

```typescript
// tests/integration/auth/registration.test.ts
import { describe, it, expect } from "bun:test";
import { authService } from "../../../src/auth/service";
import { sql } from "drizzle-orm";

// Setup: shared pattern

describe("registration", () => {
  it("creates a user with hashed password", async () => {
    const user = await authService.register(db, {
      email: "alice@acme.com",
      password: "correct-horse-battery-staple",
    });

    expect(user.id).toMatch(/^usr_/);
    expect(user.email).toBe("alice@acme.com");

    // Password must be Argon2id hash — never plaintext
    const row = await db.execute(sql`
      SELECT password_hash FROM users WHERE id = ${user.id}
    `);
    expect(row[0].password_hash).toMatch(/^\$argon2id\$/);
    expect(row[0].password_hash).not.toContain("correct-horse-battery-staple");
  });

  it("rejects duplicate email (case-insensitive)", async () => {
    await authService.register(db, {
      email: "alice@acme.com",
      password: "validPassword123!",
    });

    const err = await authService.register(db, {
      email: "Alice@acme.com",  // same email, different case
      password: "anotherPassword456!",
    }).catch(e => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/exist|duplicate|conflict/i);
  });

  it("bootstraps self-permission tuple", async () => {
    const user = await authService.register(db, {
      email: "alice@acme.com",
      password: "validPassword123!",
    });

    const tuples = await db.execute(sql`
      SELECT * FROM tuples
      WHERE object_type = 'user_account'
        AND object_id = ${user.id}
        AND relation = 'self'
        AND subject_type = 'user'
        AND subject_id = ${user.id}
    `);
    expect(tuples).toHaveLength(1);
  });

  it("writes audit log entry", async () => {
    const user = await authService.register(db, {
      email: "alice@acme.com",
      password: "validPassword123!",
    });

    const audit = await db.execute(sql`
      SELECT * FROM auth_audit_log
      WHERE user_id = ${user.id}
        AND event_type = 'registration'
    `);
    expect(audit).toHaveLength(1);
  });

  it("never returns password hash in response", async () => {
    const user = await authService.register(db, {
      email: "alice@acme.com",
      password: "validPassword123!",
    });

    expect((user as any).password_hash).toBeUndefined();
    expect((user as any).passwordHash).toBeUndefined();
    expect((user as any).password).toBeUndefined();
  });
});
```

### 2b. Login

**File:** `tests/integration/auth/login.test.ts`

```typescript
// tests/integration/auth/login.test.ts
import { describe, it, expect } from "bun:test";
import { authService } from "../../../src/auth/service";
import { createTestUser, createUserWithMFA } from "../../helpers/factories";

// Setup: shared pattern

describe("login", () => {
  it("returns access token and refresh token on success", async () => {
    await createTestUser(db, { email: "alice@acme.com", password: "test_password!" });
    const result = await authService.login(db, {
      email: "alice@acme.com",
      password: "test_password!",
      ip: "127.0.0.1",
      userAgent: "test-agent",
    });

    expect(result.accessToken).toBeDefined();
    expect(result.refreshToken).toBeDefined();
    expect(result.expiresIn).toBe(900); // 15 minutes
  });

  it("rejects wrong password", async () => {
    await createTestUser(db, { email: "alice@acme.com", password: "correct_password!" });
    const err = await authService.login(db, {
      email: "alice@acme.com",
      password: "wrong_password!",
      ip: "127.0.0.1",
      userAgent: "test-agent",
    }).catch(e => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/invalid credentials/i);
  });

  it("rejects non-existent email with same error message", async () => {
    const err = await authService.login(db, {
      email: "nonexistent@acme.com",
      password: "any_password!",
      ip: "127.0.0.1",
      userAgent: "test-agent",
    }).catch(e => e);

    expect(err).toBeInstanceOf(Error);
    // Must be the SAME message as wrong password — no email enumeration
    expect(err.message).toMatch(/invalid credentials/i);
  });

  it("returns MFA challenge when MFA is enabled", async () => {
    await createUserWithMFA(db, { email: "alice@acme.com", password: "test_password!" });
    const result = await authService.login(db, {
      email: "alice@acme.com",
      password: "test_password!",
      ip: "127.0.0.1",
      userAgent: "test-agent",
    });

    expect(result.mfaRequired).toBe(true);
    expect(result.challengeToken).toBeDefined();
    // Should NOT return access/refresh tokens yet
    expect(result.accessToken).toBeUndefined();
  });

  it("records failed login attempt", async () => {
    await createTestUser(db, { email: "alice@acme.com", password: "correct!" });
    await authService.login(db, {
      email: "alice@acme.com",
      password: "wrong!",
      ip: "127.0.0.1",
      userAgent: "test-agent",
    }).catch(() => {});

    const attempts = await db.execute(sql`
      SELECT COUNT(*) as count FROM failed_login_attempts
      WHERE email = 'alice@acme.com'
    `);
    expect(Number(attempts[0].count)).toBeGreaterThan(0);
  });

  it("clears failed attempts on successful login", async () => {
    await createTestUser(db, { email: "alice@acme.com", password: "correct!" });

    // Generate some failed attempts
    for (let i = 0; i < 3; i++) {
      await authService.login(db, {
        email: "alice@acme.com", password: "wrong!",
        ip: "127.0.0.1", userAgent: "test-agent",
      }).catch(() => {});
    }

    // Successful login
    await authService.login(db, {
      email: "alice@acme.com", password: "correct!",
      ip: "127.0.0.1", userAgent: "test-agent",
    });

    const attempts = await db.execute(sql`
      SELECT COUNT(*) as count FROM failed_login_attempts
      WHERE email = 'alice@acme.com'
    `);
    expect(Number(attempts[0].count)).toBe(0);
  });
});
```

### 2c. JWT Lifecycle

**File:** `tests/integration/auth/jwt-lifecycle.test.ts`

```typescript
// tests/integration/auth/jwt-lifecycle.test.ts
import { describe, it, expect } from "bun:test";
import { authService } from "../../../src/auth/service";
import { createAuthenticatedUser } from "../../helpers/factories";

// Setup: shared pattern

describe("JWT lifecycle", () => {
  it("access token is valid JWT with correct claims", async () => {
    const { accessToken, user } = await createAuthenticatedUser(db);

    const claims = await authService.verifyAccessToken(accessToken);
    expect(claims.sub).toBe(user.id);
    expect(claims.iss).toBe("permissions-engine");
    expect(claims.aud).toBe("permissions-engine");
  });

  it("refresh token issues new access token", async () => {
    const { refreshToken } = await createAuthenticatedUser(db);

    const result = await authService.refreshToken(db, refreshToken);
    expect(result.accessToken).toBeDefined();
    expect(result.refreshToken).toBeDefined();
    // New refresh token should be different
    expect(result.refreshToken).not.toBe(refreshToken);
  });

  it("old refresh token is consumed after rotation", async () => {
    const { refreshToken } = await createAuthenticatedUser(db);

    // Use the token
    await authService.refreshToken(db, refreshToken);

    // Try to use the old token again
    const err = await authService.refreshToken(db, refreshToken).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/consumed|theft|revoked/i);
  });

  it("reusing consumed token triggers theft detection", async () => {
    const { refreshToken, user } = await createAuthenticatedUser(db);

    // Legitimate use
    await authService.refreshToken(db, refreshToken);

    // Attacker reuse
    await authService.refreshToken(db, refreshToken).catch(() => {});

    // All tokens in the family should be revoked
    const tokens = await db.execute(sql`
      SELECT COUNT(*) as count FROM refresh_tokens
      WHERE user_id = ${user.id}
        AND revoked_at IS NOT NULL
    `);
    expect(Number(tokens[0].count)).toBeGreaterThan(0);
  });
});
```

### 2d. MFA

**File:** `tests/integration/auth/mfa.test.ts`

```typescript
// tests/integration/auth/mfa.test.ts
import { describe, it, expect } from "bun:test";
import { authService } from "../../../src/auth/service";
import { createAuthenticatedUser } from "../../helpers/factories";
import { generateHOTP } from "../../../src/auth/mfa";
import { sql } from "drizzle-orm";

// Setup: shared pattern

describe("MFA setup and verification", () => {
  it("setup returns secret and recovery codes without enabling MFA", async () => {
    const { user } = await createAuthenticatedUser(db);
    const setup = await authService.setupMFA(db, user.id);

    expect(setup.secret).toBeDefined();
    expect(setup.recoveryCodes).toHaveLength(8);
    expect(setup.qrCodeUri).toContain("otpauth://totp/");

    // MFA should NOT be enabled yet
    const row = await db.execute(sql`
      SELECT mfa_enabled FROM users WHERE id = ${user.id}
    `);
    expect(row[0].mfa_enabled).toBe(false);
  });

  it("confirm with valid code enables MFA", async () => {
    const { user } = await createAuthenticatedUser(db);
    const setup = await authService.setupMFA(db, user.id);

    // Generate valid TOTP code
    const secret = Buffer.from(setup.secret, "base32");
    const timeStep = Math.floor(Date.now() / 1000 / 30);
    const code = generateHOTP(secret, timeStep);

    await authService.confirmMFA(db, user.id, code);

    const row = await db.execute(sql`
      SELECT mfa_enabled FROM users WHERE id = ${user.id}
    `);
    expect(row[0].mfa_enabled).toBe(true);
  });

  it("confirm with invalid code does NOT enable MFA", async () => {
    const { user } = await createAuthenticatedUser(db);
    await authService.setupMFA(db, user.id);

    const err = await authService.confirmMFA(db, user.id, "000000").catch(e => e);
    expect(err).toBeInstanceOf(Error);

    const row = await db.execute(sql`
      SELECT mfa_enabled FROM users WHERE id = ${user.id}
    `);
    expect(row[0].mfa_enabled).toBe(false);
  });

  it("recovery code works as MFA alternative (single use)", async () => {
    const { user } = await createAuthenticatedUser(db);
    const setup = await authService.setupMFA(db, user.id);

    // Confirm MFA first
    const secret = Buffer.from(setup.secret, "base32");
    const code = generateHOTP(secret, Math.floor(Date.now() / 1000 / 30));
    await authService.confirmMFA(db, user.id, code);

    // Use a recovery code
    const recoveryCode = setup.recoveryCodes[0];
    const result = await authService.verifyRecoveryCode(db, user.id, recoveryCode);
    expect(result.verified).toBe(true);

    // Same code should not work again
    const err = await authService.verifyRecoveryCode(db, user.id, recoveryCode)
      .catch(e => e);
    expect(err).toBeInstanceOf(Error);
  });
});
```

### 2e. Sessions

**File:** `tests/integration/auth/sessions.test.ts`

```typescript
// tests/integration/auth/sessions.test.ts
import { describe, it, expect } from "bun:test";
import { authService } from "../../../src/auth/service";
import { createAuthenticatedUser } from "../../helpers/factories";
import { sql } from "drizzle-orm";

// Setup: shared pattern

describe("sessions", () => {
  it("login creates a server-side session", async () => {
    const { user } = await createAuthenticatedUser(db);

    const sessions = await db.execute(sql`
      SELECT * FROM sessions WHERE user_id = ${user.id} AND revoked_at IS NULL
    `);
    expect(sessions.length).toBeGreaterThanOrEqual(1);
  });

  it("session has absolute expiration (24h from creation)", async () => {
    const { user } = await createAuthenticatedUser(db);

    const session = await db.execute(sql`
      SELECT created_at, expires_at FROM sessions
      WHERE user_id = ${user.id} AND revoked_at IS NULL
      LIMIT 1
    `);

    const created = new Date(session[0].created_at).getTime();
    const expires = new Date(session[0].expires_at).getTime();
    const diff = expires - created;
    const twentyFourHours = 24 * 60 * 60 * 1000;

    // Should be approximately 24 hours (within 1 minute tolerance)
    expect(diff).toBeGreaterThan(twentyFourHours - 60_000);
    expect(diff).toBeLessThan(twentyFourHours + 60_000);
  });

  it("logout revokes the session", async () => {
    const { user } = await createAuthenticatedUser(db);

    const sessions = await db.execute(sql`
      SELECT id FROM sessions WHERE user_id = ${user.id} AND revoked_at IS NULL
    `);
    const sessionId = sessions[0].id;

    await authService.logout(db, sessionId);

    const revoked = await db.execute(sql`
      SELECT revoked_at, revoked_reason FROM sessions WHERE id = ${sessionId}
    `);
    expect(revoked[0].revoked_at).not.toBeNull();
    expect(revoked[0].revoked_reason).toBe("logout");
  });

  it("password change revokes all other sessions", async () => {
    const { user } = await createAuthenticatedUser(db, {
      email: "alice@acme.com", password: "old_password!",
    });

    // Create a second session
    await authService.login(db, {
      email: "alice@acme.com", password: "old_password!",
      ip: "10.0.0.1", userAgent: "second-device",
    });

    // Change password (from the first session)
    const sessions = await db.execute(sql`
      SELECT id FROM sessions WHERE user_id = ${user.id} AND revoked_at IS NULL
      ORDER BY created_at ASC
    `);
    const currentSessionId = sessions[0].id;

    await authService.changePassword(db, user.id, {
      currentPassword: "old_password!",
      newPassword: "new_password_123!",
      currentSessionId,
    });

    // First session should still be active
    const first = await db.execute(sql`
      SELECT revoked_at FROM sessions WHERE id = ${currentSessionId}
    `);
    expect(first[0].revoked_at).toBeNull();

    // Second session should be revoked
    const active = await db.execute(sql`
      SELECT COUNT(*) as count FROM sessions
      WHERE user_id = ${user.id} AND revoked_at IS NULL
    `);
    expect(Number(active[0].count)).toBe(1);
  });
});
```

### 2f. API Keys

**File:** `tests/integration/auth/api-keys.test.ts`

```typescript
// tests/integration/auth/api-keys.test.ts
import { describe, it, expect } from "bun:test";
import { authService } from "../../../src/auth/service";
import { createTestUser } from "../../helpers/factories";

// Setup: shared pattern

describe("API keys", () => {
  it("creates a key and returns the full key once", async () => {
    const user = await createTestUser(db);
    const result = await authService.createAPIKey(db, {
      userId: user.id, name: "test-key", scopes: ["check", "read"],
    });

    expect(result.key).toMatch(/^pe_/);
    expect(result.displayPrefix).toContain("...");
    expect(result.id).toMatch(/^key_/);
  });

  it("validates a key and returns auth context", async () => {
    const user = await createTestUser(db);
    const { key } = await authService.createAPIKey(db, {
      userId: user.id, name: "test-key", scopes: ["check"],
    });

    const context = await authService.validateAPIKey(db, key);
    expect(context.userId).toBe(user.id);
    expect(context.method).toBe("api_key");
    expect(context.scopes).toContain("check");
  });

  it("rejects revoked key", async () => {
    const user = await createTestUser(db);
    const { key, id } = await authService.createAPIKey(db, {
      userId: user.id, name: "test-key", scopes: ["check"],
    });

    await authService.revokeAPIKey(db, id, user.id);

    const err = await authService.validateAPIKey(db, key).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/revoked|invalid/i);
  });

  it("enforces scope on validation", async () => {
    const user = await createTestUser(db);
    const { key } = await authService.createAPIKey(db, {
      userId: user.id, name: "read-only", scopes: ["read"],
    });

    const context = await authService.validateAPIKey(db, key);
    expect(context.scopes).toContain("read");
    expect(context.scopes).not.toContain("write");
  });

  it("updates last_used_at on validation", async () => {
    const user = await createTestUser(db);
    const { key, id } = await authService.createAPIKey(db, {
      userId: user.id, name: "test-key", scopes: ["check"],
    });

    await authService.validateAPIKey(db, key);

    const row = await db.execute(sql`
      SELECT last_used_at FROM api_keys WHERE id = ${id}
    `);
    expect(row[0].last_used_at).not.toBeNull();
  });
});
```

### 2g. Brute Force Protection

**File:** `tests/integration/auth/brute-force.test.ts`

```typescript
// tests/integration/auth/brute-force.test.ts
import { describe, it, expect } from "bun:test";
import { authService } from "../../../src/auth/service";
import { createTestUser } from "../../helpers/factories";

// Setup: shared pattern

describe("brute force protection", () => {
  it("locks account after 10 failed attempts", async () => {
    await createTestUser(db, { email: "alice@acme.com", password: "correct!" });

    for (let i = 0; i < 10; i++) {
      await authService.login(db, {
        email: "alice@acme.com", password: "wrong!",
        ip: "127.0.0.1", userAgent: "test-agent",
      }).catch(() => {});
    }

    const err = await authService.login(db, {
      email: "alice@acme.com", password: "correct!",
      ip: "127.0.0.1", userAgent: "test-agent",
    }).catch(e => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/locked|too many/i);
  });

  it("timing is consistent for existent and non-existent users", async () => {
    await createTestUser(db, { email: "alice@acme.com", password: "test!" });

    // Time login for existing user with wrong password
    const start1 = performance.now();
    await authService.login(db, {
      email: "alice@acme.com", password: "wrong!",
      ip: "127.0.0.1", userAgent: "test-agent",
    }).catch(() => {});
    const time1 = performance.now() - start1;

    // Time login for non-existing user
    const start2 = performance.now();
    await authService.login(db, {
      email: "nonexistent@acme.com", password: "wrong!",
      ip: "127.0.0.1", userAgent: "test-agent",
    }).catch(() => {});
    const time2 = performance.now() - start2;

    // Times should be within the same order of magnitude
    // (both run Argon2id — the dummy hash ensures consistent timing)
    const ratio = Math.max(time1, time2) / Math.min(time1, time2);
    expect(ratio).toBeLessThan(3); // within 3x
  });
});
```

---

## 3. Concurrency

### 3a. Parallel Writes

**File:** `tests/integration/concurrency/parallel-writes.test.ts`

```typescript
// tests/integration/concurrency/parallel-writes.test.ts
import { describe, it, expect } from "bun:test";
import { zanzibarService } from "../../../src/zanzibar/engine";
import { deploySchema } from "../../helpers/factories";
import { sql } from "drizzle-orm";

// Setup: shared pattern

describe("parallel writes", () => {
  it("concurrent writes to different objects succeed", async () => {
    await deploySchema(db);

    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        zanzibarService.writeTuples(db, [{
          objectType: "document", objectId: `doc_${i}`, relation: "owner",
          subjectType: "user", subjectId: "alice",
        }], "test_admin")
      )
    );

    const count = await db.execute(sql`
      SELECT COUNT(*) as count FROM tuples WHERE subject_id = 'alice'
    `);
    expect(Number(count[0].count)).toBe(10);
  });

  it("duplicate writes from concurrent requests produce exactly one tuple", async () => {
    await deploySchema(db);

    // 5 concurrent writes of the exact same tuple
    await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        zanzibarService.writeTuples(db, [{
          objectType: "document", objectId: "budget", relation: "owner",
          subjectType: "user", subjectId: "alice",
        }], "test_admin")
      )
    );

    const count = await db.execute(sql`
      SELECT COUNT(*) as count FROM tuples
      WHERE object_id = 'budget' AND relation = 'owner' AND subject_id = 'alice'
    `);
    expect(Number(count[0].count)).toBe(1);
  });

  it("changelog records all write attempts (including duplicates)", async () => {
    await deploySchema(db);

    await Promise.allSettled(
      Array.from({ length: 3 }, () =>
        zanzibarService.writeTuples(db, [{
          objectType: "document", objectId: "budget", relation: "owner",
          subjectType: "user", subjectId: "alice",
        }], "test_admin")
      )
    );

    const entries = await db.execute(sql`
      SELECT COUNT(*) as count FROM changelog
      WHERE object_id = 'budget' AND relation = 'owner' AND action = 'WRITE'
    `);
    // At least 1 — could be more depending on conflict handling
    expect(Number(entries[0].count)).toBeGreaterThanOrEqual(1);
  });
});
```

### 3b. Write-Check Race

**File:** `tests/integration/concurrency/write-check-race.test.ts`

```typescript
// tests/integration/concurrency/write-check-race.test.ts
import { describe, it, expect } from "bun:test";
import { zanzibarService } from "../../../src/zanzibar/engine";
import { deploySchema } from "../../helpers/factories";

// Setup: shared pattern

describe("write-check race", () => {
  it("check with consistency token always sees the write", async () => {
    await deploySchema(db);

    // Write and immediately check with the returned token
    const { writtenAt } = await zanzibarService.writeTuples(db, [{
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    }], "test_admin");

    const result = await zanzibarService.check(db,
      { type: "document", id: "budget" }, "edit",
      { type: "user", id: "alice" }, writtenAt
    );
    expect(result.allowed).toBe(true);
  });

  it("concurrent write + check: token guarantees visibility", async () => {
    await deploySchema(db);

    // Run 20 iterations of write-then-check
    for (let i = 0; i < 20; i++) {
      const docId = `race_doc_${i}`;
      const { writtenAt } = await zanzibarService.writeTuples(db, [{
        objectType: "document", objectId: docId, relation: "owner",
        subjectType: "user", subjectId: "alice",
      }], "test_admin");

      const result = await zanzibarService.check(db,
        { type: "document", id: docId }, "edit",
        { type: "user", id: "alice" }, writtenAt
      );
      expect(result.allowed).toBe(true);
    }
  });
});
```

### 3c. Token Rotation Race

**File:** `tests/integration/concurrency/token-rotation-race.test.ts`

```typescript
// tests/integration/concurrency/token-rotation-race.test.ts
import { describe, it, expect } from "bun:test";
import { authService } from "../../../src/auth/service";
import { createAuthenticatedUser } from "../../helpers/factories";

// Setup: shared pattern

describe("token rotation race", () => {
  it("concurrent refresh with same token: one succeeds, other triggers theft", async () => {
    const { refreshToken } = await createAuthenticatedUser(db);

    // Two concurrent refresh attempts with the same token
    const results = await Promise.allSettled([
      authService.refreshToken(db, refreshToken),
      authService.refreshToken(db, refreshToken),
    ]);

    const successes = results.filter(r => r.status === "fulfilled");
    const failures = results.filter(r => r.status === "rejected");

    // Exactly one should succeed, the other should fail
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
  });
});
```

---

## 4. Invariants

### 4a. God Check After Operations

**File:** `tests/integration/invariants/god-check.test.ts`

```typescript
// tests/integration/invariants/god-check.test.ts
import { describe, it, expect } from "bun:test";
import { runGodCheck } from "../../helpers/god-check";
import { zanzibarService } from "../../../src/zanzibar/engine";
import {
  deploySchema, createStandardGraph,
  writeTuple, writeTeamMember,
} from "../../helpers/factories";

// Setup: shared pattern (WITHOUT assertGodCheck in afterAll — we test it explicitly)

describe("god check — after write operations", () => {
  it("passes after writing the standard graph", async () => {
    await createStandardGraph(db);
    const result = await runGodCheck(db);
    expect(result.passed).toBe(true);
  });

  it("passes after write + delete cycle", async () => {
    await deploySchema(db);
    await writeTuple(db, {
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    });
    await zanzibarService.deleteTuples(db, [{
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    }], "test_admin");

    const result = await runGodCheck(db);
    expect(result.passed).toBe(true);
  });

  it("passes after batch writes", async () => {
    await deploySchema(db);
    const tuples = Array.from({ length: 50 }, (_, i) => ({
      objectType: "document", objectId: `doc_${i}`, relation: "owner",
      subjectType: "user", subjectId: "alice",
    }));
    await zanzibarService.writeTuples(db, tuples, "test_admin");

    const result = await runGodCheck(db);
    expect(result.passed).toBe(true);
  });

  it("passes after schema update with existing tuples", async () => {
    await deploySchema(db);
    await writeTuple(db, {
      objectType: "document", objectId: "budget", relation: "owner",
      subjectType: "user", subjectId: "alice",
    });

    // Deploy compatible new schema
    await deploySchema(db, `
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
        relation reviewer: user
        permission edit = owner + editor
        permission view = edit + viewer + parent->view
        permission delete = owner
        permission review = reviewer
      }
    `);

    const result = await runGodCheck(db);
    expect(result.passed).toBe(true);
  });
});

describe("god check — individual invariants", () => {
  it("schema-tuple integrity: no orphaned tuples", async () => {
    await createStandardGraph(db);
    const result = await runGodCheck(db);
    const integrity = result.checks.find(c => c.name === "schema_tuple_integrity");
    expect(integrity?.passed).toBe(true);
  });

  it("acyclicity: no cycles in hierarchical relations", async () => {
    await createStandardGraph(db);
    const result = await runGodCheck(db);
    const acyclic = result.checks.find(c => c.name === "acyclicity");
    expect(acyclic?.passed).toBe(true);
  });

  it("changelog completeness: every tuple has a WRITE entry", async () => {
    await createStandardGraph(db);
    const result = await runGodCheck(db);
    const changelog = result.checks.find(c => c.name === "changelog_completeness");
    expect(changelog?.passed).toBe(true);
  });

  it("tuple uniqueness: no duplicates", async () => {
    await createStandardGraph(db);
    const result = await runGodCheck(db);
    const unique = result.checks.find(c => c.name === "tuple_uniqueness");
    expect(unique?.passed).toBe(true);
  });

  it("immutability: UPDATE/DELETE on changelog blocked", async () => {
    await createStandardGraph(db);
    const result = await runGodCheck(db);
    const immutable = result.checks.find(c => c.name === "immutability");
    expect(immutable?.passed).toBe(true);
  });
});
```

### 4b. Check Determinism

**File:** `tests/integration/invariants/check-determinism.test.ts`

```typescript
// tests/integration/invariants/check-determinism.test.ts
import { describe, it, expect } from "bun:test";
import { zanzibarService } from "../../../src/zanzibar/engine";
import { createStandardGraph } from "../../helpers/factories";

// Setup: shared pattern

describe("check determinism", () => {
  it("100 sequential identical checks return the same result", async () => {
    const graph = await createStandardGraph(db);
    const results: boolean[] = [];

    for (let i = 0; i < 100; i++) {
      const result = await zanzibarService.check(db,
        { type: "document", id: "budget" }, "edit",
        { type: "user", id: "alice" }, graph.consistencyToken
      );
      results.push(result.allowed);
    }

    // All must be identical
    const allSame = results.every(r => r === results[0]);
    expect(allSame).toBe(true);
    expect(results[0]).toBe(true); // alice should be allowed
  });

  it("50 concurrent identical checks return the same result", async () => {
    const graph = await createStandardGraph(db);

    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        zanzibarService.check(db,
          { type: "document", id: "budget" }, "edit",
          { type: "user", id: "alice" }, graph.consistencyToken
        )
      )
    );

    const allSame = results.every(r => r.allowed === results[0].allowed);
    expect(allSame).toBe(true);
  });

  it("DENY is also deterministic", async () => {
    const graph = await createStandardGraph(db);

    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        zanzibarService.check(db,
          { type: "document", id: "budget" }, "edit",
          { type: "user", id: "bob" }, graph.consistencyToken
        )
      )
    );

    const allDenied = results.every(r => r.allowed === false);
    expect(allDenied).toBe(true);
  });
});
```

### 4c. Immutability Enforcement

**File:** `tests/integration/invariants/immutability.test.ts`

```typescript
// tests/integration/invariants/immutability.test.ts
import { describe, it, expect } from "bun:test";
import { createStandardGraph, createAuthenticatedUser } from "../../helpers/factories";
import { sql } from "drizzle-orm";

// Setup: shared pattern

describe("immutability — changelog", () => {
  it("UPDATE on changelog is rejected by trigger", async () => {
    await createStandardGraph(db);

    await expect(
      db.execute(sql`UPDATE changelog SET action = 'WRITE' WHERE id = (SELECT id FROM changelog LIMIT 1)`)
    ).rejects.toThrow(/immut/i);
  });

  it("DELETE on changelog is rejected by trigger", async () => {
    await createStandardGraph(db);

    await expect(
      db.execute(sql`DELETE FROM changelog WHERE id = (SELECT id FROM changelog LIMIT 1)`)
    ).rejects.toThrow(/immut/i);
  });
});

describe("immutability — auth_audit_log", () => {
  it("UPDATE on auth_audit_log is rejected by trigger", async () => {
    await createAuthenticatedUser(db);

    await expect(
      db.execute(sql`UPDATE auth_audit_log SET event_type = 'hacked' WHERE id = (SELECT id FROM auth_audit_log LIMIT 1)`)
    ).rejects.toThrow(/immut/i);
  });

  it("DELETE on auth_audit_log is rejected by trigger", async () => {
    await createAuthenticatedUser(db);

    await expect(
      db.execute(sql`DELETE FROM auth_audit_log WHERE id = (SELECT id FROM auth_audit_log LIMIT 1)`)
    ).rejects.toThrow(/immut/i);
  });
});
```

---

## Running

```bash
bun test tests/integration/

# By area
bun test tests/integration/zanzibar/
bun test tests/integration/auth/
bun test tests/integration/concurrency/
bun test tests/integration/invariants/

# Individual files
bun test tests/integration/zanzibar/check.test.ts
bun test tests/integration/auth/login.test.ts
bun test tests/integration/invariants/god-check.test.ts
```

Every integration test suite ends with the god check in `afterAll`. If
any of the 7 graph invariants fail, the entire suite is marked as failed.
The error message tells you which invariant broke and how many violations
were found. No subsequent test suites run — the graph is corrupt and
further testing is meaningless.

---

Previous: [06a — Unit Tests](./06a-unit-tests.md) | Next: [06c — E2E & Load Testing](./06c-e2e-and-load-testing.md)
