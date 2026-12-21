import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';
import { configDefaults } from 'vitest/config';

export default defineWorkersConfig({
	test: {
		exclude: [...configDefaults.exclude, '**/.claude/**',
			// Node-only spec (node:sqlite + fs); runs under vitest.unit.config.mts.
			'**/test/migrations.spec.ts'],
		poolOptions: {
			workers: {
				wrangler: { configPath: './wrangler.test.jsonc' },
			},
		},
	},
});
