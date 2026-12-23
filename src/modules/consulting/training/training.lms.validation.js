'use strict';

const { z, uuid, trimmed, optionalText, pagination, idParam } = require('../common.validation');

const COURSE_TYPES = Object.freeze([
  'mandatory',
  'professional_development',
  'compliance',
  'induction',
  'general',
]);

const COURSE_DIFFICULTIES = Object.freeze([
  'beginner',
  'intermediate',
  'advanced',
  'all_levels',
]);

const MATERIAL_TYPES = Object.freeze([
  'video',
  'pdf',
  'document',
  'text',
  'external_link',
]);

// D1-MP9: "quiz" is a lesson type only (a quiz attached to a lesson); it is not a file material type.
const LESSON_CONTENT_TYPES = Object.freeze([...MATERIAL_TYPES, 'quiz']);

const QUIZ_STATUSES = Object.freeze(['draft', 'active', 'archived']);
const QUIZ_QUESTION_TYPES = Object.freeze([
  'single_choice',
  'multiple_choice',
  'true_false',
  'short_answer',
]);
const QUIZ_ATTEMPT_STATUSES = Object.freeze([
  'in_progress',
  'submitted',
  'pending_manual_review',
  'expired',
]);

const safeExternalUrl = z
  .string()
  .trim()
  .max(1000)
  .refine((val) => {
    try {
      const parsed = new URL(val);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      return false;
    }
  }, 'URL must be a valid http:// or https:// address');

const optionalExternalUrl = safeExternalUrl.nullable().optional();

const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(100)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug may contain lowercase letters, numbers, and hyphens only');

const courseCodeSchema = z
  .string()
  .trim()
  .min(1)
  .max(50)
  .regex(/^[A-Za-z0-9._-]+$/, 'Course code may contain letters, numbers, dot, dash, and underscore only');

