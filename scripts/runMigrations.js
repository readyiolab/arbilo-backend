/**
 * Safe, idempotent production MySQL migration runner.
 * Usage:
 *   npm run migrate            # applies missing tables, columns, backfills, and indexes
 *   npm run migrate:dry-run    # previews SQL actions without modifying production DB
 */

const mysql = require('mysql2/promise');
const { dbHost, dbUser, dbPass, dbName } = require('../config/dotenvConfig');

const DRY_RUN = process.argv.includes('--dry-run');

async function tableExists(conn, db, table) {
  const [rows] = await conn.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = ? AND table_name = ? LIMIT 1`,
    [db, table]
  );
  return rows.length > 0;
}

async function columnInfo(conn, db, table, column) {
  const [rows] = await conn.query(
    `SELECT column_name, is_nullable, column_type
     FROM information_schema.columns
     WHERE table_schema = ? AND table_name = ? AND column_name = ? LIMIT 1`,
    [db, table, column]
  );
  return rows[0] || null;
}

async function indexExists(conn, db, table, indexName) {
  const [rows] = await conn.query(
    `SELECT 1 FROM information_schema.statistics
     WHERE table_schema = ? AND table_name = ? AND index_name = ? LIMIT 1`,
    [db, table, indexName]
  );
  return rows.length > 0;
}

async function runStatement(conn, label, sql) {
  if (DRY_RUN) {
    console.log(`[DRY-RUN] ${label}:\n  ${sql}`);
    return;
  }
  await conn.query(sql);
  console.log(`[APPLIED] ${label}`);
}

async function ensureColumn(conn, db, table, column, definition) {
  if (!(await tableExists(conn, db, table))) {
    console.log(`[SKIP] Table ${table} does not exist (column ${column})`);
    return;
  }
  const existing = await columnInfo(conn, db, table, column);
  if (existing) {
    console.log(`[OK] ${table}.${column} already exists`);
    return;
  }
  await runStatement(
    conn,
    `Add ${table}.${column}`,
    `ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`
  );
}

async function ensureIndex(conn, db, table, indexName, columns) {
  if (!(await tableExists(conn, db, table))) {
    console.log(`[SKIP] Table ${table} does not exist (index ${indexName})`);
    return;
  }
  if (await indexExists(conn, db, table, indexName)) {
    console.log(`[OK] Index ${table}.${indexName} already exists`);
    return;
  }
  // Ensure every indexed column exists before creating the index
  for (const col of columns) {
    if (!(await columnInfo(conn, db, table, col))) {
      console.log(`[SKIP] ${table}.${col} missing — skipping index ${indexName}`);
      return;
    }
  }
  const colList = columns.map((c) => `\`${c}\``).join(', ');
  await runStatement(
    conn,
    `Create index ${table}.${indexName}`,
    `CREATE INDEX \`${indexName}\` ON \`${table}\` (${colList})`
  );
}

