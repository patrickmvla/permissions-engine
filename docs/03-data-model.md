# Data Model — Every Table, Every Column, Every Reason

Nothing in this schema is arbitrary. Every table, column, and constraint
exists because a production authorization system or a secure
authentication layer demands it. This document explains what AND why.

The data model is split into three domains:
- **Zanzibar** — tuples, changelog, schema definitions
- **Auth** — users, sessions, refresh tokens, API keys, MFA, brute force
- **Audit** — immutable event logs for both domains

---

## Overview

```
ZANZIBAR DOMAIN                         AUTH DOMAIN

┌──────────────────┐                    ┌──────────────────┐
│     tuples       │                    │      users       │
├──────────────────┤                    ├──────────────────┤
│ id               │                    │ id               │
│ object_type      │                    │ email            │
│ object_id        │                    │ name             │
│ relation         │                    │ password_hash    │
│ subject_type     │                    │ mfa_enabled      │
│ subject_id       │                    │ mfa_secret_enc   │
│ subject_relation │                    │ created_at       │
│ created_at       │                    │ updated_at       │
│ created_by       │                    └───────┬──────────┘
└──────────────────┘                        │ 1:N
                                            │
┌──────────────────┐      ┌─────────────────┼──────────────────┐
│    changelog     │      │                 │                  │
├──────────────────┤      │                 │                  │
│ id               │  ┌───▼──────────┐ ┌───▼──────────┐ ┌────▼─────────┐
│ timestamp        │  │  sessions    │ │refresh_tokens│ │  api_keys    │
│ action           │  ├──────────────┤ ├──────────────┤ ├──────────────┤
│ object_type      │  │ id           │ │ id           │ │ id           │
│ object_id        │  │ user_id      │ │ user_id      │ │ user_id      │
│ relation         │  │ ip_address   │ │ family_id    │ │ name         │
│ subject_type     │  │ user_agent   │ │ token_hash   │ │ key_hash     │
│ subject_id       │  │ created_at   │ │ created_at   │ │ key_prefix   │
│ subject_relation │  │ last_active  │ │ expires_at   │ │ scopes       │
│ actor            │  │ expires_at   │ │ consumed_at  │ │ created_at   │
│ txn_id           │  │ revoked_at   │ │ revoked_at   │ │ last_used_at │
│ metadata         │  │ revoked_why  │ └──────────────┘ │ expires_at   │
└──────────────────┘  └──────────────┘                  │ revoked_at   │
                                                        └──────────────┘
┌──────────────────┐
│ schema_defs      │  ┌──────────────┐    ┌──────────────────┐
├──────────────────┤  │recovery_codes│    │  auth_audit_log  │
│ id               │  ├──────────────┤    ├──────────────────┤
│ version          │  │ id           │    │ id               │
│ schema_dsl       │  │ user_id      │    │ timestamp        │
│ parsed           │  │ code_hash    │    │ event_type       │
│ created_at       │  │ used_at      │    │ actor_type       │
│ created_by       │  └──────────────┘    │ actor_id         │
│ is_active        │                      │ result           │
└──────────────────┘  ┌──────────────┐    │ ip_address       │
                      │failed_logins │    │ user_agent       │
                      ├──────────────┤    │ metadata         │
                      │ id           │    └──────────────────┘
                      │ identifier   │
                      │ identifier_t │
                      │ attempted_at │
                      │ ip_address   │
                      └──────────────┘
```

---

# Zanzibar Domain

## Table: `tuples`

The core of the entire system. Every relationship is a row.

```sql
CREATE TABLE tuples (
  id                TEXT        PRIMARY KEY,  -- tup_<ULID>
  object_type       TEXT        NOT NULL,     -- "document", "team", "folder"
  object_id         TEXT        NOT NULL,     -- "budget", "finance", "reports"
  relation          TEXT        NOT NULL,     -- "owner", "editor", "member"
  subject_type      TEXT        NOT NULL,     -- "user", "team", "org"
  subject_id        TEXT        NOT NULL,     -- "alice", "finance", "acme"
  subject_relation  TEXT,                     -- NULL for direct refs, "member" for subject sets
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by        TEXT        NOT NULL,     -- actor who wrote this tuple

  CONSTRAINT tuples_unique UNIQUE (
    object_type, object_id, relation,
    subject_type, subject_id, subject_relation
  )
);
```

| Column | Type | Why |
|---|---|---|
| `id` | TEXT (ULID) | Unique identifier, prefixed `tup_`. ULIDs are time-sortable — you can query "tuples created today" without a date filter. |
| `object_type` | TEXT | The type of the object this tuple is about. Must match a `definition` in the active schema. Stored separately from `object_id` to enable type-scoped queries without string parsing. |
| `object_id` | TEXT | The specific object instance. Combined with `object_type`, this forms the full object reference: `document:budget`. |
| `relation` | TEXT | The relationship name. Must be a valid relation for the object's type as defined in the schema. |
| `subject_type` | TEXT | The type of the subject. Can be `user` (terminal) or any object type (for subject sets). |
| `subject_id` | TEXT | The specific subject instance. Combined with `subject_type`: `user:alice` or `team:finance`. |
| `subject_relation` | TEXT, nullable | **NULL** for direct references (`user:alice`). **Non-NULL** for subject sets (`team:finance#member` → `subject_relation = 'member'`). This is the key column that enables graph traversal — it says "follow this edge to resolve the actual subjects." |
| `created_at` | TIMESTAMPTZ | When the tuple was written. Immutable. Used for temporal queries and consistency token ordering. `TIMESTAMPTZ` not `TIMESTAMP` — timezone-aware to prevent ambiguity across deployments. |
| `created_by` | TEXT | The actor (user ID or API key ID) who created this tuple. Required for audit. Not a foreign key — the actor may be deleted while the tuple persists. |

