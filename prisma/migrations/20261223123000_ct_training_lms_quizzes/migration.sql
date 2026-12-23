-- D1-MP5: Additive Training LMS schema (course categories, extended course metadata,
-- modules, lessons, lesson materials, quizzes, questions, options, attempts, and answers).
-- Strictly additive: preserves all existing ct_courses rows and all existing tables/enums.

-- CreateTable
CREATE TABLE `ct_course_categories` (
    `id` VARCHAR(36) NOT NULL,
    `name` VARCHAR(100) NOT NULL,
    `slug` VARCHAR(100) NOT NULL,
    `description` VARCHAR(500) NULL,
    `sort_order` INTEGER NOT NULL DEFAULT 0,
    `is_active` BOOLEAN NOT NULL DEFAULT true,
    `created_by` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ct_course_categories_slug_key`(`slug`),
    INDEX `ct_course_categories_is_active_sort_order_idx`(`is_active`, `sort_order`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AlterTable: additive columns on ct_courses (preserves existing status ENUM('draft','active','archived'))
ALTER TABLE `ct_courses`
    ADD COLUMN `code` VARCHAR(50) NULL,
    ADD COLUMN `category_id` VARCHAR(36) NULL,
    ADD COLUMN `course_type` ENUM('mandatory', 'professional_development', 'compliance', 'induction', 'general') NOT NULL DEFAULT 'general',
    ADD COLUMN `is_mandatory` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `difficulty_level` ENUM('beginner', 'intermediate', 'advanced', 'all_levels') NULL,
    ADD COLUMN `prerequisite_course_id` VARCHAR(36) NULL,
    ADD COLUMN `updated_by` VARCHAR(36) NULL,
    ADD COLUMN `published_at` DATETIME(3) NULL,
    ADD COLUMN `archived_at` DATETIME(3) NULL;

CREATE UNIQUE INDEX `ct_courses_code_key` ON `ct_courses`(`code`);
CREATE INDEX `ct_courses_category_id_idx` ON `ct_courses`(`category_id`);
CREATE INDEX `ct_courses_prerequisite_course_id_idx` ON `ct_courses`(`prerequisite_course_id`);

-- CreateTable
CREATE TABLE `ct_course_modules` (
    `id` VARCHAR(36) NOT NULL,
    `course_id` VARCHAR(36) NOT NULL,
    `title` VARCHAR(200) NOT NULL,
    `description` TEXT NULL,
    `sort_order` INTEGER NOT NULL DEFAULT 0,
    `is_published` BOOLEAN NOT NULL DEFAULT false,
    `is_active` BOOLEAN NOT NULL DEFAULT true,
    `created_by` VARCHAR(36) NULL,
    `updated_by` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_course_modules_course_id_sort_order_idx`(`course_id`, `sort_order`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_course_lessons` (
    `id` VARCHAR(36) NOT NULL,
    `course_id` VARCHAR(36) NOT NULL,
    `module_id` VARCHAR(36) NOT NULL,
    `title` VARCHAR(200) NOT NULL,
    `description` TEXT NULL,
    `content_type` ENUM('video', 'pdf', 'document', 'text', 'external_link') NOT NULL,
    `text_content` LONGTEXT NULL,
    `external_url` VARCHAR(1000) NULL,
    `duration_minutes` INTEGER NULL,
    `sort_order` INTEGER NOT NULL DEFAULT 0,
    `is_published` BOOLEAN NOT NULL DEFAULT false,
    `is_active` BOOLEAN NOT NULL DEFAULT true,
    `created_by` VARCHAR(36) NULL,
    `updated_by` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_course_lessons_module_id_sort_order_idx`(`module_id`, `sort_order`),
    INDEX `ct_course_lessons_course_id_idx`(`course_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_lesson_materials` (
    `id` VARCHAR(36) NOT NULL,
    `lesson_id` VARCHAR(36) NOT NULL,
    `course_id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NULL,
    `document_id` VARCHAR(36) NULL,
    `material_type` ENUM('video', 'pdf', 'document', 'text', 'external_link') NOT NULL,
    `title` VARCHAR(200) NOT NULL,
    `description` TEXT NULL,
    `external_url` VARCHAR(1000) NULL,
    `sort_order` INTEGER NOT NULL DEFAULT 0,
    `is_active` BOOLEAN NOT NULL DEFAULT true,
    `created_by` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_lesson_materials_lesson_id_sort_order_idx`(`lesson_id`, `sort_order`),
    INDEX `ct_lesson_materials_course_id_idx`(`course_id`),
    INDEX `ct_lesson_materials_document_id_idx`(`document_id`),
    INDEX `ct_lesson_materials_organisation_id_idx`(`organisation_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_quizzes` (
    `id` VARCHAR(36) NOT NULL,
    `course_id` VARCHAR(36) NOT NULL,
    `lesson_id` VARCHAR(36) NULL,
    `title` VARCHAR(200) NOT NULL,
    `description` TEXT NULL,
    `passing_percentage` INTEGER NOT NULL DEFAULT 80,
    `max_attempts` INTEGER NULL,
    `time_limit_minutes` INTEGER NULL,
    `shuffle_questions` BOOLEAN NOT NULL DEFAULT false,
    `show_results_immediately` BOOLEAN NOT NULL DEFAULT true,
    `show_correct_answers_after_submit` BOOLEAN NOT NULL DEFAULT false,
    `status` ENUM('draft', 'active', 'archived') NOT NULL DEFAULT 'draft',
    `created_by` VARCHAR(36) NULL,
    `updated_by` VARCHAR(36) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_quizzes_course_id_status_idx`(`course_id`, `status`),
    INDEX `ct_quizzes_lesson_id_idx`(`lesson_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_quiz_questions` (
    `id` VARCHAR(36) NOT NULL,
    `quiz_id` VARCHAR(36) NOT NULL,
    `question_text` TEXT NOT NULL,
    `question_type` ENUM('single_choice', 'multiple_choice', 'true_false', 'short_answer') NOT NULL,
    `marks` INTEGER NOT NULL DEFAULT 1,
    `sort_order` INTEGER NOT NULL DEFAULT 0,
    `explanation` TEXT NULL,
    `is_active` BOOLEAN NOT NULL DEFAULT true,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ct_quiz_questions_quiz_id_sort_order_idx`(`quiz_id`, `sort_order`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_quiz_question_options` (
    `id` VARCHAR(36) NOT NULL,
    `question_id` VARCHAR(36) NOT NULL,
    `option_text` VARCHAR(1000) NOT NULL,
    `is_correct` BOOLEAN NOT NULL DEFAULT false,
    `sort_order` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL,

    INDEX `ct_quiz_question_options_question_id_sort_order_idx`(`question_id`, `sort_order`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_quiz_attempts` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `quiz_id` VARCHAR(36) NOT NULL,
    `course_id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `attempt_number` INTEGER NOT NULL,
    `status` ENUM('in_progress', 'submitted', 'pending_manual_review', 'expired') NOT NULL DEFAULT 'in_progress',
    `started_at` DATETIME(3) NOT NULL,
    `expires_at` DATETIME(3) NULL,
    `submitted_at` DATETIME(3) NULL,
    `awarded_marks` INTEGER NULL,
    `total_marks` INTEGER NOT NULL DEFAULT 0,
    `percentage` DECIMAL(5, 2) NULL,
    `passed` BOOLEAN NULL,
    `question_order_json` TEXT NULL,
    `idempotency_key` VARCHAR(100) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ct_quiz_attempts_quiz_id_user_id_attempt_number_key`(`quiz_id`, `user_id`, `attempt_number`),
    UNIQUE INDEX `ct_quiz_attempts_quiz_id_user_id_idempotency_key_key`(`quiz_id`, `user_id`, `idempotency_key`),
    INDEX `ct_quiz_attempts_organisation_id_quiz_id_idx`(`organisation_id`, `quiz_id`),
    INDEX `ct_quiz_attempts_user_id_quiz_id_status_idx`(`user_id`, `quiz_id`, `status`),
    INDEX `ct_quiz_attempts_course_id_idx`(`course_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ct_quiz_answers` (
    `id` VARCHAR(36) NOT NULL,
    `organisation_id` VARCHAR(36) NOT NULL,
    `attempt_id` VARCHAR(36) NOT NULL,
    `question_id` VARCHAR(36) NOT NULL,
    `selected_option_ids_json` TEXT NULL,
    `text_answer` TEXT NULL,
    `is_correct` BOOLEAN NULL,
    `awarded_marks` INTEGER NULL,
    `requires_manual_review` BOOLEAN NOT NULL DEFAULT false,
    `answered_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ct_quiz_answers_attempt_id_question_id_key`(`attempt_id`, `question_id`),
    INDEX `ct_quiz_answers_organisation_id_idx`(`organisation_id`),
    INDEX `ct_quiz_answers_question_id_idx`(`question_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ct_course_categories` ADD CONSTRAINT `ct_course_categories_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_courses` ADD CONSTRAINT `ct_courses_category_id_fkey` FOREIGN KEY (`category_id`) REFERENCES `ct_course_categories`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_courses` ADD CONSTRAINT `ct_courses_prerequisite_course_id_fkey` FOREIGN KEY (`prerequisite_course_id`) REFERENCES `ct_courses`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_courses` ADD CONSTRAINT `ct_courses_updated_by_fkey` FOREIGN KEY (`updated_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_course_modules` ADD CONSTRAINT `ct_course_modules_course_id_fkey` FOREIGN KEY (`course_id`) REFERENCES `ct_courses`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_course_modules` ADD CONSTRAINT `ct_course_modules_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_course_modules` ADD CONSTRAINT `ct_course_modules_updated_by_fkey` FOREIGN KEY (`updated_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_course_lessons` ADD CONSTRAINT `ct_course_lessons_course_id_fkey` FOREIGN KEY (`course_id`) REFERENCES `ct_courses`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_course_lessons` ADD CONSTRAINT `ct_course_lessons_module_id_fkey` FOREIGN KEY (`module_id`) REFERENCES `ct_course_modules`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_course_lessons` ADD CONSTRAINT `ct_course_lessons_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_course_lessons` ADD CONSTRAINT `ct_course_lessons_updated_by_fkey` FOREIGN KEY (`updated_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_lesson_materials` ADD CONSTRAINT `ct_lesson_materials_lesson_id_fkey` FOREIGN KEY (`lesson_id`) REFERENCES `ct_course_lessons`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_lesson_materials` ADD CONSTRAINT `ct_lesson_materials_course_id_fkey` FOREIGN KEY (`course_id`) REFERENCES `ct_courses`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_lesson_materials` ADD CONSTRAINT `ct_lesson_materials_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_lesson_materials` ADD CONSTRAINT `ct_lesson_materials_document_id_fkey` FOREIGN KEY (`document_id`) REFERENCES `ct_documents`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_lesson_materials` ADD CONSTRAINT `ct_lesson_materials_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_quizzes` ADD CONSTRAINT `ct_quizzes_course_id_fkey` FOREIGN KEY (`course_id`) REFERENCES `ct_courses`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_quizzes` ADD CONSTRAINT `ct_quizzes_lesson_id_fkey` FOREIGN KEY (`lesson_id`) REFERENCES `ct_course_lessons`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_quizzes` ADD CONSTRAINT `ct_quizzes_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_quizzes` ADD CONSTRAINT `ct_quizzes_updated_by_fkey` FOREIGN KEY (`updated_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_quiz_questions` ADD CONSTRAINT `ct_quiz_questions_quiz_id_fkey` FOREIGN KEY (`quiz_id`) REFERENCES `ct_quizzes`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_quiz_question_options` ADD CONSTRAINT `ct_quiz_question_options_question_id_fkey` FOREIGN KEY (`question_id`) REFERENCES `ct_quiz_questions`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_quiz_attempts` ADD CONSTRAINT `ct_quiz_attempts_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_quiz_attempts` ADD CONSTRAINT `ct_quiz_attempts_quiz_id_fkey` FOREIGN KEY (`quiz_id`) REFERENCES `ct_quizzes`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_quiz_attempts` ADD CONSTRAINT `ct_quiz_attempts_course_id_fkey` FOREIGN KEY (`course_id`) REFERENCES `ct_courses`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_quiz_attempts` ADD CONSTRAINT `ct_quiz_attempts_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_quiz_answers` ADD CONSTRAINT `ct_quiz_answers_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_quiz_answers` ADD CONSTRAINT `ct_quiz_answers_attempt_id_fkey` FOREIGN KEY (`attempt_id`) REFERENCES `ct_quiz_attempts`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_quiz_answers` ADD CONSTRAINT `ct_quiz_answers_question_id_fkey` FOREIGN KEY (`question_id`) REFERENCES `ct_quiz_questions`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;
