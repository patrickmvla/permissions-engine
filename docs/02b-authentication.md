# Authentication System — Deep Dive

This document covers the authentication layer: OAuth2 flows, JWT
lifecycle, session management, MFA, API keys, password hashing, and brute
force protection. Every component is built from standards and RFCs — no
third-party auth libraries.

---

## 1. Design Principles

1. **Standards-based.** Every auth mechanism implements a published RFC or
   OWASP recommendation. No homebrew crypto, no custom token formats.
2. **Defense in depth.** No single mechanism is the entire security story.
   Sessions, JWTs, MFA, rate limiting, and audit logging all layer on top
   of each other.
3. **Fail closed.** If any auth check fails, errors, or times out, the
   request is denied. Never fail open.
4. **Audit everything.** Every auth event — success or failure — produces
   an immutable audit record.

---

## 2. User Registration

### Flow

```
POST /api/v1/auth/register
{
  "email": "alice@acme.com",
  "password": "correct-horse-battery-staple",
  "name": "Alice"
}
```

1. **Validate email format.** RFC 5322 compliant validation via Zod.
   We don't send verification emails in v1 (see Section 10: What We Skip).
2. **Check uniqueness.** `SELECT 1 FROM users WHERE email = $1`. If
   exists → 409 Conflict.
3. **Validate password strength.** Minimum 10 characters. No maximum
   (Argon2id handles arbitrarily long passwords). We check against the
   [Have I Been Pwned](https://haveibeenpwned.com/API/v3) k-anonymity API
   to reject breached passwords — only the first 5 characters of the
   SHA-1 hash are sent, so the full password is never transmitted. See
   [Troy Hunt's k-anonymity writeup](https://www.troyhunt.com/ive-just-launched-pwned-passwords-version-2/#702702).
4. **Hash password.** Argon2id with parameters per
   [OWASP recommendations](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#argon2id):
   - Memory: 19456 KiB (19 MiB)
   - Iterations: 2
   - Parallelism: 1
   - Salt: 16 bytes cryptographically random
   - Hash length: 32 bytes
5. **Create user record.** ID: `usr_<ULID>`. Store email, name, password
   hash. Never store plaintext passwords.
6. **Bootstrap permissions.** Write tuple:
   `⟨user_account:usr_..., self, user:usr_...⟩`. This gives the user
   access to manage their own account via the Zanzibar engine.
7. **Audit log.** Record registration event.
8. **Response.** 201 Created with user profile (no password hash, no
   sensitive data).

### Password Hashing: Argon2id

[RFC 9106](https://datatracker.ietf.org/doc/html/rfc9106) defines three
Argon2 variants:

| Variant | Resistance | Use Case |
|---|---|---|
| Argon2d | GPU attacks | Cryptocurrency mining |
| Argon2i | Side-channel attacks | Password hashing where timing attacks are a concern |
| Argon2id | Both | **Recommended for password hashing** |

Argon2id runs Argon2i for the first half of the first iteration (for
side-channel resistance), then switches to Argon2d for the rest (for
GPU resistance). This is why OWASP and the
[Password Hashing Competition](https://www.password-hashing.net/)
recommend Argon2id specifically.

The hash output format is a PHC string:

```
$argon2id$v=19$m=19456,t=2,p=1$<base64-salt>$<base64-hash>
```

Self-describing. The parameters are embedded in the hash, so we can
verify old hashes even if we change parameters later.

### Why Not bcrypt?

bcrypt has a 72-byte input limit. Passwords longer than 72 bytes are
silently truncated. bcrypt also has a maximum cost factor that limits
future-proofing. Argon2id has no input length limit and allows tuning
memory, time, and parallelism independently. See
[OWASP comparison](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#argon2id).

---

## 3. Login Flow

```
POST /api/v1/auth/login
{
  "email": "alice@acme.com",
  "password": "correct-horse-battery-staple"
}
```

### Step 1: Brute Force Check

Before touching the database, check the rate limiter:

```typescript
async function checkBruteForce(email: string, ip: string): Promise<void> {
  const accountAttempts = await getFailedAttempts(email, window: '15m');
  const ipAttempts = await getFailedAttempts(ip, window: '15m');

  // Per-account lockout
  if (accountAttempts >= 10) {
    throw new AccountLockedError('Account temporarily locked', {
      retryAfter: getUnlockTime(email),
    });
  }

  // Progressive delay (per-account)
  if (accountAttempts >= 5) {
    const delay = Math.pow(2, accountAttempts - 5) * 1000; // 1s, 2s, 4s, 8s, 16s
    await sleep(delay);
  }

  // Per-IP rate limit (token bucket)
  if (ipAttempts >= 20) {
    throw new RateLimitError('Too many attempts from this IP');
  }
}
```

The progressive delay happens server-side (the server literally waits
before responding). This prevents timing-based enumeration of valid
accounts. See
[OWASP Authentication Cheat Sheet, Section: Login Throttling](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html#login-throttling).

### Step 2: Credential Validation

```typescript
const user = await getUserByEmail(email);
if (!user) {
  // IMPORTANT: Still run Argon2id on a dummy hash to prevent timing attacks.
  // If we return immediately for non-existent users, an attacker can
  // enumerate valid emails by measuring response time.
  await argon2.verify(DUMMY_HASH, password);
  throw new InvalidCredentialsError();
}

const valid = await argon2.verify(user.passwordHash, password);
if (!valid) {
  await recordFailedAttempt(email, ip);
  throw new InvalidCredentialsError();
}
```

Note: the error message is the same for "user not found" and "wrong
password." Leaking which one failed would allow email enumeration.

### Step 3: MFA Check

If the user has MFA enabled:

```typescript
if (user.mfaEnabled) {
  // Don't issue tokens yet. Return a temporary MFA challenge token.
  const challengeToken = generateMFAChallengeToken(user.id);
  return {
    mfa_required: true,
    challenge_token: challengeToken, // short-lived, 5-minute expiry
    methods: ['totp'],               // which MFA methods are available
  };
}
```

The client then calls:

```
POST /api/v1/auth/mfa/verify
{
  "challenge_token": "mfa_...",
  "code": "123456"
}
```

See Section 5 for TOTP verification details.

### Step 4: Session + Token Issuance

On successful authentication (password + optional MFA):

1. Create server-side session (see Section 4)
2. Issue access token (JWT) and refresh token (see Section 6)
3. Set session cookie
4. Clear failed login attempts for this account
5. Audit log the successful login

---

## 4. Session Management

Sessions are server-side. The cookie contains only a session ID — never
user data, never a JWT, never anything meaningful.

### Session Record

```sql
CREATE TABLE sessions (
  id              TEXT PRIMARY KEY,        -- ses_<ULID>
  user_id         TEXT NOT NULL REFERENCES users(id),
  ip_address      INET NOT NULL,
  user_agent      TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_active_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL,    -- absolute expiration
  revoked_at      TIMESTAMPTZ,             -- NULL if active
  revoked_reason  TEXT                     -- 'logout', 'admin_revoke', 'suspicious'
);
```

### Cookie Configuration

```
Set-Cookie: sid=ses_01HX...; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=86400
```

| Attribute | Value | Why |
|---|---|---|
| `HttpOnly` | Yes | Prevents JavaScript access. Mitigates XSS token theft. |
| `Secure` | Yes | Only sent over HTTPS. Prevents MITM interception. |
| `SameSite` | `Strict` | Never sent with cross-site requests. Mitigates CSRF. |
| `Path` | `/` | Available to all routes. |
| `Max-Age` | 86400 | 24-hour absolute maximum. |

See [OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)
and [RFC 6265bis](https://httpwg.org/http-extensions/draft-ietf-httpbis-rfc6265bis.html)
(the updated cookie spec with SameSite).

### Sliding Expiration

On every authenticated request, the session's `last_active_at` is updated
and `expires_at` is extended by the sliding window (30 minutes). But it
can never exceed the absolute maximum (24 hours from creation).

```typescript
function extendSession(session: Session): Session {
  const slidingExpiry = new Date(Date.now() + 30 * 60 * 1000);  // +30 min
  const absoluteMax = new Date(session.createdAt.getTime() + 24 * 60 * 60 * 1000);

  return {
    ...session,
    lastActiveAt: new Date(),
    expiresAt: slidingExpiry < absoluteMax ? slidingExpiry : absoluteMax,
  };
}
```

### Session Revocation

Sessions can be revoked in three ways:
1. **Logout** — user explicitly logs out
2. **Admin revoke** — an admin terminates another user's session
3. **Suspicious activity** — brute force detection or token theft revokes
   all sessions for the account

Revocation is instant. The session's `revoked_at` is set, and the next
request with that session ID is rejected. We don't rely on expiration
for security-critical revocations.

---

## 5. MFA: TOTP

[RFC 6238](https://datatracker.ietf.org/doc/html/rfc6238) (TOTP) builds
on [RFC 4226](https://datatracker.ietf.org/doc/html/rfc4226) (HOTP) by
using the current time as the counter.

### Setup Flow

```
POST /api/v1/auth/mfa/setup
Authorization: Bearer eyJ...
```

1. Generate a 20-byte (160-bit) cryptographically random secret
2. Encode as base32 (for authenticator apps)
3. Generate an `otpauth://` URI:
   ```
   otpauth://totp/PermEngine:alice@acme.com?secret=JBSWY3DPEHPK3PXP&issuer=PermEngine&algorithm=SHA1&digits=6&period=30
   ```
4. Generate a QR code from the URI (for scanning)
5. Generate 8 recovery codes (each 8 characters, alphanumeric)
6. Store the secret (encrypted at rest) and recovery code hashes
7. Return: QR code image, plain secret (for manual entry), recovery codes

The user must verify by submitting a valid TOTP code BEFORE MFA is
marked as enabled. This prevents lockout from scanning errors.

### Verification

```typescript
function verifyTOTP(secret: Buffer, code: string, timestamp: number): boolean {
  // Check current time step and ±1 for clock drift
  for (const offset of [-1, 0, 1]) {
    const timeStep = Math.floor(timestamp / 30) + offset;
    const expected = generateHOTP(secret, timeStep);
    if (timingSafeEqual(code, expected)) {
      return true;
    }
  }
  return false;
}

function generateHOTP(secret: Buffer, counter: number): string {
  // RFC 4226 Section 5.3
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));

  const hmac = createHmac('sha1', secret).update(counterBuffer).digest();

  // Dynamic truncation
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  return (binary % 1_000_000).toString().padStart(6, '0');
}
```

**Why SHA-1?** The RFC specifies SHA-1 as the default HMAC algorithm.
While SHA-1 is cryptographically broken for collision resistance
([SHAttered](https://shattered.io/)), HMAC-SHA-1 is still secure — HMAC's
security doesn't depend on collision resistance, only on the hash
function being a PRF (pseudorandom function). See
[RFC 2104 security analysis](https://datatracker.ietf.org/doc/html/rfc2104#section-6).
Additionally, most authenticator apps only support SHA-1. Using SHA-256
would break compatibility with Google Authenticator and many others.

**Timing-safe comparison** is critical. Using `===` would leak the
position of the first mismatched character via timing side-channel. We
use Node's `crypto.timingSafeEqual()` (available in Bun's Web Crypto).

### Recovery Codes

8 codes, each 8 alphanumeric characters (e.g., `A7K2-M9X4`). Generated
with `crypto.getRandomValues()`. Each code is single-use — stored as
bcrypt hashes and deleted after use. If all 8 are used, the user must
re-enroll MFA.

---

## 6. JWT: Access Tokens

Access tokens are JWTs signed with ES256
([ECDSA using P-256 and SHA-256](https://datatracker.ietf.org/doc/html/rfc7518#section-3.4)).

### Token Structure

```json
{
  "header": {
    "alg": "ES256",
    "typ": "JWT",
    "kid": "key_01HX..."
  },
  "payload": {
    "sub": "usr_01HX...",
    "iss": "permissions-engine",
    "aud": "permissions-engine",
    "iat": 1706123456,
    "exp": 1706124356,
    "jti": "tok_01HX...",
    "scope": "check expand read"
  }
}
```

| Claim | Value | Per |
|---|---|---|
| `sub` | User ID | [RFC 7519 §4.1.2](https://datatracker.ietf.org/doc/html/rfc7519#section-4.1.2) |
| `iss` | "permissions-engine" | [RFC 7519 §4.1.1](https://datatracker.ietf.org/doc/html/rfc7519#section-4.1.1) |
| `aud` | "permissions-engine" | [RFC 7519 §4.1.3](https://datatracker.ietf.org/doc/html/rfc7519#section-4.1.3) |
| `iat` | Unix timestamp | [RFC 7519 §4.1.6](https://datatracker.ietf.org/doc/html/rfc7519#section-4.1.6) |
| `exp` | iat + 900 (15 min) | [RFC 7519 §4.1.4](https://datatracker.ietf.org/doc/html/rfc7519#section-4.1.4) |
| `jti` | Unique token ID | [RFC 7519 §4.1.7](https://datatracker.ietf.org/doc/html/rfc7519#section-4.1.7) |
| `scope` | Space-separated permissions | [RFC 8693 §4.2](https://datatracker.ietf.org/doc/html/rfc8693#section-4.2) |

### Why ES256 Over RS256?

| | ES256 (ECDSA P-256) | RS256 (RSA 2048) |
|---|---|---|
| Key size | 256 bits | 2048 bits |
| Signature size | 64 bytes | 256 bytes |
| Sign speed | Faster | Slower |
| Verify speed | Comparable | Comparable |
| Security level | 128-bit | 112-bit |

ES256 produces smaller JWTs (less bandwidth per request), signs faster,
and provides higher security at a smaller key size. The only reason to
use RS256 is backward compatibility with systems that don't support
ECDSA — which isn't a concern here.

See [RFC 7518 §3.4](https://datatracker.ietf.org/doc/html/rfc7518#section-3.4)
for the algorithm specification and
[NIST SP 800-57](https://csrc.nist.gov/publications/detail/sp/800-57-part-1/rev-5/final)
for the security level comparison.

### Key Management

The ECDSA key pair is generated on first startup and stored in the
environment (private key as PEM in `JWT_PRIVATE_KEY`, public key in
`JWT_PUBLIC_KEY`). Key rotation is supported via the `kid` (Key ID)
header: when a new key pair is generated, both the old and new public
keys are accepted for verification during a transition window.

```typescript
// Key generation (run once, store in env)
const keyPair = await crypto.subtle.generateKey(
  { name: 'ECDSA', namedCurve: 'P-256' },
  true,  // extractable
  ['sign', 'verify']
);
```

### Why Not HS256?

HS256 uses a shared secret (HMAC-SHA256). Every service that needs to
VERIFY a token must have the signing secret. This means:
- If any consumer is compromised, the attacker can forge tokens for
  any user.
- You can't have read-only verification — verification = signing
  capability.

With ES256, only the auth service has the private key. All other services
verify with the public key. Compromise of a consumer doesn't compromise
token issuance. This is the asymmetric advantage.

---

## 7. Refresh Token Rotation

Refresh tokens are long-lived (7 days) and used to obtain new access
tokens without re-authentication. They require special handling because
of their long lifetime.

### Token Family Model

Every login creates a **token family** identified by a `family_id`. All
refresh tokens issued from that login (including rotated ones) belong to
the same family.

```sql
CREATE TABLE refresh_tokens (
  id              TEXT PRIMARY KEY,        -- ref_<ULID>
  user_id         TEXT NOT NULL REFERENCES users(id),
  family_id       TEXT NOT NULL,           -- groups all rotations from one login
  token_hash      TEXT NOT NULL,           -- SHA-256 of the token value
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL,
  consumed_at     TIMESTAMPTZ,             -- set when used for rotation
  revoked_at      TIMESTAMPTZ
);
```

### Rotation Flow

```
POST /api/v1/auth/refresh
{
  "refresh_token": "ref_raw_value..."
}
```

1. Hash the incoming token: `SHA-256(refresh_token)`
2. Look up the hash in `refresh_tokens`
3. Validate:
   - Token exists? If not → 401
   - Token expired? If yes → 401
   - Token revoked? If yes → 401
   - **Token already consumed?** If yes → **THEFT DETECTED** (see below)
4. Mark current token as consumed (`consumed_at = now()`)
5. Issue new refresh token (same `family_id`, new `id` and `token_hash`)
6. Issue new access token
7. Return both tokens

### Theft Detection

If a consumed refresh token is presented, it means:
- Either the legitimate user or an attacker already used it
- A copy of the token exists in two places
- This is a **token theft scenario**

Response:
1. Revoke ALL tokens in the family (`WHERE family_id = $1`)
2. Revoke all active sessions for the user
3. Audit log: `token_theft_detected`
4. Return 401

This is the rotation strategy recommended by
[OAuth 2.0 Security BCP §4.14.2](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-security-topics#section-4.14.2):

> If a refresh token is compromised and subsequently used by both the
> attacker and the legitimate client, one of them will present an
> invalidated refresh token, which will inform the authorization server
> of the breach.

---

## 8. API Key Authentication

For service-to-service calls where OAuth2 flows are impractical.

### Key Structure

```
pe_live_usr01HX_7f8a9b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a
│  │    │       │
│  │    │       └── 32 bytes random (hex encoded)
│  │    └────────── user ID (owner)
│  └─────────────── environment (live/test)
└────────────────── prefix (permissions engine)
```

The full key is displayed ONCE at creation. We store:
- `SHA-256(full_key)` — for lookup and verification
- `prefix + last 4 chars` — for display in the UI ("pe_live_...8a")
- Scopes — which permissions this key grants
- Optional expiry (TTL)

### Key Table

```sql
CREATE TABLE api_keys (
  id              TEXT PRIMARY KEY,        -- key_<ULID>
  user_id         TEXT NOT NULL REFERENCES users(id),
  name            TEXT NOT NULL,           -- human-readable label
  key_hash        TEXT NOT NULL,           -- SHA-256 of full key
  key_prefix      TEXT NOT NULL,           -- "pe_live_...8a" for display
  scopes          TEXT[] NOT NULL,         -- ['check', 'read']
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at    TIMESTAMPTZ,
  expires_at      TIMESTAMPTZ,            -- NULL = no expiry
  revoked_at      TIMESTAMPTZ
);
```

### Validation Flow

```
Authorization: Bearer pe_live_usr01HX_7f8a9b2c...
```

1. Hash the incoming key: `SHA-256(key)`
2. Look up by hash in `api_keys`
3. Check: exists? expired? revoked?
4. Check: does the key's scope cover the requested operation?
5. Update `last_used_at`
6. Audit log the API key usage (key ID, scope used, IP)

### Why SHA-256 and Not Argon2id?

API keys are high-entropy random values (256 bits). Argon2id is designed
for low-entropy inputs (passwords) where the hash must be slow to prevent
brute force. For high-entropy keys, SHA-256 is sufficient — there's
nothing to brute force. Argon2id would add unnecessary latency to every
API call (50-100ms per request vs. microseconds for SHA-256).

---

## 9. Authentication Middleware

The HTTP layer has a middleware that extracts the user identity from
the request. It tries three methods in order:

```typescript
async function authenticate(req: HonoRequest): Promise<AuthContext> {
  // 1. Session cookie (browser clients)
  const sessionId = req.cookie('sid');
  if (sessionId) {
    return validateSession(sessionId);
  }

  // 2. Bearer token — JWT or API key
  const authHeader = req.header('Authorization');
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7);

    // API keys start with "pe_"
    if (token.startsWith('pe_')) {
      return validateAPIKey(token);
    }

    // Otherwise, treat as JWT
    return validateJWT(token);
  }

  // 3. No credentials
  throw new UnauthenticatedError('No valid credentials provided');
}
```

The middleware returns an `AuthContext` that the route handler uses:

```typescript
type AuthContext = {
  userId: string;
  method: 'session' | 'jwt' | 'api_key';
  scopes: string[];           // from JWT scope claim or API key scopes
  sessionId?: string;         // if authenticated via session
  apiKeyId?: string;          // if authenticated via API key
};
```

---

## 10. What We Skip (And Why)

| Feature | Status | Reason |
|---|---|---|
| Email verification | Skipped | Requires email delivery infrastructure (SMTP/SendGrid). Adds no auth engineering depth. |
| Social login (Google/GitHub) | Skipped | We're building the OAuth SERVER, not an OAuth CLIENT. |
| WebAuthn/Passkeys | Future | Excellent auth standard ([W3C spec](https://www.w3.org/TR/webauthn-3/)), but adds significant frontend complexity. Good v2 feature. |
| SMS-based MFA | Skipped | [NIST SP 800-63B §5.1.3.3](https://pages.nist.gov/800-63-3/sp800-63b.html#-5133-use-of-biometrics) deprecated SMS for MFA due to SIM swapping. TOTP is superior. |
| Password reset via email | Skipped | Requires email infrastructure. In v1, admins reset passwords directly. |
| OAuth2 client credentials flow | Future | For service-to-service auth. API keys cover this use case for now. |
| OpenID Connect (OIDC) discovery | Future | The `/.well-known/openid-configuration` endpoint. Good for federation. |

---

## 11. Data Model Summary

```
┌─────────────┐       ┌──────────────┐       ┌───────────────┐
│   users      │──────▶│   sessions   │       │  api_keys     │
│              │       │              │       │               │
│ id           │       │ id           │       │ id            │
│ email        │       │ user_id      │       │ user_id       │
│ name         │       │ ip_address   │       │ name          │
│ password_hash│       │ user_agent   │       │ key_hash      │
│ mfa_enabled  │       │ created_at   │       │ key_prefix    │
│ mfa_secret   │       │ last_active  │       │ scopes        │
│ created_at   │       │ expires_at   │       │ created_at    │
│ updated_at   │       │ revoked_at   │       │ last_used_at  │
└──────┬───────┘       └──────────────┘       │ expires_at    │
       │                                       │ revoked_at    │
       │       ┌──────────────────┐            └───────────────┘
       └──────▶│  refresh_tokens  │
       │       │                  │
       │       │ id               │
       │       │ user_id          │
       │       │ family_id        │
       │       │ token_hash       │
       │       │ created_at       │
       │       │ expires_at       │
       │       │ consumed_at      │
       │       │ revoked_at       │
       │       └──────────────────┘
       │
       │       ┌──────────────────┐
       └──────▶│  recovery_codes  │
       │       │                  │
       │       │ id               │
       │       │ user_id          │
       │       │ code_hash        │
       │       │ used_at          │
       │       └──────────────────┘
       │
       │       ┌──────────────────┐
       └──────▶│  auth_audit_log  │
               │                  │
               │ id               │
               │ timestamp        │
               │ event_type       │
               │ user_id          │
               │ result           │
               │ ip_address       │
               │ user_agent       │
               │ metadata (JSONB) │
               └──────────────────┘
```

The `auth_audit_log` is append-only. No UPDATE, no DELETE. Same
immutability principle as the payment engine's ledger and the Zanzibar
changelog.

---

Previous: [02a — Zanzibar Engine](./02a-zanzibar-engine.md) | Next: [02c — Frontend Architecture](./02c-frontend.md)
