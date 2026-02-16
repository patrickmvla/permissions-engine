# Core Concepts — Understanding Authorization From The Ground Up

Before writing a single line of code, you need to understand why most
authorization systems fail, how Google solved it at planet scale, and why
the naive approach every team starts with eventually collapses.

This document is dense. It references the actual papers, RFCs, and formal
models that underpin modern authorization. If you don't understand
something here, you won't understand why the code is shaped the way it is.

---

## 1. The Problem: Why Can't We Just Use Roles?

The naive approach to authorization:

```
users table
├── id
├── name
└── role: "admin" | "editor" | "viewer"
```

Then in every endpoint:

```typescript
if (user.role === "admin") {
  // allow
}
```

This breaks in every way that matters:

- **No resource-level granularity** — Alice is an "editor," but editor of
  WHAT? Every document? Every project? You can't express "Alice can edit
  Document A but not Document B."
- **Role explosion** — You end up with `project_a_editor`,
  `project_b_viewer`, `project_a_admin_but_only_on_weekdays`. The role
  table grows without bound.
- **No hierarchy** — If the Engineering org contains Team Alpha, and Team
  Alpha owns Service X, does an Engineering admin have access to Service X?
  With flat roles, you hard-code every relationship.
- **No auditability** — "Why does this user have access?" becomes an
  impossible question. The role was assigned six months ago by someone who
  left the company.
- **Cross-cutting relationships** — Users belong to teams, teams belong to
  orgs, documents belong to projects, projects belong to orgs. Roles can't
  express this graph. They're flat labels on a flat table.

Every authorization nightmare — the intern who had production access, the
contractor who could see customer data after their engagement ended, the
"just make them admin" shortcut that became permanent — traces back to
systems that treated authorization as a string comparison.

---

## 2. The Evolution: ACL → RBAC → ABAC → ReBAC

Authorization models evolved because each one hit a wall. Understanding
why each failed is critical to understanding why ReBAC exists.

### ACL (Access Control Lists)

The oldest model. Originated in Multics (1965) and carried into UNIX file
permissions, Windows NTFS, and early web systems.

```
document_123: [alice:read, alice:write, bob:read]
```

Formally, an ACL is a mapping `ACL: Object → Set<(Subject, Permission)>`.
Every object carries its own list of who can do what.

