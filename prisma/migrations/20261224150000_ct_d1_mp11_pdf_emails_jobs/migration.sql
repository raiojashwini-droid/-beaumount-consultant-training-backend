-- D1-MP11: Certificate PDF generation tracking, authoritative email delivery ledger,
-- and DB-backed cron job locks and execution history.
-- Strictly additive: new nullable/defaulted columns on ct_certificates and three new tables
-- with indexes and RESTRICT foreign keys. No existing rows, columns or tables are dropped or truncated.

-- AlterTable
ALTER TABLE `ct_certificates` ADD COLUMN `issuer_name` VARCHAR(150) NULL,
    ADD COLUMN `pdf_attempts` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `pdf_generated_at` DATETIME(3) NULL,
    ADD COLUMN `pdf_last_error` VARCHAR(255) NULL,
    ADD COLUMN `pdf_locked_until` DATETIME(3) NULL,
    ADD COLUMN `pdf_next_retry_at` DATETIME(3) NULL,
    ADD COLUMN `pdf_status` ENUM('pending', 'processing', 'generated', 'failed') NOT NULL DEFAULT 'pending';

-- CreateTable
CREATE TABLE `ct_email_deliveries` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `notification_type` VARCHAR(60) NOT NULL,
    `recipient_user_id` VARCHAR(36) NULL,
    `recipient_email` VARCHAR(254) NULL,
    `recipient_role` VARCHAR(30) NOT NULL,
    `subject` VARCHAR(255) NOT NULL,
    `entity_type` VARCHAR(50) NOT NULL,
    `entity_id` VARCHAR(36) NOT NULL,
    `certificate_id` VARCHAR(36) NULL,
    `assignment_id` VARCHAR(36) NULL,
    `course_id` VARCHAR(36) NULL,
    `idempotency_key` VARCHAR(160) NOT NULL,
    `scheduled_for` DATETIME(3) NOT NULL,
    `status` ENUM('pending', 'processing', 'sent', 'failed', 'retry_scheduled', 'cancelled', 'skipped') NOT NULL DEFAULT 'pending',
    `skip_reason` VARCHAR(50) NULL,
    `attempt_count` INTEGER NOT NULL DEFAULT 0,
    `max_attempts` INTEGER NOT NULL DEFAULT 5,
    `last_attempt_at` DATETIME(3) NULL,
    `next_retry_at` DATETIME(3) NULL,
    `failure_reason` VARCHAR(500) NULL,
    `provider_message_id` VARCHAR(255) NULL,
    `sent_at` DATETIME(3) NULL,
    `locked_until` DATETIME(3) NULL,
    `payload_json` TEXT NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ct_email_deliveries_idempotency_key_key`(`idempotency_key`),
    INDEX `ct_email_deliveries_status_next_retry_at_scheduled_for_idx`(`status`, `next_retry_at`, `scheduled_for`),
    INDEX `ct_email_deliveries_status_locked_until_idx`(`status`, `locked_until`),
    INDEX `ct_email_deliveries_organisation_id_created_at_idx`(`organisation_id`, `created_at`),
    INDEX `ct_email_deliveries_certificate_id_idx`(`certificate_id`),
    INDEX `ct_email_deliveries_assignment_id_idx`(`assignment_id`),
    INDEX `ct_email_deliveries_course_id_idx`(`course_id`),
    INDEX `ct_email_deliveries_recipient_user_id_idx`(`recipient_user_id`),
    INDEX `ct_email_deliveries_notification_type_status_idx`(`notification_type`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_job_locks` (
    `job_name` VARCHAR(80) NOT NULL,
    `owner_id` VARCHAR(100) NOT NULL,
    `locked_until` DATETIME(3) NOT NULL,
    `last_run_id` VARCHAR(36) NULL,
    `last_run_at` DATETIME(3) NULL,
    `last_status` ENUM('running', 'succeeded', 'failed', 'skipped_locked') NULL,
    `updated_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`job_name`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_job_runs` (
    `id` VARCHAR(36) NOT NULL,
    `job_name` VARCHAR(80) NOT NULL,
    `trigger_source` VARCHAR(30) NOT NULL,
    `triggered_by_user_id` VARCHAR(36) NULL,
    `instance_id` VARCHAR(100) NOT NULL,
    `timezone` VARCHAR(64) NOT NULL,
    `run_date` DATE NOT NULL,
    `status` ENUM('running', 'succeeded', 'failed', 'skipped_locked') NOT NULL DEFAULT 'running',
    `started_at` DATETIME(3) NOT NULL,
    `finished_at` DATETIME(3) NULL,
    `duration_ms` INTEGER NULL,
    `summary_json` TEXT NULL,
    `error_code` VARCHAR(100) NULL,
    `error_message` VARCHAR(500) NULL,

    INDEX `ct_job_runs_job_name_started_at_idx`(`job_name`, `started_at`),
    INDEX `ct_job_runs_status_started_at_idx`(`status`, `started_at`),
    INDEX `ct_job_runs_triggered_by_user_id_idx`(`triggered_by_user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `ct_certificates_pdf_status_pdf_next_retry_at_idx` ON `ct_certificates`(`pdf_status`, `pdf_next_retry_at`);

-- AddForeignKey
ALTER TABLE `ct_email_deliveries` ADD CONSTRAINT `ct_email_deliveries_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_email_deliveries` ADD CONSTRAINT `ct_email_deliveries_recipient_user_id_fkey` FOREIGN KEY (`recipient_user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_email_deliveries` ADD CONSTRAINT `ct_email_deliveries_certificate_id_fkey` FOREIGN KEY (`certificate_id`) REFERENCES `ct_certificates`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_email_deliveries` ADD CONSTRAINT `ct_email_deliveries_assignment_id_fkey` FOREIGN KEY (`assignment_id`) REFERENCES `ct_training_assignments`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_email_deliveries` ADD CONSTRAINT `ct_email_deliveries_course_id_fkey` FOREIGN KEY (`course_id`) REFERENCES `ct_courses`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_job_runs` ADD CONSTRAINT `ct_job_runs_triggered_by_user_id_fkey` FOREIGN KEY (`triggered_by_user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;
