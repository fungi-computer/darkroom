/** SQL owned here; execution order and conditions stay with the caller. */
export const mediaOperationOwnerSchema = {
  createHubMediaOperation: `CREATE TABLE hub_media_operation (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    operation_id TEXT NOT NULL UNIQUE,
    request_id TEXT NOT NULL UNIQUE,
    actor_user_id TEXT NOT NULL,
    team_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    input TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('admitted','estimating','generating','writing','charging','written','succeeded','interrupted')),
    lease_id TEXT,
    lease_expires_at INTEGER,
    estimated_cost_milliunits INTEGER,
    image TEXT,
    output TEXT,
    write_receipt TEXT,
    local_refusal TEXT,
    result TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    background INTEGER NOT NULL DEFAULT 0,
    dispatched_at INTEGER
  ) STRICT`,
  createHubMediaSpentFailure:
    "CREATE TABLE hub_media_spent_failure (singleton INTEGER PRIMARY KEY CHECK(singleton=1),code TEXT NOT NULL CHECK(code='output_format_mismatch')) STRICT",
  createHubMediaProviderFailure:
    "CREATE TABLE hub_media_provider_failure (singleton INTEGER PRIMARY KEY CHECK(singleton=1),failure_json TEXT NOT NULL) STRICT",
  alterHubMediaOperation:
    "ALTER TABLE hub_media_operation ADD COLUMN local_refusal TEXT",
  createHubMediaPrepared:
    "CREATE TABLE IF NOT EXISTS hub_media_prepared (singleton INTEGER PRIMARY KEY CHECK(singleton=1), settings TEXT NOT NULL) STRICT",
};
