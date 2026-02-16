# permissions-engine

A Zanzibar-inspired permissions engine — monorepo powered by [Bun workspaces](https://bun.sh/docs/install/workspaces).

## Structure

```
packages/
  shared/     → @permissions-engine/shared     (Layer 1: utilities, DB, crypto)
  engine/     → @permissions-engine/engine     (Layer 2: Zanzibar check/expand/list)
  auth/       → @permissions-engine/auth       (Layer 2: users, sessions, JWT, MFA)
  api/        → @permissions-engine/api        (Layer 3: Hono HTTP routes + middleware)
  dashboard/  → @permissions-engine/dashboard  (Layer 4: React UI)
  tests/      → @permissions-engine/tests      (cross-package test suites)
```

## Getting started

```bash
bun install
```

Dependencies are hoisted to the root `node_modules`. Shared versions are managed via [catalogs](https://bun.sh/docs/install/catalogs) in the root `package.json` — workspace packages reference them with `catalog:` instead of hardcoding versions.

## Running a package script

```bash
# Run a script in a specific package
bun run --filter @permissions-engine/api dev

# Run tests across all packages
bun run --filter '*' test
```

## Workspace dependencies

Packages reference each other with `workspace:*`:

```json
{
  "dependencies": {
    "@permissions-engine/shared": "workspace:*"
  }
}
```

See [docs/02-architecture.md](./docs/02-architecture.md) for the full dependency graph and architectural details.