const createCategory = z
  .object({
    name: trimmed(100),
    slug: slugSchema.optional(),
    description: optionalText(500),
    sortOrder: z.number().int().min(0).max(10000).optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

const updateCategory = z
  .object({
    name: trimmed(100).optional(),
    slug: slugSchema.optional(),
    description: optionalText(500),
    sortOrder: z.number().int().min(0).max(10000).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

const listCategories = z
  .object({
    ...pagination,
    activeOnly: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
    search: z.string().trim().max(100).optional(),
  })
  .strict();

const createModule = z
  .object({
    title: trimmed(200),
    description: optionalText(5000),
    sortOrder: z.number().int().min(0).max(10000).optional(),
    isPublished: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

const updateModule = z
  .object({
    title: trimmed(200).optional(),
    description: optionalText(5000),
    sortOrder: z.number().int().min(0).max(10000).optional(),
    isPublished: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

const reorderModules = z
  .object({
    moduleIds: z.array(uuid).min(1).max(200),
  })
  .strict();

const createLesson = z
  .object({
    title: trimmed(200),
    description: optionalText(5000),
    contentType: z.enum(LESSON_CONTENT_TYPES),
    textContent: z.string().max(100000).nullable().optional(),
    externalUrl: optionalExternalUrl,
    durationMinutes: z.number().int().min(1).max(10000).nullable().optional(),
    sortOrder: z.number().int().min(0).max(10000).optional(),
    isPublished: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(
    (v) => v.contentType !== 'external_link' || Boolean(v.externalUrl),
    { message: 'externalUrl is required when contentType is external_link', path: ['externalUrl'] },
  );

const updateLesson = z
  .object({
    title: trimmed(200).optional(),
    description: optionalText(5000),
    moduleId: uuid.optional(),
    contentType: z.enum(LESSON_CONTENT_TYPES).optional(),
    textContent: z.string().max(100000).nullable().optional(),
    externalUrl: optionalExternalUrl,
    durationMinutes: z.number().int().min(1).max(10000).nullable().optional(),
    sortOrder: z.number().int().min(0).max(10000).optional(),
    isPublished: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

const reorderLessons = z
  .object({
    lessonIds: z.array(uuid).min(1).max(500),
  })
  .strict();

const linkLessonMaterial = z
  .object({
    materialType: z.enum(MATERIAL_TYPES),
    title: trimmed(200),
    description: optionalText(2000),
    documentId: uuid.nullable().optional(),
    externalUrl: optionalExternalUrl,
    sortOrder: z.number().int().min(0).max(10000).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(
    (v) => Boolean(v.documentId) || Boolean(v.externalUrl) || v.materialType === 'text',
    'Provide documentId for file materials, externalUrl for external_link/video materials, or use materialType text',
  )
  .refine(
    (v) => !(v.documentId && v.externalUrl),
    { message: 'A material cannot have both documentId and externalUrl', path: ['externalUrl'] },
  );

const uploadLessonMaterialFields = z
  .object({
    organisationId: uuid,
    title: z.preprocess((v) => (v === '' ? undefined : v), trimmed(200).optional()),
    description: z.preprocess((v) => (v === '' ? null : v), z.string().trim().max(2000).nullable().optional()),
    materialType: z.enum(['video', 'pdf', 'document']).optional(),
    visibility: z.enum(['internal', 'shared']).optional(),
    sortOrder: z.preprocess(
      (v) => (v === '' || v === undefined ? undefined : Number(v)),
      z.number().int().min(0).max(10000).optional(),
    ),
  })
  .strict();

const updateLessonMaterial = z
  .object({
    title: trimmed(200).optional(),
    description: optionalText(2000),
    materialType: z.enum(MATERIAL_TYPES).optional(),
    externalUrl: optionalExternalUrl,
    sortOrder: z.number().int().min(0).max(10000).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

const createQuiz = z
  .object({
    title: trimmed(200),
    description: optionalText(5000),
    lessonId: uuid.nullable().optional(),
    passingPercentage: z.number().int().min(0).max(100).optional(),
    maxAttempts: z.number().int().min(1).max(100).nullable().optional(),
    timeLimitMinutes: z.number().int().min(1).max(600).nullable().optional(),
    shuffleQuestions: z.boolean().optional(),
    showResultsImmediately: z.boolean().optional(),
    showCorrectAnswersAfterSubmit: z.boolean().optional(),
    status: z.enum(QUIZ_STATUSES).optional(),
  })
  .strict();

const updateQuiz = z
  .object({
    title: trimmed(200).optional(),
    description: optionalText(5000),
    lessonId: uuid.nullable().optional(),
    passingPercentage: z.number().int().min(0).max(100).optional(),
    maxAttempts: z.number().int().min(1).max(100).nullable().optional(),
    timeLimitMinutes: z.number().int().min(1).max(600).nullable().optional(),
    shuffleQuestions: z.boolean().optional(),
    showResultsImmediately: z.boolean().optional(),
    showCorrectAnswersAfterSubmit: z.boolean().optional(),
    status: z.enum(QUIZ_STATUSES).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

const optionInput = z
  .object({
    optionText: trimmed(1000),
    isCorrect: z.boolean(),
    sortOrder: z.number().int().min(0).max(1000).optional(),
  })
  .strict();

function validateQuestionOptions(questionType, options, ctx) {
  const list = options || [];
  const correctCount = list.filter((o) => o.isCorrect).length;
  if (questionType === 'short_answer') {
    if (list.length > 0) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'Short-answer questions must not include options' });
    }
    return;
  }
  if (questionType === 'true_false') {
    if (list.length !== 2) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'True/False questions must have exactly 2 options' });
    }
    if (correctCount !== 1) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'True/False questions must have exactly 1 correct option' });
    }
    return;
  }
  if (questionType === 'single_choice') {
    if (list.length < 2) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'Single-choice questions require at least 2 options' });
    }
    if (correctCount !== 1) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'Single-choice questions must have exactly 1 correct option' });
    }
    return;
  }
  if (questionType === 'multiple_choice') {
    if (list.length < 2) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'Multiple-choice questions require at least 2 options' });
    }
    if (correctCount < 1) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'Multiple-choice questions must have at least 1 correct option' });
    }
  }
}

