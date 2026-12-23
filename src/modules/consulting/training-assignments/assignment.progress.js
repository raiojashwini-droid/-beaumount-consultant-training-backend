'use strict';

/**
 * D1-MP10 learner progress and assignment completion engine.
 *
 * Progress is derived ONLY from persisted evidence:
 *   - ct_lesson_progress rows created by the learner's own start / complete actions
 *   - ct_quiz_attempts that were submitted (or manually graded) with passed = TRUE
 *   - ct_attendance recorded by staff for the learner's own bookings
 *   - ct_certificates issued to the learner for the course
 * Opening a course or a lesson records nothing, and no percentage is ever estimated.
 *
 * Completion of an open assignment (first rule that applies):
 *   1. Credit: before the assignment the learner already held a current certificate for the course that
 *      is still valid and not yet due for renewal (MP6 status "active") -> completed (existing_certificate)
 *   2. A session certificate issued on or after the assignment   -> completed (certificate)
 *   3. E-learning course (at least one required item): every required lesson completed and every required
 *      assessment passed, all inside the evidence window          -> completed (elearning)
 *   4. Course without e-learning items: an attended session of the course inside the window
 *                                                                 -> completed (session)
 * Required items: published, active lessons in published, active modules (lessons of type "quiz" are
 * represented by their quizzes), plus active quizzes that have active questions and belong to the course
 * or to one of those lessons.
 * Evidence window: evidence must be newer than the learner's latest certificate issued before the
 * assignment (a renewal needs fresh evidence). Without such a certificate, a course with a validity period
 * only accepts evidence from that period; a non-expiring course accepts all evidence.
 * A certificate earned AFTER the assignment does not by itself complete an e-learning assignment (MP6 issues
 * it for the course assessment alone): the lessons are still required. It is linked to the completion and
 * gives the completion its validity.
 */

const db = require('../../../database/db');
const { audit } = require('../../../core/middleware/auditLogger');
const { newId, nowSql, todaySql, toIso } = require('../../../core/utils');
const lifecycle = require('../certificates/certificate.lifecycle');

const { sql } = db;

const OPEN_STATUSES = Object.freeze(['not_started', 'in_progress']);

const isTrue = (v) => v === true || v === 1 || v === '1';

/** Latest of several 'YYYY-MM-DD HH:MM:SS.mmm' UTC timestamps (they sort as text), or null. */
function latestTs(values) {
  return values.filter(Boolean).reduce((max, v) => (max === null || v > max ? v : max), null);
}

/**
 * True when a timestamp exists and is inside the evidence window (no window = any time). Strictly AFTER the
 * window start: the evidence behind the previous certificate (submitted at or before its issue time, possibly
 * in the same millisecond) must never count again as renewal evidence.
 */
const inWindow = (ts, windowStart) => Boolean(ts) && (!windowStart || ts > windowStart);

function validityMonthsOf(course) {
  const months = Number(course?.certificate_validity_months);
  return Number.isInteger(months) && months > 0 ? months : null;
}

/** Completion validity from the course's validity period (used only when no certificate backs the completion). */
function validUntilFromCourse(course, evidenceTs) {
  const months = validityMonthsOf(course);
  if (!months || !evidenceTs) return null;
  return lifecycle.addMonthsUtc(String(evidenceTs).slice(0, 10), months);
}

async function courseRequirements(c, courseId) {
  const lessons = await db.query(sql`
    SELECT l.id, l.title, l.content_type, l.module_id
    FROM ct_course_lessons l
    JOIN ct_course_modules m ON m.id = l.module_id
    WHERE l.course_id = ${courseId} AND l.is_active = TRUE AND l.is_published = TRUE
      AND m.is_active = TRUE AND m.is_published = TRUE
    ORDER BY m.sort_order ASC, l.sort_order ASC, l.id ASC`, c);
  const publishedLessonIds = new Set(lessons.map((l) => l.id));
  const quizzes = await db.query(sql`
    SELECT q.id, q.title, q.lesson_id
    FROM ct_quizzes q
    WHERE q.course_id = ${courseId} AND q.status = 'active'
      AND EXISTS (SELECT 1 FROM ct_quiz_questions qq WHERE qq.quiz_id = q.id AND qq.is_active = TRUE)
    ORDER BY q.created_at ASC, q.id ASC`, c);
  return {
    lessons: lessons.filter((l) => l.content_type !== 'quiz'),
    quizzes: quizzes.filter((q) => !q.lesson_id || publishedLessonIds.has(q.lesson_id)),
  };
}

function learnerCertificates(c, { organisationId, userId, courseId }) {
  return db.query(sql`
    SELECT id, source, issued_at, expiry_date, revoked_at, superseded_by_certificate_id
    FROM ct_certificates
    WHERE user_id = ${userId} AND course_id = ${courseId} AND organisation_id = ${organisationId}
    ORDER BY issued_at DESC, id DESC`, c);
}

