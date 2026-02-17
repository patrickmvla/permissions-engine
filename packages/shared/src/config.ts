import { z } from "zod";

const envSchema = z.object({
	DATABASE_URL: z.string().url(),
	JWT_PRIVATE_KEY: z.string().min(1),
	JWT_PUBLIC_KEY: z.string().min(1),
	MFA_ENCRYPTION_KEY: z
		.string()
		.min(1)
		.describe("Base64-encoded 256-bit key for AES-256-GCM"),
	NODE_ENV: z
		.enum(["development", "production", "test"])
		.default("development"),
	LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export type Env = z.infer<typeof envSchema>;

let _env: Env | undefined;

export function getEnv(): Env {
	if (!_env) {
		const result = envSchema.safeParse(process.env);
		if (!result.success) {
			const formatted = result.error.issues
				.map((i) => `  ${i.path.join(".")}: ${i.message}`)
				.join("\n");
			throw new Error(`Invalid environment variables:\n${formatted}`);
		}
		_env = result.data;
	}
	return _env;
}

/** Reset cached env — for testing only */
export function _resetEnv(): void {
	_env = undefined;
}

export const ARGON2_CONFIG = Object.freeze({
	algorithm: "argon2id" as const,
	memoryCost: 65536, // 64 MiB
	timeCost: 3,
});

export const SESSION_TTL = Object.freeze({
	/** Absolute session lifetime in seconds (24h) */
	absolute: 86_400,
	/** Idle timeout in seconds (1h) */
	idle: 3_600,
});

export const TOKEN_EXPIRY = Object.freeze({
	/** Access token lifetime in seconds (15 min) */
	access: 900,
	/** Refresh token lifetime in seconds (7 days) */
	refresh: 604_800,
});

export const TOTP_CONFIG = Object.freeze({
	/** Number of digits in the TOTP code */
	digits: 6,
	/** Time step in seconds */
	period: 30,
	/** Hash algorithm */
	algorithm: "SHA-1" as const,
	/** Number of recovery codes to generate */
	recoveryCodes: 8,
	/** Length of each recovery code */
	recoveryCodeLength: 8,
	/** Window of periods to check (before and after current) */
	window: 1,
});

export const BRUTE_FORCE = Object.freeze({
	/** Max failed login attempts before lockout */
	maxAttempts: 5,
	/** Lockout duration in seconds (15 min) */
	lockoutDuration: 900,
	/** Window for counting attempts in seconds (15 min) */
	attemptWindow: 900,
});

export const GRAPH = Object.freeze({
	/** Maximum depth for recursive graph traversal */
	maxDepth: 25,
	/** Maximum number of tuples returned in a single query */
	maxPageSize: 1000,
	/** Default page size */
	defaultPageSize: 100,
});

export const API_KEY_PREFIXES = Object.freeze({
	/** Live/production API keys */
	live: "pe_live_" as const,
	/** Test/sandbox API keys */
	test: "pe_test_" as const,
});
