import { z } from "zod";
import type { IdPrefix, PrefixedId } from "./id.ts";

// ---------------------------------------------------------------------------
// ULID validation (Crockford base32: 0-9 A-H J-K M-N P-T V-Z)
// ---------------------------------------------------------------------------

const ULID_REGEX = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function prefixedIdSchema<P extends IdPrefix>(prefix: P) {
	return z.string().refine(
		(val): val is PrefixedId<P> => {
			if (!val.startsWith(`${prefix}_`)) return false;
			return ULID_REGEX.test(val.slice(prefix.length + 1));
		},
		{ message: `Invalid ${prefix}-prefixed ID` },
	);
}

export const UserIdSchema = prefixedIdSchema("usr");
export const SessionIdSchema = prefixedIdSchema("ses");
export const ApiKeyIdSchema = prefixedIdSchema("key");
export const RefreshTokenIdSchema = prefixedIdSchema("ref");
export const TupleIdSchema = prefixedIdSchema("tup");
export const ChangeIdSchema = prefixedIdSchema("chg");
export const SchemaIdSchema = prefixedIdSchema("sch");
export const RecoveryCodeIdSchema = prefixedIdSchema("rec");
export const FlagIdSchema = prefixedIdSchema("fla");
export const AuditIdSchema = prefixedIdSchema("aud");
export const TokenIdSchema = prefixedIdSchema("tok");
export const FamilyIdSchema = prefixedIdSchema("fam");
export const MfaIdSchema = prefixedIdSchema("mfa");
export const BatchIdSchema = prefixedIdSchema("bch");

// ---------------------------------------------------------------------------
// Common schemas
// ---------------------------------------------------------------------------

export const ErrorResponseSchema = z.object({
	error: z.object({
		type: z.string(),
		message: z.string(),
		details: z.record(z.string(), z.unknown()).optional(),
	}),
});

export const PaginationSchema = z.object({
	cursor: z.string().optional(),
	limit: z.number().int().min(1).max(1000).default(100),
});

export const ConsistencyTokenSchema = z.object({
	token: z.string().min(1),
});

export const ActorSchema = z.object({
	type: z.enum(["user", "api_key", "system"]),
	id: z.string().min(1),
});

export const ISO8601Schema = z
	.string()
	.regex(
		/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/,
		"Invalid ISO 8601 datetime",
	);

export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;
export type Pagination = z.infer<typeof PaginationSchema>;
export type ConsistencyToken = z.infer<typeof ConsistencyTokenSchema>;
export type Actor = z.infer<typeof ActorSchema>;

// ---------------------------------------------------------------------------
// Paginated response factory
// ---------------------------------------------------------------------------

export function PaginatedResponseSchema<T extends z.ZodTypeAny>(itemSchema: T) {
	return z.object({
		data: z.array(itemSchema),
		pagination: z.object({
			nextCursor: z.string().nullable(),
			hasMore: z.boolean(),
		}),
	});
}
