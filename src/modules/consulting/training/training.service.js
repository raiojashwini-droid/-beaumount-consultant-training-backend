'use strict';

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');
const { assertOrgInScope, hasPermission } = require('../../../core/middleware/authorize');
const { audit } = require('../../../core/middleware/auditLogger');
const { newId, nowSql, todaySql, toDto, compact } = require('../../../core/utils');
const documentRepo = require('../documents/document.repository');
const documentService = require('../documents/document.service');
const notificationService = require('../notifications/notification.service');
const repo = require('./training.repository');
const lmsService = require('./training.lms.service');
const certificateService = require('../certificates/certificate.service');
const certificateLifecycle = require('../certificates/certificate.lifecycle');
const assignmentProgress = require('../training-assignments/assignment.progress');
const { assertLearnerCourseAccess } = require('./training.access');

const COURSE_COLS = [
  'id', 'code', 'title', 'description', 'learning_objectives', 'category', 'category_id', 'category_name',
  'course_type', 'is_mandatory', 'difficulty_level', 'prerequisite_course_id', 'duration_minutes',
  'status', 'created_by', 'updated_by', 'published_at', 'archived_at', 'created_at', 'updated_at',
  'certificate_validity_months',
];
const SESSION_COLS = [
  'id', 'organisation_id', 'organisation_name', 'course_id', 'course_title', 'course_category', 'duration_minutes',
  'trainer_id', 'trainer_name', 'starts_at', 'ends_at', 'location', 'capacity', 'status', 'created_at', 'updated_at',
];
const MATERIAL_COLS = ['id', 'title', 'visibility', 'current_version_id', 'current_version_number'];

const isUniqueError = (err) => db.isDuplicateKeyError(err);

const toUtcSql = (iso) => nowSql(new Date(iso));
function courseToApi(row) {
  const dto = toDto(row, COURSE_COLS);
  if (dto) dto.isMandatory = Boolean(dto.isMandatory);
  return dto;
}
const sessionToApi = (row) => toDto(row, SESSION_COLS);
const materialToApi = (row) => toDto(row, MATERIAL_COLS);

function bookingToApi(row) {
  return {
    ...toDto(row, [
      'id', 'organisation_id', 'session_id', 'user_id', 'status', 'created_at', 'updated_at',
      'recorded_by', 'recorded_at', 'certificate_id', 'certificate_number', 'certificate_document_id',
    ]),
    attendeeName: row.user_full_name || row.attendee_name || null,
    attendeeEmail: row.user_email || row.attendee_email || null,
    attended: row.attended === null || row.attended === undefined ? null : Boolean(row.attended),
    certificateIssuedAt: row.certificate_issued_at ? toDto({ x_at: row.certificate_issued_at }, ['x_at']).xAt : null,
  };
}

// ---- Courses ----------------------------------------------------------------------------------

async function resolveCourseCategory(categoryId, categoryName, c = null) {
  if (!categoryId) return { categoryId: categoryId === null ? null : undefined, category: categoryName };
  const cat = await db.findOne('ct_course_categories', { id: categoryId, is_active: true }, c);
  if (!cat) {
    throw AppError.validation([{ field: 'body.categoryId', message: 'Category must be an active course category' }]);
  }
  return { categoryId: cat.id, category: categoryName !== undefined ? categoryName : cat.name };
}

async function assertNoPrerequisiteCycle(courseId, prerequisiteCourseId, c = null) {
  if (!prerequisiteCourseId) return;
  if (courseId && prerequisiteCourseId === courseId) {
    throw AppError.validation([{ field: 'body.prerequisiteCourseId', message: 'A course cannot be its own prerequisite' }]);
  }
  const target = await db.findOne('ct_courses', { id: prerequisiteCourseId }, c);
  if (!target) {
    throw AppError.validation([{ field: 'body.prerequisiteCourseId', message: 'Prerequisite course does not exist' }]);
  }
  if (!courseId) return;
  let cursor = target.prerequisite_course_id;
  const seen = new Set([prerequisiteCourseId]);
  while (cursor) {
    if (cursor === courseId) {
      throw AppError.conflict('Prerequisite assignment would create a circular dependency');
    }
    if (seen.has(cursor)) break;
    seen.add(cursor);
    const next = await db.first(db.sql`SELECT prerequisite_course_id FROM ct_courses WHERE id = ${cursor} LIMIT 1`, c);
    cursor = next?.prerequisite_course_id ?? null;
  }
}

