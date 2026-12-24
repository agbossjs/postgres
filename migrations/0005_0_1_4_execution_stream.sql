-- agboss:safety stop-required
-- agboss:min-reader 5
-- The execution streams (agbossjs/agboss#1613): a head per tree (the ring buffer's first and last sequence, whether the tree
-- ended, when its stream may go) and its events, the event as JSON text beside the columns it is read and erased by. Two new
-- tables and their indexes: a 0.1.3 instance does not know them, its erasure does not reach them and reports that it is
-- done, so the instances are stopped. Every statement is IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS agboss_execution_stream_heads (
    tenant_id text NOT NULL COLLATE "C",
    root_execution_id text NOT NULL COLLATE "C",
    thread_id text NOT NULL,
    owner_id text,
    first_seq integer NOT NULL,
    last_seq integer NOT NULL,
    is_terminal boolean NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone,
    CONSTRAINT agboss_execution_stream_heads_pkey PRIMARY KEY (tenant_id, root_execution_id)
);
CREATE INDEX IF NOT EXISTS agboss_execution_stream_heads_expiry ON agboss_execution_stream_heads (expires_at, tenant_id, root_execution_id) WHERE (expires_at IS NOT NULL);
CREATE INDEX IF NOT EXISTS agboss_execution_stream_heads_thread ON agboss_execution_stream_heads (tenant_id, thread_id);
CREATE INDEX IF NOT EXISTS agboss_execution_stream_heads_owner ON agboss_execution_stream_heads (tenant_id, owner_id) WHERE (owner_id IS NOT NULL);

CREATE TABLE IF NOT EXISTS agboss_execution_stream_events (
    tenant_id text NOT NULL COLLATE "C",
    root_execution_id text NOT NULL COLLATE "C",
    thread_id text NOT NULL,
    owner_id text,
    seq integer NOT NULL,
    execution_id text NOT NULL,
    parent_execution_id text,
    workflow text NOT NULL,
    -- when it happened, as the application's Clock wrote it (ISO 8601 text, kept as it was)
    at text NOT NULL,
    -- JSON text, masked before it was kept (agbossjs/agboss#1150); never an actor. Text, not jsonb: a model's text may hold a NUL
    event text NOT NULL,
    CONSTRAINT agboss_execution_stream_events_pkey PRIMARY KEY (tenant_id, root_execution_id, seq)
);
CREATE INDEX IF NOT EXISTS agboss_execution_stream_events_thread ON agboss_execution_stream_events (tenant_id, thread_id);
CREATE INDEX IF NOT EXISTS agboss_execution_stream_events_owner ON agboss_execution_stream_events (tenant_id, owner_id) WHERE (owner_id IS NOT NULL);
