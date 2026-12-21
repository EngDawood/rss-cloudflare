-- Migration 0016: indexes for the hot D1 query shapes (issue #49).
--
-- Verified against the actual queries in workers/db/* and workers/cron/*,
-- not just the column list in the issue:
--
-- 1. items.fetched_at — listNewItems/searchItems (and their MCP variants)
--    ORDER BY fetched_at for "newly_added"/"oldest_added", and the cleanup
--    sweep deletes by fetched_at range. Existing indexes lead with feed_id,
--    so neither shape can use them. One fetched_at index serves both the
--    ordering (either direction) and the retention range delete.
--
-- 2. post_log(chat_id, posted_at DESC) — listPostLog filters
--    WHERE chat_id = ? ORDER BY posted_at DESC LIMIT ?. The old
--    idx_postlog_chat(chat_id) is a leftmost prefix of this composite, so it
--    is dropped below to avoid paying its write cost on every post_log
--    insert (D1 bills rows written, indexes included).
--
-- 3. agent_workflows(trigger_type, enabled, created_at) —
--    getCronWorkflows filters trigger_type = 'cron' AND enabled = 1
--    ORDER BY created_at ASC. Equality columns first, ordering column last.
--
-- Deliberately NOT added: channels(enabled). The only enabled check on
-- channels is `c.id = s.channel_id AND c.enabled = 1` inside
-- getMcpOnlyFeedsToRefresh — a primary-key lookup where an enabled index
-- cannot help — and getChannels lists all rows ORDER BY created_at. A
-- low-cardinality boolean index would only add write cost.
--
-- After applying, run `PRAGMA optimize;` (Cloudflare D1 index guidance) and
-- confirm with EXPLAIN QUERY PLAN on the three query shapes above.
-- test/migrations.spec.ts asserts those plans against this file.

CREATE INDEX IF NOT EXISTS idx_items_fetched_at
  ON items (fetched_at DESC);

CREATE INDEX IF NOT EXISTS idx_postlog_chat_posted
  ON post_log (chat_id, posted_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_workflows_trigger_enabled
  ON agent_workflows (trigger_type, enabled, created_at ASC);

-- Prefix-redundant once idx_postlog_chat_posted exists (see note 2).
DROP INDEX IF EXISTS idx_postlog_chat;