async function listCourses(query, opts) {
  const { rows, meta } = await repo.listCourses(query, opts);
  return { data: rows.map(courseToApi), meta };
}

async function getCourse(courseId, { activeOnly = false } = {}) {
  const row = await repo.findCourseById(courseId, { activeOnly });
  if (!row) throw AppError.notFound();
  return courseToApi(row);
}

async function getCourseDetail(scope, courseId, { isClient = false } = {}) {
  const course = await getCourse(courseId, { activeOnly: isClient });
  if (isClient) await assertLearnerCourseAccess(scope, courseId);
  const curriculum = await lmsService.buildCourseCurriculum(scope, courseId, {
    publishedOnly: isClient,
    isClient,
  });
  return { ...course, ...curriculum };
}

async function createCourse(req, body) {
  const resolvedCat = await resolveCourseCategory(body.categoryId, body.category);
  await assertNoPrerequisiteCycle(null, body.prerequisiteCourseId);

  const id = newId();
  const now = nowSql();
  const status = body.status || 'active';
  try {
    await db.transaction(async (trx) => {
      await db.insert('ct_courses', {
        id,
        code: body.code ?? null,
        title: body.title,
        description: body.description ?? null,
        learning_objectives: body.learningObjectives ?? null,
        category: resolvedCat.category ?? null,
        category_id: resolvedCat.categoryId ?? null,
        course_type: body.courseType || 'general',
        is_mandatory: body.isMandatory ?? (body.courseType === 'mandatory'),
        difficulty_level: body.difficultyLevel ?? null,
        prerequisite_course_id: body.prerequisiteCourseId ?? null,
        duration_minutes: body.durationMinutes ?? null,
        certificate_validity_months: body.certificateValidityMonths ?? null,
        status,
        created_by: req.principal.id,
        updated_by: req.principal.id,
        published_at: status === 'active' ? now : null,
        archived_at: status === 'archived' ? now : null,
        created_at: now,
        updated_at: now,
      }, trx);
      await audit(req, {
        action: 'training.course_created',
        entityType: 'course',
        entityId: id,
        metadata: { code: body.code ?? null, status, courseType: body.courseType || 'general' },
      }, trx);
    });
  } catch (err) {
    if (isUniqueError(err)) throw AppError.conflict('A course with this code already exists');
    throw err;
  }
  return getCourse(id);
}

async function updateCourse(req, courseId, body) {
  const existing = await db.findOne('ct_courses', { id: courseId }, null);
  if (!existing) throw AppError.notFound();
  const resolvedCat = body.categoryId !== undefined
    ? await resolveCourseCategory(body.categoryId, body.category)
    : { categoryId: undefined, category: body.category };
  if (body.prerequisiteCourseId !== undefined) {
    await assertNoPrerequisiteCycle(courseId, body.prerequisiteCourseId);
  }
  const now = nowSql();
  const patch = compact({
    code: body.code,
    title: body.title,
    description: body.description,
    learning_objectives: body.learningObjectives,
    category: resolvedCat.category,
    category_id: resolvedCat.categoryId,
    course_type: body.courseType,
    is_mandatory: body.isMandatory,
    difficulty_level: body.difficultyLevel,
    prerequisite_course_id: body.prerequisiteCourseId,
    duration_minutes: body.durationMinutes,
    certificate_validity_months: body.certificateValidityMonths,
    status: body.status,
    published_at: body.status === 'active' ? (existing.published_at || now) : undefined,
    archived_at: body.status === 'archived' ? now : (body.status && body.status !== 'archived' ? null : undefined),
    updated_by: req.principal.id,
    updated_at: now,
  });
  try {
    await db.transaction(async (trx) => {
      await db.update('ct_courses', { id: courseId }, patch, trx);
      await audit(req, {
        action: 'training.course_updated',
        entityType: 'course',
        entityId: courseId,
        metadata: { fields: Object.keys(patch).filter((k) => !['updated_at', 'updated_by'].includes(k)) },
      }, trx);
    });
  } catch (err) {
    if (isUniqueError(err)) throw AppError.conflict('A course with this code already exists');
    throw err;
  }
  return getCourse(courseId);
}

