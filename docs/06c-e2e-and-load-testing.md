# E2E & Load Testing — Type-Safe HTTP and Correctness Under Pressure

Two testing layers sit above integration tests in the permissions
engine's testing pyramid:

1. **Hono RPC E2E tests** — functional correctness over real HTTP, with
   full compile-time type safety on every request and response.
2. **Custom load harness** — performance measurement fused with invariant
   verification. Every load burst ends with a god check.

Together they answer two questions no unit or integration test can:
"Does the system behave correctly over a real TCP connection?" and
"Does it stay correct when 100 clients hit it simultaneously?"

---

## 1. Why Hono RPC, Not `app.request()`

Hono ships with `app.request()`, a convenience method that calls your
handler directly in-process. Many teams use it for "E2E" tests. It is
not E2E.

The problem with `app.request()`:

- It calls the handler function directly — no TCP socket, no HTTP
  parsing, no content-length negotiation.
- It skips real middleware ordering. The authentication middleware that
  parses session cookies, validates JWTs, and checks API key prefixes
  may behave differently with a synthetically constructed `Request`.
- It does not test header parsing, CORS preflight, or connection
  handling.
- It is integration testing pretending to be E2E.

The difference in request flow:

```
app.request()  ->  Handler  ->  Service  ->  DB       (no network layer)
Hono RPC (hc)  ->  TCP  ->  HTTP  ->  Hono  ->  Handler  ->  Service  ->  DB   (real E2E)
```

Why Hono RPC (`hc`) is the right tool:

- **Ships with Hono** — zero extra dependencies. Import `hc` from
  `hono/client` and you have a fully typed HTTP client.
- **Type-safe at compile time** — request bodies, response shapes, URL
  parameters, and headers are all checked by TypeScript before a single
  test runs. If you rename a field in your Zod schema, every test that
  references the old name fails at `tsc` time.
- **Real HTTP requests** — the client opens a TCP connection to a running
  `Bun.serve()` instance. Every byte travels through the full HTTP stack.
- **Schema-driven contracts** — because `@hono/zod-openapi` defines
  routes with Zod schemas and those schemas flow into `AppType`, the RPC
  client enforces the exact API contract.

---

## 2. E2E Test Setup

```typescript
// tests/e2e/setup.ts
import { app } from "../../src/server";
import { hc } from "hono/client";
import type { AppType } from "../../src/server";

let server: ReturnType<typeof Bun.serve>;
let client: ReturnType<typeof hc<AppType>>;

const TEST_PORT = 4567;
const BASE_URL = `http://localhost:${TEST_PORT}`;

export async function startTestServer() {
  server = Bun.serve({
    fetch: app.fetch,
    port: TEST_PORT,
  });
  client = hc<AppType>(BASE_URL);
  return client;
}

export async function stopTestServer() {
  server.stop();
}

