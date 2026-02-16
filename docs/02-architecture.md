# Architecture — System Overview

This document describes the high-level architecture: what the layers are,
how they relate, why they're separated, and how a request flows from the
frontend through the Zanzibar engine to PostgreSQL and back.

For deep dives into individual subsystems, see:
- [02a — Zanzibar Engine](./02a-zanzibar-engine.md) — graph traversal,
  schema parser, check algorithm, caching
- [02b — Authentication System](./02b-authentication.md) — OAuth2 flows,
  JWT lifecycle, sessions, MFA, API keys
- [02c — Frontend Architecture](./02c-frontend.md) — graph visualization,
  query playground, schema editor

---

## 1. Four-Layer Architecture

The system is split into four layers with strict dependency rules:

```
┌─────────────────────────────────────────────────────────────────────┐
│                        Dashboard (Layer 4)                          │
│                                                                     │
│  React + TypeScript                                                 │
│  Graph visualization, query playground, schema editor, audit UI     │
│  Communicates with backend via REST API + WebSocket (live updates)  │
├─────────────────────────────────────────────────────────────────────┤
│                        HTTP Layer (Layer 3)                         │
│                                                                     │
│  Hono + @hono/zod-openapi                                          │
│  Routes → Validation → Middleware (auth, rate limiting, audit)      │
├─────────────────────────────────────────────────────────────────────┤
│                                                                     │
│  ┌────────────────────────────┐  ┌────────────────────────────┐    │
│  │   Auth Service (Layer 2)   │  │  Zanzibar Engine (Layer 2)  │    │
│  │                            │  │                              │    │
│  │  • register()              │  │  • check()                   │    │
│  │  • login()                 │  │  • expand()                  │    │
│  │  • refreshToken()          │  │  • listObjects()             │    │
│  │  • verifyMFA()             │  │  • listSubjects()            │    │
│  │  • createAPIKey()          │  │  • writeTuples()             │    │
│  │  • revokeSession()         │  │  • deleteTuples()            │    │
│  │                            │  │  • readTuples()              │    │
│  │  Owns: users, sessions,   │  │                              │    │
│  │  tokens, keys, MFA secrets │  │  Owns: tuples, schema,      │    │
│  │                            │  │  changelog, graph traversal  │    │
│  │  Depends on: Zanzibar ──────────▶ (for its own permissions)  │    │
│  └────────────────────────────┘  └──────────────────────────────┘    │
│                                                                     │
│  ┌──────────────────────────────────────────────────────────────┐   │
│  │                    Shared Layer (Layer 1)                     │   │
│  │                                                              │   │
│  │  • db.ts          — Drizzle client, connection pool          │   │
│  │  • errors.ts      — Error types, error formatting            │   │
│  │  • id.ts          — ULID generation (usr_, ses_, key_, ...)  │   │
│  │  • crypto.ts      — Hashing, token generation, ECDSA         │   │
│  │  • audit.ts       — Append-only audit log writer             │   │
│  │  • config.ts      — Environment config, constants            │   │
│  │                                                              │   │
│  │  Depends on: nothing (no upward imports)                     │   │
│  └──────────────────────────────────────────────────────────────┘   │
│                                                                     │
├─────────────────────────────────────────────────────────────────────┤
│                         PostgreSQL                                  │
└─────────────────────────────────────────────────────────────────────┘
```

### Why Four Layers?

**Layer 1 (Shared)** — Pure utilities. No business logic, no domain
concepts. Database client, cryptographic primitives, ID generation, error
types. This layer has zero upward imports — it knows nothing about auth
or permissions.

**Layer 2 (Services)** — Two parallel services that own their respective
domains:

- **Auth Service** owns identity: users, passwords, sessions, tokens, MFA,
  API keys. It answers "who is this request from?"
- **Zanzibar Engine** owns authorization: tuples, schema, graph traversal,
  check/expand APIs. It answers "can this user do this thing?"

The Auth Service depends on the Zanzibar Engine for its OWN permissions
(e.g., "can this admin user manage other users?"). The Zanzibar Engine
does NOT depend on the Auth Service — it receives an already-authenticated
user identity from the HTTP layer.

