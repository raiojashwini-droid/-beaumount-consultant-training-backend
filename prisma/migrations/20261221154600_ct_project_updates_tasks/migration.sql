-- CreateTable
CREATE TABLE `ct_project_updates` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `project_id` VARCHAR(36) NOT NULL,
    `author_id` VARCHAR(36) NOT NULL,
    `body` TEXT NOT NULL,
    `progress_percent` INTEGER NULL,
    `visible_to_client` BOOLEAN NOT NULL DEFAULT false,
    `created_at` DATETIME(3) NOT NULL,

    INDEX `ct_project_updates_organisation_id_idx`(`organisation_id`),
    INDEX `ct_project_updates_project_id_created_at_idx`(`project_id`, `created_at`),
    INDEX `ct_project_updates_project_id_visible_to_client_created_at_idx`(`project_id`, `visible_to_client`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_project_tasks` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `project_id` VARCHAR(36) NOT NULL,
    `title` VARCHAR(200) NOT NULL,
    `assignee_id` VARCHAR(36) NULL,
    `due_date` DATE NULL,
    `status` ENUM('open', 'done') NOT NULL DEFAULT 'open',
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_project_tasks_organisation_id_status_idx`(`organisation_id`, `status`),
    INDEX `ct_project_tasks_project_id_status_idx`(`project_id`, `status`),
    INDEX `ct_project_tasks_assignee_id_idx`(`assignee_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ct_project_updates` ADD CONSTRAINT `ct_project_updates_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_project_updates` ADD CONSTRAINT `ct_project_updates_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_project_updates` ADD CONSTRAINT `ct_project_updates_author_id_fkey` FOREIGN KEY (`author_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_project_tasks` ADD CONSTRAINT `ct_project_tasks_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_project_tasks` ADD CONSTRAINT `ct_project_tasks_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_project_tasks` ADD CONSTRAINT `ct_project_tasks_assignee_id_fkey` FOREIGN KEY (`assignee_id`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
