# Public API read implementation

The gateway exposes six GET routes under `/hidro/api`. The health check, map and table arrays, plant detail, GIS-enriched detail, and observation array retain their client formats. Internal database, scheduler, and seed actions remain available to local broker callers. The Vilnius cron runs every 25 minutes, and `seed.run` waits for its writes. Plant creation retains the supplied name for GIS fallback.

## Limits and compatibility

- Both detail endpoints use positive decimal int32 plant IDs. Invalid IDs return `400` and missing plants return `404`.
- Map and table accept `page` and `pageSize` for local pagination. The table retains its fixed Vilnius today, week, and month windows and selects the latest basins by highest observation ID. It retains the existing table scope and count types.
- Map and observation queries require an increasing half-open ISO time range of up to 31 elapsed days. Observation reads accept JSON or bracket-encoded query objects, `time` and `-time` sort as a string or one-element array, and optional plant equality filtering. An explicit observation page defaults to 10 rows and allows up to 1,000 per page. Unpaged arrays are complete within their bounds.
- Results allow 1,000 plants, 300,000 observations for the map or an unfiltered observation read, and 10,000 observations for one plant. Unpaged reads ask PostgreSQL for one additional row and return `422` on overflow. Map and observation JSON streams start after the row checks. The sizing calculation is in `README.md`.
- The gateway admits two concurrent data reads and returns `503` immediately at capacity. The response deadline is 25 seconds. PostgreSQL cancels public read statements after four seconds, and the adapter allows three seconds to acquire a connection. GIS requests abort after three seconds and allow 2 MiB of decoded data and 1,000 features. GIS fallback uses the stored name where available.
- HTTP errors contain a status and a safe message. GET request bodies are rejected. POST, PUT, PATCH, DELETE, OPTIONS, and HEAD do not call the public read actions.

## Verification

- `YARN_IGNORE_ENGINES=1 yarn build` and `YARN_IGNORE_ENGINES=1 yarn lint` passed.
- `env -u HYDRO_TEST_PG_PORT YARN_IGNORE_ENGINES=1 yarn test` passed 72 tests. The five PostgreSQL tests were skipped as expected.
- `HYDRO_TEST_PG_PORT=<loopback-port> YARN_IGNORE_ENGINES=1 yarn test` passed all 77 tests against a temporary `postgres:17-alpine` container with a task-specific name and dynamically assigned loopback port. The container was removed afterward. The tests verified timestamp boundaries with a non-Vilnius database session, table aggregation, latest-ID ordering, SQL cancellation and pool recovery, stored-name fallback, and a complete 288,000-observation map response.
- `git diff --check` passed.

The local runtime was Node 24.22.2 and Yarn 1.22.22. The project targets Node 18. Tests stubbed GIS and ingestion fetches. Knex emitted its existing `createTableIfNotExists` advisory while applying the original migration to the disposable database.

## Changed files

| Files | Behavior |
| --- | --- |
| `services/api.service.ts` | Explicit aliases, HTTP errors, concurrency and response handling |
| `services/events.service.ts`, `services/hydroPowerPlants.service.ts`, `services/seed.service.ts`, `mixins/database.mixin.ts` | Bounded reads, plant names, and internal broker actions |
| `api/read-params.ts`, `api/read-database.ts`, `api/read-gis.ts`, `api/read-response.ts` | Validation, SQL, GIS bounds, and JSON streaming |
| `database/migrations/20261204000000_index_public_reads.js` | Observation indexes for range and latest-ID queries |
| `package.json`, `jest.config.js`, `test/public-api.test.ts`, `test/postgres.test.ts` | Local test command and synthetic coverage |
| `README.md`, `RESULT.md` | API contracts, sizing, and verification |