**Where it fails:** With `n` users and `m` objects, you're maintaining up
to `n × m` entries. No inheritance, no groups, no structure. POSIX ACLs
(see [POSIX.1e draft 17](https://www.usenix.org/legacy/events/usenix03/tech/freenix03/gruenbacher.html))
tried to add groups and defaults, but the model is fundamentally flat.

### RBAC (Role-Based Access Control)

Formalized by [Sandhu et al. (1996)](https://csrc.nist.gov/CSRC/media/Projects/Role-Based-Access-Control/documents/sandhu96.pdf)
and standardized as [NIST RBAC (INCITS 359-2012)](https://csrc.nist.gov/projects/role-based-access-control).

```
roles: { editor: [read, write, delete], viewer: [read] }
user_roles: { alice: editor, bob: viewer }
```

NIST defines four RBAC levels:
- **RBAC₀ (flat)** — users → roles → permissions. No hierarchy.
- **RBAC₁ (hierarchical)** — roles inherit from other roles (senior_editor inherits editor).
- **RBAC₂ (constrained)** — adds separation of duty constraints (a user
  can't be both auditor and approver).
- **RBAC₃** — combines RBAC₁ + RBAC₂.

Even RBAC₃ can't answer "alice is an editor OF THIS SPECIFIC DOCUMENT."
Roles are identity-scoped, not resource-scoped. You can bolt on resource
scoping, but then you're back to ACLs with a role label on top.

### ABAC (Attribute-Based Access Control)

Formalized by [NIST SP 800-162 (2014)](https://csrc.nist.gov/publications/detail/sp/800-162/final).
Policies are rules over attributes of subjects, objects, actions, and
environment (time, IP, device).

```
allow if user.department == "engineering"
  AND resource.classification != "restricted"
  AND environment.time_of_day BETWEEN "09:00" AND "17:00"
```

Expressive. Also impossible to reason about at scale. The policy
evaluation problem is NP-complete in the general case
(see [Li et al., 2009](https://doi.org/10.1145/1533057.1533070) for
formal analysis of policy conflict detection). When you have 200 policies
with overlapping conditions, answering "can alice access this document?"
requires executing the entire policy engine. You can't look at the data
and understand the answer — you have to run the code.

XACML ([OASIS standard](http://docs.oasis-open.org/xacml/3.0/xacml-3.0-core-spec-os-en.html))
is the canonical ABAC implementation. It's XML-based, verbose, and
notoriously difficult to debug. Most teams who adopt XACML end up with a
policy set that nobody fully understands.

### ReBAC (Relationship-Based Access Control)

```
alice IS editor OF document:budget
team:engineering IS parent OF team:alpha
team:alpha IS owner OF service:payments
```

Authorization defined by **relationships between objects**. Permissions are
resolved by **traversing a graph**. It combines the simplicity of direct
assignments (like ACLs), the role structure of RBAC, the expressiveness of
ABAC, and adds hierarchical inheritance — all in one model.

The theoretical foundation comes from
[Fong (2011)](https://doi.org/10.1145/2043174.2043200) who formalized
ReBAC using modal logic and showed it subsumes both ACL and RBAC. The
practical implementation is Google Zanzibar.

This is what we're building.

---

## 3. Google Zanzibar

In 2019, Google published
["Zanzibar: Google's Consistent, Global Authorization System"](https://research.google/pubs/pub48190/)
(USENIX ATC '19). It describes the authorization system that powers
Google Drive, YouTube, Google Cloud IAM, Google Maps, and virtually every
Google product that has sharing or permissions.

At the time of publication:
- **10 million check requests per second** globally
- **Median latency under 10ms** for checks
- **Trillions of stored relation tuples**
- **99.999% availability** (less than 5 minutes downtime per year)

The paper isn't theoretical. It describes a system that had been running in
production for years. It's the most battle-tested authorization
architecture in existence.

### Open-Source Implementations

The Zanzibar paper spawned an entire ecosystem:

| Project | Language | Maintainer | Notes |
|---|---|---|---|
| [SpiceDB](https://github.com/authzed/spicedb) | Go | AuthZed | Most complete OSS implementation. Production-ready. |
| [OpenFGA](https://github.com/openfga/openfga) | Go | Auth0/Okta | Backed by Okta. Uses a JSON-based schema language. |
| [Ory Keto](https://github.com/ory/keto) | Go | Ory | Part of the Ory ecosystem (Hydra, Kratos, Keto). |
| [Permify](https://github.com/Permify/permify) | Go | Permify | Focuses on developer experience. |
| [SpiceDB (Postgres)](https://github.com/authzed/spicedb) | Go | AuthZed | Can use CockroachDB, Postgres, MySQL, or Spanner as storage. |
| [Warrant](https://github.com/warrant-dev/warrant) | Go | Warrant | Now part of WorkOS. |

We're building ours in TypeScript with PostgreSQL. Not because Go is wrong
(it's the natural choice for systems infrastructure), but because the
goal is to understand the internals deeply and pair it with a TypeScript
frontend — same stack philosophy as the payment engine.

### The Key Ideas

#### 1. Relation Tuples
The entire system is built on one data structure:

```
⟨object, relation, subject⟩
```

Formally (from the paper, Section 2):

> A relation tuple specifies that a `subject` (user or userset) has a
> `relation` to an `object`. The set of relation tuples forms the data
> model for Zanzibar.

Examples:
```
⟨document:budget,  editor,  user:alice⟩         — alice is an editor of the budget doc
⟨folder:finance,   viewer,  team:accounting⟩     — accounting team can view the finance folder
⟨folder:finance,   parent,  document:budget⟩     — budget doc is inside the finance folder
⟨org:acme,         member,  team:accounting⟩     — accounting is a team in the acme org
```

That's it. Every permission in the system — every "can user X do Y to
resource Z?" — is answered by querying these tuples and traversing the
relationships between them.

#### 2. Namespace Configuration (Schema)
The schema defines what relationships are valid and how permissions are
computed. Zanzibar calls this the "namespace configuration":

```
definition document {
  relation owner: user
  relation editor: user | team#member
  relation viewer: user | team#member

  permission edit = owner + editor
  permission view = owner + editor + viewer
  permission delete = owner
}

definition team {
  relation member: user
  relation admin: user
}

definition folder {
  relation parent: document
  relation viewer: user | team#member

  permission view = viewer
}
```

This schema says:
- A document can have owners, editors, and viewers
- Editors can be users directly OR members of a team (the `|` is a type union)
- The `edit` permission is granted to anyone who is an owner OR an editor
- The `view` permission includes owners, editors, AND viewers
- Only owners can delete

SpiceDB's schema language is documented in their
[schema reference](https://authzed.com/docs/reference/schema-lang). Our
schema language follows the same semantics.

#### 3. The Check API
The core question:

```
check(document:budget, view, user:alice) → ALLOW | DENY
```

To answer this, the engine:
1. Looks for a direct tuple: `⟨document:budget, viewer, user:alice⟩` — found? ALLOW.
2. If not, looks for indirect paths: is alice a member of a team that has
   viewer access? Traverse the graph.
3. Follows computed permissions: `view = owner + editor + viewer`. Check
   each one.
4. Follows hierarchies: is the document in a folder that alice can view?

This graph traversal is the core algorithm of the entire system.

---

## 4. Relation Tuples — The Fundamental Data Unit

Everything in the system is a tuple. Formally:

```
Tuple = ⟨ObjectType:ObjectID, Relation, Subject⟩
Subject = UserRef | SubjectSet
UserRef = user:UserID
SubjectSet = ObjectType:ObjectID#Relation
```

In a table:

```
┌──────────────────┬──────────┬───────────────────────┐
│ object           │ relation │ subject               │
├──────────────────┼──────────┼───────────────────────┤
│ document:budget  │ owner    │ user:alice             │
│ document:budget  │ editor   │ user:bob               │
│ document:budget  │ editor   │ team:finance#member    │
│ folder:reports   │ viewer   │ user:charlie           │
│ folder:reports   │ parent   │ document:budget        │
│ team:finance     │ member   │ user:alice             │
│ team:finance     │ member   │ user:dave              │
│ org:acme         │ admin    │ user:eve               │
│ org:acme         │ member   │ team:finance            │
└──────────────────┴──────────┴───────────────────────┘
```

Notice the third column isn't always a simple user. `team:finance#member`
means "any user who is a `member` of `team:finance`." This is called a
**subject set** (or userset in Zanzibar's terminology), and it's what
gives the system its power.

A subject can be:
- **A direct reference**: `user:alice` — a specific, concrete user
- **A subject set**: `team:finance#member` — a computed set: anyone who
  is a member of team:finance. This is evaluated lazily during graph
  traversal, not materialized upfront.

Subject sets are what create the graph. They're typed edges that say
"follow this reference to find more subjects." That's how inheritance
works without hard-coding a single hierarchy.

### Tuple Uniqueness

A tuple is uniquely identified by its three components: `(object, relation,
subject)`. Writing the same tuple twice is a no-op. This is idempotent by
nature — the same property we enforced in the payment engine, but here
it's structural rather than requiring an idempotency key.

### Tuple Operations

There are only two mutations:
- **Write** — add a tuple (grant a relationship)
- **Delete** — remove a tuple (revoke a relationship)

No updates. You don't "change" a tuple — you delete the old one and write
a new one. Tuples are facts. A fact is either true or it's not.

Zanzibar batches mutations atomically (from the paper, Section 2.3):

> Clients can transactionally write and delete one or more relation tuples
> within the same namespace.

We support multi-tuple atomic writes and deletes. Either all tuples in
a batch are written, or none are. This uses PostgreSQL's native transaction
guarantees — no application-level saga pattern needed.

---

## 5. The Relationship Graph

Tuples form a directed graph. Objects and subjects are nodes. Relations are
labeled edges.

In graph theory terms: the permission graph is a labeled, directed
multigraph `G = (V, E)` where vertices are object references (`type:id`)
and edges are labeled with relation names. Subject sets introduce
indirection — an edge to `team:finance#member` means "for each entity
that is a `member` of `team:finance`, add an implicit edge."

```
user:alice ──member──▶ team:finance ──member──▶ org:acme
                             │
                           editor
                             │
                             ▼
                       document:budget ◀──parent── folder:reports
                             │
                           viewer
                             │
                             ▼
                        user:charlie
```

### Resolution Algorithm

To answer `check(document:budget, edit, user:alice)`:

1. Look up the schema for `document`. The `edit` permission is defined as
   `owner + editor` (union).
2. **Branch 1 (owner):** Query for `⟨document:budget, owner, user:alice⟩`.
   Not found. This branch returns DENY.
3. **Branch 2 (editor):** Query for tuples matching
   `⟨document:budget, editor, *⟩`. Found:
   - `⟨document:budget, editor, user:bob⟩` — not alice. Skip.
   - `⟨document:budget, editor, team:finance#member⟩` — subject set.
     Recurse.
4. **Sub-query:** Is `user:alice` in the set `team:finance#member`? Query
   for `⟨team:finance, member, user:alice⟩`. **Found.** This branch
   returns ALLOW.
5. The union operator short-circuits: one branch returned ALLOW, so the
   result is **ALLOW**.

The resolution path: `alice → member of finance → finance#member is editor
of budget → ALLOW`. This path is what the Expand API returns, and what the
frontend visualizes.

### Complexity

For a check query on a graph with `n` tuples and maximum relation depth
`d`, the worst-case complexity is `O(b^d)` where `b` is the branching
factor (average number of subject sets per relation). In practice:

- Most checks resolve in 1-3 hops (direct tuple match)
- Branching factor is typically 2-5
- Maximum depth is bounded (we enforce a configurable limit, default 25)
- Memoization within a single check prevents re-traversal of shared
  sub-graphs

Zanzibar achieves sub-10ms median by:
- **Parallel sub-queries** — branches of the union/intersection are
  resolved concurrently
- **Short-circuit evaluation** — union stops at first ALLOW, intersection
  stops at first DENY
- **Request-scoped memoization** — if the same sub-query appears in
  multiple branches, it's computed once
- **Caching** — frequently checked tuples are cached with consistency
  guarantees (see Section 8)

We implement all four strategies.

---

## 6. The Schema (Namespace Configuration)

The schema is a type system for your permission model. It defines the
grammar of valid tuples and the algebra of permission computation.

```
definition user {}

definition team {
  relation member: user
  relation admin: user

  permission administrate = admin
  permission membership = member + admin
}

definition org {
  relation admin: user
  relation member: team#member

  permission administrate = admin
  permission membership = member + admin
}

definition document {
  relation owner: user
  relation editor: user | team#member
  relation viewer: user | team#member | org#member
  relation parent: folder

  permission edit = owner + editor
  permission view = owner + editor + viewer + parent->view
  permission delete = owner
}

definition folder {
  relation owner: user
  relation viewer: user | team#member

  permission view = owner + viewer
  permission edit = owner
}
```

### Set Operations (Permission Algebra)

Permissions are computed from relations using three set-theoretic
operations. Formally, each operation computes a set of subjects:

**Union (`+`)**: `view = owner + editor + viewer`
```
subjects(view) = subjects(owner) ∪ subjects(editor) ∪ subjects(viewer)
```
Anyone matching ANY of these relations has the permission. This is the
most common operator. Analogous to logical OR.

**Intersection (`&`)**: `edit = writer & approved`
```
subjects(edit) = subjects(writer) ∩ subjects(approved)
```
Must match BOTH relations. Use case: "you can edit, but only if the
document has an `approved` relation to you." Analogous to logical AND.

**Exclusion (`-`)**: `view = viewer - blocked`
```
subjects(view) = subjects(viewer) \ subjects(blocked)
```
Has viewer access UNLESS explicitly blocked. Useful for bans,
suspensions, embargoes. Analogous to set difference. The order matters:
`A - B ≠ B - A`.

**Arrow / Computed Userset (`->`)**: `view = parent->view`
```
subjects(view) = ∪ { subjects(view, o) | o ∈ objects(parent) }
```
"Follow the `parent` relation to find objects, then check the `view`
permission on those objects." This is how hierarchical permissions
propagate — a document inherits viewership from its parent folder. The
arrow operator is the most powerful and the most expensive: it triggers a
recursive graph traversal into a different object's permission tree.

In the Zanzibar paper (Section 2.2), this is called a **tuple-to-userset**
rewrite. SpiceDB calls it an **arrow**. OpenFGA calls it a
**computed relationship**. Same concept, different names.

### Schema Validation

The schema is validated at load time. The following are rejected:

- **Undefined type references**: `relation viewer: nonexistent_type`
- **Undefined relation references**: `permission edit = nonexistent_relation`
- **Self-referential arrows that guarantee cycles**: `relation parent: document`
  where document's view includes `parent->view` AND documents can be
  parents of themselves
- **Invalid subject set references**: `team#nonexistent_relation`
- **Empty definitions with relations**: a type with no relations that is
  referenced as a subject type

Schema validation is a static analysis pass. It runs once when the schema
is loaded, not on every request.

---

## 7. The Core APIs

Zanzibar defines a small, precise API surface. Each endpoint answers a
different class of question about the permission graph.

### Check
**"Can this subject perform this action on this object?"**

```
POST /api/v1/check
{
  "object": "document:budget",
  "permission": "edit",
  "subject": "user:alice",
  "consistency_token": "tok_abc123"  // optional
}
→ { "allowed": true, "resolution_depth": 3 }
```

The most common call. This is what your application hits on every
request — the authorization gate. It must be fast. Zanzibar reports
median latency under 10ms; p99 under 100ms. Our target is the same.

The check algorithm is a recursive graph traversal with short-circuit
evaluation (see Section 5). The optional `consistency_token` guarantees
read-your-writes consistency (see Section 8).

For formal analysis of check evaluation, see
[Zanzibar paper Section 2.4](https://research.google/pubs/pub48190/)
and the [SpiceDB architecture docs](https://authzed.com/docs/spicedb/concepts/architecture).

### Expand
**"Why does this permission resolve the way it does?"**

```
POST /api/v1/expand
{
  "object": "document:budget",
  "permission": "view"
}
→ {
    "tree": {
      "operation": "union",
      "children": [
        { "relation": "owner", "subjects": ["user:alice"] },
        { "relation": "editor", "subjects": ["user:bob", "team:finance#member"] },
        { "relation": "viewer", "subjects": ["user:charlie"] },
        {
          "operation": "arrow",
          "from_relation": "parent",
          "computed_permission": "view",
          "children": [...]
        }
      ]
    }
  }
```

Returns a tree showing every path through the graph that grants the
permission. Each node is either a leaf (direct subjects) or a set
operation (union, intersection, exclusion) with children.

This is NOT called in the hot path. It's for the admin UI, debugging,
and the frontend graph visualization. Expand is `O(n)` in the number of
tuples in the worst case (it must enumerate all paths, not short-circuit).

### ListObjects
**"What objects of this type can this subject access?"**

```
POST /api/v1/list-objects
{
  "subject": "user:alice",
  "permission": "view",
  "object_type": "document"
}
→ { "objects": ["document:budget", "document:roadmap", "document:q4-plan"] }
```

This is the inverse of Check. Instead of "can alice view THIS document?",
it answers "WHICH documents can alice view?" This is computationally
expensive — it requires a reverse traversal of the graph. Used for building
UIs ("show me alice's documents"), not for per-request auth gates.

Zanzibar paper Section 2.4 notes this is the most expensive operation and
recommends using it sparingly with result set limits. We implement cursor
pagination for large result sets.

### ListSubjects
**"Who has this permission on this object?"**

```
POST /api/v1/list-subjects
{
  "object": "document:budget",
  "permission": "edit",
  "subject_type": "user"
}
→ { "subjects": ["user:alice", "user:bob", "user:dave"] }
```

Returns all subjects of a given type who have the specified permission.
The result includes both direct and computed subjects (e.g., alice has
edit because she's a member of team:finance which is an editor).

Used for sharing UIs ("who has access to this document?"), access reviews,
and compliance auditing.

### ReadTuples
**"What relationships are stored for this object?"**

```
POST /api/v1/read
{
  "object": "document:budget"
}
→ {
    "tuples": [
      { "object": "document:budget", "relation": "owner", "subject": "user:alice" },
      { "object": "document:budget", "relation": "editor", "subject": "team:finance#member" }
    ]
  }
```

Direct lookup — no graph traversal. Returns the stored tuples matching
the filter. Supports filtering by object, relation, and/or subject.
This is a raw data read, not a permission evaluation.

### WriteTuples / DeleteTuples
**"Grant or revoke relationships."**

```
POST /api/v1/write
{
  "writes": [
    { "object": "document:budget", "relation": "editor", "subject": "user:bob" }
  ],
  "deletes": [
    { "object": "document:budget", "relation": "viewer", "subject": "user:charlie" }
  ]
}
→ { "written_at": "tok_def456" }
```

Atomic batch mutations. All writes and deletes in a single request either
all succeed or all fail (PostgreSQL transaction). The response includes a
consistency token that can be passed to subsequent Check calls to guarantee
the writes are visible.

Every mutation is recorded in the immutable changelog (see Section 10).

---

## 8. Consistency — The Zookie Problem

This is the hardest problem in distributed authorization, and the section
most implementations get wrong.

### The New Enemy Problem

Consider this sequence:

```
T1: write(⟨document:secret, viewer, user:alice⟩)  → success
T2: check(document:secret, view, user:alice)       → ???
```

If T2 reads from a replica that hasn't received the write from T1, the
answer is **DENY** — even though alice was just granted access. Alice has
been made the "new enemy" by a stale read.

### The Old Enemy Problem

The inverse:

```
T1: delete(⟨document:secret, viewer, user:mallory⟩)  → success
T2: check(document:secret, view, user:mallory)         → ???
```

If T2 reads stale data, mallory still has access even after revocation.
This is a security vulnerability — the "old enemy" still has the keys.

### The Zanzibar Solution: Zookies

The Zanzibar paper (Section 2.5) introduces **zookies** (Zanzibar cookies):

1. Every write returns a **token** representing a snapshot of the system's
   state at the time of the write. Internally, this maps to a timestamp or
   transaction ID.
2. Clients pass the token with subsequent Check calls.
3. The Check guarantees it evaluates against data **at least as fresh as
   the token**.

```
T1: write(...)  → zookie = "zk_1706123456"
T2: check(..., zookie: "zk_1706123456")  → guaranteed to see the write from T1
```

The paper describes three consistency levels:

| Level | Guarantee | Use Case |
|---|---|---|
| **minimize_latency** | No consistency guarantee. May read stale data. | High-throughput reads where staleness is acceptable |
| **at_least_as_fresh** | Reads data at least as fresh as the provided token | Read-your-writes after a mutation |
| **fully_consistent** | Reads from the primary. Globally consistent. | Critical permission changes (revocations) |

### Our Implementation

We use PostgreSQL's transaction IDs as consistency tokens:

- Every write returns the `xmin` (transaction ID) of the committed
  transaction.
- Check calls accept an optional `consistency_token` parameter.
- When provided, the check query includes a visibility filter:
  `WHERE xmin <= $consistency_token` is guaranteed by PostgreSQL's MVCC
  (see [PostgreSQL MVCC docs](https://www.postgresql.org/docs/current/mvcc-intro.html)).
- When not provided, we read from the current snapshot (eventual
  consistency within a single Postgres node, which for our deployment is
  effectively strong consistency).

For a deeper treatment of consistency in authorization systems, see
[Authzed's consistency model docs](https://authzed.com/docs/spicedb/concepts/consistency)
and the
[Google Cloud Auth consistency documentation](https://cloud.google.com/iam/docs/access-change-propagation).

---

## 9. Authentication vs Authorization

These are orthogonal concerns. Both are deep. Both are built from
scratch. No third-party auth libraries.

### Authentication (AuthN): "Who are you?"

Verifying identity. The standards we implement:

**OAuth 2.0** — [RFC 6749](https://datatracker.ietf.org/doc/html/rfc6749).
Authorization framework for delegated access. We implement the
Authorization Code flow — the only flow recommended for browser-based
apps. The Implicit flow is deprecated
([OAuth 2.0 Security Best Current Practice, Section 2.1.2](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-security-topics#section-2.1.2)).

**PKCE** — [RFC 7636](https://datatracker.ietf.org/doc/html/rfc7636).
Proof Key for Code Exchange. Prevents authorization code interception
attacks. Required for all public clients (SPAs, mobile apps), recommended
for all clients. We use S256 challenge method (SHA-256), never `plain`.

**JWT** — [RFC 7519](https://datatracker.ietf.org/doc/html/rfc7519).
Access tokens are signed JWTs. We use
[ES256](https://datatracker.ietf.org/doc/html/rfc7518#section-3.4)
(ECDSA with P-256 and SHA-256) for signing — faster verification than
RSA, smaller signatures, and equivalent security at 128-bit level.
HS256 (symmetric HMAC) is NOT used — it requires sharing the signing
secret with every service that validates tokens.

**Refresh Token Rotation** —
[RFC 6749 Section 6](https://datatracker.ietf.org/doc/html/rfc6749#section-6) +
[OAuth 2.0 Security BCP Section 4.14](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-security-topics#section-4.14).
Every use of a refresh token issues a new one and invalidates the old one.
If a stolen refresh token is used after the legitimate user has already
rotated it, we detect the theft (the old token was already consumed) and
revoke the entire token family.

**Session Management** — Secure, httpOnly, sameSite=Strict cookies with
both sliding expiration (extends on activity) and absolute expiration
(forces re-authentication after a maximum lifetime). Sessions are
server-side — the cookie contains only a session ID, never the session
data. See
[OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html).

**MFA (TOTP)** — [RFC 6238](https://datatracker.ietf.org/doc/html/rfc6238).
Time-Based One-Time Passwords, compatible with Google Authenticator,
Authy, 1Password. We use SHA-1 as the HMAC algorithm (per the spec —
SHA-256 support in authenticator apps is inconsistent), 6-digit codes,
30-second time steps, and allow a ±1 step window to account for clock
drift. Recovery codes are generated as 8 single-use codes, stored as
bcrypt hashes.

**API Key Authentication** — For service-to-service calls. Keys are
generated as 32-byte cryptographically random values
([`crypto.getRandomValues`](https://developer.mozilla.org/en-US/docs/Web/API/Crypto/getRandomValues)),
displayed once to the user, then stored as SHA-256 hashes. We never
store plaintext keys. Keys are scoped to specific permissions and have
optional TTLs.

**Password Hashing** — [Argon2id](https://datatracker.ietf.org/doc/html/rfc9106)
(winner of the 2015 [Password Hashing Competition](https://www.password-hashing.net/)).
Argon2id combines Argon2i (side-channel resistant) and Argon2d
(GPU-resistant). Parameters: minimum 19 MiB memory, 2 iterations,
1 degree of parallelism — per
[OWASP password storage recommendations](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#argon2id).

**Brute Force Protection** — Progressive delays after failed login
attempts (exponential backoff), per-account and per-IP lockout policies.
After 5 failed attempts, delay increases: 1s, 2s, 4s, 8s, 16s. After 10,
the account is temporarily locked for 15 minutes. Rate limiting uses the
token bucket algorithm per IP address. See
[OWASP Brute Force Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html#login-throttling).

### Authorization (AuthZ): "What can you do?"

This is the Zanzibar engine — the core of this project. Authentication
tells us WHO the user is. Authorization tells us WHAT they're allowed to
do. The entire relationship graph, schema system, and check/expand APIs
exist to answer authorization questions.

The request lifecycle:

```
Request arrives
  → Authenticate (validate session/JWT/API key → extract user identity)
  → Authorize (check(resource, permission, user) via the permission graph)
  → Execute (perform the requested action)
  → Audit (log the auth decision, immutably)
```

Both layers produce immutable audit records. Every login attempt, every
token issuance, every permission check, every failed authentication —
logged, timestamped, and queryable. Nothing is silently dropped.

---

## 10. Immutability and Audit

Same principle as the payment engine's ledger: **never edit, never delete
historical records.** This isn't a preference — it's required for
compliance with SOC 2 Type II, ISO 27001, and GDPR Article 30 (records
of processing activities).

Every mutation to the permission graph produces a changelog entry:

```
┌───────────┬───────────────────┬──────────┬─────────────────────────┬───────────┬────────────┐
│ id        │ timestamp         │ action   │ tuple                   │ actor     │ txn_id     │
├───────────┼───────────────────┼──────────┼─────────────────────────┼───────────┼────────────┤
│ chg_001   │ 2025-01-15 09:00  │ WRITE    │ (doc:budget,editor,alice)│ user:eve │ 100423     │
│ chg_002   │ 2025-01-15 09:05  │ DELETE   │ (doc:budget,viewer,bob)  │ user:eve │ 100424     │
│ chg_003   │ 2025-01-15 09:10  │ WRITE    │ (team:fin,member,charlie)│ user:eve │ 100425     │
└───────────┴───────────────────┴──────────┴─────────────────────────┴───────────┴────────────┘
```

Authentication events have their own audit log:

```
┌───────────┬───────────────────┬───────────────┬────────────┬─────────────┬────────────────┐
│ id        │ timestamp         │ event_type    │ subject    │ result      │ metadata       │
├───────────┼───────────────────┼───────────────┼────────────┼─────────────┼────────────────┤
│ aud_001   │ 2025-01-15 09:00  │ login         │ user:alice │ success     │ {ip, ua, ...}  │
│ aud_002   │ 2025-01-15 09:01  │ login         │ user:bob   │ fail:pwd    │ {ip, ua, ...}  │
│ aud_003   │ 2025-01-15 09:02  │ token_refresh │ user:alice │ success     │ {family_id}    │
│ aud_004   │ 2025-01-15 09:03  │ mfa_verify    │ user:alice │ success     │ {method: totp} │
│ aud_005   │ 2025-01-15 09:10  │ api_key_used  │ key:sk_... │ success     │ {scope, ip}    │
└───────────┴───────────────────┴───────────────┴────────────┴─────────────┴────────────────┘
```

This means:
- You can answer "who changed alice's access and when?"
- You can reconstruct the permission state at any point in time
  (temporal queries — "what could alice access on January 3rd?")
- You can prove compliance ("was access revoked before the deadline?")
- You can detect anomalies ("who bulk-granted admin access at 3 AM?")
- You can detect token theft (refresh token reuse after rotation)
- You can trace every API key usage back to the key, the scope, and the IP

Both changelogs are append-only. INSERT only, no UPDATE, no DELETE.

---

## 11. The God Check

The payment engine has its god check: `SUM(debits) === SUM(credits)`.

The permissions engine has its own set of invariants that must hold at
all times. If any fail, the graph is corrupt. Stop everything.

### 1. Schema-Tuple Integrity

Every stored tuple must conform to the current schema. No tuple should
reference a type, relation, or subject type that the schema doesn't allow.

```sql
-- Every tuple's object type must exist in the schema
-- Every tuple's relation must be valid for its object type
-- Every tuple's subject type must be allowed for that relation
SELECT t.* FROM tuples t
WHERE NOT EXISTS (
  SELECT 1 FROM schema_relations sr
  WHERE sr.type_name = t.object_type
    AND sr.relation_name = t.relation
    AND t.subject_type = ANY(sr.allowed_subject_types)
);
-- Must return 0 rows. Always.
```

### 2. Acyclicity of Hierarchical Relations

Relations that represent containment (`parent`, `owner`, `member`)
must form a DAG (Directed Acyclic Graph). Cycles in these relations
would cause infinite traversal loops.

```sql
-- Detect cycles using recursive CTE
WITH RECURSIVE cycle_check AS (
  SELECT object_id, subject_id, ARRAY[object_id] AS path
  FROM tuples
  WHERE relation IN ('parent', 'owner')
  UNION ALL
  SELECT t.object_id, t.subject_id, cc.path || t.object_id
  FROM tuples t
  JOIN cycle_check cc ON t.object_id = cc.subject_id
  WHERE t.object_id != ALL(cc.path)  -- stop if we've seen this node
)
SELECT * FROM cycle_check
WHERE subject_id = ANY(path);
-- Must return 0 rows. Cycles are fatal.
```

For formal treatment of cycle detection in directed graphs, see
Kahn's algorithm ([topological sort](https://en.wikipedia.org/wiki/Topological_sorting#Kahn's_algorithm))
or Tarjan's strongly connected components algorithm
([Tarjan, 1972](https://doi.org/10.1137/0201010)). We use the recursive
CTE approach for simplicity, with Tarjan's as a fallback for full-graph
validation.

### 3. Changelog Completeness

Every tuple currently in the `tuples` table must have a corresponding
WRITE entry in the changelog with no subsequent DELETE. The changelog
is the authoritative history — the tuples table is a materialized view
of the changelog's current state.

```sql
-- Every live tuple must have an unreverted WRITE in the changelog
SELECT t.* FROM tuples t
WHERE NOT EXISTS (
  SELECT 1 FROM changelog cl
  WHERE cl.object = t.object
    AND cl.relation = t.relation
    AND cl.subject = t.subject
    AND cl.action = 'WRITE'
    AND NOT EXISTS (
      SELECT 1 FROM changelog cl2
      WHERE cl2.object = cl.object
        AND cl2.relation = cl.relation
        AND cl2.subject = cl.subject
        AND cl2.action = 'DELETE'
        AND cl2.timestamp > cl.timestamp
    )
);
-- Must return 0 rows.
```

### 4. Check Determinism

Given the same tuples and the same schema, the same check query must
always return the same result. This is verified by running the same check
`N` times and asserting all results are identical. Non-determinism
indicates a concurrency bug or a cache corruption.

Run all four checks after every integration test. If any fail, the graph
is corrupt and the test suite stops.

---

## 12. Why PostgreSQL (Again)

Same database, same reasons as the payment engine, plus:

- **ACID guarantees** — a tuple write and its changelog entry commit
  atomically, or neither does. No half-written permission states. See
  [PostgreSQL Transaction Isolation](https://www.postgresql.org/docs/current/transaction-iso.html).
- **Serializable isolation** — concurrent writes to the same tuple set
  are serialized. No phantom grants or revocations. We use `SERIALIZABLE`
  for write transactions and `READ COMMITTED` for check queries.
- **Recursive CTEs** — graph traversal (the core algorithm) maps directly
  to recursive SQL queries
  ([PostgreSQL WITH Queries](https://www.postgresql.org/docs/current/queries-with.html)).
  For shallow graphs (depth ≤ 5), a single recursive CTE outperforms
  application-level traversal.
- **Row-level locking** — concurrent checks don't block each other, but
  concurrent writes to the same object are serialized via
  `SELECT ... FOR UPDATE`.
- **GIN indexes on JSONB** — flexible schema storage with index-backed
  queries. The schema definition is stored as JSONB and queried
  efficiently.
- **`pg_trgm`** — trigram similarity for fuzzy search in the admin UI
  (searching for users, objects, relations by partial name). See
  [pg_trgm docs](https://www.postgresql.org/docs/current/pgtrgm.html).

Application-level graph traversal kicks in for deep graphs (depth > 5).
We execute the recursive walk in TypeScript with request-scoped
memoization and parallel branch resolution. PostgreSQL provides the
storage and atomicity; the application provides the traversal
intelligence.

---

## 13. Further Reading

The following papers, specifications, and documentation form the
theoretical and practical foundation of this project:

### Papers

| Paper | Year | Relevance |
|---|---|---|
| [Zanzibar: Google's Consistent, Global Authorization System](https://research.google/pubs/pub48190/) | 2019 | The foundational paper. Everything we're building is based on this. |
| [Fong — Relationship-Based Access Control](https://doi.org/10.1145/2043174.2043200) | 2011 | Formal model of ReBAC using modal logic. Proves ReBAC subsumes ACL and RBAC. |
| [Sandhu et al. — Role-Based Access Control Models](https://csrc.nist.gov/CSRC/media/Projects/Role-Based-Access-Control/documents/sandhu96.pdf) | 1996 | The RBAC paper. Defines RBAC₀ through RBAC₃. |
| [Tarjan — Depth-First Search and Linear Graph Algorithms](https://doi.org/10.1137/0201010) | 1972 | Strongly connected components. Used for cycle detection. |
| [Li et al. — Managing XACML Policies](https://doi.org/10.1145/1533057.1533070) | 2009 | Formal analysis of ABAC policy conflict detection complexity. |

### RFCs and Standards

| Specification | Relevance |
|---|---|
| [RFC 6749 — OAuth 2.0](https://datatracker.ietf.org/doc/html/rfc6749) | Authorization framework |
| [RFC 7636 — PKCE](https://datatracker.ietf.org/doc/html/rfc7636) | Code exchange security |
| [RFC 7519 — JWT](https://datatracker.ietf.org/doc/html/rfc7519) | Token format |
| [RFC 7518 — JWA](https://datatracker.ietf.org/doc/html/rfc7518) | Cryptographic algorithms for JWTs |
| [RFC 6238 — TOTP](https://datatracker.ietf.org/doc/html/rfc6238) | Time-based one-time passwords |
| [RFC 9106 — Argon2](https://datatracker.ietf.org/doc/html/rfc9106) | Password hashing |
| [NIST SP 800-162 — ABAC](https://csrc.nist.gov/publications/detail/sp/800-162/final) | ABAC formal definition |
| [NIST RBAC — INCITS 359-2012](https://csrc.nist.gov/projects/role-based-access-control) | RBAC standard |
| [OASIS XACML 3.0](http://docs.oasis-open.org/xacml/3.0/xacml-3.0-core-spec-os-en.html) | ABAC policy language standard |
| [OAuth 2.0 Security BCP](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-security-topics) | Current security best practices |

### Implementation References

| Resource | Relevance |
|---|---|
| [SpiceDB Documentation](https://authzed.com/docs) | Most mature Zanzibar implementation |
| [SpiceDB Schema Language](https://authzed.com/docs/reference/schema-lang) | Schema syntax reference |
| [OpenFGA Documentation](https://openfga.dev/docs) | Auth0's Zanzibar implementation |
| [Ory Keto Documentation](https://www.ory.sh/docs/keto) | Part of the Ory ecosystem |
| [Google Cloud IAM Consistency](https://cloud.google.com/iam/docs/access-change-propagation) | Production consistency model |
| [OWASP Session Management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) | Session security best practices |
| [OWASP Password Storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) | Password hashing recommendations |
| [OWASP Authentication](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html) | Authentication best practices |
| [PostgreSQL MVCC](https://www.postgresql.org/docs/current/mvcc-intro.html) | How our consistency tokens work |
| [PostgreSQL Recursive CTEs](https://www.postgresql.org/docs/current/queries-with.html) | How graph traversal works in SQL |

---

## Summary

| Concept | Why It Matters |
|---|---|
| Relation tuples | Every permission is a fact in the graph — `⟨object, relation, subject⟩` |
| Schema / type system | Defines valid relationships and permission algebra |
| Graph traversal | Resolves permissions through inheritance via BFS/DFS with memoization |
| Subject sets | Enable groups, teams, hierarchies without hard-coding |
| Set operations | Union, intersection, exclusion — the algebra of permission computation |
| Consistency tokens | Prevent stale reads after writes (the zookie problem) |
| OAuth2 + PKCE + JWT | Authentication from RFCs, not from libraries |
| Argon2id + TOTP | Password hashing and MFA from competition winners and RFCs |
| Immutable changelogs | Prove what happened and when — compliance-grade audit trail |
| God checks | Graph integrity, acyclicity, schema conformance — all provable |
| ACID + recursive CTEs | PostgreSQL provides atomicity AND graph traversal |

These aren't features. They're the foundation. Every API endpoint, every
frontend interaction, every test sits on top of these concepts.

---

Next: [02 — Architecture](./02-architecture.md)
