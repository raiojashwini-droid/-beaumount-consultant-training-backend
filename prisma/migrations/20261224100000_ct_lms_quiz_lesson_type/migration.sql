-- D1-MP9: add the "quiz" lesson content type (additive enum extension; no data is changed or removed).

-- AlterTable
ALTER TABLE `ct_course_lessons` MODIFY `content_type` ENUM('video', 'pdf', 'document', 'text', 'external_link', 'quiz') NOT NULL;

-- AlterTable
ALTER TABLE `ct_lesson_materials` MODIFY `material_type` ENUM('video', 'pdf', 'document', 'text', 'external_link', 'quiz') NOT NULL;