const createQuestion = z
  .object({
    questionText: trimmed(5000),
    questionType: z.enum(QUIZ_QUESTION_TYPES),
    marks: z.number().int().min(1).max(1000).optional(),
    sortOrder: z.number().int().min(0).max(10000).optional(),
    explanation: optionalText(5000),
    isActive: z.boolean().optional(),
    options: z.array(optionInput).max(20).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    validateQuestionOptions(v.questionType, v.options, ctx);
  });

const updateQuestion = z
  .object({
    questionText: trimmed(5000).optional(),
    questionType: z.enum(QUIZ_QUESTION_TYPES).optional(),
    marks: z.number().int().min(1).max(1000).optional(),
    sortOrder: z.number().int().min(0).max(10000).optional(),
    explanation: optionalText(5000),
    isActive: z.boolean().optional(),
    options: z.array(optionInput).max(20).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

const reorderQuestions = z
  .object({
    questionIds: z.array(uuid).min(1).max(500),
  })
  .strict();

const startAttempt = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

const submitAnswerItem = z
  .object({
    questionId: uuid,
    selectedOptionIds: z.array(uuid).max(20).optional(),
    textAnswer: z.string().trim().max(5000).nullable().optional(),
  })
  .strict();

const submitAttempt = z
  .object({
    answers: z.array(submitAnswerItem).max(500),
  })
  .strict();

const listAdminAttempts = z
  .object({
    ...pagination,
    organisationId: uuid.optional(),
    userId: uuid.optional(),
    status: z.enum(QUIZ_ATTEMPT_STATUSES).optional(),
  })
  .strict();

const listMyAttempts = z
  .object({
    ...pagination,
    courseId: uuid.optional(),
    quizId: uuid.optional(),
    status: z.enum(QUIZ_ATTEMPT_STATUSES).optional(),
  })
  .strict();

// D1-MP9: grade the short-answer (manual review) questions of one attempt.
const gradeAttempt = z
  .object({
    grades: z.array(
      z.object({
        questionId: uuid,
        awardedMarks: z.number().int().min(0).max(10000),
      }).strict(),
    ).min(1).max(500),
  })
  .strict();

// D1-MP9: short-lived playback token issued to a learner for one permitted material.
const playbackTokenParam = z.object({ token: z.string().min(20).max(4000) }).strict();

module.exports = {
  COURSE_TYPES,
  COURSE_DIFFICULTIES,
  LESSON_CONTENT_TYPES,
  MATERIAL_TYPES,
  QUIZ_STATUSES,
  QUIZ_QUESTION_TYPES,
  QUIZ_ATTEMPT_STATUSES,
  courseCodeSchema,
  safeExternalUrl,
  validateQuestionOptions,
  categoryIdParam: idParam('categoryId'),
  moduleIdParam: idParam('moduleId'),
  courseModuleParams: z.object({ courseId: uuid, moduleId: uuid }).strict(),
  courseLessonParams: z.object({ courseId: uuid, lessonId: uuid }).strict(),
  courseMaterialParams: z.object({ courseId: uuid, lessonId: uuid, materialId: uuid }).strict(),
  quizIdParam: idParam('quizId'),
  quizQuestionParams: z.object({ quizId: uuid, questionId: uuid }).strict(),
  attemptIdParam: idParam('attemptId'),
  createCategory,
  updateCategory,
  listCategories,
  createModule,
  updateModule,
  reorderModules,
  createLesson,
  updateLesson,
  reorderLessons,
  linkLessonMaterial,
  uploadLessonMaterialFields,
  updateLessonMaterial,
  createQuiz,
  updateQuiz,
  createQuestion,
  updateQuestion,
  reorderQuestions,
  startAttempt,
  submitAttempt,
  listAdminAttempts,
  listMyAttempts,
  gradeAttempt,
  playbackTokenParam,
};
