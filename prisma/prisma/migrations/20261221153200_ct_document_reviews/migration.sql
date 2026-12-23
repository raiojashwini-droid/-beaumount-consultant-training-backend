-- CreateTable
CREATE TABLE `ct_document_reviews` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `document_id` VARCHAR(36) NOT NULL,
    `document_version_id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `action` ENUM('review_requested', 'comment', 'amendment_requested', 'approved') NOT NULL,
    `comment` TEXT NULL,
    `created_at` DATETIME(3) NOT NULL,

    INDEX `ct_document_reviews_organisation_id_idx`(`organisation_id`),
    INDEX `ct_document_reviews_document_id_created_at_idx`(`document_id`, `created_at`),
    INDEX `ct_document_reviews_document_version_id_idx`(`document_version_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ct_document_reviews` ADD CONSTRAINT `ct_document_reviews_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_document_reviews` ADD CONSTRAINT `ct_document_reviews_document_id_fkey` FOREIGN KEY (`document_id`) REFERENCES `ct_documents`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_document_reviews` ADD CONSTRAINT `ct_document_reviews_document_version_id_fkey` FOREIGN KEY (`document_version_id`) REFERENCES `ct_document_versions`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_document_reviews` ADD CONSTRAINT `ct_document_reviews_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
