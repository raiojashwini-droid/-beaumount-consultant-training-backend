'use strict';

const { newId, nowSql, todaySql } = require('../../src/core/utils');

/** Learners may only open courses assigned to them; give one learner an open assignment. */
async function assignCourse(ctx, userKey, courseId) {
  const userId = ctx.users[userKey].id;
  const membership = await ctx.db.findOne('ct_memberships', { user_id: userId });
  const now = nowSql();
  const id = newId();
  await ctx.db.insert('ct_training_assignments', {
    id,
    organisation_id: membership.organisation_id,
    course_id: courseId,
    user_id: userId,
    assignment_type: 'optional',
    assigned_at: now,
    assignment_date: todaySql(),
    status: 'not_started',
    active_key: true,
    created_at: now,
    updated_at: now,
  });
  return id;
}

/**
 * Start a quiz attempt. Tests about certificates earned without an assignment use this: when the
 * learner has none, one exists only while the attempt starts and leaves no trace in the counts.
 */
async function startQuiz(ctx, userKey, quizId) {
  const userId = ctx.users[userKey].id;
  const quiz = await ctx.db.findOne('ct_quizzes', { id: quizId });
  const held = await ctx.db.first(ctx.db.sql`SELECT id FROM ct_training_assignments
    WHERE user_id = ${userId} AND course_id = ${quiz.course_id} AND status <> 'cancelled' LIMIT 1`);
  const temporary = held ? null : await assignCourse(ctx, userKey, quiz.course_id);
  const res = await ctx.as(userKey).post(`/client/training/quizzes/${quizId}/attempts`, {});
  if (temporary) {
    await ctx.db.remove('ct_training_assignment_events', { assignment_id: temporary });
    await ctx.db.remove('ct_training_assignments', { id: temporary });
  }
  return res;
}

module.exports = { assignCourse, startQuiz };
