import type { Context } from 'hono';
import { Bot } from 'grammy';

type HonoEnv = { Bindings: Env };

export const BOT_COMMANDS = [
	{ command: 'start', description: 'Show all commands' },
	{ command: 'help', description: 'How to use the bot' },
	{ command: 'add', description: 'Register a channel, or /add me for this chat' },
	{ command: 'sub', description: 'Subscribe to a source: /sub @channel @iguser' },
	{ command: 'unsub', description: 'Unsubscribe from a source' },
	{ command: 'pause', description: 'Pause a subscription, keeping its settings' },
	{ command: 'resume', description: 'Resume a paused subscription' },
	{ command: 'list', description: 'List all subscriptions' },
	{ command: 'channels', description: 'List & manage channels' },
	{ command: 'status', description: 'Status overview' },
	{ command: 'seed', description: 'Mark source(s) as read' },
	{ command: 'delay', description: 'Set check interval in minutes' },
	{ command: 'set', description: 'Source format settings' },
	{ command: 'set_default', description: 'Bot/channel default format, or default delay' },
	{ command: 'enable', description: 'Enable a channel' },
	{ command: 'disable', description: 'Disable a channel' },
	{ command: 'chats', description: 'List named chats (post targets)' },
	{ command: 'addchat', description: 'Add/update a named chat: /addchat name @user' },
	{ command: 'rmchat', description: 'Remove a named chat' },
	{ command: 'defaultchat', description: 'Set the default named chat' },
	{ command: 'test', description: 'Fetch & send latest post' },
	{ command: 'debug', description: 'Test Instagram connectivity' },
	{ command: 'setup', description: 'Sync bot commands & menu' },
	{ command: 'telegraph', description: 'Configure Telegraph Instant View' },
	{ command: 'ai', description: 'Configure AI summary settings' },
	{ command: 'folo', description: 'Configure Folo webhook integrations' },
	{ command: 'cancel', description: 'Cancel current action' },
];

export async function handleSetup(c: Context<HonoEnv>): Promise<Response> {
	const bot = new Bot(c.env.TELEGRAM_BOT_TOKEN);

	await bot.api.setMyCommands(BOT_COMMANDS);
	await bot.api.setChatMenuButton({ menu_button: { type: 'commands' } });

	return c.json({ ok: true, commands: BOT_COMMANDS.length });
}
