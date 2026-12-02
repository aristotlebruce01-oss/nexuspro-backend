# NexusPro backend fixes

## Database connection/concurrency fix retained
- `server/pgStore.ts`: Neon pool resilience, idle pool error logging, and sequential `readDbSnapshot()` queries from the previous database fix are retained.

## Duplicate request / referral fixes
- `server.ts`: staff account IDs now use `crypto.randomUUID()`; startup backfills referral codes for existing Admin and Sub-Admin accounts that do not have one; `/api/football-news` uses a single in-flight upstream refresh so concurrent requests share one BBC RSS fetch.
- `server/store.ts`: referral codes use cryptographically strong random generation and collision checks, with no timestamp-based fallback that could duplicate an existing code.

## API compatibility
- No API route paths, request/response shapes, authentication rules, or existing business rules were intentionally changed.
