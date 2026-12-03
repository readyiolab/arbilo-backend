-- Safe, idempotent production MySQL migration for Arbilo
-- Safe to run multiple times on a live production database:
--   1. Adds missing columns only if absent (never drops or overwrites data)
--   2. Makes tbl_users.password nullable only if currently NOT NULL
--   3. Creates tbl_support_tickets & tbl_feedback and backfills legacy unprefixed tables if empty
--   4. Adds missing indexes only if table + columns exist and index does not exist

DELIMITER //

DROP PROCEDURE IF EXISTS arbilo_ensure_column //
CREATE PROCEDURE arbilo_ensure_column(
  IN p_table VARCHAR(64),
  IN p_column VARCHAR(64),
  IN p_definition VARCHAR(255)
)
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_name = p_table
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = p_table AND column_name = p_column
  ) THEN
    SET @ddl = CONCAT('ALTER TABLE `', p_table, '` ADD COLUMN `', p_column, '` ', p_definition);
    PREPARE stmt FROM @ddl;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
  END IF;
END //

DROP PROCEDURE IF EXISTS arbilo_ensure_index //
CREATE PROCEDURE arbilo_ensure_index(
  IN p_table VARCHAR(64),
  IN p_index VARCHAR(64),
  IN p_columns VARCHAR(255)
)
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_name = p_table
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.statistics
    WHERE table_schema = DATABASE() AND table_name = p_table AND index_name = p_index
  ) THEN
    SET @ddl = CONCAT('CREATE INDEX `', p_index, '` ON `', p_table, '` (', p_columns, ')');
    PREPARE stmt FROM @ddl;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
  END IF;
END //

DROP PROCEDURE IF EXISTS arbilo_make_password_nullable //
CREATE PROCEDURE arbilo_make_password_nullable()
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = DATABASE()
      AND table_name = 'tbl_users'
      AND column_name = 'password'
      AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE `tbl_users` MODIFY COLUMN `password` VARCHAR(255) NULL;
  END IF;
END //

DROP PROCEDURE IF EXISTS arbilo_backfill_legacy_support //
CREATE PROCEDURE arbilo_backfill_legacy_support()
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_name = 'support_tickets'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_name = 'tbl_support_tickets'
  ) THEN
    IF (SELECT COUNT(*) FROM `tbl_support_tickets`) = 0 THEN
      INSERT INTO `tbl_support_tickets` (`name`, `email`, `subject`, `message`, `status`, `created_at`)
      SELECT `name`, `email`, `subject`, `message`, `status`, `created_at` FROM `support_tickets`;
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_name = 'feedback'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_name = 'tbl_feedback'
  ) THEN
    IF (SELECT COUNT(*) FROM `tbl_feedback`) = 0 THEN
      INSERT INTO `tbl_feedback` (`name`, `email`, `rating`, `message`, `created_at`)
      SELECT `name`, `email`, `rating`, `message`, `created_at` FROM `feedback`;
    END IF;
  END IF;
END //

DELIMITER ;

-- 1. tbl_users schema alignment (safe additive changes)
CALL arbilo_ensure_column('tbl_users', 'google_id', 'VARCHAR(255) NULL');
CALL arbilo_ensure_column('tbl_users', 'is_free_user', 'INT DEFAULT 1');
CALL arbilo_ensure_column('tbl_users', 'session_token', 'TEXT NULL');
CALL arbilo_ensure_column('tbl_users', 'subscription_type', 'VARCHAR(50) NULL');
CALL arbilo_ensure_column('tbl_users', 'subscription_status', 'VARCHAR(50) NULL');
CALL arbilo_ensure_column('tbl_users', 'subscription_start_date', 'DATE NULL');
CALL arbilo_ensure_column('tbl_users', 'subscription_end_date', 'DATE NULL');
CALL arbilo_ensure_column('tbl_users', 'trial_end_date', 'DATE NULL');
CALL arbilo_make_password_nullable();

-- 2. tbl_login_activity session duration columns
CALL arbilo_ensure_column('tbl_login_activity', 'login_time', 'DATETIME NULL');
CALL arbilo_ensure_column('tbl_login_activity', 'logout_time', 'DATETIME NULL');
CALL arbilo_ensure_column('tbl_login_activity', 'login_date', 'DATE NULL');

-- 3. Support & feedback tables
CREATE TABLE IF NOT EXISTS `tbl_support_tickets` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `name` VARCHAR(255),
  `email` VARCHAR(255),
  `subject` VARCHAR(255),
  `message` TEXT,
  `status` VARCHAR(50) DEFAULT 'open',
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS `tbl_feedback` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `name` VARCHAR(255),
  `email` VARCHAR(255),
  `rating` INT,
  `message` TEXT,
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP
);

CALL arbilo_backfill_legacy_support();

-- 4. Performance indexes
CALL arbilo_ensure_index('tbl_users', 'idx_users_email', '`email`');
CALL arbilo_ensure_index('tbl_users', 'idx_users_google_id', '`google_id`');
CALL arbilo_ensure_index('tbl_users', 'idx_users_is_free', '`is_free_user`');
CALL arbilo_ensure_index('tbl_users', 'idx_users_is_active', '`is_active`');
CALL arbilo_ensure_index('tbl_users', 'idx_users_subscription_status', '`subscription_status`');
CALL arbilo_ensure_index('tbl_users', 'idx_users_trial_end', '`trial_end_date`');

CALL arbilo_ensure_index('tbl_admins', 'idx_admins_email', '`email`');

CALL arbilo_ensure_index('tbl_login_activity', 'idx_login_activity_user_id', '`user_id`');
CALL arbilo_ensure_index('tbl_login_activity', 'idx_login_activity_login_date', '`login_date`');
CALL arbilo_ensure_index('tbl_login_activity', 'idx_login_activity_user_date', '`user_id`, `login_date`');

CALL arbilo_ensure_index('tbl_blogs', 'idx_blogs_status', '`status`');
CALL arbilo_ensure_index('tbl_blogs', 'idx_blogs_published_at', '`published_at`');
CALL arbilo_ensure_index('tbl_blogs', 'idx_blogs_status_published', '`status`, `published_at`');
CALL arbilo_ensure_index('tbl_comments', 'idx_comments_blog_id', '`blog_id`');

CALL arbilo_ensure_index('tbl_newsletter_subscribers', 'idx_newsletter_email', '`email`');
CALL arbilo_ensure_index('tbl_newsletter_subscribers', 'idx_newsletter_subscription_token', '`subscription_token`');
CALL arbilo_ensure_index('tbl_newsletter_subscribers', 'idx_newsletter_unsubscribe_token', '`unsubscribe_token`');
CALL arbilo_ensure_index('tbl_newsletter_subscribers', 'idx_newsletter_is_active', '`is_active`');

CALL arbilo_ensure_index('tbl_support_tickets', 'idx_support_created', '`created_at`');
CALL arbilo_ensure_index('tbl_support_tickets', 'idx_support_status', '`status`');
CALL arbilo_ensure_index('tbl_feedback', 'idx_feedback_created', '`created_at`');

DROP PROCEDURE IF EXISTS arbilo_ensure_column;
DROP PROCEDURE IF EXISTS arbilo_ensure_index;
DROP PROCEDURE IF EXISTS arbilo_make_password_nullable;
DROP PROCEDURE IF EXISTS arbilo_backfill_legacy_support;
