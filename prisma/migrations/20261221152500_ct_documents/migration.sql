-- CreateTable
CREATE TABLE `ct_folders` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `parent_id` VARCHAR(36) NULL,
    `project_id` VARCHAR(36) NULL,
    `name` VARCHAR(150) NOT NULL,
    `description` TEXT NULL,
    `created_by` VARCHAR(36) NULL,
    `archived_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_folders_organisation_id_parent_id_idx`(`organisation_id`, `parent_id`),
    INDEX `ct_folders_organisation_id_project_id_idx`(`organisation_id`, `project_id`),
    INDEX `ct_folders_organisation_id_archived_at_idx`(`organisation_id`, `archived_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_documents` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `folder_id` VARCHAR(36) NULL,
    `project_id` VARCHAR(36) NULL,
    `deliverable_id` VARCHAR(36) NULL,
    `title` VARCHAR(200) NOT NULL,
    `description` TEXT NULL,
    `category` VARCHAR(60) NULL,
    `visibility` ENUM('internal', 'shared') NOT NULL DEFAULT 'shared',
    `current_version_id` VARCHAR(36) NULL,
    `current_version_number` INTEGER NOT NULL DEFAULT 0,
    `created_by` VARCHAR(36) NULL,
    `updated_by` VARCHAR(36) NULL,
    `archived_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_documents_organisation_id_folder_id_idx`(`organisation_id`, `folder_id`),
    INDEX `ct_documents_organisation_id_project_id_idx`(`organisation_id`, `project_id`),
    INDEX `ct_documents_organisation_id_deliverable_id_idx`(`organisation_id`, `deliverable_id`),
    INDEX `ct_documents_organisation_id_visibility_archived_at_idx`(`organisation_id`, `visibility`, `archived_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_document_versions` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `document_id` VARCHAR(36) NOT NULL,
    `version_number` INTEGER NOT NULL,
    `original_filename` VARCHAR(255) NOT NULL,
    `extension` VARCHAR(20) NOT NULL,
    `mime_type` VARCHAR(150) NOT NULL,
    `size_bytes` BIGINT NOT NULL,
    `sha256_checksum` VARCHAR(64) NOT NULL,
    `storage_driver` VARCHAR(30) NOT NULL DEFAULT 'local_private',
    `storage_key` VARCHAR(255) NOT NULL,
    `change_note` VARCHAR(500) NULL,
    `uploaded_by` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ct_document_versions_storage_key_key`(`storage_key`),
    INDEX `ct_document_versions_organisation_id_idx`(`organisation_id`),
    INDEX `ct_document_versions_document_id_idx`(`document_id`),
    UNIQUE INDEX `ct_document_versions_document_id_version_number_key`(`document_id`, `version_number`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ct_folders` ADD CONSTRAINT `ct_folders_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_folders` ADD CONSTRAINT `ct_folders_parent_id_fkey` FOREIGN KEY (`parent_id`) REFERENCES `ct_folders`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_folders` ADD CONSTRAINT `ct_folders_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_folders` ADD CONSTRAINT `ct_folders_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_documents` ADD CONSTRAINT `ct_documents_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_documents` ADD CONSTRAINT `ct_documents_folder_id_fkey` FOREIGN KEY (`folder_id`) REFERENCES `ct_folders`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_documents` ADD CONSTRAINT `ct_documents_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_documents` ADD CONSTRAINT `ct_documents_deliverable_id_fkey` FOREIGN KEY (`deliverable_id`) REFERENCES `ct_deliverables`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_documents` ADD CONSTRAINT `ct_documents_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_documents` ADD CONSTRAINT `ct_documents_updated_by_fkey` FOREIGN KEY (`updated_by`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_document_versions` ADD CONSTRAINT `ct_document_versions_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_document_versions` ADD CONSTRAINT `ct_document_versions_document_id_fkey` FOREIGN KEY (`document_id`) REFERENCES `ct_documents`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_document_versions` ADD CONSTRAINT `ct_document_versions_uploaded_by_fkey` FOREIGN KEY (`uploaded_by`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