async function transitionCourseStatus(req, courseId, nextStatus, auditAction) {
  const existing = await db.findOne('ct_courses', { id: courseId }, null);
  if (!existing) throw AppError.notFound();
  const now = nowSql();
  const patch = {
    status: nextStatus,
    updated_by: req.principal.id,
    updated_at: now,
  };
  if (nextStatus === 'active') {
    patch.published_at = existing.published_at || now;
    patch.archived_at = null;
  } else if (nextStatus === 'archived') {
    patch.archived_at = now;
  }
  await db.transaction(async (trx) => {
    await db.update('ct_courses', { id: courseId }, patch, trx);
    await audit(req, {
      action: auditAction,
      entityType: 'course',
      entityId: courseId,
      metadata: { from: existing.status, to: nextStatus },
    }, trx);
  });
  return getCourse(courseId);
}

const publishCourse = (req, courseId) => transitionCourseStatus(req, courseId, 'active', 'training.course_published');
const unpublishCourse = (req, courseId) => transitionCourseStatus(req, courseId, 'draft', 'training.course_unpublished');
const archiveCourse = (req, courseId) => transitionCourseStatus(req, courseId, 'archived', 'training.course_archived');

// ---- Sessions ---------------------------------------------------------------------------------

async function assertTrainerAssignable(c, organisationId, trainerId) {
  if (!trainerId) return;
  const user = await db.findOne('ct_users', { id: trainerId, user_type: 'staff', status: 'active' }, c);
  const ok = user && (['admin', 'super_admin'].includes(user.staff_role)
    || (user.staff_role === 'trainer' && Boolean(await db.findOne('ct_staff_assignments', { organisation_id: organisationId, user_id: trainerId }, c))));
  if (!ok) {
    throw AppError.validation([{ field: 'body.trainerId', message: 'Must be an active trainer assigned to this organisation (or admin)' }]);
  }
}

async function listSessions(scope, principal, query) {
  const { rows, meta } = await repo.listSessions(scope, principal, query);
  return { data: rows.map(sessionToApi), meta };
}

async function getSession(scope, principal, sessionId) {
  const row = await repo.findVisibleSession(scope, principal, sessionId);
  if (!row) throw AppError.notFound();
  const [materials, bookings] = await Promise.all([
    repo.listMaterials(scope, sessionId),
    repo.listBookingsForSession(sessionId, null, { onlyUserId: scope.restrictToSelfTraining ? scope.clientUserId : null }),
  ]);
  return {
    ...sessionToApi(row),
    materials: materials.map(materialToApi),
    bookings: bookings.map(bookingToApi),
  };
}