**Layer 3 (HTTP)** — Routes, middleware, request/response formatting.
Thin. No business logic. Routes call service functions and format the
result. Middleware handles cross-cutting concerns: authentication
(extracting user identity from session/JWT/API key), rate limiting,
request tracing, audit logging.

**Layer 4 (Dashboard)** — A separate application that communicates with
the backend exclusively via the REST API and a WebSocket channel for
live updates. It's deployed independently and could be replaced without
touching the backend.

---

## 2. Import Rules

These are enforced via workspace package boundaries. Each layer is its
own Bun workspace package — cross-layer imports go through `package.json`
dependencies using `workspace:*`, not relative paths. A package can only
import what it explicitly declares as a dependency.

```
@permissions-engine/shared    → NEVER depends on any other workspace package
@permissions-engine/engine    → depends on @permissions-engine/shared ONLY
@permissions-engine/auth      → depends on @permissions-engine/shared and @permissions-engine/engine
@permissions-engine/api       → depends on @permissions-engine/auth, @permissions-engine/engine, and @permissions-engine/shared
@permissions-engine/dashboard → communicates via HTTP/WS only — no workspace dependencies on backend packages
```

Dependency graph (arrows = "depends on"):

```
@pe/api ──▶ @pe/auth ──▶ @pe/engine ──▶ @pe/shared
            │                                                                                    ▲
            └────────────────────────────────────────────────────────────────────────────────────┘
```

No circular dependencies. No backdoors. If you find yourself wanting
`@permissions-engine/engine` to depend on `@permissions-engine/auth`, you have a design problem.

---

## 3. Module Breakdown

The project is a **Bun workspace monorepo**. Each architectural layer maps
to its own workspace package under `packages/`. Shared dependency versions
are managed via **catalogs** in the root `package.json` — workspace packages
reference them with `catalog:` instead of hardcoding versions.