/**
 * Start of the evidence window, or null when all evidence counts.
 * `assignedAt` null means "now" (the learner's own course view outside an assignment).
 */
function evidenceWindowStart({ certificates, assignedAt, course, today, activeCurrentId = null }) {
  // The active current certificate is the result of the current cycle, not the start of a new one.
  const previous = certificates.find((cert) => (!assignedAt || cert.issued_at < assignedAt) && cert.id !== activeCurrentId);
  if (previous) return previous.issued_at;
  const months = validityMonthsOf(course);
  if (months) return `${lifecycle.addMonthsUtc(today, -months)} 00:00:00.000`;
  return null;
}

/**
 * Evaluate one learner's progress on one course from persisted evidence.
 * Returns null when the course does not exist.
 */
async function evaluateCourseProgress(c, { organisationId, userId, courseId, assignedAt = null, today = todaySql() }) {
  const course = await db.findOne('ct_courses', { id: courseId }, c);
  if (!course) return null;
  const expiringSoonDays = lifecycle.readReminderConfig(process.env).expiringSoonDays;

  const certificates = await learnerCertificates(c, { organisationId, userId, courseId });
  const current = certificates.find((cert) => lifecycle.isCurrent(cert)) || null;
  const currentStatus = current ? lifecycle.deriveStatus(current, today, expiringSoonDays) : null;
  const activeCurrentId = current && currentStatus === 'active' ? current.id : null;
  const windowStart = evidenceWindowStart({ certificates, assignedAt, course, today, activeCurrentId });

  const reqs = await courseRequirements(c, courseId);
  const method = reqs.lessons.length + reqs.quizzes.length > 0 ? 'elearning' : 'session';

  const progressRows = await db.query(sql`
    SELECT lesson_id, status, last_activity_at, completed_at
    FROM ct_lesson_progress
    WHERE user_id = ${userId} AND course_id = ${courseId} AND organisation_id = ${organisationId}`, c);
  const progressByLesson = new Map(progressRows.map((r) => [r.lesson_id, r]));
  const lessonItems = reqs.lessons.map((l) => {
    const p = progressByLesson.get(l.id);
    const completedAt = p && p.status === 'completed' && inWindow(p.completed_at, windowStart) ? p.completed_at : null;
    return {
      lessonId: l.id,
      title: l.title,
      contentType: l.content_type,
      completed: Boolean(completedAt),
      completedAt,
      started: Boolean(p && inWindow(p.last_activity_at, windowStart)),
    };
  });

  const attempts = await db.query(sql`
    SELECT quiz_id, status, passed, started_at, submitted_at
    FROM ct_quiz_attempts
    WHERE user_id = ${userId} AND course_id = ${courseId} AND organisation_id = ${organisationId}`, c);
  const quizItems = reqs.quizzes.map((q) => {
    const mine = attempts.filter((a) => a.quiz_id === q.id);
    const passedAt = latestTs(mine
      .filter((a) => a.status === 'submitted' && isTrue(a.passed) && inWindow(a.submitted_at, windowStart))
      .map((a) => a.submitted_at));
    return {
      quizId: q.id,
      title: q.title,
      lessonId: q.lesson_id || null,
      passed: Boolean(passedAt),
      passedAt,
      awaitingGrading: mine.some((a) => a.status === 'pending_manual_review' && inWindow(a.submitted_at, windowStart)),
      started: mine.some((a) => inWindow(a.started_at, windowStart)),
    };
  });

  const sessionRows = await db.query(sql`
    SELECT b.status AS booking_status, b.created_at AS booked_at, att.attended, att.recorded_at
    FROM ct_training_bookings b
    JOIN ct_training_sessions s ON s.id = b.session_id
    LEFT JOIN ct_attendance att ON att.booking_id = b.id
    WHERE b.user_id = ${userId} AND b.organisation_id = ${organisationId} AND s.course_id = ${courseId}`, c);
  const attendedAt = latestTs(sessionRows
    .filter((r) => r.booking_status === 'booked' && isTrue(r.attended) && inWindow(r.recorded_at, windowStart))
    .map((r) => r.recorded_at));
  const sessionBooked = sessionRows.some((r) => r.booking_status === 'booked' && inWindow(r.booked_at, windowStart));

  const lessonsDone = lessonItems.filter((i) => i.completed).length;
  const quizzesPassed = quizItems.filter((i) => i.passed).length;
  const sessionCertAfter = assignedAt
    ? certificates.find((cert) => cert.source === 'session' && !cert.revoked_at && cert.issued_at >= assignedAt) || null
    : null;
  const certSinceWindow = certificates.find((cert) => lifecycle.isCurrent(cert) && inWindow(cert.issued_at, windowStart)) || null;

  let completion = null;
  if (activeCurrentId && (!assignedAt || current.issued_at < assignedAt)) {
    completion = {
      source: 'existing_certificate',
      certificateId: current.id,
      evidenceAt: current.issued_at,
      validUntil: current.expiry_date || null,
    };
  } else if (sessionCertAfter) {
    completion = {
      source: 'certificate',
      certificateId: sessionCertAfter.id,
      evidenceAt: sessionCertAfter.issued_at,
      validUntil: sessionCertAfter.expiry_date || null,
    };
  } else if (method === 'elearning' && lessonsDone === lessonItems.length && quizzesPassed === quizItems.length) {
    const evidenceAt = latestTs([...lessonItems.map((i) => i.completedAt), ...quizItems.map((i) => i.passedAt)]);
    completion = {
      source: 'elearning',
      certificateId: certSinceWindow ? certSinceWindow.id : null,
      evidenceAt,
      validUntil: certSinceWindow ? (certSinceWindow.expiry_date || null) : validUntilFromCourse(course, evidenceAt),
    };
  } else if (method === 'session' && attendedAt) {
    completion = {
      source: 'session',
      certificateId: null,
      evidenceAt: attendedAt,
      validUntil: validUntilFromCourse(course, attendedAt),
    };
  }

  const requiredItems = method === 'elearning' ? lessonItems.length + quizItems.length : 1;
  const completedItems = method === 'elearning' ? lessonsDone + quizzesPassed : (attendedAt ? 1 : 0);
  const progressPercent = completion ? 100 : Math.floor((completedItems / requiredItems) * 100);
  const started = Boolean(completion)
    || lessonItems.some((i) => i.started || i.completed)
    || quizItems.some((i) => i.started || i.passed)
    || sessionBooked;

  return {
    courseId,
    courseTitle: course.title,
    courseStatus: course.status,
    completionMethod: method,
    evidenceSince: toIso(windowStart),
    requiredItems,
    completedItems,
    progressPercent,
    started,
    complete: Boolean(completion),
    completion: completion && {
      source: completion.source,
      certificateId: completion.certificateId,
      evidenceAt: toIso(completion.evidenceAt),
      validUntil: completion.validUntil ? lifecycle.toDateOnly(completion.validUntil) : null,
    },
    lessons: {
      required: lessonItems.length,
      completed: lessonsDone,
      items: lessonItems.map((i) => ({ ...i, completedAt: toIso(i.completedAt) })),
    },
    assessments: {
      required: quizItems.length,
      passed: quizzesPassed,
      items: quizItems.map((i) => ({ ...i, passedAt: toIso(i.passedAt) })),
    },
    sessions: { attended: Boolean(attendedAt), attendedAt: toIso(attendedAt), booked: sessionBooked },
    currentCertificate: current
      ? { id: current.id, status: currentStatus, issuedAt: toIso(current.issued_at), expiresOn: current.expiry_date || null }
      : null,
    // Internal raw values for refreshAssignment (stripped from API output by publicEvaluation()).
    raw: { completion },
  };
}

