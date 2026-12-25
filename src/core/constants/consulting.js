'use strict';

// Single source of truth for consulting-module enums and roles.
// Mirrored in docs/consulting-portal/ROLE_PERMISSIONS.md and API_CONTRACTS.md.

const USER_TYPES = Object.freeze(['staff', 'client']);

const STAFF_ROLES = Object.freeze(['super_admin', 'admin', 'consultant', 'trainer']);

const CLIENT_ROLES = Object.freeze([
  'client_admin',
  'client_director',
  'client_manager',
  'client_training_coordinator',
  'client_learner',
]);

const USER_STATUSES = Object.freeze(['invited', 'active', 'deactivated']);

const ORGANISATION_STATUSES = Object.freeze(['onboarding', 'active', 'on_hold', 'completed', 'archived']);

const PROJECT_STATUSES = Object.freeze([
  'not_started',
  'onboarding',
  'in_progress',
  'awaiting_client_information',
  'awaiting_beaumont_review',
  'awaiting_client_approval',
  'completed',
  'on_hold',
]);

const DELIVERABLE_STATUSES = Object.freeze([
  'not_started',
  'in_progress',
  'draft',
  'submitted_for_review',
  'awaiting_client_feedback',
  'amendments_required',
  'approved',
  'completed',
]);

// Deliverable statuses in which a client may submit feedback or approval.
const DELIVERABLE_CLIENT_REVIEWABLE = Object.freeze(['submitted_for_review', 'awaiting_client_feedback']);

const FEEDBACK_DECISIONS = Object.freeze(['comment', 'amendments_requested', 'approved']);

const DOCUMENT_REVIEW_ACTIONS = Object.freeze(['review_requested', 'comment', 'amendment_requested', 'approved']);

const CLIENT_DOCUMENT_REVIEW_ACTIONS = Object.freeze(['comment', 'amendment_requested', 'approved']);

const ACTION_STATUSES = Object.freeze(['open', 'in_progress', 'completed', 'cancelled']);

const CLIENT_ACTION_STATUSES = Object.freeze(['open', 'in_progress', 'completed']);

const MEETING_STATUSES = Object.freeze(['scheduled', 'held', 'cancelled']);

const PROJECT_TASK_STATUSES = Object.freeze(['open', 'done']);

const COURSE_STATUSES = Object.freeze(['draft', 'active', 'archived']);
const TRAINING_SESSION_STATUSES = Object.freeze(['scheduled', 'completed', 'cancelled']);
const TRAINING_BOOKING_STATUSES = Object.freeze(['booked', 'cancelled']);

const NOTIFICATION_TYPES = Object.freeze([
  'document.version_uploaded',
  'deliverable.submitted_for_review',
  'document.review_requested',
  'message.new',
  'action.assigned',
  'meeting.scheduled',
  'training.materials_added',
  'deadline.deliverable_due',
  'deadline.action_due',
  'support.request_created',
  'support.reply_added',
  'support.status_changed',
  // D1-MP6 certificate lifecycle and renewal reminders.
  'training.certificate_issued',
  'training.certificate_renewed',
  'training.certificate_revoked',
  'training.certificate_expiring',
  'training.certificate_expired',
  'training.renewal_overdue',
  // D1-MP10 training assignments, deadline reminders and overdue escalation.
  'training.assignment_created',
  'training.assignment_updated',
  'training.assignment_cancelled',
  'training.assignment_due_soon',
  'training.assignment_due',
  'training.assignment_overdue',
  'training.assignment_overdue_escalation',
  // D1-MP14 assignment work submissions.
  'training.submission_received',
  'training.submission_reviewed',
]);

const SUPPORT_STATUSES = Object.freeze(['open', 'in_progress', 'resolved', 'closed']);
const SUPPORT_CATEGORIES = Object.freeze(['general', 'technical', 'billing', 'training', 'documents', 'access']);

module.exports = {
  USER_TYPES,
  STAFF_ROLES,
  CLIENT_ROLES,
  USER_STATUSES,
  ORGANISATION_STATUSES,
  PROJECT_STATUSES,
  DELIVERABLE_STATUSES,
  DELIVERABLE_CLIENT_REVIEWABLE,
  FEEDBACK_DECISIONS,
  DOCUMENT_REVIEW_ACTIONS,
  CLIENT_DOCUMENT_REVIEW_ACTIONS,
  ACTION_STATUSES,
  CLIENT_ACTION_STATUSES,
  MEETING_STATUSES,
  PROJECT_TASK_STATUSES,
  COURSE_STATUSES,
  TRAINING_SESSION_STATUSES,
  TRAINING_BOOKING_STATUSES,
  NOTIFICATION_TYPES,
  SUPPORT_STATUSES,
  SUPPORT_CATEGORIES,
};
