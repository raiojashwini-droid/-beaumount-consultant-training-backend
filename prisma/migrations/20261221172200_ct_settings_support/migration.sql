-- CreateTable
CREATE TABLE `ct_settings` (
    `key` VARCHAR(100) NOT NULL,
    `value_json` TEXT NOT NULL,
    `updated_by` VARCHAR(36) NULL,
    `updated_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`key`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_user_preferences` (
    `user_id` VARCHAR(36) NOT NULL,
    `notification_email_json` TEXT NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_support_requests` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `created_by` VARCHAR(36) NOT NULL,
    `subject` VARCHAR(200) NOT NULL,
    `body` TEXT NOT NULL,
    `category` VARCHAR(40) NOT NULL,
    `status` ENUM('open', 'in_progress', 'resolved', 'closed') NOT NULL DEFAULT 'open',
    `assigned_to` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_support_requests_org_status_idx`(`organisation_id`, `status`),
    INDEX `ct_support_requests_assigned_to_idx`(`assigned_to`),
    INDEX `ct_support_requests_created_at_idx`(`created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_support_replies` (
    `id` VARCHAR(36) NOT NULL,
    `request_id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `author_id` VARCHAR(36) NOT NULL,
    `body` TEXT NOT NULL,
    `created_at` DATETIME(3) NOT NULL,

    INDEX `ct_support_replies_req_created_idx`(`request_id`, `created_at`),
    INDEX `ct_support_replies_organisation_id_idx`(`organisation_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ct_settings` ADD CONSTRAINT `ct_settings_updated_by_fkey` FOREIGN KEY (`updated_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_user_preferences` ADD CONSTRAINT `ct_user_preferences_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_support_requests` ADD CONSTRAINT `ct_support_requests_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_support_requests` ADD CONSTRAINT `ct_support_requests_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_support_requests` ADD CONSTRAINT `ct_support_requests_assigned_to_fkey` FOREIGN KEY (`assigned_to`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_support_replies` ADD CONSTRAINT `ct_support_replies_request_id_fkey` FOREIGN KEY (`request_id`) REFERENCES `ct_support_requests`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_support_replies` ADD CONSTRAINT `ct_support_replies_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_support_replies` ADD CONSTRAINT `ct_support_replies_author_id_fkey` FOREIGN KEY (`author_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;
