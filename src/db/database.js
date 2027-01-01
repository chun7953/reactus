// src/db/database.js

import pg from 'pg';
import config, { DEFAULT_DB_POOL_MAX, parseDbPoolMax } from '../config.js';
import { databaseConnectionOptions } from './connectionOptions.js';
import { migrateDatabase } from './migrateDatabase.js';

const { Pool } = pg;

const DB_CONNECTION_TIMEOUT_MS = 15000;
const DB_CONNECT_ATTEMPTS = 3;
const DB_RETRY_BASE_DELAY_MS = 1000;
const LEGACY_CALENDAR_CLAIM_MIGRATION = 'calendar_claims_pre_public_v1';

function createPool(connectionString, max = DEFAULT_DB_POOL_MAX) {
    const result = new Pool({
        ...databaseConnectionOptions(connectionString),
        // Reactus is a long-running Fly machine. Closing every idle client after
        // 10 seconds forced the next request to establish a brand-new Supabase
        // connection, and those reconnects could intermittently time out. Keep
        // established clients alive and let TCP keepalive detect dead sockets.
        idleTimeoutMillis: 0,
        connectionTimeoutMillis: DB_CONNECTION_TIMEOUT_MS,
        keepAlive: true,
        keepAliveInitialDelayMillis: 10000,
        max,
        application_name: 'reactus',
    });

    result.on('error', (err) => {
        console.error('Unexpected error on idle database client', err);
    });
    return result;
}

export async function queryWithRetry(db, sql, {
    attempts = DB_CONNECT_ATTEMPTS,
    baseDelayMs = DB_RETRY_BASE_DELAY_MS,
    onRetry = ({ attempt, delayMs, error }) => {
        console.warn(
            `Database connection attempt ${attempt}/${attempts} failed; retrying in ${delayMs}ms: ${error.message}`,
        );
    },
} = {}) {
    if (!Number.isInteger(attempts) || attempts < 1) {
        throw new RangeError('attempts must be a positive integer');
    }

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            return await db.query(sql);
        } catch (error) {
            if (attempt === attempts) throw error;

            const delayMs = baseDelayMs * attempt;
            onRetry({ attempt, delayMs, error });
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }
    }
}

async function migrateLegacyCalendarClaims(db, { allowBootstrap = true } = {}) {
    const client = await db.connect();
    let transactionOpen = false;
    try {
        await client.query('BEGIN');
        transactionOpen = true;
        const applied = await client.query(
            'SELECT 1 FROM schema_migrations WHERE name = $1 FOR UPDATE',
            [LEGACY_CALENDAR_CLAIM_MIGRATION],
        );
        if (applied.rowCount === 0) {
            if (allowBootstrap) {
                const existingClaims = await client.query(
                    'SELECT COUNT(*)::INTEGER AS count FROM calendar_claims',
                );
                if (Number(existingClaims.rows?.[0]?.count || 0) === 0) {
                    await client.query(
                        `WITH existing_calendar_ids AS (
                            SELECT guild_id, calendar_id
                            FROM calendar_monitors
                            WHERE calendar_id IS NOT NULL AND BTRIM(calendar_id) <> ''
                            UNION
                            SELECT guild_id, main_calendar_id AS calendar_id
                            FROM guild_configs
                            WHERE main_calendar_id IS NOT NULL AND BTRIM(main_calendar_id) <> ''
                        )
                        INSERT INTO calendar_claims
                            (guild_id, calendar_id, verified_at, verification_method)
                        SELECT guild_id, calendar_id, CURRENT_TIMESTAMP, 'legacy_pre_public'
                        FROM existing_calendar_ids
                        ON CONFLICT (guild_id, calendar_id) DO NOTHING`,
                    );
                }
            }
            await client.query(
                'INSERT INTO schema_migrations (name) VALUES ($1)',
                [LEGACY_CALENDAR_CLAIM_MIGRATION],
            );
        }
        await client.query('COMMIT');
        transactionOpen = false;
    } catch (error) {
        if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }
}

