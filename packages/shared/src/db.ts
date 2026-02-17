import { sql as bunSql, SQL } from "bun";
import { getEnv } from "./config.ts";

let _defaultDb: SQL | undefined;

/**
 * Returns the default database connection, lazily initialized on first call.
 * Uses DATABASE_URL from the validated environment.
 */
export function getDatabase(): SQL {
	if (!_defaultDb) {
		const env = getEnv();
		_defaultDb = createDatabase(env.DATABASE_URL);
	}
	return _defaultDb;
}

/**
 * Creates a new database connection pool.
 * Use this for test isolation — each test suite gets its own connection.
 */
export function createDatabase(url: string): SQL {
	return new SQL({
		url,
		max: 20,
		idleTimeout: 30,
	});
}

/** Close the default connection — for graceful shutdown or test cleanup. */
export async function closeDatabase(): Promise<void> {
	if (_defaultDb) {
		await _defaultDb.close();
		_defaultDb = undefined;
	}
}

export { bunSql as sql };
