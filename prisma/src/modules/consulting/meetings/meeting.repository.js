'use strict';

const db = require('../../../database/db');
const { orgScope } = require('../../../core/middleware/authorize');
const { nowSql } = require('../../../core/utils');
const projectRepo = require('../projects/project.repository');
const documentRepo = require('../documents/document.repository');
const actionRepo = require('../actions/action.repository');

const { sql, empty } = db;
const T = 'ct_meetings';
const ATT = 'ct_meeting_attendees';

/**
 * WHERE fragment for meetings visible to the caller (alias `m` by default):
 *  - organisation scope enforced on every query
 *  - client_manager sees ONLY meetings on their member projects (excludes project_id IS NULL)
 */
function visibleMeetingFilter(scope, alias = 'm') {
  return db.and(
    orgScope(scope, `${alias}.organisation_id`),
    scope.restrictToProjectMembership
      ? sql`${db.id(`${alias}.project_id`)} IN (${projectRepo.visibleProjectIds(scope)})`
      : empty,
  );
}

const MEETING_FROM = sql`ct_meetings m
  JOIN ct_organisations o ON o.id = m.organisation_id
  LEFT JOIN ct_projects mp ON mp.id = m.project_id
  LEFT JOIN ct_users c ON c.id = m.created_by`;
const MEETING_SELECT = sql`
  m.id, m.organisation_id, o.name AS organisation_name, m.project_id, mp.title AS project_title, m.title,
  m.starts_at, m.ends_at, m.location_or_link, m.agenda_document_id, m.minutes, m.decisions, m.follow_up_date,
  m.status, m.created_by, c.full_name AS created_by_name, m.created_at, m.updated_at`;

async function list(scope, { page, pageSize, organisationId, projectId, status, upcoming }) {
  const now = nowSql();
  const filter = db.and(
    visibleMeetingFilter(scope),
    organisationId ? sql`m.organisation_id = ${organisationId}` : empty,
    projectId ? sql`m.project_id = ${projectId}` : empty,
    status ? sql`m.status = ${status}` : empty,
    upcoming === true ? sql`m.status = 'scheduled' AND m.starts_at >= ${now}` : empty,
    upcoming === false ? sql`(m.status <> 'scheduled' OR m.starts_at < ${now})` : empty,
  );
  return db.paginate({ select: MEETING_SELECT, from: MEETING_FROM, filter, orderBy: sql`m.starts_at ASC` }, { page, pageSize });
}

function findVisible(scope, id, c) {
  return db.first(sql`SELECT ${MEETING_SELECT} FROM ${MEETING_FROM} WHERE ${visibleMeetingFilter(scope)} AND m.id = ${id} LIMIT 1`, c);
}

function attendees(meetingId, c) {
  return db.query(sql`
    SELECT ma.user_id, u.full_name, u.email, u.user_type, ma.attended
    FROM ct_meeting_attendees ma
    JOIN ct_users u ON u.id = ma.user_id
    WHERE ma.meeting_id = ${meetingId}
    ORDER BY u.full_name ASC`, c);
}

function agendaDocument(scope, agendaDocumentId, c) {
  if (!agendaDocumentId) return null;
  return db.first(sql`
    SELECT d.id, d.title, d.visibility, d.current_version_id, d.current_version_number
    FROM ct_documents d
    WHERE ${documentRepo.visibleDocumentFilter(scope, 'd')} AND d.id = ${agendaDocumentId}
    LIMIT 1`, c);
}

function actionsForMeeting(scope, meetingId, c) {
  return db.query(sql`
    SELECT a.id, a.title, a.status, a.due_date, a.responsible_user_id
    FROM ct_actions a
    WHERE ${actionRepo.visibleActionFilter(scope, 'a')} AND a.meeting_id = ${meetingId}
    ORDER BY a.due_date ASC`, c);
}

const insert = (trx, row) => db.insert(T, row, trx);
const update = (trx, id, patch) => db.update(T, { id }, patch, trx);

async function replaceAttendees(trx, meetingId, rows) {
  await db.execute(sql`DELETE FROM ct_meeting_attendees WHERE meeting_id = ${meetingId}`, trx);
  if (!rows.length) return;
  await db.insert(ATT, rows.map((r) => ({
    meeting_id: meetingId,
    user_id: r.userId,
    attended: Boolean(r.attended),
  })), trx);
}

module.exports = {
  visibleMeetingFilter,
  list,
  findVisible,
  attendees,
  agendaDocument,
  actionsForMeeting,
  insert,
  update,
  replaceAttendees,
};
