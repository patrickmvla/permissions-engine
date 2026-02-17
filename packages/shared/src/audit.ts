import type { SQL } from "bun";
import { getDatabase } from "./db.ts";
import { AuditWriteFailureError } from "./errors.ts";
import { generateAuditId, generateChangeId } from "./id.ts";

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

export const AUDIT_EVENT_TYPES = [
	"user.created",
	"user.updated",
	"user.deleted",
	"session.created",
	"session.revoked",
	"login.success",
	"login.failure",
	"logout",
	"password.changed",
	"password.reset_requested",
	"password.reset_completed",
	"mfa.enabled",
	"mfa.disabled",
	"mfa.verified",
	"api_key.created",
	"api_key.revoked",
	"tuple.created",
	"tuple.deleted",
	"schema.created",
	"schema.updated",
	"permission.checked",
	"token.refreshed",
] as const;

export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

// ---------------------------------------------------------------------------
// Core audit writer
// ---------------------------------------------------------------------------

export interface AuditEntry {
	actorType: "user" | "api_key" | "system";
	actorId: string;
	eventType: AuditEventType;
	resourceType?: string;
	resourceId?: string;
	metadata?: Record<string, unknown>;
	ipAddress?: string;
	userAgent?: string;
}

export async function writeAuditLog(
	entry: AuditEntry,
	db: SQL = getDatabase(),
): Promise<string> {
	const id = generateAuditId();
	try {
		await db`
			INSERT INTO audit_logs (id, actor_type, actor_id, event_type, resource_type, resource_id, metadata, ip_address, user_agent, created_at)
			VALUES (
				${id},
				${entry.actorType},
				${entry.actorId},
				${entry.eventType},
				${entry.resourceType ?? null},
				${entry.resourceId ?? null},
				${entry.metadata ? JSON.stringify(entry.metadata) : null},
				${entry.ipAddress ?? null},
				${entry.userAgent ?? null},
				NOW()
			)
		`;
		return id;
	} catch (error) {
		throw new AuditWriteFailureError("Failed to write audit log", {
			originalError: error instanceof Error ? error.message : String(error),
			eventType: entry.eventType,
		});
	}
}

// ---------------------------------------------------------------------------
// Convenience: auth events
// ---------------------------------------------------------------------------

export interface AuthEventOptions {
	userId: string;
	eventType: AuditEventType;
	ipAddress?: string;
	userAgent?: string;
	metadata?: Record<string, unknown>;
}

export async function recordAuthEvent(
	opts: AuthEventOptions,
	db?: SQL,
): Promise<string> {
	return writeAuditLog(
		{
			actorType: "user",
			actorId: opts.userId,
			eventType: opts.eventType,
			resourceType: "user",
			resourceId: opts.userId,
			metadata: opts.metadata,
			ipAddress: opts.ipAddress,
			userAgent: opts.userAgent,
		},
		db,
	);
}

// ---------------------------------------------------------------------------
// Convenience: tuple changelog
// ---------------------------------------------------------------------------

export interface TupleChangeEntry {
	actorType: "user" | "api_key" | "system";
	actorId: string;
	operation: "create" | "delete";
	tupleId: string;
	objectType: string;
	objectId: string;
	relation: string;
	subjectType: string;
	subjectId: string;
	subjectRelation?: string;
}

export async function recordTupleChange(
	entry: TupleChangeEntry,
	db: SQL = getDatabase(),
): Promise<string> {
	const id = generateChangeId();
	try {
		await db`
			INSERT INTO tuple_changelog (id, actor_type, actor_id, operation, tuple_id, object_type, object_id, relation, subject_type, subject_id, subject_relation, created_at)
			VALUES (
				${id},
				${entry.actorType},
				${entry.actorId},
				${entry.operation},
				${entry.tupleId},
				${entry.objectType},
				${entry.objectId},
				${entry.relation},
				${entry.subjectType},
				${entry.subjectId},
				${entry.subjectRelation ?? null},
				NOW()
			)
		`;
		return id;
	} catch (error) {
		throw new AuditWriteFailureError("Failed to write tuple changelog", {
			originalError: error instanceof Error ? error.message : String(error),
			tupleId: entry.tupleId,
			operation: entry.operation,
		});
	}
}
