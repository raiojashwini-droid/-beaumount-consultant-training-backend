-- D1-MP13: Learning Outcomes (course/module-level outcomes + tenant-isolated learner outcome progress).
-- Strictly additive: two new tables with indexes, unique constraints, and RESTRICT foreign keys.

-- CreateTable
CREATE TABLE `ct_learning_outcomes` (
    `id` VARCHAR(36) NOT NULL,
    `course_id` VARCHAR(36) NOT NULL,
    `module_id` VARCHAR(36) NULL,
    `code` VARCHAR(40) NULL,
    `title` VARCHAR(255) NOT NULL,
    `description` TEXT NULL,
    `sort_order` INTEGER NOT NULL DEFAULT 0,
    `is_active` BOOLEAN NOT NULL DEFAULT true,
    `created_by` VARCHAR(36) NULL,
    `updated_by` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ct_learning_outcomes_course_id_code_key`(`course_id`, `code`),
    INDEX `ct_learning_outcomes_course_id_sort_order_idx`(`course_id`, `sort_order`),
    INDEX `ct_learning_outcomes_module_id_sort_order_idx`(`module_id`, `sort_order`),
    INDEX `ct_learning_outcomes_created_by_idx`(`created_by`),
    INDEX `ct_learning_outcomes_updated_by_idx`(`updated_by`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_learner_outcome_progress` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `course_id` VARCHAR(36) NOT NULL,
    `outcome_id` VARCHAR(36) NOT NULL,
    `assignment_id` VARCHAR(36) NULL,
    `status` ENUM('not_started', 'in_progress', 'achieved') NOT NULL DEFAULT 'not_started',
    `notes` TEXT NULL,
    `assessed_by` VARCHAR(36) NULL,
    `achieved_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ct_outcome_prog_org_user_outcome_uq`(`organisation_id`, `user_id`, `outcome_id`),
    INDEX `ct_outcome_prog_org_course_user_idx`(`organisation_id`, `course_id`, `user_id`),
    INDEX `ct_learner_outcome_progress_outcome_id_idx`(`outcome_id`),
    INDEX `ct_learner_outcome_progress_assignment_id_idx`(`assignment_id`),
    INDEX `ct_learner_outcome_progress_user_id_idx`(`user_id`),
    INDEX `ct_learner_outcome_progress_course_id_idx`(`course_id`),
    INDEX `ct_learner_outcome_progress_assessed_by_idx`(`assessed_by`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ct_learning_outcomes` ADD CONSTRAINT `ct_learning_outcomes_course_id_fkey` FOREIGN KEY (`course_id`) REFERENCES `ct_courses`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_learning_outcomes` ADD CONSTRAINT `ct_learning_outcomes_module_id_fkey` FOREIGN KEY (`module_id`) REFERENCES `ct_course_modules`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_learning_outcomes` ADD CONSTRAINT `ct_learning_outcomes_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_learning_outcomes` ADD CONSTRAINT `ct_learning_outcomes_updated_by_fkey` FOREIGN KEY (`updated_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_learner_outcome_progress` ADD CONSTRAINT `ct_learner_outcome_progress_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_learner_outcome_progress` ADD CONSTRAINT `ct_learner_outcome_progress_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_learner_outcome_progress` ADD CONSTRAINT `ct_learner_outcome_progress_course_id_fkey` FOREIGN KEY (`course_id`) REFERENCES `ct_courses`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_learner_outcome_progress` ADD CONSTRAINT `ct_learner_outcome_progress_outcome_id_fkey` FOREIGN KEY (`outcome_id`) REFERENCES `ct_learning_outcomes`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_learner_outcome_progress` ADD CONSTRAINT `ct_learner_outcome_progress_assignment_id_fkey` FOREIGN KEY (`assignment_id`) REFERENCES `ct_training_assignments`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_learner_outcome_progress` ADD CONSTRAINT `ct_learner_outcome_progress_assessed_by_fkey` FOREIGN KEY (`assessed_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;
