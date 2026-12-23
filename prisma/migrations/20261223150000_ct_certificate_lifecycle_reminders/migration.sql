-- D1-MP6: Certificate lifecycle (validity, expiry, verification, revocation, renewal history)
-- and idempotent automatic renewal reminders.
-- Strictly additive: new nullable columns, one new table, new indexes/FKs. `booking_id` is relaxed
-- to NULL so e-learning certificates (issued after passing a course's quizzes) need no booking;
-- every existing row keeps its booking. No rows, tables or columns are dropped.

-- AlterTable
ALTER TABLE `ct_certificates` ADD COLUMN `completed_at` DATETIME(3) NULL,
    ADD COLUMN `course_id` VARCHAR(36) NULL,
    ADD COLUMN `expiry_date` DATE NULL,
    ADD COLUMN `revoke_reason` VARCHAR(500) NULL,
    ADD COLUMN `revoked_at` DATETIME(3) NULL,
    ADD COLUMN `revoked_by` VARCHAR(36) NULL,
    ADD COLUMN `source` ENUM('session', 'elearning') NOT NULL DEFAULT 'session',
    ADD COLUMN `source_attempt_id` VARCHAR(36) NULL,
    ADD COLUMN `superseded_at` DATETIME(3) NULL,
    ADD COLUMN `superseded_by_certificate_id` VARCHAR(36) NULL,
    ADD COLUMN `user_id` VARCHAR(36) NULL,
    ADD COLUMN `verification_code` VARCHAR(64) NULL,
    MODIFY `booking_id` VARCHAR(36) NULL;

-- AlterTable
ALTER TABLE `ct_courses` ADD COLUMN `certificate_validity_months` INTEGER NULL;

-- CreateTable
CREATE TABLE `ct_certificate_reminders` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `certificate_id` VARCHAR(36) NOT NULL,
    `recipient_user_id` VARCHAR(36) NOT NULL,
    `recipient_role` ENUM('learner', 'manager') NOT NULL,
    `offset_days` INTEGER NOT NULL,
    `expiry_date` DATE NOT NULL,
    `due_date` DATE NOT NULL,
    `notification_type` VARCHAR(60) NOT NULL,
    `status` ENUM('processing', 'sent', 'failed', 'cancelled') NOT NULL DEFAULT 'processing',
    `in_app_created` BOOLEAN NOT NULL DEFAULT false,
    `email_status` ENUM('not_enabled', 'no_address', 'sent', 'failed') NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `last_error` VARCHAR(200) NULL,
    `locked_until` DATETIME(3) NULL,
    `processed_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_certificate_reminders_status_locked_until_idx`(`status`, `locked_until`),
    INDEX `ct_certificate_reminders_organisation_id_idx`(`organisation_id`),
    INDEX `ct_certificate_reminders_recipient_user_id_idx`(`recipient_user_id`),
    UNIQUE INDEX `ct_certificate_reminders_certificate_id_recipient_user_id_of_key`(`certificate_id`, `recipient_user_id`, `offset_days`, `expiry_date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE UNIQUE INDEX `ct_certificates_source_attempt_id_key` ON `ct_certificates`(`source_attempt_id`);

-- CreateIndex
CREATE UNIQUE INDEX `ct_certificates_verification_code_key` ON `ct_certificates`(`verification_code`);

-- CreateIndex
CREATE INDEX `ct_certificates_user_id_course_id_idx` ON `ct_certificates`(`user_id`, `course_id`);

-- CreateIndex
CREATE INDEX `ct_certificates_course_id_idx` ON `ct_certificates`(`course_id`);

-- CreateIndex
CREATE INDEX `ct_certificates_organisation_id_expiry_date_idx` ON `ct_certificates`(`organisation_id`, `expiry_date`);

-- CreateIndex
CREATE INDEX `ct_certificates_revoked_by_idx` ON `ct_certificates`(`revoked_by`);

-- CreateIndex
CREATE INDEX `ct_certificates_superseded_by_certificate_id_idx` ON `ct_certificates`(`superseded_by_certificate_id`);

-- AddForeignKey
ALTER TABLE `ct_certificates` ADD CONSTRAINT `ct_certificates_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_certificates` ADD CONSTRAINT `ct_certificates_course_id_fkey` FOREIGN KEY (`course_id`) REFERENCES `ct_courses`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_certificates` ADD CONSTRAINT `ct_certificates_source_attempt_id_fkey` FOREIGN KEY (`source_attempt_id`) REFERENCES `ct_quiz_attempts`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_certificates` ADD CONSTRAINT `ct_certificates_revoked_by_fkey` FOREIGN KEY (`revoked_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_certificates` ADD CONSTRAINT `ct_certificates_superseded_by_certificate_id_fkey` FOREIGN KEY (`superseded_by_certificate_id`) REFERENCES `ct_certificates`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_certificate_reminders` ADD CONSTRAINT `ct_certificate_reminders_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_certificate_reminders` ADD CONSTRAINT `ct_certificate_reminders_certificate_id_fkey` FOREIGN KEY (`certificate_id`) REFERENCES `ct_certificates`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_certificate_reminders` ADD CONSTRAINT `ct_certificate_reminders_recipient_user_id_fkey` FOREIGN KEY (`recipient_user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;


-- Backfill (data-preserving): link existing session certificates to their learner, course and
-- completion time. Existing certificates have no validity period, so expiry_date stays NULL
-- (non-expiring). verification_code is generated by the application on first read.
UPDATE `ct_certificates` c
  JOIN `ct_training_bookings` b ON b.`id` = c.`booking_id`
  JOIN `ct_training_sessions` s ON s.`id` = b.`session_id`
SET c.`user_id` = b.`user_id`,
    c.`course_id` = s.`course_id`,
    c.`completed_at` = COALESCE(s.`ends_at`, s.`starts_at`, c.`issued_at`)
WHERE c.`course_id` IS NULL;
