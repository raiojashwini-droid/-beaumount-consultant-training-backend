-- CreateTable
CREATE TABLE `ct_users` (
    `id` VARCHAR(36) NOT NULL,
    `email` VARCHAR(254) NOT NULL,
    `password_hash` VARCHAR(100) NULL,
    `full_name` VARCHAR(150) NOT NULL,
    `job_title` VARCHAR(150) NULL,
    `phone` VARCHAR(50) NULL,
    `user_type` ENUM('staff', 'client') NOT NULL,
    `staff_role` ENUM('super_admin', 'admin', 'consultant', 'trainer') NULL,
    `status` ENUM('invited', 'active', 'deactivated') NOT NULL DEFAULT 'invited',
    `platform_user_id` VARCHAR(64) NULL,
    `token_version` INTEGER NOT NULL DEFAULT 0,
    `failed_login_count` INTEGER NOT NULL DEFAULT 0,
    `locked_until` DATETIME(3) NULL,
    `last_login_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ct_users_email_key`(`email`),
    INDEX `ct_users_platform_user_id_idx`(`platform_user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_organisations` (
    `id` VARCHAR(36) NOT NULL,
    `name` VARCHAR(200) NOT NULL,
    `registered_name` VARCHAR(200) NULL,
    `account_reference` VARCHAR(50) NOT NULL,
    `address_line1` VARCHAR(200) NULL,
    `address_line2` VARCHAR(200) NULL,
    `town` VARCHAR(100) NULL,
    `postcode` VARCHAR(20) NULL,
    `contact_name` VARCHAR(150) NULL,
    `contact_email` VARCHAR(254) NULL,
    `contact_phone` VARCHAR(50) NULL,
    `logo_document_id` VARCHAR(36) NULL,
    `contract_info` TEXT NULL,
    `services_purchased` TEXT NULL,
    `start_date` DATE NULL,
    `end_date` DATE NULL,
    `assigned_consultant_id` VARCHAR(36) NULL,
    `status` ENUM('onboarding', 'active', 'on_hold', 'completed', 'archived') NOT NULL DEFAULT 'onboarding',
    `created_by` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ct_organisations_account_reference_key`(`account_reference`),
    INDEX `ct_organisations_status_idx`(`status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_memberships` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `role` ENUM('client_admin', 'client_director', 'client_manager', 'client_training_coordinator') NOT NULL,
    `created_by` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ct_memberships_user_id_key`(`user_id`),
    INDEX `ct_memberships_organisation_id_idx`(`organisation_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_staff_assignments` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `created_by` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,

    INDEX `ct_staff_assignments_user_id_idx`(`user_id`),
    UNIQUE INDEX `ct_staff_assignments_organisation_id_user_id_key`(`organisation_id`, `user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_user_tokens` (
    `id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `purpose` ENUM('invite', 'password_reset') NOT NULL,
    `token_hash` VARCHAR(64) NOT NULL,
    `expires_at` DATETIME(3) NOT NULL,
    `used_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ct_user_tokens_token_hash_key`(`token_hash`),
    INDEX `ct_user_tokens_user_id_idx`(`user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_projects` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `title` VARCHAR(200) NOT NULL,
    `description` TEXT NULL,
    `scope` TEXT NULL,
    `agreed_services` TEXT NULL,
    `consultant_id` VARCHAR(36) NULL,
    `status` ENUM('not_started', 'onboarding', 'in_progress', 'awaiting_client_information', 'awaiting_beaumont_review', 'awaiting_client_approval', 'completed', 'on_hold') NOT NULL DEFAULT 'not_started',
    `progress_percent` INTEGER NOT NULL DEFAULT 0,
    `start_date` DATE NULL,
    `expected_completion_date` DATE NULL,
    `completed_date` DATE NULL,
    `created_by` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_projects_organisation_id_status_idx`(`organisation_id`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_project_members` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `project_id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `created_at` DATETIME(3) NOT NULL,

    INDEX `ct_project_members_organisation_id_idx`(`organisation_id`),
    INDEX `ct_project_members_user_id_idx`(`user_id`),
    UNIQUE INDEX `ct_project_members_project_id_user_id_key`(`project_id`, `user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_milestones` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `project_id` VARCHAR(36) NOT NULL,
    `title` VARCHAR(200) NOT NULL,
    `description` TEXT NULL,
    `due_date` DATE NULL,
    `completed_date` DATE NULL,
    `sort_order` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_milestones_organisation_id_idx`(`organisation_id`),
    INDEX `ct_milestones_project_id_idx`(`project_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_deliverables` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `project_id` VARCHAR(36) NOT NULL,
    `title` VARCHAR(200) NOT NULL,
    `description` TEXT NULL,
    `consultant_id` VARCHAR(36) NULL,
    `status` ENUM('not_started', 'in_progress', 'draft', 'submitted_for_review', 'awaiting_client_feedback', 'amendments_required', 'approved', 'completed') NOT NULL DEFAULT 'not_started',
    `due_date` DATE NULL,
    `completed_date` DATE NULL,
    `created_by` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_deliverables_organisation_id_status_idx`(`organisation_id`, `status`),
    INDEX `ct_deliverables_project_id_idx`(`project_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_deliverable_feedback` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `deliverable_id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `decision` ENUM('comment', 'amendments_requested', 'approved') NOT NULL,
    `comment` TEXT NULL,
    `document_version_id` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,

    INDEX `ct_deliverable_feedback_organisation_id_idx`(`organisation_id`),
    INDEX `ct_deliverable_feedback_deliverable_id_idx`(`deliverable_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_audit_log` (
    `id` VARCHAR(36) NOT NULL,
    `actor_user_id` VARCHAR(36) NULL,
    `organisation_id` VARCHAR(36) NULL,
    `action` VARCHAR(100) NOT NULL,
    `entity_type` VARCHAR(50) NULL,
    `entity_id` VARCHAR(36) NULL,
    `ip_address` VARCHAR(45) NULL,
    `metadata` TEXT NULL,
    `created_at` DATETIME(3) NOT NULL,

    INDEX `ct_audit_log_organisation_id_created_at_idx`(`organisation_id`, `created_at`),
    INDEX `ct_audit_log_actor_user_id_idx`(`actor_user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ct_organisations` ADD CONSTRAINT `ct_organisations_assigned_consultant_id_fkey` FOREIGN KEY (`assigned_consultant_id`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_organisations` ADD CONSTRAINT `ct_organisations_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_memberships` ADD CONSTRAINT `ct_memberships_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_memberships` ADD CONSTRAINT `ct_memberships_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_memberships` ADD CONSTRAINT `ct_memberships_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_staff_assignments` ADD CONSTRAINT `ct_staff_assignments_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_staff_assignments` ADD CONSTRAINT `ct_staff_assignments_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_staff_assignments` ADD CONSTRAINT `ct_staff_assignments_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_user_tokens` ADD CONSTRAINT `ct_user_tokens_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_projects` ADD CONSTRAINT `ct_projects_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_projects` ADD CONSTRAINT `ct_projects_consultant_id_fkey` FOREIGN KEY (`consultant_id`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_projects` ADD CONSTRAINT `ct_projects_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_project_members` ADD CONSTRAINT `ct_project_members_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_project_members` ADD CONSTRAINT `ct_project_members_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_project_members` ADD CONSTRAINT `ct_project_members_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_milestones` ADD CONSTRAINT `ct_milestones_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_milestones` ADD CONSTRAINT `ct_milestones_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_deliverables` ADD CONSTRAINT `ct_deliverables_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_deliverables` ADD CONSTRAINT `ct_deliverables_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_deliverables` ADD CONSTRAINT `ct_deliverables_consultant_id_fkey` FOREIGN KEY (`consultant_id`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_deliverables` ADD CONSTRAINT `ct_deliverables_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_deliverable_feedback` ADD CONSTRAINT `ct_deliverable_feedback_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_deliverable_feedback` ADD CONSTRAINT `ct_deliverable_feedback_deliverable_id_fkey` FOREIGN KEY (`deliverable_id`) REFERENCES `ct_deliverables`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_deliverable_feedback` ADD CONSTRAINT `ct_deliverable_feedback_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

