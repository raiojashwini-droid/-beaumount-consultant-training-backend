-- CreateTable
CREATE TABLE `ct_notifications` (
    `id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `type` VARCHAR(60) NOT NULL,
    `source_id` VARCHAR(36) NOT NULL,
    `title` VARCHAR(200) NOT NULL,
    `link_path` VARCHAR(500) NOT NULL,
    `dedupe_date` DATE NULL,
    `read_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL,

    INDEX `ct_notifications_user_id_read_at_idx`(`user_id`, `read_at`),
    INDEX `ct_notifications_organisation_id_idx`(`organisation_id`),
    UNIQUE INDEX `ct_notifications_user_type_src_date_uq`(`user_id`, `type`, `source_id`, `dedupe_date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ct_notifications` ADD CONSTRAINT `ct_notifications_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_notifications` ADD CONSTRAINT `ct_notifications_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
