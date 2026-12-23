'use strict';

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');
const { assertOrgInScope } = require('../../../core/middleware/authorize');
const { audit } = require('../../../core/middleware/auditLogger');
const { newId, nowSql, toDto, compact } = require('../../../core/utils');
const documentRepo = require('../documents/document.repository');
const documentService = require('../documents/document.service');
const notificationService = require('../notifications/notification.service');
const repo = require('./training.repository');

const COURSE_COLS = ['id', 'title', 'description', 'learning_objectives', 'category', 'duration_minutes', 'status', 'created_by', 'created_at', 'updated_at'];
const SESSION_COLS = [
  'id', 'organisation_id', 'organisation_name', 'course_id', 'course_title', 'course_category', 'duration_minutes',
  'trainer_id', 'trainer_name', 'starts_at', 'ends_at', 'location', 'capacity', 'status', 'created_at', 'updated_at',
];
const MATERIAL_COLS = ['id', 'title', 'visibility', 'current_version_id', 'current_version_number'];

const isUniqueError = (err) => db.isDuplicateKeyError(err);

const toUtcSql = (iso) => nowSql(new Date(iso));
const courseToApi = (row) => toDto(row, COURSE_COLS);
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

async function listCourses(query, opts) {
  const { rows, meta } = await repo.listCourses(query, opts);
  return { data: rows.map(courseToApi), meta };
}

async function getCourse(courseId, { activeOnly = false } = {}) {
  const row = await db.findOne('ct_courses', { id: courseId, status: activeOnly ? 'active' : undefined });
  if (!row) throw AppError.notFound();
  return courseToApi(row);
}

async function createCourse(req, body) {
  const id = newId();
  const now = nowSql();
  await db.transaction(async (trx) => {
    await db.insert('ct_courses', {
      id,
      title: body.title,
      description: body.description ?? null,
      learning_objectives: body.learningObjectives ?? null,
      category: body.category ?? null,
      duration_minutes: body.durationMinutes ?? null,
      status: body.status || 'active',
      created_by: req.principal.id,
      created_at: now,
      updated_at: now,
    }, trx);
    await audit(req, { action: 'training.course_created', entityType: 'course', entityId: id }, trx);
  });
  return getCourse(id);
}

async function updateCourse(req, courseId, body) {
  const existing = await db.findOne('ct_courses', { id: courseId }, null);
  if (!existing) throw AppError.notFound();
  const patch = compact({
    title: body.title,
    description: body.description,
    learning_objectives: body.learningObjectives,
    category: body.category,
    duration_minutes: body.durationMinutes,
    status: body.status,
    updated_at: nowSql(),
  });
  await db.transaction(async (trx) => {
    await db.update('ct_courses', { id: courseId }, patch, trx);
    await audit(req, {
      action: 'training.course_updated',
      entityType: 'course',
      entityId: courseId,
      metadata: { fields: Object.keys(patch).filter((k) => k !== 'updated_at') },
    }, trx);
  });
  return getCourse(courseId);
}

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
    repo.listBookingsForSession(sessionId),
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

  const bookings = await repo.listBookingsForSession(booking.session_id);
  return bookingToApi(bookings.find((b) => b.id === bookingId));
}

async function nextCertificateNumber(trx, year) {
  const prefix = `BC-${year}-`;
  const last = await db.first(db.sql`SELECT certificate_number FROM ct_certificates
    WHERE certificate_number LIKE ${`${prefix}%`}
    ORDER BY certificate_number DESC LIMIT 1 FOR UPDATE`, trx);
  const seq = last ? Number(last.certificate_number.slice(prefix.length)) + 1 : 1;
  return `${prefix}${String(seq).padStart(5, '0')}`;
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

  const year = new Date().getUTCFullYear();
  let lastErr;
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

        const certificateNumber = await nextCertificateNumber(trx, year);
        const id = newId();
        await db.insert('ct_certificates', {
          id,
          organisation_id: booking.organisation_id,
          booking_id: bookingId,
          certificate_number: certificateNumber,
          issued_at: nowSql(),
          document_id: body.documentId ?? null,
        }, trx);
        await audit(req, {
          action: 'training.certificate_issued',
          organisationId: booking.organisation_id,
          entityType: 'training_certificate',
          entityId: id,
          metadata: { bookingId, certificateNumber, documentId: body.documentId ?? null },
        }, trx);
      });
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

async function listClientCertificates(scope) {
  const rows = await db.query(db.sql`
    SELECT c.id, c.organisation_id, c.booking_id, c.certificate_number, c.issued_at, c.document_id,
           s.id AS session_id, co.title AS course_title, u.full_name AS user_full_name, b.attendee_name
    FROM ct_certificates c
    JOIN ct_training_bookings b ON b.id = c.booking_id
    JOIN ct_training_sessions s ON s.id = b.session_id
    JOIN ct_courses co ON co.id = s.course_id
    LEFT JOIN ct_users u ON u.id = b.user_id
    WHERE c.organisation_id = ${scope.organisationIds[0]}
    ORDER BY c.issued_at DESC`);
  return rows.map((r) => ({
    ...toDto(r, ['id', 'organisation_id', 'booking_id', 'session_id', 'course_title', 'certificate_number', 'document_id']),
    issuedAt: toDto({ x_at: r.issued_at }, ['x_at']).xAt,
    attendeeName: r.user_full_name || r.attendee_name || null,
  }));
}

module.exports = {
  listCourses,
  getCourse,
  createCourse,
  updateCourse,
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