async function createSession(req, organisationId, body) {
  assertOrgInScope(req.scope, organisationId);
  const org = await db.findOne('ct_organisations', { id: organisationId }, null);
  if (!org) throw AppError.notFound();
  const course = await db.findOne('ct_courses', { id: body.courseId }, null);
  if (!course || course.status === 'archived') throw AppError.notFound();
  await assertTrainerAssignable(null, organisationId, body.trainerId);

  const startsAt = toUtcSql(body.startsAt);
  const endsAt = body.endsAt ? toUtcSql(body.endsAt) : null;
  if (endsAt && endsAt <= startsAt) {
    throw AppError.validation([{ field: 'body.endsAt', message: 'End time must be after start time' }]);
  }

  const id = newId();
  const now = nowSql();
  await db.transaction(async (trx) => {
    await db.insert('ct_training_sessions', {
      id,
      organisation_id: organisationId,
      course_id: body.courseId,
      trainer_id: body.trainerId ?? null,
      starts_at: startsAt,
      ends_at: endsAt,
      location: body.location ?? null,
      capacity: body.capacity ?? null,
      status: body.status || 'scheduled',
      created_by: req.principal.id,
      created_at: now,
      updated_at: now,
    }, trx);
    await audit(req, {
      action: 'training.session_created',
      organisationId,
      entityType: 'training_session',
      entityId: id,
      metadata: { courseId: body.courseId, trainerId: body.trainerId ?? null },
    }, trx);
  });
  return getSession(req.scope, req.principal, id);
}

async function updateSession(req, sessionId, body) {
  const existing = await repo.findVisibleSession(req.scope, req.principal, sessionId);
  if (!existing) throw AppError.notFound();

  // Trainers cannot reassign a session away from themselves to another trainer.
  if (req.principal.staffRole === 'trainer' && body.trainerId !== undefined && body.trainerId !== req.principal.id) {
    throw AppError.forbidden('Trainers cannot reassign training sessions');
  }
  if (body.trainerId !== undefined) {
    await assertTrainerAssignable(null, existing.organisation_id, body.trainerId);
  }

  const nextStartsAt = body.startsAt !== undefined ? toUtcSql(body.startsAt) : existing.starts_at;
  const nextEndsAt = body.endsAt !== undefined ? (body.endsAt ? toUtcSql(body.endsAt) : null) : existing.ends_at;
  if (nextEndsAt && nextEndsAt <= nextStartsAt) {
    throw AppError.validation([{ field: 'body.endsAt', message: 'End time must be after start time' }]);
  }

  const patch = compact({
    trainer_id: body.trainerId,
    starts_at: body.startsAt !== undefined ? nextStartsAt : undefined,
    ends_at: body.endsAt !== undefined ? nextEndsAt : undefined,
    location: body.location,
    capacity: body.capacity,
    status: body.status,
    updated_at: nowSql(),
  });
  await db.transaction(async (trx) => {
    await db.update('ct_training_sessions', { id: sessionId }, patch, trx);
    await audit(req, {
      action: 'training.session_updated',
      organisationId: existing.organisation_id,
      entityType: 'training_session',
      entityId: sessionId,
      metadata: { fields: Object.keys(patch).filter((k) => k !== 'updated_at') },
    }, trx);
  });
  return getSession(req.scope, req.principal, sessionId);
}

// ---- Materials (reuses Developer 3's documents service & repository) --------------------------

async function linkMaterial(req, sessionId, documentId) {
  const session = await repo.findVisibleSession(req.scope, req.principal, sessionId);
  if (!session) throw AppError.notFound();
  if (!(await documentRepo.existsInOrg(null, session.organisation_id, documentId))) {
    throw AppError.notFound();
  }
  let pendingEmails = [];
  await db.transaction(async (trx) => {
    const exists = await db.findOne('ct_session_materials', { session_id: sessionId, document_id: documentId }, trx);
    if (!exists) {
      await db.insert('ct_session_materials', { session_id: sessionId, document_id: documentId }, trx);
      await audit(req, {
        action: 'training.material_linked',
        organisationId: session.organisation_id,
        entityType: 'training_session',
        entityId: sessionId,
        metadata: { documentId },
      }, trx);
      const doc = await db.findOne('ct_documents', { id: documentId, organisation_id: session.organisation_id }, trx);
      if (doc && doc.visibility === 'shared') {
        const recipients = await notificationService.trainingSessionRecipients(trx, session);
        const res = await notificationService.notify(trx, {
          userIds: recipients,
          organisationId: session.organisation_id,
          type: 'training.materials_added',
          sourceId: sessionId,
          title: 'Training materials have been added to a session',
          linkPath: `/training/sessions/${sessionId}`,
          excludeUserId: req.principal.id,
        });
        pendingEmails = res.pendingEmails;
      }
    }
  });
  await notificationService.dispatchEmails(pendingEmails);
  return getSession(req.scope, req.principal, sessionId);
}