```
permissions-engine/                    # Monorepo root
├── package.json                       # workspaces: ["packages/*"], catalog definitions
├── tsconfig.json                      # Base TypeScript config (packages extend this)
├── bun.lock                           # Single lockfile for the entire monorepo
├── docker-compose.yml                 # Postgres for dev + test
├── docs/                              # Design documentation
│
└── packages/
    ├── shared/                        # @permissions-engine/shared — Layer 1
    │   ├── package.json               # No workspace dependencies
    │   ├── tsconfig.json              # Extends ../../tsconfig.json
    │   └── src/
    │       ├── index.ts               # Public API barrel export
    │       ├── db.ts                  # Drizzle client, connection pool config
    │       ├── errors.ts              # Error types + HTTP mapping
    │       ├── id.ts                  # ULID generation: usr_, ses_, key_, tup_, chg_
    │       ├── crypto.ts              # Argon2id, SHA-256, ECDSA, TOTP, random bytes
    │       ├── audit.ts               # Append-only audit log writer
    │       ├── config.ts              # Environment variables, constants
    │       └── schemas.ts             # Shared Zod schemas (errors, pagination)
    │
    ├── engine/                        # @permissions-engine/engine — Layer 2 (Zanzibar)
    │   ├── package.json               # depends on @permissions-engine/shared: "workspace:*"
    │   ├── tsconfig.json              # Extends ../../tsconfig.json
    │   └── src/
    │       ├── index.ts               # Public API barrel export
    │       ├── schema.ts              # Drizzle tables: tuples, changelog, schema_defs
    │       ├── engine.ts              # Core: check(), expand(), listObjects()
    │       ├── graph.ts               # Graph traversal, BFS/DFS, memoization
    │       ├── parser.ts              # Schema DSL parser + validator
    │       ├── types.ts               # Tuple, SubjectSet, Schema types
    │       ├── schemas.ts             # Zod + OpenAPI schemas for API
    │       ├── cache.ts               # Request-scoped + global tuple cache
    │       └── consistency.ts         # Consistency token management
    │
    ├── auth/                          # @permissions-engine/auth — Layer 2 (Authentication)
    │   ├── package.json               # depends on shared: "workspace:*", engine: "workspace:*"
    │   ├── tsconfig.json              # Extends ../../tsconfig.json
    │   └── src/
    │       ├── index.ts               # Public API barrel export
    │       ├── schema.ts              # Drizzle tables: users, sessions, tokens, keys
    │       ├── service.ts             # register, login, refresh, revoke
    │       ├── oauth.ts               # OAuth2 authorization code + PKCE flow
    │       ├── jwt.ts                 # ES256 sign/verify, token structure
    │       ├── session.ts             # Session create/validate/extend/revoke
    │       ├── mfa.ts                 # TOTP setup, verify, recovery codes
    │       ├── api-keys.ts            # Key generation, hashing, scoping, validation
    │       ├── password.ts            # Argon2id hash/verify
    │       ├── brute-force.ts         # Rate limiting, progressive delays, lockout
    │       ├── types.ts               # User, Session, Token types
    │       └── schemas.ts             # Zod + OpenAPI schemas for auth endpoints
    │
    ├── api/                           # @permissions-engine/api — Layer 3 (HTTP)
    │   ├── package.json               # depends on shared, engine, auth: "workspace:*"
    │   ├── tsconfig.json              # Extends ../../tsconfig.json
    │   └── src/
    │       ├── index.ts               # Hono app setup, Bun.serve() entrypoint
    │       ├── config.ts              # Env vars, constants, feature flags
    │       ├── openapi.ts             # OpenAPI spec config, Scalar UI
    │       ├── routes/
    │       │   ├── zanzibar.ts        # Zanzibar API routes
    │       │   └── auth.ts            # Auth API routes
    │       └── middleware/
    │           ├── authenticate.ts    # Extract identity from session/JWT/API key
    │           ├── authorize.ts       # Check permission via Zanzibar engine
    │           ├── rate-limit.ts      # Token bucket per IP/user
    │           ├── audit-log.ts       # Log every request + auth decision
    │           ├── error-handler.ts   # Error handler + CORS
    │           └── request-id.ts      # X-Request-ID generation + propagation
    │
    ├── dashboard/                     # @permissions-engine/dashboard — Layer 4 (React)
    │   ├── package.json               # No workspace dependencies on backend packages
    │   ├── tsconfig.json              # Extends ../../tsconfig.json
    │   └── src/
    │       ├── app/                   # Next.js app router pages
    │       ├── components/            # UI components
    │       │   ├── graph/             # Force-directed graph visualization
    │       │   ├── playground/        # Permission query playground
    │       │   ├── schema-editor/     # Schema DSL editor with validation
    │       │   ├── audit/             # Audit log viewer + timeline
    │       │   └── auth/              # Login, MFA, session management UI
    │       ├── hooks/                 # React hooks for API + WebSocket
    │       ├── lib/                   # API client, WebSocket client
    │       └── stores/               # State management
    │
    └── tests/                         # @permissions-engine/tests — Cross-package tests
        ├── package.json               # depends on all workspace packages: "workspace:*"
        ├── tsconfig.json              # Extends ../../tsconfig.json
        ├── unit/                      # Pure logic, no database
        │   ├── graph-traversal.test.ts
        │   ├── schema-parser.test.ts
        │   ├── set-operations.test.ts
        │   ├── cycle-detection.test.ts
        │   ├── jwt.test.ts
        │   ├── password.test.ts
        │   ├── totp.test.ts
        │   ├── api-key.test.ts
        │   └── brute-force.test.ts
        │
        ├── integration/               # Service + real Postgres
        │   ├── zanzibar/
        │   │   ├── check.test.ts
        │   │   ├── expand.test.ts
        │   │   ├── list-objects.test.ts
        │   │   ├── list-subjects.test.ts
        │   │   ├── write-tuples.test.ts
        │   │   ├── delete-tuples.test.ts
        │   │   ├── consistency.test.ts
        │   │   └── schema-load.test.ts
        │   │
        │   ├── auth/
        │   │   ├── registration.test.ts
        │   │   ├── login.test.ts
        │   │   ├── oauth-flow.test.ts
        │   │   ├── jwt-lifecycle.test.ts
        │   │   ├── mfa.test.ts
        │   │   ├── api-keys.test.ts
        │   │   ├── sessions.test.ts
        │   │   └── brute-force.test.ts
        │   │
        │   ├── concurrency/
        │   │   ├── parallel-writes.test.ts
        │   │   ├── write-check-race.test.ts
        │   │   ├── schema-reload.test.ts
        │   │   └── session-race.test.ts
        │   │
        │   └── invariants/
        │       ├── god-check.test.ts
        │       ├── schema-integrity.test.ts
        │       ├── changelog-completeness.test.ts
        │       └── check-determinism.test.ts
        │
        ├── e2e/                       # Full HTTP tests
        │   ├── auth-flow.test.ts
        │   ├── permission-flow.test.ts
        │   ├── api-key-flow.test.ts
        │   └── error-responses.test.ts
        │
        └── helpers/
            ├── setup.ts               # DB setup/teardown per test
            ├── factories.ts           # Test data: users, tuples, schemas
            ├── god-check.ts           # Graph invariant verification
            └── assertions.ts          # Custom matchers
```

