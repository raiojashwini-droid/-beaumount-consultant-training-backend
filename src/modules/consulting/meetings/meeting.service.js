'use strict';

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');
const { assertOrgInScope } = require('../../../core/middleware/authorize');
const { audit } = require('../../../core/middleware/auditLogger');
const { newId, nowSql, toDto, compact } = require('../../../core/utils');
const projectRepo = require('../projects/project.repository');
const documentRepo = require('../documents/document.repository');
const actionService = require('../actions/action.service');
const notificationService = require('../notifications/notification.service');
const repo = require('./meeting.repository');

const COLUMNS = [
  'id',
  'organisation_id',
  'organisation_name',
  'project_id',
  'project_title',
  'title',
  'starts_at',
  'ends_at',
  'location_or_link',
  'agenda_document_id',
  'minutes',
  'decisions',
  'follow_up_date',
  'status',
  'created_by',
  'created_by_name',
  'created_at',
  'updated_at',
];

const ATTENDEE_COLUMNS = ['user_id', 'full_name', 'email', 'user_type', 'attended'];
const DOC_COLUMNS = ['id', 'title', 'visibility', 'current_version_id', 'current_version_number'];
const ACTION_COLUMNS = ['id', 'title', 'status', 'due_date', 'responsible_user_id'];

const toUtcSql = (iso) => nowSql(new Date(iso));
const toApi = (row) => toDto(row, COLUMNS);
const toAttendeeApi = (row) => ({ ...toDto(row, ATTENDEE_COLUMNS), attended: Boolean(row.attended) });
const toDocApi = (row) => toDto(row, DOC_COLUMNS);
const toActionApi = (row) => toDto(row, ACTION_COLUMNS);

function assertValidTimeRange(startsAtSql, endsAtSql) {
  if (endsAtSql && endsAtSql <= startsAtSql) {
    throw AppError.validation([{ field: 'body.endsAt', message: 'End time must be after start time' }]);
  }
}

async function lockMeeting(trx, id, organisationId) {
  const row = await db.findOne('ct_meetings', { id, organisation_id: organisationId }, trx, { forUpdate: true });
  if (!row) throw AppError.notFound();
  return row;
}

async function validateAttendees(c, organisationId, attendeeList) {
  const byUser = new Map();
  for (const a of attendeeList) {
    byUser.set(a.userId, { userId: a.userId, attended: Boolean(a.attended) });
  }
  const unique = [...byUser.values()];
  for (const a of unique) {
    const user = await db.findOne('ct_users', { id: a.userId, status: 'active' }, c);
    if (!user) {
      throw AppError.validation([{ field: 'body.attendees', message: 'All attendees must be active users in this organisation' }]);
    }
    if (user.user_type === 'staff') {
      const ok = ['admin', 'super_admin'].includes(user.staff_role)
        || Boolean(await db.findOne('ct_staff_assignments', { organisation_id: organisationId, user_id: a.userId }, c));
      if (!ok) {
        throw AppError.validation([{ field: 'body.attendees', message: 'Staff attendee is not assigned to this organisation' }]);
      }
    } else {
      const membership = await db.findOne('ct_memberships', { organisation_id: organisationId, user_id: a.userId }, c);
      if (!membership) {
        throw AppError.validation([{ field: 'body.attendees', message: 'Client attendee does not belong to this organisation' }]);
      }
    }
  }
  return unique;
}

async function list(scope, query) {
  const { rows, meta } = await repo.list(scope, query);
  return { data: rows.map(toApi), meta };
}

async function get(scope, id) {
  const row = await repo.findVisible(scope, id);
  if (!row) throw AppError.notFound();
  const [att, agendaDoc, actions] = await Promise.all([
    repo.attendees(id),
    repo.agendaDocument(scope, row.agenda_document_id),
    repo.actionsForMeeting(scope, id),
  ]);
  const api = toApi(row);
  // Do not leak the ID of an internal agenda document to clients.
  if (scope.clientUserId && row.agenda_document_id && !agendaDoc) {
    api.agendaDocumentId = null;
  }
  return {
    ...api,
    attendees: att.map(toAttendeeApi),
    agendaDocument: agendaDoc ? toDocApi(agendaDoc) : null,
    actions: actions.map(toActionApi),
  };
}

