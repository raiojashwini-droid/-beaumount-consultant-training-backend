'use strict';

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const storage = require('../../../config/storage');
const { parseSingleFileUpload } = require('../documents/upload.middleware');
const { uploadRateLimit } = require('../documents/uploadRateLimit');
const v = require('./training.validation');
const lmsV = require('./training.lms.validation');
const service = require('./training.service');
const lmsService = require('./training.lms.service');

/**
 * Stream a prepared lesson material. Supports one HTTP byte range (206) for media playback;
 * an unsatisfiable range gets 416 without opening storage. Without a Range header the response
 * is the same full download as before, plus "Accept-Ranges: bytes".
 */
function streamPreparedMaterial(res, next, file, { extraHeaders = {} } = {}) {
  if (file.rangeNotSatisfiable) {
    res.set({
      'Content-Range': `bytes */${file.sizeBytes}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
      ...extraHeaders,
    });
    return res.status(416).end();
  }
  const cleanupStream = () => {
    if (file?.stream && !file.stream.destroyed) file.stream.destroy();
  };
  const length = file.range ? file.range.end - file.range.start + 1 : file.sizeBytes;
  res.set({
    'Content-Type': file.mimeType,
    'Content-Length': String(length),
    'Content-Disposition': storage.buildContentDisposition(file.filename),
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, no-store',
    'X-Document-Version': String(file.versionNumber),
    ETag: `"${file.sha256Checksum}"`,
    ...extraHeaders,
  });
  if (file.range) {
    res.status(206);
    res.set('Content-Range', `bytes ${file.range.start}-${file.range.end}/${file.sizeBytes}`);
  }
  res.once('close', () => {
    if (!res.writableEnded) cleanupStream();
  });
  res.once('error', cleanupStream);
  file.stream.once('error', (err) => {
    cleanupStream();
    if (!res.headersSent) return next(err);
    if (!res.destroyed) res.destroy();
    return undefined;
  });
  return file.stream.pipe(res);
}

async function sendMaterialDownload(req, res, next, { courseId, lessonId, materialId, isClient }) {
  let file;
  try {
    file = await lmsService.prepareLessonMaterialDownload(req, courseId, lessonId, materialId, {
      isClient,
      rangeHeader: req.get('range'),
    });
    return streamPreparedMaterial(res, next, file);
  } catch (err) {
    if (file?.stream && !file.stream.destroyed) file.stream.destroy();
    return next(err);
  }
}

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get('/courses', requirePermission('training.course.read'), validate({ query: v.listCourses }), async (req, res) => {
  res.json(await service.listCourses(req.valid.query));
});

adminRouter.post('/courses', requirePermission('training.course.manage'), validate({ body: v.createCourse }), async (req, res) => {
  res.status(201).json({ data: await service.createCourse(req, req.valid.body) });
});

adminRouter.patch('/courses/:courseId', requirePermission('training.course.manage'), validate({ params: v.courseIdParam, body: v.updateCourse }), async (req, res) => {
  res.json({ data: await service.updateCourse(req, req.valid.params.courseId, req.valid.body) });
});

adminRouter.get('/courses/:courseId', requirePermission('training.course.read'), validate({ params: v.courseIdParam }), async (req, res) => {
  res.json({ data: await service.getCourseDetail(req.scope, req.valid.params.courseId, { isClient: false }) });
});

adminRouter.post('/courses/:courseId/publish', requirePermission('training.course.manage'), validate({ params: v.courseIdParam }), async (req, res) => {
  res.json({ data: await service.publishCourse(req, req.valid.params.courseId) });
});

adminRouter.post('/courses/:courseId/unpublish', requirePermission('training.course.manage'), validate({ params: v.courseIdParam }), async (req, res) => {
  res.json({ data: await service.unpublishCourse(req, req.valid.params.courseId) });
});

adminRouter.post('/courses/:courseId/archive', requirePermission('training.course.manage'), validate({ params: v.courseIdParam }), async (req, res) => {
  res.json({ data: await service.archiveCourse(req, req.valid.params.courseId) });
});

// ---- Course categories (D1-MP5) ---------------------------------------------------------------
adminRouter.get('/course-categories', requirePermission('training.course.read'), validate({ query: lmsV.listCategories }), async (req, res) => {
  res.json(await lmsService.listCategories(req.valid.query));
});

adminRouter.post('/course-categories', requirePermission('training.course.manage'), validate({ body: lmsV.createCategory }), async (req, res) => {
  res.status(201).json({ data: await lmsService.createCategory(req, req.valid.body) });
});

adminRouter.patch('/course-categories/:categoryId', requirePermission('training.course.manage'), validate({ params: lmsV.categoryIdParam, body: lmsV.updateCategory }), async (req, res) => {
  res.json({ data: await lmsService.updateCategory(req, req.valid.params.categoryId, req.valid.body) });
});

// ---- Course modules, lessons & materials (D1-MP5) ---------------------------------------------
adminRouter.get('/courses/:courseId/modules', requirePermission('training.course.read'), validate({ params: v.courseIdParam }), async (req, res) => {
  res.json({ data: await lmsService.listModules(req.scope, req.valid.params.courseId, { isClient: false }) });
});

adminRouter.post('/courses/:courseId/modules', requirePermission('training.course.manage'), validate({ params: v.courseIdParam, body: lmsV.createModule }), async (req, res) => {
  res.status(201).json({ data: await lmsService.createModule(req, req.valid.params.courseId, req.valid.body) });
});

adminRouter.put('/courses/:courseId/modules/reorder', requirePermission('training.course.manage'), validate({ params: v.courseIdParam, body: lmsV.reorderModules }), async (req, res) => {
  res.json({ data: await lmsService.reorderModules(req, req.valid.params.courseId, req.valid.body.moduleIds) });
});

adminRouter.patch('/courses/:courseId/modules/:moduleId', requirePermission('training.course.manage'), validate({ params: lmsV.courseModuleParams, body: lmsV.updateModule }), async (req, res) => {
  res.json({ data: await lmsService.updateModule(req, req.valid.params.courseId, req.valid.params.moduleId, req.valid.body) });
});

adminRouter.post('/courses/:courseId/modules/:moduleId/lessons', requirePermission('training.course.manage'), validate({ params: lmsV.courseModuleParams, body: lmsV.createLesson }), async (req, res) => {
  res.status(201).json({ data: await lmsService.createLesson(req, req.valid.params.courseId, req.valid.params.moduleId, req.valid.body) });
});

adminRouter.put('/courses/:courseId/modules/:moduleId/lessons/reorder', requirePermission('training.course.manage'), validate({ params: lmsV.courseModuleParams, body: lmsV.reorderLessons }), async (req, res) => {
  res.json({ data: await lmsService.reorderLessons(req, req.valid.params.courseId, req.valid.params.moduleId, req.valid.body.lessonIds) });
});

adminRouter.patch('/courses/:courseId/lessons/:lessonId', requirePermission('training.course.manage'), validate({ params: lmsV.courseLessonParams, body: lmsV.updateLesson }), async (req, res) => {
  res.json({ data: await lmsService.updateLesson(req, req.valid.params.courseId, req.valid.params.lessonId, req.valid.body) });
});

adminRouter.post('/courses/:courseId/lessons/:lessonId/materials', requirePermission('training.course.manage'), validate({ params: lmsV.courseLessonParams, body: lmsV.linkLessonMaterial }), async (req, res) => {
  res.status(201).json({ data: await lmsService.linkLessonMaterial(req, req.valid.params.courseId, req.valid.params.lessonId, req.valid.body) });
});

adminRouter.post(
  '/courses/:courseId/lessons/:lessonId/materials/upload',
  requirePermission('training.course.manage', 'document.write'),
  validate({ params: lmsV.courseLessonParams }),
  uploadRateLimit,
  parseSingleFileUpload({ fieldName: 'file' }),
  validate({ body: lmsV.uploadLessonMaterialFields }),
  async (req, res) => {
    res.status(201).json({
      data: await lmsService.uploadLessonMaterial(req, req.valid.params.courseId, req.valid.params.lessonId, req.uploadedFile, req.valid.body),
    });
  },
);

adminRouter.patch('/courses/:courseId/lessons/:lessonId/materials/:materialId', requirePermission('training.course.manage'), validate({ params: lmsV.courseMaterialParams, body: lmsV.updateLessonMaterial }), async (req, res) => {
  res.json({ data: await lmsService.updateLessonMaterial(req, req.valid.params.courseId, req.valid.params.lessonId, req.valid.params.materialId, req.valid.body) });
});

adminRouter.get('/courses/:courseId/lessons/:lessonId/materials/:materialId/download', requirePermission('training.course.read'), validate({ params: lmsV.courseMaterialParams }), async (req, res, next) => (
  sendMaterialDownload(req, res, next, { ...req.valid.params, isClient: false })
));

// ---- Online quizzes (D1-MP5) ------------------------------------------------------------------
adminRouter.get('/courses/:courseId/quizzes', requirePermission('training.course.read'), validate({ params: v.courseIdParam }), async (req, res) => {
  res.json({ data: await lmsService.listQuizzes(req.scope, req.valid.params.courseId, { activeOnly: false }) });
});

adminRouter.post('/courses/:courseId/quizzes', requirePermission('training.course.manage'), validate({ params: v.courseIdParam, body: lmsV.createQuiz }), async (req, res) => {
  res.status(201).json({ data: await lmsService.createQuiz(req, req.valid.params.courseId, req.valid.body) });
});

adminRouter.get('/quizzes/:quizId', requirePermission('training.course.read'), validate({ params: lmsV.quizIdParam }), async (req, res) => {
  res.json({ data: await lmsService.getQuizDetail(req.principal, req.scope, req.valid.params.quizId, { isClient: false }) });
});

adminRouter.patch('/quizzes/:quizId', requirePermission('training.course.manage'), validate({ params: lmsV.quizIdParam, body: lmsV.updateQuiz }), async (req, res) => {
  res.json({ data: await lmsService.updateQuiz(req, req.valid.params.quizId, req.valid.body) });
});

adminRouter.post('/quizzes/:quizId/questions', requirePermission('training.course.manage'), validate({ params: lmsV.quizIdParam, body: lmsV.createQuestion }), async (req, res) => {
  res.status(201).json({ data: await lmsService.createQuestion(req, req.valid.params.quizId, req.valid.body) });
});

adminRouter.put('/quizzes/:quizId/questions/reorder', requirePermission('training.course.manage'), validate({ params: lmsV.quizIdParam, body: lmsV.reorderQuestions }), async (req, res) => {
  res.json({ data: await lmsService.reorderQuestions(req, req.valid.params.quizId, req.valid.body.questionIds) });
});

adminRouter.patch('/quizzes/:quizId/questions/:questionId', requirePermission('training.course.manage'), validate({ params: lmsV.quizQuestionParams, body: lmsV.updateQuestion }), async (req, res) => {
  res.json({ data: await lmsService.updateQuestion(req, req.valid.params.quizId, req.valid.params.questionId, req.valid.body) });
});

adminRouter.get('/quizzes/:quizId/attempts', requirePermission('training.compliance.read'), validate({ params: lmsV.quizIdParam, query: lmsV.listAdminAttempts }), async (req, res) => {
  res.json(await lmsService.listAdminQuizAttempts(req.scope, req.valid.params.quizId, req.valid.query));
});

// ---- D1-MP9: safe deletion and manual grading ---------------------------------------------------
// Deletes are refused with 409 while learner data or child rows still depend on the item.
adminRouter.delete('/courses/:courseId/modules/:moduleId', requirePermission('training.course.manage'), validate({ params: lmsV.courseModuleParams }), async (req, res) => {
  res.json({ data: await lmsService.deleteModule(req, req.valid.params.courseId, req.valid.params.moduleId) });
});

adminRouter.delete('/courses/:courseId/lessons/:lessonId', requirePermission('training.course.manage'), validate({ params: lmsV.courseLessonParams }), async (req, res) => {
  res.json({ data: await lmsService.deleteLesson(req, req.valid.params.courseId, req.valid.params.lessonId) });
});

adminRouter.delete('/courses/:courseId/lessons/:lessonId/materials/:materialId', requirePermission('training.course.manage'), validate({ params: lmsV.courseMaterialParams }), async (req, res) => {
  res.json({ data: await lmsService.deleteLessonMaterial(req, req.valid.params.courseId, req.valid.params.lessonId, req.valid.params.materialId) });
});

adminRouter.delete('/quizzes/:quizId', requirePermission('training.course.manage'), validate({ params: lmsV.quizIdParam }), async (req, res) => {
  res.json({ data: await lmsService.deleteQuiz(req, req.valid.params.quizId) });
});

adminRouter.delete('/quizzes/:quizId/questions/:questionId', requirePermission('training.course.manage'), validate({ params: lmsV.quizQuestionParams }), async (req, res) => {
  res.json({ data: await lmsService.deleteQuestion(req, req.valid.params.quizId, req.valid.params.questionId) });
});

// Grading can issue a certificate, so it uses the existing certificate-issuing permission
// (super_admin, admin, trainer); staff outside the attempt's organisation scope get 404.
adminRouter.post('/quiz-attempts/:attemptId/grade', requirePermission('training.certificate.issue'), validate({ params: lmsV.attemptIdParam, body: lmsV.gradeAttempt }), async (req, res) => {
  res.json({ data: await lmsService.gradeAttempt(req, req.valid.params.attemptId, req.valid.body) });
});

adminRouter.get('/training-sessions', requirePermission('training.session.read'), validate({ query: v.listSessionsAdmin }), async (req, res) => {
  res.json(await service.listSessions(req.scope, req.principal, req.valid.query));
});

adminRouter.post(
  '/organisations/:orgId/training-sessions',
  requirePermission('training.session.create'),
  validate({ params: v.orgIdParam, body: v.createSession }),
  async (req, res) => {
    res.status(201).json({ data: await service.createSession(req, req.valid.params.orgId, req.valid.body) });
  },
);

adminRouter.get('/training-sessions/:sessionId', requirePermission('training.session.read'), validate({ params: v.sessionIdParam }), async (req, res) => {
  res.json({ data: await service.getSession(req.scope, req.principal, req.valid.params.sessionId) });
});

adminRouter.patch(
  '/training-sessions/:sessionId',
  requirePermission('training.session.manage'),
  validate({ params: v.sessionIdParam, body: v.updateSession }),
  async (req, res) => {
    res.json({ data: await service.updateSession(req, req.valid.params.sessionId, req.valid.body) });
  },
);

adminRouter.post(
  '/training-sessions/:sessionId/materials',
  requirePermission('training.session.manage'),
  validate({ params: v.sessionIdParam, body: v.linkMaterial }),
  async (req, res) => {
    res.status(201).json({ data: await service.linkMaterial(req, req.valid.params.sessionId, req.valid.body.documentId) });
  },
);

adminRouter.post(
  '/training-sessions/:sessionId/materials/upload',
  requirePermission('training.session.manage', 'document.write'),
  validate({ params: v.sessionIdParam }),
  parseSingleFileUpload({ fieldName: 'file' }),
  validate({ body: v.uploadMaterialFields }),
  async (req, res) => {
    res.status(201).json({ data: await service.uploadMaterial(req, req.valid.params.sessionId, req.uploadedFile, req.valid.body) });
  },
);

adminRouter.post(
  '/training-sessions/:sessionId/bookings',
  requirePermission('training.session.manage'),
  validate({ params: v.sessionIdParam, body: v.createBooking }),
  async (req, res) => {
    res.status(201).json({ data: await service.createBooking(req, req.valid.params.sessionId, req.valid.body) });
  },
);

adminRouter.put(
  '/training-bookings/:bookingId/attendance',
  requirePermission('training.attendance.manage'),
  validate({ params: v.bookingIdParam, body: v.recordAttendance }),
  async (req, res) => {
    res.json({ data: await service.recordAttendance(req, req.valid.params.bookingId, req.valid.body.attended) });
  },
);

adminRouter.post(
  '/training-bookings/:bookingId/certificate',
  requirePermission('training.certificate.issue'),
  validate({ params: v.bookingIdParam, body: v.issueCertificate }),
  async (req, res) => {
    res.status(201).json({ data: await service.issueCertificate(req, req.valid.params.bookingId, req.valid.body) });
  },
);

// ---- Client: mounted at /api/consulting/client ------------------------------------------------
const clientRouter = express.Router();

clientRouter.get('/training/courses', requirePermission('client.training.read'), validate({ query: v.listCourses }), async (req, res) => {
  res.json(await service.listCourses(req.valid.query, { activeOnly: true, scope: req.scope }));
});

clientRouter.get('/training/categories', requirePermission('client.training.read'), async (req, res) => {
  res.json({ data: await lmsService.listCategories({}, { activeOnly: true }) });
});

clientRouter.get('/training/courses/:courseId', requirePermission('client.training.read'), validate({ params: v.courseIdParam }), async (req, res) => {
  res.json({ data: await service.getCourseDetail(req.scope, req.valid.params.courseId, { isClient: true }) });
});

clientRouter.get('/training/courses/:courseId/lessons/:lessonId', requirePermission('client.training.read'), validate({ params: lmsV.courseLessonParams }), async (req, res) => {
  res.json({ data: await lmsService.getClientLesson(req.scope, req.valid.params.courseId, req.valid.params.lessonId) });
});

clientRouter.get('/training/courses/:courseId/lessons/:lessonId/materials/:materialId/download', requirePermission('client.training.read'), validate({ params: lmsV.courseMaterialParams }), async (req, res, next) => (
  sendMaterialDownload(req, res, next, { ...req.valid.params, isClient: true })
));

// D1-MP9: short-lived playback link for a private material (media elements cannot send the bearer token).
clientRouter.post('/training/courses/:courseId/lessons/:lessonId/materials/:materialId/playback-token', requirePermission('client.training.read'), validate({ params: lmsV.courseMaterialParams }), async (req, res) => {
  res.status(201).json({
    data: await lmsService.issuePlaybackToken(req, req.valid.params.courseId, req.valid.params.lessonId, req.valid.params.materialId),
  });
});

clientRouter.get('/training/courses/:courseId/quizzes', requirePermission('client.training.read'), validate({ params: v.courseIdParam }), async (req, res) => {
  res.json({ data: await lmsService.listQuizzes(req.scope, req.valid.params.courseId, { activeOnly: true }) });
});

clientRouter.get('/training/quizzes/:quizId', requirePermission('client.training.read'), validate({ params: lmsV.quizIdParam }), async (req, res) => {
  res.json({ data: await lmsService.getQuizDetail(req.principal, req.scope, req.valid.params.quizId, { isClient: true }) });
});

clientRouter.post('/training/quizzes/:quizId/attempts', requirePermission('client.training.self.complete'), validate({ params: lmsV.quizIdParam, body: lmsV.startAttempt }), async (req, res) => {
  const result = await lmsService.startAttempt(req, req.valid.params.quizId, req.valid.body);
  res.status(result.statusCode).json({ data: result.data });
});

clientRouter.get('/training/quizzes/:quizId/attempts', requirePermission('client.training.self.read'), validate({ params: lmsV.quizIdParam, query: lmsV.listMyAttempts }), async (req, res) => {
  res.json(await lmsService.listClientQuizAttempts(req.scope, req.principal.id, { ...req.valid.query, quizId: req.valid.params.quizId }));
});

clientRouter.get('/training/my-quiz-attempts', requirePermission('client.training.self.read'), validate({ query: lmsV.listMyAttempts }), async (req, res) => {
  res.json(await lmsService.listClientQuizAttempts(req.scope, req.principal.id, req.valid.query));
});

clientRouter.get('/training/quiz-attempts/:attemptId', requirePermission('client.training.self.read'), validate({ params: lmsV.attemptIdParam }), async (req, res) => {
  res.json({ data: await lmsService.getClientAttempt(req, req.valid.params.attemptId) });
});

clientRouter.post('/training/quiz-attempts/:attemptId/submit', requirePermission('client.training.self.complete'), validate({ params: lmsV.attemptIdParam, body: lmsV.submitAttempt }), async (req, res) => {
  res.json({ data: await lmsService.submitAttempt(req, req.valid.params.attemptId, req.valid.body) });
});

clientRouter.get('/training/sessions', requirePermission('client.training.read'), validate({ query: v.listSessionsClient }), async (req, res) => {
  res.json(await service.listSessions(req.scope, req.principal, req.valid.query));
});

clientRouter.get('/training/sessions/:sessionId', requirePermission('client.training.read'), validate({ params: v.sessionIdParam }), async (req, res) => {
  res.json({ data: await service.getSession(req.scope, req.principal, req.valid.params.sessionId) });
});

clientRouter.post(
  '/training/sessions/:sessionId/bookings',
  requirePermission('client.training.book'),
  validate({ params: v.sessionIdParam, body: v.createBooking }),
  async (req, res) => {
    res.status(201).json({ data: await service.createBooking(req, req.valid.params.sessionId, req.valid.body) });
  },
);

clientRouter.get(
  '/training/certificates',
  requirePermission('client.training.read'),
  validate({ query: v.listCertificatesClient }),
  async (req, res) => {
    res.json({ data: await service.listClientCertificates(req.scope, req.principal) });
  },
);

// ---- D1-MP9 playback: mounted at /api/consulting/playback (no session header) -----------------
// The path token is the credential: short-lived, bound to one learner and one material, and
// re-checked against live access on every request.
const playbackRouter = express.Router();

playbackRouter.get('/:token', validate({ params: lmsV.playbackTokenParam }), async (req, res, next) => {
  let file;
  try {
    file = await lmsService.preparePlayback(req, req.valid.params.token);
    // Attachment disposition, as for every document download; media elements still play it.
    return streamPreparedMaterial(res, next, file, { extraHeaders: { 'Referrer-Policy': 'no-referrer' } });
  } catch (err) {
    if (file?.stream && !file.stream.destroyed) file.stream.destroy();
    return next(err);
  }
});

module.exports = { adminRouter, clientRouter, playbackRouter };