/** API-safe copy of an evaluation (no internal fields). */
function publicEvaluation(evaluation) {
  if (!evaluation) return null;
  const { raw, ...rest } = evaluation;
  return rest;
}

async function recordEvent(c, { assignment, eventType, actorUserId = null, fromStatus = null, toStatus = null, details = null, at = nowSql() }) {
  await db.insert('ct_training_assignment_events', {
    id: newId(),
    organisation_id: assignment.organisation_id,
    assignment_id: assignment.id,
    event_type: eventType,
    actor_user_id: actorUserId,
    from_status: fromStatus,
    to_status: toStatus,
    details_json: details ? JSON.stringify(details) : null,
    created_at: at,
  }, c);
}

/**
 * Re-evaluate one assignment and persist status / progress. Only open assignments change; completed
 * and cancelled assignments are terminal. Safe to call repeatedly and concurrently (row lock).
 * Returns { assignment, evaluation, changed }.
 */
async function refreshAssignment(assignmentId, { req = null } = {}) {
  let result = { assignment: null, evaluation: null, changed: false };
  await db.transaction(async (trx) => {
    const a = await db.findOne('ct_training_assignments', { id: assignmentId }, trx, { forUpdate: true });
    if (!a) return;
    if (!OPEN_STATUSES.includes(a.status)) {
      result = { assignment: a, evaluation: null, changed: false };
      return;
    }
    const evaluation = await evaluateCourseProgress(trx, {
      organisationId: a.organisation_id, userId: a.user_id, courseId: a.course_id, assignedAt: a.assigned_at,
    });
    if (!evaluation) {
      result = { assignment: a, evaluation: null, changed: false };
      return;
    }
    const now = nowSql();
    let nextStatus = a.status;
    if (evaluation.complete) nextStatus = 'completed';
    else if (a.status === 'in_progress' || evaluation.started) nextStatus = 'in_progress';

    const patch = { progress_percent: evaluation.progressPercent, progress_checked_at: now };
    if (nextStatus === 'in_progress' && !a.started_at) patch.started_at = now;
    if (nextStatus === 'completed') {
      const raw = evaluation.raw.completion;
      const completedAt = raw.evidenceAt && raw.evidenceAt > a.assigned_at ? raw.evidenceAt : a.assigned_at;
      Object.assign(patch, {
        status: 'completed',
        active_key: null,
        completed_at: completedAt,
        completion_source: raw.source,
        completion_certificate_id: raw.certificateId,
        valid_until_date: evaluation.completion.validUntil,
        started_at: a.started_at || completedAt,
      });
    } else if (nextStatus !== a.status) {
      patch.status = nextStatus;
    }
    const changed = nextStatus !== a.status;
    if (changed) patch.updated_at = now;

    const updated = await db.update('ct_training_assignments', { id: a.id, status: a.status }, patch, trx);
    if (!updated) return;

    if (changed) {
      const actorUserId = req?.principal?.id ?? null;
      if (nextStatus === 'in_progress') {
        await recordEvent(trx, {
          assignment: a, eventType: 'started', actorUserId, fromStatus: a.status, toStatus: 'in_progress', at: now,
          details: { progressPercent: evaluation.progressPercent },
        });
      } else if (nextStatus === 'completed') {
        await recordEvent(trx, {
          assignment: a, eventType: 'completed', actorUserId, fromStatus: a.status, toStatus: 'completed', at: now,
          details: { source: patch.completion_source, certificateId: patch.completion_certificate_id, validUntil: patch.valid_until_date },
        });
        await audit(req, {
          action: 'training.assignment_completed',
          organisationId: a.organisation_id,
          entityType: 'training_assignment',
          entityId: a.id,
          metadata: { courseId: a.course_id, source: patch.completion_source },
        }, trx);
      }
    }
    result = {
      assignment: await db.findOne('ct_training_assignments', { id: a.id }, trx),
      evaluation,
      changed,
    };
  });
  return result;
}