async function uploadMaterial(req, sessionId, rawFile, body) {
  const session = await repo.findVisibleSession(req.scope, req.principal, sessionId);
  if (!session) throw AppError.notFound();

  // Delegate storage & validation entirely to Developer 3's documents service (no duplicate upload path).
  const doc = await documentService.upload(req, session.organisation_id, rawFile, {
    title: body.title,
    description: body.description ?? null,
    category: 'training',
    visibility: body.visibility || 'shared',
  });

  let pendingEmails = [];
  await db.transaction(async (trx) => {
    await db.insert('ct_session_materials', { session_id: sessionId, document_id: doc.id }, trx);
    await audit(req, {
      action: 'training.material_uploaded',
      organisationId: session.organisation_id,
      entityType: 'training_session',
      entityId: sessionId,
      metadata: { documentId: doc.id },
    }, trx);
    if (doc.visibility === 'shared') {
      const recipients = await notificationService.trainingSessionRecipients(trx, session);
      const res = await notificationService.notify(trx, {
        userIds: recipients,
        organisationId: session.organisation_id,
        type: 'training.materials_added',
        sourceId: sessionId,
        title: 'Training materials have been added to a session',
        linkPath: `/training/sessions/${sessionId}`,
        excludeUserId: req.principal.id,
      });
      pendingEmails = res.pendingEmails;
    }
  });
  await notificationService.dispatchEmails(pendingEmails);
  return doc;
}

// ---- Bookings ---------------------------------------------------------------------------------

async function createBooking(req, sessionId, body) {
  const session = await repo.findVisibleSession(req.scope, req.principal, sessionId);
  if (!session) throw AppError.notFound();
  if (session.status === 'cancelled') throw AppError.conflict('Cannot book a cancelled training session');

  if (body.userId) {
    const membership = await db.findOne('ct_memberships', { organisation_id: session.organisation_id, user_id: body.userId }, null);
    if (!membership) {
      throw AppError.validation([{ field: 'body.userId', message: 'User does not belong to this organisation' }]);
    }
  }

  const id = newId();
  const now = nowSql();
  await db.transaction(async (trx) => {
    const locked = await db.findOne('ct_training_sessions', { id: sessionId, organisation_id: session.organisation_id }, trx, { forUpdate: true });
    if (!locked || locked.status === 'cancelled') throw AppError.conflict('Cannot book a cancelled training session');

    if (locked.capacity) {
      const booked = await db.count('ct_training_bookings', { session_id: sessionId, status: 'booked' }, trx);
      if (booked >= locked.capacity) {
        throw AppError.conflict('This training session is full');
      }
    }

    await db.insert('ct_training_bookings', {
      id,
      organisation_id: session.organisation_id,
      session_id: sessionId,
      user_id: body.userId ?? null,
      attendee_name: body.userId ? null : body.attendeeName,
      attendee_email: body.userId ? null : body.attendeeEmail,
      status: 'booked',
      created_by: req.principal.id,
      created_at: now,
      updated_at: now,
    }, trx);
    await audit(req, {
      action: 'training.booking_created',
      organisationId: session.organisation_id,
      entityType: 'training_booking',
      entityId: id,
      metadata: { sessionId },
    }, trx);
  });

  // D1-MP10: booking a session counts as training activity for the learner (best effort).
  if (body.userId) await assignmentProgress.afterLearnerActivity({ userId: body.userId, courseId: session.course_id, req });
  const bookings = await repo.listBookingsForSession(sessionId);
  return bookingToApi(bookings.find((b) => b.id === id));
}