async function main() {
  if (!dbHost || !dbUser || !dbName) {
    console.error('Missing DB_HOST, DB_USER, or DB_NAME in environment (.env).');
    process.exit(1);
  }

  console.log(`Connecting to MySQL (${dbHost}/${dbName})${DRY_RUN ? ' [DRY-RUN]' : ''}...`);
  const conn = await mysql.createConnection({
    host: dbHost,
    user: dbUser,
    password: dbPass,
    database: dbName,
  });

  try {
    // 1. Additive columns on tbl_users
    await ensureColumn(conn, dbName, 'tbl_users', 'google_id', 'VARCHAR(255) NULL');
    await ensureColumn(conn, dbName, 'tbl_users', 'is_free_user', 'INT DEFAULT 1');
    await ensureColumn(conn, dbName, 'tbl_users', 'session_token', 'TEXT NULL');
    await ensureColumn(conn, dbName, 'tbl_users', 'subscription_type', 'VARCHAR(50) NULL');
    await ensureColumn(conn, dbName, 'tbl_users', 'subscription_status', 'VARCHAR(50) NULL');
    await ensureColumn(conn, dbName, 'tbl_users', 'subscription_start_date', 'DATE NULL');
    await ensureColumn(conn, dbName, 'tbl_users', 'subscription_end_date', 'DATE NULL');
    await ensureColumn(conn, dbName, 'tbl_users', 'trial_end_date', 'DATE NULL');

    // Make password nullable for Google OAuth users if currently NOT NULL
    const pwdCol = await columnInfo(conn, dbName, 'tbl_users', 'password');
    if (pwdCol && pwdCol.is_nullable === 'NO') {
      await runStatement(
        conn,
        'Make tbl_users.password nullable for Google OAuth',
        'ALTER TABLE `tbl_users` MODIFY COLUMN `password` VARCHAR(255) NULL'
      );
    } else if (pwdCol) {
      console.log('[OK] tbl_users.password is already nullable');
    }

    // 2. Session tracking columns on tbl_login_activity
    await ensureColumn(conn, dbName, 'tbl_login_activity', 'login_time', 'DATETIME NULL');
    await ensureColumn(conn, dbName, 'tbl_login_activity', 'logout_time', 'DATETIME NULL');
    await ensureColumn(conn, dbName, 'tbl_login_activity', 'login_date', 'DATE NULL');

    // 3. Ensure tbl_support_tickets & tbl_feedback tables exist
    await runStatement(
      conn,
      'Ensure tbl_support_tickets exists',
      `CREATE TABLE IF NOT EXISTS \`tbl_support_tickets\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`name\` VARCHAR(255),
        \`email\` VARCHAR(255),
        \`subject\` VARCHAR(255),
        \`message\` TEXT,
        \`status\` VARCHAR(50) DEFAULT 'open',
        \`created_at\` DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
    );

    await runStatement(
      conn,
      'Ensure tbl_feedback exists',
      `CREATE TABLE IF NOT EXISTS \`tbl_feedback\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`name\` VARCHAR(255),
        \`email\` VARCHAR(255),
        \`rating\` INT,
        \`message\` TEXT,
        \`created_at\` DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
    );

    // 4. Safely backfill from legacy unprefixed tables if tbl_* is empty
    if (!DRY_RUN) {
      if (await tableExists(conn, dbName, 'support_tickets')) {
        const [[{ cnt }]] = await conn.query('SELECT COUNT(*) AS cnt FROM `tbl_support_tickets`');
        if (cnt === 0) {
          const [res] = await conn.query(
            `INSERT INTO \`tbl_support_tickets\` (\`name\`, \`email\`, \`subject\`, \`message\`, \`status\`, \`created_at\`)
             SELECT \`name\`, \`email\`, \`subject\`, \`message\`, \`status\`, \`created_at\` FROM \`support_tickets\``
          );
          console.log(`[BACKFILLED] Copied ${res.affectedRows} rows from support_tickets -> tbl_support_tickets`);
        }
      }
      if (await tableExists(conn, dbName, 'feedback')) {
        const [[{ cnt }]] = await conn.query('SELECT COUNT(*) AS cnt FROM `tbl_feedback`');
        if (cnt === 0) {
          const [res] = await conn.query(
            `INSERT INTO \`tbl_feedback\` (\`name\`, \`email\`, \`rating\`, \`message\`, \`created_at\`)
             SELECT \`name\`, \`email\`, \`rating\`, \`message\`, \`created_at\` FROM \`feedback\``
          );
          console.log(`[BACKFILLED] Copied ${res.affectedRows} rows from feedback -> tbl_feedback`);
        }
      }
    }

    // 5. Idempotent performance indexes
    const indexes = [
      ['tbl_users', 'idx_users_email', ['email']],
      ['tbl_users', 'idx_users_google_id', ['google_id']],
      ['tbl_users', 'idx_users_is_free', ['is_free_user']],
      ['tbl_users', 'idx_users_is_active', ['is_active']],
      ['tbl_users', 'idx_users_subscription_status', ['subscription_status']],
      ['tbl_users', 'idx_users_trial_end', ['trial_end_date']],
      ['tbl_admins', 'idx_admins_email', ['email']],
      ['tbl_login_activity', 'idx_login_activity_user_id', ['user_id']],
      ['tbl_login_activity', 'idx_login_activity_login_date', ['login_date']],
      ['tbl_login_activity', 'idx_login_activity_user_date', ['user_id', 'login_date']],
      ['tbl_blogs', 'idx_blogs_status', ['status']],
      ['tbl_blogs', 'idx_blogs_published_at', ['published_at']],
      ['tbl_blogs', 'idx_blogs_status_published', ['status', 'published_at']],
      ['tbl_comments', 'idx_comments_blog_id', ['blog_id']],
      ['tbl_newsletter_subscribers', 'idx_newsletter_email', ['email']],
      ['tbl_newsletter_subscribers', 'idx_newsletter_subscription_token', ['subscription_token']],
      ['tbl_newsletter_subscribers', 'idx_newsletter_unsubscribe_token', ['unsubscribe_token']],
      ['tbl_newsletter_subscribers', 'idx_newsletter_is_active', ['is_active']],
      ['tbl_support_tickets', 'idx_support_created', ['created_at']],
      ['tbl_support_tickets', 'idx_support_status', ['status']],
      ['tbl_feedback', 'idx_feedback_created', ['created_at']],
    ];

    for (const [table, idxName, cols] of indexes) {
      await ensureIndex(conn, dbName, table, idxName, cols);
    }

    console.log(DRY_RUN ? '\nDry-run complete (no DB changes made).' : '\nMigration complete!');
  } finally {
    await conn.end();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
