import { describe, it, expect, vi } from 'vitest';
import { cleanupOldData } from '../workers/cron/cleanup';
import { upsertItems } from '../workers/db/items';
import type { FeedItem } from '../workers/types/feed';

/**
 * Retention policy (owner decision, 2026-12-13): stored posts live for one
 * week, read or unread. The daily sweep deletes every item fetched more
 * than cleanup_items_days ago (default 7), together with its MCP read
 * marker and its Vectorize embedding. post_log keeps its longer window
 * because it is the Telegram re-post dedup record, not the post itself.
 */

interface RecordedStatement {
	sql: string;
	binds: unknown[];
}

function fakeEnv(staleIds: string[]) {
	const statements: RecordedStatement[] = [];
	let staleServed = false;
	const db = {
		prepare(sql: string) {
			const stmt: RecordedStatement = { sql, binds: [] };
			statements.push(stmt);
			return {
				bind(...args: unknown[]) {
					stmt.binds = args;
					return this;
				},
				async first() {
					return null; // no config overrides -> defaults apply
				},
				async all() {
					// First batch returns the stale ids; the loop's next probe is empty.
					if (staleServed) return { results: [] };
					staleServed = true;
					return { results: staleIds.map((id) => ({ id })) };
				},
				async run() {
					return { meta: { rows_written: 1 } };
				},
			};
		},
	};
	const vectorize = { deleteByIds: vi.fn(async () => ({})) };
	return { env: { DB: db, VECTORIZE: vectorize } as unknown as Env, statements, vectorize };
}

describe('cleanupOldData retention', () => {
	it('deletes all items older than 7 days, read or unread, with their read markers and embeddings', async () => {
		const before = Math.floor(Date.now() / 1000);
		const { env, statements, vectorize } = fakeEnv(['old-read', 'old-unread']);

		await cleanupOldData(env);

		const after = Math.floor(Date.now() / 1000);
		const itemsDelete = statements.find((s) => s.sql.startsWith('DELETE FROM items'));
		expect(itemsDelete).toBeDefined();
		expect(itemsDelete!.sql).not.toContain('read');
		const cutoff = itemsDelete!.binds[0] as number;
		expect(cutoff).toBeGreaterThanOrEqual(before - 7 * 86400);
		expect(cutoff).toBeLessThanOrEqual(after - 7 * 86400);

		// MCP read markers for the pruned items go first (subquery needs the rows).
		const mcpDeleteIdx = statements.findIndex((s) => s.sql.startsWith('DELETE FROM mcp_read'));
		const itemsDeleteIdx = statements.findIndex((s) => s.sql.startsWith('DELETE FROM items'));
		expect(mcpDeleteIdx).toBeGreaterThanOrEqual(0);
		expect(mcpDeleteIdx).toBeLessThan(itemsDeleteIdx);
		expect(statements[mcpDeleteIdx].binds).toEqual(['old-read', 'old-unread']);

		// Embeddings of pruned items are removed from Vectorize too.
		expect(vectorize.deleteByIds).toHaveBeenCalledWith(['item:old-read', 'item:old-unread']);
	});

	it('keeps the 90-day post_log window so Telegram dedup survives the 7-day item window', async () => {
		const before = Math.floor(Date.now() / 1000);
		const { env, statements } = fakeEnv([]);

		await cleanupOldData(env);

		const after = Math.floor(Date.now() / 1000);
		const postLogDelete = statements.find((s) => s.sql.startsWith('DELETE FROM post_log'));
		expect(postLogDelete).toBeDefined();
		const cutoff = postLogDelete!.binds[0] as number;
		expect(cutoff).toBeGreaterThanOrEqual(before - 90 * 86400);
		expect(cutoff).toBeLessThanOrEqual(after - 90 * 86400);
	});
});

describe('upsertItems retention guard', () => {
	it('refuses items published more than a week ago so pruned posts cannot resurrect', async () => {
		const now = Math.floor(Date.now() / 1000);
		const insertedIds: string[] = [];
		const db = {
			prepare(sql: string) {
				return {
					bind(...args: unknown[]) {
						if (sql.startsWith('INSERT')) insertedIds.push(args[1] as string);
						return this;
					},
				};
			},
			async batch(stmts: unknown[]) {
				return stmts.map(() => ({ meta: { rows_written: 1 } }));
			},
		};
		const item = (id: string, timestamp: number): FeedItem =>
			({ id, timestamp, title: id, link: '', author: '', text: '', media: [], mediaType: 'none' }) as unknown as FeedItem;

		const inserted = await upsertItems(db as unknown as D1Database, 'feed-1', [
			item('fresh', now - 3600),
			item('week-old', now - 8 * 86400),
			item('no-date', 0),
		]);

		expect(inserted).toBe(2);
		expect(insertedIds).toEqual(['fresh', 'no-date']);
	});
});