// ---- Attendance & Certificates ----------------------------------------------------------------

async function recordAttendance(req, bookingId, attended) {
  const booking = await repo.findVisibleBooking(req.scope, req.principal, bookingId);
  if (!booking) throw AppError.notFound();
  if (booking.status === 'cancelled') throw AppError.conflict('Cannot record attendance for a cancelled booking');

  const now = nowSql();
  await db.transaction(async (trx) => {
    const existing = await db.findOne('ct_attendance', { booking_id: bookingId }, trx);
    if (existing) {
      await db.update('ct_attendance', { id: existing.id }, {
        attended,
        recorded_by: req.principal.id,
        recorded_at: now,
      }, trx);
    } else {
      await db.insert('ct_attendance', {
        id: newId(),
        organisation_id: booking.organisation_id,
        booking_id: bookingId,
        attended,
        recorded_by: req.principal.id,
        recorded_at: now,
      }, trx);
    }
    await audit(req, {
      action: 'training.attendance_recorded',
      organisationId: booking.organisation_id,
      entityType: 'training_booking',
      entityId: bookingId,
      metadata: { attended },
    }, trx);
  });

  // D1-MP10: attendance may complete a session-based assignment (best effort).
  if (booking.user_id) {
    const session = await db.findOne('ct_training_sessions', { id: booking.session_id });
    if (session) await assignmentProgress.afterLearnerActivity({ userId: booking.user_id, courseId: session.course_id, req });
  }
  const bookings = await repo.listBookingsForSession(booking.session_id);
  return bookingToApi(bookings.find((b) => b.id === bookingId));
}

async function issueCertificate(req, bookingId, body) {
  const booking = await repo.findVisibleBooking(req.scope, req.principal, bookingId);
  if (!booking) throw AppError.notFound();
  if (booking.status === 'cancelled') throw AppError.conflict('Cannot issue a certificate for a cancelled booking');

  if (body.documentId) {
    if (!(await documentRepo.existsInOrg(null, booking.organisation_id, body.documentId))) {
      throw AppError.notFound();
    }
  }

  let lastErr;
  let issuedResult = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await db.transaction(async (trx) => {
        const locked = await db.findOne('ct_training_bookings', { id: bookingId, organisation_id: booking.organisation_id }, trx, { forUpdate: true });
        if (!locked || locked.status === 'cancelled') throw AppError.conflict('Cannot issue a certificate for a cancelled booking');

        const attendance = await db.findOne('ct_attendance', { booking_id: bookingId }, trx);
        if (!attendance || !attendance.attended) {
          throw AppError.conflict('Attendance must be marked attended before issuing a certificate');
        }
        const already = await db.findOne('ct_certificates', { booking_id: bookingId }, trx);
        if (already) throw AppError.conflict('A certificate has already been issued for this booking');

        const session = await db.findOne('ct_training_sessions', { id: booking.session_id }, trx);
        const course = session ? await db.findOne('ct_courses', { id: session.course_id }, trx) : null;
        const trainer = session?.trainer_id
          ? await db.findOne('ct_users', { id: session.trainer_id }, trx, { columns: ['full_name'] })
          : null;
        const issuerName = trainer?.full_name || req.principal?.fullName || null;
        issuedResult = await certificateService.issueSessionCertificate(trx, req, {
          booking: locked, session, course, documentId: body.documentId ?? null, issuerName,
        });
      });
      await certificateService.finalizeIssuedCertificate(issuedResult, { req });
      // D1-MP10: a session certificate completes the learner's open assignment (best effort).
      if (booking.user_id) {
        const session = await db.findOne('ct_training_sessions', { id: booking.session_id });
        if (session) await assignmentProgress.afterLearnerActivity({ userId: booking.user_id, courseId: session.course_id, req });
      }
      const bookings = await repo.listBookingsForSession(booking.session_id);
      return bookingToApi(bookings.find((b) => b.id === bookingId));
    } catch (err) {
      if (isUniqueError(err)) {
        lastErr = err;
        continue;
      }
      throw err;
    }
  }
  throw lastErr || AppError.conflict('Could not generate a unique certificate number; please retry');
}