async function createTables(db) {
    await db.query(`CREATE TABLE IF NOT EXISTS reactions ( guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, emojis TEXT NOT NULL, trigger TEXT NOT NULL, PRIMARY KEY (guild_id, channel_id, trigger) );`);
    await db.query(`CREATE TABLE IF NOT EXISTS announcements ( guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, message TEXT NOT NULL, PRIMARY KEY (guild_id, channel_id) );`);
    await db.query(`CREATE TABLE IF NOT EXISTS calendar_monitors ( id SERIAL PRIMARY KEY, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, calendar_id TEXT NOT NULL, trigger_keyword TEXT NOT NULL, mention_role TEXT, UNIQUE (guild_id, channel_id, trigger_keyword) );`);
    await db.query(`CREATE TABLE IF NOT EXISTS guild_configs ( guild_id TEXT PRIMARY KEY, main_calendar_id TEXT, giveaway_manager_roles TEXT[] );`);
    await db.query(`CREATE TABLE IF NOT EXISTS calendar_claims ( guild_id TEXT NOT NULL, calendar_id TEXT NOT NULL, verified_at TIMESTAMP WITH TIME ZONE, verification_method TEXT, challenge_token TEXT, challenge_expires_at TIMESTAMP WITH TIME ZONE, PRIMARY KEY (guild_id, calendar_id) );`);
    await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations ( name TEXT PRIMARY KEY, applied_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP NOT NULL );`);
    // Persistent calendar snapshots are database schema, not a second lazy DDL
    // owner in the web calendar cache implementation.
    await db.query(`CREATE TABLE IF NOT EXISTS web_calendar_snapshots (
        guild_id TEXT NOT NULL,
        forward_days INTEGER NOT NULL,
        past_days INTEGER NOT NULL,
        events JSONB NOT NULL,
        loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (guild_id, forward_days, past_days)
    );`);

    await db.query(`CREATE TABLE IF NOT EXISTS notified_events ( event_id TEXT PRIMARY KEY, notified_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP NOT NULL );`);
    await db.query(`CREATE TABLE IF NOT EXISTS giveaways ( message_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, prize TEXT NOT NULL, winner_count INTEGER NOT NULL DEFAULT 1, end_time TIMESTAMP WITH TIME ZONE NOT NULL, status TEXT NOT NULL DEFAULT 'RUNNING', winners TEXT[], participants TEXT[] DEFAULT '{}'::TEXT[], validation_fails INTEGER DEFAULT 0 );`);
    // A calendar event may create several Discord messages. Persist each
    // delivery claim BEFORE sending to survive crashes and parallel workers.
    // The historical table name is retained to preserve existing prize claims;
    // normal calendar posts and giveaways now use the same journal.
    await db.query(`CREATE TABLE IF NOT EXISTS calendar_giveaway_posts (
        delivery_id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'CLAIMED' CHECK (status IN ('CLAIMED', 'POSTED')),
        claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        claim_token UUID NOT NULL,
        message_id TEXT
    );`);
    await db.query(`ALTER TABLE calendar_giveaway_posts ENABLE ROW LEVEL SECURITY;`);
    await db.query(`CREATE TABLE IF NOT EXISTS scheduled_giveaways ( id SERIAL PRIMARY KEY, guild_id TEXT NOT NULL, prize TEXT NOT NULL, winner_count INTEGER NOT NULL DEFAULT 1, giveaway_channel_id TEXT NOT NULL, start_time TIMESTAMP WITH TIME ZONE, duration_hours NUMERIC, end_time TIMESTAMP WITH TIME ZONE, schedule_cron TEXT, confirmation_channel_id TEXT, confirmation_role_id TEXT );`);
    await db.query(`CREATE TABLE IF NOT EXISTS calendar_post_assets ( id UUID PRIMARY KEY, guild_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, data BYTEA NOT NULL, created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP NOT NULL, calendar_id TEXT, event_id TEXT, last_verified_at TIMESTAMP WITH TIME ZONE, last_checked_at TIMESTAMP WITH TIME ZONE, missing_since TIMESTAMP WITH TIME ZONE );`);
    await db.query(`CREATE TABLE IF NOT EXISTS web_admin_login_tokens ( token_hash TEXT PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL, expires_at TIMESTAMP WITH TIME ZONE NOT NULL, created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP NOT NULL );`);
    await db.query(`CREATE TABLE IF NOT EXISTS web_admin_sessions ( session_hash TEXT PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL, expires_at TIMESTAMP WITH TIME ZONE NOT NULL, created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP NOT NULL );`);
    await db.query(`ALTER TABLE calendar_post_assets ADD COLUMN IF NOT EXISTS calendar_id TEXT;`);
    await db.query(`ALTER TABLE calendar_post_assets ADD COLUMN IF NOT EXISTS event_id TEXT;`);
    await db.query(`ALTER TABLE calendar_post_assets ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMP WITH TIME ZONE;`);
    await db.query(`ALTER TABLE calendar_post_assets ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMP WITH TIME ZONE;`);
    await db.query(`ALTER TABLE calendar_post_assets ADD COLUMN IF NOT EXISTS missing_since TIMESTAMP WITH TIME ZONE;`);
    await db.query(`CREATE INDEX IF NOT EXISTS calendar_post_assets_owner_idx ON calendar_post_assets (guild_id, calendar_id, event_id) WHERE calendar_id IS NOT NULL AND event_id IS NOT NULL;`);
    await db.query(`CREATE INDEX IF NOT EXISTS calendar_post_assets_reconcile_idx ON calendar_post_assets (guild_id, last_checked_at, last_verified_at) WHERE calendar_id IS NOT NULL AND event_id IS NOT NULL;`);
    await db.query(`CREATE INDEX IF NOT EXISTS web_admin_login_tokens_expires_at_idx ON web_admin_login_tokens (expires_at);`);
    await db.query(`CREATE INDEX IF NOT EXISTS web_admin_sessions_expires_at_idx ON web_admin_sessions (expires_at);`);
    await db.query(`ALTER TABLE web_admin_login_tokens ENABLE ROW LEVEL SECURITY;`);
    await db.query(`ALTER TABLE web_admin_sessions ENABLE ROW LEVEL SECURITY;`);
    // These tables are internal to Reactus. No anon/authenticated API
    // policies: the bot connects as postgres (RLS-bypass), while Supabase's
    // Data API roles must not be able to inspect or modify internal state.
    await db.query(`ALTER TABLE web_calendar_snapshots ENABLE ROW LEVEL SECURITY;`);
    await db.query(`ALTER TABLE calendar_claims ENABLE ROW LEVEL SECURITY;`);
    await db.query(`ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;`);

    await db.query(`ALTER TABLE giveaways ADD COLUMN IF NOT EXISTS validation_fails INTEGER DEFAULT 0;`);
    console.log('✅ Tables checked/created successfully.');
}

export function createDatabaseManager({
    connectionString,
    migrationTargetConnectionString,
    poolMax = DEFAULT_DB_POOL_MAX,
    createPoolFn = createPool,
    createTablesFn = createTables,
    migrateDatabaseFn = migrateDatabase,
    migrateLegacyCalendarClaimsFn = migrateLegacyCalendarClaims,
    logger = console,
} = {}) {
    let pool;
    let initializationPromise;
    let closePromise;
    let closed = false;

    async function initializeOnce() {
        if (!connectionString) {
            throw new Error('DATABASE_URL environment variable not found. Bot cannot start.');
        }

        const resolvedPoolMax = parseDbPoolMax(poolMax);
        const isMigrating = Boolean(migrationTargetConnectionString && migrationTargetConnectionString !== connectionString);
        const sourcePool = createPoolFn(connectionString, isMigrating ? Math.min(2, resolvedPoolMax) : resolvedPoolMax);
        let targetPool;

        try {
            if (isMigrating) {
                targetPool = createPoolFn(migrationTargetConnectionString, resolvedPoolMax);
                await queryWithRetry(targetPool, 'SELECT NOW()');
                await createTablesFn(targetPool);

                const result = await migrateDatabaseFn(sourcePool, targetPool);
                if (result.migrated) {
                    logger.log('✅ Database migration completed:', result.counts);
                } else {
                    logger.log('✅ Database migration was already completed.');
                }
                await migrateLegacyCalendarClaimsFn(targetPool, {
                    // If the source already had the claims table, its current
                    // contents (including an intentionally empty/revoked set)
                    // are authoritative. Never recreate trust from settings.
                    allowBootstrap: result.copiedCalendarClaims !== true,
                });

                await sourcePool.end();
                pool = targetPool;
            } else {
                await queryWithRetry(sourcePool, 'SELECT NOW()');
                await createTablesFn(sourcePool);
                await migrateLegacyCalendarClaimsFn(sourcePool);
                pool = sourcePool;
            }

            logger.log('✅ PostgreSQL Database connected successfully.');
            return pool;
        } catch (error) {
            const pools = new Set([sourcePool, targetPool].filter(Boolean));
            await Promise.allSettled([...pools].map(candidate => candidate.end()));
            throw new Error('PostgreSQL initialization or migration failed.', { cause: error });
        }
    }

    function initializeDatabase() {
        if (pool) return Promise.resolve(pool);
        if (closed) return Promise.reject(new Error('Database manager is closed.'));
        if (initializationPromise) return initializationPromise;
        if (closePromise) return Promise.reject(new Error('Database manager is closing.'));

        const pending = initializeOnce();
        initializationPromise = pending;
        pending.then(
            () => {
                if (initializationPromise === pending) initializationPromise = undefined;
            },
            () => {
                if (initializationPromise === pending) initializationPromise = undefined;
            },
        );
        return pending;
    }

    function closeDatabase() {
        if (closePromise) return closePromise;
        const pending = (async () => {
            closed = true;
            if (initializationPromise) {
                await initializationPromise.catch(() => {});
            }

            const activePool = pool;
            pool = undefined;
            if (!activePool) return false;

            await activePool.end();
            return true;
        })();

        closePromise = pending;
        pending.then(
            () => {
                if (closePromise === pending) closePromise = undefined;
            },
            () => {
                if (closePromise === pending) closePromise = undefined;
            },
        );
        return pending;
    }

    return { initializeDatabase, closeDatabase };
}

export async function checkDatabaseConnection() {
    const connectionString = config.database.migrationTargetConnectionString || config.database.connectionString;
    if (!connectionString) throw new Error('DATABASE_URL environment variable not found.');
    const pool = createPool(connectionString, 1);
    try {
        await queryWithRetry(pool, 'SELECT 1');
    } finally {
        await pool.end();
    }
}

const databaseManager = createDatabaseManager({
    connectionString: config.database.connectionString,
    migrationTargetConnectionString: config.database.migrationTargetConnectionString,
    poolMax: config.database.poolMax,
});

export const initializeDatabase = databaseManager.initializeDatabase;
export const closeDatabase = databaseManager.closeDatabase;