async function create(req, organisationId, body) {
  assertOrgInScope(req.scope, organisationId);
  const org = await db.findOne('ct_organisations', { id: organisationId }, null);
  if (!org) throw AppError.notFound();

  if (body.projectId) {
    const project = await projectRepo.findVisible(req.scope, body.projectId);
    if (!project || project.organisation_id !== organisationId) throw AppError.notFound();
  }
  if (body.agendaDocumentId) {
    if (!(await documentRepo.existsInOrg(null, organisationId, body.agendaDocumentId))) {
      throw AppError.notFound();
    }
  }

  const startsAtSql = toUtcSql(body.startsAt);
  const endsAtSql = body.endsAt ? toUtcSql(body.endsAt) : null;
  assertValidTimeRange(startsAtSql, endsAtSql);

  const attendeeRows = body.attendees !== undefined ? await validateAttendees(null, organisationId, body.attendees) : [];
  const id = newId();
  const now = nowSql();
  const status = body.status || 'scheduled';
  let pendingEmails = [];

  await db.transaction(async (trx) => {
    await repo.insert(trx, {
      id,
      organisation_id: organisationId, // always from :orgId path, never body
      project_id: body.projectId ?? null,
      title: body.title,
      starts_at: startsAtSql,
      ends_at: endsAtSql,
      location_or_link: body.locationOrLink ?? null,
      agenda_document_id: body.agendaDocumentId ?? null,
      minutes: body.minutes ?? null,
      decisions: body.decisions ?? null,
      follow_up_date: body.followUpDate ?? null,
      status,
      created_by: req.principal.id,
      created_at: now,
      updated_at: now,
    });
    if (attendeeRows.length) await repo.replaceAttendees(trx, id, attendeeRows);
    await audit(req, {
      action: 'meeting.scheduled',
      organisationId,
      entityType: 'meeting',
      entityId: id,
      metadata: { projectId: body.projectId ?? null, startsAt: startsAtSql, status },
    }, trx);
    if (status === 'scheduled' && attendeeRows.length) {
      const res = await notificationService.notify(trx, {
        userIds: attendeeRows.map((a) => a.userId),
        organisationId,
        type: 'meeting.scheduled',
        sourceId: id,
        title: 'A meeting has been scheduled',
        linkPath: `/meetings/${id}`,
        excludeUserId: req.principal.id,
      });
      pendingEmails = res.pendingEmails;
    }
  });
  await notificationService.dispatchEmails(pendingEmails);

  return get(req.scope, id);
}

async function update(req, id, body) {
  const visible = await repo.findVisible(req.scope, id);
  if (!visible) throw AppError.notFound();

  if (body.projectId) {
    const project = await projectRepo.findVisible(req.scope, body.projectId);
    if (!project || project.organisation_id !== visible.organisation_id) throw AppError.notFound();
  }
  if (body.agendaDocumentId) {
    if (!(await documentRepo.existsInOrg(null, visible.organisation_id, body.agendaDocumentId))) {
      throw AppError.notFound();
    }
  }
  const attendeeRows = body.attendees !== undefined ? await validateAttendees(null, visible.organisation_id, body.attendees) : null;

  await db.transaction(async (trx) => {
    const existing = await lockMeeting(trx, id, visible.organisation_id);
    const nextStartsAt = body.startsAt !== undefined ? toUtcSql(body.startsAt) : existing.starts_at;
    const nextEndsAt = body.endsAt !== undefined ? (body.endsAt ? toUtcSql(body.endsAt) : null) : existing.ends_at;
    assertValidTimeRange(nextStartsAt, nextEndsAt);

    const patch = compact({
      project_id: body.projectId,
      title: body.title,
      starts_at: body.startsAt !== undefined ? nextStartsAt : undefined,
      ends_at: body.endsAt !== undefined ? nextEndsAt : undefined,
      location_or_link: body.locationOrLink,
      agenda_document_id: body.agendaDocumentId,
      minutes: body.minutes,
      decisions: body.decisions,
      follow_up_date: body.followUpDate,
      status: body.status,
      updated_at: nowSql(),
    });

    await repo.update(trx, id, patch);
    if (attendeeRows !== null) await repo.replaceAttendees(trx, id, attendeeRows);

    const auditAction = body.status === 'cancelled' && existing.status !== 'cancelled'
      ? 'meeting.cancelled'
      : (body.minutes !== undefined || body.decisions !== undefined)
        ? 'meeting.minutes_recorded'
        : 'meeting.updated';

    await audit(req, {
      action: auditAction,
      organisationId: visible.organisation_id,
      entityType: 'meeting',
      entityId: id,
      metadata: { fields: Object.keys(patch).filter((k) => k !== 'updated_at'), from: existing.status, to: body.status },
    }, trx);
  });

  return get(req.scope, id);
}

async function cancel(req, id) {
  const visible = await repo.findVisible(req.scope, id);
  if (!visible) throw AppError.notFound();

  await db.transaction(async (trx) => {
    const existing = await lockMeeting(trx, id, visible.organisation_id);
    if (existing.status === 'held') {
      throw AppError.conflict('Cannot cancel a meeting that has already been held');
    }
    if (existing.status === 'cancelled') return;

    await repo.update(trx, id, { status: 'cancelled', updated_at: nowSql() });
    await audit(req, {
      action: 'meeting.cancelled',
      organisationId: visible.organisation_id,
      entityType: 'meeting',
      entityId: id,
      metadata: { from: existing.status, to: 'cancelled' },
    }, trx);
  });

  return get(req.scope, id);
}

/** Reuse actions service to create an action linked to this meeting via ct_actions.meeting_id. */
async function createAction(req, meetingId, body) {
  const meeting = await repo.findVisible(req.scope, meetingId);
  if (!meeting) throw AppError.notFound();
  const actionBody = {
    ...body,
    projectId: body.projectId !== undefined ? body.projectId : meeting.project_id,
  };
  return actionService.create(req, meeting.organisation_id, actionBody, { meetingId });
}

module.exports = { list, get, create, update, cancel, createAction };
