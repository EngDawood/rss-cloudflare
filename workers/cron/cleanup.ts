/**
 * Scheduled data-retention sweep.
 * Triggered daily at 03:00 UTC (cron "0 3 * * *").
 *
 * Thresholds are configurable via the config table:
 *   cleanup_post_log_days  (default 90 — Telegram re-post dedup record,
 *                           deliberately longer than the item window)
 *   cleanup_items_days     (default ITEM_RETENTION_DAYS = 7 — ALL items are
 *                           pruned once fetched longer ago than this, read
 *                           or unread, with their mcp_read markers and
 *                           embeddings)
 *   cleanup_runs_days      (default 30  — workflow_runs + their events)
 */

import { ITEM_RETENTION_DAYS } from '../constants';
import { deleteItemEmbeddings } from '../services/embed';

export interface CleanupResult {
	deletedPostLog: number;
	deletedItems: number;
	deletedMcpRead: number;
	deletedRunEvents: number;
	deletedRuns: number;
}

const PRUNE_BATCH = 500;

export async function cleanupOldData(env: Env): Promise<CleanupResult> {
	const db = env.DB;
	const now = Math.floor(Date.now() / 1000);

	// Load configurable thresholds (silently fall through to defaults on error).
	const [plRow, itemsRow, runsRow] = await Promise.all([
		db.prepare("SELECT value FROM config WHERE key = 'cleanup_post_log_days'").first<{ value: string }>(),
		db.prepare("SELECT value FROM config WHERE key = 'cleanup_items_days'").first<{ value: string }>(),
		db.prepare("SELECT value FROM config WHERE key = 'cleanup_runs_days'").first<{ value: string }>(),
	]);

	const postLogDays    = parseInt(plRow?.value    ?? '') || 90;
	const itemsDays      = parseInt(itemsRow?.value ?? '') || ITEM_RETENTION_DAYS;
	const workflowDays   = parseInt(runsRow?.value  ?? '') || 30;

	const postLogCutoff  = now - postLogDays   * 86400;
	const itemsCutoff    = now - itemsDays     * 86400;
	const runsCutoff     = now - workflowDays  * 86400;

	// Prune items in batches (the first backlog sweep can be large): each
	// batch removes its mcp_read markers, the item rows, and the Vectorize
	// embeddings, so nothing outlives the post it came from.
	let deletedItems = 0;
	let deletedMcpRead = 0;
	for (;;) {
		const stale = await db
			.prepare('SELECT id FROM items WHERE fetched_at < ? LIMIT ?')
			.bind(itemsCutoff, PRUNE_BATCH)
			.all<{ id: string }>();
		if (stale.results.length === 0) break;
		const ids = stale.results.map((row) => row.id);
		const placeholders = ids.map(() => '?').join(',');

		const mcpReadResult = await db
			.prepare(`DELETE FROM mcp_read WHERE item_id IN (${placeholders})`)
			.bind(...ids)
			.run();
		// fetched_at stays in the predicate: the same item id can exist in
		// another feed as a fresh copy, which must survive.
		const itemsResult = await db
			.prepare(`DELETE FROM items WHERE fetched_at < ? AND id IN (${placeholders})`)
			.bind(itemsCutoff, ...ids)
			.run();
		await deleteItemEmbeddings(env, ids);

		deletedMcpRead += mcpReadResult.meta.rows_written;
		deletedItems += itemsResult.meta.rows_written;
		if (ids.length < PRUNE_BATCH) break;
	}

	// Remaining deletes are independent; run them concurrently.
	const [plResult, eventsResult, runsResult] = await Promise.all([
		db.prepare('DELETE FROM post_log WHERE posted_at < ?').bind(postLogCutoff).run(),
		// Events must be deleted before their parent run rows (FK-style ordering).
		db.prepare(
			'DELETE FROM workflow_run_events WHERE run_id IN (SELECT id FROM workflow_runs WHERE finished_at IS NOT NULL AND finished_at < ?)',
		).bind(runsCutoff).run(),
		db.prepare(
			'DELETE FROM workflow_runs WHERE finished_at IS NOT NULL AND finished_at < ?',
		).bind(runsCutoff).run(),
	]);

	const result: CleanupResult = {
		deletedPostLog:   plResult.meta.rows_written,
		deletedItems,
		deletedMcpRead,
		deletedRunEvents: eventsResult.meta.rows_written,
		deletedRuns:      runsResult.meta.rows_written,
	};

	const total = result.deletedPostLog + result.deletedItems + result.deletedMcpRead + result.deletedRunEvents + result.deletedRuns;
	console.log(`[Cleanup] Pruned ${total} rows (post_log=${result.deletedPostLog}, items=${result.deletedItems}, mcp_read=${result.deletedMcpRead}, run_events=${result.deletedRunEvents}, runs=${result.deletedRuns})`);

	return result;
}
