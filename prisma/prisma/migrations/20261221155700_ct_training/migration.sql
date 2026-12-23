-- CreateTable
CREATE TABLE `ct_courses` (
    `id` VARCHAR(36) NOT NULL,
    `title` VARCHAR(200) NOT NULL,
    `description` TEXT NULL,
    `learning_objectives` TEXT NULL,
    `category` VARCHAR(100) NULL,
    `duration_minutes` INTEGER NULL,
    `status` ENUM('draft', 'active', 'archived') NOT NULL DEFAULT 'active',
    `created_by` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_courses_status_category_idx`(`status`, `category`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_training_sessions` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `course_id` VARCHAR(36) NOT NULL,
    `trainer_id` VARCHAR(36) NULL,
    `starts_at` DATETIME(3) NOT NULL,
    `ends_at` DATETIME(3) NULL,
    `location` VARCHAR(500) NULL,
    `capacity` INTEGER NULL,
    `status` ENUM('scheduled', 'completed', 'cancelled') NOT NULL DEFAULT 'scheduled',
    `created_by` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_training_sessions_organisation_id_status_starts_at_idx`(`organisation_id`, `status`, `starts_at`),
    INDEX `ct_training_sessions_trainer_id_starts_at_idx`(`trainer_id`, `starts_at`),
    INDEX `ct_training_sessions_course_id_idx`(`course_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_session_materials` (
    `session_id` VARCHAR(36) NOT NULL,
    `document_id` VARCHAR(36) NOT NULL,

    INDEX `ct_session_materials_document_id_idx`(`document_id`),
    PRIMARY KEY (`session_id`, `document_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_training_bookings` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `session_id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NULL,
    `attendee_name` VARCHAR(150) NULL,
    `attendee_email` VARCHAR(254) NULL,
    `status` ENUM('booked', 'cancelled') NOT NULL DEFAULT 'booked',
    `created_by` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_training_bookings_organisation_id_status_idx`(`organisation_id`, `status`),
    INDEX `ct_training_bookings_session_id_status_idx`(`session_id`, `status`),
    INDEX `ct_training_bookings_user_id_idx`(`user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_attendance` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `booking_id` VARCHAR(36) NOT NULL,
    `attended` BOOLEAN NOT NULL DEFAULT false,
    `recorded_by` VARCHAR(36) NULL,
    `recorded_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ct_attendance_booking_id_key`(`booking_id`),
    INDEX `ct_attendance_organisation_id_idx`(`organisation_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_certificates` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `booking_id` VARCHAR(36) NOT NULL,
    `certificate_number` VARCHAR(40) NOT NULL,
    `issued_at` DATETIME(3) NOT NULL,
    `document_id` VARCHAR(36) NULL,

    UNIQUE INDEX `ct_certificates_booking_id_key`(`booking_id`),
    UNIQUE INDEX `ct_certificates_certificate_number_key`(`certificate_number`),
    INDEX `ct_certificates_organisation_id_idx`(`organisation_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ct_courses` ADD CONSTRAINT `ct_courses_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_training_sessions` ADD CONSTRAINT `ct_training_sessions_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_training_sessions` ADD CONSTRAINT `ct_training_sessions_course_id_fkey` FOREIGN KEY (`course_id`) REFERENCES `ct_courses`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_training_sessions` ADD CONSTRAINT `ct_training_sessions_trainer_id_fkey` FOREIGN KEY (`trainer_id`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_training_sessions` ADD CONSTRAINT `ct_training_sessions_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_session_materials` ADD CONSTRAINT `ct_session_materials_session_id_fkey` FOREIGN KEY (`session_id`) REFERENCES `ct_training_sessions`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_session_materials` ADD CONSTRAINT `ct_session_materials_document_id_fkey` FOREIGN KEY (`document_id`) REFERENCES `ct_documents`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_training_bookings` ADD CONSTRAINT `ct_training_bookings_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_training_bookings` ADD CONSTRAINT `ct_training_bookings_session_id_fkey` FOREIGN KEY (`session_id`) REFERENCES `ct_training_sessions`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_training_bookings` ADD CONSTRAINT `ct_training_bookings_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_training_bookings` ADD CONSTRAINT `ct_training_bookings_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_attendance` ADD CONSTRAINT `ct_attendance_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_attendance` ADD CONSTRAINT `ct_attendance_booking_id_fkey` FOREIGN KEY (`booking_id`) REFERENCES `ct_training_bookings`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_attendance` ADD CONSTRAINT `ct_attendance_recorded_by_fkey` FOREIGN KEY (`recorded_by`) REFERENCES `ct_users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_certificates` ADD CONSTRAINT `ct_certificates_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_certificates` ADD CONSTRAINT `ct_certificates_booking_id_fkey` FOREIGN KEY (`booking_id`) REFERENCES `ct_training_bookings`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ct_certificates` ADD CONSTRAINT `ct_certificates_document_id_fkey` FOREIGN KEY (`document_id`) REFERENCES `ct_documents`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
