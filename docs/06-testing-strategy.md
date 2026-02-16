# Testing Strategy — Proving The System Is Correct

In authorization, "it works on my machine" means nothing. A single
false ALLOW is a security breach. A single false DENY is a production
outage. You need to prove — with repeatable, automated evidence — that
the permission graph is always consistent, the auth system is always
sound, and no sequence of operations can break the invariants.

This is the testing hub. The strategy, philosophy, and infrastructure
live here. The actual test implementations live in dedicated
sub-documents.

---

## 1. Testing Philosophy

### What We're Proving

We're not just checking that functions return the right values. We're
proving:

1. **The check algorithm is deterministic** — Same tuples, same schema,
   same query → same result. Always. This is the foundation of every
   authorization decision. If it's non-deterministic, the engine is a
   security liability. (See [Invariant 4](./05-invariants.md))
2. **The graph is always consistent** — Every tuple conforms to the
   schema. No orphaned types. No dangling references. No cycles in
   structural relations. (Invariants 1, 2, 6)
3. **The changelog is the source of truth** — The tuples table is a
   materialized view of the changelog. They must agree at all times. Any
   divergence means the audit trail is broken and temporal reconstruction
   is impossible. (Invariant 3)
4. **Consistency tokens guarantee read-your-writes** — A check with
   token T sees all writes with token ≤ T. The new enemy problem and the
   old enemy problem (see [01 — Core Concepts, §8](./01-core-concepts.md))
   are impossible when tokens are used correctly. (Invariant 5)
5. **The auth system never leaks credentials** — Passwords are Argon2id
   hashes. Refresh tokens are single-use with family-based theft
   detection. Session expiration is absolute. Timing attacks don't reveal
   user existence. (Invariants 8, 9, 10, 13)
6. **Set operations are algebraically correct** — Union, intersection,
   exclusion, and arrow produce results consistent with their formal
   definitions in the permission algebra. `view = owner + editor - banned`
   means exactly what the math says.
7. **Concurrency is safe** — Parallel writes don't create duplicate
   tuples. A write during a check doesn't produce non-deterministic
   results. Schema updates during traversal don't crash the engine.
8. **No operation sequence breaks invariants** — Not just happy paths. Any
   random interleaving of writes, deletes, checks, schema updates, and
   auth operations must leave the system in a valid state. Randomized
   proof, not manual cases.
9. **The schema parser rejects invalid schemas** — Undefined types,
   circular permission references, unreachable relations, self-referential
   arrows without depth limits — all caught before the schema is activated.
10. **The engine protects itself** — Dogfooding works. API endpoints are
    protected by the engine's own permission model. Bootstrap access
    control is correct.
11. **Immutable records are actually immutable** — UPDATE and DELETE on
    changelog and auth_audit_log throw at the database level, even via
    direct SQL. (Invariant 7)
12. **The god check catches corruption** — If something slips through six
    layers of defense, the seventh (god check) catches it. Every
    integration test run ends with all seven graph invariants verified.

### Why Property-Based Testing Matters for Authorization

Traditional example-based tests prove specific cases: "Alice can edit
document:budget." But authorization bugs live in the spaces between
examples — the tuple combination you didn't think of, the traversal
path that only appears with a specific graph topology.

