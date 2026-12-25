-- D1-MP14: learner work submissions for training assignments, with trainer review.
-- Strictly additive: one new table with indexes and RESTRICT foreign keys.

-- CreateTable
CREATE TABLE `ct_assignment_submissions` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `assignment_id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `submission_number` INTEGER NOT NULL,
    `status` ENUM('submitted', 'approved', 'changes_requested') NOT NULL DEFAULT 'submitted',
    `note` TEXT NULL,
    `original_filename` VARCHAR(255) NOT NULL,
    `extension` VARCHAR(20) NOT NULL,
    `mime_type` VARCHAR(150) NOT NULL,
    `size_bytes` BIGINT NOT NULL,
    `sha256_checksum` VARCHAR(64) NOT NULL,
    `storage_driver` VARCHAR(20) NOT NULL,
    `storage_key` VARCHAR(255) NOT NULL,
    `av_scan_status` VARCHAR(20) NOT NULL,
    `submitted_at` DATETIME(3) NOT NULL,
    `reviewed_by` VARCHAR(36) NULL,
    `reviewed_at` DATETIME(3) NULL,
    `feedback` TEXT NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ct_assignment_submissions_storage_key_key`(`storage_key`),
    INDEX `ct_assign_subs_org_status_idx`(`organisation_id`, `status`, `submitted_at`),
    INDEX `ct_assignment_submissions_user_id_idx`(`user_id`),
    INDEX `ct_assignment_submissions_reviewed_by_idx`(`reviewed_by`),
    UNIQUE INDEX `ct_assign_subs_assignment_number_uq`(`assignment_id`, `submission_number`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ct_assignment_submissions` ADD CONSTRAINT `ct_assignment_submissions_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_assignment_submissions` ADD CONSTRAINT `ct_assignment_submissions_assignment_id_fkey` FOREIGN KEY (`assignment_id`) REFERENCES `ct_training_assignments`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_assignment_submissions` ADD CONSTRAINT `ct_assignment_submissions_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_assignment_submissions` ADD CONSTRAINT `ct_assignment_submissions_reviewed_by_fkey` FOREIGN KEY (`reviewed_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

