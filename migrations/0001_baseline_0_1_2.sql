-- The 0.1.1 baseline schema (agbossjs/agboss#1321c): migrations 0001-0035 of 0.1.0 squashed into one
-- file, the shape they ended in. 0.1.0 has no users and no 0.1.0 database is migrated: this file
-- creates the whole schema on an empty one. Each store train that changes a table adds the next
-- numbered file (0002, 0003, ...), numbered when the train is cut; none is reserved ahead.
-- Every statement is IF NOT EXISTS, so it is written to rerun. Run once no instance of an earlier
-- version runs (ADR-0034).

CREATE TABLE IF NOT EXISTS agboss_a2a_direct_messages (
    endpoint text NOT NULL,
    tenant_id text NOT NULL,
    owner_id text NOT NULL,
    message_id text NOT NULL,
    request_hash text NOT NULL,
    skill text NOT NULL,
    context_id text NOT NULL,
    state text NOT NULL,
    attempt_id text NOT NULL COLLATE pg_catalog."C",
    calls_model boolean NOT NULL,
    created_at timestamp with time zone NOT NULL,
    started_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    caller_peer text,
    mesh_body_hash text,
    reply jsonb,
    completed_at timestamp with time zone,
    CONSTRAINT agboss_a2a_direct_messages_reply_check CHECK ((((reply IS NULL) = (completed_at IS NULL)) AND ((state = 'completed'::text) = (reply IS NOT NULL)))),
    CONSTRAINT agboss_a2a_direct_messages_state_check CHECK ((state = ANY (ARRAY['in-flight'::text, 'completed'::text]))),
    CONSTRAINT agboss_a2a_direct_messages_pkey PRIMARY KEY (tenant_id, owner_id, message_id)
);
CREATE INDEX IF NOT EXISTS agboss_a2a_direct_messages_by_endpoint ON agboss_a2a_direct_messages (endpoint, completed_at);
CREATE INDEX IF NOT EXISTS agboss_a2a_direct_messages_in_flight ON agboss_a2a_direct_messages (expires_at) WHERE (state = 'in-flight'::text);

CREATE TABLE IF NOT EXISTS agboss_a2a_messages (
    endpoint text NOT NULL,
    tenant_id text NOT NULL,
    owner_id text NOT NULL,
    message_id text NOT NULL,
    request_hash text NOT NULL,
    task_id text NOT NULL COLLATE pg_catalog."C",
    saved_at timestamp with time zone NOT NULL,
    reply jsonb,
    CONSTRAINT agboss_a2a_messages_pkey PRIMARY KEY (tenant_id, owner_id, message_id)
);
CREATE INDEX IF NOT EXISTS agboss_a2a_messages_by_task ON agboss_a2a_messages (tenant_id, task_id);
CREATE INDEX IF NOT EXISTS agboss_a2a_messages_by_endpoint ON agboss_a2a_messages (endpoint, task_id, saved_at);

CREATE TABLE IF NOT EXISTS agboss_a2a_tasks (
    endpoint text NOT NULL,
    tenant_id text NOT NULL,
    task_id text NOT NULL COLLATE pg_catalog."C",
    owner_id text NOT NULL,
    context_id text NOT NULL,
    skill text NOT NULL,
    state text NOT NULL,
    status jsonb NOT NULL,
    version integer NOT NULL,
    accepted_at timestamp with time zone NOT NULL,
    status_at timestamp with time zone NOT NULL,
    caller_peer text,
    mesh_body_hash text,
    CONSTRAINT agboss_a2a_tasks_pkey PRIMARY KEY (tenant_id, task_id)
);
CREATE INDEX IF NOT EXISTS agboss_a2a_tasks_by_owner ON agboss_a2a_tasks (tenant_id, owner_id, status_at DESC, task_id DESC);
CREATE INDEX IF NOT EXISTS agboss_a2a_tasks_by_endpoint ON agboss_a2a_tasks (endpoint, state, status_at);

CREATE TABLE IF NOT EXISTS agboss_child_execution_queue (
    tenant_id text NOT NULL,
    execution_id text NOT NULL,
    root_execution_id text NOT NULL,
    parent_execution_id text NOT NULL,
    root_workflow text NOT NULL,
    workflow text NOT NULL,
    depth integer NOT NULL,
    status text NOT NULL,
    run text NOT NULL,
    queued_at timestamp with time zone NOT NULL,
    instance_id text,
    claimed_at timestamp with time zone,
    ended_at timestamp with time zone,
    failure text,
    placement text,
    exclude_instance_id text,
    -- the build a queued child belongs to (agbossjs/agboss#1465): a worker claims it only when its own build can continue it
    build_id text,
    snapshot_hash text,
    build_sequence integer,
    entry_key text,
    CONSTRAINT agboss_child_execution_queue_pkey PRIMARY KEY (tenant_id, execution_id)
);
CREATE INDEX IF NOT EXISTS agboss_child_execution_queue_by_root ON agboss_child_execution_queue (tenant_id, root_execution_id);
CREATE INDEX IF NOT EXISTS agboss_child_execution_queue_claims ON agboss_child_execution_queue (status, depth DESC, queued_at);

-- The snapshot and build store (agbossjs/agboss#1465, ADR-0043; it subsumes 0.1.1's agboss_config_versions):
-- a resume snapshot once per (application, hash); the builds with their rank (monotonic per application,
-- a rollback's activate moves it to MAX + 1) and each workflow's (version, configHash), where drift is read;
-- one liveness row per instance; and the build each root execution started under and was last taken by.
-- Hashes are compared byte-wise (COLLATE "C"). Ranks are assigned under a per-application advisory lock.
CREATE TABLE IF NOT EXISTS agboss_snapshots (
    application_name text NOT NULL COLLATE "C",
    snapshot_hash text NOT NULL COLLATE "C",
    snapshot_format_version integer NOT NULL,
    payload_json text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT agboss_snapshots_pkey PRIMARY KEY (application_name, snapshot_hash)
);

CREATE TABLE IF NOT EXISTS agboss_builds (
    application_name text NOT NULL COLLATE "C",
    build_id text NOT NULL COLLATE "C",
    snapshot_hash text NOT NULL COLLATE "C",
    build_sequence integer NOT NULL,
    snapshot_format_version integer NOT NULL,
    registered_at timestamp with time zone NOT NULL,
    workflow_configs jsonb NOT NULL,
    CONSTRAINT agboss_builds_pkey PRIMARY KEY (application_name, build_id),
    CONSTRAINT agboss_builds_sequence_key UNIQUE (application_name, build_sequence),
    CONSTRAINT agboss_builds_sequence_check CHECK ((build_sequence >= 1))
);

CREATE TABLE IF NOT EXISTS agboss_build_instances (
    application_name text NOT NULL COLLATE "C",
    instance_id text NOT NULL COLLATE "C",
    build_id text NOT NULL COLLATE "C",
    snapshot_hash text NOT NULL COLLATE "C",
    beat_at bigint NOT NULL,
    CONSTRAINT agboss_build_instances_pkey PRIMARY KEY (application_name, instance_id)
);
CREATE INDEX IF NOT EXISTS agboss_build_instances_by_beat ON agboss_build_instances (application_name, beat_at);

CREATE TABLE IF NOT EXISTS agboss_execution_builds (
    tenant_id text NOT NULL COLLATE "C",
    root_execution_id text NOT NULL COLLATE "C",
    application_name text NOT NULL COLLATE "C",
    started_build_id text NOT NULL,
    started_snapshot_hash text NOT NULL,
    started_build_sequence integer NOT NULL,
    latest_build_id text NOT NULL,
    latest_snapshot_hash text NOT NULL COLLATE "C",
    latest_build_sequence integer NOT NULL,
    unattested_reason text,
    CONSTRAINT agboss_execution_builds_pkey PRIMARY KEY (tenant_id, root_execution_id)
);
CREATE INDEX IF NOT EXISTS agboss_execution_builds_latest ON agboss_execution_builds (application_name, latest_snapshot_hash, latest_build_sequence);

CREATE TABLE IF NOT EXISTS agboss_cost_counters (
    budget text NOT NULL,
    scope text NOT NULL,
    scope_key text NOT NULL,
    period text NOT NULL,
    spent_usd double precision NOT NULL,
    tokens bigint DEFAULT 0 NOT NULL,
    CONSTRAINT agboss_cost_counters_pkey PRIMARY KEY (budget, scope, scope_key, period)
);

CREATE TABLE IF NOT EXISTS agboss_cost_entries (
    ledger_id text NOT NULL,
    made_at timestamp with time zone NOT NULL,
    CONSTRAINT agboss_cost_entries_pkey PRIMARY KEY (ledger_id)
);
CREATE INDEX IF NOT EXISTS agboss_cost_entries_made_at ON agboss_cost_entries (made_at);
COMMENT ON TABLE agboss_cost_entries IS 'agbossjs/agboss#727, #771: one row per ledger entry (a tallied spend), by the ledgerId of the pass that made it, dated by its madeAt; pruned under agboss_cost_entries_pruned — a save of an entry made before the mark that is not held is refused';

CREATE TABLE IF NOT EXISTS agboss_cost_entries_pruned (
    id boolean DEFAULT true NOT NULL,
    pruned_before timestamp with time zone NOT NULL,
    CONSTRAINT agboss_cost_entries_pruned_id_check CHECK (id),
    CONSTRAINT agboss_cost_entries_pruned_pkey PRIMARY KEY (id)
);

CREATE TABLE IF NOT EXISTS agboss_cost_max_spend (
    budget text NOT NULL,
    scope text NOT NULL,
    scope_key text NOT NULL,
    max_spend_usd double precision,
    max_tokens bigint,
    CONSTRAINT agboss_cost_max_spend_pkey PRIMARY KEY (budget, scope, scope_key)
);

-- The kept root executions (agbossjs/agboss#1030, #865). The record is the jsonb; the columns beside it
-- are what the history is found, ordered and paged by. The order is (started_ms, tenant_id, execution_id)
-- byte-wise (COLLATE "C", UTF-8 byte order as the core's keyset), never an OFFSET. feedback_count and
-- anomaly_count mirror the record's arrays (the filters, and the compaction's check, read them);
-- payload_compacted mirrors the record's flag. started_ms never changes after the first save.
CREATE TABLE IF NOT EXISTS agboss_execution_history (
    tenant_id text NOT NULL COLLATE "C",
    execution_id text NOT NULL COLLATE "C",
    thread_id text NOT NULL,
    started_at timestamp with time zone NOT NULL,
    started_ms bigint NOT NULL,
    ended_at timestamp with time zone,
    workflow text NOT NULL,
    route text NOT NULL,
    status text NOT NULL,
    feedback_count integer DEFAULT 0 NOT NULL,
    anomaly_count integer DEFAULT 0 NOT NULL,
    payload_compacted boolean DEFAULT false NOT NULL,
    record jsonb NOT NULL,
    -- the raw actor ids the row names (agbossjs/agboss#1471, decision 118), written with the row; GIN-indexed
    actor_ids text[] DEFAULT '{}' NOT NULL,
    CONSTRAINT agboss_execution_history_pkey PRIMARY KEY (tenant_id, execution_id),
    CONSTRAINT agboss_execution_history_counts_check CHECK ((feedback_count >= 0 AND anomaly_count >= 0))
);
CREATE INDEX IF NOT EXISTS agboss_execution_history_by_ended_at ON agboss_execution_history (ended_at) WHERE (ended_at IS NOT NULL);
CREATE INDEX IF NOT EXISTS agboss_execution_history_compactable ON agboss_execution_history (ended_at, tenant_id, execution_id) WHERE (ended_at IS NOT NULL AND NOT payload_compacted AND feedback_count = 0 AND anomaly_count = 0);
CREATE INDEX IF NOT EXISTS agboss_execution_history_by_execution_id ON agboss_execution_history (execution_id);
CREATE INDEX IF NOT EXISTS agboss_execution_history_keyset ON agboss_execution_history (started_ms, tenant_id, execution_id);
CREATE INDEX IF NOT EXISTS agboss_execution_history_by_tenant_keyset ON agboss_execution_history (tenant_id, started_ms, execution_id);
CREATE INDEX IF NOT EXISTS agboss_execution_history_by_workflow_keyset ON agboss_execution_history (workflow, started_ms, tenant_id, execution_id);
CREATE INDEX IF NOT EXISTS agboss_execution_history_by_route_keyset ON agboss_execution_history (route, started_ms, tenant_id, execution_id);
CREATE INDEX IF NOT EXISTS agboss_execution_history_by_status_keyset ON agboss_execution_history (status, started_ms, tenant_id, execution_id);
CREATE INDEX IF NOT EXISTS agboss_execution_history_with_feedback ON agboss_execution_history (started_ms, tenant_id, execution_id) WHERE (feedback_count > 0);
CREATE INDEX IF NOT EXISTS agboss_execution_history_with_anomaly ON agboss_execution_history (started_ms, tenant_id, execution_id) WHERE (anomaly_count > 0);
CREATE INDEX IF NOT EXISTS agboss_execution_history_by_thread ON agboss_execution_history (tenant_id, thread_id, started_ms);

CREATE TABLE IF NOT EXISTS agboss_execution_ids (
    execution_id text NOT NULL COLLATE pg_catalog."C",
    tenant_id text NOT NULL,
    -- the root of the tree the id belongs to (its own id for a root): an erasure of a tenant finds a tree no fence row names
    root_execution_id text NOT NULL COLLATE pg_catalog."C",
    CONSTRAINT agboss_execution_ids_pkey PRIMARY KEY (execution_id)
);
CREATE INDEX IF NOT EXISTS agboss_execution_ids_by_root ON agboss_execution_ids (tenant_id, root_execution_id);

-- The erasure of a tenant, an owner or a thread (agbossjs/agboss#1471, ADR-0037): a durable job per request (one unfinished
-- job per selector) with the runner's epoch and lease, and the block an unfinished scope holds: a start with its keys
-- is refused while one exists. An actor's request names its actor only by a one-way hash (actor_hash), never by the id.
CREATE TABLE IF NOT EXISTS agboss_erasure_jobs (
    job_id text NOT NULL COLLATE "C",
    tenant_id text NOT NULL,
    kind text NOT NULL,
    selector_key text NOT NULL,
    owner_id text,
    thread_id text,
    actor_hash text,
    sealed_actor_id text,
    status text NOT NULL,
    options text NOT NULL,
    state text DEFAULT '{}' NOT NULL,
    created_at bigint NOT NULL,
    epoch integer DEFAULT 0 NOT NULL,
    lease_until bigint DEFAULT 0 NOT NULL,
    CONSTRAINT agboss_erasure_jobs_pkey PRIMARY KEY (job_id),
    CONSTRAINT agboss_erasure_jobs_kind_check CHECK ((kind = ANY (ARRAY['tenant'::text, 'owner'::text, 'thread'::text, 'actor'::text]))),
    CONSTRAINT agboss_erasure_jobs_status_check CHECK ((status = ANY (ARRAY['blocked'::text, 'erasing'::text, 'completed'::text, 'cancelled'::text])))
);
CREATE UNIQUE INDEX IF NOT EXISTS agboss_erasure_jobs_one_unfinished ON agboss_erasure_jobs (selector_key) WHERE (status NOT IN ('completed', 'cancelled'));
CREATE INDEX IF NOT EXISTS agboss_erasure_jobs_unfinished ON agboss_erasure_jobs (created_at, job_id) WHERE (status NOT IN ('completed', 'cancelled'));

CREATE TABLE IF NOT EXISTS agboss_erasure_blocks (
    job_id text NOT NULL COLLATE "C",
    tenant_id text NOT NULL,
    kind text NOT NULL,
    owner_id text DEFAULT '' NOT NULL,
    thread_id text DEFAULT '' NOT NULL,
    CONSTRAINT agboss_erasure_blocks_pkey PRIMARY KEY (job_id),
    CONSTRAINT agboss_erasure_blocks_job_fkey FOREIGN KEY (job_id) REFERENCES agboss_erasure_jobs(job_id)
);
CREATE INDEX IF NOT EXISTS agboss_erasure_blocks_by_tenant ON agboss_erasure_blocks (tenant_id, kind);

CREATE TABLE IF NOT EXISTS agboss_execution_lease_events (
    id bigint GENERATED ALWAYS AS IDENTITY,
    tenant_id text NOT NULL,
    root_execution_id text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    record jsonb NOT NULL,
    CONSTRAINT agboss_execution_lease_events_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS agboss_execution_lease_events_by_occurred_at ON agboss_execution_lease_events (occurred_at);
CREATE INDEX IF NOT EXISTS agboss_execution_lease_events_by_tree ON agboss_execution_lease_events (tenant_id, root_execution_id, occurred_at, id);

CREATE TABLE IF NOT EXISTS agboss_execution_leases (
    tenant_id text NOT NULL,
    root_execution_id text NOT NULL,
    holder_instance_id text NOT NULL,
    token integer NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    released boolean NOT NULL,
    yielded boolean DEFAULT false NOT NULL,
    superseded boolean DEFAULT false NOT NULL,
    finished boolean DEFAULT false NOT NULL,
    CONSTRAINT agboss_execution_leases_token_check CHECK ((token >= 0)),
    CONSTRAINT agboss_execution_leases_pkey PRIMARY KEY (tenant_id, root_execution_id)
);

-- #1341d: the status history of a thread, one row per change, written in the transaction of the
-- change (a lease's mark, a record's status write). `seq` is 1 for the thread's first change.
-- The fence of a tree (agbossjs/agboss#1336, #1458, #1471; the global lock order of agbossjs/postgres#92): one row per
-- tree, keyed by its ROOT, with every mark a fenced write reads — the durable cancel, the stop, the operator's external
-- pause with its fence (fenced_through_token), the framework's hold (hold_epoch only rises) — and, for an erasure, the
-- owner and thread the tree is known by and the irreversible erased_at. It is a row of its own, not the root's lease
-- row: a root's renewals and its children's fenced transactions no longer meet on one row. Lock order of every
-- transaction that takes more than one: the child's lease row, fenced_effect_marks, this row, then the thread's lock;
-- the root lease's token is read from the lease row by a plain unlocked SELECT, never locked from here.
CREATE TABLE IF NOT EXISTS agboss_tree_fences (
    tenant_id text NOT NULL COLLATE "C",
    root_execution_id text NOT NULL COLLATE "C",
    cancel_requested_at timestamp with time zone,
    stop_requested_at timestamp with time zone,
    stop_mode text,
    is_externally_paused boolean DEFAULT false NOT NULL,
    external_pause_reason text,
    external_pause_mode text,
    fenced_through_token integer,
    hold_reason text,
    hold_build text,
    held_at timestamp with time zone,
    lift_at timestamp with time zone,
    hold_epoch integer DEFAULT 0 NOT NULL,
    owner_id text,
    thread_id text,
    erased_at timestamp with time zone,
    CONSTRAINT agboss_tree_fences_pkey PRIMARY KEY (tenant_id, root_execution_id),
    CONSTRAINT agboss_tree_fences_stop_mode_check CHECK ((stop_mode IS NULL OR stop_mode = ANY (ARRAY['after-step'::text, 'immediate'::text]))),
    CONSTRAINT agboss_tree_fences_pause_mode_check CHECK ((external_pause_mode IS NULL OR external_pause_mode = ANY (ARRAY['after-step'::text, 'immediate'::text]))),
    CONSTRAINT agboss_tree_fences_hold_check CHECK (((hold_reason IS NULL) = (held_at IS NULL)))
);
CREATE INDEX IF NOT EXISTS agboss_tree_fences_held ON agboss_tree_fences (tenant_id, root_execution_id) WHERE (hold_reason IS NOT NULL);
CREATE INDEX IF NOT EXISTS agboss_tree_fences_by_owner ON agboss_tree_fences (tenant_id, owner_id, root_execution_id) WHERE (owner_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS agboss_tree_fences_by_thread ON agboss_tree_fences (tenant_id, thread_id, root_execution_id) WHERE (thread_id IS NOT NULL);

CREATE TABLE IF NOT EXISTS agboss_thread_status_transitions (
    tenant_id text NOT NULL,
    thread_id text NOT NULL,
    seq integer NOT NULL,
    from_status text,
    to_status text NOT NULL,
    trigger text NOT NULL,
    reason text,
    actor text,
    lease_token integer,
    at timestamp with time zone NOT NULL,
    -- the raw actor ids the row names (agbossjs/agboss#1471, decision 118), written with the row; GIN-indexed
    actor_ids text[] DEFAULT '{}' NOT NULL,
    CONSTRAINT agboss_thread_status_transitions_pkey PRIMARY KEY (tenant_id, thread_id, seq)
);

CREATE TABLE IF NOT EXISTS agboss_execution_tree_keys (
    tenant_id text NOT NULL,
    root_execution_id text NOT NULL,
    tree_key text NOT NULL,
    value jsonb NOT NULL,
    CONSTRAINT agboss_execution_tree_keys_pkey PRIMARY KEY (tenant_id, root_execution_id, tree_key)
);

CREATE TABLE IF NOT EXISTS agboss_fenced_effect_business_results (
    tenant_id text NOT NULL,
    name text NOT NULL,
    business_key text NOT NULL,
    token integer NOT NULL,
    stored_at timestamp with time zone NOT NULL,
    result text,
    fingerprint text,
    origin jsonb,
    expires_at timestamp with time zone,
    -- the keys an erasure selects by (agbossjs/agboss#1471), written with the row; a tombstone keeps the key and the mark,
    -- nulls the payload and raises erased, so a replay is refused (EffectErasedError) before anything is compared
    root_execution_id text,
    owner_id text,
    thread_id text,
    erased boolean DEFAULT false NOT NULL,
    CONSTRAINT agboss_fenced_effect_business_results_pkey PRIMARY KEY (tenant_id, name, business_key)
);
CREATE INDEX IF NOT EXISTS agboss_fenced_effect_business_results_by_root ON agboss_fenced_effect_business_results (tenant_id, root_execution_id) WHERE (root_execution_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS agboss_fenced_effect_business_results_by_owner ON agboss_fenced_effect_business_results (tenant_id, owner_id) WHERE (owner_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS agboss_fenced_effect_business_results_by_thread ON agboss_fenced_effect_business_results (tenant_id, thread_id) WHERE (thread_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS agboss_fenced_effect_business_results_by_expiry ON agboss_fenced_effect_business_results (expires_at) WHERE (expires_at IS NOT NULL);

CREATE TABLE IF NOT EXISTS agboss_fenced_effect_marks (
    scope_key text NOT NULL,
    highest_token integer NOT NULL,
    stored_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone,
    CONSTRAINT agboss_fenced_effect_marks_pkey PRIMARY KEY (scope_key)
);
CREATE INDEX IF NOT EXISTS agboss_fenced_effect_marks_by_expiry ON agboss_fenced_effect_marks (expires_at) WHERE (expires_at IS NOT NULL);

CREATE TABLE IF NOT EXISTS agboss_fenced_effect_results (
    scope_key text NOT NULL,
    idempotency_key text NOT NULL,
    name text NOT NULL,
    token integer NOT NULL,
    stored_at timestamp with time zone NOT NULL,
    result text,
    expires_at timestamp with time zone,
    tenant_id text,
    root_execution_id text,
    owner_id text,
    thread_id text,
    erased boolean DEFAULT false NOT NULL,
    CONSTRAINT agboss_fenced_effect_results_pkey PRIMARY KEY (scope_key, idempotency_key, name)
);
CREATE INDEX IF NOT EXISTS agboss_fenced_effect_results_by_root ON agboss_fenced_effect_results (tenant_id, root_execution_id) WHERE (tenant_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS agboss_fenced_effect_results_by_owner ON agboss_fenced_effect_results (tenant_id, owner_id) WHERE (owner_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS agboss_fenced_effect_results_by_thread ON agboss_fenced_effect_results (tenant_id, thread_id) WHERE (thread_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS agboss_fenced_effect_results_by_expiry ON agboss_fenced_effect_results (expires_at) WHERE (expires_at IS NOT NULL);

CREATE TABLE IF NOT EXISTS agboss_mesh_requests (
    tenant_id text NOT NULL,
    peer text NOT NULL,
    idempotency_key text NOT NULL,
    tool text NOT NULL,
    request_hash text NOT NULL,
    attempt_id text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    locked_until timestamp with time zone NOT NULL,
    response jsonb,
    CONSTRAINT agboss_mesh_requests_pkey PRIMARY KEY (tenant_id, peer, idempotency_key)
);
CREATE INDEX IF NOT EXISTS agboss_mesh_requests_by_expiry ON agboss_mesh_requests (expires_at);

CREATE TABLE IF NOT EXISTS agboss_outbound_calls (
    id bigint GENERATED ALWAYS AS IDENTITY,
    scope_key text NOT NULL,
    idempotency_key text NOT NULL,
    name text NOT NULL,
    tenant_id text NOT NULL,
    root_execution_id text NOT NULL,
    business_key text,
    status text NOT NULL,
    attempt integer NOT NULL,
    attempt_owner text NOT NULL,
    expires_at timestamp with time zone,
    record jsonb NOT NULL,
    -- the keys an erasure selects by (agbossjs/agboss#1471); a tombstone keeps the key and the mark, clears the request,
    -- result and failure text in the record and raises erased: a replay is refused (EffectErasedError)
    owner_id text,
    thread_id text,
    erased boolean DEFAULT false NOT NULL,
    CONSTRAINT agboss_outbound_calls_pkey PRIMARY KEY (id)
);
CREATE UNIQUE INDEX IF NOT EXISTS agboss_outbound_calls_by_business_key ON agboss_outbound_calls (tenant_id, name, business_key) WHERE (business_key IS NOT NULL);
CREATE INDEX IF NOT EXISTS agboss_outbound_calls_by_expiry ON agboss_outbound_calls (expires_at) WHERE (expires_at IS NOT NULL);
CREATE INDEX IF NOT EXISTS agboss_outbound_calls_by_status ON agboss_outbound_calls (tenant_id, status, id);
CREATE UNIQUE INDEX IF NOT EXISTS agboss_outbound_calls_by_step ON agboss_outbound_calls (scope_key, idempotency_key, name) WHERE (business_key IS NULL);
CREATE INDEX IF NOT EXISTS agboss_outbound_calls_by_tree ON agboss_outbound_calls (tenant_id, root_execution_id, id);
CREATE INDEX IF NOT EXISTS agboss_outbound_calls_by_owner ON agboss_outbound_calls (tenant_id, owner_id) WHERE (owner_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS agboss_outbound_calls_by_thread ON agboss_outbound_calls (tenant_id, thread_id) WHERE (thread_id IS NOT NULL);

CREATE TABLE IF NOT EXISTS agboss_pause_answers (
    seq bigserial,
    tenant_id text NOT NULL,
    root_execution_id text NOT NULL,
    step_key text NOT NULL,
    asked_at text NOT NULL,
    record text NOT NULL,
    -- the raw actor ids the row names (agbossjs/agboss#1471, decision 118), written with the row; GIN-indexed
    actor_ids text[] DEFAULT '{}' NOT NULL,
    CONSTRAINT agboss_pause_answers_pkey PRIMARY KEY (tenant_id, root_execution_id, step_key),
    CONSTRAINT agboss_pause_answers_seq_key UNIQUE (seq)
);
CREATE INDEX IF NOT EXISTS agboss_pause_answers_by_root ON agboss_pause_answers (tenant_id, root_execution_id, asked_at, seq);

CREATE TABLE IF NOT EXISTS agboss_pause_notices (
    tenant_id text NOT NULL,
    pause_id text NOT NULL,
    recipient text NOT NULL,
    notices jsonb NOT NULL,
    delivered integer NOT NULL,
    attempts integer NOT NULL,
    next_attempt_at timestamp with time zone NOT NULL,
    head_written_at timestamp with time zone,
    is_dead boolean NOT NULL,
    problem text,
    claim_token text,
    claimed_until timestamp with time zone,
    -- the raw actor ids the row names (agbossjs/agboss#1471, decision 118), written with the row; GIN-indexed
    actor_ids text[] DEFAULT '{}' NOT NULL,
    CONSTRAINT agboss_pause_notices_pkey PRIMARY KEY (tenant_id, pause_id, recipient)
);
CREATE INDEX IF NOT EXISTS agboss_pause_notices_due ON agboss_pause_notices (next_attempt_at) WHERE (NOT is_dead);
CREATE INDEX IF NOT EXISTS agboss_pause_notices_stale ON agboss_pause_notices (head_written_at) WHERE (NOT is_dead);

CREATE TABLE IF NOT EXISTS agboss_paused_executions (
    tenant_id text NOT NULL,
    thread_id text NOT NULL,
    run_id text NOT NULL,
    run text NOT NULL,
    workflow_version text NOT NULL,
    config_hash text NOT NULL,
    paused_at timestamp with time zone NOT NULL,
    -- the raw actor ids the row names (agbossjs/agboss#1471, decision 118), written with the row; GIN-indexed
    actor_ids text[] DEFAULT '{}' NOT NULL,
    CONSTRAINT agboss_paused_executions_pkey PRIMARY KEY (tenant_id, thread_id)
);

CREATE TABLE IF NOT EXISTS agboss_pauses (
    seq bigserial,
    tenant_id text NOT NULL,
    pause_id text NOT NULL,
    step_key text NOT NULL,
    root_execution_id text NOT NULL,
    status text NOT NULL,
    resolved_at timestamp with time zone,
    record jsonb NOT NULL,
    expires_at timestamp with time zone,
    remind_at timestamp with time zone,
    target text GENERATED ALWAYS AS ((record ->> 'target'::text)) STORED,
    -- the poll of a pause's channel (agbossjs/agboss#1492): timer metadata, no personal data, all NULL
    -- on a pause its channel never polls; the record's JSON is the pause as the core reads it, these
    -- mirror it (the scan reads next_poll_at and poll_claimed_until)
    next_poll_at timestamp with time zone,
    poll_claimed_until timestamp with time zone,
    poll_claim_token text,
    poll_attempts integer,
    poll_consecutive_failures integer,
    last_polled_at timestamp with time zone,
    -- the raw actor ids the row names (agbossjs/agboss#1471, decision 118), written with the row; GIN-indexed
    actor_ids text[] DEFAULT '{}' NOT NULL,
    CONSTRAINT agboss_pauses_pkey PRIMARY KEY (tenant_id, pause_id),
    CONSTRAINT agboss_pauses_seq_key UNIQUE (seq),
    CONSTRAINT agboss_pauses_tenant_id_root_execution_id_step_key_key UNIQUE (tenant_id, root_execution_id, step_key)
);
CREATE INDEX IF NOT EXISTS agboss_pauses_by_resolved_at ON agboss_pauses (status, resolved_at);
CREATE INDEX IF NOT EXISTS agboss_pauses_by_root ON agboss_pauses (tenant_id, root_execution_id, seq);
CREATE INDEX IF NOT EXISTS agboss_pauses_by_tenant ON agboss_pauses (tenant_id, status, target, seq);
CREATE INDEX IF NOT EXISTS agboss_pauses_open ON agboss_pauses (seq) WHERE (status = ANY (ARRAY['pending'::text, 'resolved'::text]));
CREATE INDEX IF NOT EXISTS agboss_pauses_pending_by_expiry ON agboss_pauses (expires_at) WHERE ((status = 'pending'::text) AND (expires_at IS NOT NULL));
CREATE INDEX IF NOT EXISTS agboss_pauses_pending_by_poll ON agboss_pauses (next_poll_at, tenant_id COLLATE "C", pause_id COLLATE "C") WHERE ((status = 'pending'::text) AND (next_poll_at IS NOT NULL));
CREATE INDEX IF NOT EXISTS agboss_pauses_pending_by_reminder ON agboss_pauses (remind_at) WHERE ((status = 'pending'::text) AND (remind_at IS NOT NULL));
CREATE INDEX IF NOT EXISTS agboss_pauses_reassigned_unsent ON agboss_pauses (((record ->> 'askedAt'::text)) COLLATE "C", tenant_id COLLATE "C", pause_id COLLATE "C") WHERE ((status = 'pending'::text) AND (record ? 'reassignedFrom'::text) AND ((record ->> 'isSent'::text) = 'false'::text));
-- listPauses on the pause's own JSON (agbossjs/agboss#1307e): the cross-tenant look by status; an
-- assignee (any member of a pool: the GIN reads `@>` on the record's `assignees` array); an external
-- reference; a channel with the status scan. The record is the pause's body: no column, no rewrite.
CREATE INDEX IF NOT EXISTS agboss_pauses_by_status ON agboss_pauses (status, seq);
CREATE INDEX IF NOT EXISTS agboss_pauses_by_assignee ON agboss_pauses USING gin (((record -> 'assignees')) jsonb_path_ops);
CREATE INDEX IF NOT EXISTS agboss_pauses_by_external_ref ON agboss_pauses (((record ->> 'externalRef')), seq);
CREATE INDEX IF NOT EXISTS agboss_pauses_by_channel ON agboss_pauses (((record ->> 'channel')), status, seq);

CREATE TABLE IF NOT EXISTS agboss_rate_limit_keys (
    limit_key text NOT NULL,
    CONSTRAINT agboss_rate_limit_keys_pkey PRIMARY KEY (limit_key)
);

CREATE TABLE IF NOT EXISTS agboss_rate_limit_pauses (
    pause_key text NOT NULL,
    paused_until timestamp with time zone NOT NULL,
    CONSTRAINT agboss_rate_limit_pauses_pkey PRIMARY KEY (pause_key)
);

CREATE TABLE IF NOT EXISTS agboss_rate_limit_slots (
    slot_id text NOT NULL,
    slot_key text NOT NULL,
    holder_instance_id text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT agboss_rate_limit_slots_pkey PRIMARY KEY (slot_id)
);
CREATE INDEX IF NOT EXISTS agboss_rate_limit_slots_by_key ON agboss_rate_limit_slots (slot_key, expires_at);

CREATE TABLE IF NOT EXISTS agboss_rate_limit_window_buckets (
    window_key text NOT NULL,
    counted_at timestamp with time zone NOT NULL,
    amount double precision NOT NULL,
    CONSTRAINT agboss_rate_limit_window_buckets_pkey PRIMARY KEY (window_key, counted_at)
);

CREATE TABLE IF NOT EXISTS agboss_threads (
    tenant_id text NOT NULL,
    id text NOT NULL,
    workflow text NOT NULL,
    owner text,
    created_at timestamp with time zone NOT NULL,
    last_active_at timestamp with time zone NOT NULL,
    is_swept boolean DEFAULT false NOT NULL,
    CONSTRAINT agboss_threads_pkey PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS agboss_threads_by_owner ON agboss_threads (tenant_id, owner, id) WHERE (owner IS NOT NULL);
CREATE INDEX IF NOT EXISTS agboss_threads_idle ON agboss_threads (workflow, last_active_at, tenant_id COLLATE "C", id COLLATE "C") WHERE (NOT is_swept);

CREATE TABLE IF NOT EXISTS agboss_execution_records (
    seq bigserial,
    id text NOT NULL,
    run_id text,
    tenant_id text NOT NULL,
    thread_id text NOT NULL,
    workflow text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    task text NOT NULL,
    reply_with text NOT NULL,
    status text NOT NULL,
    stop_reason text NOT NULL,
    route jsonb NOT NULL,
    steps jsonb NOT NULL,
    cost_usd double precision NOT NULL,
    prompt_version text NOT NULL,
    model_version text NOT NULL,
    replay_of text,
    config_version text,
    config_hash text,
    CONSTRAINT agboss_execution_records_pkey PRIMARY KEY (id),
    CONSTRAINT agboss_execution_records_seq_key UNIQUE (seq),
    CONSTRAINT agboss_execution_records_tenant_id_thread_id_fkey FOREIGN KEY (tenant_id, thread_id) REFERENCES agboss_threads(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS agboss_execution_records_by_run ON agboss_execution_records (tenant_id, run_id);
CREATE INDEX IF NOT EXISTS agboss_execution_records_by_thread_run ON agboss_execution_records (tenant_id, thread_id, (run_id COLLATE "C")) WHERE (run_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS agboss_execution_records_by_status ON agboss_execution_records (status, seq);
CREATE INDEX IF NOT EXISTS agboss_execution_records_by_thread ON agboss_execution_records (tenant_id, thread_id, seq);
CREATE INDEX IF NOT EXISTS agboss_execution_records_by_version ON agboss_execution_records (workflow, prompt_version, seq);

CREATE TABLE IF NOT EXISTS agboss_execution_summaries (
    id text NOT NULL,
    tenant_id text NOT NULL,
    thread_id text NOT NULL,
    workflow text NOT NULL,
    memory text NOT NULL,
    from_record_id text NOT NULL,
    to_record_id text NOT NULL,
    from_seq bigint NOT NULL,
    to_seq bigint NOT NULL,
    turns integer NOT NULL,
    text text NOT NULL,
    cost_usd double precision NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT agboss_execution_summaries_pkey PRIMARY KEY (id),
    CONSTRAINT agboss_execution_summaries_tenant_id_thread_id_fkey FOREIGN KEY (tenant_id, thread_id) REFERENCES agboss_threads(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS agboss_execution_summaries_by_memory ON agboss_execution_summaries (tenant_id, thread_id, memory, to_seq);

-- the pruning mark's seed row: `-infinity` means nothing has been pruned yet. A save reads this row
-- FOR SHARE: without it a save finds no mark. Rerunnable.
INSERT INTO agboss_cost_entries_pruned (id, pruned_before) VALUES (true, '-infinity') ON CONFLICT (id) DO NOTHING;

CREATE INDEX IF NOT EXISTS agboss_pauses_by_actor ON agboss_pauses USING gin (actor_ids);
CREATE INDEX IF NOT EXISTS agboss_paused_executions_by_actor ON agboss_paused_executions USING gin (actor_ids);
CREATE INDEX IF NOT EXISTS agboss_pause_notices_by_actor ON agboss_pause_notices USING gin (actor_ids);
CREATE INDEX IF NOT EXISTS agboss_pause_answers_by_actor ON agboss_pause_answers USING gin (actor_ids);
CREATE INDEX IF NOT EXISTS agboss_thread_status_transitions_by_actor ON agboss_thread_status_transitions USING gin (actor_ids);
CREATE INDEX IF NOT EXISTS agboss_execution_history_by_actor ON agboss_execution_history USING gin (actor_ids);

-- The anonymised actors of a tenant (agbossjs/agboss#1471, decisions 61, 70, 118): by the one-way lookup hash, never by the
-- id; the pseudonym every write of that actor is rewritten to, whether its organisation goes too, and the key checks
-- of every key the writer held. A tenant's erasure deletes them; an owner's or a thread's leaves them.
CREATE TABLE IF NOT EXISTS agboss_actor_rewrites (
    tenant_id text NOT NULL,
    lookup_hash text NOT NULL,
    pseudonym text NOT NULL,
    anonymise_org_id boolean NOT NULL,
    key_checks text[] DEFAULT '{}' NOT NULL,
    CONSTRAINT agboss_actor_rewrites_pkey PRIMARY KEY (tenant_id, lookup_hash)
);

-- The agent loop's checkpoints and their pending writes (agbossjs/agboss#1471, decision 61): LangGraph's own
-- tables are not used. The serialized bytes are inline, ids compare by byte (COLLATE "C", the order `latestByStep` and
-- `getTuple` rely on). Every row carries the tree it belongs to (`tenant_id`, `root_execution_id`), so a tree's checkpoints
-- are found by it (`deleteThread` by the root alone, an erasure by tenant, root or thread). `step` is LangGraph's
-- `metadata.step` (-2: none, or not a number), written in the same row as the checkpoint, so the newest by `(step, id)`
-- is one index walk.
CREATE TABLE IF NOT EXISTS agboss_checkpoints (
    tenant_id text NOT NULL COLLATE "C",
    root_execution_id text NOT NULL COLLATE "C",
    thread_id text NOT NULL COLLATE "C",
    checkpoint_ns text NOT NULL COLLATE "C",
    checkpoint_id text NOT NULL COLLATE "C",
    parent_checkpoint_id text,
    checkpoint_type text NOT NULL,
    checkpoint bytea NOT NULL,
    metadata_type text NOT NULL,
    metadata bytea NOT NULL,
    step double precision NOT NULL,
    CONSTRAINT agboss_checkpoints_pkey PRIMARY KEY (tenant_id, thread_id, checkpoint_ns, checkpoint_id)
);
CREATE INDEX IF NOT EXISTS agboss_checkpoints_latest_by_step ON agboss_checkpoints (tenant_id, thread_id, checkpoint_ns, step DESC, checkpoint_id DESC);
CREATE INDEX IF NOT EXISTS agboss_checkpoints_by_root ON agboss_checkpoints (root_execution_id, tenant_id);
-- a write that names no tenant finds its thread's tree by the thread id alone
CREATE INDEX IF NOT EXISTS agboss_checkpoints_by_thread ON agboss_checkpoints (thread_id, tenant_id);

CREATE TABLE IF NOT EXISTS agboss_checkpoint_writes (
    tenant_id text NOT NULL COLLATE "C",
    root_execution_id text NOT NULL COLLATE "C",
    thread_id text NOT NULL COLLATE "C",
    checkpoint_ns text NOT NULL COLLATE "C",
    checkpoint_id text NOT NULL COLLATE "C",
    task_id text NOT NULL COLLATE "C",
    idx integer NOT NULL,
    channel text NOT NULL,
    value_type text NOT NULL,
    value bytea NOT NULL,
    CONSTRAINT agboss_checkpoint_writes_pkey PRIMARY KEY (tenant_id, thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
);
CREATE INDEX IF NOT EXISTS agboss_checkpoint_writes_by_root ON agboss_checkpoint_writes (root_execution_id, tenant_id);