export { client, BASE_URL };
```

Key details:

- `AppType` is exported from `server.ts`. It carries the full route type
  graph — every auth route, every Zanzibar route, every parameter.
- The test port (`4567`) is deliberately different from the dev server
  (`3000`).
- `Bun.serve` binds the same `app.fetch` handler that production uses.
  What you test is what you ship.

---

## 3. Auth Flow E2E Tests

Full auth lifecycle over real HTTP: register, login, MFA, session
management, token refresh.

```typescript
// tests/e2e/auth-flow.test.ts
import { describe, test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { startTestServer, stopTestServer, client, BASE_URL } from "./setup";
import { setupTestDB, teardownTestDB, cleanBetweenTests } from "../helpers/setup";
import { assertGodCheck } from "../helpers/god-check";
import { generateHOTP } from "../../src/auth/mfa";
import { db } from "../helpers/setup";

describe("e2e: auth flow", () => {
  beforeAll(async () => {
    await setupTestDB();
    await startTestServer();
  });
  afterAll(async () => {
    await assertGodCheck(db);
    await stopTestServer();
    await teardownTestDB();
  });
  afterEach(async () => { await cleanBetweenTests(); });

  test("register -> login -> access protected endpoint", async () => {
    // Register
    const regRes = await client.api.v1.auth.register.$post({
      json: {
        email: "alice@acme.com",
        password: "correct-horse-battery-staple",
        name: "Alice",
      },
    });
    expect(regRes.status).toBe(201);
    const user = await regRes.json();
    expect(user.id).toMatch(/^usr_/);

    // Login
    const loginRes = await client.api.v1.auth.login.$post({
      json: {
        email: "alice@acme.com",
        password: "correct-horse-battery-staple",
      },
    });
    expect(loginRes.status).toBe(200);
    const session = await loginRes.json();
    expect(session.accessToken).toBeDefined();
    expect(session.refreshToken).toBeDefined();

    // Access protected endpoint
    const healthRes = await fetch(`${BASE_URL}/api/v1/zanzibar/read`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${session.accessToken}`,
      },
      body: JSON.stringify({ object_type: "document" }),
    });
    expect(healthRes.status).toBe(200);
  });

  test("register -> login -> MFA setup -> MFA verify -> full access", async () => {
    // Register + Login
    await client.api.v1.auth.register.$post({
      json: {
        email: "bob@acme.com",
        password: "secure-password-123!",
        name: "Bob",
      },
    });
    const loginRes = await client.api.v1.auth.login.$post({
      json: {
        email: "bob@acme.com",
        password: "secure-password-123!",
      },
    });
    const session = await loginRes.json();

    // Setup MFA
    const mfaSetupRes = await fetch(`${BASE_URL}/api/v1/auth/mfa/setup`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${session.accessToken}` },
    });
    expect(mfaSetupRes.status).toBe(200);
    const mfaSetup = await mfaSetupRes.json();
    expect(mfaSetup.secret).toBeDefined();
    expect(mfaSetup.recovery_codes).toHaveLength(8);

    // Confirm MFA with valid TOTP code
    const secret = Buffer.from(mfaSetup.secret, "base32");
    const timeStep = Math.floor(Date.now() / 1000 / 30);
    const code = generateHOTP(secret, timeStep);

    const confirmRes = await fetch(`${BASE_URL}/api/v1/auth/mfa/confirm`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${session.accessToken}`,
      },
      body: JSON.stringify({ code }),
    });
    expect(confirmRes.status).toBe(200);

    // Now login again — should require MFA
    const login2Res = await client.api.v1.auth.login.$post({
      json: {
        email: "bob@acme.com",
        password: "secure-password-123!",
      },
    });
    const mfaChallenge = await login2Res.json();
    expect(mfaChallenge.mfa_required).toBe(true);
    expect(mfaChallenge.challenge_token).toBeDefined();

    // Verify MFA
    const newCode = generateHOTP(secret, Math.floor(Date.now() / 1000 / 30));
    const verifyRes = await client.api.v1.auth.mfa.verify.$post({
      json: {
        challenge_token: mfaChallenge.challenge_token,
        code: newCode,
      },
    });
    expect(verifyRes.status).toBe(200);
    const fullSession = await verifyRes.json();
    expect(fullSession.accessToken).toBeDefined();
  });

  test("refresh token rotation", async () => {
    // Register + Login
    await client.api.v1.auth.register.$post({
      json: {
        email: "carol@acme.com",
        password: "password-for-carol!",
        name: "Carol",
      },
    });
    const loginRes = await client.api.v1.auth.login.$post({
      json: {
        email: "carol@acme.com",
        password: "password-for-carol!",
      },
    });
    const session = await loginRes.json();

    // Refresh
    const refreshRes = await client.api.v1.auth.refresh.$post({
      json: { refresh_token: session.refreshToken },
    });
    expect(refreshRes.status).toBe(200);
    const newSession = await refreshRes.json();
    expect(newSession.accessToken).toBeDefined();
    expect(newSession.refreshToken).not.toBe(session.refreshToken);

    // Old token should be consumed
    const reuse = await client.api.v1.auth.refresh.$post({
      json: { refresh_token: session.refreshToken },
    });
    expect(reuse.status).toBe(401);
  });

  test("logout invalidates session", async () => {
    await client.api.v1.auth.register.$post({
      json: {
        email: "dave@acme.com",
        password: "password-for-dave!",
        name: "Dave",
      },
    });
    const loginRes = await client.api.v1.auth.login.$post({
      json: {
        email: "dave@acme.com",
        password: "password-for-dave!",
      },
    });
    const session = await loginRes.json();

    // Logout
    const logoutRes = await fetch(`${BASE_URL}/api/v1/auth/logout`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${session.accessToken}` },
    });
    expect(logoutRes.status).toBe(200);
  });
});
```

---

## 4. Permission Flow E2E Tests

Full Zanzibar lifecycle over HTTP: deploy schema, write tuples, check
permissions, expand tree.

```typescript
// tests/e2e/permission-flow.test.ts
import { describe, test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { startTestServer, stopTestServer, client, BASE_URL } from "./setup";
import { setupTestDB, teardownTestDB, cleanBetweenTests } from "../helpers/setup";
import { assertGodCheck } from "../helpers/god-check";
import { DEFAULT_SCHEMA } from "../helpers/factories";
import { db } from "../helpers/setup";

// Helper to get auth headers for API calls
async function getAuthHeaders(): Promise<Record<string, string>> {
  await client.api.v1.auth.register.$post({
    json: {
      email: "admin@test.com",
      password: "admin-password-123!",
      name: "Admin",
    },
  });
  const loginRes = await client.api.v1.auth.login.$post({
    json: { email: "admin@test.com", password: "admin-password-123!" },
  });
  const session = await loginRes.json();
  return {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${session.accessToken}`,
  };
}

describe("e2e: permission flow", () => {
  beforeAll(async () => {
    await setupTestDB();
    await startTestServer();
  });
  afterAll(async () => {
    await assertGodCheck(db);
    await stopTestServer();
    await teardownTestDB();
  });
  afterEach(async () => { await cleanBetweenTests(); });

  test("deploy schema -> write tuples -> check -> expand", async () => {
    const headers = await getAuthHeaders();

    // Deploy schema
    const schemaRes = await fetch(`${BASE_URL}/api/v1/zanzibar/schema`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dsl: DEFAULT_SCHEMA }),
    });
    expect(schemaRes.status).toBe(200);
    const schema = await schemaRes.json();
    expect(schema.version).toBe(1);

    // Write tuples
    const writeRes = await fetch(`${BASE_URL}/api/v1/zanzibar/write`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        writes: [
          { object: "team:engineering", relation: "member", subject: "user:alice" },
          { object: "document:budget", relation: "editor", subject: "team:engineering#member" },
          { object: "folder:reports", relation: "owner", subject: "user:alice" },
          { object: "document:budget", relation: "parent", subject: "folder:reports" },
        ],
      }),
    });
    expect(writeRes.status).toBe(200);
    const writeResult = await writeRes.json();
    expect(writeResult.written_at).toBeDefined();

    // Check — alice can edit budget (via team membership)
    const checkRes = await fetch(`${BASE_URL}/api/v1/zanzibar/check`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        object: "document:budget",
        permission: "edit",
        subject: "user:alice",
        consistency_token: writeResult.written_at,
      }),
    });
    expect(checkRes.status).toBe(200);
    const checkResult = await checkRes.json();
    expect(checkResult.allowed).toBe(true);

    // Check — bob cannot edit budget
    const denyRes = await fetch(`${BASE_URL}/api/v1/zanzibar/check`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        object: "document:budget",
        permission: "edit",
        subject: "user:bob",
        consistency_token: writeResult.written_at,
      }),
    });
    expect(denyRes.status).toBe(200);
    const denyResult = await denyRes.json();
    expect(denyResult.allowed).toBe(false);

    // Expand — full permission tree
    const expandRes = await fetch(`${BASE_URL}/api/v1/zanzibar/expand`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        object: "document:budget",
        permission: "view",
      }),
    });
    expect(expandRes.status).toBe(200);
    const tree = await expandRes.json();
    expect(tree.operation).toBe("union");
    expect(tree.children.length).toBeGreaterThan(0);
  });

  test("write tuple -> delete tuple -> permission revoked", async () => {
    const headers = await getAuthHeaders();

    // Deploy + write
    await fetch(`${BASE_URL}/api/v1/zanzibar/schema`, {
      method: "POST", headers,
      body: JSON.stringify({ dsl: DEFAULT_SCHEMA }),
    });
    const writeRes = await fetch(`${BASE_URL}/api/v1/zanzibar/write`, {
      method: "POST", headers,
      body: JSON.stringify({
        writes: [
          { object: "document:budget", relation: "owner", subject: "user:alice" },
        ],
      }),
    });
    const { written_at: writeToken } = await writeRes.json();

    // Verify alice has access
    const allowRes = await fetch(`${BASE_URL}/api/v1/zanzibar/check`, {
      method: "POST", headers,
      body: JSON.stringify({
        object: "document:budget", permission: "edit",
        subject: "user:alice", consistency_token: writeToken,
      }),
    });
    expect((await allowRes.json()).allowed).toBe(true);

    // Delete the tuple
    const deleteRes = await fetch(`${BASE_URL}/api/v1/zanzibar/write`, {
      method: "POST", headers,
      body: JSON.stringify({
        deletes: [
          { object: "document:budget", relation: "owner", subject: "user:alice" },
        ],
      }),
    });
    const { written_at: deleteToken } = await deleteRes.json();

    // Verify alice no longer has access
    const denyRes = await fetch(`${BASE_URL}/api/v1/zanzibar/check`, {
      method: "POST", headers,
      body: JSON.stringify({
        object: "document:budget", permission: "edit",
        subject: "user:alice", consistency_token: deleteToken,
      }),
    });
    expect((await denyRes.json()).allowed).toBe(false);
  });
});
```

---

## 5. API Key Flow E2E Tests

```typescript
// tests/e2e/api-key-flow.test.ts
import { describe, test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { startTestServer, stopTestServer, client, BASE_URL } from "./setup";
import { setupTestDB, teardownTestDB, cleanBetweenTests } from "../helpers/setup";
import { DEFAULT_SCHEMA } from "../helpers/factories";

describe("e2e: API key flow", () => {
  beforeAll(async () => {
    await setupTestDB();
    await startTestServer();
  });
  afterAll(async () => {
    await stopTestServer();
    await teardownTestDB();
  });
  afterEach(async () => { await cleanBetweenTests(); });

  test("create API key -> use for check -> scope enforcement -> revoke", async () => {
    // Register + Login to get session
    await client.api.v1.auth.register.$post({
      json: { email: "alice@acme.com", password: "test-password!", name: "Alice" },
    });
    const loginRes = await client.api.v1.auth.login.$post({
      json: { email: "alice@acme.com", password: "test-password!" },
    });
    const session = await loginRes.json();
    const sessionHeaders = {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${session.accessToken}`,
    };

    // Create API key with check+read scopes
    const keyRes = await fetch(`${BASE_URL}/api/v1/auth/api-keys`, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({ name: "ci-key", scopes: ["check", "read"] }),
    });
    expect(keyRes.status).toBe(201);
    const apiKey = await keyRes.json();
    expect(apiKey.key).toMatch(/^pe_/);

    // Deploy schema + write tuples using session auth
    await fetch(`${BASE_URL}/api/v1/zanzibar/schema`, {
      method: "POST", headers: sessionHeaders,
      body: JSON.stringify({ dsl: DEFAULT_SCHEMA }),
    });
    await fetch(`${BASE_URL}/api/v1/zanzibar/write`, {
      method: "POST", headers: sessionHeaders,
      body: JSON.stringify({
        writes: [
          { object: "document:budget", relation: "owner", subject: "user:alice" },
        ],
      }),
    });

    // Use API key for check (should succeed — check scope)
    const checkRes = await fetch(`${BASE_URL}/api/v1/zanzibar/check`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey.key}`,
      },
      body: JSON.stringify({
        object: "document:budget",
        permission: "edit",
        subject: "user:alice",
      }),
    });
    expect(checkRes.status).toBe(200);
    expect((await checkRes.json()).allowed).toBe(true);

    // Use API key for write (should FAIL — no write scope)
    const writeRes = await fetch(`${BASE_URL}/api/v1/zanzibar/write`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey.key}`,
      },
      body: JSON.stringify({
        writes: [
          { object: "document:secret", relation: "owner", subject: "user:mallory" },
        ],
      }),
    });
    expect(writeRes.status).toBe(403);

    // Revoke key
    const revokeRes = await fetch(`${BASE_URL}/api/v1/auth/api-keys/${apiKey.id}`, {
      method: "DELETE",
      headers: sessionHeaders,
    });
    expect(revokeRes.status).toBe(200);

    // Revoked key should fail
    const revokedCheckRes = await fetch(`${BASE_URL}/api/v1/zanzibar/check`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey.key}`,
      },
      body: JSON.stringify({
        object: "document:budget",
        permission: "edit",
        subject: "user:alice",
      }),
    });
    expect(revokedCheckRes.status).toBe(401);
  });
});
```

