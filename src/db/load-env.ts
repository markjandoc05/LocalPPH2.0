// Load .env, .env.local, etc. the same way Next.js does, for scripts run with
// tsx or drizzle-kit outside Next.js. Variables already set (for example by
// Dokploy in production) are never overridden.
import { loadEnvConfig } from '@next/env';

loadEnvConfig(process.cwd());
