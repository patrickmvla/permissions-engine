# Invariants — The Laws That Must Never Break

An invariant is a condition that must ALWAYS be true, no matter what. If
any of these are violated, the system is in a corrupt state. These are
the rules you'd wake someone up at 3am for if they broke.

The permissions engine has two classes of invariants: **graph invariants**
(the Zanzibar engine) and **auth invariants** (the authentication system).
Both are tested continuously and enforced at multiple levels.

---

# Graph Invariants

## 1. Schema-Tuple Integrity

```
Every tuple in the tuples table must conform to the active schema.
No orphaned types. No invalid relations. No disallowed subject types.
```

**Formally:**
```
∀ tuple ∈ tuples:
  tuple.object_type ∈ schema.defined_types
  ∧ tuple.relation ∈ schema.relations(tuple.object_type)
  ∧ (tuple.subject_type, tuple.subject_relation) ∈ schema.allowed_subjects(tuple.object_type, tuple.relation)
```

**Why:** If a tuple references a type or relation that doesn't exist in
the schema, the check algorithm can't resolve it. It's a dangling
reference — the graph contains edges that the engine doesn't know how
to traverse. Depending on implementation, this could silently deny
access (tuple is ignored) or crash (undefined lookup).

**Enforced at:**
- **Write time:** Every tuple in a `write` request is validated against
  the active schema before insertion. Invalid tuples → 400 with details.
- **Schema deploy:** Before activating a new schema, all existing tuples
  are checked for compatibility. Orphaned tuples → warning in response.
- **God check:** Full-table scan after integration tests.

**SQL verification:**
```sql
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
        AND (
          t.subject_relation IS NULL
            AND t.subject_type = ANY(
              SELECT jsonb_array_elements_text(rel->'allowed_types')
            )
          OR t.subject_relation IS NOT NULL
            AND (t.subject_type || '#' || t.subject_relation) = ANY(
              SELECT jsonb_array_elements_text(rel->'allowed_types')
            )
        )
    )
);
-- Must return 0 rows.
```

**What happens if violated:** `GraphCorruptionError` (500). The
integration test suite halts. In production, this would trigger an
alert — tuples that don't match the schema indicate either a schema
deployment bug or a direct database modification that bypassed the API.

---

## 2. Acyclicity of Hierarchical Relations

```
Relations that represent structural containment (parent, owner, member
of org) must form a DAG. No cycles.
```

**Formally:**
```
Let G_h = (V, E_h) where E_h = { (a, b) | ⟨a, r, b⟩ ∈ tuples, r ∈ hierarchical_relations }
G_h must be acyclic.
```

**Why:** The check algorithm follows arrows: `view = parent->view` means
"find the parent, then check if the subject can view the parent." If
`folder:A` is a parent of `folder:B` and `folder:B` is a parent of
`folder:A`, the algorithm follows the parent chain infinitely.

The depth limit (default 25) is a safety net that catches this at
runtime, but it's not the primary defense. A cycle means the graph is
semantically wrong — a folder can't be inside itself.

**Enforced at:**
- **Write time:** When a tuple with a hierarchical relation is written,
  a cycle detection query runs before committing. If the write would
  create a cycle → 409 `cycle_detected`.