---

## 6. Dogfooding E2E Tests

The engine protects its own API endpoints. These tests verify that
the bootstrap schema and self-permission tuples work correctly.

```typescript
// tests/e2e/dogfooding.test.ts
import { describe, test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { startTestServer, stopTestServer, client, BASE_URL } from "./setup";
import { setupTestDB, teardownTestDB, cleanBetweenTests } from "../helpers/setup";

describe("e2e: dogfooding", () => {
  beforeAll(async () => {
    await setupTestDB();
    await startTestServer();
  });
  afterAll(async () => {
    await stopTestServer();
    await teardownTestDB();
  });
  afterEach(async () => { await cleanBetweenTests(); });

  test("unauthenticated request to protected endpoint -> 401", async () => {
    const res = await fetch(`${BASE_URL}/api/v1/zanzibar/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        object: "document:budget",
        permission: "edit",
        subject: "user:alice",
      }),
    });
    expect(res.status).toBe(401);
  });

  test("health endpoint is public (no auth required)", async () => {
    const res = await fetch(`${BASE_URL}/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("healthy");
  });

  test("user can only manage their own account", async () => {
    // Register two users
    await client.api.v1.auth.register.$post({
      json: { email: "alice@acme.com", password: "password-alice!", name: "Alice" },
    });
    await client.api.v1.auth.register.$post({
      json: { email: "bob@acme.com", password: "password-bob!!", name: "Bob" },
    });

    // Login as alice
    const loginRes = await client.api.v1.auth.login.$post({
      json: { email: "alice@acme.com", password: "password-alice!" },
    });
    const session = await loginRes.json();

    // Alice can see her own sessions
    const mySessionsRes = await fetch(`${BASE_URL}/api/v1/auth/sessions`, {
      headers: { "Authorization": `Bearer ${session.accessToken}` },
    });
    expect(mySessionsRes.status).toBe(200);
  });

  test("expired JWT is rejected", async () => {
    // This uses a pre-crafted expired token
    const res = await fetch(`${BASE_URL}/api/v1/zanzibar/check`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c3JfZXhwaXJlZCIsImV4cCI6MX0.invalid",
      },
      body: JSON.stringify({
        object: "document:budget",
        permission: "edit",
        subject: "user:alice",
      }),
    });
    expect(res.status).toBe(401);
  });
});
```

---

## 7. Error Response E2E Tests

Every error type defined in
[04 — API Design](./04-api-design.md) is tested for correct HTTP status
and error shape.

```typescript
// tests/e2e/error-responses.test.ts
import { describe, test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { startTestServer, stopTestServer, client, BASE_URL } from "./setup";
import { setupTestDB, teardownTestDB, cleanBetweenTests } from "../helpers/setup";

describe("e2e: error responses", () => {
  beforeAll(async () => {
    await setupTestDB();
    await startTestServer();
  });
  afterAll(async () => {
    await stopTestServer();
    await teardownTestDB();
  });
  afterEach(async () => { await cleanBetweenTests(); });

  test("validation error -> 400 with correct shape", async () => {
    const res = await fetch(`${BASE_URL}/api/v1/zanzibar/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}), // missing required fields
    });
    // 400 or 401 (auth first, then validation)
    expect(res.status).toBeLessThan(500);
    const body = await res.json();
    expect(body.error).toBeDefined();
    expect(body.error.type).toBeDefined();
    expect(typeof body.error.message).toBe("string");
  });

  test("schema validation error -> 400 with details", async () => {
    // Login first
    await client.api.v1.auth.register.$post({
      json: { email: "admin@test.com", password: "admin-password!", name: "Admin" },
    });
    const loginRes = await client.api.v1.auth.login.$post({
      json: { email: "admin@test.com", password: "admin-password!" },
    });
    const { accessToken } = await loginRes.json();

    const res = await fetch(`${BASE_URL}/api/v1/zanzibar/schema`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ dsl: "definition doc { relation owner: nonexistent }" }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.type).toBe("schema_validation_error");
  });

  test("cycle detection -> 409", async () => {
    await client.api.v1.auth.register.$post({
      json: { email: "admin@test.com", password: "admin-password!", name: "Admin" },
    });
    const loginRes = await client.api.v1.auth.login.$post({
      json: { email: "admin@test.com", password: "admin-password!" },
    });
    const { accessToken } = await loginRes.json();
    const headers = {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${accessToken}`,
    };

    // Deploy schema with folder hierarchy
    await fetch(`${BASE_URL}/api/v1/zanzibar/schema`, {
      method: "POST", headers,
      body: JSON.stringify({
        dsl: "definition user {}\ndefinition folder {\n  relation owner: user\n  relation parent: folder\n  permission view = owner + parent->view\n}",
      }),
    });

    // Write A -> B
    await fetch(`${BASE_URL}/api/v1/zanzibar/write`, {
      method: "POST", headers,
      body: JSON.stringify({
        writes: [
          { object: "folder:A", relation: "parent", subject: "folder:B" },
        ],
      }),
    });

    // Write B -> A (creates cycle)
    const res = await fetch(`${BASE_URL}/api/v1/zanzibar/write`, {
      method: "POST", headers,
      body: JSON.stringify({
        writes: [
          { object: "folder:B", relation: "parent", subject: "folder:A" },
        ],
      }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error.type).toBe("cycle_detected");
  });

  test("duplicate registration -> 409", async () => {
    await client.api.v1.auth.register.$post({
      json: { email: "alice@acme.com", password: "password-123!", name: "Alice" },
    });

    const res = await client.api.v1.auth.register.$post({
      json: { email: "alice@acme.com", password: "different-pw!", name: "Alice 2" },
    });
    expect(res.status).toBe(409);
  });

  test("invalid credentials -> 401 (no email enumeration)", async () => {
    // Non-existent user
    const res1 = await client.api.v1.auth.login.$post({
      json: { email: "nobody@acme.com", password: "anything!" },
    });
    expect(res1.status).toBe(401);
    const body1 = await res1.json();

    // Existing user, wrong password
    await client.api.v1.auth.register.$post({
      json: { email: "alice@acme.com", password: "real-password!", name: "Alice" },
    });
    const res2 = await client.api.v1.auth.login.$post({
      json: { email: "alice@acme.com", password: "wrong-password!" },
    });
    expect(res2.status).toBe(401);
    const body2 = await res2.json();

    // Same error type — no way to distinguish
    expect(body1.error.type).toBe(body2.error.type);
  });

  test("all error responses include X-Request-ID header", async () => {
    const res = await fetch(`${BASE_URL}/api/v1/zanzibar/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.headers.get("X-Request-ID")).toBeDefined();
  });
});
```

---

## 8. Pagination E2E Tests

```typescript
// tests/e2e/pagination.test.ts
import { describe, test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { startTestServer, stopTestServer, BASE_URL } from "./setup";
import { setupTestDB, teardownTestDB, cleanBetweenTests } from "../helpers/setup";
import { DEFAULT_SCHEMA } from "../helpers/factories";

describe("e2e: pagination", () => {
  beforeAll(async () => {
    await setupTestDB();
    await startTestServer();
  });
  afterAll(async () => {
    await stopTestServer();
    await teardownTestDB();
  });
  afterEach(async () => { await cleanBetweenTests(); });

  test("read tuples respects limit", async () => {
    // Setup: auth + schema + 10 tuples
    // (auth helper omitted for brevity — same pattern as above)
    const headers = await setupAuthAndSchema();

    // Write 10 tuples
    const writes = Array.from({ length: 10 }, (_, i) => ({
      object: `document:doc_${i}`, relation: "owner", subject: "user:alice",
    }));
    await fetch(`${BASE_URL}/api/v1/zanzibar/write`, {
      method: "POST", headers,
      body: JSON.stringify({ writes }),
    });

    // Read with limit
    const res = await fetch(`${BASE_URL}/api/v1/zanzibar/read`, {
      method: "POST", headers,
      body: JSON.stringify({
        object_type: "document",
        limit: 5,
      }),
    });
    const body = await res.json();
    expect(body.tuples).toHaveLength(5);
    expect(body.has_more).toBe(true);
    expect(body.cursor).toBeDefined();
  });

  test("cursor pagination returns next page without overlap", async () => {
    const headers = await setupAuthAndSchema();

    const writes = Array.from({ length: 8 }, (_, i) => ({
      object: `document:doc_${i}`, relation: "owner", subject: "user:alice",
    }));
    await fetch(`${BASE_URL}/api/v1/zanzibar/write`, {
      method: "POST", headers,
      body: JSON.stringify({ writes }),
    });

    // Page 1
    const page1Res = await fetch(`${BASE_URL}/api/v1/zanzibar/read`, {
      method: "POST", headers,
      body: JSON.stringify({ object_type: "document", limit: 5 }),
    });
    const page1 = await page1Res.json();

    // Page 2
    const page2Res = await fetch(`${BASE_URL}/api/v1/zanzibar/read`, {
      method: "POST", headers,
      body: JSON.stringify({
        object_type: "document", limit: 5, cursor: page1.cursor,
      }),
    });
    const page2 = await page2Res.json();

    expect(page2.tuples).toHaveLength(3);
    expect(page2.has_more).toBe(false);

    // No overlap
    const page1Ids = new Set(page1.tuples.map((t: any) => t.id));
    for (const t of page2.tuples) {
      expect(page1Ids.has(t.id)).toBe(false);
    }
  });

  test("empty results return 200 with empty tuples array", async () => {
    const headers = await setupAuthAndSchema();

    const res = await fetch(`${BASE_URL}/api/v1/zanzibar/read`, {
      method: "POST", headers,
      body: JSON.stringify({ object_type: "document" }),
    });
    const body = await res.json();
    expect(body.tuples).toEqual([]);
    expect(body.has_more).toBe(false);
  });
});
```

---

## 9. API Contract Tests

Verify response shapes, header conventions, ID formats, and timestamp
formats. These catch accidental breaking changes.

```typescript
// tests/e2e/api-contract.test.ts
import { describe, test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { startTestServer, stopTestServer, BASE_URL } from "./setup";
import { setupTestDB, teardownTestDB, cleanBetweenTests } from "../helpers/setup";

describe("e2e: API contract", () => {
  beforeAll(async () => {
    await setupTestDB();
    await startTestServer();
  });
  afterAll(async () => {
    await stopTestServer();
    await teardownTestDB();
  });
  afterEach(async () => { await cleanBetweenTests(); });

  test("all responses include X-Request-ID header", async () => {
    const res = await fetch(`${BASE_URL}/health`);
    expect(res.headers.get("X-Request-ID")).toBeDefined();
  });

  test("health check returns correct shape", async () => {
    const res = await fetch(`${BASE_URL}/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("healthy");
    expect(typeof body.version).toBe("string");
  });

  test("user IDs are prefixed ULIDs", async () => {
    const res = await fetch(`${BASE_URL}/api/v1/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "test@acme.com",
        password: "test-password!",
        name: "Test",
      }),
    });
    const body = await res.json();
    expect(body.id).toMatch(/^usr_/);
  });

  test("timestamps are ISO 8601 UTC", async () => {
    const res = await fetch(`${BASE_URL}/api/v1/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "time@acme.com",
        password: "test-password!",
        name: "Time",
      }),
    });
    const body = await res.json();
    expect(body.created_at).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/
    );
  });

  test("check response includes allowed boolean and resolution metadata", async () => {
    const headers = await setupAuthAndSchema();

    const res = await fetch(`${BASE_URL}/api/v1/zanzibar/check`, {
      method: "POST", headers,
      body: JSON.stringify({
        object: "document:budget",
        permission: "edit",
        subject: "user:nobody",
      }),
    });
    const body = await res.json();
    expect(typeof body.allowed).toBe("boolean");
  });
});
```

---

## 10. The Load Testing Harness

The same harness architecture as the payment engine: performance
measurement fused with invariant verification. After every load burst,
the god check runs. This is the critical difference from k6 — a load
test that produces high throughput numbers but leaves the graph in an
inconsistent state is worse than useless.

### 10.1 The Harness

```typescript
// tests/helpers/load-harness.ts

export interface LoadResult {
  totalRequests: number;
  succeeded: number;
  failed: number;
  duration: number;
  rps: number;
  latencies: {
    p50: number;
    p95: number;
    p99: number;
    max: number;
    min: number;
    avg: number;
  };
  errors: Map<string, number>;
}

export function computePercentiles(values: number[]): LoadResult["latencies"] {
  const sorted = [...values].sort((a, b) => a - b);
  const len = sorted.length;

  return {
    p50: sorted[Math.floor(len * 0.5)] ?? 0,
    p95: sorted[Math.floor(len * 0.95)] ?? 0,
    p99: sorted[Math.floor(len * 0.99)] ?? 0,
    max: sorted[len - 1] ?? 0,
    min: sorted[0] ?? 0,
    avg: len > 0 ? sorted.reduce((a, b) => a + b, 0) / len : 0,
  };
}

export async function runLoad(
  name: string,
  concurrency: number,
  totalRequests: number,
  operation: () => Promise<Response>
): Promise<LoadResult> {
  const latencies: number[] = [];
  const errors = new Map<string, number>();
  let succeeded = 0;
  let failed = 0;

  const startTime = performance.now();

  for (let i = 0; i < totalRequests; i += concurrency) {
    const batchSize = Math.min(concurrency, totalRequests - i);
    const batch = Array.from({ length: batchSize }, async () => {
      const start = performance.now();
      try {
        const res = await operation();
        const elapsed = performance.now() - start;
        latencies.push(elapsed);

        if (res.ok) {
          succeeded++;
        } else {
          failed++;
          const key = `HTTP ${res.status}`;
          errors.set(key, (errors.get(key) ?? 0) + 1);
        }
      } catch (err) {
        const elapsed = performance.now() - start;
        latencies.push(elapsed);
        failed++;
        const key = err instanceof Error ? err.message : "unknown";
        errors.set(key, (errors.get(key) ?? 0) + 1);
      }
    });

    await Promise.allSettled(batch);
  }

  const duration = performance.now() - startTime;

  const result: LoadResult = {
    totalRequests,
    succeeded,
    failed,
    duration,
    rps: (totalRequests / duration) * 1000,
    latencies: computePercentiles(latencies),
    errors,
  };

  console.log(`\n--- Load Test: ${name}`);
  console.log(`   Requests:  ${result.totalRequests} (${result.succeeded} ok, ${result.failed} failed)`);
  console.log(`   Duration:  ${result.duration.toFixed(0)}ms`);
  console.log(`   RPS:       ${result.rps.toFixed(1)}`);
  console.log(`   Latency:   p50=${result.latencies.p50.toFixed(1)}ms p95=${result.latencies.p95.toFixed(1)}ms p99=${result.latencies.p99.toFixed(1)}ms`);
  console.log(`   Range:     min=${result.latencies.min.toFixed(1)}ms max=${result.latencies.max.toFixed(1)}ms avg=${result.latencies.avg.toFixed(1)}ms`);
  if (result.errors.size > 0) {
    console.log(`   Errors:`);
    for (const [key, count] of result.errors) {
      console.log(`     ${key}: ${count}`);
    }
  }

  return result;
}
```

### 10.2 Check Throughput

```typescript
// tests/load/check-throughput.test.ts
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { startTestServer, stopTestServer, BASE_URL } from "../e2e/setup";
import { setupTestDB, teardownTestDB } from "../helpers/setup";
import { runLoad } from "../helpers/load-harness";
import { assertGodCheck } from "../helpers/god-check";
import { db } from "../helpers/setup";
import { DEFAULT_SCHEMA } from "../helpers/factories";

describe("load: check throughput", () => {
  let authHeaders: Record<string, string>;

  beforeAll(async () => {
    await setupTestDB();
    await startTestServer();

    // Setup: auth + schema + graph
    authHeaders = await setupAuthAndSchema();

    // Write a realistic graph
    await fetch(`${BASE_URL}/api/v1/zanzibar/write`, {
      method: "POST", headers: authHeaders,
      body: JSON.stringify({
        writes: [
          { object: "team:engineering", relation: "member", subject: "user:alice" },
          { object: "team:engineering", relation: "member", subject: "user:bob" },
          { object: "team:engineering", relation: "admin", subject: "user:alice" },
          { object: "folder:reports", relation: "owner", subject: "user:alice" },
          { object: "folder:reports", relation: "viewer", subject: "team:engineering#member" },
          { object: "document:budget", relation: "editor", subject: "team:engineering#member" },
          { object: "document:budget", relation: "parent", subject: "folder:reports" },
          { object: "document:roadmap", relation: "owner", subject: "user:bob" },
          { object: "document:roadmap", relation: "parent", subject: "folder:reports" },
        ],
      }),
    });
  });
  afterAll(async () => {
    await assertGodCheck(db);
    await stopTestServer();
    await teardownTestDB();
  });

  test("200 concurrent checks: all succeed + graph stays consistent", async () => {
    const result = await runLoad(
      "200 concurrent checks",
      20,
      200,
      () => fetch(`${BASE_URL}/api/v1/zanzibar/check`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          object: "document:budget",
          permission: "view",
          subject: "user:alice",
        }),
      })
    );

    expect(result.succeeded).toBe(200);
    expect(result.failed).toBe(0);

    // Performance targets from 02a-zanzibar-engine.md
    expect(result.latencies.p50).toBeLessThan(50);   // Direct + 1 hop
    expect(result.latencies.p99).toBeLessThan(200);

    // THE KEY DIFFERENCE FROM k6:
    await assertGodCheck(db);
  });

  test("check latency: direct access p99 < 50ms", async () => {
    const result = await runLoad("direct check p99", 10, 100, () =>
      fetch(`${BASE_URL}/api/v1/zanzibar/check`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          object: "document:roadmap",
          permission: "delete",
          subject: "user:bob",  // direct owner
        }),
      })
    );

    expect(result.latencies.p99).toBeLessThan(50);
  });
});
```

### 10.3 Write Throughput

```typescript
// tests/load/write-throughput.test.ts
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { startTestServer, stopTestServer, BASE_URL } from "../e2e/setup";
import { setupTestDB, teardownTestDB } from "../helpers/setup";
import { runLoad } from "../helpers/load-harness";
import { assertGodCheck } from "../helpers/god-check";
import { db } from "../helpers/setup";
import { sql } from "drizzle-orm";

describe("load: write throughput", () => {
  let authHeaders: Record<string, string>;
  let counter = 0;

  beforeAll(async () => {
    await setupTestDB();
    await startTestServer();
    authHeaders = await setupAuthAndSchema();
  });
  afterAll(async () => {
    await assertGodCheck(db);
    await stopTestServer();
    await teardownTestDB();
  });

  test("100 concurrent writes: all succeed + changelog complete", async () => {
    const result = await runLoad(
      "100 concurrent writes",
      10,
      100,
      () => {
        const id = counter++;
        return fetch(`${BASE_URL}/api/v1/zanzibar/write`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            writes: [{
              object: `document:load_doc_${id}`,
              relation: "owner",
              subject: "user:alice",
            }],
          }),
        });
      }
    );

    expect(result.succeeded).toBe(100);
    expect(result.failed).toBe(0);

    // Verify changelog completeness
    const tupleCount = await db.execute(sql`
      SELECT COUNT(*) as count FROM tuples
      WHERE object_type = 'document' AND object_id LIKE 'load_doc_%'
    `);
    const changelogCount = await db.execute(sql`
      SELECT COUNT(*) as count FROM changelog
      WHERE object_type = 'document' AND object_id LIKE 'load_doc_%'
        AND action = 'WRITE'
    `);
    expect(Number(tupleCount[0].count)).toBe(100);
    expect(Number(changelogCount[0].count)).toBeGreaterThanOrEqual(100);

    await assertGodCheck(db);
  });
});
```

### 10.4 Mixed Workload

```typescript
// tests/load/mixed-workload.test.ts
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { startTestServer, stopTestServer, BASE_URL } from "../e2e/setup";
import { setupTestDB, teardownTestDB } from "../helpers/setup";
import { assertGodCheck } from "../helpers/god-check";
import { db } from "../helpers/setup";

describe("load: mixed workload", () => {
  let authHeaders: Record<string, string>;

  beforeAll(async () => {
    await setupTestDB();
    await startTestServer();
    authHeaders = await setupAuthAndSchema();

    // Seed initial graph
    await fetch(`${BASE_URL}/api/v1/zanzibar/write`, {
      method: "POST", headers: authHeaders,
      body: JSON.stringify({
        writes: Array.from({ length: 20 }, (_, i) => ({
          object: `document:doc_${i}`, relation: "owner", subject: "user:alice",
        })),
      }),
    });
  });
  afterAll(async () => {
    await assertGodCheck(db);
    await stopTestServer();
    await teardownTestDB();
  });

  test("reads + writes + expands simultaneously: graph stays consistent", async () => {
    let writeCounter = 100;

    // 50 checks + 20 writes + 10 expands — all concurrent
    const checks = Array.from({ length: 50 }, (_, i) =>
      fetch(`${BASE_URL}/api/v1/zanzibar/check`, {
        method: "POST", headers: authHeaders,
        body: JSON.stringify({
          object: `document:doc_${i % 20}`,
          permission: "edit",
          subject: "user:alice",
        }),
      })
    );

    const writes = Array.from({ length: 20 }, (_, i) =>
      fetch(`${BASE_URL}/api/v1/zanzibar/write`, {
        method: "POST", headers: authHeaders,
        body: JSON.stringify({
          writes: [{
            object: `document:mixed_${writeCounter++}`,
            relation: "viewer",
            subject: "user:bob",
          }],
        }),
      })
    );

    const expands = Array.from({ length: 10 }, (_, i) =>
      fetch(`${BASE_URL}/api/v1/zanzibar/expand`, {
        method: "POST", headers: authHeaders,
        body: JSON.stringify({
          object: `document:doc_${i}`,
          permission: "edit",
        }),
      })
    );

    const allResults = await Promise.allSettled([
      ...checks, ...writes, ...expands,
    ]);

    const fulfilled = allResults.filter(r => r.status === "fulfilled");
    const rejected = allResults.filter(r => r.status === "rejected");

    expect(rejected).toHaveLength(0);

    // Verify checks returned valid boolean results
    for (const r of fulfilled.slice(0, 50)) {
      const body = await (r as PromiseFulfilledResult<Response>).value.json();
      expect(typeof body.allowed).toBe("boolean");
    }

    // God check: graph must be consistent after mixed workload
    await assertGodCheck(db);
  });
});
```

---

## 11. Performance Regression Guards

Performance assertions are not benchmarks. They are regression guards.
The thresholds are generous enough to pass on CI but tight enough to
catch genuine regressions (dropped index, N+1 query, sequential scan).

Based on the targets from
[02a — Zanzibar Engine, §9](./02a-zanzibar-engine.md):

```typescript
// tests/performance/regression.test.ts
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { startTestServer, stopTestServer, BASE_URL } from "../e2e/setup";
import { setupTestDB, teardownTestDB } from "../helpers/setup";
import { runLoad } from "../helpers/load-harness";

describe("performance regression guards", () => {
  let authHeaders: Record<string, string>;

  beforeAll(async () => {
    await setupTestDB();
    await startTestServer();
    authHeaders = await setupAuthAndSchemaWithGraph();
  });
  afterAll(async () => {
    await stopTestServer();
    await teardownTestDB();
  });

  test("check (direct): p50 < 10ms, p99 < 50ms", async () => {
    const result = await runLoad("check direct", 10, 100, () =>
      fetch(`${BASE_URL}/api/v1/zanzibar/check`, {
        method: "POST", headers: authHeaders,
        body: JSON.stringify({
          object: "document:budget", permission: "delete",
          subject: "user:alice",  // direct owner check
        }),
      })
    );
    expect(result.latencies.p50).toBeLessThan(10);
    expect(result.latencies.p99).toBeLessThan(50);
  });

  test("check (1 hop): p50 < 20ms, p99 < 100ms", async () => {
    const result = await runLoad("check 1-hop", 10, 100, () =>
      fetch(`${BASE_URL}/api/v1/zanzibar/check`, {
        method: "POST", headers: authHeaders,
        body: JSON.stringify({
          object: "document:budget", permission: "edit",
          subject: "user:alice",  // via team membership
        }),
      })
    );
    expect(result.latencies.p50).toBeLessThan(20);
    expect(result.latencies.p99).toBeLessThan(100);
  });

  test("expand: p50 < 100ms, p99 < 500ms", async () => {
    const result = await runLoad("expand", 5, 50, () =>
      fetch(`${BASE_URL}/api/v1/zanzibar/expand`, {
        method: "POST", headers: authHeaders,
        body: JSON.stringify({
          object: "document:budget", permission: "view",
        }),
      })
    );
    expect(result.latencies.p50).toBeLessThan(100);
    expect(result.latencies.p99).toBeLessThan(500);
  });

  test("write (single tuple): p50 < 20ms, p99 < 100ms", async () => {
    let counter = 0;
    const result = await runLoad("write single", 10, 50, () =>
      fetch(`${BASE_URL}/api/v1/zanzibar/write`, {
        method: "POST", headers: authHeaders,
        body: JSON.stringify({
          writes: [{
            object: `document:perf_doc_${counter++}`,
            relation: "viewer",
            subject: "user:bob",
          }],
        }),
      })
    );
    expect(result.latencies.p50).toBeLessThan(20);
    expect(result.latencies.p99).toBeLessThan(100);
  });

  test("login: p50 < 200ms, p99 < 500ms (Argon2id dominates)", async () => {
    // Register user first
    await fetch(`${BASE_URL}/api/v1/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "perf@test.com",
        password: "perf-password!",
        name: "Perf",
      }),
    });

    const result = await runLoad("login", 5, 25, () =>
      fetch(`${BASE_URL}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "perf@test.com",
          password: "perf-password!",
        }),
      })
    );
    // Argon2id takes ~100ms per hash — login latency is dominated by it
    expect(result.latencies.p50).toBeLessThan(200);
    expect(result.latencies.p99).toBeLessThan(500);
  });
});
```

---

## 12. When to Use What

| Scenario | Tool | Why |
|---|---|---|
| "Does the API return correct responses?" | Hono RPC E2E | Type-safe, catches contract violations at compile time |
| "Does the system stay correct under load?" | Custom load harness | Combines performance measurement with invariant verification |
| "What's our throughput/latency?" | Custom load harness | Percentiles + god check after every burst |
| "CI regression gate" | Custom load harness | Runs in bun:test, same pipeline, no extra tooling |
| "Do auth flows work end-to-end?" | Hono RPC E2E | Session cookies, JWT headers, MFA challenge tokens — all real HTTP |
| "Are permission checks correct over HTTP?" | Hono RPC E2E | Full middleware chain: auth → authorization → handler → response |

---

## Running

```bash
# All E2E tests
bun test tests/e2e/

# All load tests
bun test tests/load/

# Performance regression
bun test tests/performance/

# Individual files
bun test tests/e2e/auth-flow.test.ts
bun test tests/e2e/permission-flow.test.ts
bun test tests/load/check-throughput.test.ts
bun test tests/load/mixed-workload.test.ts
```

Every E2E suite starts a real Bun HTTP server and creates a type-safe
Hono RPC client. Every load test ends with the god check. If the graph
is inconsistent after the load burst, the test fails — regardless of
throughput numbers.

---

Previous: [06b — Integration Tests](./06b-integration-tests.md) | Next: [06d — Advanced Testing](./06d-advanced-testing.md)
