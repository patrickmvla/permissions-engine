# Zanzibar Engine — Deep Dive

This document covers the internals of the permission engine: the check
algorithm, graph traversal strategies, schema parsing, caching, and
consistency enforcement.

If [01 — Core Concepts](./01-core-concepts.md) explained WHAT Zanzibar
does, this document explains HOW we build it.

---

## 1. Data Model

### Tuples Table

The core table. Every relationship in the system is a row here.

```sql
CREATE TABLE tuples (
  id              TEXT PRIMARY KEY,        -- tup_<ULID>
  object_type     TEXT NOT NULL,           -- "document", "team", "folder"
  object_id       TEXT NOT NULL,           -- "budget", "finance", "reports"
  relation        TEXT NOT NULL,           -- "owner", "editor", "member"
  subject_type    TEXT NOT NULL,           -- "user", "team", "org"
  subject_id      TEXT NOT NULL,           -- "alice", "finance", "acme"
  subject_relation TEXT,                   -- NULL for direct refs, "member" for subject sets
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by      TEXT NOT NULL,           -- actor who wrote this tuple

  UNIQUE (object_type, object_id, relation, subject_type, subject_id, subject_relation)
);
```

The `UNIQUE` constraint enforces tuple identity. Writing the same tuple
twice is a no-op (we use `INSERT ... ON CONFLICT DO NOTHING`).

Subject sets are encoded in three columns:
- Direct reference `user:alice` → `subject_type='user'`, `subject_id='alice'`, `subject_relation=NULL`
- Subject set `team:finance#member` → `subject_type='team'`, `subject_id='finance'`, `subject_relation='member'`

### Indexes

```sql
-- Primary lookup: "what relations does this object have?"
CREATE INDEX idx_tuples_object ON tuples (object_type, object_id, relation);

-- Reverse lookup: "what objects does this subject have relations to?"
CREATE INDEX idx_tuples_subject ON tuples (subject_type, subject_id, subject_relation);

-- Exact tuple lookup (for writes/deletes)
CREATE INDEX idx_tuples_exact ON tuples (
  object_type, object_id, relation, subject_type, subject_id, subject_relation
);
```

The forward index powers `check()` and `expand()`. The reverse index
powers `listObjects()` and `listSubjects()`. These are the two
directions of graph traversal.

### Changelog Table

Append-only audit trail. Every tuple write and delete produces a row.

```sql
CREATE TABLE changelog (
  id              TEXT PRIMARY KEY,        -- chg_<ULID>
  timestamp       TIMESTAMPTZ NOT NULL DEFAULT now(),
  action          TEXT NOT NULL CHECK (action IN ('WRITE', 'DELETE')),
  object_type     TEXT NOT NULL,
  object_id       TEXT NOT NULL,
  relation        TEXT NOT NULL,
  subject_type    TEXT NOT NULL,
  subject_id      TEXT NOT NULL,
  subject_relation TEXT,
  actor           TEXT NOT NULL,           -- who performed the action
  txn_id          BIGINT NOT NULL DEFAULT txid_current(),
  metadata        JSONB                    -- optional context
);

-- No UPDATE or DELETE triggers allowed
-- Enforced by a BEFORE UPDATE OR DELETE trigger that raises an exception
```

