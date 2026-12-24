-- agboss:safety stop-required
-- agboss:min-reader 4
-- The durable queue of root executions (agbossjs/agboss#1614, ADR-0045): every root `app.enqueue` accepted — claimed by one
-- worker, kept `Cancelled` with no payload when withdrawn under a business key, tombstoned by an erasure. A new table and
-- its indexes. A 0.1.3 instance beside it would not be correct — its erasure does not reach the table and reports that it is
-- done, its snapshot sweep does not see the queued roots — so the instances are stopped. Every statement is IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS agboss_root_execution_queue (
    tenant_id text NOT NULL COLLATE "C",
    execution_id text NOT NULL COLLATE "C",
    thread_id text NOT NULL COLLATE "C",
    owner_id text,
    workflow text NOT NULL,
    start_name text NOT NULL,
    status text NOT NULL,
    -- JSON, or AEAD ciphertext under `piiSecret`; NULL once an erasure or a withdrawal under a business key took it
    payload text,
    tenant_weight integer NOT NULL,
    queued_at timestamp with time zone NOT NULL,
    instance_id text,
    claimed_at timestamp with time zone,
    ended_at timestamp with time zone,
    -- the build that queued it (agbossjs/agboss#1465): a worker claims it only when its own build may start it
    build_id text,
    snapshot_hash text,
    build_sequence integer,
    idempotency_key_digest text,
    fingerprint text,
    idempotency_expires_at timestamp with time zone,
    -- reserved for `@Schedule` slot uniqueness (agbossjs/agboss#1615)
    schedule_slot_key text,
    target_build_id text,
    target_profile text,
    experiment_id text,
    variant_id text,
    is_shadow_dry_run boolean,
    erased boolean DEFAULT false NOT NULL,
    -- the id of the compression codec of the payload (agbossjs/agboss#1689), in the clear: a claim reads it without decoding
    payload_codec text,
    CONSTRAINT agboss_root_execution_queue_pkey PRIMARY KEY (tenant_id, execution_id)
);
-- a business key is unique per tenant, decided by the unique index when two instances queue it at once
CREATE UNIQUE INDEX IF NOT EXISTS agboss_root_execution_queue_key ON agboss_root_execution_queue (tenant_id, idempotency_key_digest) WHERE (idempotency_key_digest IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS agboss_root_execution_queue_slot ON agboss_root_execution_queue (schedule_slot_key) WHERE (schedule_slot_key IS NOT NULL);
-- the claim: the longest-waiting queued row (partial: only the rows a claim reads), and the running rows a sweep pages
CREATE INDEX IF NOT EXISTS agboss_root_execution_queue_claims ON agboss_root_execution_queue (queued_at, execution_id COLLATE "C") WHERE (status = 'queued');
CREATE INDEX IF NOT EXISTS agboss_root_execution_queue_running ON agboss_root_execution_queue (tenant_id, execution_id) WHERE (status = 'running');
CREATE INDEX IF NOT EXISTS agboss_root_execution_queue_thread ON agboss_root_execution_queue (tenant_id, thread_id, status);
CREATE INDEX IF NOT EXISTS agboss_root_execution_queue_ended ON agboss_root_execution_queue (ended_at) WHERE (ended_at IS NOT NULL);
