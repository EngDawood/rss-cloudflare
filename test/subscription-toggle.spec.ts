import { describe, it, expect, vi } from 'vitest';
import { planSubscriptionToggle, planSubscriptionEnabledChange } from '../workers/services/telegram-bot/helpers/subscription-toggle';
import { registerSubscriptionCommands } from '../workers/services/telegram-bot/commands/subscription-commands';
import { handleActionApi } from '../workers/routes/action-api';
import type { ChannelSource } from '../workers/types/telegram';

/**
 * Pause/resume a subscription without /unsub (#79, builds on #40).
 * The D1 flag already existed; these tests pin the new surfaces — bot
 * /pause + /resume and the dashboard set_subscription_enabled action —
 * to that single flag, including the already-paused / already-active /
 * unknown-source replies. D1 and the bot API are faked; no network.
 */

const CHANNEL_ID = '-100123';

function fakeDb() {
	const channel = {
		id: CHANNEL_ID, name: 'My Channel', enabled: 1,
		check_interval_minutes: 60, default_format: null,
		last_check_timestamp: 0, created_at: 0,
	};
	const feeds: Record<string, object> = {
		f1: { id: 'f1', source_type: 'instagram_user', source_value: 'natgeo' },
		f2: { id: 'f2', source_type: 'rss_url', source_value: 'https://example.com/feed.xml' },
	};
	const subs = [
		{ id: 's1', feed_id: 'f1', channel_id: CHANNEL_ID, media_filter: 'all', format: '{"caption":true}', enabled: 1, created_at: 0 },
		{ id: 's2', feed_id: 'f2', channel_id: CHANNEL_ID, media_filter: 'all', format: null, enabled: 0, created_at: 0 },
	];
	const updates: unknown[][] = [];
	const db = {
		prepare(sql: string) {
			let binds: unknown[] = [];
			return {
				bind(...args: unknown[]) { binds = args; return this; },
				async first() {
					if (sql.includes('FROM channels WHERE id')) return binds[0] === CHANNEL_ID ? channel : null;
					if (sql.includes('FROM feeds WHERE id')) return feeds[binds[0] as string] ?? null;
					return null;
				},
				async all() {
					if (sql.includes('FROM telegram_subscriptions')) {
						return { results: subs.filter((s) => s.channel_id === binds[0]) };
					}
					if (sql.includes('FROM channels')) return { results: [channel] };
					return { results: [] };
				},
				async run() {
					if (sql.startsWith('UPDATE telegram_subscriptions SET enabled')) {
						updates.push(binds);
						const sub = subs.find((s) => s.channel_id === binds[1] && s.feed_id === binds[2]);
						if (sub) sub.enabled = binds[0] as number;
					}
					return { meta: { rows_written: 1 } };
				},
			};
		},
	};
	return { db: db as unknown as D1Database, subs, updates };
}

function fakeBot() {
	const handlers = new Map<string, (ctx: any) => Promise<void>>();
	const bot = {
		command(name: string, handler: (ctx: any) => Promise<void>) { handlers.set(name, handler); },
		api: {
			async getChat() { return { id: Number(CHANNEL_ID), title: 'My Channel' }; },
			async getMe() { return { id: 999 }; },
			async getChatMember() { return { status: 'administrator' }; },
		},
	};
	return { bot: bot as any, handlers };
}

async function runBotCommand(command: string, match: string) {
	const { db, subs, updates } = fakeDb();
	const { bot, handlers } = fakeBot();
	const env = { DB: db, ADMIN_TELEGRAM_ID: '1' } as unknown as Env;
	registerSubscriptionCommands(bot, env, {} as KVNamespace);
	const replies: string[] = [];
	const ctx = {
		match,
		reply: vi.fn(async (text: string) => { replies.push(text); }),
	};
	await handlers.get(command)!(ctx);
	return { replies, subs, updates };
}

