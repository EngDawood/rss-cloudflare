import type { ChannelSource } from '../../../types/telegram';

/**
 * Pause/resume planning for one Telegram subscription (#79, builds on #40).
 *
 * The backend already supports pausing: `telegram_subscriptions.enabled`
 * exists, `setTelegramSubscriptionEnabled` flips it, and the cron/queue path
 * only loads `enabled = 1` subscriptions — so a paused source simply stops
 * posting while its format settings stay in D1. This module is the pure
 * decision layer shared by the bot commands (/pause, /resume) and the
 * dashboard action API, so both surfaces agree on what "already paused",
 * "already active" and "not found" mean. Callers do the actual write.
 */

export type SubscriptionTogglePlan =
	| { kind: 'not-found' }
	| { kind: 'already'; source: ChannelSource }
	| { kind: 'change'; source: ChannelSource };

/**
 * Find the subscribed source a user typed, mirroring /unsub's matching:
 * the parsed source value (`@natgeo` → `natgeo`, a feed URL as-is), or the
 * raw ref with a leading `@`/`#` stripped.
 */
export function findSubscriptionSource(
	sources: ChannelSource[],
	sourceRef: string,
	parsedValue: string | null,
): ChannelSource | undefined {
	const stripped = sourceRef.replace(/^[@#]/, '');
	return sources.find(
		(s) => (parsedValue !== null && s.value === parsedValue) || s.value === stripped || s.value === sourceRef,
	);
}

/** Decide what /pause (enabled=false) or /resume (enabled=true) should do. */
export function planSubscriptionToggle(
	sources: ChannelSource[],
	sourceRef: string,
	parsedValue: string | null,
	enabled: boolean,
): SubscriptionTogglePlan {
	const source = findSubscriptionSource(sources, sourceRef, parsedValue);
	if (!source) return { kind: 'not-found' };
	if (source.enabled === enabled) return { kind: 'already', source };
	return { kind: 'change', source };
}

export type SubscriptionEnabledPlan = { kind: 'not-found' | 'already' | 'change' };

/**
 * Same decision for the dashboard action API, which addresses a subscription
 * by (channelId, feedId) instead of by typed source ref.
 */
export function planSubscriptionEnabledChange(
	subs: { feed_id: string; enabled: number }[],
	feedId: string,
	enabled: boolean,
): SubscriptionEnabledPlan {
	const sub = subs.find((s) => s.feed_id === feedId);
	if (!sub) return { kind: 'not-found' };
	if ((sub.enabled === 1) === enabled) return { kind: 'already' };
	return { kind: 'change' };
}
