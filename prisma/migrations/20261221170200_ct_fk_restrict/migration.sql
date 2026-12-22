-- DropForeignKey
ALTER TABLE `ct_action_documents` DROP FOREIGN KEY `ct_action_documents_action_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_action_documents` DROP FOREIGN KEY `ct_action_documents_document_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_actions` DROP FOREIGN KEY `ct_actions_created_by_fkey`;

-- DropForeignKey
ALTER TABLE `ct_actions` DROP FOREIGN KEY `ct_actions_meeting_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_actions` DROP FOREIGN KEY `ct_actions_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_actions` DROP FOREIGN KEY `ct_actions_project_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_actions` DROP FOREIGN KEY `ct_actions_responsible_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_attendance` DROP FOREIGN KEY `ct_attendance_booking_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_attendance` DROP FOREIGN KEY `ct_attendance_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_attendance` DROP FOREIGN KEY `ct_attendance_recorded_by_fkey`;

-- DropForeignKey
ALTER TABLE `ct_certificates` DROP FOREIGN KEY `ct_certificates_booking_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_certificates` DROP FOREIGN KEY `ct_certificates_document_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_certificates` DROP FOREIGN KEY `ct_certificates_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_courses` DROP FOREIGN KEY `ct_courses_created_by_fkey`;

-- DropForeignKey
ALTER TABLE `ct_deliverable_feedback` DROP FOREIGN KEY `ct_deliverable_feedback_deliverable_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_deliverable_feedback` DROP FOREIGN KEY `ct_deliverable_feedback_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_deliverable_feedback` DROP FOREIGN KEY `ct_deliverable_feedback_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_deliverables` DROP FOREIGN KEY `ct_deliverables_consultant_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_deliverables` DROP FOREIGN KEY `ct_deliverables_created_by_fkey`;

-- DropForeignKey
ALTER TABLE `ct_deliverables` DROP FOREIGN KEY `ct_deliverables_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_deliverables` DROP FOREIGN KEY `ct_deliverables_project_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_document_reviews` DROP FOREIGN KEY `ct_document_reviews_document_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_document_reviews` DROP FOREIGN KEY `ct_document_reviews_document_version_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_document_reviews` DROP FOREIGN KEY `ct_document_reviews_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_document_reviews` DROP FOREIGN KEY `ct_document_reviews_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_document_versions` DROP FOREIGN KEY `ct_document_versions_document_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_document_versions` DROP FOREIGN KEY `ct_document_versions_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_document_versions` DROP FOREIGN KEY `ct_document_versions_uploaded_by_fkey`;

-- DropForeignKey
ALTER TABLE `ct_documents` DROP FOREIGN KEY `ct_documents_created_by_fkey`;

-- DropForeignKey
ALTER TABLE `ct_documents` DROP FOREIGN KEY `ct_documents_deliverable_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_documents` DROP FOREIGN KEY `ct_documents_folder_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_documents` DROP FOREIGN KEY `ct_documents_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_documents` DROP FOREIGN KEY `ct_documents_project_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_documents` DROP FOREIGN KEY `ct_documents_updated_by_fkey`;

-- DropForeignKey
ALTER TABLE `ct_folders` DROP FOREIGN KEY `ct_folders_created_by_fkey`;

-- DropForeignKey
ALTER TABLE `ct_folders` DROP FOREIGN KEY `ct_folders_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_folders` DROP FOREIGN KEY `ct_folders_parent_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_folders` DROP FOREIGN KEY `ct_folders_project_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_meeting_attendees` DROP FOREIGN KEY `ct_meeting_attendees_meeting_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_meeting_attendees` DROP FOREIGN KEY `ct_meeting_attendees_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_meetings` DROP FOREIGN KEY `ct_meetings_agenda_document_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_meetings` DROP FOREIGN KEY `ct_meetings_created_by_fkey`;

-- DropForeignKey
ALTER TABLE `ct_meetings` DROP FOREIGN KEY `ct_meetings_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_meetings` DROP FOREIGN KEY `ct_meetings_project_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_memberships` DROP FOREIGN KEY `ct_memberships_created_by_fkey`;

