'use strict';

const crypto = require('node:crypto');
const db = require('../../../database/db');
const jwt = require('jsonwebtoken');
const env = require('../../../config/environment');
const storage = require('../../../config/storage');
const av = require('../../../config/antivirus');
const AppError = require('../../../core/errors/AppError');
const { hasPermission, buildScope, scopeIncludes } = require('../../../core/middleware/authorize');
const { loadPrincipal } = require('../../../core/middleware/authenticate');
const { audit } = require('../../../core/middleware/auditLogger');
const { newId, nowSql, toDto, compact } = require('../../../core/utils');
const documentRepo = require('../documents/document.repository');
const documentService = require('../documents/document.service');
const lmsRepo = require('./training.lms.repository');
const certificateService = require('../certificates/certificate.service');
const notificationService = require('../notifications/notification.service');
const { validateQuestionOptions } = require('./training.lms.validation');
const { parseByteRange } = require('./training.media');
const assignmentProgress = require('../training-assignments/assignment.progress');
const { assertLearnerCourseAccess } = require('./training.access');

const CATEGORY_COLS = ['id', 'name', 'slug', 'description', 'sort_order', 'is_active', 'created_by', 'created_at', 'updated_at'];
const MODULE_COLS = ['id', 'course_id', 'title', 'description', 'sort_order', 'is_published', 'is_active', 'created_by', 'updated_by', 'created_at', 'updated_at'];
const LESSON_COLS = [
  'id', 'course_id', 'module_id', 'title', 'description', 'content_type', 'text_content',
  'external_url', 'duration_minutes', 'sort_order', 'is_published', 'is_active',
  'created_by', 'updated_by', 'created_at', 'updated_at',
];
const MATERIAL_COLS = [
  'id', 'lesson_id', 'course_id', 'organisation_id', 'document_id', 'material_type',
  'title', 'description', 'external_url', 'sort_order', 'is_active', 'created_by',
  'original_filename', 'extension', 'mime_type', 'size_bytes', 'current_version_id',
  'current_version_number', 'document_visibility', 'created_at', 'updated_at',
];
const QUIZ_COLS = [
  'id', 'course_id', 'lesson_id', 'title', 'description', 'passing_percentage',
  'max_attempts', 'time_limit_minutes', 'shuffle_questions', 'show_results_immediately',
  'show_correct_answers_after_submit', 'status', 'created_by', 'updated_by', 'created_at', 'updated_at',
];

const parseUtcSql = (value) => {
  if (!value) return null;
  const s = String(value);
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
};

const toBool = (v) => Boolean(v);