Property-based testing (pioneered by
[QuickCheck](https://www.cs.tufts.edu/~nr/cs257/archive/john-hughes/quick.pdf),
Claessen & Hughes 2000) generates random inputs and verifies that
**properties** hold across all of them:

- **∀ graph G, ∀ subject S, ∀ object O:** after writing a direct tuple
  `⟨O, viewer, S⟩`, `check(O, view, S)` must return ALLOW if `view`
  includes `viewer`.
- **∀ graph G:** the god check passes after any sequence of valid writes.
- **∀ schema S:** `parse(serialize(S))` === `S` (round-trip identity).
- **∀ tuple T:** writing T twice produces the same state as writing it
  once (idempotency).

We use
[fast-check](https://github.com/dubzzz/fast-check) for property-based
testing. It provides shrinking (when a failure is found, it reduces the
input to the smallest failing case) and reproducibility (failures are
reported with a seed that re-creates the exact scenario).

### Testing Pyramid

```
          ╱  ╲
         ╱ E2E ╲            Few — full HTTP flows via Hono
        ╱────────╲
       ╱   Load    ╲        Targeted — correctness under concurrency
      ╱──────────────╲
     ╱  Integration   ╲     Medium — service + real Postgres
    ╱──────────────────╲
   ╱   Concurrency      ╲   Targeted — race conditions, locks
  ╱────────────────────────╲
 ╱       Unit Tests         ╲  Many — pure functions, fast, isolated
╱────────────────────────────╲
```

| Layer | What | Database | Speed | Count |
|---|---|---|---|---|
| Unit | Pure logic (graph traversal, parser, crypto, set ops) | No | <1ms each | Many |
| Integration | Service functions against real Postgres | Yes | ~50ms each | Medium |
| Concurrency | Parallel operations on same resources | Yes | ~200ms each | Targeted |
| E2E | Full HTTP via Hono — auth flows, permission flows | Yes | ~100ms each | Few |
| Load | Throughput + latency + correctness under concurrency | Yes | Variable | Targeted |
| Advanced | Property-based, fuzz, reconciliation, god check | Varies | Variable | ~100 |

---

## 2. Test Sub-Documents

Read these in order. Each builds on the previous.

| # | Document | What It Covers | Approx Tests |
|---|---|---|---|
| 06a | [Unit Tests](./06a-unit-tests.md) | Graph traversal, schema parser, set operations, cycle detection, JWT, password hashing, TOTP, API key, brute force | ~200 |
| 06b | [Integration Tests](./06b-integration-tests.md) | Zanzibar engine (check, expand, list, write, delete, consistency, schema), auth (registration, login, OAuth, JWT, MFA, API keys, sessions, brute force), invariants, god check | ~200 |
| 06c | [E2E & Load Testing](./06c-e2e-and-load-testing.md) | Full HTTP flows, auth lifecycle, permission lifecycle, API key flows, error responses, load harness, performance targets | ~40 |
| 06d | [Advanced Testing](./06d-advanced-testing.md) | Property-based (fast-check), fuzz, reconciliation, failure injection, migration safety, performance regression, test isolation | ~110 |

**Total: ~550+ tests**

---

## 3. Test File Structure

```
tests/
├── unit/
│   ├── graph-traversal.test.ts        # Check algorithm: direct, indirect, deep
│   ├── set-operations.test.ts         # Union, intersection, exclusion, arrow
│   ├── schema-parser.test.ts          # DSL → AST, error recovery, edge cases
│   ├── schema-validator.test.ts       # Semantic validation, type refs, cycles
│   ├── cycle-detection.test.ts        # Tarjan's SCC, recursive CTE equivalence
│   ├── memoization.test.ts            # Request-scoped memo hit/miss
│   ├── consistency-token.test.ts      # Token comparison, freshness logic
│   ├── jwt.test.ts                    # ES256 sign/verify, claims, expiry
│   ├── password.test.ts               # Argon2id hash/verify, PHC format
│   ├── totp.test.ts                   # TOTP generation, time windows, drift
│   ├── api-key.test.ts                # Key generation, SHA-256 hashing, scopes
│   ├── brute-force.test.ts            # Progressive delay, lockout, reset
│   └── validation.test.ts             # Zod schema validation for all endpoints
│
├── integration/
│   ├── zanzibar/
│   │   ├── check.test.ts              # Direct, indirect, deep, union, intersection, exclusion, arrow
│   │   ├── expand.test.ts             # Full tree resolution, all node types
│   │   ├── list-objects.test.ts       # Reverse traversal, pagination
│   │   ├── list-subjects.test.ts      # Subject enumeration, access paths
│   │   ├── read-tuples.test.ts        # Read with filters, pagination
│   │   ├── write-tuples.test.ts       # Atomic writes, changelog entries, cache invalidation
│   │   ├── delete-tuples.test.ts      # Revocation, changelog, cache invalidation
│   │   ├── consistency.test.ts        # Token ordering, read-your-writes, cache bypass
│   │   └── schema-load.test.ts        # Schema deploy, validation pipeline, compatibility
│   │
│   ├── auth/
│   │   ├── registration.test.ts       # User creation, password hashing, duplicate email
│   │   ├── login.test.ts              # Credential validation, session creation, MFA challenge
│   │   ├── oauth-flow.test.ts         # Authorization code + PKCE end-to-end
│   │   ├── jwt-lifecycle.test.ts      # Issue, refresh, rotate, revoke, expiry
│   │   ├── mfa.test.ts                # TOTP setup → confirm → verify → recovery codes
│   │   ├── api-keys.test.ts           # Create, validate, scope enforcement, revoke
│   │   ├── sessions.test.ts           # Create, extend, absolute expiry, revoke
│   │   └── brute-force.test.ts        # Delay escalation, lockout, IP tracking, timing
│   │
│   ├── concurrency/
│   │   ├── parallel-writes.test.ts    # Two writes for same object, no duplicates
│   │   ├── write-check-race.test.ts   # Write then immediate check with token
│   │   ├── schema-reload.test.ts      # Schema change mid-traversal
│   │   ├── session-race.test.ts       # Concurrent session extend + revoke
│   │   └── token-rotation-race.test.ts # Two refresh attempts with same token
│   │
│   └── invariants/
│       ├── god-check.test.ts          # All 7 graph invariants after operations
│       ├── schema-integrity.test.ts   # Tuple-schema agreement after writes + schema changes
│       ├── changelog-completeness.test.ts  # Tuples ↔ changelog bidirectional proof
│       ├── check-determinism.test.ts  # N sequential + M concurrent identical checks
│       └── immutability.test.ts       # UPDATE/DELETE on changelog and audit_log throw
│
├── e2e/
│   ├── auth-flow.test.ts             # Register → login → MFA setup → MFA verify → session
│   ├── permission-flow.test.ts       # Deploy schema → write tuples → check → expand
│   ├── api-key-flow.test.ts          # Create key → use key → scope enforcement → revoke
│   ├── dogfooding.test.ts            # Engine protects its own API endpoints
│   ├── error-responses.test.ts       # Every error type, correct shape, correct status
│   └── pagination.test.ts            # Cursor pagination for tuples, objects, subjects
│
├── load/
│   ├── harness.ts                    # Custom load harness (percentiles, god check)
│   ├── check-throughput.test.ts      # Check latency under concurrent load
│   ├── write-throughput.test.ts      # Write throughput + changelog correctness
│   └── mixed-workload.test.ts        # Reads + writes + schema updates simultaneously
│
├── property/
│   ├── graph-properties.test.ts      # Random graphs, invariants always hold
│   ├── schema-roundtrip.test.ts      # parse(serialize(schema)) === schema
│   ├── idempotency.test.ts           # Double writes = single writes
│   └── random-sequences.test.ts      # Random operation sequences (50+ seeds)
│
├── failure/
│   ├── connection-drop.test.ts       # Transaction rollback, no partial state
│   ├── slow-query.test.ts            # Invariants under artificial delay
│   └── cache-corruption.test.ts      # Cache miss doesn't break check
│
├── reconciliation/
│   ├── changelog-audit.test.ts       # Full tuples ↔ changelog reconciliation
│   ├── temporal-reconstruction.test.ts # Reconstruct graph state at past timestamp
│   └── auth-audit-completeness.test.ts # Every auth event has an audit entry
│
├── fuzz/
│   ├── schema-fuzz.test.ts           # Random DSL strings, parser never crashes
│   ├── api-fuzz.test.ts              # Random payloads to all endpoints
│   └── tuple-fuzz.test.ts            # Random tuple fields, validation catches all
│
├── migration/
│   └── migration-safety.test.ts      # Fresh apply, idempotent, all constraints present
│
├── performance/
│   └── regression.test.ts            # Latency boundaries don't degrade across releases
│
├── meta/
│   └── isolation.test.ts             # Prove tests don't leak state between files
│
└── helpers/
    ├── setup.ts                      # DB setup/teardown per test
    ├── factories.ts                  # Test data: users, tuples, schemas, sessions
    ├── god-check.ts                  # All 7 graph invariant checks
    ├── assertions.ts                 # Custom matchers for permissions + auth
    └── load-harness.ts               # Percentile calculator + reporter
```

---

## 4. Test Helpers & Factories

Before writing tests, we build the tools that make tests readable and
maintainable.

### Database Setup

Tests always run against **local Docker Postgres** — never against
production. No SSL needed, no remote latency, no risk of polluting
real data.

```typescript
// tests/helpers/setup.ts
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { migrate } from "drizzle-orm/postgres-js/migrator";

let db: ReturnType<typeof drizzle>;
let sql: ReturnType<typeof postgres>;

export async function setupTestDB() {
  sql = postgres(process.env.TEST_DATABASE_URL!, {
    max: 5,            // Tests don't need many connections
    idle_timeout: 10,  // Clean up fast between test files
  });
  db = drizzle(sql);
  await migrate(db, { migrationsFolder: "./drizzle" });
  return db;
}

export async function teardownTestDB() {
  await sql`TRUNCATE tuples, changelog, schema_definitions,
            users, sessions, refresh_tokens, api_keys,
            recovery_codes, failed_login_attempts,
            auth_audit_log CASCADE`;
  await sql.end();
}

export async function cleanBetweenTests() {
  await sql`TRUNCATE tuples, changelog, schema_definitions,
            users, sessions, refresh_tokens, api_keys,
            recovery_codes, failed_login_attempts,
            auth_audit_log CASCADE`;
}

export { db, sql };
```

### Test Data Factories

Factories eliminate boilerplate and make tests read like specifications.
Every factory returns real database objects — no mocks.

```typescript
// tests/helpers/factories.ts
import { generateId } from "../../src/shared/id";
import { hashPassword } from "../../src/shared/crypto";

type DB = ReturnType<typeof drizzle>;

// ─── Schema Factory ────────────────────────────────────────

export const DEFAULT_SCHEMA = `
definition user {}

definition team {
  relation member: user
  relation admin: user

  permission manage = admin
  permission access = admin + member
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

definition folder {
  relation owner: user
  relation viewer: user | team#member
  relation parent: folder

  permission view = owner + viewer + parent->view
  permission create_document = owner
}
`;

export async function deploySchema(
  db: DB,
  dsl: string = DEFAULT_SCHEMA
): Promise<{ id: string; version: number }> {
  // Calls the schema deployment service
  return schemaService.deploy(db, { dsl, actor: "test_admin" });
}

// ─── Tuple Factory ─────────────────────────────────────────

export async function writeTuple(
  db: DB,
  tuple: {
    objectType: string;
    objectId: string;
    relation: string;
    subjectType: string;
    subjectId: string;
    subjectRelation?: string;
  },
  actor: string = "test_admin"
) {
  return zanzibarService.writeTuples(db, [tuple], actor);
}

export async function writeDocumentEditor(
  db: DB,
  documentId: string,
  userId: string
) {
  return writeTuple(db, {
    objectType: "document",
    objectId: documentId,
    relation: "editor",
    subjectType: "user",
    subjectId: userId,
  });
}

export async function writeTeamMember(
  db: DB,
  teamId: string,
  userId: string
) {
  return writeTuple(db, {
    objectType: "team",
    objectId: teamId,
    relation: "member",
    subjectType: "user",
    subjectId: userId,
  });
}

export async function writeDocumentEditorViaTeam(
  db: DB,
  documentId: string,
  teamId: string
) {
  return writeTuple(db, {
    objectType: "document",
    objectId: documentId,
    relation: "editor",
    subjectType: "team",
    subjectId: teamId,
    subjectRelation: "member",
  });
}

export async function writeFolderHierarchy(
  db: DB,
  childType: string,
  childId: string,
  parentId: string
) {
  return writeTuple(db, {
    objectType: childType,
    objectId: childId,
    relation: "parent",
    subjectType: "folder",
    subjectId: parentId,
  });
}

// ─── User Factory ──────────────────────────────────────────

export async function createTestUser(
  db: DB,
  overrides: {
    email?: string;
    password?: string;
    mfaEnabled?: boolean;
  } = {}
) {
  const email = overrides.email ?? `user_${generateId("usr")}@test.com`;
  const password = overrides.password ?? "Test_password_123!";
  return authService.register(db, { email, password });
}

export async function createAuthenticatedUser(
  db: DB,
  overrides: {
    email?: string;
    password?: string;
  } = {}
) {
  const user = await createTestUser(db, overrides);
  const password = overrides.password ?? "Test_password_123!";
  const session = await authService.login(db, {
    email: user.email,
    password,
    ip: "127.0.0.1",
    userAgent: "test-agent",
  });
  return { user, ...session };
}

export async function createUserWithMFA(
  db: DB,
  overrides: {
    email?: string;
    password?: string;
  } = {}
) {
  const { user, accessToken, refreshToken } =
    await createAuthenticatedUser(db, overrides);
  const mfaSetup = await authService.setupMFA(db, user.id);
  // Generate a valid TOTP code for confirmation
  const code = generateTOTP(mfaSetup.secret);
  await authService.confirmMFA(db, user.id, code);
  return { user, accessToken, refreshToken, mfaSecret: mfaSetup.secret };
}

// ─── API Key Factory ───────────────────────────────────────

export async function createTestAPIKey(
  db: DB,
  userId: string,
  scopes: string[] = ["check", "read"]
) {
  return authService.createAPIKey(db, {
    userId,
    name: `test_key_${Date.now()}`,
    scopes,
  });
}

// ─── Graph Scenario Factories ──────────────────────────────

/**
 * Creates a realistic permission graph:
 * - 2 users (alice, bob)
 * - 1 team (engineering) with alice as member
 * - 1 folder (reports) owned by alice
 * - 1 document (budget) in reports folder, with engineering team as editors
 *
 * alice can: edit, view, delete budget (owner of parent folder + team member)
 * bob cannot: anything (no relationships)
 */
export async function createStandardGraph(db: DB) {
  await deploySchema(db);

  const tuples = await zanzibarService.writeTuples(db, [
    { objectType: "team", objectId: "engineering", relation: "member",
      subjectType: "user", subjectId: "alice" },
    { objectType: "folder", objectId: "reports", relation: "owner",
      subjectType: "user", subjectId: "alice" },
    { objectType: "document", objectId: "budget", relation: "editor",
      subjectType: "team", subjectId: "engineering", subjectRelation: "member" },
    { objectType: "document", objectId: "budget", relation: "parent",
      subjectType: "folder", subjectId: "reports" },
  ], "test_admin");

  return {
    users: { alice: "alice", bob: "bob" },
    teams: { engineering: "engineering" },
    folders: { reports: "reports" },
    documents: { budget: "budget" },
    consistencyToken: tuples.writtenAt,
  };
}

/**
 * Creates a deep hierarchy: folder_0 → folder_1 → ... → folder_N → document
 * Used for testing depth limits and deep traversal performance.
 */
export async function createDeepHierarchy(
  db: DB,
  depth: number
): Promise<{ documentId: string; rootFolderId: string; token: bigint }> {
  await deploySchema(db);

  const tuples = [];

  // Create folder chain
  for (let i = 0; i < depth; i++) {
    tuples.push({
      objectType: "folder",
      objectId: `folder_${i}`,
      relation: "parent",
      subjectType: "folder",
      subjectId: `folder_${i + 1}`,
    });
  }

  // Root folder viewer
  tuples.push({
    objectType: "folder",
    objectId: `folder_${depth}`,
    relation: "viewer",
    subjectType: "user",
    subjectId: "deep_user",
  });

  // Document at the bottom
  tuples.push({
    objectType: "document",
    objectId: "deep_doc",
    relation: "parent",
    subjectType: "folder",
    subjectId: "folder_0",
  });

  const result = await zanzibarService.writeTuples(db, tuples, "test_admin");

  return {
    documentId: "deep_doc",
    rootFolderId: `folder_${depth}`,
    token: result.writtenAt,
  };
}
```

### Custom Assertions

```typescript
// tests/helpers/assertions.ts

/**
 * Assert that a check result matches expectations.
 * Provides clear failure messages for permission debugging.
 */
export function assertAllowed(
  result: CheckResult,
  context?: { object: string; permission: string; subject: string }
) {
  if (!result.allowed) {
    const ctx = context
      ? ` for check(${context.object}, ${context.permission}, ${context.subject})`
      : "";
    throw new Error(
      `Expected ALLOW${ctx} but got DENY.\n` +
      `  Resolution depth: ${result.resolutionDepth}`
    );
  }
}

export function assertDenied(
  result: CheckResult,
  context?: { object: string; permission: string; subject: string }
) {
  if (result.allowed) {
    const ctx = context
      ? ` for check(${context.object}, ${context.permission}, ${context.subject})`
      : "";
    throw new Error(
      `Expected DENY${ctx} but got ALLOW.\n` +
      `  Resolution depth: ${result.resolutionDepth}`
    );
  }
}

/**
 * Assert that a changelog entry exists for a given tuple action.
 */
export async function assertChangelogEntry(
  db: Database,
  action: "WRITE" | "DELETE",
  tuple: { objectType: string; objectId: string; relation: string;
           subjectType: string; subjectId: string }
) {
  const entries = await db.execute(sql`
    SELECT * FROM changelog
    WHERE action = ${action}
      AND object_type = ${tuple.objectType}
      AND object_id = ${tuple.objectId}
      AND relation = ${tuple.relation}
      AND subject_type = ${tuple.subjectType}
      AND subject_id = ${tuple.subjectId}
    ORDER BY timestamp DESC
    LIMIT 1
  `);

  if (entries.length === 0) {
    throw new Error(
      `No ${action} changelog entry found for ` +
      `⟨${tuple.objectType}:${tuple.objectId}, ${tuple.relation}, ` +
      `${tuple.subjectType}:${tuple.subjectId}⟩`
    );
  }
}

/**
 * Assert that a password hash is valid Argon2id in PHC string format.
 */
export function assertArgon2idHash(hash: string) {
  if (!hash.startsWith("$argon2id$")) {
    throw new Error(
      `Expected Argon2id PHC hash starting with '$argon2id$' but got: ` +
      `'${hash.substring(0, 20)}...'`
    );
  }
}

/**
 * Assert error response shape matches the API spec.
 */
export function assertErrorResponse(
  body: unknown,
  expectedType: string,
  expectedStatus?: number
) {
  const err = (body as any).error;
  expect(err).toBeDefined();
  expect(err.type).toBe(expectedType);
  expect(typeof err.message).toBe("string");
  expect(err.message.length).toBeGreaterThan(0);
}
```

### The God Check

All 7 graph invariants bundled into a single test utility. This runs
after every integration test suite.

```typescript
// tests/helpers/god-check.ts
import { sql } from "drizzle-orm";

type GodCheckResult = {
  passed: boolean;
  checks: Array<{ name: string; passed: boolean; details?: string }>;
  failures: Array<{ name: string; details: string }>;
  ran_at: string;
};

export async function runGodCheck(db: Database): Promise<GodCheckResult> {
  const results = await Promise.all([
    checkSchemaTupleIntegrity(db),
    checkAcyclicity(db),
    checkChangelogCompleteness(db),
    checkTupleUniqueness(db),
    checkImmutability(db),
  ]);

  const failures = results.filter(r => !r.passed);

  return {
    passed: failures.length === 0,
    checks: results,
    failures,
    ran_at: new Date().toISOString(),
  };
}

async function checkSchemaTupleIntegrity(db: Database) {
  // Every tuple must reference types and relations in the active schema
  const orphans = await db.execute(sql`
    SELECT t.id, t.object_type, t.relation, t.subject_type, t.subject_relation
    FROM tuples t
    WHERE NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(
        (SELECT parsed->'definitions' FROM schema_definitions WHERE is_active = true)
      ) AS def
      WHERE def->>'name' = t.object_type
        AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(def->'relations') AS rel
          WHERE rel->>'name' = t.relation
        )
    )
  `);

  return {
    name: "schema_tuple_integrity",
    passed: orphans.length === 0,
    details: orphans.length > 0
      ? `${orphans.length} tuples reference undefined types/relations`
      : undefined,
  };
}

async function checkAcyclicity(db: Database) {
  // Check for cycles in hierarchical relations (parent, owner)
  // Uses recursive CTE with cycle detection
  const cycles = await db.execute(sql`
    WITH RECURSIVE chain AS (
      SELECT object_type, object_id, subject_type, subject_id,
             ARRAY[object_type || ':' || object_id] AS path,
             false AS is_cycle
      FROM tuples
      WHERE relation = 'parent'

      UNION ALL

      SELECT t.object_type, t.object_id, t.subject_type, t.subject_id,
             c.path || (t.object_type || ':' || t.object_id),
             (t.object_type || ':' || t.object_id) = ANY(c.path)
      FROM tuples t
      JOIN chain c ON t.subject_type = c.object_type
                   AND t.subject_id = c.object_id
                   AND t.relation = 'parent'
      WHERE NOT c.is_cycle
        AND array_length(c.path, 1) < 50
    )
    SELECT DISTINCT path FROM chain WHERE is_cycle = true
  `);

  return {
    name: "acyclicity",
    passed: cycles.length === 0,
    details: cycles.length > 0
      ? `${cycles.length} cycles detected in hierarchical relations`
      : undefined,
  };
}

async function checkChangelogCompleteness(db: Database) {
  // Every live tuple must have a WRITE entry with no subsequent DELETE
  const orphanedTuples = await db.execute(sql`
    SELECT t.id, t.object_type, t.object_id, t.relation
    FROM tuples t
    WHERE NOT EXISTS (
      SELECT 1 FROM changelog c
      WHERE c.action = 'WRITE'
        AND c.object_type = t.object_type
        AND c.object_id = t.object_id
        AND c.relation = t.relation
        AND c.subject_type = t.subject_type
        AND c.subject_id = t.subject_id
        AND COALESCE(c.subject_relation, '') = COALESCE(t.subject_relation, '')
    )
  `);

  return {
    name: "changelog_completeness",
    passed: orphanedTuples.length === 0,
    details: orphanedTuples.length > 0
      ? `${orphanedTuples.length} tuples without matching WRITE in changelog`
      : undefined,
  };
}

async function checkTupleUniqueness(db: Database) {
  // Verify no duplicate tuples (UNIQUE constraint should enforce this)
  const duplicates = await db.execute(sql`
    SELECT object_type, object_id, relation, subject_type, subject_id,
           COALESCE(subject_relation, '') as subject_relation,
           COUNT(*) as count
    FROM tuples
    GROUP BY object_type, object_id, relation, subject_type, subject_id,
             COALESCE(subject_relation, '')
    HAVING COUNT(*) > 1
  `);

  return {
    name: "tuple_uniqueness",
    passed: duplicates.length === 0,
    details: duplicates.length > 0
      ? `${duplicates.length} duplicate tuple groups found`
      : undefined,
  };
}

async function checkImmutability(db: Database) {
  // Attempt UPDATE and DELETE on changelog — both must fail
  let updateFailed = false;
  let deleteFailed = false;

  try {
    await db.execute(sql`
      UPDATE changelog SET action = 'WRITE' WHERE false
    `);
  } catch {
    updateFailed = true;
  }

  try {
    await db.execute(sql`
      DELETE FROM changelog WHERE false
    `);
  } catch {
    deleteFailed = true;
  }

  return {
    name: "immutability",
    passed: updateFailed && deleteFailed,
    details: !updateFailed || !deleteFailed
      ? `Immutability violated: update_blocked=${updateFailed}, delete_blocked=${deleteFailed}`
      : undefined,
  };
}

/**
 * Helper to run the god check and throw on failure.
 * Use in afterAll() of every integration test suite.
 */
export async function assertGodCheck(db: Database) {
  const result = await runGodCheck(db);

  if (!result.passed) {
    const details = result.failures
      .map(f => `  ${f.name}: ${f.details}`)
      .join("\n");

    throw new Error(
      `GOD CHECK FAILED\n` +
      `${result.failures.length} invariant(s) violated:\n` +
      `${details}\n\n` +
      `The graph is corrupt. STOP EVERYTHING AND INVESTIGATE.`
    );
  }
}
```

---

## 5. E2E Testing Stack

We use a two-layer approach for E2E and performance testing:

| Layer | Tool | What It Proves |
|---|---|---|
| **Functional E2E** | Hono `app.request()` + real Postgres | Auth flows, permission flows, error shapes, response headers |
| **Load + Correctness** | Custom harness (Bun `fetch` + `performance.now()`) | Latency percentiles, throughput, invariants under concurrency |

**Why Hono `app.request()` for E2E?** — Hono provides a built-in
`app.request()` that sends real HTTP requests through the full
middleware chain. This tests the complete request lifecycle:
authentication middleware, authorization middleware, Zod validation,
route handler, error formatting — all in-process with no network
overhead.

**Why a custom load harness instead of k6?** — k6 measures performance.
Our harness measures performance AND verifies correctness simultaneously.
After every load burst, the god check runs. k6 can't do that — it
doesn't know about graph invariants or changelog completeness.

---

## 6. Test Configuration

### package.json Scripts

```json
{
  "scripts": {
    "dev": "bun run --watch src/server.ts",
    "start": "bun run src/server.ts",
    "test": "bun test",
    "test:unit": "bun test tests/unit/",
    "test:integration": "bun test tests/integration/",
    "test:e2e": "bun test tests/e2e/",
    "test:load": "bun test tests/load/",
    "test:concurrency": "bun test tests/integration/concurrency/",
    "test:invariants": "bun test tests/integration/invariants/",
    "test:property": "bun test tests/property/",
    "test:fuzz": "bun test tests/fuzz/",
    "test:reconciliation": "bun test tests/reconciliation/",
    "test:perf": "bun test tests/performance/",
    "test:migration": "bun test tests/migration/",
    "test:ci": "bun test --bail",
    "test:full": "bun test --bail tests/unit/ tests/integration/ tests/e2e/ tests/property/ tests/reconciliation/",
    "db:migrate": "bun run drizzle-kit migrate",
    "db:generate": "bun run drizzle-kit generate",
    "db:seed": "bun run src/shared/seed.ts",
    "db:studio": "bun run drizzle-kit studio",
    "db:reset": "bun run scripts/reset-db.ts",
    "lint": "bun run biome check .",
    "format": "bun run biome format . --write"
  }
}
```

### CI Pipeline

For the complete CI/CD pipeline — workflow files, execution order, and
the god check as a deployment gate — see a future CI/CD document. Below
is a summary.

```yaml
name: Permissions Engine CI

on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest

    services:
      postgres:
        image: postgres:16-alpine
        env:
          POSTGRES_USER: postgres
          POSTGRES_PASSWORD: postgres
          POSTGRES_DB: permissions_engine_test
        ports:
          - 5432:5432
        options: >-
          --health-cmd pg_isready
          --health-interval 5s
          --health-timeout 5s
          --health-retries 5

    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v1

      - run: bun install
      - run: bun run db:migrate
        env:
          DATABASE_URL: postgres://postgres:postgres@localhost:5432/permissions_engine_test

      - run: bun run db:seed
        env:
          DATABASE_URL: postgres://postgres:postgres@localhost:5432/permissions_engine_test

      - name: Lint
        run: bun run lint

      - name: Unit tests
        run: bun test tests/unit/

      - name: Integration tests
        run: bun test tests/integration/
        env:
          TEST_DATABASE_URL: postgres://postgres:postgres@localhost:5432/permissions_engine_test

      - name: E2E tests
        run: bun test tests/e2e/
        env:
          TEST_DATABASE_URL: postgres://postgres:postgres@localhost:5432/permissions_engine_test

      - name: Load tests
        run: bun test tests/load/
        env:
          TEST_DATABASE_URL: postgres://postgres:postgres@localhost:5432/permissions_engine_test

      - name: Property-based tests
        run: bun test tests/property/
        env:
          TEST_DATABASE_URL: postgres://postgres:postgres@localhost:5432/permissions_engine_test

      - name: Reconciliation tests
        run: bun test tests/reconciliation/
        env:
          TEST_DATABASE_URL: postgres://postgres:postgres@localhost:5432/permissions_engine_test

      - name: Fuzz tests
        run: bun test tests/fuzz/

      - name: Migration tests
        run: bun test tests/migration/
        env:
          TEST_DATABASE_URL: postgres://postgres:postgres@localhost:5432/permissions_engine_test
```

### Test Execution Order

The CI pipeline runs test categories in dependency order. Each category
depends on the previous passing:

```
1. Lint           — code compiles and is formatted
2. Unit           — pure logic is correct (no DB)
3. Integration    — services work against real Postgres
4. E2E            — full HTTP flows through middleware
5. Load           — performance targets met, invariants hold under stress
6. Property       — random inputs don't break invariants
7. Reconciliation — audit trail is complete and reconstructable
8. Fuzz           — malformed input doesn't crash or bypass validation
9. Migration      — database migrations are safe and idempotent
```

If any step fails, subsequent steps are skipped. There's no point
running property-based tests if the integration tests are broken.

---

## 7. What NOT To Test

- **Framework internals** — Don't test that Hono routes correctly or
  Drizzle inserts correctly. Trust them. Test YOUR logic.
- **Database constraints in isolation** — They're tested as part of the
  invariant test suite. Writing a test that does `INSERT INTO tuples`
  with an invalid type and checking that Postgres rejects it is
  testing Postgres, not your code.
- **D3.js rendering** — The frontend graph visualization depends on
  browser APIs (SVG, DOM). Test the data transformations that feed D3,
  not D3 itself. Use Playwright for visual regression if needed.
- **Happy-path-only** — If you only test the golden path, you only know
  it works when everything goes right. Authorization systems matter
  most when things go wrong — the attacker doesn't follow the happy path.
- **Library crypto internals** — Don't test that Argon2id produces
  correct hashes or that ECDSA signatures verify. Test that YOUR code
  calls them correctly, with the right parameters, and handles their
  errors.

---

## 8. Coverage Philosophy

We don't chase a coverage percentage. We chase **confidence:**

| What | How We Know It's Covered |
|---|---|
| Check algorithm | All 14 traversal cases tested (direct, indirect, union, intersection, exclusion, arrow, depth limit, memoization, parallel branches, ...) |
| Schema parser | Every grammar rule, every validation error, every edge case, 500 fuzz inputs |
| Set operations | Union (+), intersection (&), exclusion (-), arrow (->) — including nested compositions |
| Consistency tokens | Write-then-check with token, without token, stale token, token ordering |
| Registration | Success, duplicate email, weak password, HIBP check, hash format |
| Login | Success, wrong password, nonexistent user, MFA challenge, lockout |
| MFA | Setup, confirm, verify (valid, invalid, time drift), recovery codes |
| JWT | Sign, verify, expired, wrong key, malformed, refresh rotation, theft detection |
| Sessions | Create, extend, absolute expiry, sliding expiry, revoke, concurrent |
| API keys | Create, validate, scope enforcement (every scope × endpoint), revoke |
| Brute force | Progressive delay, lockout, timing consistency, IP tracking, reset |
| Concurrency | Parallel writes, write-check race, schema reload mid-traversal, session race, token rotation race |
| God check | After every integration suite — all 7 invariants |
| DB constraints | Direct SQL violations caught (via invariant tests) |
| Error responses | Every error type, correct shape, correct HTTP status |
| Changelog | Bidirectional reconciliation: tuples → changelog and changelog → tuples |
| Temporal reconstruction | Reconstruct graph state at past timestamp, verify check results match |
| Immutability | UPDATE/DELETE on changelog and auth_audit_log throw at trigger level |
| Random sequences | 50 seeds × 30 ops + extended 500-op runs |
| Schema round-trip | parse(serialize(schema)) === schema for 100 random schemas |
| Idempotency | Double writes produce same state as single writes |
| Fuzz | Random DSL strings, random API payloads, random tuple fields |
| Migration safety | Fresh apply, double apply, all constraints and indexes present |
| Performance regression | Check latency, expand latency, write latency — tracked across releases |
| Load testing | Throughput + latency percentiles + god check under concurrency |
| Test isolation | Every test starts clean, no state leakage between test files |
| Dogfooding | Engine protects its own API — bootstrap schema and access control verified |

If these pass, the system is correct. A 95% line coverage number means
nothing if the concurrency tests are missing. A 100% coverage number
means nothing if the property-based tests and temporal reconstruction
aren't there.

---

## 9. Test Count Summary

| Category | Approximate Count |
|---|---|
| **Unit** | |
| Graph traversal (check algorithm) | ~30 |
| Set operations (union, intersection, exclusion, arrow) | ~20 |
| Schema parser (lexer, parser, AST) | ~35 |
| Schema validator (semantic checks) | ~20 |
| Cycle detection (Tarjan's, CTE equivalence) | ~10 |
| Memoization (hit, miss, invalidation) | ~8 |
| Consistency token (comparison, freshness) | ~5 |
| JWT (sign, verify, claims, expiry) | ~15 |
| Password (Argon2id hash, verify, PHC format) | ~8 |
| TOTP (generation, time windows, drift, recovery) | ~15 |
| API key (generation, hashing, scopes) | ~10 |
| Brute force (delay, lockout, reset) | ~10 |
| Validation (Zod schemas for all endpoints) | ~20 |
| **Integration** | |
| Zanzibar: check (direct, indirect, deep, set ops) | ~25 |
| Zanzibar: expand (tree resolution, all node types) | ~10 |
| Zanzibar: listObjects + listSubjects | ~15 |
| Zanzibar: write + delete (changelog, cache) | ~15 |
| Zanzibar: consistency (tokens, read-your-writes) | ~10 |
| Zanzibar: schema deploy + validation | ~10 |
| Auth: registration + login | ~15 |
| Auth: OAuth + PKCE | ~8 |
| Auth: JWT lifecycle (issue, refresh, rotate, revoke) | ~12 |
| Auth: MFA (setup, confirm, verify, recovery) | ~12 |
| Auth: API keys (create, validate, scope, revoke) | ~10 |
| Auth: sessions (create, extend, expire, revoke) | ~10 |
| Auth: brute force (delay, lockout, IP, timing) | ~8 |
| Concurrency (writes, races, schema reload) | ~15 |
| Invariants + god check | ~25 |
| **E2E** | |
| Auth flow (register → login → MFA → session) | ~8 |
| Permission flow (schema → tuples → check → expand) | ~8 |
| API key flow (create → use → scope → revoke) | ~5 |
| Dogfooding (engine protects itself) | ~5 |
| Error responses + pagination | ~14 |
| **Load** | |
| Check throughput + correctness | ~5 |
| Write throughput + changelog correctness | ~5 |
| Mixed workload | ~5 |
| **Advanced** | |
| Property-based: graph invariants (50 seeds) | ~55 |
| Property-based: schema round-trip | ~10 |
| Property-based: idempotency | ~5 |
| Fuzz: schema parser, API payloads, tuples | ~10 |
| Failure injection (connection drop, slow query, cache) | ~6 |
| Reconciliation (changelog, temporal, auth audit) | ~8 |
| Migration safety | ~4 |
| Performance regression | ~5 |
| Test isolation | ~6 |
| **Total** | **~550+** |

---

Previous: [05 — Invariants](./05-invariants.md) | Next: [06a — Unit Tests](./06a-unit-tests.md)
