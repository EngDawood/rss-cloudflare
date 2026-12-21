import { describe, it, expect, beforeAll } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Migration 0016 (issue #49) adds indexes for the hot D1 query shapes.
 * This spec applies the real migration file to an in-memory SQLite database
 * shaped like the pre-0016 schema (relevant columns + existing indexes) and
 * asserts the query planner actually uses the new indexes for the queries in
 * workers/db/items.ts, workers/db/post-log.ts and workers/db/workflows.ts.
 *
 * Node-only (node:sqlite + fs), so it runs under vitest.unit.config.mts and
 * is excluded from the Workers-pool config:
 *   pnpm exec vitest run --config vitest.unit.config.mts
 */

const migrationSql = readFileSync(
	join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations', '0016_hot_path_indexes.sql'),
	'utf8',
);

function plan(db: DatabaseSync, sql: string): string {
	const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>;
	return rows.map((r) => r.detail).join(' | ');
}

describe('migration 0016 hot-path indexes', () => {
	let db: DatabaseSync;

	beforeAll(() => {
		db = new DatabaseSync(':memory:');
		db.exec(`
			CREATE TABLE items (
				feed_id TEXT NOT NULL, id TEXT NOT NULL,
				read INTEGER NOT NULL DEFAULT 0,
				timestamp INTEGER NOT NULL DEFAULT 0,
				fetched_at INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY (feed_id, id)
			);
			CREATE INDEX idx_items_unread ON items (feed_id, read);
			CREATE INDEX idx_items_ts ON items (feed_id, timestamp DESC);
			CREATE TABLE post_log (
				id TEXT PRIMARY KEY, item_id TEXT, chat_id TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'ok',
				posted_at INTEGER NOT NULL DEFAULT 0
			);
			CREATE INDEX idx_postlog_posted ON post_log (posted_at DESC);
			CREATE INDEX idx_postlog_item ON post_log (item_id);
			CREATE INDEX idx_postlog_chat ON post_log (chat_id);
			CREATE INDEX idx_postlog_chat_item ON post_log (chat_id, item_id);
			CREATE TABLE agent_workflows (
				id TEXT PRIMARY KEY, trigger_type TEXT NOT NULL,
				enabled INTEGER DEFAULT 1, created_at INTEGER DEFAULT 0
			);
		`);
		const insertItem = db.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?)');
		const insertPost = db.prepare('INSERT INTO post_log VALUES (?, ?, ?, ?, ?)');
		const insertWorkflow = db.prepare('INSERT INTO agent_workflows VALUES (?, ?, ?, ?)');
		for (let i = 0; i < 2000; i++) {
			insertItem.run(`feed-${i % 50}`, `item-${i}`, i % 2, i, 1_000_000 + i);
			insertPost.run(`p${i}`, `item-${i}`, `chat-${i % 20}`, 'ok', 1_000_000 + i);
			insertWorkflow.run(`w${i}`, ['cron', 'manual', 'rss_batch'][i % 3], i % 2, i);
		}
		// Apply twice: the migration must be idempotent (IF NOT EXISTS / IF EXISTS).
		db.exec(migrationSql);
		db.exec(migrationSql);
	});

	it('serves newly_added ordering and the fetched_at retention range from idx_items_fetched_at', () => {
		expect(plan(db, 'SELECT * FROM items WHERE read = 0 ORDER BY fetched_at DESC LIMIT 50'))
			.toContain('idx_items_fetched_at');
		expect(plan(db, 'SELECT * FROM items WHERE fetched_at < 1001000'))
			.toContain('SEARCH items USING INDEX idx_items_fetched_at');
	});

	it('serves per-chat recent post_log without a temp B-tree sort', () => {
		const p = plan(db, "SELECT * FROM post_log WHERE chat_id = 'chat-3' ORDER BY posted_at DESC LIMIT 50");
		expect(p).toContain('SEARCH post_log USING INDEX idx_postlog_chat_posted');
		expect(p).not.toContain('TEMP B-TREE');
	});

	it('serves enabled cron workflows from the composite trigger/enabled index', () => {
		expect(plan(db, "SELECT * FROM agent_workflows WHERE trigger_type = 'cron' AND enabled = 1 ORDER BY created_at ASC"))
			.toContain('SEARCH agent_workflows USING INDEX idx_agent_workflows_trigger_enabled');
	});

	it('drops the prefix-redundant idx_postlog_chat', () => {
		const rows = db.prepare(
			"SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'post_log'",
		).all() as Array<{ name: string }>;
		const names = rows.map((r) => r.name);
		expect(names).toContain('idx_postlog_chat_posted');
		expect(names).not.toContain('idx_postlog_chat');
	});
});