- **God check:** Full-graph cycle detection via Tarjan's SCC algorithm
  ([Tarjan, 1972](https://doi.org/10.1137/0201010)).

**SQL verification (write-time):**
```sql
-- Check if writing ⟨folder:B, parent, folder:A⟩ creates a cycle
-- by traversing from A upward to see if we reach B
WITH RECURSIVE ancestors AS (
  SELECT subject_type, subject_id
  FROM tuples
  WHERE object_type = 'folder'
    AND object_id = 'A'
    AND relation = 'parent'

  UNION ALL

  SELECT t.subject_type, t.subject_id
  FROM tuples t
  JOIN ancestors a
    ON t.object_type = a.subject_type
   AND t.object_id = a.subject_id
   AND t.relation = 'parent'
)
SELECT EXISTS (
  SELECT 1 FROM ancestors
  WHERE subject_type = 'folder'
    AND subject_id = 'B'
) AS would_create_cycle;
-- Must be false.
```

**What happens if violated:** At write time → 409 rejection. In god
check → `GraphCorruptionError`. Test suite halts.

---

## 3. Changelog Completeness

```
The tuples table is a materialized view of the changelog.
Every live tuple must have a WRITE entry with no subsequent DELETE.
Every deleted tuple must have a DELETE entry after its last WRITE.
```

**Formally:**
```
∀ tuple ∈ tuples:
  ∃ entry ∈ changelog:
    entry.action = 'WRITE'
    ∧ entry matches tuple on all 6 semantic columns
    ∧ ¬∃ later_entry ∈ changelog:
        later_entry.action = 'DELETE'
        ∧ later_entry matches tuple
        ∧ later_entry.timestamp > entry.timestamp

∀ tuple ∉ tuples (deleted):
  the latest changelog entry matching this tuple has action = 'DELETE'
```

**Why:** The changelog is the authoritative history. If a tuple exists
without a corresponding WRITE, it was created outside the API (direct
database insert). If a WRITE exists without a corresponding tuple, the
deletion wasn't recorded. Either case means the audit trail is broken —
you can't reconstruct the permission state at an arbitrary point in time.

**Enforced at:**
- **Application level:** `writeTuples()` and `deleteTuples()` always
  write tuples and changelog entries in the same transaction. They
  commit atomically or not at all.
- **Database level:** PostgreSQL transaction guarantees atomicity.
- **God check:** Full reconciliation after integration tests.

**SQL verification:**
```sql
-- Tuples without a matching WRITE in changelog
SELECT t.id, t.object_type, t.object_id, t.relation,
       t.subject_type, t.subject_id, t.subject_relation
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
    AND NOT EXISTS (
      SELECT 1 FROM changelog c2
      WHERE c2.action = 'DELETE'
        AND c2.object_type = c.object_type
        AND c2.object_id = c.object_id
        AND c2.relation = c.relation
        AND c2.subject_type = c.subject_type
        AND c2.subject_id = c.subject_id
        AND COALESCE(c2.subject_relation, '') = COALESCE(c.subject_relation, '')
        AND c2.timestamp > c.timestamp
    )
);
-- Must return 0 rows.
```

---

## 4. Check Determinism

```
Given the same tuples, the same schema, and the same query,
check() must always return the same result.
```

**Formally:**
```
∀ (object, permission, subject):
  let tuples = snapshot(T)
  let schema = active_schema(T)
  check(object, permission, subject, tuples, schema) at T₁
    = check(object, permission, subject, tuples, schema) at T₂
  for all T₁, T₂ where tuples and schema are unchanged
```

**Why:** Non-determinism in permission checks is a security vulnerability.
If `check(document:secret, view, user:mallory)` returns ALLOW on one
call and DENY on the next — with no data changes — then either:
1. The algorithm has a concurrency bug (race condition in traversal)
2. The cache is corrupt (serving stale or incorrect results)
3. The memoization is broken (different traversal paths on same input)

Any of these means the engine is unreliable and cannot be trusted for
authorization decisions.

**Enforced at:**
- **Test level:** Run the same check query `N` times (default 100) in
  sequence, assert all results are identical.
- **Test level:** Run the same check query `M` times (default 50)
  concurrently (`Promise.all`), assert all results are identical.

**What happens if violated:** The test fails. This is a bug in the
engine — investigate immediately. Likely causes: unsynchronized cache
access, non-deterministic iteration order in the traversal, or a
database isolation issue.

---

## 5. Consistency Token Monotonicity

```
Consistency tokens are monotonically increasing.
A check with token T is guaranteed to see all writes with token ≤ T.
```

**Formally:**
```
∀ write W returning token T_w:
∀ check C with token T_c where T_c ≥ T_w:
  the data snapshot used by C includes W
```

**Why:** This is the foundation of the zookie/consistency model. If
tokens don't guarantee monotonic visibility, clients can't rely on
read-your-writes consistency. The new enemy problem (see
[01-core-concepts.md §8](./01-core-concepts.md)) becomes possible
even with tokens.

**Enforced at:**
- **Database level:** `txid_current()` is monotonically increasing
  within a PostgreSQL instance. This is guaranteed by PostgreSQL's
  MVCC implementation
  ([docs](https://www.postgresql.org/docs/current/mvcc-intro.html)).
- **Test level:** Write a tuple, capture the token, immediately check
  with that token, assert the write is visible.
- **Test level:** Write tuples T₁, T₂, T₃ in sequence. Check with T₂'s
  token. Assert T₁ and T₂ are visible, T₃ may or may not be visible
  (token guarantees at-least-as-fresh, not exactly-as-fresh).

---

## 6. Tuple Uniqueness

```
At most one tuple with the same (object_type, object_id, relation,
subject_type, subject_id, subject_relation) can exist.
Duplicate writes are no-ops, not errors.
```

**Why:** A relationship either exists or it doesn't. "Alice is an editor
of document:budget" is a boolean fact — it can't be "more true" by
writing it twice. Duplicate tuples would inflate `listSubjects` results,
corrupt `expand` trees, and make deletion ambiguous (which copy do you
delete?).

**Enforced at:**
- **Database level:** `UNIQUE` constraint on the 6 semantic columns.
- **Application level:** `INSERT ... ON CONFLICT DO NOTHING`. Duplicate
  writes return success (idempotent) without creating a second row.
- **Test level:** Write the same tuple twice, assert `tuples` count is 1.

---

## 7. Immutability of Changelog and Audit Logs

```
No UPDATE or DELETE on changelog.
No UPDATE or DELETE on auth_audit_log.
INSERT only. Always.
```

**Why:** Same principle as the payment engine's immutable ledger. If
history can be rewritten, you can't prove what happened. Compliance
frameworks (SOC 2, ISO 27001, GDPR Article 30) require tamper-proof
audit trails. An authorization system without a trustworthy audit log
is worthless for compliance.

**Enforced at:**
- **Database level:** `BEFORE UPDATE OR DELETE` trigger that raises an
  exception. Even with direct database access (psql, admin panels), you
  physically cannot update or delete rows.
- **Application level:** No update/delete functions exist for these
  tables. The ORM layer doesn't expose mutation methods.
- **Test level:** Attempt an UPDATE and DELETE via raw SQL, assert both
  throw.

**To correct an error:** You don't. The changelog is a factual record of
what the system did. If a tuple was written incorrectly, delete it (which
creates a DELETE changelog entry) and write the correct one (which
creates a WRITE changelog entry). Both the mistake and the correction
are visible in the history.

---

# Auth Invariants

## 8. Passwords Are Never Stored in Plaintext

```
users.password_hash always contains an Argon2id PHC string.
The original password is never stored, logged, or returned in any response.
```

**Why:** If the database is compromised, plaintext passwords give the
attacker immediate access to all accounts (and likely to the users' other
accounts, since password reuse is rampant). Argon2id with OWASP
parameters (19 MiB memory, 2 iterations) makes brute force impractical —
each guess takes ~100ms, making a dictionary attack take years.

**Enforced at:**
- **Application level:** `register()` and `changePassword()` hash before
  storage. The plaintext password never touches the database layer.
- **Test level:** Read `password_hash` from the database, assert it
  starts with `$argon2id$`.
- **Logging level:** Password fields are stripped from all log output.
  The structured logger has a denylist that includes `password`,
  `password_hash`, `mfa_secret`, `recovery_code`.

---

## 9. Refresh Token Single-Use

```
A refresh token can be consumed exactly once.
Using a consumed token triggers theft detection.
```

**Formally:**
```
∀ token T with consumed_at ≠ NULL:
  any subsequent use of T triggers:
    1. Revoke all tokens in T.family_id
    2. Revoke all sessions for T.user_id
    3. Audit log: token_theft_detected
```

**Why:** Refresh tokens are long-lived (7 days). If an attacker steals
one, they can mint new access tokens indefinitely. Token rotation limits
the window: each token is used once, then invalidated. If both the
attacker and the legitimate user try to use the same token, the second
attempt reveals the theft.

This is the rotation strategy from
[OAuth 2.0 Security BCP §4.14.2](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-security-topics#section-4.14.2).

**Enforced at:**
- **Application level:** `refreshToken()` checks `consumed_at` before
  proceeding. If non-null → revoke family, log theft.
- **Database level:** `consumed_at` is set atomically in the same
  transaction that issues the new token.
- **Test level:** Use a token, then use it again. Assert second use
  returns 401 and all family tokens are revoked.

---

## 10. Session Absolute Expiration

```
A session cannot exceed 24 hours from creation, regardless of activity.
Sliding expiration extends the session but cannot exceed the absolute max.
```

**Formally:**
```
∀ session S:
  S.expires_at ≤ S.created_at + 24 hours

  on activity:
    S.expires_at = min(now() + 30 minutes, S.created_at + 24 hours)
```

**Why:** Sliding expiration alone means an active session never expires.
An attacker with a stolen session cookie could maintain access
indefinitely by keeping the session active. The absolute maximum forces
periodic re-authentication — even legitimate users must prove their
identity at least once per day.

See [OWASP Session Management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html#session-expiration)
for the recommendation of both idle timeout and absolute timeout.

**Enforced at:**
- **Application level:** `extendSession()` computes `min(sliding, absolute)`.
- **Test level:** Create a session, simulate 25 hours of activity,
  assert the session is rejected despite continuous use.

---

## 11. MFA Cannot Be Enabled Without Verification

```
users.mfa_enabled is only set to true AFTER the user successfully
submits a valid TOTP code during setup.
```

**Why:** If MFA is enabled at secret generation time (before the user
scans the QR code and verifies it works), a failure to scan correctly
would lock the user out permanently. They'd have an MFA requirement
they can't satisfy.

**Enforced at:**
- **Application level:** `setupMFA()` stores the secret but sets
  `mfa_enabled = false`. Only `confirmMFA()` sets it to `true` after
  verifying a TOTP code.
- **Test level:** Call setup, assert `mfa_enabled = false`. Call confirm
  with valid code, assert `mfa_enabled = true`. Call confirm with
  invalid code, assert `mfa_enabled` remains `false`.

---

## 12. API Key Scopes Are Enforced on Every Request

```
An API key can only access endpoints covered by its scopes.
Scope validation happens on every request, not just at key creation.
```

**Why:** If scopes are only checked at creation time and cached, a scope
revocation (changing the key's scopes) wouldn't take effect until the
cache expires. Every request must validate the key's current scopes
against the database.

**Scope → endpoint mapping:**

| Scope | Endpoints |
|---|---|
| `check` | `POST /check`, `POST /expand` |
| `read` | `POST /read`, `POST /list-objects`, `POST /list-subjects` |
| `write` | `POST /write` (tuples) |
| `schema` | `POST /schema` |
| `admin` | All of the above + user management + audit access |

**Enforced at:**
- **Middleware level:** The `authorize` middleware checks the key's scopes
  against the requested endpoint on every request.
- **Test level:** Create a key with `check` scope, attempt a `write`
  call, assert 403.

---

## 13. Brute Force Timing Consistency

```
Login response time must be the same whether the email exists or not.
An attacker must not be able to enumerate valid emails via timing.
```

**Why:** If `login("nonexistent@acme.com")` returns in 1ms (fast fail,
no password hash) and `login("alice@acme.com")` returns in 100ms
(Argon2id verification), an attacker can distinguish existing accounts
from non-existing ones by measuring response time.

**Enforced at:**
- **Application level:** When the email doesn't exist, the server still
  runs `argon2.verify(DUMMY_HASH, password)` before returning 401. This
  makes the response time identical for both cases.
- **Application level:** The error message is the same for "user not
  found" and "wrong password": `"Invalid credentials"`. No distinction.
- **Test level:** Measure response time for valid-email-wrong-password
  and invalid-email. Assert they're within the same order of magnitude.

---

## 14. Password Change Revokes All Other Sessions

```
When a user changes their password, all sessions except the current
one are revoked. All refresh token families are revoked.
```

**Why:** If someone changes their password because they suspect
compromise, the old sessions must die immediately. An attacker who has
an active session from the old password should be kicked out the moment
the password changes.

**Enforced at:**
- **Application level:** `changePassword()` revokes all sessions where
  `id != current_session_id` and all refresh token families.
- **Test level:** Log in from two sessions, change password from session
  A, assert session B is immediately invalid.

---

# The God Check

All graph invariants (1-7) are bundled into a single function:

```typescript
async function runGodCheck(db: Database): Promise<GodCheckResult> {
  const results = await Promise.all([
    checkSchemaTupleIntegrity(db),      // Invariant 1
    checkAcyclicity(db),                 // Invariant 2
    checkChangelogCompleteness(db),      // Invariant 3
    checkDeterminism(db),                // Invariant 4
    checkConsistencyMonotonicity(db),    // Invariant 5
    checkTupleUniqueness(db),            // Invariant 6
    checkImmutability(db),              // Invariant 7
  ]);

  const failures = results.filter(r => !r.passed);

  return {
    passed: failures.length === 0,
    checks: results,
    failures,
    ran_at: new Date().toISOString(),
  };
}
```

Run after every integration test suite. If any check fails, the test
suite stops and prints the failure details. No subsequent tests run —
the graph is corrupt and further testing is meaningless.

The payment engine's god check is one line:
`SUM(debits) === SUM(credits)`.

Ours is seven checks because graph consistency is multi-dimensional.
But the principle is the same: **if the god check fails, stop everything.**

---

# Defense in Depth

Each invariant is enforced at multiple levels. If one layer misses a
violation, the next layer catches it.

```
┌──────────────────────────────────────────────────────┐
│ Type System (TypeScript)                              │  Compile time
│   Schema types, tuple types, exhaustive matching      │
├──────────────────────────────────────────────────────┤
│ Validation (Zod)                                      │  Request time
│   Object type exists, relation valid, subject valid    │
├──────────────────────────────────────────────────────┤
│ Schema Validation (Parser)                            │  Schema deploy time
│   Type references, cycles, compatibility              │
├──────────────────────────────────────────────────────┤
│ Application Logic (Services)                          │  Runtime
│   Cycle detection, changelog writes, token rotation   │
├──────────────────────────────────────────────────────┤
│ Database Constraints (PostgreSQL)                     │  Storage time
│   UNIQUE, CHECK, triggers, FOR UPDATE                 │
├──────────────────────────────────────────────────────┤
│ God Check (Tests)                                     │  Build time
│   All 7 graph invariants + determinism                │
├──────────────────────────────────────────────────────┤
│ Audit Log (Immutable)                                 │  Perpetual
│   Every mutation recorded, every auth event tracked   │
└──────────────────────────────────────────────────────┘
```

Seven layers. If something makes it through all seven, we have a design
flaw, not a bug.

---

Previous: [04 — API Design](./04-api-design.md) | Next: [06 — Testing Strategy](./06-testing-strategy.md)
