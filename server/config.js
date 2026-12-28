// Runtime configuration, read once from environment variables.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const bool = (v, def = false) => (v === undefined || v === '' ? def : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));
const int = (v, def) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? def : Math.floor(Number(v)));
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

/** Builds the config; `overrides` (used by tests) win over the environment. */
export function loadConfig(overrides = {}, env = process.env) {
  const dataDir = overrides.dataDir || env.DATA_DIR || path.join(ROOT, 'data');
  return {
    port: int(env.PORT, 8080),
    host: env.HOST || '0.0.0.0',
    dataDir,
    dataFile: path.join(dataDir, 'warehouse.json'),
    authFile: path.join(dataDir, 'auth.json'),
    auditFile: path.join(dataDir, 'audit.log'),

    // Demo mode: sample data plus two well-known, protected demo accounts.
    demoMode: bool(env.DEMO_MODE),
    demoResetMinutes: int(env.DEMO_RESET_MINUTES, 0),
    seedDemo: bool(env.SEED_DEMO), // sample data on first boot without demo accounts

    // First boot: the admin account. Without ADMIN_PASSWORD a random one is generated and logged once.
    adminUsername: env.ADMIN_USERNAME || 'admin',
    adminPassword: env.ADMIN_PASSWORD || '',

    // Sessions and transport.
    sessionIdleHours: int(env.SESSION_IDLE_HOURS, 12),
    sessionMaxDays: int(env.SESSION_MAX_DAYS, 7),
    cookieSecure: bool(env.COOKIE_SECURE),
    trustProxy: bool(env.TRUST_PROXY),
    corsOrigins: list(env.CORS_ORIGINS),

    // Limits.
    apiRatePerMinute: int(env.API_RATE_PER_MINUTE, 600),
    maxBodyBytes: int(env.MAX_BODY_MB, 10) * 1024 * 1024,

    webhookUrl: env.WEBHOOK_URL || '',
    liveReload: bool(env.LIVE_RELOAD) || process.argv.includes('--live-reload'),
    ...overrides,
  };
}