### Why Split Object and Subject Into Separate Columns?

The alternative is a single `object` column storing `"document:budget"` and
parsing the type at query time. We don't do this because:

1. **Index efficiency.** `WHERE object_type = 'document'` uses a B-tree
   index directly. `WHERE split_part(object, ':', 1) = 'document'` is a
   full table scan.
2. **Schema validation.** Checking that `object_type` exists in the schema
   is a direct lookup, not a string parse.
3. **Type-scoped queries.** `listObjects` needs all objects of a specific
   type. Separate columns make this a single-column index scan.

The tradeoff: more columns, more joins in some queries. Worth it for
query performance at scale.

### Why ULID Instead of UUID?

[ULIDs](https://github.com/ulid/spec) (Universally Unique Lexicographically
Sortable Identifiers) have two advantages over UUIDv4:

1. **Time-sortable.** The first 48 bits encode a millisecond timestamp.
   Sorting by ULID is equivalent to sorting by creation time. UUIDv4 is
   random — sorting requires a separate `created_at` column and index.
2. **Index-friendly.** Sequential IDs produce sequential B-tree inserts,
   which means better page locality and less index fragmentation. Random
   UUIDs scatter inserts across the entire index.

We prefix ULIDs with a type identifier (`tup_`, `chg_`, `usr_`, etc.)
following the convention from the payment engine. A prefixed ID is
self-describing: you can tell what table a `tup_01HX...` belongs to
without context.

### Unique Constraint

```sql
CONSTRAINT tuples_unique UNIQUE (
  object_type, object_id, relation,
  subject_type, subject_id, subject_relation
)
```

A tuple is uniquely identified by its six semantic columns. Writing the
same tuple twice is a no-op:

```sql
INSERT INTO tuples (...) VALUES (...)
ON CONFLICT ON CONSTRAINT tuples_unique DO NOTHING;
```

This makes tuple writes inherently idempotent — no idempotency key
needed (unlike the payment engine, where different operations on the
same payment require explicit idempotency tracking).

