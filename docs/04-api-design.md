# API Design — Every Endpoint, Every Decision

The API surface is split into two domains: the **Zanzibar engine** (permission
operations) and the **auth system** (identity operations). Both follow the
same conventions, error format, and design principles.

---

## Design Principles

1. **Every endpoint has one job.** Check does check. Expand does expand.
   No multi-purpose endpoints that behave differently based on parameters.
2. **POST for queries that take a body.** `check` and `expand` are reads,
   but they take complex structured input. POST with a JSON body is clearer
   than cramming tuples into query strings.
   [Google APIs](https://cloud.google.com/apis/design/custom_methods) and
   [SpiceDB](https://authzed.com/docs/reference/api) use the same pattern.
3. **Consistency tokens everywhere.** Every write returns a token. Every
   read accepts an optional token. You can always guarantee read-your-writes.
4. **Errors are structured.** Every error has `type`, `message`, and
   optional `details`. No bare strings, no HTML error pages, no surprises.
5. **Auth is layered.** Every request is authenticated (who are you?) then
   authorized (can you call this endpoint?). The engine dogfoods itself
   for authorization.
6. **OpenAPI 3.1 from code.** The spec is generated from Zod schemas. No
   separate YAML file. Interactive docs at `/docs` via Scalar.

---

## Base URL

```
http://localhost:3000/api/v1
```

Versioned. When the API shape changes, `/v1` clients continue working.

## Documentation

| URL | What |
|---|---|
| `GET /docs` | Interactive API docs (Scalar UI) |
| `GET /openapi.json` | Raw OpenAPI 3.1 JSON spec |

---

## Headers

### Every Request

| Header | Required | Value |
|---|---|---|
| `Content-Type` | Yes (POST/PUT) | `application/json` |
| `Authorization` | Yes | `Bearer <jwt>` or `Bearer <api_key>` |

### Optional

| Header | Purpose |
|---|---|
| `X-Consistency-Token` | Minimum freshness guarantee for reads (see [01-core-concepts.md §8](./01-core-concepts.md)) |
| `X-Request-ID` | Client-provided request ID for tracing. If absent, server generates one. |

### Every Response

| Header | Purpose |
|---|---|
| `X-Request-ID` | Echoes or generates request ID |
| `X-Consistency-Token` | Present on write responses — the token for subsequent reads |

---

# Zanzibar API

## POST /api/v1/permissions/check

The core question: **"Can this subject do this action on this object?"**

This is the hot path. Every authorization decision in a consuming
application hits this endpoint. It must be fast.

**Request:**
```json
{
  "object": {
    "type": "document",
    "id": "budget"
  },
  "permission": "edit",
  "subject": {
    "type": "user",
    "id": "usr_01HX..."
  }
}
```

| Field | Type | Required | Rules |
|---|---|---|---|
| `object.type` | string | Yes | Must be a defined type in the active schema |
| `object.id` | string | Yes | 1-256 chars, alphanumeric + `_` + `-` |
| `permission` | string | Yes | Must be a defined permission for the object type |
| `subject.type` | string | Yes | Must be a defined type in the active schema |
| `subject.id` | string | Yes | 1-256 chars |

**Response: 200 OK**
```json
{
  "allowed": true,
  "checked_at": "tok_01HX...",
  "resolution": {
    "depth": 3,
    "latency_ms": 4.2
  }
}
```

| Field | Type | Description |
|---|---|---|
| `allowed` | boolean | The answer. `true` = subject has the permission. |
| `checked_at` | string | Consistency token representing the data snapshot used for this check. Can be passed to subsequent calls. |
| `resolution.depth` | integer | How many hops the traversal took. 1 = direct tuple match. Higher = subject set resolution. |
| `resolution.latency_ms` | number | Server-side processing time in milliseconds. |

**Errors:**

| Status | Type | When |
|---|---|---|
| 400 | `validation_error` | Invalid object type, missing fields |
| 400 | `schema_error` | Permission doesn't exist for this object type |
| 401 | `unauthenticated` | Missing or invalid credentials |
| 403 | `forbidden` | Caller doesn't have `check` scope |

**Performance target:** p50 < 5ms, p99 < 25ms (with warm cache, depth ≤ 3).

---

## POST /api/v1/permissions/expand

**"Why does this permission resolve the way it does?"**

Returns the full permission resolution tree. Shows every path through the
graph — every relation, every subject set, every arrow traversal. This
is what powers the frontend visualization.

**Request:**
```json
{
  "object": {
    "type": "document",
    "id": "budget"
  },
  "permission": "view"
}
```

| Field | Type | Required | Rules |
|---|---|---|---|
| `object.type` | string | Yes | Defined type in active schema |
| `object.id` | string | Yes | 1-256 chars |
| `permission` | string | Yes | Defined permission for the object type |

**Response: 200 OK**
```json
{
  "tree": {
    "type": "union",
    "permission": "view",
    "children": [
      {
        "type": "leaf",
        "relation": "owner",
        "subjects": [
          { "type": "user", "id": "usr_01HA...", "name": "alice" }
        ]
      },
      {
        "type": "leaf",
        "relation": "editor",
        "subjects": [
          { "type": "user", "id": "usr_01HB...", "name": "bob", "direct": true },
          {
            "type": "subject_set",
            "ref": { "type": "team", "id": "finance", "relation": "member" },
            "resolved_subjects": [
              { "type": "user", "id": "usr_01HA...", "name": "alice" },
              { "type": "user", "id": "usr_01HC...", "name": "dave" }
            ]
          }
        ]
      },
      {
        "type": "leaf",
        "relation": "viewer",
        "subjects": [
          { "type": "user", "id": "usr_01HD...", "name": "charlie" }
        ]
      },
      {
        "type": "arrow",
        "from_relation": "parent",
        "computed_permission": "view",
        "targets": [
          {
            "object": { "type": "folder", "id": "reports" },
            "tree": {
              "type": "union",
              "permission": "view",
              "children": [ "..." ]
            }
          }
        ]
      }
    ]
  },
  "expanded_at": "tok_01HX..."
}
```

Tree node types:

| Node Type | Meaning |
|---|---|
| `union` | Any child granting access → ALLOW (`+` operator) |
| `intersection` | All children must grant access (`&` operator) |
| `exclusion` | Base grants MINUS subtract grants (`-` operator) |
| `leaf` | Terminal node — lists direct subjects and subject sets |
| `arrow` | Traversal to another object's permission tree (`->` operator) |

**Errors:**

| Status | Type | When |
|---|---|---|
| 400 | `validation_error` | Invalid input |
| 400 | `schema_error` | Permission doesn't exist for this type |
| 401 | `unauthenticated` | Missing or invalid credentials |
| 403 | `forbidden` | Caller doesn't have `check` scope |

---

## POST /api/v1/permissions/list-objects

**"Which objects of this type can this subject access?"**

Reverse traversal. Computationally expensive. Paginated.

**Request:**
```json
{
  "subject": {
    "type": "user",
    "id": "usr_01HA..."
  },
  "permission": "view",
  "object_type": "document",
  "limit": 20,
  "cursor": null
}
```

| Field | Type | Required | Rules |
|---|---|---|---|
| `subject.type` | string | Yes | Defined type |
| `subject.id` | string | Yes | 1-256 chars |
| `permission` | string | Yes | Must exist on `object_type` |
| `object_type` | string | Yes | Defined type |
| `limit` | integer | No | Default 20, max 1000 |
| `cursor` | string | No | Cursor from previous response |

**Response: 200 OK**
```json
{
  "objects": [
    { "type": "document", "id": "budget" },
    { "type": "document", "id": "roadmap" },
    { "type": "document", "id": "q4-plan" }
  ],
  "has_more": true,
  "cursor": "tup_01HX...",
  "listed_at": "tok_01HX..."
}
```

**Errors:**

| Status | Type | When |
|---|---|---|
| 400 | `validation_error` | Invalid input |
| 401 | `unauthenticated` | Missing or invalid credentials |
| 403 | `forbidden` | Caller doesn't have `read` scope |

**Performance note:** This is the most expensive Zanzibar operation.
SpiceDB and OpenFGA both note this in their docs. We enforce a hard
`limit` and return `has_more` for pagination. There is no "get all"
option.

---

## POST /api/v1/permissions/list-subjects

**"Who has this permission on this object?"**

**Request:**
```json
{
  "object": {
    "type": "document",
    "id": "budget"
  },
  "permission": "edit",
  "subject_type": "user",
  "limit": 50,
  "cursor": null
}
```

**Response: 200 OK**
```json
{
  "subjects": [
    { "type": "user", "id": "usr_01HA...", "name": "alice", "access_path": "direct" },
    { "type": "user", "id": "usr_01HB...", "name": "bob", "access_path": "direct" },
    { "type": "user", "id": "usr_01HC...", "name": "dave", "access_path": "team:finance#member" }
  ],
  "has_more": false,
  "cursor": null,
  "listed_at": "tok_01HX..."
}
```

The `access_path` field shows HOW each subject has access — direct tuple
or via a subject set chain. This is essential for the sharing UI ("dave
has access because he's a member of team:finance").

---

## POST /api/v1/permissions/read

**"What raw tuples exist for this filter?"**

Direct tuple lookup — no graph traversal, no permission computation.
Returns exactly what's stored.

**Request:**
```json
{
  "filter": {
    "object_type": "document",
    "object_id": "budget",
    "relation": "editor"
  },
  "limit": 100,
  "cursor": null
}
```

All filter fields are optional. Omitting a field broadens the query:
- No `object_id` → all objects of that type
- No `relation` → all relations
- No `object_type` → requires at least one other filter (no full table scan)

**Response: 200 OK**
```json
{
  "tuples": [
    {
      "id": "tup_01HX...",
      "object": { "type": "document", "id": "budget" },
      "relation": "editor",
      "subject": { "type": "user", "id": "usr_01HB..." },
      "created_at": "2025-01-15T09:00:00Z",
      "created_by": "usr_01HA..."
    },
    {
      "id": "tup_01HY...",
      "object": { "type": "document", "id": "budget" },
      "relation": "editor",
      "subject": { "type": "team", "id": "finance", "relation": "member" },
      "created_at": "2025-01-15T09:05:00Z",
      "created_by": "usr_01HA..."
    }
  ],
  "has_more": false,
  "cursor": null,
  "read_at": "tok_01HX..."
}
```

---

## POST /api/v1/permissions/write

**"Grant or revoke relationships."**

Atomic batch operation. All writes and deletes in a single request succeed
or fail together (PostgreSQL transaction).

**Request:**
```json
{
  "writes": [
    {
      "object": { "type": "document", "id": "budget" },
      "relation": "editor",
      "subject": { "type": "user", "id": "usr_01HB..." }
    },
    {
      "object": { "type": "document", "id": "budget" },
      "relation": "viewer",
      "subject": { "type": "team", "id": "engineering", "relation": "member" }
    }
  ],
  "deletes": [
    {
      "object": { "type": "document", "id": "budget" },
      "relation": "viewer",
      "subject": { "type": "user", "id": "usr_01HD..." }
    }
  ]
}
```

| Field | Type | Required | Rules |
|---|---|---|---|
| `writes` | array | No | Tuples to add. Each must conform to the active schema. Max 100 per request. |
| `deletes` | array | No | Tuples to remove. Must exist (no error if they don't — idempotent). Max 100 per request. |

At least one of `writes` or `deletes` must be non-empty.

**Response: 200 OK**
```json
{
  "written_at": "tok_01HX...",
  "writes_applied": 2,
  "deletes_applied": 1
}
```

| Field | Type | Description |
|---|---|---|
| `written_at` | string | Consistency token. Pass this to subsequent check/read calls to guarantee visibility of these changes. |
| `writes_applied` | integer | Number of new tuples created. May be less than `writes.length` if some already existed (idempotent — no error). |
| `deletes_applied` | integer | Number of tuples removed. May be less than `deletes.length` if some didn't exist (idempotent — no error). |

**Errors:**

| Status | Type | When |
|---|---|---|
| 400 | `validation_error` | Invalid tuple format, empty request |
| 400 | `schema_error` | Tuple doesn't conform to active schema (invalid type, relation, or subject type) |
| 401 | `unauthenticated` | Missing or invalid credentials |
| 403 | `forbidden` | Caller doesn't have `write` scope |
| 409 | `cycle_detected` | Writing this tuple would create a cycle in hierarchical relations |

**Schema validation on write:** Every tuple in `writes` is validated
against the active schema before insertion:
1. `object.type` must be a defined type
2. `relation` must be a defined relation on that type
3. `subject.type` must be an allowed subject type for that relation
4. If `subject.relation` is present, `subject.type` must have that relation

If any tuple fails validation, the entire batch is rejected. No partial
writes.

---

## POST /api/v1/permissions/schema

**"Deploy a new permission schema."**

Replaces the active schema. This is a critical operation — it changes how
ALL permission checks resolve.

**Request:**
```json
{
  "schema": "definition user {}\n\ndefinition document {\n  relation owner: user\n  relation editor: user\n\n  permission edit = owner + editor\n  permission view = owner + editor\n  permission delete = owner\n}"
}
```

| Field | Type | Required | Rules |
|---|---|---|---|
| `schema` | string | Yes | Valid schema DSL text. Parsed, validated, and type-checked before activation. |

**Response: 200 OK**
```json
{
  "version": 4,
  "checksum": "sha256:a1b2c3d4...",
  "types_defined": ["user", "document"],
  "activated_at": "2025-01-15T10:00:00Z",
  "warnings": []
}
```

**Validation pipeline (runs before activation):**

1. **Parse.** Tokenize and parse the DSL into an AST. Syntax errors →
   400 with error position.
2. **Semantic validation.** Check type references, relation references,
   permission cycles, subject set validity. Errors → 400 with details.
3. **Compatibility check.** Query all existing tuples and verify they
   conform to the new schema. If any tuple would become invalid under
   the new schema, the response includes a warning:
   ```json
   {
     "warnings": [
       {
         "type": "orphaned_tuples",
         "count": 3,
         "details": "3 tuples reference relation 'reviewer' on type 'document', which is not defined in the new schema"
       }
     ]
   }
   ```
4. **Activation.** Deactivate old schema, activate new schema, flush
   caches.

**Errors:**

| Status | Type | When |
|---|---|---|
| 400 | `schema_parse_error` | DSL syntax error (includes line/column) |
| 400 | `schema_validation_error` | Semantic error (undefined types, cycles) |
| 401 | `unauthenticated` | Missing or invalid credentials |
| 403 | `forbidden` | Caller doesn't have `schema` scope |
| 409 | `schema_conflict` | Schema with identical checksum already exists |

---

# Auth API

## POST /api/v1/auth/register

Create a new user account.

**Request:**
```json
{
  "email": "alice@acme.com",
  "password": "correct-horse-battery-staple",
  "name": "Alice Chen"
}
```

| Field | Type | Required | Rules |
|---|---|---|---|
| `email` | string | Yes | Valid email format (RFC 5322). Case-insensitive uniqueness. |
| `password` | string | Yes | Minimum 10 characters. No maximum. Checked against HaveIBeenPwned k-anonymity API. |
| `name` | string | Yes | 1-200 characters. Display name. |

**Response: 201 Created**
```json
{
  "user": {
    "id": "usr_01HX...",
    "email": "alice@acme.com",
    "name": "Alice Chen",
    "mfa_enabled": false,
    "created_at": "2025-01-15T10:00:00Z"
  }
}
```

No password hash in the response. No tokens issued — the user must
log in separately after registration.

**Errors:**

| Status | Type | When |
|---|---|---|
| 400 | `validation_error` | Invalid email format, password too short |
| 400 | `password_compromised` | Password found in known breach database |
| 409 | `email_taken` | Email already registered |

---

## POST /api/v1/auth/login

Authenticate with email and password.

**Request:**
```json
{
  "email": "alice@acme.com",
  "password": "correct-horse-battery-staple"
}
```

**Response: 200 OK (no MFA)**
```json
{
  "access_token": "eyJhbGciOiJFUzI1NiIs...",
  "refresh_token": "ref_01HX...",
  "token_type": "Bearer",
  "expires_in": 900,
  "user": {
    "id": "usr_01HX...",
    "email": "alice@acme.com",
    "name": "Alice Chen",
    "mfa_enabled": false
  }
}
```

Also sets the session cookie:
```
Set-Cookie: sid=ses_01HX...; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=86400
```

**Response: 200 OK (MFA required)**
```json
{
  "mfa_required": true,
  "challenge_token": "mfa_01HX...",
  "methods": ["totp"],
  "expires_in": 300
}
```

When MFA is required, no access token or session is issued yet. The
client must call `/auth/mfa/verify` with the challenge token and a
TOTP code.

**Errors:**

| Status | Type | When |
|---|---|---|
| 400 | `validation_error` | Missing email or password |
| 401 | `invalid_credentials` | Wrong email or password (same message for both — prevents email enumeration) |
| 429 | `account_locked` | Too many failed attempts. Includes `Retry-After` header. |

---

## POST /api/v1/auth/mfa/verify

Complete MFA challenge after login.

**Request:**
```json
{
  "challenge_token": "mfa_01HX...",
  "code": "123456"
}
```

| Field | Type | Required | Rules |
|---|---|---|---|
| `challenge_token` | string | Yes | From the login response. 5-minute TTL. |
| `code` | string | Yes | 6-digit TOTP code, or 8-character recovery code. |

**Response: 200 OK**
```json
{
  "access_token": "eyJhbGciOiJFUzI1NiIs...",
  "refresh_token": "ref_01HX...",
  "token_type": "Bearer",
  "expires_in": 900,
  "user": {
    "id": "usr_01HX...",
    "email": "alice@acme.com",
    "name": "Alice Chen",
    "mfa_enabled": true
  },
  "recovery_codes_remaining": 7
}
```

If a recovery code was used instead of TOTP, `recovery_codes_remaining`
reflects the updated count.

**Errors:**

| Status | Type | When |
|---|---|---|
| 400 | `validation_error` | Missing fields |
| 401 | `invalid_mfa_code` | Wrong TOTP code or recovery code |
| 401 | `challenge_expired` | Challenge token expired (>5 min) |
| 401 | `challenge_invalid` | Challenge token doesn't exist or was already used |

---

## POST /api/v1/auth/mfa/setup

Enable MFA for the authenticated user. Returns the TOTP secret and
recovery codes.

**Request:** Empty body. Uses the authenticated user's identity.

**Response: 200 OK**
```json
{
  "secret": "JBSWY3DPEHPK3PXP",
  "uri": "otpauth://totp/PermEngine:alice@acme.com?secret=JBSWY3DPEHPK3PXP&issuer=PermEngine&algorithm=SHA1&digits=6&period=30",
  "qr_code": "data:image/png;base64,iVBOR...",
  "recovery_codes": [
    "A7K2-M9X4",
    "B3L8-N2Y6",
    "C5M1-P4Z8",
    "D9N3-Q7A2",
    "E2P5-R8B4",
    "F6Q7-S1C6",
    "G8R9-T3D8",
    "H1S2-U5E1"
  ],
  "verify_by": "2025-01-15T10:05:00Z"
}
```

**MFA is NOT active yet.** The user must verify by submitting a valid
TOTP code to `/auth/mfa/confirm` within 5 minutes. This prevents lockout
from scanning errors.

Recovery codes are shown **once.** They are not retrievable after this
response. They are stored as bcrypt hashes.

---

## POST /api/v1/auth/mfa/confirm

Confirm MFA setup by verifying a TOTP code. This activates MFA on the
account.

**Request:**
```json
{
  "code": "123456"
}
```

**Response: 200 OK**
```json
{
  "mfa_enabled": true,
  "enabled_at": "2025-01-15T10:01:30Z"
}
```

After this, all subsequent logins require a TOTP code.

---

## POST /api/v1/auth/refresh

Exchange a refresh token for a new access token + refresh token pair.

**Request:**
```json
{
  "refresh_token": "ref_01HX..."
}
```

**Response: 200 OK**
```json
{
  "access_token": "eyJhbGciOiJFUzI1NiIs...",
  "refresh_token": "ref_01HY...",
  "token_type": "Bearer",
  "expires_in": 900
}
```

Note: the response contains a NEW refresh token. The old one is consumed.
Using the old token again triggers theft detection (see
[02b-authentication.md §7](./02b-authentication.md)).

**Errors:**

| Status | Type | When |
|---|---|---|
| 401 | `token_expired` | Refresh token past its 7-day TTL |
| 401 | `token_revoked` | Token was explicitly revoked (logout, admin action) |
| 401 | `token_consumed` | Token was already used → **theft detected** → entire token family revoked |

---

## POST /api/v1/auth/logout

End the current session and revoke associated tokens.

**Request:** Empty body. Uses the session cookie or Bearer token.

**Response: 200 OK**
```json
{
  "logged_out": true
}
```

Also clears the session cookie:
```
Set-Cookie: sid=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0
```

What happens server-side:
1. Session marked as revoked (`revoked_at = now()`, `revoked_reason = 'logout'`)
2. Current refresh token family revoked
3. Audit log entry written

---

## GET /api/v1/auth/sessions

List active sessions for the authenticated user.

**Response: 200 OK**
```json
{
  "sessions": [
    {
      "id": "ses_01HX...",
      "ip_address": "192.168.1.42",
      "user_agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)...",
      "created_at": "2025-01-15T08:00:00Z",
      "last_active_at": "2025-01-15T10:30:00Z",
      "current": true
    },
    {
      "id": "ses_01HW...",
      "ip_address": "10.0.0.5",
      "user_agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)...",
      "created_at": "2025-01-14T14:00:00Z",
      "last_active_at": "2025-01-14T18:00:00Z",
      "current": false
    }
  ]
}
```

The `current` field indicates which session belongs to the requesting
client.

---

## DELETE /api/v1/auth/sessions/:id

Revoke a specific session.

**Response: 200 OK**
```json
{
  "revoked": true,
  "session_id": "ses_01HW..."
}
```

A user can revoke any of their own sessions. Admins can revoke any user's
sessions (authorized via the Zanzibar engine).

---

## POST /api/v1/auth/api-keys

Create a new API key.

**Request:**
```json
{
  "name": "CI Pipeline",
  "scopes": ["check", "read"],
  "expires_in": 7776000
}
```

| Field | Type | Required | Rules |
|---|---|---|---|
| `name` | string | Yes | 1-100 characters. Human-readable label. |
| `scopes` | string[] | Yes | At least one scope. Valid: `check`, `read`, `write`, `schema`, `admin`. |
| `expires_in` | integer | No | TTL in seconds. Omit for no expiry. Max 365 days. |

**Response: 201 Created**
```json
{
  "id": "key_01HX...",
  "key": "pe_live_usr01HX_7f8a9b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a",
  "name": "CI Pipeline",
  "prefix": "pe_live_...7f8a",
  "scopes": ["check", "read"],
  "created_at": "2025-01-15T10:00:00Z",
  "expires_at": "2025-04-15T10:00:00Z"
}
```

The `key` field contains the full API key. **It is displayed once and
never again.** After this response, only the `prefix` is available
(for identification in the UI). If the key is lost, create a new one.

---

## GET /api/v1/auth/api-keys

List API keys for the authenticated user.

**Response: 200 OK**
```json
{
  "keys": [
    {
      "id": "key_01HX...",
      "name": "CI Pipeline",
      "prefix": "pe_live_...7f8a",
      "scopes": ["check", "read"],
      "created_at": "2025-01-15T10:00:00Z",
      "last_used_at": "2025-01-15T11:30:00Z",
      "expires_at": "2025-04-15T10:00:00Z"
    }
  ]
}
```

Note: no `key` field. The full key is only returned at creation.

---

## DELETE /api/v1/auth/api-keys/:id

Revoke an API key. Immediate. Subsequent requests with this key → 401.

**Response: 200 OK**
```json
{
  "revoked": true,
  "key_id": "key_01HX..."
}
```

---

## POST /api/v1/auth/password

Change the authenticated user's password.

**Request:**
```json
{
  "current_password": "old-password-here",
  "new_password": "new-correct-horse-battery-staple"
}
```

| Field | Type | Required | Rules |
|---|---|---|---|
| `current_password` | string | Yes | Must match current password |
| `new_password` | string | Yes | Minimum 10 characters. Checked against HaveIBeenPwned. |

**Response: 200 OK**
```json
{
  "password_changed": true,
  "sessions_revoked": 3
}
```

On password change:
1. Verify current password
2. Hash new password with Argon2id
3. Update user record
4. Revoke ALL other sessions (the current session stays active)
5. Revoke ALL refresh token families
6. Audit log entry

The `sessions_revoked` count tells the user how many other sessions were
terminated. This is a security measure — if someone else has their
password, they're immediately logged out everywhere.

---

# Shared

## GET /health

Health check. No authentication required.

**Response: 200 OK**
```json
{
  "status": "healthy",
  "version": "1.0.0",
  "uptime_seconds": 3600,
  "database": "connected"
}
```

---

## Error Response Format

Every error follows the same structure:

```json
{
  "error": {
    "type": "schema_error",
    "message": "Permission 'delete' is not defined on type 'folder'",
    "details": {
      "object_type": "folder",
      "permission": "delete",
      "defined_permissions": ["view", "edit"]
    }
  }
}
```

| Field | Always Present | Description |
|---|---|---|
| `error.type` | Yes | Machine-readable, stable error code (snake_case). Used for programmatic error handling. Never changes between versions. |
| `error.message` | Yes | Human-readable explanation. May change between versions. Don't parse this. |
| `error.details` | No | Structured context. Schema varies by error type. |

### Error Types

| Type | HTTP | Domain | When |
|---|---|---|---|
| `validation_error` | 400 | Both | Request body failed Zod validation |
| `schema_error` | 400 | Zanzibar | Permission/type doesn't exist in schema |
| `schema_parse_error` | 400 | Zanzibar | Schema DSL syntax error |
| `schema_validation_error` | 400 | Zanzibar | Schema semantic error |
| `password_compromised` | 400 | Auth | Password found in breach database |
| `unauthenticated` | 401 | Both | No valid credentials provided |
| `invalid_credentials` | 401 | Auth | Wrong email/password |
| `invalid_mfa_code` | 401 | Auth | Wrong TOTP or recovery code |
| `challenge_expired` | 401 | Auth | MFA challenge token expired |
| `challenge_invalid` | 401 | Auth | MFA challenge token invalid |
| `token_expired` | 401 | Auth | JWT or refresh token expired |
| `token_revoked` | 401 | Auth | Token explicitly revoked |
| `token_consumed` | 401 | Auth | Refresh token already used (theft detected) |
| `api_key_revoked` | 401 | Auth | API key has been revoked |
| `forbidden` | 403 | Both | Authenticated but insufficient permissions |
| `not_found` | 404 | Both | Resource doesn't exist |
| `email_taken` | 409 | Auth | Email already registered |
| `cycle_detected` | 409 | Zanzibar | Tuple would create graph cycle |
| `schema_conflict` | 409 | Zanzibar | Identical schema already deployed |
| `account_locked` | 429 | Auth | Too many failed login attempts |
| `rate_limited` | 429 | Both | Per-IP rate limit exceeded |
| `internal_error` | 500 | Both | Bug. Should never happen. |
| `graph_corruption` | 500 | Zanzibar | God check failed. STOP EVERYTHING. |

---

## Status Codes Summary

| Code | Meaning | When |
|---|---|---|
| 200 | OK | Successful read, check, or update |
| 201 | Created | New user or API key created |
| 400 | Bad Request | Invalid input or schema error |
| 401 | Unauthorized | Missing, expired, or invalid credentials |
| 403 | Forbidden | Valid credentials but insufficient permissions |
| 404 | Not Found | Resource doesn't exist |
| 409 | Conflict | Duplicate, cycle, or schema conflict |
| 429 | Too Many Requests | Rate limit or account lockout. Includes `Retry-After` header. |
| 500 | Internal Server Error | Bug. Includes `X-Request-ID` for debugging. |

---

## Rate Limiting

| Scope | Limit | Window | Header |
|---|---|---|---|
| Per IP (unauthenticated) | 60 requests | 1 minute | `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` |
| Per IP (authenticated) | 300 requests | 1 minute | Same headers |
| Per user (login attempts) | 10 attempts | 15 minutes | `Retry-After` on 429 |
| Schema deploy | 5 deploys | 1 hour | — |

Rate limit headers are included on every response. When the limit is
exceeded, the response is `429 Too Many Requests` with a `Retry-After`
header indicating seconds until the limit resets.

---

Previous: [03 — Data Model](./03-data-model.md) | Next: [05 — Invariants](./05-invariants.md)