describe('planSubscriptionToggle', () => {
	const sources: ChannelSource[] = [
		{ id: 'f1', type: 'instagram_user', value: 'natgeo', mediaFilter: 'all', enabled: true },
		{ id: 'f2', type: 'rss_url', value: 'https://example.com/feed.xml', mediaFilter: 'all', enabled: false },
	];

	it('plans a change, an already-state, and a not-found', () => {
		expect(planSubscriptionToggle(sources, '@natgeo', 'natgeo', false).kind).toBe('change');
		expect(planSubscriptionToggle(sources, '@natgeo', 'natgeo', true).kind).toBe('already');
		expect(planSubscriptionToggle(sources, 'https://example.com/feed.xml', null, true).kind).toBe('change');
		expect(planSubscriptionToggle(sources, '@unknown', 'unknown', false).kind).toBe('not-found');
	});

	it('plans dashboard changes by feedId', () => {
		const subs = [{ feed_id: 'f1', enabled: 1 }, { feed_id: 'f2', enabled: 0 }];
		expect(planSubscriptionEnabledChange(subs, 'f1', false).kind).toBe('change');
		expect(planSubscriptionEnabledChange(subs, 'f2', false).kind).toBe('already');
		expect(planSubscriptionEnabledChange(subs, 'nope', true).kind).toBe('not-found');
	});
});

describe('bot /pause and /resume', () => {
	it('/pause flips enabled to 0 and keeps the row (format settings survive)', async () => {
		const { replies, subs, updates } = await runBotCommand('pause', '@mychannel @natgeo');
		expect(updates).toEqual([[0, CHANNEL_ID, 'f1']]);
		expect(subs[0].enabled).toBe(0);
		expect(subs[0].format).toBe('{"caption":true}');
		expect(replies[0]).toContain('Paused');
		expect(replies[0]).toContain('format settings kept');
	});

	it('/resume flips a paused source back to 1', async () => {
		const { replies, subs, updates } = await runBotCommand('resume', '@mychannel https://example.com/feed.xml');
		expect(updates).toEqual([[1, CHANNEL_ID, 'f2']]);
		expect(subs[1].enabled).toBe(1);
		expect(replies[0]).toContain('Resumed');
	});

	it('pausing an already-paused source replies clearly and writes nothing', async () => {
		const { replies, updates } = await runBotCommand('pause', '@mychannel https://example.com/feed.xml');
		expect(updates).toEqual([]);
		expect(replies[0]).toContain('already paused');
	});

	it('an unknown source replies clearly and writes nothing', async () => {
		const { replies, updates } = await runBotCommand('pause', '@mychannel @unknown');
		expect(updates).toEqual([]);
		expect(replies[0]).toContain('not found');
	});
});

describe('action API set_subscription_enabled', () => {
	async function callAction(params: object) {
		const { db, subs, updates } = fakeDb();
		const c = {
			env: { DB: db, MCP_AUTH_TOKEN: 'test-token' },
			req: {
				header: (name: string) => (name === 'Authorization' ? 'Bearer test-token' : undefined),
				query: () => null,
				json: async () => ({ action: 'set_subscription_enabled', params }),
			},
			json: (data: unknown, status = 200) => ({ data, status }),
		};
		const res = await handleActionApi(c as any) as unknown as { data: any; status: number };
		return { res, subs, updates };
	}

	it('flips the same flag the bot flips', async () => {
		const { res, subs, updates } = await callAction({ channelId: CHANNEL_ID, feedId: 'f1', enabled: false });
		expect(res.status).toBe(200);
		expect(res.data.data).toEqual({ success: true, enabled: false, already: false });
		expect(updates).toEqual([[0, CHANNEL_ID, 'f1']]);
		expect(subs[0].enabled).toBe(0);
	});

	it('reports already-paused without writing, and 404s an unknown subscription', async () => {
		const already = await callAction({ channelId: CHANNEL_ID, feedId: 'f2', enabled: false });
		expect(already.res.data.data.already).toBe(true);
		expect(already.updates).toEqual([]);

		const missing = await callAction({ channelId: CHANNEL_ID, feedId: 'nope', enabled: true });
		expect(missing.res.status).toBe(404);
	});

	it('rejects a non-boolean enabled', async () => {
		const { res } = await callAction({ channelId: CHANNEL_ID, feedId: 'f1', enabled: 'no' });
		expect(res.status).toBe(400);
	});
});