**NULL handling in unique constraints:** PostgreSQL treats `NULL != NULL`
in unique constraints. Two tuples with `subject_relation = NULL` are
considered distinct for uniqueness purposes, which is wrong for us. We
handle this by storing an empty string `''` instead of `NULL` for direct
references, or by using a
[`COALESCE` in the unique index](https://www.postgresql.org/docs/current/indexes-unique.html):

```sql
CREATE UNIQUE INDEX tuples_unique_idx ON tuples (
  object_type, object_id, relation,
  subject_type, subject_id, COALESCE(subject_relation, '')
);
```

### Indexes

```sql
-- Forward lookup: "what subjects have this relation to this object?"
-- Powers: check(), expand(), readTuples()
CREATE INDEX idx_tuples_forward ON tuples (
  object_type, object_id, relation
);

-- Reverse lookup: "what objects does this subject relate to?"
-- Powers: listObjects(), listSubjects()
CREATE INDEX idx_tuples_reverse ON tuples (
  subject_type, subject_id, subject_relation
);

-- Exact tuple existence check (used by check() for direct matches)
CREATE INDEX idx_tuples_exact ON tuples (
  object_type, object_id, relation,
  subject_type, subject_id, COALESCE(subject_relation, '')
);

-- Type-scoped scan: "all tuples for documents" (used by listObjects)
CREATE INDEX idx_tuples_object_type ON tuples (object_type);
```

**Why not a composite index that covers all queries?** Because the
access patterns are fundamentally different. Forward lookups filter by
`(object_type, object_id, relation)`. Reverse lookups filter by
`(subject_type, subject_id)`. A single composite index can only serve
one direction efficiently. Two targeted indexes serve both.

---

## Table: `changelog`

Append-only audit trail of every tuple mutation. The source of truth for
"what happened and when."

```sql
CREATE TABLE changelog (
  id                TEXT        PRIMARY KEY,  -- chg_<ULID>
  timestamp         TIMESTAMPTZ NOT NULL DEFAULT now(),
  action            TEXT        NOT NULL,     -- 'WRITE' or 'DELETE'
  object_type       TEXT        NOT NULL,
  object_id         TEXT        NOT NULL,
  relation          TEXT        NOT NULL,
  subject_type      TEXT        NOT NULL,
  subject_id        TEXT        NOT NULL,
  subject_relation  TEXT,
  actor             TEXT        NOT NULL,     -- who performed the mutation
  txn_id            BIGINT      NOT NULL DEFAULT txid_current(),
  metadata          JSONB,                    -- optional context

  CONSTRAINT valid_action CHECK (action IN ('WRITE', 'DELETE'))
);

-- Immutability enforcement: prevent UPDATE and DELETE on changelog
CREATE OR REPLACE FUNCTION prevent_changelog_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'changelog is immutable: UPDATE and DELETE are forbidden';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER changelog_immutable
  BEFORE UPDATE OR DELETE ON changelog
  FOR EACH ROW
  EXECUTE FUNCTION prevent_changelog_mutation();
```

| Column | Type | Why |
|---|---|---|
| `id` | TEXT (ULID) | Prefixed `chg_`. Time-sortable for chronological queries. |
| `timestamp` | TIMESTAMPTZ | When the mutation occurred. Immutable once written. |
| `action` | TEXT | `WRITE` (tuple added) or `DELETE` (tuple removed). Only two valid values — enforced by CHECK constraint. |
| `object_type` through `subject_relation` | TEXT | Mirror of the tuple columns. We duplicate the data rather than referencing the tuple by ID because: (1) the tuple may have been deleted, (2) the changelog must be self-contained — you should be able to reconstruct the full tuple state from the changelog alone without joining to `tuples`. |
| `actor` | TEXT | Who performed the action. User ID (`usr_...`) or API key ID (`key_...`). Not a foreign key — the actor may be deleted while the log persists. |
| `txn_id` | BIGINT | PostgreSQL transaction ID from [`txid_current()`](https://www.postgresql.org/docs/current/functions-info.html#FUNCTIONS-PG-SNAPSHOT). This is the consistency token. Monotonically increasing. Clients use this to ensure read-your-writes consistency (see [01-core-concepts.md, Section 8](./01-core-concepts.md)). |
| `metadata` | JSONB, nullable | Optional context. Examples: `{"reason": "employee_offboarding"}`, `{"batch_id": "batch_01HX..."}`, `{"source": "admin_ui"}`. Indexed with GIN for filtered queries. |

### Why Duplicate Tuple Data Instead of Foreign Key?

The changelog must survive tuple deletion. When a tuple is deleted:
1. The tuple row is removed from `tuples`
2. A `DELETE` action is written to `changelog` with the full tuple data

If the changelog only stored a tuple ID, the DELETE record would be an
orphaned foreign key pointing at nothing. By storing the full tuple data,
the changelog is self-contained. You can reconstruct the entire permission
state at any point in time using only the changelog table:

```sql
-- Reconstruct tuples as of transaction 100500
SELECT DISTINCT ON (object_type, object_id, relation, subject_type, subject_id, subject_relation)
  object_type, object_id, relation, subject_type, subject_id, subject_relation
FROM changelog
WHERE txn_id <= 100500
ORDER BY
  object_type, object_id, relation, subject_type, subject_id, subject_relation,
  timestamp DESC
HAVING action = 'WRITE';  -- only keep tuples whose last action was WRITE
```

### Immutability Trigger

The `changelog_immutable` trigger physically prevents UPDATE and DELETE
operations on the changelog table. Even with direct database access
(psql, admin panels), you cannot mutate history. This is the same
principle as the payment engine's ledger — corrections are made by
writing new entries, never by editing old ones.

### Indexes

```sql
-- Chronological queries: "what happened in the last hour?"
CREATE INDEX idx_changelog_timestamp ON changelog (timestamp DESC);

-- Actor queries: "what did user:eve change?"
CREATE INDEX idx_changelog_actor ON changelog (actor, timestamp DESC);

-- Object queries: "what changed on document:budget?"
CREATE INDEX idx_changelog_object ON changelog (object_type, object_id, timestamp DESC);

-- Consistency token ordering: "all changes after txn 100500"
CREATE INDEX idx_changelog_txn ON changelog (txn_id);

-- Metadata search: filter by reason, batch, source
CREATE INDEX idx_changelog_metadata ON changelog USING GIN (metadata jsonb_path_ops);
```

---

## Table: `schema_definitions`

Stores the permission schema (the DSL that defines types, relations, and
permissions). Only one schema is active at a time.

```sql
CREATE TABLE schema_definitions (
  id          TEXT        PRIMARY KEY,  -- sch_<ULID>
  version     INTEGER     NOT NULL,     -- monotonically increasing
  schema_dsl  TEXT        NOT NULL,     -- raw DSL source text
  parsed      JSONB       NOT NULL,     -- validated AST as JSON
  checksum    TEXT        NOT NULL,     -- SHA-256 of schema_dsl
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by  TEXT        NOT NULL,     -- who deployed this schema
  is_active   BOOLEAN     NOT NULL DEFAULT false,
  activated_at TIMESTAMPTZ,             -- when this version became active

  CONSTRAINT schema_version_unique UNIQUE (version),
  CONSTRAINT schema_checksum_unique UNIQUE (checksum)
);

-- Only one active schema at a time
CREATE UNIQUE INDEX idx_schema_active ON schema_definitions (is_active)
  WHERE is_active = true;
```

| Column | Type | Why |
|---|---|---|
| `id` | TEXT (ULID) | Prefixed `sch_`. |
| `version` | INTEGER | Monotonically increasing version number. Version 1, 2, 3, ... Never gaps, never reused. Used for display and ordering. |
| `schema_dsl` | TEXT | The raw DSL text as written by the user. Preserved exactly — whitespace, comments, formatting. This is what the schema editor displays. |
| `parsed` | JSONB | The parsed and validated AST (Abstract Syntax Tree). This is what the engine reads at runtime. Stored as JSONB so it's queryable (`parsed->'definitions'->'document'->'relations'`). |
| `checksum` | TEXT | SHA-256 hash of `schema_dsl`. Prevents duplicate schemas (if the DSL text hasn't changed, don't create a new version). The UNIQUE constraint on checksum enforces this. |
| `created_by` | TEXT | Who deployed this schema version. |
| `is_active` | BOOLEAN | Only one row can be `true` — enforced by the partial unique index `WHERE is_active = true`. |
| `activated_at` | TIMESTAMPTZ | When this version was activated. `NULL` if never activated (draft or superseded before activation). |

### Why Store Both Raw DSL and Parsed AST?

- The raw DSL is for humans: display in the editor, diff between versions.
- The parsed JSONB is for the engine: no parsing on every request, direct
  access to type definitions and permission expressions.
- If the parser changes (bug fix, feature addition), we can re-parse old
  DSL text. If we only stored the parsed form, a parser change would
  require a schema migration.

### Partial Unique Index for Active Schema

```sql
CREATE UNIQUE INDEX idx_schema_active ON schema_definitions (is_active)
  WHERE is_active = true;
```

This is a [partial unique index](https://www.postgresql.org/docs/current/indexes-partial.html).
It only indexes rows where `is_active = true`, and the UNIQUE constraint
ensures at most one such row exists. Multiple rows can have
`is_active = false` — those are historical versions.

Activating a new schema is atomic:

```sql
BEGIN;
  UPDATE schema_definitions SET is_active = false WHERE is_active = true;
  UPDATE schema_definitions SET is_active = true, activated_at = now()
    WHERE id = $new_schema_id;
COMMIT;
```

---

# Auth Domain

## Table: `users`

The user identity store.

```sql
CREATE TABLE users (
  id              TEXT        PRIMARY KEY,  -- usr_<ULID>
  email           TEXT        NOT NULL,
  name            TEXT        NOT NULL,
  password_hash   TEXT        NOT NULL,     -- Argon2id PHC string
  mfa_enabled     BOOLEAN     NOT NULL DEFAULT false,
  mfa_secret_enc  TEXT,                     -- encrypted TOTP secret (NULL if MFA not set up)
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT users_email_unique UNIQUE (email)
);

-- Case-insensitive email uniqueness
CREATE UNIQUE INDEX idx_users_email_lower ON users (LOWER(email));
```

| Column | Type | Why |
|---|---|---|
| `id` | TEXT (ULID) | Prefixed `usr_`. This ID is used as the subject in tuples: `user:usr_01HX...`. |
| `email` | TEXT | Login credential. Uniqueness enforced case-insensitively via `LOWER()` index — `alice@acme.com` and `Alice@Acme.com` are the same user. |
| `name` | TEXT | Display name. No uniqueness constraint — multiple "Alice"s can exist. |
| `password_hash` | TEXT | Argon2id PHC string: `$argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>`. Self-describing — includes algorithm, version, and all parameters. Never logged, never included in API responses. |
| `mfa_enabled` | BOOLEAN | Whether MFA is required for this user. Set to `true` only AFTER the user successfully verifies a TOTP code during setup. |
| `mfa_secret_enc` | TEXT, nullable | The TOTP shared secret, encrypted with a server-side key (AES-256-GCM). `NULL` if MFA has never been set up. Encrypted at rest because this secret is equivalent to a permanent password — anyone who has it can generate valid TOTP codes forever. |
| `created_at` | TIMESTAMPTZ | Account creation time. |
| `updated_at` | TIMESTAMPTZ | Last profile update. Unlike the Zanzibar domain, user records DO update (name changes, password resets, MFA enable/disable). |

### Why Encrypt the MFA Secret Instead of Hashing?

Unlike passwords, we need to READ the MFA secret to generate the
expected TOTP code during verification. Hashing is one-way — you can
verify against a hash but can't recover the original value. The MFA
secret must be recoverable, so we encrypt it (reversible) rather than
hash it (irreversible).

The encryption key is stored in the environment (`MFA_ENCRYPTION_KEY`),
not in the database. If the database is compromised without the
encryption key, the MFA secrets are useless.

Encryption scheme: AES-256-GCM via Web Crypto API. GCM provides both
confidentiality and authentication (the ciphertext can't be tampered
with without detection). Each secret gets a unique 12-byte IV
(Initialization Vector), prepended to the ciphertext.

---

## Table: `sessions`

Server-side session store. The browser cookie contains only the session
ID — all session data lives here.

```sql
CREATE TABLE sessions (
  id              TEXT        PRIMARY KEY,  -- ses_<ULID>
  user_id         TEXT        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ip_address      INET        NOT NULL,     -- client IP at session creation
  user_agent      TEXT        NOT NULL,     -- browser/client identifier
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_active_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL,     -- sliding + absolute expiration
  revoked_at      TIMESTAMPTZ,              -- NULL if active
  revoked_reason  TEXT,                     -- 'logout', 'admin_revoke', 'theft_detected', 'password_change'

  CONSTRAINT valid_revoked_reason CHECK (
    revoked_reason IS NULL OR revoked_reason IN (
      'logout', 'admin_revoke', 'theft_detected', 'password_change', 'expired'
    )
  )
);
```

| Column | Type | Why |
|---|---|---|
| `id` | TEXT (ULID) | Prefixed `ses_`. This is the value stored in the `sid` cookie. Cryptographic randomness comes from ULID's random component (80 bits). |
| `user_id` | TEXT (FK) | Who this session belongs to. `ON DELETE CASCADE` — deleting a user deletes all their sessions. |
| `ip_address` | INET | PostgreSQL's native IP type. Stored for audit and anomaly detection ("user normally logs in from 192.168.x.x, suddenly logging in from 203.0.x.x"). |
| `user_agent` | TEXT | Browser/client string. Stored for the same audit/anomaly reasons. |
| `last_active_at` | TIMESTAMPTZ | Updated on every authenticated request (throttled to once per minute to avoid write amplification). Used for sliding expiration calculation. |
| `expires_at` | TIMESTAMPTZ | The absolute deadline for this session. Sliding expiration extends this up to a maximum of 24 hours from `created_at`. After that, re-authentication is required regardless of activity. |
| `revoked_at` | TIMESTAMPTZ | Set when the session is terminated. `NULL` means the session is active. Checking `revoked_at IS NOT NULL` is faster than deleting the row — no tombstone fragmentation, and we keep the record for audit. |
| `revoked_reason` | TEXT | Why the session ended. Enumerated values prevent free-text garbage. Each reason triggers different downstream behavior (e.g., `theft_detected` revokes ALL sessions for the user). |

### Why INET Instead of TEXT for IP?

PostgreSQL's [`INET` type](https://www.postgresql.org/docs/current/datatype-net-types.html)
validates IP format at write time (`'not-an-ip'` is rejected),
supports both IPv4 and IPv6, and enables subnet queries:

```sql
-- Find all sessions from a specific subnet
SELECT * FROM sessions WHERE ip_address << '192.168.1.0/24';
```

TEXT would require application-level validation and regex for subnet
queries.

### Indexes

```sql
-- User's sessions: "show me all active sessions for user X"
CREATE INDEX idx_sessions_user ON sessions (user_id, revoked_at)
  WHERE revoked_at IS NULL;

-- Expiration cleanup job: "find all expired sessions"
CREATE INDEX idx_sessions_expires ON sessions (expires_at)
  WHERE revoked_at IS NULL;
```

The `WHERE revoked_at IS NULL` filter makes these partial indexes — they
only include active sessions, which are the ones we query most. Revoked
sessions are rarely queried and don't need index coverage.

---

## Table: `refresh_tokens`

Long-lived tokens for obtaining new access tokens without re-login.

```sql
CREATE TABLE refresh_tokens (
  id              TEXT        PRIMARY KEY,  -- ref_<ULID>
  user_id         TEXT        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id       TEXT        NOT NULL,     -- groups all rotations from one login
  token_hash      TEXT        NOT NULL,     -- SHA-256 of the raw token value
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL,     -- 7-day TTL
  consumed_at     TIMESTAMPTZ,              -- set when used for rotation
  revoked_at      TIMESTAMPTZ               -- set when explicitly revoked
);
```

| Column | Type | Why |
|---|---|---|
| `id` | TEXT (ULID) | Prefixed `ref_`. |
| `user_id` | TEXT (FK) | Token owner. |
| `family_id` | TEXT | Every login creates a new family. All tokens produced by rotating from that login share the same `family_id`. When theft is detected, we revoke the entire family: `UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1`. |
| `token_hash` | TEXT | SHA-256 hash of the raw token value. We never store the plaintext token. Lookup is by hash: `WHERE token_hash = SHA256($incoming_token)`. SHA-256 (not Argon2id) because tokens are high-entropy random values — no brute force concern. |
| `consumed_at` | TIMESTAMPTZ | Set when the token is used to obtain a new access/refresh token pair. A consumed token is "used up" — presenting it again triggers theft detection. |
| `revoked_at` | TIMESTAMPTZ | Set during explicit revocation (logout, admin action, theft detection). |

### Token States

```
                     ┌─────────────┐
                     │   ACTIVE    │  consumed_at = NULL, revoked_at = NULL
                     └──────┬──────┘
                            │ used for rotation
                     ┌──────▼──────┐
                     │  CONSUMED   │  consumed_at = <time>, revoked_at = NULL
                     └──────┬──────┘
                            │ (normal lifecycle ends here)
                            │
                            │ but if consumed token is presented again...
                     ┌──────▼──────┐
                     │  THEFT!     │  → revoke entire family
                     └─────────────┘
```

A token can also go directly from ACTIVE to REVOKED (via logout or admin
action), skipping CONSUMED.

### Indexes

```sql
-- Token lookup by hash (every refresh request hits this)
CREATE INDEX idx_refresh_token_hash ON refresh_tokens (token_hash);

-- Family revocation (revoke all tokens from one login session)
CREATE INDEX idx_refresh_family ON refresh_tokens (family_id);

-- User's tokens (for admin "revoke all" operations)
CREATE INDEX idx_refresh_user ON refresh_tokens (user_id);

-- Cleanup job: find expired tokens to delete
CREATE INDEX idx_refresh_expires ON refresh_tokens (expires_at)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;
```

---

## Table: `api_keys`

For programmatic/service-to-service access to the API.

```sql
CREATE TABLE api_keys (
  id              TEXT        PRIMARY KEY,  -- key_<ULID>
  user_id         TEXT        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name            TEXT        NOT NULL,     -- human label: "CI Pipeline", "Staging"
  key_hash        TEXT        NOT NULL,     -- SHA-256 of the full key
  key_prefix      TEXT        NOT NULL,     -- "pe_live_...8a" for display
  scopes          TEXT[]      NOT NULL,     -- {'check', 'read', 'write', 'admin'}
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at    TIMESTAMPTZ,              -- updated on each use (throttled)
  expires_at      TIMESTAMPTZ,              -- NULL = no expiry
  revoked_at      TIMESTAMPTZ               -- NULL = active
);
```

| Column | Type | Why |
|---|---|---|
| `id` | TEXT (ULID) | Prefixed `key_`. |
| `user_id` | TEXT (FK) | The user who created this key. The key inherits no permissions from the user — it has its own scopes. But audit trails link back to the creating user. |
| `name` | TEXT | Human-readable label. "Production API", "CI Pipeline", "Alice's Local Dev". Not unique — a user can have multiple keys with the same name. |
| `key_hash` | TEXT | SHA-256 of the full key. The full key is shown once at creation and never again. If the user loses it, they create a new key. There is no "show me the key again" endpoint — we don't have it. |
| `key_prefix` | TEXT | The first and last few characters of the key: `pe_live_...8a2c`. Enough to identify which key it is in the UI without revealing the secret. |
| `scopes` | TEXT[] | PostgreSQL array of allowed operations. Each scope maps to a set of API endpoints. `check` allows `/check` and `/expand`. `write` allows `/write` and `/delete`. `admin` allows schema updates and user management. Scopes are validated on every request — the key must have a scope that covers the requested endpoint. |
| `last_used_at` | TIMESTAMPTZ | Updated on each use, but throttled to once per minute per key to avoid write amplification. Useful for identifying unused keys during access reviews. |
| `expires_at` | TIMESTAMPTZ, nullable | Optional TTL. `NULL` means the key never expires. When set, the key is automatically rejected after this time. |
| `revoked_at` | TIMESTAMPTZ, nullable | Revocation timestamp. Revoked keys are rejected immediately. We keep the row for audit history. |

### Valid Scopes

```
check   → POST /api/v1/check, POST /api/v1/expand
read    → POST /api/v1/read, POST /api/v1/list-objects, POST /api/v1/list-subjects
write   → POST /api/v1/write (tuples)
schema  → POST /api/v1/schema (deploy schema)
admin   → all of the above + user management + audit log access
```

### Indexes

```sql
-- Key lookup by hash (every API key request hits this)
CREATE INDEX idx_api_keys_hash ON api_keys (key_hash);

-- User's keys (for key management UI)
CREATE INDEX idx_api_keys_user ON api_keys (user_id);
```

---

## Table: `recovery_codes`

Single-use backup codes for MFA recovery.

```sql
CREATE TABLE recovery_codes (
  id          TEXT        PRIMARY KEY,  -- rec_<ULID>
  user_id     TEXT        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash   TEXT        NOT NULL,     -- bcrypt hash of the code
  used_at     TIMESTAMPTZ               -- NULL if unused, set when consumed
);
```

| Column | Type | Why |
|---|---|---|
| `id` | TEXT (ULID) | Prefixed `rec_`. |
| `user_id` | TEXT (FK) | Who these codes belong to. |
| `code_hash` | TEXT | bcrypt hash of the recovery code. bcrypt (not SHA-256) because recovery codes are short (8 characters, ~47 bits of entropy) — low enough that a fast hash would be brute-forceable. bcrypt's deliberate slowness makes brute force impractical even for short codes. |
| `used_at` | TIMESTAMPTZ | Set when the code is consumed. A used code cannot be reused. When all 8 codes are used, the user must re-enroll MFA to get new codes. |

### Why bcrypt for Recovery Codes but SHA-256 for Tokens?

Entropy matters. Refresh tokens and API keys are 256-bit random values —
brute-forcing SHA-256 hashes of 256-bit inputs requires 2²⁵⁶ operations.
Recovery codes are 8 alphanumeric characters — brute-forcing SHA-256
hashes of these requires only ~2⁴⁷ operations, which is feasible on
modern hardware. bcrypt with a cost factor of 12 makes each hash attempt
take ~250ms, making brute force impractical.

---

## Table: `failed_login_attempts`

Tracks failed login attempts for brute force protection.

```sql
CREATE TABLE failed_login_attempts (
  id              TEXT        PRIMARY KEY,  -- fla_<ULID>
  identifier      TEXT        NOT NULL,     -- email or IP address
  identifier_type TEXT        NOT NULL,     -- 'email' or 'ip'
  attempted_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  ip_address      INET        NOT NULL,

  CONSTRAINT valid_identifier_type CHECK (
    identifier_type IN ('email', 'ip')
  )
);
```

| Column | Type | Why |
|---|---|---|
| `identifier` | TEXT | The email address or IP address that failed. |
| `identifier_type` | TEXT | Whether `identifier` is an `email` or an `ip`. We track both separately because the lockout policies are different: per-email lockout protects individual accounts, per-IP lockout protects against distributed credential stuffing. |
| `attempted_at` | TIMESTAMPTZ | When the attempt occurred. Used for windowed counting: "how many failures in the last 15 minutes?" |
| `ip_address` | INET | Always recorded regardless of `identifier_type`. If `identifier_type = 'email'`, this tells us which IP tried the email. If `identifier_type = 'ip'`, this duplicates `identifier` (acceptable redundancy for query simplicity). |

### Why a Separate Table Instead of a Counter on Users?

1. **IP tracking.** A counter on `users` can't track per-IP attempts.
   An attacker using multiple IPs against one account needs per-IP
   throttling in addition to per-account throttling.
2. **Windowed counting.** "Failures in the last 15 minutes" requires
   timestamps per attempt. A counter would need a separate "last reset"
   timestamp and manual reset logic.
3. **Non-existent users.** If someone tries to log in as
   `nonexistent@example.com`, there's no user row to increment. A
   separate table handles this naturally.

### Indexes

```sql
-- Count recent failures by email: "is this account locked?"
CREATE INDEX idx_failed_logins_email ON failed_login_attempts (identifier, attempted_at DESC)
  WHERE identifier_type = 'email';

-- Count recent failures by IP: "is this IP rate-limited?"
CREATE INDEX idx_failed_logins_ip ON failed_login_attempts (identifier, attempted_at DESC)
  WHERE identifier_type = 'ip';
```

### Cleanup

Failed login attempts are ephemeral. A background job purges entries
older than 24 hours:

```sql
DELETE FROM failed_login_attempts WHERE attempted_at < now() - INTERVAL '24 hours';
```

---

## Table: `auth_audit_log`

Immutable record of every authentication and authorization event.

```sql
CREATE TABLE auth_audit_log (
  id          TEXT        PRIMARY KEY,  -- aud_<ULID>
  timestamp   TIMESTAMPTZ NOT NULL DEFAULT now(),
  event_type  TEXT        NOT NULL,     -- 'login', 'logout', 'mfa_verify', 'check', ...
  actor_type  TEXT        NOT NULL,     -- 'user', 'api_key', 'system'
  actor_id    TEXT        NOT NULL,     -- usr_... or key_... or 'system'
  result      TEXT        NOT NULL,     -- 'success', 'failure', 'denied'
  ip_address  INET,                     -- NULL for system-initiated events
  user_agent  TEXT,                     -- NULL for system-initiated events
  metadata    JSONB       NOT NULL DEFAULT '{}',

  CONSTRAINT valid_event_type CHECK (
    event_type IN (
      'register', 'login', 'login_failed', 'logout',
      'mfa_setup', 'mfa_verify', 'mfa_failed', 'mfa_recovery',
      'token_refresh', 'token_theft_detected',
      'session_revoked', 'password_change',
      'api_key_created', 'api_key_used', 'api_key_revoked',
      'permission_check', 'permission_denied',
      'tuple_written', 'tuple_deleted',
      'schema_deployed',
      'account_locked', 'account_unlocked'
    )
  ),
  CONSTRAINT valid_result CHECK (
    result IN ('success', 'failure', 'denied')
  )
);

-- Immutability enforcement (same pattern as changelog)
CREATE TRIGGER auth_audit_immutable
  BEFORE UPDATE OR DELETE ON auth_audit_log
  FOR EACH ROW
  EXECUTE FUNCTION prevent_changelog_mutation();
```

| Column | Type | Why |
|---|---|---|
| `event_type` | TEXT | Enumerated event types. Each type has a defined schema for what goes in `metadata`. New event types are added to the CHECK constraint via migration. |
| `actor_type` | TEXT | Whether the actor is a `user` (session/JWT), an `api_key`, or `system` (background jobs, automated expiration). |
| `actor_id` | TEXT | The specific actor. Not a foreign key — actors can be deleted while their audit trail persists. |
| `result` | TEXT | `success` (action completed), `failure` (action failed — wrong password, expired token), `denied` (insufficient permissions). |
| `metadata` | JSONB | Event-specific data. Schema varies by `event_type`: |

### Metadata Schemas by Event Type

```json
// login
{ "session_id": "ses_...", "mfa_required": false }

// login_failed
{ "reason": "invalid_password" }

// mfa_verify
{ "method": "totp" }

// token_refresh
{ "family_id": "fam_...", "old_token_id": "ref_...", "new_token_id": "ref_..." }

// token_theft_detected
{ "family_id": "fam_...", "consumed_token_id": "ref_..." }

// permission_check
{ "object": "document:budget", "permission": "edit", "subject": "user:alice",
  "allowed": true, "depth": 3, "latency_ms": 4.2, "cached": false }

// tuple_written
{ "tuple": { "object": "document:budget", "relation": "editor", "subject": "user:bob" } }

// schema_deployed
{ "from_version": 3, "to_version": 4, "changes": ["added relation viewer to document"] }
```

### Indexes

```sql
-- Chronological: "what happened in the last hour?"
CREATE INDEX idx_audit_timestamp ON auth_audit_log (timestamp DESC);

-- Actor history: "what did user:alice do?"
CREATE INDEX idx_audit_actor ON auth_audit_log (actor_id, timestamp DESC);

-- Event type: "show me all login failures"
CREATE INDEX idx_audit_event ON auth_audit_log (event_type, timestamp DESC);

-- Metadata search: filter by any metadata field
CREATE INDEX idx_audit_metadata ON auth_audit_log USING GIN (metadata jsonb_path_ops);

-- Composite: "failures by this actor in the last day"
CREATE INDEX idx_audit_actor_result ON auth_audit_log (actor_id, result, timestamp DESC);
```

---

# Constraints and Invariants

## Database-Level (Enforced by PostgreSQL)

```sql
-- 1. Tuple uniqueness (no duplicate relationships)
CONSTRAINT tuples_unique UNIQUE (
  object_type, object_id, relation,
  subject_type, subject_id, subject_relation
)

-- 2. Changelog and audit log immutability (trigger-enforced)
TRIGGER changelog_immutable BEFORE UPDATE OR DELETE
TRIGGER auth_audit_immutable BEFORE UPDATE OR DELETE

-- 3. Valid changelog actions
CONSTRAINT valid_action CHECK (action IN ('WRITE', 'DELETE'))

-- 4. Valid audit event types
CONSTRAINT valid_event_type CHECK (event_type IN (...))

-- 5. Valid session revocation reasons
CONSTRAINT valid_revoked_reason CHECK (revoked_reason IN (...))

-- 6. Single active schema
UNIQUE INDEX idx_schema_active WHERE is_active = true

-- 7. Case-insensitive email uniqueness
UNIQUE INDEX idx_users_email_lower ON users (LOWER(email))

-- 8. Foreign key cascades (user deletion cascades to sessions, tokens, keys)
ON DELETE CASCADE on sessions, refresh_tokens, api_keys, recovery_codes
```

## Application-Level (Enforced in Code)

```
-- Zanzibar
1. Every tuple's object_type must exist in the active schema
2. Every tuple's relation must be valid for its object type (per schema)
3. Every tuple's subject type must be allowed for that relation (per schema)
4. Hierarchical relations (parent, owner) must not form cycles
5. Changelog contains a WRITE for every live tuple (completeness)
6. Same check query returns same result every time (determinism)

-- Auth
7. Password hashes use Argon2id with OWASP-recommended parameters
8. Refresh tokens are consumed exactly once (double-use = theft)
9. MFA is marked enabled only after successful verification
10. API key scopes are validated on every request
11. Sessions cannot exceed 24-hour absolute maximum
12. Failed login counts use a 15-minute sliding window
```

---

# Index Summary

| Index | Table | Serves | Hot Path? |
|---|---|---|---|
| `idx_tuples_forward` | tuples | check, expand, readTuples | Yes — every check |
| `idx_tuples_reverse` | tuples | listObjects, listSubjects | No — admin queries |
| `idx_tuples_exact` | tuples | direct tuple existence | Yes — every check |
| `idx_tuples_object_type` | tuples | listObjects by type | No — admin queries |
| `idx_changelog_timestamp` | changelog | chronological queries | No — audit queries |
| `idx_changelog_actor` | changelog | actor history | No — audit queries |
| `idx_changelog_object` | changelog | object change history | No — audit queries |
| `idx_changelog_txn` | changelog | consistency token queries | Yes — when tokens used |
| `idx_changelog_metadata` | changelog | metadata search | No — filtered audit |
| `idx_sessions_user` | sessions | user's active sessions | Yes — every session auth |
| `idx_sessions_expires` | sessions | expiration cleanup | No — background job |
| `idx_refresh_token_hash` | refresh_tokens | token lookup | Yes — every refresh |
| `idx_refresh_family` | refresh_tokens | family revocation | No — theft detection |
| `idx_api_keys_hash` | api_keys | key validation | Yes — every API key auth |
| `idx_failed_logins_email` | failed_login_attempts | account lockout check | Yes — every login |
| `idx_failed_logins_ip` | failed_login_attempts | IP rate limit check | Yes — every login |
| `idx_audit_timestamp` | auth_audit_log | chronological queries | No — admin UI |
| `idx_audit_actor` | auth_audit_log | actor history | No — admin UI |
| `idx_audit_metadata` | auth_audit_log | metadata search | No — admin UI |

Hot path indexes are the ones that affect request latency. Non-hot-path
indexes serve admin, audit, and background job queries.

---

# Migration Strategy

Migrations are managed by `drizzle-kit`. Forward-only — no down
migrations. The permission graph and audit logs are too critical for
rollback.

### Migration Order

```
Migration 001: Schema definitions table
Migration 002: Tuples table + indexes
Migration 003: Changelog table + immutability trigger + indexes
Migration 004: Users table + email index
Migration 005: Sessions table + indexes
Migration 006: Refresh tokens table + indexes
Migration 007: API keys table + indexes
Migration 008: Recovery codes table
Migration 009: Failed login attempts table + indexes
Migration 010: Auth audit log table + immutability trigger + indexes
Migration 011: Seed bootstrap schema + admin user
```

Migration 011 seeds:
1. The bootstrap permission schema (defines `api` and `user_account` types)
2. The first admin user (credentials from environment variables)
3. Bootstrap tuples: admin user gets `admin` on `api:permissions`

---

Previous: [02c — Frontend Architecture](./02c-frontend.md) | Next: [04 — API Design](./04-api-design.md)