/**
 * Resolve certificate list visibility for client callers (D4-MP4-03).
 *
 * - Organisation-wide certificate listing requires `client.training.compliance.read` AND an
 *   unrestricted client scope (neither project-scoped `client_manager` nor self-scoped `client_learner`).
 * - Project-restricted (`client_manager`), self-restricted (`client_learner`), or roles lacking
 *   organisation-wide compliance permission are restricted to their OWN certificates (`c.user_id = scope.clientUserId`)
 *   provided they hold `client.training.certificates.self.read`.
 * - Callers holding neither org-wide compliance authority nor `client.training.certificates.self.read` receive 403.
 */
function resolveClientCertificateAccess(scope, principal) {
  if (!scope || !Array.isArray(scope.organisationIds) || !scope.organisationIds[0]) {
    throw AppError.forbidden();
  }
  const canReadOrgWide = Boolean(
    !scope.restrictToSelfTraining
      && !scope.restrictToProjectMembership
      && hasPermission(principal, 'client.training.compliance.read'),
  );
  if (canReadOrgWide) {
    return { organisationId: scope.organisationIds[0], selfOnly: false };
  }
  if (!hasPermission(principal, 'client.training.certificates.self.read') || !scope.clientUserId) {
    throw AppError.forbidden('You do not have permission to view organisation-wide training certificates');
  }
  return { organisationId: scope.organisationIds[0], selfOnly: true };
}

/**
 * Legacy-compatible list used by the existing learner/client certificate page. Covers session and
 * e-learning certificates while enforcing strict organisation and user-level authorization.
 */
async function listClientCertificates(scope, principal) {
  const access = resolveClientCertificateAccess(scope, principal);
  const selfOnly = access.selfOnly ? db.sql` AND c.user_id = ${scope.clientUserId}` : db.empty;
  const rows = await db.query(db.sql`
    SELECT c.id, c.organisation_id, c.booking_id, c.certificate_number, c.issued_at, c.document_id,
           c.expiry_date, c.revoked_at, c.superseded_by_certificate_id, c.source,
           s.id AS session_id, co.title AS course_title, u.full_name AS user_full_name, b.attendee_name
    FROM ct_certificates c
    LEFT JOIN ct_training_bookings b ON b.id = c.booking_id
    LEFT JOIN ct_training_sessions s ON s.id = b.session_id
    LEFT JOIN ct_courses co ON co.id = COALESCE(c.course_id, s.course_id)
    LEFT JOIN ct_users u ON u.id = COALESCE(c.user_id, b.user_id)
    WHERE c.organisation_id = ${access.organisationId}${selfOnly}
    ORDER BY c.issued_at DESC, c.id ASC`);
  const today = todaySql();
  const window = certificateLifecycle.readReminderConfig(process.env).expiringSoonDays;
  return rows.map((r) => {
    const expiresOn = r.expiry_date ? certificateLifecycle.toDateOnly(r.expiry_date) : null;
    return {
      ...toDto(r, ['id', 'organisation_id', 'booking_id', 'session_id', 'course_title', 'certificate_number', 'document_id', 'source']),
      issuedAt: toDto({ x_at: r.issued_at }, ['x_at']).xAt,
      expiresOn,
      status: certificateLifecycle.deriveStatus(r, today, window),
      attendeeName: r.user_full_name || r.attendee_name || null,
    };
  });
}

module.exports = {
  listCourses,
  getCourse,
  getCourseDetail,
  createCourse,
  updateCourse,
  publishCourse,
  unpublishCourse,
  archiveCourse,
  listSessions,
  getSession,
  createSession,
  updateSession,
  linkMaterial,
  uploadMaterial,
  createBooking,
  recordAttendance,
  issueCertificate,
  listClientCertificates,
};
