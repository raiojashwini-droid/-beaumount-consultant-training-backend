-- CreateTable
CREATE TABLE `ct_meetings` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `project_id` VARCHAR(36) NULL,
    `title` VARCHAR(200) NOT NULL,
    `starts_at` DATETIME(3) NOT NULL,
    `ends_at` DATETIME(3) NULL,
    `location_or_link` VARCHAR(500) NULL,
    `agenda_document_id` VARCHAR(36) NULL,
    `minutes` TEXT NULL,
    `decisions` TEXT NULL,
    `follow_up_date` DATE NULL,
    `status` ENUM('scheduled', 'held', 'cancelled') NOT NULL DEFAULT 'scheduled',
    `created_by` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_meetings_organisation_id_status_starts_at_idx`(`organisation_id`, `status`, `starts_at`),
    INDEX `ct_meetings_project_id_idx`(`project_id`),
    INDEX `ct_meetings_agenda_document_id_idx`(`agenda_document_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_meeting_attendees` (
    `meeting_id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `attended` BOOLEAN NOT NULL DEFAULT false,

    INDEX `ct_meeting_attendees_user_id_idx`(`user_id`),
    PRIMARY KEY (`meeting_id`, `user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AlterTable
ALTER TABLE `ct_actions` ADD COLUMN `meeting_id` VARCHAR(36) NULL;

-- CreateIndex
CREATE INDEX `ct_actions_meeting_id_idx` ON `ct_actions`(`meeting_id`);

-- AddForeignKey
ALTER TABLE `ct_actions` ADD CONSTRAINT `ct_actions_meeting_id_fkey` FOREIGN KEY (`meeting_id`) REFERENCES `ct_meetings`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_meetings` ADD CONSTRAINT `ct_meetings_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_meetings` ADD CONSTRAINT `ct_meetings_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_meetings` ADD CONSTRAINT `ct_meetings_agenda_document_id_fkey` FOREIGN KEY (`agenda_document_id`) REFERENCES `ct_documents`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_meetings` ADD CONSTRAINT `ct_meetings_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_meeting_attendees` ADD CONSTRAINT `ct_meeting_attendees_meeting_id_fkey` FOREIGN KEY (`meeting_id`) REFERENCES `ct_meetings`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_meeting_attendees` ADD CONSTRAINT `ct_meeting_attendees_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