/** Refresh every open assignment of one learner for one course (normally at most one). */
async function refreshOpenAssignmentsFor({ userId, courseId, req = null }) {
  const rows = await db.findMany('ct_training_assignments', { user_id: userId, course_id: courseId, status: [...OPEN_STATUSES] }, null, { columns: ['id'] });
  for (const row of rows) await refreshAssignment(row.id, { req });
  return rows.length;
}

/**
 * Best-effort hook called by existing flows AFTER their own transaction commits (lesson progress,
 * quiz start/submit/grade, bookings, attendance, certificates). It never throws, so it can never
 * break or roll back the caller's work; the reconciliation job repairs anything it misses.
 */
async function afterLearnerActivity({ userId, courseId, req = null }) {
  if (!userId || !courseId) return;
  try {
    await refreshOpenAssignmentsFor({ userId, courseId, req });
  } catch (err) {
    console.error('[training-assignments] progress_refresh_failed', { code: err?.code || 'PROGRESS_ERROR' });
  }
}

/**
 * Reconciliation pass for the scheduled job: re-evaluates the open assignments checked longest ago
 * (never-checked first), bounded by `batchSize`. Each assignment is isolated in its own try/catch.
 */
async function reconcileOpenAssignments({ batchSize = 500 } = {}) {
  const summary = { checked: 0, changed: 0, completed: 0, started: 0, errors: 0 };
  const rows = await db.query(sql`
    SELECT id FROM ct_training_assignments
    WHERE status IN ('not_started', 'in_progress')
    ORDER BY progress_checked_at IS NOT NULL, progress_checked_at ASC, id ASC
    LIMIT ${Number(batchSize)}`);
  for (const row of rows) {
    try {
      const res = await refreshAssignment(row.id);
      summary.checked += 1;
      if (res.changed) {
        summary.changed += 1;
        if (res.assignment?.status === 'completed') summary.completed += 1;
        else if (res.assignment?.status === 'in_progress') summary.started += 1;
      }
    } catch (err) {
      summary.errors += 1;
      console.error('[training-assignments] reconcile_failed', { code: err?.code || 'PROGRESS_ERROR' });
    }
  }
  return summary;
}

module.exports = {
  OPEN_STATUSES,
  evaluateCourseProgress,
  publicEvaluation,
  recordEvent,
  refreshAssignment,
  refreshOpenAssignmentsFor,
  afterLearnerActivity,
  reconcileOpenAssignments,
  validUntilFromCourse,
};