-- DropForeignKey
ALTER TABLE `ct_memberships` DROP FOREIGN KEY `ct_memberships_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_memberships` DROP FOREIGN KEY `ct_memberships_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_message_reads` DROP FOREIGN KEY `ct_message_reads_thread_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_message_reads` DROP FOREIGN KEY `ct_message_reads_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_message_threads` DROP FOREIGN KEY `ct_message_threads_created_by_fkey`;

-- DropForeignKey
ALTER TABLE `ct_message_threads` DROP FOREIGN KEY `ct_message_threads_document_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_message_threads` DROP FOREIGN KEY `ct_message_threads_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_message_threads` DROP FOREIGN KEY `ct_message_threads_project_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_messages` DROP FOREIGN KEY `ct_messages_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_messages` DROP FOREIGN KEY `ct_messages_sender_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_messages` DROP FOREIGN KEY `ct_messages_thread_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_mfa_recovery_codes` DROP FOREIGN KEY `ct_mfa_recovery_codes_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_milestones` DROP FOREIGN KEY `ct_milestones_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_milestones` DROP FOREIGN KEY `ct_milestones_project_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_notifications` DROP FOREIGN KEY `ct_notifications_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_notifications` DROP FOREIGN KEY `ct_notifications_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_organisations` DROP FOREIGN KEY `ct_organisations_assigned_consultant_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_organisations` DROP FOREIGN KEY `ct_organisations_created_by_fkey`;

-- DropForeignKey
ALTER TABLE `ct_project_members` DROP FOREIGN KEY `ct_project_members_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_project_members` DROP FOREIGN KEY `ct_project_members_project_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_project_members` DROP FOREIGN KEY `ct_project_members_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_project_tasks` DROP FOREIGN KEY `ct_project_tasks_assignee_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_project_tasks` DROP FOREIGN KEY `ct_project_tasks_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_project_tasks` DROP FOREIGN KEY `ct_project_tasks_project_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_project_updates` DROP FOREIGN KEY `ct_project_updates_author_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_project_updates` DROP FOREIGN KEY `ct_project_updates_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_project_updates` DROP FOREIGN KEY `ct_project_updates_project_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_projects` DROP FOREIGN KEY `ct_projects_consultant_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_projects` DROP FOREIGN KEY `ct_projects_created_by_fkey`;

-- DropForeignKey
ALTER TABLE `ct_projects` DROP FOREIGN KEY `ct_projects_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_session_materials` DROP FOREIGN KEY `ct_session_materials_document_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_session_materials` DROP FOREIGN KEY `ct_session_materials_session_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_staff_assignments` DROP FOREIGN KEY `ct_staff_assignments_created_by_fkey`;

-- DropForeignKey
ALTER TABLE `ct_staff_assignments` DROP FOREIGN KEY `ct_staff_assignments_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_staff_assignments` DROP FOREIGN KEY `ct_staff_assignments_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_training_bookings` DROP FOREIGN KEY `ct_training_bookings_created_by_fkey`;

-- DropForeignKey
ALTER TABLE `ct_training_bookings` DROP FOREIGN KEY `ct_training_bookings_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_training_bookings` DROP FOREIGN KEY `ct_training_bookings_session_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_training_bookings` DROP FOREIGN KEY `ct_training_bookings_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_training_sessions` DROP FOREIGN KEY `ct_training_sessions_course_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_training_sessions` DROP FOREIGN KEY `ct_training_sessions_created_by_fkey`;

-- DropForeignKey
ALTER TABLE `ct_training_sessions` DROP FOREIGN KEY `ct_training_sessions_organisation_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_training_sessions` DROP FOREIGN KEY `ct_training_sessions_trainer_id_fkey`;

-- DropForeignKey
ALTER TABLE `ct_user_tokens` DROP FOREIGN KEY `ct_user_tokens_user_id_fkey`;

