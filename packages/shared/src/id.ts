import { ulid } from "ulidx";

const ID_PREFIXES = {
	usr: "usr",
	ses: "ses",
	key: "key",
	ref: "ref",
	tup: "tup",
	chg: "chg",
	sch: "sch",
	rec: "rec",
	fla: "fla",
	aud: "aud",
	tok: "tok",
	fam: "fam",
	mfa: "mfa",
	bch: "bch",
} as const;

export type IdPrefix = keyof typeof ID_PREFIXES;

export type PrefixedId<P extends IdPrefix> = `${P}_${string}`;

export function generateId<P extends IdPrefix>(prefix: P): PrefixedId<P> {
	return `${prefix}_${ulid()}` as PrefixedId<P>;
}

export function parseIdPrefix(id: string): IdPrefix | null {
	const underscoreIndex = id.indexOf("_");
	if (underscoreIndex === -1) return null;
	const prefix = id.slice(0, underscoreIndex);
	if (prefix in ID_PREFIXES) return prefix as IdPrefix;
	return null;
}

// Typed helpers per entity
export const generateUserId = () => generateId("usr");
export const generateSessionId = () => generateId("ses");
export const generateApiKeyId = () => generateId("key");
export const generateRefreshTokenId = () => generateId("ref");
export const generateTupleId = () => generateId("tup");
export const generateChangeId = () => generateId("chg");
export const generateSchemaId = () => generateId("sch");
export const generateRecoveryCodeId = () => generateId("rec");
export const generateFlagId = () => generateId("fla");
export const generateAuditId = () => generateId("aud");
export const generateTokenId = () => generateId("tok");
export const generateFamilyId = () => generateId("fam");
export const generateMfaId = () => generateId("mfa");
export const generateBatchId = () => generateId("bch");
