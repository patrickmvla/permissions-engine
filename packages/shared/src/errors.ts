export class AppError extends Error {
	readonly type: string;
	readonly httpStatus: number;
	readonly details?: Record<string, unknown>;

	constructor(
		message: string,
		type: string,
		httpStatus: number,
		details?: Record<string, unknown>,
	) {
		super(message);
		this.name = this.constructor.name;
		this.type = type;
		this.httpStatus = httpStatus;
		this.details = details;
	}

	toJSON() {
		return {
			error: {
				type: this.type,
				message: this.message,
				...(this.details && { details: this.details }),
			},
		};
	}
}

export class TupleNotFoundError extends AppError {
	constructor(message = "Tuple not found", details?: Record<string, unknown>) {
		super(message, "TUPLE_NOT_FOUND", 404, details);
	}
}

export class SchemaValidationError extends AppError {
	constructor(
		message = "Schema validation failed",
		details?: Record<string, unknown>,
	) {
		super(message, "SCHEMA_VALIDATION", 400, details);
	}
}

export class InvalidTupleError extends AppError {
	constructor(message = "Invalid tuple", details?: Record<string, unknown>) {
		super(message, "INVALID_TUPLE", 400, details);
	}
}

export class CycleDetectedError extends AppError {
	constructor(
		message = "Cycle detected in graph",
		details?: Record<string, unknown>,
	) {
		super(message, "CYCLE_DETECTED", 409, details);
	}
}

export class SchemaConflictError extends AppError {
	constructor(message = "Schema conflict", details?: Record<string, unknown>) {
		super(message, "SCHEMA_CONFLICT", 409, details);
	}
}

export class InvalidCredentialsError extends AppError {
	constructor(
		message = "Invalid credentials",
		details?: Record<string, unknown>,
	) {
		super(message, "INVALID_CREDENTIALS", 401, details);
	}
}

export class SessionExpiredError extends AppError {
	constructor(message = "Session expired", details?: Record<string, unknown>) {
		super(message, "SESSION_EXPIRED", 401, details);
	}
}

export class TokenExpiredError extends AppError {
	constructor(message = "Token expired", details?: Record<string, unknown>) {
		super(message, "TOKEN_EXPIRED", 401, details);
	}
}

export class InsufficientPermissionError extends AppError {
	constructor(
		message = "Insufficient permission",
		details?: Record<string, unknown>,
	) {
		super(message, "INSUFFICIENT_PERMISSION", 403, details);
	}
}

export class AccountLockedError extends AppError {
	constructor(
		message = "Account locked due to too many failed attempts",
		details?: Record<string, unknown>,
	) {
		super(message, "ACCOUNT_LOCKED", 429, details);
	}
}

export class MFARequiredError extends AppError {
	constructor(
		message = "MFA verification required",
		details?: Record<string, unknown>,
	) {
		super(message, "MFA_REQUIRED", 403, details);
	}
}

export class InvalidMFACodeError extends AppError {
	constructor(message = "Invalid MFA code", details?: Record<string, unknown>) {
		super(message, "INVALID_MFA_CODE", 401, details);
	}
}

export class APIKeyRevokedError extends AppError {
	constructor(
		message = "API key has been revoked",
		details?: Record<string, unknown>,
	) {
		super(message, "API_KEY_REVOKED", 401, details);
	}
}

export class ValidationError extends AppError {
	constructor(message = "Validation error", details?: Record<string, unknown>) {
		super(message, "VALIDATION_ERROR", 400, details);
	}
}

export class GraphCorruptionError extends AppError {
	constructor(
		message = "Graph corruption detected",
		details?: Record<string, unknown>,
	) {
		super(message, "GRAPH_CORRUPTION", 500, details);
	}
}

export class AuditWriteFailureError extends AppError {
	constructor(
		message = "Failed to write audit log",
		details?: Record<string, unknown>,
	) {
		super(message, "AUDIT_WRITE_FAILURE", 500, details);
	}
}
