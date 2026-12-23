-- D1-MP10: mandatory training assignments, learner lesson progress, assignment history and
-- idempotent deadline reminders / overdue escalations.
-- Strictly additive: four new tables with their indexes and foreign keys, plus one new allowed value
-- ('opted_out') on ct_certificate_reminders.email_status. No existing rows, columns or tables are
-- changed or removed.

-- AlterTable
ALTER TABLE `ct_certificate_reminders` MODIFY `email_status` ENUM('not_enabled', 'no_address', 'sent', 'failed', 'opted_out') NULL;

-- CreateTable
CREATE TABLE `ct_training_assignments` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `course_id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `assigned_by` VARCHAR(36) NULL,
    `assignment_type` ENUM('mandatory', 'optional') NOT NULL DEFAULT 'mandatory',
    `priority` ENUM('low', 'normal', 'high', 'urgent') NOT NULL DEFAULT 'normal',
    `instructions` TEXT NULL,
    `assigned_at` DATETIME(3) NOT NULL,
    `assignment_date` DATE NOT NULL,
    `due_date` DATE NULL,
    `status` ENUM('not_started', 'in_progress', 'completed', 'cancelled') NOT NULL DEFAULT 'not_started',
    `active_key` BOOLEAN NULL DEFAULT true,
    `progress_percent` INTEGER NULL,
    `progress_checked_at` DATETIME(3) NULL,
    `started_at` DATETIME(3) NULL,
    `completed_at` DATETIME(3) NULL,
    `completion_source` ENUM('elearning', 'session', 'certificate', 'existing_certificate') NULL,
    `completion_certificate_id` VARCHAR(36) NULL,
    `valid_until_date` DATE NULL,
    `cancelled_at` DATETIME(3) NULL,
    `cancelled_by` VARCHAR(36) NULL,
    `cancel_reason` VARCHAR(500) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_training_assignments_organisation_id_status_due_date_idx`(`organisation_id`, `status`, `due_date`),
    INDEX `ct_training_assignments_course_id_status_idx`(`course_id`, `status`),
    INDEX `ct_training_assignments_status_progress_checked_at_idx`(`status`, `progress_checked_at`),
    INDEX `ct_training_assignments_assigned_by_idx`(`assigned_by`),
    INDEX `ct_training_assignments_cancelled_by_idx`(`cancelled_by`),
    INDEX `ct_training_assignments_completion_certificate_id_idx`(`completion_certificate_id`),
    UNIQUE INDEX `ct_training_assignments_user_id_course_id_active_key_key`(`user_id`, `course_id`, `active_key`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_training_assignment_events` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `assignment_id` VARCHAR(36) NOT NULL,
    `event_type` ENUM('created', 'updated', 'started', 'completed', 'cancelled') NOT NULL,
    `actor_user_id` VARCHAR(36) NULL,
    `from_status` ENUM('not_started', 'in_progress', 'completed', 'cancelled') NULL,
    `to_status` ENUM('not_started', 'in_progress', 'completed', 'cancelled') NULL,
    `details_json` TEXT NULL,
    `created_at` DATETIME(3) NOT NULL,

    INDEX `ct_training_assignment_events_assignment_id_created_at_idx`(`assignment_id`, `created_at`),
    INDEX `ct_training_assignment_events_organisation_id_idx`(`organisation_id`),
    INDEX `ct_training_assignment_events_actor_user_id_idx`(`actor_user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_training_assignment_reminders` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `assignment_id` VARCHAR(36) NOT NULL,
    `recipient_user_id` VARCHAR(36) NOT NULL,
    `recipient_role` ENUM('learner', 'manager') NOT NULL,
    `offset_days` INTEGER NOT NULL,
    `due_date` DATE NOT NULL,
    `run_date` DATE NOT NULL,
    `notification_type` VARCHAR(60) NOT NULL,
    `status` ENUM('processing', 'sent', 'failed', 'cancelled') NOT NULL DEFAULT 'processing',
    `in_app_created` BOOLEAN NOT NULL DEFAULT false,
    `email_status` ENUM('not_enabled', 'no_address', 'sent', 'failed', 'opted_out') NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `last_error` VARCHAR(200) NULL,
    `locked_until` DATETIME(3) NULL,
    `processed_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_training_assignment_reminders_status_locked_until_idx`(`status`, `locked_until`),
    INDEX `ct_training_assignment_reminders_organisation_id_idx`(`organisation_id`),
    INDEX `ct_training_assignment_reminders_recipient_user_id_idx`(`recipient_user_id`),
    UNIQUE INDEX `ct_training_assignment_reminders_assignment_id_recipient_use_key`(`assignment_id`, `recipient_user_id`, `offset_days`, `due_date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_lesson_progress` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `course_id` VARCHAR(36) NOT NULL,
    `lesson_id` VARCHAR(36) NOT NULL,
    `status` ENUM('in_progress', 'completed') NOT NULL DEFAULT 'in_progress',
    `started_at` DATETIME(3) NOT NULL,
    `last_activity_at` DATETIME(3) NOT NULL,
    `first_completed_at` DATETIME(3) NULL,
    `completed_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_lesson_progress_user_id_course_id_idx`(`user_id`, `course_id`),
    INDEX `ct_lesson_progress_organisation_id_idx`(`organisation_id`),
    INDEX `ct_lesson_progress_course_id_idx`(`course_id`),
    INDEX `ct_lesson_progress_lesson_id_idx`(`lesson_id`),
    UNIQUE INDEX `ct_lesson_progress_user_id_lesson_id_key`(`user_id`, `lesson_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ct_training_assignments` ADD CONSTRAINT `ct_training_assignments_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_assignments` ADD CONSTRAINT `ct_training_assignments_course_id_fkey` FOREIGN KEY (`course_id`) REFERENCES `ct_courses`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_assignments` ADD CONSTRAINT `ct_training_assignments_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_assignments` ADD CONSTRAINT `ct_training_assignments_assigned_by_fkey` FOREIGN KEY (`assigned_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_assignments` ADD CONSTRAINT `ct_training_assignments_cancelled_by_fkey` FOREIGN KEY (`cancelled_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_assignments` ADD CONSTRAINT `ct_training_assignments_completion_certificate_id_fkey` FOREIGN KEY (`completion_certificate_id`) REFERENCES `ct_certificates`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_assignment_events` ADD CONSTRAINT `ct_training_assignment_events_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_assignment_events` ADD CONSTRAINT `ct_training_assignment_events_assignment_id_fkey` FOREIGN KEY (`assignment_id`) REFERENCES `ct_training_assignments`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_assignment_events` ADD CONSTRAINT `ct_training_assignment_events_actor_user_id_fkey` FOREIGN KEY (`actor_user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_assignment_reminders` ADD CONSTRAINT `ct_training_assignment_reminders_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_assignment_reminders` ADD CONSTRAINT `ct_training_assignment_reminders_assignment_id_fkey` FOREIGN KEY (`assignment_id`) REFERENCES `ct_training_assignments`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_assignment_reminders` ADD CONSTRAINT `ct_training_assignment_reminders_recipient_user_id_fkey` FOREIGN KEY (`recipient_user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_lesson_progress` ADD CONSTRAINT `ct_lesson_progress_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_lesson_progress` ADD CONSTRAINT `ct_lesson_progress_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_lesson_progress` ADD CONSTRAINT `ct_lesson_progress_course_id_fkey` FOREIGN KEY (`course_id`) REFERENCES `ct_courses`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_lesson_progress` ADD CONSTRAINT `ct_lesson_progress_lesson_id_fkey` FOREIGN KEY (`lesson_id`) REFERENCES `ct_course_lessons`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

