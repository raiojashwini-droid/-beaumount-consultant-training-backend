-- CreateTable
CREATE TABLE `ct_actions` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `project_id` VARCHAR(36) NULL,
    `title` VARCHAR(200) NOT NULL,
    `description` TEXT NULL,
    `responsible_user_id` VARCHAR(36) NULL,
    `due_date` DATE NULL,
    `status` ENUM('open', 'in_progress', 'completed', 'cancelled') NOT NULL DEFAULT 'open',
    `completion_notes` TEXT NULL,
    `created_by` VARCHAR(36) NULL,
    `completed_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_actions_organisation_id_status_due_date_idx`(`organisation_id`, `status`, `due_date`),
    INDEX `ct_actions_project_id_idx`(`project_id`),
    INDEX `ct_actions_responsible_user_id_idx`(`responsible_user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_action_documents` (
    `action_id` VARCHAR(36) NOT NULL,
    `document_id` VARCHAR(36) NOT NULL,

    INDEX `ct_action_documents_document_id_idx`(`document_id`),
    PRIMARY KEY (`action_id`, `document_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ct_actions` ADD CONSTRAINT `ct_actions_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_actions` ADD CONSTRAINT `ct_actions_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_actions` ADD CONSTRAINT `ct_actions_responsible_user_id_fkey` FOREIGN KEY (`responsible_user_id`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_actions` ADD CONSTRAINT `ct_actions_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_action_documents` ADD CONSTRAINT `ct_action_documents_action_id_fkey` FOREIGN KEY (`action_id`) REFERENCES `ct_actions`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_action_documents` ADD CONSTRAINT `ct_action_documents_document_id_fkey` FOREIGN KEY (`document_id`) REFERENCES `ct_documents`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