### Workspace Dependency Graph

Each package declares its dependencies explicitly in its own `package.json`:

```jsonc
// packages/shared/package.json — no workspace deps
{ "name": "@permissions-engine/shared", "dependencies": {} }

// packages/engine/package.json
{ "name": "@permissions-engine/engine", "dependencies": { "@permissions-engine/shared": "workspace:*" } }

// packages/auth/package.json
{ "name": "@permissions-engine/auth", "dependencies": { "@permissions-engine/shared": "workspace:*", "@permissions-engine/engine": "workspace:*" } }

// packages/api/package.json
{ "name": "@permissions-engine/api", "dependencies": { "@permissions-engine/shared": "workspace:*", "@permissions-engine/engine": "workspace:*", "@permissions-engine/auth": "workspace:*" } }

// packages/dashboard/package.json — no workspace deps (HTTP/WS only)
{ "name": "@permissions-engine/dashboard", "dependencies": {} }
```

### Catalogs

Shared dependency versions are defined once in the root `package.json`
and referenced via the `catalog:` protocol. This prevents version drift
across packages.

```jsonc
// Root package.json
{
  "workspaces": {
    "packages": ["packages/*"],
    "catalog": {
      "@types/bun": "latest",
      "typescript": "^5"
    }
  }
}

// Any workspace package.json
{
  "devDependencies": {
    "@types/bun": "catalog:",       // resolves to "latest"
    "typescript": "catalog:"        // resolves to "^5"
  }
}
```

Update a version once in the root catalog → `bun install` → every package
picks it up. Named catalogs (`catalogs: { testing: { ... } }`) can be
added for grouping (e.g., `"catalog:testing"`).

---

## 4. Tech Stack

### Backend