The `txn_id` column captures PostgreSQL's transaction ID
([`txid_current()`](https://www.postgresql.org/docs/current/functions-info.html#FUNCTIONS-PG-SNAPSHOT)).
This is returned to clients as the consistency token.

### Schema Storage

```sql
CREATE TABLE schema_definitions (
  id              TEXT PRIMARY KEY,        -- sch_<ULID>
  version         INTEGER NOT NULL,
  schema_dsl      TEXT NOT NULL,           -- raw DSL text
  parsed          JSONB NOT NULL,          -- parsed + validated structure
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by      TEXT NOT NULL,
  is_active       BOOLEAN NOT NULL DEFAULT true,

  UNIQUE (version)
);
```

Only one schema is active at a time. Schema updates are versioned. Old
schemas are kept for historical reference but marked `is_active = false`.

---

## 2. The Check Algorithm

The check algorithm is the heart of the engine. It determines whether a
subject has a specific permission on an object by recursively traversing
the relationship graph.

### Pseudocode

```
function check(object, permission, subject, context):
  // Depth guard
  if context.depth > context.maxDepth:
    return DENY  // prevent infinite traversal

  // Memoization
  key = (object, permission, subject)
  if context.memo.has(key):
    return context.memo.get(key)

  // Load schema
  definition = schema.getDefinition(object.type)
  permDef = definition.permissions[permission]

  // If permission references a relation directly, check tuples
  if permDef is RelationRef:
    result = checkRelation(object, permDef.relation, subject, context)

  // If permission is a set operation, evaluate branches
  if permDef is Union:
    result = evaluateUnion(object, permDef.children, subject, context)
  if permDef is Intersection:
    result = evaluateIntersection(object, permDef.children, subject, context)
  if permDef is Exclusion:
    result = evaluateExclusion(object, permDef.base, permDef.subtract, subject, context)

  context.memo.set(key, result)
  return result


function checkRelation(object, relation, subject, context):
  // Direct check: is there a tuple (object, relation, subject)?
  if tupleExists(object, relation, subject):
    return ALLOW

  // Indirect check: find all subject sets for this relation
  subjectSets = getTuplesWithSubjectSets(object, relation)
  for each tuple in subjectSets:
    // tuple.subject is like team:finance#member
    // Recurse: check if our subject is in that set
    result = check(
      { type: tuple.subject_type, id: tuple.subject_id },
      tuple.subject_relation,  // "member"
      subject,
      context.withIncrementedDepth()
    )
    if result == ALLOW:
      return ALLOW  // short-circuit

  return DENY


function evaluateUnion(object, children, subject, context):
  // ANY child returning ALLOW → ALLOW (short-circuit)
  for each child in children:
    if check(object, child, subject, context) == ALLOW:
      return ALLOW
  return DENY


function evaluateIntersection(object, children, subject, context):
  // ALL children must return ALLOW
  for each child in children:
    if check(object, child, subject, context) == DENY:
      return DENY  // short-circuit
  return ALLOW


function evaluateExclusion(object, base, subtract, subject, context):
  // base ALLOW AND subtract DENY → ALLOW
  if check(object, base, subject, context) == DENY:
    return DENY
  if check(object, subtract, subject, context) == ALLOW:
    return DENY  // excluded
  return ALLOW
```

### Arrow Evaluation (Tuple-to-Userset)

The arrow operator `parent->view` requires special handling. It's a
two-step traversal:

```
function evaluateArrow(object, fromRelation, computedPermission, subject, context):
  // Step 1: Find all objects reachable via fromRelation
  targets = getTuples(object, fromRelation)
  // targets: [{ type: "folder", id: "reports" }, ...]

  // Step 2: For each target, check if subject has computedPermission
  for each target in targets:
    if check(target, computedPermission, subject, context) == ALLOW:
      return ALLOW  // short-circuit
  return DENY
```

For `document:budget` with `view = parent->view`:
1. Find tuples: `⟨document:budget, parent, folder:reports⟩`
2. Recurse: `check(folder:reports, view, user:alice)`
3. Now we're evaluating `folder.view = owner + viewer` on `folder:reports`

This is where the graph can get deep. The arrow follows one edge, then
re-enters the full check algorithm on a different object.

### Optimization: Parallel Branch Resolution

For union operations, branches are independent. We resolve them
concurrently:

```typescript
async function evaluateUnion(
  object: ObjectRef,
  children: PermissionRef[],
  subject: SubjectRef,
  context: TraversalContext
): Promise<CheckResult> {
  // Launch all branches concurrently
  const results = await Promise.allSettled(
    children.map(child => check(object, child, subject, context))
  );

  // Short-circuit: if any resolved to ALLOW, return ALLOW
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value === 'ALLOW') {
      return 'ALLOW';
    }
  }

  return 'DENY';
}
```

In practice, we use a custom `raceToAllow()` that resolves as soon as
any branch returns ALLOW, cancelling the remaining branches. This is
the strategy described in the Zanzibar paper (Section 3.2) for reducing
tail latency.

---

## 3. The Expand Algorithm

Expand returns the full permission resolution tree. Unlike check, it
doesn't short-circuit — it must enumerate ALL paths.

```
function expand(object, permission):
  definition = schema.getDefinition(object.type)
  permDef = definition.permissions[permission]

  if permDef is RelationRef:
    subjects = getAllSubjects(object, permDef.relation)
    return LeafNode(relation: permDef.relation, subjects: subjects)

  if permDef is Union:
    children = permDef.children.map(child => expand(object, child))
    return UnionNode(children: children)

  if permDef is Intersection:
    children = permDef.children.map(child => expand(object, child))
    return IntersectionNode(children: children)

  if permDef is Exclusion:
    base = expand(object, permDef.base)
    subtract = expand(object, permDef.subtract)
    return ExclusionNode(base: base, subtract: subtract)

  if permDef is Arrow:
    targets = getTuples(object, permDef.fromRelation)
    children = targets.map(t => expand(t, permDef.computedPermission))
    return ArrowNode(
      fromRelation: permDef.fromRelation,
      computedPermission: permDef.computedPermission,
      children: children
    )
```

The output is a tree that the frontend renders as a visual breakdown:

```json
{
  "operation": "union",
  "permission": "view",
  "children": [
    {
      "type": "relation",
      "relation": "owner",
      "subjects": [
        { "type": "user", "id": "alice", "direct": true }
      ]
    },
    {
      "type": "relation",
      "relation": "editor",
      "subjects": [
        { "type": "user", "id": "bob", "direct": true },
        {
          "type": "subject_set",
          "ref": "team:finance#member",
          "resolved_subjects": [
            { "type": "user", "id": "alice" },
            { "type": "user", "id": "dave" }
          ]
        }
      ]
    },
    {
      "type": "arrow",
      "from_relation": "parent",
      "computed_permission": "view",
      "targets": [
        {
          "object": "folder:reports",
          "tree": { "...recursive expand..." }
        }
      ]
    }
  ]
}
```

---

## 4. ListObjects Algorithm

ListObjects answers: "which objects of type T can subject S access with
permission P?" This is the reverse of check — instead of testing one
(object, subject) pair, it scans all objects.

### Naive Approach (Expensive)

```
function listObjects(subject, permission, objectType):
  allObjects = getAllObjectsOfType(objectType)
  return allObjects.filter(obj => check(obj, permission, subject) == ALLOW)
```

This is `O(n)` in the number of objects. Unacceptable for large datasets.

### Optimized Approach: Reverse Graph Traversal

Instead of checking every object, we start from the subject and walk the
graph backwards to find reachable objects:

```
function listObjects(subject, permission, objectType):
  // Step 1: Find all tuples where subject is a direct member
  directTuples = query(
    SELECT * FROM tuples
    WHERE subject_type = $subject.type
      AND subject_id = $subject.id
  )

  // Step 2: For each tuple, check if the relation grants the permission
  reachable = Set()
  for each tuple in directTuples:
    if tuple.object_type == objectType:
      if permissionIncludesRelation(objectType, permission, tuple.relation):
        reachable.add(tuple.object)
    else:
      // This might be a group membership — walk up
      parentTuples = query(
        SELECT * FROM tuples
        WHERE subject_type = $tuple.object_type
          AND subject_id = $tuple.object_id
          AND subject_relation = $tuple.relation
      )
      // Recurse...
```

This is still expensive for large graphs. We paginate results with
cursors and enforce a `limit` parameter (default 100, max 1000).

SpiceDB's approach (documented in their
[ListObjects design doc](https://authzed.com/docs/spicedb/concepts/commands#listobjects))
combines reverse traversal with forward verification: find candidates
via reverse walk, then verify each candidate with a check call. We use
the same strategy.

---

## 5. Schema Parser

The schema DSL is parsed into an AST (Abstract Syntax Tree) that the
engine uses for permission evaluation.

### Grammar (Simplified BNF)

```
schema          = definition*
definition      = "definition" IDENTIFIER "{" body "}"
body            = (relation | permission)*
relation        = "relation" IDENTIFIER ":" type_list
permission      = "permission" IDENTIFIER "=" expression
type_list       = type_ref ("|" type_ref)*
type_ref        = IDENTIFIER ("#" IDENTIFIER)?
expression      = term (("+"|"-"|"&") term)*
term            = IDENTIFIER | IDENTIFIER "->" IDENTIFIER | "(" expression ")"
IDENTIFIER      = [a-z_][a-z0-9_]*
```

### Parsing Pipeline

```
DSL text
  → Lexer (tokenize)
  → Parser (build AST)
  → Validator (semantic checks)
  → Compiled schema (ready for engine)
```

**Lexer:** Splits the DSL text into tokens: `DEFINITION`, `RELATION`,
`PERMISSION`, `IDENTIFIER`, `COLON`, `PIPE`, `PLUS`, `MINUS`,
`AMPERSAND`, `ARROW`, `LBRACE`, `RBRACE`, `LPAREN`, `RPAREN`.

**Parser:** Recursive descent parser. Produces an AST:

```typescript
type SchemaAST = {
  definitions: Map<string, DefinitionNode>;
};

type DefinitionNode = {
  name: string;
  relations: Map<string, RelationNode>;
  permissions: Map<string, PermissionNode>;
};

type RelationNode = {
  name: string;
  allowedTypes: TypeRef[]; // [{ type: "user" }, { type: "team", relation: "member" }]
};

type PermissionNode = {
  name: string;
  expression: Expression;
};

type Expression =
  | { kind: "relation_ref"; relation: string }
  | { kind: "union"; children: Expression[] }
  | { kind: "intersection"; children: Expression[] }
  | { kind: "exclusion"; base: Expression; subtract: Expression }
  | { kind: "arrow"; fromRelation: string; computedPermission: string };
```

**Validator:** Semantic analysis after parsing. Catches errors that the
grammar allows but are logically invalid:

1. **Type existence:** Every type referenced in a relation must be defined.
   `relation editor: nonexistent_type` → error.
2. **Relation existence:** Every relation referenced in a permission must
   be defined on the same type. `permission edit = nonexistent_relation` → error.
3. **Subject set validity:** `team#member` requires that `team` has a
   `member` relation. `team#nonexistent` → error.
4. **Arrow validity:** `parent->view` requires that the type referenced
   by the `parent` relation has a `view` permission. `parent->nonexistent` → error.
5. **Permission cycle detection:** `permission a = b` + `permission b = a`
   would cause infinite recursion during check evaluation. Detected via
   topological sort of the permission dependency graph.
6. **Self-referential arrows:** `relation parent: document` on `document`
   where `permission view = parent->view` is allowed (recursive
   hierarchies are valid) but flagged as requiring depth limits during
   traversal.

The parser is implemented by hand (not with a parser generator). For a
schema this small, a recursive descent parser is simpler and more
debuggable than a grammar toolkit like
[Chevrotain](https://chevrotain.io/docs/) or
[nearley](https://nearley.js.org/). The entire parser is ~400 lines.

---

## 6. Caching

The engine uses two layers of caching:

### Layer 1: Request-Scoped Memoization

Within a single check call, the same sub-query can appear multiple times
(especially with unions that share branches). The traversal context
carries a `Map<string, CheckResult>` that caches intermediate results.

```typescript
type TraversalContext = {
  memo: Map<string, CheckResult>;  // key: "object|relation|subject"
  depth: number;
  maxDepth: number;
  consistencyToken?: bigint;
};
```

This is cheap (lives for one request) and prevents redundant database
queries within a single traversal. Every check call gets a fresh memo.

### Layer 2: Tuple Cache (Cross-Request)

Frequently accessed tuples are cached in-memory with a bounded LRU
(Least Recently Used) cache. The cache key is `(object_type, object_id,
relation)` and the value is the set of tuples matching that key.

```typescript
const tupleCache = new LRUCache<string, Tuple[]>({
  max: 10_000,      // max entries
  ttl: 60_000,      // 60 second TTL
});
```

Cache invalidation:
- When a tuple is written or deleted, the cache entry for its
  `(object_type, object_id, relation)` key is evicted.
- When a schema is updated, the entire cache is flushed.
- Consistency tokens bypass the cache: if a check includes a token newer
  than the cache entry's timestamp, the cache is skipped and the database
  is queried directly.

We do NOT cache check results across requests. Caching "alice can edit
document:budget" is dangerous because a tuple change anywhere in the
graph could invalidate it, and computing the invalidation set is as
expensive as the check itself. The Zanzibar paper (Section 3.3) confirms
this: Google caches tuple data, not check results.

---

## 7. Consistency Token Implementation

Every tuple write returns a consistency token. The token is the
PostgreSQL transaction ID (`txid_current()`).

### Write Path

```typescript
async function writeTuples(tuples: TupleWrite[], actor: string): Promise<WriteResult> {
  return db.transaction(async (tx) => {
    // Insert tuples
    for (const tuple of tuples) {
      await tx.insert(tuplesTable).values(tuple).onConflictDoNothing();
    }

    // Write changelog entries
    for (const tuple of tuples) {
      await tx.insert(changelogTable).values({
        action: 'WRITE',
        ...tuple,
        actor,
      });
    }

    // Get the transaction ID
    const [{ txn_id }] = await tx.execute(sql`SELECT txid_current() as txn_id`);

    return { writtenAt: txn_id };
  });
}
```

### Check Path

```typescript
async function check(
  object: ObjectRef,
  permission: string,
  subject: SubjectRef,
  consistencyToken?: bigint
): Promise<CheckResult> {
  const context: TraversalContext = {
    memo: new Map(),
    depth: 0,
    maxDepth: 25,
    consistencyToken,
  };

  return evaluatePermission(object, permission, subject, context);
}

async function tupleExists(
  object: ObjectRef,
  relation: string,
  subject: SubjectRef,
  context: TraversalContext
): Promise<boolean> {
  // If consistency token is provided and newer than cache,
  // bypass cache and query database directly
  if (context.consistencyToken && !cacheIsFreshEnough(cacheKey, context.consistencyToken)) {
    return queryDatabase(object, relation, subject);
  }

  return queryWithCache(object, relation, subject);
}
```

PostgreSQL's MVCC guarantees that `txid_current()` returns a
monotonically increasing value. A check with `consistencyToken = T`
is guaranteed to see all writes committed with `txid <= T`, because
those writes are visible to any snapshot taken after `T` committed.

See [PostgreSQL MVCC documentation](https://www.postgresql.org/docs/current/mvcc-intro.html)
and [Transaction ID wraparound](https://www.postgresql.org/docs/current/routine-vacuuming.html#VACUUM-FOR-WRAPAROUND)
for implementation details.

---

## 8. Cycle Detection

Cycles in the relationship graph would cause the check algorithm to loop
infinitely. We prevent cycles at two levels:

### Level 1: Depth Limit (Runtime)

Every traversal context has a `maxDepth` (default 25). If the check
algorithm exceeds this depth, it returns DENY. This is a safety net, not
the primary defense.

### Level 2: Cycle Prevention (Write Time)

When a tuple with a structural relation (`parent`, `owner`, or any
relation marked as hierarchical in the schema) is written, we check for
cycles before committing:

```sql
-- Check if adding (folder:A, parent, folder:B) would create a cycle
-- by traversing from B upward to see if we reach A
WITH RECURSIVE ancestors AS (
  -- Start from the subject (folder:B)
  SELECT object_type, object_id
  FROM tuples
  WHERE subject_type = 'folder'
    AND subject_id = 'B'
    AND relation = 'parent'

  UNION ALL

  -- Walk up the parent chain
  SELECT t.object_type, t.object_id
  FROM tuples t
  JOIN ancestors a ON t.subject_type = a.object_type
                   AND t.subject_id = a.object_id
                   AND t.relation = 'parent'
)
SELECT EXISTS (
  SELECT 1 FROM ancestors
  WHERE object_type = 'folder' AND object_id = 'A'
) AS would_create_cycle;
```

If `would_create_cycle` is true, the write is rejected with a
`CycleDetectedError` (HTTP 409).

For full-graph validation (run in the god check), we use Tarjan's
strongly connected components algorithm
([Tarjan, 1972](https://doi.org/10.1137/0201010)), which detects ALL
cycles in `O(V + E)` time.

---

## 9. Performance Targets

Based on Zanzibar paper benchmarks and SpiceDB's published performance:

| Operation | Target (p50) | Target (p99) | Notes |
|---|---|---|---|
| check (direct) | < 2ms | < 10ms | Single tuple lookup |
| check (1 hop) | < 5ms | < 25ms | One subject set resolution |
| check (deep, 5+ hops) | < 20ms | < 100ms | With memoization |
| expand | < 50ms | < 500ms | Full tree, no short-circuit |
| writeTuples (single) | < 5ms | < 20ms | Insert + changelog + cache invalidation |
| writeTuples (batch 100) | < 50ms | < 200ms | Atomic batch |
| listObjects | < 100ms | < 1s | Paginated, max 100 results |

These are measured end-to-end from the HTTP handler. Database latency
dominates — the TypeScript overhead is negligible for graph operations.

---

## 10. Testing the Engine

The engine's tests follow the same TDD methodology as the payment engine.
Key test categories:

### Check Algorithm Tests

```
Direct access (tuple exists)                          → ALLOW
No access (no matching tuple)                         → DENY
Indirect via subject set (1 hop)                      → ALLOW
Indirect via subject set (3 hops)                     → ALLOW
Union: one branch allows                              → ALLOW
Union: no branches allow                              → DENY
Intersection: all branches allow                      → ALLOW
Intersection: one branch denies                       → DENY
Exclusion: base allows, subtract denies               → ALLOW
Exclusion: base allows, subtract also allows          → DENY (excluded)
Arrow: parent grants permission                       → ALLOW
Arrow: parent doesn't grant permission                → DENY
Depth limit exceeded                                  → DENY
Memoization prevents duplicate queries                → verify query count
Parallel branch resolution                            → verify concurrency
```

### Consistency Tests

```
Write then check (same connection)                    → sees the write
Write then check (with consistency token)             → sees the write
Write then check (without token, different snapshot)  → may not see write
Cache invalidation after write                        → next check sees write
Schema update invalidates cache                       → next check uses new schema
```

### God Check Tests

Run after every integration test:
1. Schema-tuple integrity → 0 violations
2. No cycles in hierarchical relations → 0 cycles
3. Changelog completeness → 0 orphaned tuples
4. Check determinism → N identical results

---

Previous: [02 — Architecture](./02-architecture.md) | Next: [02b — Authentication System](./02b-authentication.md)
