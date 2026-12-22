-- CreateTable
CREATE TABLE `ct_message_threads` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `project_id` VARCHAR(36) NULL,
    `document_id` VARCHAR(36) NULL,
    `subject` VARCHAR(200) NOT NULL,
    `created_by` VARCHAR(36) NOT NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_message_threads_organisation_id_updated_at_idx`(`organisation_id`, `updated_at`),
    INDEX `ct_message_threads_project_id_idx`(`project_id`),
    INDEX `ct_message_threads_document_id_idx`(`document_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_messages` (
    `id` VARCHAR(36) NOT NULL,
    `thread_id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `sender_id` VARCHAR(36) NOT NULL,
    `body` TEXT NOT NULL,
    `created_at` DATETIME(3) NOT NULL,

    INDEX `ct_messages_thread_id_created_at_idx`(`thread_id`, `created_at`),
    INDEX `ct_messages_organisation_id_idx`(`organisation_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_message_reads` (
    `user_id` VARCHAR(36) NOT NULL,
    `thread_id` VARCHAR(36) NOT NULL,
    `last_read_at` DATETIME(3) NOT NULL,

    INDEX `ct_message_reads_thread_id_idx`(`thread_id`),
    PRIMARY KEY (`user_id`, `thread_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ct_message_threads` ADD CONSTRAINT `ct_message_threads_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_message_threads` ADD CONSTRAINT `ct_message_threads_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_message_threads` ADD CONSTRAINT `ct_message_threads_document_id_fkey` FOREIGN KEY (`document_id`) REFERENCES `ct_documents`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_message_threads` ADD CONSTRAINT `ct_message_threads_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_messages` ADD CONSTRAINT `ct_messages_thread_id_fkey` FOREIGN KEY (`thread_id`) REFERENCES `ct_message_threads`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_messages` ADD CONSTRAINT `ct_messages_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_messages` ADD CONSTRAINT `ct_messages_sender_id_fkey` FOREIGN KEY (`sender_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_message_reads` ADD CONSTRAINT `ct_message_reads_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_message_reads` ADD CONSTRAINT `ct_message_reads_thread_id_fkey` FOREIGN KEY (`thread_id`) REFERENCES `ct_message_threads`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