| Layer | Technology | Why |
|---|---|---|
| Runtime | [Bun](https://bun.sh) | Native TypeScript, fast startup, built-in test runner, Web Crypto API |
| Monorepo | [Bun Workspaces](https://bun.sh/docs/install/workspaces) + [Catalogs](https://bun.sh/docs/install/catalogs) | Native workspace support, single lockfile, shared dependency versions via `catalog:` protocol |
| Framework | [Hono](https://hono.dev) + [`@hono/zod-openapi`](https://github.com/honojs/middleware/tree/main/packages/zod-openapi) | Lightweight (~14kb), Bun-native, OpenAPI 3.1 generation from Zod schemas |
| Database | [PostgreSQL 16](https://www.postgresql.org/docs/16/index.html) | ACID, recursive CTEs, row-level locking, GIN indexes |
| ORM | [Drizzle](https://orm.drizzle.team) | Type-safe SQL, raw SQL escape hatch, lightweight |
| Validation | [Zod](https://zod.dev) | Runtime validation + TypeScript types + OpenAPI docs from one schema |
| API Docs | [Scalar](https://scalar.com) | Modern OpenAPI UI at `/docs` |
| Crypto | Web Crypto API + [argon2](https://github.com/nicolo-ribaudo/tc39-proposal-argon2) | ES256 (ECDSA P-256), Argon2id, SHA-256, HMAC — no libsodium dependency |

### Frontend

| Layer | Technology | Why |
|---|---|---|
| Framework | [Next.js 15](https://nextjs.org) (App Router) | SSR for initial load, client-side for interactive features |
| Language | TypeScript | Same language as backend, shared types |
| Styling | [Tailwind CSS](https://tailwindcss.com) | Utility-first, no CSS-in-JS runtime overhead |
| Components | [shadcn/ui](https://ui.shadcn.com) | Accessible primitives, copy-paste ownership |
| Graph | [D3.js](https://d3js.org) (force-directed) | Full control over graph rendering, animation, interaction |
| Code Editor | [CodeMirror 6](https://codemirror.net/6/) | Schema DSL editor with syntax highlighting + validation |
| State | [Zustand](https://github.com/pmndrs/zustand) | Minimal, no boilerplate, works with React 19 |
| Data Fetching | [TanStack Query](https://tanstack.com/query) | Cache, refetch, optimistic updates, WebSocket integration |

### Why Not a Graph Database?

The natural question: "if the core data structure is a graph, why not use
Neo4j or Dgraph?"

1. **We already need Postgres** for auth (users, sessions, tokens), audit
   logs, and schema storage. Adding a graph database means two databases
   to operate, two connection pools, two failure modes, two backup
   strategies.

2. **Recursive CTEs handle shallow graphs well.** Most permission checks
   resolve in 1-5 hops. PostgreSQL's recursive CTEs are optimized for
   this. We only fall back to application-level traversal for deep graphs.

3. **Zanzibar itself uses a relational store.** Google's implementation
   runs on Spanner, which is a relational database. SpiceDB supports
   Postgres, CockroachDB, and MySQL — all relational. The Zanzibar data
   model (tuples as rows) maps naturally to relational tables.

4. **ACID matters.** A tuple write and its changelog entry must commit
   atomically. Graph databases have varying levels of transactional
   support. Postgres guarantees it.

5. **Operational simplicity.** One database. One backup. One monitoring
   stack. One team that understands it.

---

## 5. Data Flow

### Permission Check Flow

```
Frontend: "Can alice edit document:budget?"
     │
     ▼
┌─── HTTP Request ────────────────────────────────────────────────┐
│ POST /api/v1/check                                              │
│ Authorization: Bearer eyJhbG...  (JWT)                          │
│ Body: { object: "document:budget", permission: "edit",          │
│         subject: "user:alice", consistency_token: "tok_..." }   │
└────────────┬────────────────────────────────────────────────────┘
             │
             ▼
┌─── Authenticate Middleware ─────────────────────────────────────┐
│ 1. Extract Bearer token from Authorization header               │
│ 2. Verify JWT signature (ES256 with public key)                 │
│ 3. Check token expiry, issuer, audience claims                  │
│ 4. Extract user identity: { id: "usr_...", ... }                │
│ 5. Attach identity to request context                           │
│                                                                 │
│ Failure → 401 Unauthorized                                      │
└────────────┬────────────────────────────────────────────────────┘
             │
             ▼
┌─── Authorize Middleware ────────────────────────────────────────┐
│ "Can THIS user call the check API?"                             │
│ check(api:permissions, check, user:${ctx.user.id})              │
│                                                                 │
│ The permission engine protects ITSELF with its own engine.      │
│ Dogfooding. The API endpoints are resources in the graph.       │
│                                                                 │
│ Failure → 403 Forbidden                                         │
└────────────┬────────────────────────────────────────────────────┘
             │
             ▼
┌─── Validate (Zod) ─────────────────────────────────────────────┐
│ Parse and validate request body against Zod schema              │
│ Type-narrow: raw JSON → CheckRequest                            │
│                                                                 │
│ Failure → 400 Bad Request                                       │
└────────────┬────────────────────────────────────────────────────┘
             │
             ▼
┌─── Route Handler ──────────────────────────────────────────────┐
│ Thin. Calls engine.check() and formats the response.            │
└────────────┬────────────────────────────────────────────────────┘
             │
             ▼
┌─── Zanzibar Engine: check() ───────────────────────────────────┐
│                                                                 │
│ 1. Load schema for object type ("document")                     │
│ 2. Resolve permission definition: edit = owner + editor         │
│ 3. Create traversal context: { memo: Map, depth: 0, max: 25 }  │
│ 4. Evaluate union:                                              │
│    ├── Branch A: check(document:budget, owner, user:alice)      │
│    │   └── Query: SELECT FROM tuples WHERE object=...,          │
│    │       relation='owner', subject='user:alice'               │
│    │   └── Not found → DENY                                     │
│    └── Branch B: check(document:budget, editor, user:alice)     │
│        └── Query: SELECT FROM tuples WHERE object=...,          │
│            relation='editor'                                     │
│        └── Found: team:finance#member                           │
│        └── Recurse: check(team:finance, member, user:alice)     │
│            └── Query: SELECT FROM tuples WHERE object=...,      │
│                relation='member', subject='user:alice'          │
│            └── Found → ALLOW                                    │
│ 5. Short-circuit: union got ALLOW → result is ALLOW             │
│                                                                 │
└────────────┬────────────────────────────────────────────────────┘
             │
             ▼
┌─── Audit Log ──────────────────────────────────────────────────┐
│ INSERT INTO auth_audit_log:                                     │
│   event_type: 'permission_check'                                │
│   subject: 'user:alice'                                         │
│   object: 'document:budget'                                     │
│   permission: 'edit'                                            │
│   result: 'ALLOW'                                               │
│   resolution_depth: 3                                           │
│   latency_ms: 4.2                                               │
└────────────┬────────────────────────────────────────────────────┘
             │
             ▼
┌─── Response ───────────────────────────────────────────────────┐
│ 200 OK                                                          │
│ { "allowed": true, "resolution_depth": 3 }                      │
└─────────────────────────────────────────────────────────────────┘
```

### Authentication Flow

```
1. POST /api/v1/auth/login
   Body: { email: "alice@acme.com", password: "..." }

2. Brute force check:
   - Query failed_attempts for this email + IP
   - If locked out → 429 Too Many Requests (with Retry-After header)
   - If delayed → wait progressive delay, then continue

3. Credential validation:
   - Look up user by email
   - Verify password against Argon2id hash
   - If invalid → record failed attempt, return 401

4. MFA check:
   - If user has MFA enabled → return 200 with mfa_required: true
   - Client sends TOTP code to POST /api/v1/auth/mfa/verify
   - Verify TOTP against shared secret (±1 time step window)
   - If invalid → 401

5. Session creation:
   - Generate session ID (cryptographically random)
   - Store server-side: { user_id, ip, user_agent, created_at, expires_at }
   - Set cookie: session_id=...; HttpOnly; Secure; SameSite=Strict; Path=/

6. Token issuance:
   - Generate access token (JWT, ES256, 15-minute expiry)
   - Generate refresh token (opaque, 7-day expiry)
   - Store refresh token hash + family ID in database

7. Response: 200 OK
   Set-Cookie: session_id=...
   { access_token: "eyJ...", refresh_token: "ref_...", expires_in: 900 }
```

---

## 6. Error Handling Strategy

### Error Types

```typescript
// Permission errors
TupleNotFoundError             → 404
SchemaValidationError          → 400
InvalidTupleError              → 400
CycleDetectedError             → 409
SchemaConflictError            → 409

// Auth errors
InvalidCredentialsError        → 401
SessionExpiredError            → 401
TokenExpiredError              → 401
InsufficientPermissionError    → 403
AccountLockedError             → 429
MFARequiredError               → 403
InvalidMFACodeError            → 401
APIKeyRevokedError             → 401

// Validation errors
ValidationError                → 400

// System errors (should never happen)
GraphCorruptionError           → 500
AuditWriteFailureError         → 500
```

### Error Response Format

```json
{
  "error": {
    "type": "insufficient_permission",
    "message": "Subject 'user:bob' does not have 'manage_permissions' on 'api:permissions'",
    "details": {
      "subject": "user:bob",
      "object": "api:permissions",
      "permission": "manage_permissions",
      "checked_at": "tok_abc123"
    }
  }
}
```

`error.type` is a stable, machine-readable string. `error.message` is
human-readable and may change. `error.details` carries context that
varies by error type.

---

## 7. Concurrency Model

### Tuple Writes: Pessimistic Locking

When writing tuples, we lock the affected object to prevent concurrent
mutations from creating inconsistent state:

```sql
BEGIN;
  -- Lock all tuples for this object
  SELECT * FROM tuples WHERE object_type = $1 AND object_id = $2 FOR UPDATE;

  -- Validate against schema
  -- Insert new tuples
  -- Write changelog entries
  -- Run cycle detection (if structural relation)
COMMIT;
```

### Permission Checks: No Locking

Checks are read-only. They use `READ COMMITTED` isolation and never
acquire locks. Multiple checks can run concurrently against the same
data. Consistency is handled via consistency tokens (see
[01 — Core Concepts, Section 8](./01-core-concepts.md)).

### Schema Updates: Serialized

Schema changes are rare and critical. They're serialized with an
advisory lock:

```sql
SELECT pg_advisory_lock(hashtext('schema_update'));
-- Validate new schema
-- Check all existing tuples conform
-- Store new schema
-- Invalidate caches
SELECT pg_advisory_unlock(hashtext('schema_update'));
```

---

## 8. Dogfooding: The Engine Protects Itself

The permissions engine uses its own Zanzibar engine to control access to
its own APIs. This isn't a gimmick — it's the correct architecture.

The bootstrap schema:

```
definition api {
  relation admin: user
  relation operator: user
  relation viewer: user

  permission manage_schema = admin
  permission manage_permissions = admin + operator
  permission check = admin + operator + viewer
  permission expand = admin + operator + viewer
  permission list = admin + operator
  permission audit = admin
}

definition user_account {
  relation self: user
  relation admin: user

  permission read = self + admin
  permission update = self + admin
  permission delete = admin
  permission manage_mfa = self
}
```

The bootstrap process:
1. On first startup, seed the system schema and create the first admin user
2. The admin user has `admin` relation on `api:permissions`
3. All subsequent users are created through the API, which requires
   `manage_permissions` — enforced by the engine itself
4. No backdoor. If you lose admin access, you recover via the database
   directly (documented in the recovery runbook)

---

## 9. WebSocket: Live Updates

The frontend needs to reflect permission changes in real-time. When a
tuple is written or deleted, the graph visualization should update
without a page refresh.

Architecture:

```
┌─────────┐        ┌──────────┐        ┌──────────────┐
│ Frontend │◀──WS──│  Hono WS │◀──────│ Tuple Write  │
│ (D3.js)  │        │ Handler  │        │ (changelog)  │
└─────────┘        └──────────┘        └──────────────┘
```

When a tuple is written:
1. The write commits to Postgres (tuples table + changelog)
2. A PostgreSQL `NOTIFY` fires on the `tuple_changes` channel
3. The Hono WebSocket handler receives the notification via `LISTEN`
4. The handler broadcasts the change to all connected frontend clients
5. The frontend updates the graph visualization incrementally (no full
   reload)

We use PostgreSQL's built-in
[LISTEN/NOTIFY](https://www.postgresql.org/docs/current/sql-notify.html)
rather than Redis pub/sub or a message queue. One less infrastructure
dependency. For a single-server deployment, this is sufficient. If you
need horizontal scaling, swap NOTIFY for Redis pub/sub — the WebSocket
handler is abstracted behind a `ChangeEmitter` interface.

---

## 10. What We're NOT Building (And Why)

| Omitted | Reason |
|---|---|
| gRPC API | REST is sufficient for our scale. gRPC adds protobuf compilation, streaming complexity. Not worth it for a demo. |
| Multi-region replication | Zanzibar at Google runs on Spanner across data centers. We're on a single Postgres. The consistency model still applies — we just don't need cross-region. |
| Custom policy language | We use SpiceDB's schema syntax. Inventing a new DSL adds no engineering signal. |
| Email/SMS delivery | Registration and MFA don't need real email/SMS for demo purposes. We log OTP codes to stdout in development. |
| Social login (Google, GitHub) | Adds OAuth provider integration complexity without teaching anything about auth internals. We build the OAuth server, not the client. |
| Kubernetes / Docker Swarm | Deployment is a single container. Orchestration is out of scope. |

---

Previous: [01 — Core Concepts](./01-core-concepts.md) | Next: [02a — Zanzibar Engine](./02a-zanzibar-engine.md)