const slugify = (name) => String(name || '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 100) || 'category';

function categoryToApi(row) {
  const dto = toDto(row, CATEGORY_COLS);
  if (dto) dto.isActive = toBool(dto.isActive);
  return dto;
}

function moduleToApi(row) {
  const dto = toDto(row, MODULE_COLS);
  if (dto) {
    dto.isPublished = toBool(dto.isPublished);
    dto.isActive = toBool(dto.isActive);
  }
  return dto;
}

function lessonToApi(row) {
  const dto = toDto(row, LESSON_COLS);
  if (dto) {
    dto.isPublished = toBool(dto.isPublished);
    dto.isActive = toBool(dto.isActive);
  }
  return dto;
}

function materialToApi(row) {
  const dto = toDto(row, MATERIAL_COLS);
  if (dto) {
    dto.isActive = toBool(dto.isActive);
    if (dto.sizeBytes != null) dto.sizeBytes = Number(dto.sizeBytes);
  }
  return dto;
}

function quizToApi(row) {
  const dto = toDto(row, QUIZ_COLS);
  if (!dto) return null;
  dto.shuffleQuestions = toBool(dto.shuffleQuestions);
  dto.showResultsImmediately = toBool(dto.showResultsImmediately);
  dto.showCorrectAnswersAfterSubmit = toBool(dto.showCorrectAnswersAfterSubmit);
  dto.questionCount = row.question_count != null ? Number(row.question_count) : undefined;
  dto.totalMarks = row.total_marks != null ? Number(row.total_marks) : undefined;
  return dto;
}

function optionToApi(row, { includeAnswerKey = false } = {}) {
  const out = {
    id: row.id,
    questionId: row.question_id,
    optionText: row.option_text,
    sortOrder: Number(row.sort_order ?? 0),
  };
  if (includeAnswerKey) out.isCorrect = toBool(row.is_correct);
  return out;
}

function questionToApi(row, options = [], { includeAnswerKey = false } = {}) {
  const out = {
    id: row.id,
    quizId: row.quiz_id,
    questionText: row.question_text,
    questionType: row.question_type,
    marks: Number(row.marks ?? 1),
    sortOrder: Number(row.sort_order ?? 0),
    isActive: toBool(row.is_active),
    options: options.map((o) => optionToApi(o, { includeAnswerKey })),
  };
  if (includeAnswerKey) out.explanation = row.explanation ?? null;
  return out;
}

function shuffleArray(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function assertCourseExists(courseId, { activeOnly = false } = {}, c = null) {
  const row = await db.findOne('ct_courses', { id: courseId, status: activeOnly ? 'active' : undefined }, c);
  if (!row) throw AppError.notFound();
  return row;
}

// ---- Course Categories ------------------------------------------------------------------------

async function listCategories(query, { activeOnly = false } = {}) {
  if (activeOnly) {
    const rows = await lmsRepo.listActiveCategories();
    return rows.map(categoryToApi);
  }
  const { rows, meta } = await lmsRepo.listCategories(query);
  return { data: rows.map(categoryToApi), meta };
}

async function createCategory(req, body) {
  const slug = body.slug || slugify(body.name);
  const id = newId();
  const now = nowSql();
  try {
    await db.transaction(async (trx) => {
      await db.insert(lmsRepo.CATEGORIES, {
        id,
        name: body.name,
        slug,
        description: body.description ?? null,
        sort_order: body.sortOrder ?? 0,
        is_active: body.isActive ?? true,
        created_by: req.principal.id,
        created_at: now,
        updated_at: now,
      }, trx);
      await audit(req, {
        action: 'training.category_created',
        entityType: 'course_category',
        entityId: id,
        metadata: { slug },
      }, trx);
    });
  } catch (err) {
    if (db.isDuplicateKeyError(err)) throw AppError.conflict('A course category with this slug already exists');
    throw err;
  }
  return categoryToApi(await db.findOne(lmsRepo.CATEGORIES, { id }));
}

async function updateCategory(req, categoryId, body) {
  const existing = await db.findOne(lmsRepo.CATEGORIES, { id: categoryId });
  if (!existing) throw AppError.notFound();
  const patch = compact({
    name: body.name,
    slug: body.slug,
    description: body.description,
    sort_order: body.sortOrder,
    is_active: body.isActive,
    updated_at: nowSql(),
  });
  try {
    await db.transaction(async (trx) => {
      await db.update(lmsRepo.CATEGORIES, { id: categoryId }, patch, trx);
      await audit(req, {
        action: 'training.category_updated',
        entityType: 'course_category',
        entityId: categoryId,
        metadata: { fields: Object.keys(patch).filter((k) => k !== 'updated_at') },
      }, trx);
    });
  } catch (err) {
    if (db.isDuplicateKeyError(err)) throw AppError.conflict('A course category with this slug already exists');
    throw err;
  }
  return categoryToApi(await db.findOne(lmsRepo.CATEGORIES, { id: categoryId }));
}

// ---- Course Curriculum Builder ----------------------------------------------------------------

async function buildCourseCurriculum(scope, courseId, { publishedOnly = false, isClient = false } = {}) {
  const [modules, lessons, materials, quizzes] = await Promise.all([
    lmsRepo.listModulesByCourse(courseId, { publishedOnly }),
    lmsRepo.listLessonsByCourse(courseId, { publishedOnly }),
    lmsRepo.listMaterialsByCourse(scope, courseId, { activeOnly: publishedOnly, isClient }),
    lmsRepo.listQuizzesByCourse(courseId, { activeOnly: publishedOnly }),
  ]);

  const materialsByLesson = new Map();
  for (const mat of materials) {
    const list = materialsByLesson.get(mat.lesson_id) || [];
    list.push(materialToApi(mat));
    materialsByLesson.set(mat.lesson_id, list);
  }

  const lessonsByModule = new Map();
  for (const l of lessons) {
    const list = lessonsByModule.get(l.module_id) || [];
    list.push({ ...lessonToApi(l), materials: materialsByLesson.get(l.id) || [] });
    lessonsByModule.set(l.module_id, list);
  }

  const moduleTree = modules.map((m) => ({
    ...moduleToApi(m),
    lessons: lessonsByModule.get(m.id) || [],
  }));

  return {
    modules: moduleTree,
    quizzes: quizzes.map(quizToApi),
  };
}

async function listModules(scope, courseId, { isClient = false } = {}) {
  await assertCourseExists(courseId, { activeOnly: isClient });
  const { modules } = await buildCourseCurriculum(scope, courseId, { publishedOnly: isClient, isClient });
  return modules;
}

async function createModule(req, courseId, body) {
  await assertCourseExists(courseId);
  const id = newId();
  const now = nowSql();
  await db.transaction(async (trx) => {
    await db.insert(lmsRepo.MODULES, {
      id,
      course_id: courseId,
      title: body.title,
      description: body.description ?? null,
      sort_order: body.sortOrder ?? 0,
      is_published: body.isPublished ?? false,
      is_active: body.isActive ?? true,
      created_by: req.principal.id,
      updated_by: req.principal.id,
      created_at: now,
      updated_at: now,
    }, trx);
    await audit(req, {
      action: 'training.module_created',
      entityType: 'course_module',
      entityId: id,
      metadata: { courseId },
    }, trx);
  });
  return moduleToApi(await db.findOne(lmsRepo.MODULES, { id }));
}

async function updateModule(req, courseId, moduleId, body) {
  const existing = await db.findOne(lmsRepo.MODULES, { id: moduleId, course_id: courseId });
  if (!existing) throw AppError.notFound();
  const patch = compact({
    title: body.title,
    description: body.description,
    sort_order: body.sortOrder,
    is_published: body.isPublished,
    is_active: body.isActive,
    updated_by: req.principal.id,
    updated_at: nowSql(),
  });
  await db.transaction(async (trx) => {
    await db.update(lmsRepo.MODULES, { id: moduleId, course_id: courseId }, patch, trx);
    await audit(req, {
      action: 'training.module_updated',
      entityType: 'course_module',
      entityId: moduleId,
      metadata: { courseId, fields: Object.keys(patch).filter((k) => !['updated_at', 'updated_by'].includes(k)) },
    }, trx);
  });
  return moduleToApi(await db.findOne(lmsRepo.MODULES, { id: moduleId }));
}

async function reorderModules(req, courseId, moduleIds) {
  await assertCourseExists(courseId);
  const uniqueIds = [...new Set(moduleIds)];
  if (uniqueIds.length !== moduleIds.length) {
    throw AppError.validation([{ field: 'body.moduleIds', message: 'Duplicate moduleIds are not allowed' }]);
  }
  const existing = await db.findMany(lmsRepo.MODULES, { course_id: courseId }, null, { columns: ['id'] });
  const allowed = new Set(existing.map((r) => r.id));
  if (!uniqueIds.every((id) => allowed.has(id))) {
    throw AppError.notFound('One or more modules do not belong to this course');
  }
  const now = nowSql();
  await db.transaction(async (trx) => {
    for (let i = 0; i < uniqueIds.length; i += 1) {
      await db.update(lmsRepo.MODULES, { id: uniqueIds[i], course_id: courseId }, { sort_order: i, updated_by: req.principal.id, updated_at: now }, trx);
    }
    await audit(req, {
      action: 'training.modules_reordered',
      entityType: 'course',
      entityId: courseId,
      metadata: { count: uniqueIds.length },
    }, trx);
  });
  return listModules(req.scope, courseId);
}

async function createLesson(req, courseId, moduleId, body) {
  const mod = await db.findOne(lmsRepo.MODULES, { id: moduleId, course_id: courseId });
  if (!mod) throw AppError.notFound();
  const id = newId();
  const now = nowSql();
  await db.transaction(async (trx) => {
    await db.insert(lmsRepo.LESSONS, {
      id,
      course_id: courseId,
      module_id: moduleId,
      title: body.title,
      description: body.description ?? null,
      content_type: body.contentType,
      text_content: body.textContent ?? null,
      external_url: body.externalUrl ?? null,
      duration_minutes: body.durationMinutes ?? null,
      sort_order: body.sortOrder ?? 0,
      is_published: body.isPublished ?? false,
      is_active: body.isActive ?? true,
      created_by: req.principal.id,
      updated_by: req.principal.id,
      created_at: now,
      updated_at: now,
    }, trx);
    await audit(req, {
      action: 'training.lesson_created',
      entityType: 'course_lesson',
      entityId: id,
      metadata: { courseId, moduleId, contentType: body.contentType },
    }, trx);
  });
  return lessonToApi(await db.findOne(lmsRepo.LESSONS, { id }));
}

async function updateLesson(req, courseId, lessonId, body) {
  const existing = await db.findOne(lmsRepo.LESSONS, { id: lessonId, course_id: courseId });
  if (!existing) throw AppError.notFound();
  // D1-MP9: a lesson may move only to another module of the same course.
  if (body.moduleId !== undefined && body.moduleId !== existing.module_id) {
    const target = await db.findOne(lmsRepo.MODULES, { id: body.moduleId, course_id: courseId });
    if (!target) throw AppError.notFound('Module not found in this course');
  }
  const nextContentType = body.contentType ?? existing.content_type;
  const nextExternalUrl = body.externalUrl !== undefined ? body.externalUrl : existing.external_url;
  if (nextContentType === 'external_link' && !nextExternalUrl) {
    throw AppError.validation([{ field: 'body.externalUrl', message: 'externalUrl is required when contentType is external_link' }]);
  }
  const patch = compact({
    title: body.title,
    description: body.description,
    module_id: body.moduleId,
    content_type: body.contentType,
    text_content: body.textContent,
    external_url: body.externalUrl,
    duration_minutes: body.durationMinutes,
    sort_order: body.sortOrder,
    is_published: body.isPublished,
    is_active: body.isActive,
    updated_by: req.principal.id,
    updated_at: nowSql(),
  });
  await db.transaction(async (trx) => {
    await db.update(lmsRepo.LESSONS, { id: lessonId, course_id: courseId }, patch, trx);
    await audit(req, {
      action: 'training.lesson_updated',
      entityType: 'course_lesson',
      entityId: lessonId,
      metadata: { courseId, fields: Object.keys(patch).filter((k) => !['updated_at', 'updated_by'].includes(k)) },
    }, trx);
  });
  return lessonToApi(await db.findOne(lmsRepo.LESSONS, { id: lessonId }));
}

async function reorderLessons(req, courseId, moduleId, lessonIds) {
  const mod = await db.findOne(lmsRepo.MODULES, { id: moduleId, course_id: courseId });
  if (!mod) throw AppError.notFound();
  const uniqueIds = [...new Set(lessonIds)];
  if (uniqueIds.length !== lessonIds.length) {
    throw AppError.validation([{ field: 'body.lessonIds', message: 'Duplicate lessonIds are not allowed' }]);
  }
  const existing = await db.findMany(lmsRepo.LESSONS, { course_id: courseId, module_id: moduleId }, null, { columns: ['id'] });
  const allowed = new Set(existing.map((r) => r.id));
  if (!uniqueIds.every((id) => allowed.has(id))) {
    throw AppError.notFound('One or more lessons do not belong to this module');
  }
  const now = nowSql();
  await db.transaction(async (trx) => {
    for (let i = 0; i < uniqueIds.length; i += 1) {
      await db.update(lmsRepo.LESSONS, { id: uniqueIds[i], course_id: courseId, module_id: moduleId }, { sort_order: i, updated_by: req.principal.id, updated_at: now }, trx);
    }
    await audit(req, {
      action: 'training.lessons_reordered',
      entityType: 'course_module',
      entityId: moduleId,
      metadata: { courseId, count: uniqueIds.length },
    }, trx);
  });
  const rows = await lmsRepo.listLessonsByCourse(courseId);
  return rows.filter((l) => l.module_id === moduleId).map(lessonToApi);
}

async function getClientLesson(scope, courseId, lessonId) {
  await assertCourseExists(courseId, { activeOnly: true });
  await assertLearnerCourseAccess(scope, courseId);
  const lesson = await db.first(db.sql`
    SELECT l.*
    FROM ct_course_lessons l
    JOIN ct_course_modules m ON m.id = l.module_id
    WHERE l.id = ${lessonId} AND l.course_id = ${courseId}
      AND l.is_active = TRUE AND l.is_published = TRUE
      AND m.is_active = TRUE AND m.is_published = TRUE
    LIMIT 1`);
  if (!lesson) throw AppError.notFound();
  const materials = await lmsRepo.listMaterialsByCourse(scope, courseId, { activeOnly: true, isClient: true });
  return {
    ...lessonToApi(lesson),
    materials: materials.filter((m) => m.lesson_id === lessonId).map(materialToApi),
  };
}

// ---- Lesson Materials -------------------------------------------------------------------------

async function linkLessonMaterial(req, courseId, lessonId, body) {
  const lesson = await db.findOne(lmsRepo.LESSONS, { id: lessonId, course_id: courseId });
  if (!lesson) throw AppError.notFound();

  let organisationId = null;
  let documentId = body.documentId ?? null;
  if (documentId) {
    const doc = await documentRepo.findVisible(req.scope, documentId);
    if (!doc) throw AppError.notFound();
    organisationId = doc.organisation_id;
  }

  const id = newId();
  const now = nowSql();
  await db.transaction(async (trx) => {
    await db.insert(lmsRepo.LESSON_MATERIALS, {
      id,
      lesson_id: lessonId,
      course_id: courseId,
      organisation_id: organisationId,
      document_id: documentId,
      material_type: body.materialType,
      title: body.title,
      description: body.description ?? null,
      external_url: body.externalUrl ?? null,
      sort_order: body.sortOrder ?? 0,
      is_active: body.isActive ?? true,
      created_by: req.principal.id,
      created_at: now,
      updated_at: now,
    }, trx);
    await audit(req, {
      action: 'training.lesson_material_added',
      organisationId,
      entityType: 'lesson_material',
      entityId: id,
      metadata: { courseId, lessonId, documentId, materialType: body.materialType },
    }, trx);
  });

  const rows = await lmsRepo.listMaterialsByCourse(req.scope, courseId, { isClient: false });
  return materialToApi(rows.find((r) => r.id === id));
}

async function uploadLessonMaterial(req, courseId, lessonId, rawFile, body) {
  const lesson = await db.findOne(lmsRepo.LESSONS, { id: lessonId, course_id: courseId });
  if (!lesson) throw AppError.notFound();

  // Reuse Developer 3's documents service (full validation, AV scanning, quarantine, private storage).
  const doc = await documentService.upload(req, body.organisationId, rawFile, {
    title: body.title || rawFile?.originalFilename,
    description: body.description ?? null,
    category: 'training',
    visibility: body.visibility || 'shared',
  });

  const id = newId();
  const now = nowSql();
  const materialType = body.materialType || (String(doc.extension).toLowerCase() === 'pdf' ? 'pdf' : 'document');
  await db.transaction(async (trx) => {
    await db.insert(lmsRepo.LESSON_MATERIALS, {
      id,
      lesson_id: lessonId,
      course_id: courseId,
      organisation_id: doc.organisationId,
      document_id: doc.id,
      material_type: materialType,
      title: doc.title,
      description: body.description ?? null,
      external_url: null,
      sort_order: body.sortOrder ?? 0,
      is_active: true,
      created_by: req.principal.id,
      created_at: now,
      updated_at: now,
    }, trx);
    await audit(req, {
      action: 'training.lesson_material_uploaded',
      organisationId: doc.organisationId,
      entityType: 'lesson_material',
      entityId: id,
      metadata: { courseId, lessonId, documentId: doc.id },
    }, trx);
  });

  const rows = await lmsRepo.listMaterialsByCourse(req.scope, courseId, { isClient: false });
  return materialToApi(rows.find((r) => r.id === id));
}

async function updateLessonMaterial(req, courseId, lessonId, materialId, body) {
  const existing = await db.findOne(lmsRepo.LESSON_MATERIALS, { id: materialId, lesson_id: lessonId, course_id: courseId });
  if (!existing) throw AppError.notFound();
  // D1-MP9: a document-backed (private) material must never carry a public URL.
  if (existing.document_id && body.externalUrl) {
    throw AppError.validation([{ field: 'body.externalUrl', message: 'A document-backed material cannot have an externalUrl' }]);
  }
  const patch = compact({
    title: body.title,
    description: body.description,
    material_type: body.materialType,
    external_url: body.externalUrl,
    sort_order: body.sortOrder,
    is_active: body.isActive,
    updated_at: nowSql(),
  });
  await db.transaction(async (trx) => {
    await db.update(lmsRepo.LESSON_MATERIALS, { id: materialId, lesson_id: lessonId, course_id: courseId }, patch, trx);
    await audit(req, {
      action: 'training.lesson_material_updated',
      organisationId: existing.organisation_id,
      entityType: 'lesson_material',
      entityId: materialId,
      metadata: { courseId, lessonId },
    }, trx);
  });
  const rows = await lmsRepo.listMaterialsByCourse(req.scope, courseId, { isClient: false });
  return materialToApi(rows.find((r) => r.id === materialId));
}

async function prepareLessonMaterialDownload(req, courseId, lessonId, materialId, { isClient = false, rangeHeader = null, source = 'lesson_material' } = {}) {
  const mat = await lmsRepo.findLessonMaterialForAccess(req.scope, { courseId, lessonId, materialId, isClient });
  if (!mat || !mat.document_id || !mat.current_version_id) throw AppError.notFound();

  const version = await documentRepo.findVersionForDownload(null, mat.document_id, mat.organisation_id, mat.current_version_id);
  if (!version) throw AppError.notFound();

  // Honour REQUIRE_CLEAN_SCAN without bypassing document security controls.
  if (av.isCleanScanRequiredForDownload()) {
    const rows = await db.query(db.sql`
      SELECT action, metadata FROM ct_audit_log
      WHERE organisation_id = ${mat.organisation_id} AND entity_type = 'document' AND entity_id = ${mat.document_id}
        AND action IN ('document.uploaded', 'document.version_uploaded', 'document.scan_completed',
                       'document.quarantined', 'document.malware_detected')
      ORDER BY created_at DESC`);
    let hasClean = false;
    for (const row of rows) {
      const meta = safeJsonParse(row.metadata, null);
      if (!meta || meta.versionId !== version.id) continue;
      if (row.action === 'document.quarantined' || row.action === 'document.malware_detected'
        || meta.avScanStatus === av.SCAN_STATUSES.INFECTED || meta.avScanStatus === av.SCAN_STATUSES.QUARANTINED) {
        throw new AppError(403, 'SCAN_REQUIRED', 'Document cannot be downloaded until it passes a security scan');
      }
      if (meta.avScanStatus === av.SCAN_STATUSES.CLEAN) hasClean = true;
    }
    if (!hasClean) {
      throw new AppError(403, 'SCAN_REQUIRED', 'Document cannot be downloaded until it passes a security scan');
    }
  }

  // D1-MP9: optional single byte range for media playback (206). An unsatisfiable range never opens storage.
  const totalSize = Number(version.size_bytes);
  const range = parseByteRange(rangeHeader, totalSize);
  if (range && range.unsatisfiable) {
    return { rangeNotSatisfiable: true, sizeBytes: totalSize };
  }

  const stream = await storage.openReadStream(
    version.storage_key,
    mat.organisation_id,
    range ? { start: range.start, end: range.end } : undefined,
  );
  // One audit entry per download or playback: a full request, or the first byte range of a ranged one.
  if (!range || range.start === 0) {
    await audit(req, {
      action: 'document.downloaded',
      organisationId: mat.organisation_id,
      entityType: 'document',
      entityId: mat.document_id,
      metadata: { versionId: version.id, source, materialId },
    });
  }
  return {
    stream,
    filename: version.original_filename,
    mimeType: version.mime_type,
    sizeBytes: totalSize,
    sha256Checksum: version.sha256_checksum,
    versionNumber: version.version_number,
    range: range || null,
  };
}

// ---- Quizzes & Questions ----------------------------------------------------------------------

async function listQuizzes(scope, courseId, { activeOnly = false } = {}) {
  await assertCourseExists(courseId, { activeOnly });
  await assertLearnerCourseAccess(scope, courseId);
  const rows = await lmsRepo.listQuizzesByCourse(courseId, { activeOnly });
  return rows.map(quizToApi);
}

async function getQuizDetail(principal, scope, quizId, { isClient = false } = {}) {
  const quiz = await lmsRepo.findQuizWithMeta(quizId, { activeOnly: isClient });
  if (!quiz) throw AppError.notFound();
  if (isClient) await assertLearnerCourseAccess(scope, quiz.course_id);

  const includeAnswerKey = !isClient && hasPermission(principal, 'training.course.manage');
  const questions = await lmsRepo.listQuestionsByQuiz(quizId, { activeOnly: isClient });
  const options = await lmsRepo.listOptionsByQuestionIds(questions.map((q) => q.id));
  const optsByQ = new Map();
  for (const o of options) {
    const arr = optsByQ.get(o.question_id) || [];
    arr.push(o);
    optsByQ.set(o.question_id, arr);
  }

  const result = {
    ...quizToApi(quiz),
    questions: questions.map((q) => questionToApi(q, optsByQ.get(q.id) || [], { includeAnswerKey })),
  };

  if (isClient) {
    const attemptsUsed = await lmsRepo.countAttemptsForUserQuiz(quizId, principal.id, scope.organisationIds[0]);
    result.attemptsUsed = attemptsUsed;
    result.attemptsRemaining = quiz.max_attempts == null ? null : Math.max(0, Number(quiz.max_attempts) - attemptsUsed);
  }
  return result;
}

async function createQuiz(req, courseId, body) {
  await assertCourseExists(courseId);
  if (body.lessonId) {
    const lesson = await db.findOne(lmsRepo.LESSONS, { id: body.lessonId, course_id: courseId });
    if (!lesson) throw AppError.notFound('Lesson not found in this course');
  }
  const id = newId();
  const now = nowSql();
  await db.transaction(async (trx) => {
    await db.insert(lmsRepo.QUIZZES, {
      id,
      course_id: courseId,
      lesson_id: body.lessonId ?? null,
      title: body.title,
      description: body.description ?? null,
      passing_percentage: body.passingPercentage ?? 80,
      max_attempts: body.maxAttempts ?? null,
      time_limit_minutes: body.timeLimitMinutes ?? null,
      shuffle_questions: body.shuffleQuestions ?? false,
      show_results_immediately: body.showResultsImmediately ?? true,
      show_correct_answers_after_submit: body.showCorrectAnswersAfterSubmit ?? false,
      status: body.status || 'draft',
      created_by: req.principal.id,
      updated_by: req.principal.id,
      created_at: now,
      updated_at: now,
    }, trx);
    await audit(req, {
      action: 'training.quiz_created',
      entityType: 'quiz',
      entityId: id,
      metadata: { courseId, lessonId: body.lessonId ?? null },
    }, trx);
  });
  return getQuizDetail(req.principal, req.scope, id, { isClient: false });
}

async function updateQuiz(req, quizId, body) {
  const existing = await db.findOne(lmsRepo.QUIZZES, { id: quizId });
  if (!existing) throw AppError.notFound();
  if (body.lessonId) {
    const lesson = await db.findOne(lmsRepo.LESSONS, { id: body.lessonId, course_id: existing.course_id });
    if (!lesson) throw AppError.notFound('Lesson not found in this course');
  }
  const patch = compact({
    title: body.title,
    description: body.description,
    lesson_id: body.lessonId,
    passing_percentage: body.passingPercentage,
    max_attempts: body.maxAttempts,
    time_limit_minutes: body.timeLimitMinutes,
    shuffle_questions: body.shuffleQuestions,
    show_results_immediately: body.showResultsImmediately,
    show_correct_answers_after_submit: body.showCorrectAnswersAfterSubmit,
    status: body.status,
    updated_by: req.principal.id,
    updated_at: nowSql(),
  });
  await db.transaction(async (trx) => {
    await db.update(lmsRepo.QUIZZES, { id: quizId }, patch, trx);
    await audit(req, {
      action: 'training.quiz_updated',
      entityType: 'quiz',
      entityId: quizId,
      metadata: { fields: Object.keys(patch).filter((k) => !['updated_at', 'updated_by'].includes(k)) },
    }, trx);
  });
  return getQuizDetail(req.principal, req.scope, quizId, { isClient: false });
}

async function createQuestion(req, quizId, body) {
  const quiz = await db.findOne(lmsRepo.QUIZZES, { id: quizId });
  if (!quiz) throw AppError.notFound();
  const id = newId();
  const now = nowSql();
  await db.transaction(async (trx) => {
    await db.insert(lmsRepo.QUESTIONS, {
      id,
      quiz_id: quizId,
      question_text: body.questionText,
      question_type: body.questionType,
      marks: body.marks ?? 1,
      sort_order: body.sortOrder ?? 0,
      explanation: body.explanation ?? null,
      is_active: body.isActive ?? true,
      created_at: now,
      updated_at: now,
    }, trx);
    if (Array.isArray(body.options) && body.options.length > 0) {
      await db.insert(lmsRepo.OPTIONS, body.options.map((opt, idx) => ({
        id: newId(),
        question_id: id,
        option_text: opt.optionText,
        is_correct: Boolean(opt.isCorrect),
        sort_order: opt.sortOrder ?? idx,
        created_at: now,
      })), trx);
    }
    await audit(req, {
      action: 'training.quiz_question_created',
      entityType: 'quiz_question',
      entityId: id,
      metadata: { quizId, questionType: body.questionType },
    }, trx);
  });
  const qRow = await db.findOne(lmsRepo.QUESTIONS, { id });
  const opts = await lmsRepo.listOptionsByQuestionIds([id]);
  return questionToApi(qRow, opts, { includeAnswerKey: true });
}

async function updateQuestion(req, quizId, questionId, body) {
  const existing = await db.findOne(lmsRepo.QUESTIONS, { id: questionId, quiz_id: quizId });
  if (!existing) throw AppError.notFound();

  const nextType = body.questionType ?? existing.question_type;
  if (body.options !== undefined || (body.questionType !== undefined && body.questionType !== existing.question_type)) {
    const existingAnswers = await db.count(lmsRepo.ANSWERS, { question_id: questionId });
    if (existingAnswers > 0) {
      throw AppError.conflict('Cannot modify question type or options after learners have submitted answers; deactivate this question and add a new one');
    }
    const optsToCheck = body.options !== undefined
      ? body.options
      : (await lmsRepo.listOptionsByQuestionIds([questionId])).map((o) => ({ optionText: o.option_text, isCorrect: Boolean(o.is_correct) }));
    const issues = [];
    validateQuestionOptions(nextType, optsToCheck, { addIssue: (iss) => issues.push({ field: `body.${iss.path.join('.')}`, message: iss.message }) });
    if (issues.length) throw AppError.validation(issues);
  }

  const now = nowSql();
  const patch = compact({
    question_text: body.questionText,
    question_type: body.questionType,
    marks: body.marks,
    sort_order: body.sortOrder,
    explanation: body.explanation,
    is_active: body.isActive,
    updated_at: now,
  });

  await db.transaction(async (trx) => {
    await db.update(lmsRepo.QUESTIONS, { id: questionId, quiz_id: quizId }, patch, trx);
    if (body.options !== undefined) {
      await db.remove(lmsRepo.OPTIONS, { question_id: questionId }, trx);
      if (body.options.length > 0) {
        await db.insert(lmsRepo.OPTIONS, body.options.map((opt, idx) => ({
          id: newId(),
          question_id: questionId,
          option_text: opt.optionText,
          is_correct: Boolean(opt.isCorrect),
          sort_order: opt.sortOrder ?? idx,
          created_at: now,
        })), trx);
      }
    }
    await audit(req, {
      action: 'training.quiz_question_updated',
      entityType: 'quiz_question',
      entityId: questionId,
      metadata: { quizId },
    }, trx);
  });

  const qRow = await db.findOne(lmsRepo.QUESTIONS, { id: questionId });
  const opts = await lmsRepo.listOptionsByQuestionIds([questionId]);
  return questionToApi(qRow, opts, { includeAnswerKey: true });
}

async function reorderQuestions(req, quizId, questionIds) {
  const quiz = await db.findOne(lmsRepo.QUIZZES, { id: quizId });
  if (!quiz) throw AppError.notFound();
  const uniqueIds = [...new Set(questionIds)];
  if (uniqueIds.length !== questionIds.length) {
    throw AppError.validation([{ field: 'body.questionIds', message: 'Duplicate questionIds are not allowed' }]);
  }
  const existing = await db.findMany(lmsRepo.QUESTIONS, { quiz_id: quizId }, null, { columns: ['id'] });
  const allowed = new Set(existing.map((r) => r.id));
  if (!uniqueIds.every((id) => allowed.has(id))) {
    throw AppError.notFound('One or more questions do not belong to this quiz');
  }
  const now = nowSql();
  await db.transaction(async (trx) => {
    for (let i = 0; i < uniqueIds.length; i += 1) {
      await db.update(lmsRepo.QUESTIONS, { id: uniqueIds[i], quiz_id: quizId }, { sort_order: i, updated_at: now }, trx);
    }
    await audit(req, {
      action: 'training.quiz_questions_reordered',
      entityType: 'quiz',
      entityId: quizId,
      metadata: { count: uniqueIds.length },
    }, trx);
  });
  return getQuizDetail(req.principal, req.scope, quizId, { isClient: false });
}

// ---- Quiz Attempts & Server-Side Evaluation ---------------------------------------------------

async function formatAttemptResponse(attempt, quiz, { includeQuestions = false, includeResults = true } = {}) {
  const base = {
    id: attempt.id,
    quizId: attempt.quiz_id,
    courseId: attempt.course_id,
    attemptNumber: Number(attempt.attempt_number),
    status: attempt.status,
    startedAt: toDto({ x_at: attempt.started_at }, ['x_at']).xAt,
    expiresAt: attempt.expires_at ? toDto({ x_at: attempt.expires_at }, ['x_at']).xAt : null,
    submittedAt: attempt.submitted_at ? toDto({ x_at: attempt.submitted_at }, ['x_at']).xAt : null,
    totalMarks: Number(attempt.total_marks ?? 0),
  };

  const canShowScore = includeResults
    && ['submitted', 'pending_manual_review'].includes(attempt.status)
    && Boolean(quiz.show_results_immediately);

  const canShowCorrect = canShowScore && Boolean(quiz.show_correct_answers_after_submit);

  if (canShowScore) {
    base.awardedMarks = attempt.awarded_marks == null ? null : Number(attempt.awarded_marks);
    base.percentage = attempt.percentage == null ? null : Number(attempt.percentage);
    base.passed = attempt.passed == null ? null : Boolean(attempt.passed);
  } else if (attempt.status === 'submitted' || attempt.status === 'pending_manual_review') {
    base.resultsHidden = true;
  }

  if (includeQuestions || canShowScore) {
    const questions = await lmsRepo.listQuestionsByQuiz(quiz.id, { activeOnly: attempt.status === 'in_progress' });
    const options = await lmsRepo.listOptionsByQuestionIds(questions.map((q) => q.id));
    const optsByQ = new Map();
    for (const o of options) {
      const list = optsByQ.get(o.question_id) || [];
      list.push(o);
      optsByQ.set(o.question_id, list);
    }

    const savedOrder = safeJsonParse(attempt.question_order_json, []);
    const qMap = new Map(questions.map((q) => [q.id, q]));
    const orderedQuestions = savedOrder.length
      ? [...savedOrder.map((id) => qMap.get(id)).filter(Boolean), ...questions.filter((q) => !savedOrder.includes(q.id))]
      : questions;

    if (attempt.status === 'in_progress') {
      base.questions = orderedQuestions.map((q) => questionToApi(q, optsByQ.get(q.id) || [], { includeAnswerKey: false }));
    } else if (canShowScore) {
      const answers = await lmsRepo.listAnswersForAttempt(attempt.id, attempt.organisation_id);
      const ansByQ = new Map(answers.map((a) => [a.question_id, a]));
      base.answers = orderedQuestions.map((q) => {
        const ans = ansByQ.get(q.id);
        const qOpts = optsByQ.get(q.id) || [];
        const item = {
          questionId: q.id,
          questionText: q.question_text,
          questionType: q.question_type,
          marks: Number(q.marks),
          selectedOptionIds: ans ? safeJsonParse(ans.selected_option_ids_json, []) : [],
          textAnswer: ans?.text_answer ?? null,
          requiresManualReview: Boolean(ans?.requires_manual_review || q.question_type === 'short_answer'),
          awardedMarks: ans?.awarded_marks == null ? null : Number(ans.awarded_marks),
        };
        if (canShowCorrect) {
          item.isCorrect = ans?.is_correct == null ? null : Boolean(ans.is_correct);
          item.correctOptionIds = qOpts.filter((o) => Boolean(o.is_correct)).map((o) => o.id);
          item.explanation = q.explanation ?? null;
        }
        return item;
      });
    }
  }

  return base;
}

async function startAttempt(req, quizId, body = {}) {
  const quiz = await lmsRepo.findQuizWithMeta(quizId, { activeOnly: true });
  if (!quiz) throw AppError.notFound();
  await assertLearnerCourseAccess(req.scope, quiz.course_id);

  if (quiz.lesson_id) {
    const lessonOk = await db.first(db.sql`
      SELECT l.id FROM ct_course_lessons l
      JOIN ct_course_modules m ON m.id = l.module_id
      WHERE l.id = ${quiz.lesson_id} AND l.is_active = TRUE AND l.is_published = TRUE
        AND m.is_active = TRUE AND m.is_published = TRUE
      LIMIT 1`);
    if (!lessonOk) throw AppError.notFound();
  }

  const organisationId = req.principal.organisationId;
  const userId = req.principal.id;
  const idempotencyKey = body.idempotencyKey || null;

  let createdAttempt = null;
  let reused = false;

  await db.transaction(async (trx) => {
    // Serialize attempt creation per user so concurrent requests cannot bypass max_attempts.
    await db.findOne('ct_users', { id: userId }, trx, { forUpdate: true });

    if (idempotencyKey) {
      const existingByKey = await db.findOne(lmsRepo.ATTEMPTS, {
        quiz_id: quizId,
        user_id: userId,
        organisation_id: organisationId,
        idempotency_key: idempotencyKey,
      }, trx);
      if (existingByKey) {
        createdAttempt = existingByKey;
        reused = true;
        return;
      }
    }

    const activeQuestions = await lmsRepo.listQuestionsByQuiz(quizId, { activeOnly: true }, trx);
    if (!activeQuestions.length) {
      throw AppError.conflict('This quiz has no active questions available');
    }

    const used = await lmsRepo.countAttemptsForUserQuiz(quizId, userId, organisationId, trx);
    if (quiz.max_attempts != null && used >= Number(quiz.max_attempts)) {
      throw AppError.conflict('Maximum number of quiz attempts reached');
    }

    const attemptNumber = (await lmsRepo.maxAttemptNumber(quizId, userId, trx)) + 1;
    const totalMarks = activeQuestions.reduce((sum, q) => sum + Number(q.marks), 0);
    const orderedIds = quiz.shuffle_questions
      ? shuffleArray(activeQuestions.map((q) => q.id))
      : activeQuestions.map((q) => q.id);

    const nowDate = new Date();
    const startedAt = nowSql(nowDate);
    const expiresAt = quiz.time_limit_minutes != null
      ? nowSql(new Date(nowDate.getTime() + Number(quiz.time_limit_minutes) * 60 * 1000))
      : null;

    const id = newId();
    await db.insert(lmsRepo.ATTEMPTS, {
      id,
      organisation_id: organisationId,
      quiz_id: quizId,
      course_id: quiz.course_id,
      user_id: userId,
      attempt_number: attemptNumber,
      status: 'in_progress',
      started_at: startedAt,
      expires_at: expiresAt,
      submitted_at: null,
      awarded_marks: null,
      total_marks: totalMarks,
      percentage: null,
      passed: null,
      question_order_json: JSON.stringify(orderedIds),
      idempotency_key: idempotencyKey,
      created_at: startedAt,
      updated_at: startedAt,
    }, trx);

    await audit(req, {
      action: 'training.quiz_attempt_started',
      organisationId,
      entityType: 'quiz_attempt',
      entityId: id,
      metadata: { quizId, attemptNumber },
    }, trx);

    createdAttempt = await db.findOne(lmsRepo.ATTEMPTS, { id }, trx);
  });

  // D1-MP10: starting an assessment counts as training activity (best effort, never throws).
  if (!reused) await assignmentProgress.afterLearnerActivity({ userId, courseId: quiz.course_id, req });
  const data = await formatAttemptResponse(createdAttempt, quiz, { includeQuestions: createdAttempt.status === 'in_progress' });
  return { statusCode: reused ? 200 : 201, data };
}

async function getClientAttempt(req, attemptId) {
  const attempt = await db.findOne(lmsRepo.ATTEMPTS, {
    id: attemptId,
    organisation_id: req.principal.organisationId,
    user_id: req.principal.id,
  });
  if (!attempt) throw AppError.notFound();

  const quiz = await db.findOne(lmsRepo.QUIZZES, { id: attempt.quiz_id });
  if (!quiz) throw AppError.notFound();

  // Lazily transition timed-out in-progress attempts to expired on read.
  if (attempt.status === 'in_progress' && attempt.expires_at) {
    const expiresMs = parseUtcSql(attempt.expires_at);
    if (expiresMs !== null && Date.now() > expiresMs) {
      const now = nowSql();
      await db.update(lmsRepo.ATTEMPTS, { id: attempt.id, status: 'in_progress' }, { status: 'expired', updated_at: now });
      attempt.status = 'expired';
      attempt.updated_at = now;
    }
  }

  return formatAttemptResponse(attempt, quiz, { includeQuestions: attempt.status === 'in_progress' });
}

async function submitAttempt(req, attemptId, body) {
  const organisationId = req.principal.organisationId;
  const userId = req.principal.id;

  let expiredFlag = false;
  let updatedAttempt = null;
  let quiz = null;
  let certIssuance = null;

  await db.transaction(async (trx) => {
    const attempt = await db.findOne(lmsRepo.ATTEMPTS, {
      id: attemptId,
      organisation_id: organisationId,
      user_id: userId,
    }, trx, { forUpdate: true });
    if (!attempt) throw AppError.notFound();

    quiz = await db.findOne(lmsRepo.QUIZZES, { id: attempt.quiz_id }, trx);
    if (!quiz) throw AppError.notFound();

    if (attempt.status !== 'in_progress') {
      throw AppError.conflict('This quiz attempt has already been submitted or closed');
    }

    const nowDate = new Date();
    const now = nowSql(nowDate);
    if (attempt.expires_at) {
      const expiresMs = parseUtcSql(attempt.expires_at);
      if (expiresMs !== null && nowDate.getTime() > expiresMs) {
        await db.update(lmsRepo.ATTEMPTS, { id: attemptId, status: 'in_progress' }, { status: 'expired', updated_at: now }, trx);
        await audit(req, {
          action: 'training.quiz_attempt_expired',
          organisationId,
          entityType: 'quiz_attempt',
          entityId: attemptId,
          metadata: { quizId: quiz.id },
        }, trx);
        expiredFlag = true;
        return;
      }
    }

    // Use the exact question set frozen into question_order_json at attempt start (fallback to active questions).
    const allQuizQuestions = await lmsRepo.listQuestionsByQuiz(quiz.id, { activeOnly: false }, trx);
    const frozenIds = safeJsonParse(attempt.question_order_json, []);
    const questionSet = frozenIds.length
      ? allQuizQuestions.filter((q) => frozenIds.includes(q.id))
      : allQuizQuestions.filter((q) => Boolean(q.is_active));

    const questionById = new Map(questionSet.map((q) => [q.id, q]));
    const options = await lmsRepo.listOptionsByQuestionIds(questionSet.map((q) => q.id), trx);
    const optionsByQ = new Map();
    for (const o of options) {
      const list = optionsByQ.get(o.question_id) || [];
      list.push(o);
      optionsByQ.set(o.question_id, list);
    }

    // Validate submitted answers strictly before scoring.
    const submittedByQ = new Map();
    for (const ans of body.answers) {
      if (submittedByQ.has(ans.questionId)) {
        throw AppError.validation([{ field: 'body.answers', message: `Duplicate answer submitted for question ${ans.questionId}` }]);
      }
      const q = questionById.get(ans.questionId);
      if (!q) {
        throw AppError.validation([{ field: 'body.answers', message: `Invalid questionId ${ans.questionId} for this quiz attempt` }]);
      }
      const selected = ans.selectedOptionIds || [];
      const uniqueSelected = [...new Set(selected)];
      if (uniqueSelected.length !== selected.length) {
        throw AppError.validation([{ field: 'body.answers', message: 'Duplicate option IDs are not allowed for a question' }]);
      }
      const validOptIds = new Set((optionsByQ.get(q.id) || []).map((o) => o.id));
      for (const optId of uniqueSelected) {
        if (!validOptIds.has(optId)) {
          throw AppError.validation([{ field: 'body.answers', message: 'Invalid option ID submitted for question' }]);
        }
      }
      if ((q.question_type === 'single_choice' || q.question_type === 'true_false') && uniqueSelected.length > 1) {
        throw AppError.validation([{ field: 'body.answers', message: 'Only one option may be selected for this question type' }]);
      }
      if (q.question_type === 'short_answer' && uniqueSelected.length > 0) {
        throw AppError.validation([{ field: 'body.answers', message: 'Short-answer questions cannot include selectedOptionIds' }]);
      }
      submittedByQ.set(ans.questionId, { selectedOptionIds: uniqueSelected, textAnswer: ans.textAnswer ?? null });
    }

    // Server-side evaluation (never trusts any client-supplied score/correctness).
    let totalMarks = 0;
    let awardedMarks = 0;
    let hasManualReview = false;
    const answerRows = [];

    for (const q of questionSet) {
      const qMarks = Number(q.marks);
      totalMarks += qMarks;
      const submitted = submittedByQ.get(q.id) || { selectedOptionIds: [], textAnswer: null };
      const qOpts = optionsByQ.get(q.id) || [];

      if (q.question_type === 'short_answer') {
        hasManualReview = true;
        answerRows.push({
          id: newId(),
          organisation_id: organisationId,
          attempt_id: attemptId,
          question_id: q.id,
          selected_option_ids_json: null,
          text_answer: submitted.textAnswer,
          is_correct: null,
          awarded_marks: null,
          requires_manual_review: true,
          answered_at: now,
        });
        continue;
      }

      const correctIds = qOpts.filter((o) => Boolean(o.is_correct)).map((o) => o.id).sort();
      const selectedSorted = [...submitted.selectedOptionIds].sort();
      const isExactMatch = selectedSorted.length === correctIds.length
        && selectedSorted.every((val, idx) => val === correctIds[idx]);
      const earned = isExactMatch ? qMarks : 0;
      awardedMarks += earned;

      answerRows.push({
        id: newId(),
        organisation_id: organisationId,
        attempt_id: attemptId,
        question_id: q.id,
        selected_option_ids_json: JSON.stringify(submitted.selectedOptionIds),
        text_answer: null,
        is_correct: isExactMatch,
        awarded_marks: earned,
        requires_manual_review: false,
        answered_at: now,
      });
    }

    if (answerRows.length) {
      await db.insert(lmsRepo.ANSWERS, answerRows, trx);
    }

    const nextStatus = hasManualReview ? 'pending_manual_review' : 'submitted';
    const percentage = hasManualReview
      ? null
      : (totalMarks > 0 ? Math.round((awardedMarks / totalMarks) * 10000) / 100 : 0);
    const passed = hasManualReview ? null : percentage >= Number(quiz.passing_percentage);

    const changed = await db.update(lmsRepo.ATTEMPTS, { id: attemptId, status: 'in_progress' }, {
      status: nextStatus,
      submitted_at: now,
      awarded_marks: awardedMarks,
      total_marks: totalMarks,
      percentage,
      passed,
      updated_at: now,
    }, trx);
    if (!changed) throw AppError.conflict('This quiz attempt has already been submitted');

    await audit(req, {
      action: 'training.quiz_attempt_submitted',
      organisationId,
      entityType: 'quiz_attempt',
      entityId: attemptId,
      metadata: { quizId: quiz.id, status: nextStatus, totalMarks, hasManualReview },
    }, trx);

    // D1-MP6: a passed course-level assessment issues an e-learning certificate (idempotent).
    if (passed === true) {
      const course = await db.findOne('ct_courses', { id: quiz.course_id }, trx);
      certIssuance = await certificateService.issueFromPassedAttempt(trx, req, {
        attempt: { ...attempt, passed },
        quiz,
        course,
      });
    }

    updatedAttempt = await db.findOne(lmsRepo.ATTEMPTS, { id: attemptId }, trx);
  });

  // PDF generation and tracked emails run only after commit (rollback never creates PDFs or sends emails).
  if (certIssuance?.issued) {
    await certificateService.finalizeIssuedCertificate(certIssuance, { req });
  }
  // D1-MP10: a submitted (possibly passed) assessment may complete an assignment (best effort).
  if (quiz) await assignmentProgress.afterLearnerActivity({ userId, courseId: quiz.course_id, req });

  if (expiredFlag) {
    throw AppError.conflict('Quiz attempt time limit has expired');
  }

  return formatAttemptResponse(updatedAttempt, quiz, { includeQuestions: false, includeResults: true });
}

async function listClientQuizAttempts(scope, userId, query) {
  const { rows, meta } = await lmsRepo.listClientAttempts(scope, userId, query);
  return {
    data: rows.map((r) => {
      const canShowScore = ['submitted', 'pending_manual_review'].includes(r.status) && Boolean(r.show_results_immediately);
      const item = {
        id: r.id,
        quizId: r.quiz_id,
        quizTitle: r.quiz_title,
        courseId: r.course_id,
        courseTitle: r.course_title,
        attemptNumber: Number(r.attempt_number),
        status: r.status,
        startedAt: toDto({ x_at: r.started_at }, ['x_at']).xAt,
        expiresAt: r.expires_at ? toDto({ x_at: r.expires_at }, ['x_at']).xAt : null,
        submittedAt: r.submitted_at ? toDto({ x_at: r.submitted_at }, ['x_at']).xAt : null,
        totalMarks: Number(r.total_marks ?? 0),
      };
      if (canShowScore) {
        item.awardedMarks = r.awarded_marks == null ? null : Number(r.awarded_marks);
        item.percentage = r.percentage == null ? null : Number(r.percentage);
        item.passed = r.passed == null ? null : Boolean(r.passed);
      } else if (r.status === 'submitted' || r.status === 'pending_manual_review') {
        item.resultsHidden = true;
      }
      return item;
    }),
    meta,
  };
}

async function listAdminQuizAttempts(scope, quizId, query) {
  const quiz = await db.findOne(lmsRepo.QUIZZES, { id: quizId });
  if (!quiz) throw AppError.notFound();
  const { rows, meta } = await lmsRepo.listAdminAttempts(scope, { ...query, quizId });
  return {
    data: rows.map((r) => ({
      id: r.id,
      organisationId: r.organisation_id,
      organisationName: r.organisation_name,
      quizId: r.quiz_id,
      quizTitle: r.quiz_title,
      courseId: r.course_id,
      userId: r.user_id,
      userName: r.user_name,
      userEmail: r.user_email,
      attemptNumber: Number(r.attempt_number),
      status: r.status,
      startedAt: toDto({ x_at: r.started_at }, ['x_at']).xAt,
      expiresAt: r.expires_at ? toDto({ x_at: r.expires_at }, ['x_at']).xAt : null,
      submittedAt: r.submitted_at ? toDto({ x_at: r.submitted_at }, ['x_at']).xAt : null,
      awardedMarks: r.awarded_marks == null ? null : Number(r.awarded_marks),
      totalMarks: Number(r.total_marks ?? 0),
      percentage: r.percentage == null ? null : Number(r.percentage),
      passed: r.passed == null ? null : Boolean(r.passed),
    })),
    meta,
  };
}

// ---- D1-MP9: safe deletion ---------------------------------------------------------------------
// Deletion is refused (409) while anything still depends on the row, so no learner record is lost.

async function deleteModule(req, courseId, moduleId) {
  await db.transaction(async (trx) => {
    const mod = await db.findOne(lmsRepo.MODULES, { id: moduleId, course_id: courseId }, trx, { forUpdate: true });
    if (!mod) throw AppError.notFound();
    const lessons = await db.count(lmsRepo.LESSONS, { module_id: moduleId }, trx);
    if (lessons > 0) throw AppError.conflict('Move or delete the lessons in this module before deleting it');
    await db.remove(lmsRepo.MODULES, { id: moduleId, course_id: courseId }, trx);
    await audit(req, {
      action: 'training.module_deleted',
      entityType: 'course_module',
      entityId: moduleId,
      metadata: { courseId },
    }, trx);
  });
  return { id: moduleId, deleted: true };
}

async function deleteLesson(req, courseId, lessonId) {
  await db.transaction(async (trx) => {
    const lesson = await db.findOne(lmsRepo.LESSONS, { id: lessonId, course_id: courseId }, trx, { forUpdate: true });
    if (!lesson) throw AppError.notFound();
    const materials = await db.count(lmsRepo.LESSON_MATERIALS, { lesson_id: lessonId }, trx);
    if (materials > 0) throw AppError.conflict('Remove the materials of this lesson before deleting it');
    const quizzes = await db.count(lmsRepo.QUIZZES, { lesson_id: lessonId }, trx);
    if (quizzes > 0) throw AppError.conflict('Detach or delete the quizzes linked to this lesson before deleting it');
    const learnerProgress = await db.count('ct_lesson_progress', { lesson_id: lessonId }, trx);
    if (learnerProgress > 0) {
      throw AppError.conflict('Learners have recorded progress on this lesson; unpublish it instead of deleting it');
    }
    await db.remove(lmsRepo.LESSONS, { id: lessonId, course_id: courseId }, trx);
    await audit(req, {
      action: 'training.lesson_deleted',
      entityType: 'course_lesson',
      entityId: lessonId,
      metadata: { courseId, moduleId: lesson.module_id },
    }, trx);
  });
  return { id: lessonId, deleted: true };
}

/** Removes the lesson link only. A linked document stays in the document store, untouched. */
async function deleteLessonMaterial(req, courseId, lessonId, materialId) {
  await db.transaction(async (trx) => {
    const mat = await db.findOne(lmsRepo.LESSON_MATERIALS, { id: materialId, lesson_id: lessonId, course_id: courseId }, trx, { forUpdate: true });
    if (!mat) throw AppError.notFound();
    if (mat.organisation_id && !scopeIncludes(req.scope, mat.organisation_id)) throw AppError.notFound();
    await db.remove(lmsRepo.LESSON_MATERIALS, { id: materialId, lesson_id: lessonId, course_id: courseId }, trx);
    await audit(req, {
      action: 'training.lesson_material_removed',
      organisationId: mat.organisation_id,
      entityType: 'lesson_material',
      entityId: materialId,
      metadata: { courseId, lessonId, documentId: mat.document_id, documentKept: Boolean(mat.document_id) },
    }, trx);
  });
  return { id: materialId, deleted: true };
}

async function deleteQuiz(req, quizId) {
  await db.transaction(async (trx) => {
    const quiz = await db.findOne(lmsRepo.QUIZZES, { id: quizId }, trx, { forUpdate: true });
    if (!quiz) throw AppError.notFound();
    const attempts = await db.count(lmsRepo.ATTEMPTS, { quiz_id: quizId }, trx);
    if (attempts > 0) throw AppError.conflict('This quiz has learner attempts; archive it instead of deleting it');
    const questions = await db.findMany(lmsRepo.QUESTIONS, { quiz_id: quizId }, trx, { columns: ['id'] });
    if (questions.length) {
      await db.execute(db.sql`DELETE FROM ct_quiz_question_options WHERE ${db.inList('question_id', questions.map((q) => q.id))}`, trx);
      await db.remove(lmsRepo.QUESTIONS, { quiz_id: quizId }, trx);
    }
    await db.remove(lmsRepo.QUIZZES, { id: quizId }, trx);
    await audit(req, {
      action: 'training.quiz_deleted',
      entityType: 'quiz',
      entityId: quizId,
      metadata: { courseId: quiz.course_id, questionCount: questions.length },
    }, trx);
  });
  return { id: quizId, deleted: true };
}

async function deleteQuestion(req, quizId, questionId) {
  await db.transaction(async (trx) => {
    const question = await db.findOne(lmsRepo.QUESTIONS, { id: questionId, quiz_id: quizId }, trx, { forUpdate: true });
    if (!question) throw AppError.notFound();
    const answers = await db.count(lmsRepo.ANSWERS, { question_id: questionId }, trx);
    if (answers > 0) throw AppError.conflict('Learners have answered this question; deactivate it instead of deleting it');
    const inProgress = await db.count(lmsRepo.ATTEMPTS, { quiz_id: quizId, status: 'in_progress' }, trx);
    if (inProgress > 0) throw AppError.conflict('Learners are taking this quiz now; deactivate the question instead of deleting it');
    await db.remove(lmsRepo.OPTIONS, { question_id: questionId }, trx);
    await db.remove(lmsRepo.QUESTIONS, { id: questionId, quiz_id: quizId }, trx);
    await audit(req, {
      action: 'training.quiz_question_deleted',
      entityType: 'quiz_question',
      entityId: questionId,
      metadata: { quizId },
    }, trx);
  });
  return { id: questionId, deleted: true };
}

// ---- D1-MP9: manual grading of short-answer questions ------------------------------------------

function staffAttemptToApi(row) {
  return {
    id: row.id,
    organisationId: row.organisation_id,
    quizId: row.quiz_id,
    courseId: row.course_id,
    userId: row.user_id,
    attemptNumber: Number(row.attempt_number),
    status: row.status,
    submittedAt: row.submitted_at ? toDto({ x_at: row.submitted_at }, ['x_at']).xAt : null,
    awardedMarks: row.awarded_marks == null ? null : Number(row.awarded_marks),
    totalMarks: Number(row.total_marks ?? 0),
    percentage: row.percentage == null ? null : Number(row.percentage),
    passed: row.passed == null ? null : Boolean(row.passed),
  };
}

/**
 * Grade every manual-review answer of one attempt, then finalise the score on the server.
 * Auto-graded answers keep the marks given at submission. A passing course-level attempt
 * issues the e-learning certificate exactly as an auto-graded pass does.
 */
async function gradeAttempt(req, attemptId, body) {
  let updated = null;
  let certIssuance = null;

  await db.transaction(async (trx) => {
    const attempt = await lmsRepo.findAttemptForStaff(req.scope, attemptId, trx, { forUpdate: true });
    if (!attempt) throw AppError.notFound();
    if (attempt.status !== 'pending_manual_review') {
      throw AppError.conflict('Only attempts awaiting manual review can be graded');
    }
    const quiz = await db.findOne(lmsRepo.QUIZZES, { id: attempt.quiz_id }, trx);
    if (!quiz) throw AppError.notFound();

    const answers = await lmsRepo.listAnswersForAttempt(attempt.id, attempt.organisation_id, trx);
    const manualByQ = new Map(answers.filter((a) => Boolean(a.requires_manual_review)).map((a) => [a.question_id, a]));
    const questionRows = manualByQ.size
      ? await db.query(db.sql`SELECT id, marks FROM ct_quiz_questions WHERE ${db.inList('id', [...manualByQ.keys()])}`, trx)
      : [];
    const maxByQ = new Map(questionRows.map((q) => [q.id, Number(q.marks)]));

    const issues = [];
    const gradeByQ = new Map();
    for (const g of body.grades) {
      if (gradeByQ.has(g.questionId)) {
        issues.push({ field: 'body.grades', message: `Duplicate grade for question ${g.questionId}` });
      } else if (!manualByQ.has(g.questionId)) {
        issues.push({ field: 'body.grades', message: `Question ${g.questionId} does not need manual grading in this attempt` });
      } else if (g.awardedMarks > (maxByQ.get(g.questionId) ?? 0)) {
        issues.push({ field: 'body.grades', message: `awardedMarks for question ${g.questionId} cannot exceed ${maxByQ.get(g.questionId) ?? 0}` });
      }
      gradeByQ.set(g.questionId, g.awardedMarks);
    }
    for (const questionId of manualByQ.keys()) {
      if (!gradeByQ.has(questionId)) issues.push({ field: 'body.grades', message: `Missing grade for question ${questionId}` });
    }
    if (issues.length) throw AppError.validation(issues);

    for (const [questionId, awarded] of gradeByQ) {
      const max = maxByQ.get(questionId) ?? 0;
      await db.update(lmsRepo.ANSWERS, { id: manualByQ.get(questionId).id }, {
        awarded_marks: awarded,
        is_correct: max > 0 && awarded === max,
      }, trx);
    }

    const awardedMarks = answers.reduce(
      (sum, a) => sum + (gradeByQ.has(a.question_id) ? gradeByQ.get(a.question_id) : Number(a.awarded_marks ?? 0)),
      0,
    );
    const totalMarks = Number(attempt.total_marks ?? 0);
    const percentage = totalMarks > 0 ? Math.round((awardedMarks / totalMarks) * 10000) / 100 : 0;
    const passed = percentage >= Number(quiz.passing_percentage);

    const changed = await db.update(lmsRepo.ATTEMPTS, { id: attempt.id, status: 'pending_manual_review' }, {
      status: 'submitted',
      awarded_marks: awardedMarks,
      percentage,
      passed,
      updated_at: nowSql(),
    }, trx);
    if (!changed) throw AppError.conflict('This attempt has already been graded');

    await audit(req, {
      action: 'training.quiz_attempt_graded',
      organisationId: attempt.organisation_id,
      entityType: 'quiz_attempt',
      entityId: attempt.id,
      metadata: { quizId: quiz.id, gradedQuestions: gradeByQ.size, passed },
    }, trx);

    if (passed) {
      const course = await db.findOne('ct_courses', { id: quiz.course_id }, trx);
      certIssuance = await certificateService.issueFromPassedAttempt(trx, req, {
        attempt: { ...attempt, passed },
        quiz,
        course,
        issuerName: req.principal?.fullName || null,
      });
    }

    updated = await db.findOne(lmsRepo.ATTEMPTS, { id: attempt.id }, trx);
  });

  if (certIssuance?.issued) {
    await certificateService.finalizeIssuedCertificate(certIssuance, { req });
  }
  // D1-MP10: a manually graded pass may complete the learner's assignment (best effort).
  if (updated) await assignmentProgress.afterLearnerActivity({ userId: updated.user_id, courseId: updated.course_id, req });
  return staffAttemptToApi(updated);
}

// ---- D1-MP9: protected playback of private lesson materials -----------------------------------
// A media element cannot send the Authorization header, so a learner exchanges their session for a
// short-lived token bound to one material. The token is re-checked against live access on every use,
// and the stream supports byte ranges. Storage keys and paths are never exposed.

const PLAYBACK_AUDIENCE = 'beaumont-lms-playback';
const PLAYBACK_TOKEN_TYPE = 'lms_playback';

function playbackTtlSeconds() {
  const raw = Number(process.env.LMS_PLAYBACK_TOKEN_TTL_SECONDS);
  if (!Number.isInteger(raw)) return 300;
  return Math.min(3600, Math.max(60, raw));
}

async function issuePlaybackToken(req, courseId, lessonId, materialId) {
  const mat = await lmsRepo.findLessonMaterialForAccess(req.scope, { courseId, lessonId, materialId, isClient: true });
  if (!mat || !mat.document_id || !mat.current_version_id) throw AppError.notFound();

  const ttl = playbackTtlSeconds();
  const token = jwt.sign({
    typ: PLAYBACK_TOKEN_TYPE,
    tv: req.principal.tokenVersion,
    org: req.principal.organisationId,
    cid: courseId,
    lid: lessonId,
    mid: materialId,
  }, env.jwt.secret, {
    algorithm: 'HS256',
    audience: PLAYBACK_AUDIENCE,
    subject: req.principal.id,
    expiresIn: ttl,
  });

  await audit(req, {
    action: 'training.material_playback_issued',
    organisationId: mat.organisation_id,
    entityType: 'lesson_material',
    entityId: materialId,
    metadata: { courseId, lessonId, ttlSeconds: ttl },
  });

  return {
    url: `/api/consulting/playback/${token}`,
    expiresInSeconds: ttl,
    expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
  };
}

async function preparePlayback(req, token) {
  const invalid = () => AppError.unauthenticated('Invalid or expired playback link');
  let claims;
  try {
    claims = jwt.verify(token, env.jwt.secret, { algorithms: ['HS256'], audience: PLAYBACK_AUDIENCE });
  } catch {
    throw invalid();
  }
  if (claims.typ !== PLAYBACK_TOKEN_TYPE || !claims.sub || !claims.org || !claims.cid || !claims.lid || !claims.mid) {
    throw invalid();
  }

  // The learner must still be active, in the same organisation, unchanged session version, still permitted.
  const principal = await loadPrincipal(claims.sub);
  if (!principal || principal.userType !== 'client' || principal.tokenVersion !== claims.tv
    || principal.organisationId !== claims.org || !hasPermission(principal, 'client.training.read')) {
    throw invalid();
  }
  req.principal = principal;
  req.scope = await buildScope(principal);

  return prepareLessonMaterialDownload(req, claims.cid, claims.lid, claims.mid, {
    isClient: true,
    rangeHeader: req.get('range'),
    source: 'lesson_material_playback',
  });
}

module.exports = {
  listCategories,
  createCategory,
  updateCategory,
  buildCourseCurriculum,
  listModules,
  createModule,
  updateModule,
  reorderModules,
  createLesson,
  updateLesson,
  reorderLessons,
  getClientLesson,
  linkLessonMaterial,
  uploadLessonMaterial,
  updateLessonMaterial,
  prepareLessonMaterialDownload,
  listQuizzes,
  getQuizDetail,
  createQuiz,
  updateQuiz,
  createQuestion,
  updateQuestion,
  reorderQuestions,
  startAttempt,
  getClientAttempt,
  submitAttempt,
  listClientQuizAttempts,
  listAdminQuizAttempts,
  deleteModule,
  deleteLesson,
  deleteLessonMaterial,
  deleteQuiz,
  deleteQuestion,
  gradeAttempt,
  issuePlaybackToken,
  preparePlayback,
  PLAYBACK_AUDIENCE,
};