-- AddForeignKey
ALTER TABLE `ct_organisations` ADD CONSTRAINT `ct_organisations_assigned_consultant_id_fkey` FOREIGN KEY (`assigned_consultant_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_organisations` ADD CONSTRAINT `ct_organisations_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_memberships` ADD CONSTRAINT `ct_memberships_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_memberships` ADD CONSTRAINT `ct_memberships_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_memberships` ADD CONSTRAINT `ct_memberships_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_staff_assignments` ADD CONSTRAINT `ct_staff_assignments_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_staff_assignments` ADD CONSTRAINT `ct_staff_assignments_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_staff_assignments` ADD CONSTRAINT `ct_staff_assignments_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_user_tokens` ADD CONSTRAINT `ct_user_tokens_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_projects` ADD CONSTRAINT `ct_projects_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_projects` ADD CONSTRAINT `ct_projects_consultant_id_fkey` FOREIGN KEY (`consultant_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_projects` ADD CONSTRAINT `ct_projects_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_project_members` ADD CONSTRAINT `ct_project_members_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_project_members` ADD CONSTRAINT `ct_project_members_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_project_members` ADD CONSTRAINT `ct_project_members_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_milestones` ADD CONSTRAINT `ct_milestones_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_milestones` ADD CONSTRAINT `ct_milestones_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_deliverables` ADD CONSTRAINT `ct_deliverables_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_deliverables` ADD CONSTRAINT `ct_deliverables_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_deliverables` ADD CONSTRAINT `ct_deliverables_consultant_id_fkey` FOREIGN KEY (`consultant_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_deliverables` ADD CONSTRAINT `ct_deliverables_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_deliverable_feedback` ADD CONSTRAINT `ct_deliverable_feedback_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_deliverable_feedback` ADD CONSTRAINT `ct_deliverable_feedback_deliverable_id_fkey` FOREIGN KEY (`deliverable_id`) REFERENCES `ct_deliverables`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_deliverable_feedback` ADD CONSTRAINT `ct_deliverable_feedback_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_folders` ADD CONSTRAINT `ct_folders_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_folders` ADD CONSTRAINT `ct_folders_parent_id_fkey` FOREIGN KEY (`parent_id`) REFERENCES `ct_folders`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_folders` ADD CONSTRAINT `ct_folders_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_folders` ADD CONSTRAINT `ct_folders_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_documents` ADD CONSTRAINT `ct_documents_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_documents` ADD CONSTRAINT `ct_documents_folder_id_fkey` FOREIGN KEY (`folder_id`) REFERENCES `ct_folders`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_documents` ADD CONSTRAINT `ct_documents_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_documents` ADD CONSTRAINT `ct_documents_deliverable_id_fkey` FOREIGN KEY (`deliverable_id`) REFERENCES `ct_deliverables`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_documents` ADD CONSTRAINT `ct_documents_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_documents` ADD CONSTRAINT `ct_documents_updated_by_fkey` FOREIGN KEY (`updated_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_document_versions` ADD CONSTRAINT `ct_document_versions_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_document_versions` ADD CONSTRAINT `ct_document_versions_document_id_fkey` FOREIGN KEY (`document_id`) REFERENCES `ct_documents`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_document_versions` ADD CONSTRAINT `ct_document_versions_uploaded_by_fkey` FOREIGN KEY (`uploaded_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_document_reviews` ADD CONSTRAINT `ct_document_reviews_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_document_reviews` ADD CONSTRAINT `ct_document_reviews_document_id_fkey` FOREIGN KEY (`document_id`) REFERENCES `ct_documents`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_document_reviews` ADD CONSTRAINT `ct_document_reviews_document_version_id_fkey` FOREIGN KEY (`document_version_id`) REFERENCES `ct_document_versions`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_document_reviews` ADD CONSTRAINT `ct_document_reviews_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_actions` ADD CONSTRAINT `ct_actions_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_actions` ADD CONSTRAINT `ct_actions_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_actions` ADD CONSTRAINT `ct_actions_meeting_id_fkey` FOREIGN KEY (`meeting_id`) REFERENCES `ct_meetings`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_actions` ADD CONSTRAINT `ct_actions_responsible_user_id_fkey` FOREIGN KEY (`responsible_user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_actions` ADD CONSTRAINT `ct_actions_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_action_documents` ADD CONSTRAINT `ct_action_documents_action_id_fkey` FOREIGN KEY (`action_id`) REFERENCES `ct_actions`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_action_documents` ADD CONSTRAINT `ct_action_documents_document_id_fkey` FOREIGN KEY (`document_id`) REFERENCES `ct_documents`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_meetings` ADD CONSTRAINT `ct_meetings_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_meetings` ADD CONSTRAINT `ct_meetings_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_meetings` ADD CONSTRAINT `ct_meetings_agenda_document_id_fkey` FOREIGN KEY (`agenda_document_id`) REFERENCES `ct_documents`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_meetings` ADD CONSTRAINT `ct_meetings_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_meeting_attendees` ADD CONSTRAINT `ct_meeting_attendees_meeting_id_fkey` FOREIGN KEY (`meeting_id`) REFERENCES `ct_meetings`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_meeting_attendees` ADD CONSTRAINT `ct_meeting_attendees_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_project_updates` ADD CONSTRAINT `ct_project_updates_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_project_updates` ADD CONSTRAINT `ct_project_updates_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_project_updates` ADD CONSTRAINT `ct_project_updates_author_id_fkey` FOREIGN KEY (`author_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_project_tasks` ADD CONSTRAINT `ct_project_tasks_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_project_tasks` ADD CONSTRAINT `ct_project_tasks_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_project_tasks` ADD CONSTRAINT `ct_project_tasks_assignee_id_fkey` FOREIGN KEY (`assignee_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_mfa_recovery_codes` ADD CONSTRAINT `ct_mfa_recovery_codes_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_courses` ADD CONSTRAINT `ct_courses_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_sessions` ADD CONSTRAINT `ct_training_sessions_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_sessions` ADD CONSTRAINT `ct_training_sessions_course_id_fkey` FOREIGN KEY (`course_id`) REFERENCES `ct_courses`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_sessions` ADD CONSTRAINT `ct_training_sessions_trainer_id_fkey` FOREIGN KEY (`trainer_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_sessions` ADD CONSTRAINT `ct_training_sessions_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_session_materials` ADD CONSTRAINT `ct_session_materials_session_id_fkey` FOREIGN KEY (`session_id`) REFERENCES `ct_training_sessions`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_session_materials` ADD CONSTRAINT `ct_session_materials_document_id_fkey` FOREIGN KEY (`document_id`) REFERENCES `ct_documents`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_bookings` ADD CONSTRAINT `ct_training_bookings_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_bookings` ADD CONSTRAINT `ct_training_bookings_session_id_fkey` FOREIGN KEY (`session_id`) REFERENCES `ct_training_sessions`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_bookings` ADD CONSTRAINT `ct_training_bookings_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_training_bookings` ADD CONSTRAINT `ct_training_bookings_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_attendance` ADD CONSTRAINT `ct_attendance_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_attendance` ADD CONSTRAINT `ct_attendance_booking_id_fkey` FOREIGN KEY (`booking_id`) REFERENCES `ct_training_bookings`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_attendance` ADD CONSTRAINT `ct_attendance_recorded_by_fkey` FOREIGN KEY (`recorded_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_certificates` ADD CONSTRAINT `ct_certificates_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_certificates` ADD CONSTRAINT `ct_certificates_booking_id_fkey` FOREIGN KEY (`booking_id`) REFERENCES `ct_training_bookings`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_certificates` ADD CONSTRAINT `ct_certificates_document_id_fkey` FOREIGN KEY (`document_id`) REFERENCES `ct_documents`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_message_threads` ADD CONSTRAINT `ct_message_threads_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_message_threads` ADD CONSTRAINT `ct_message_threads_project_id_fkey` FOREIGN KEY (`project_id`) REFERENCES `ct_projects`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_message_threads` ADD CONSTRAINT `ct_message_threads_document_id_fkey` FOREIGN KEY (`document_id`) REFERENCES `ct_documents`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_message_threads` ADD CONSTRAINT `ct_message_threads_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_messages` ADD CONSTRAINT `ct_messages_thread_id_fkey` FOREIGN KEY (`thread_id`) REFERENCES `ct_message_threads`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_messages` ADD CONSTRAINT `ct_messages_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_messages` ADD CONSTRAINT `ct_messages_sender_id_fkey` FOREIGN KEY (`sender_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_message_reads` ADD CONSTRAINT `ct_message_reads_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_message_reads` ADD CONSTRAINT `ct_message_reads_thread_id_fkey` FOREIGN KEY (`thread_id`) REFERENCES `ct_message_threads`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_notifications` ADD CONSTRAINT `ct_notifications_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `ct_notifications` ADD CONSTRAINT `ct_notifications_organisation_id_fkey` FOREIGN KEY (`organisation_id`) REFERENCES `ct_organisations`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;
