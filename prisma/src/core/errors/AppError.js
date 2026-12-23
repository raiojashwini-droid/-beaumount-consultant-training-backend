'use strict';

/**
 * Operational error with a safe, client-facing message.
 * Anything that is not an AppError is reported to the client as a generic 500.
 */
class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  static badRequest(message = 'Invalid request', details) {
    return new AppError(400, 'BAD_REQUEST', message, details);
  }

  static validation(details) {
    return new AppError(422, 'VALIDATION_FAILED', 'One or more fields are invalid', details);
  }

  static unauthenticated(message = 'Authentication required') {
    return new AppError(401, 'UNAUTHENTICATED', message);
  }

  static forbidden(message = 'You do not have permission to perform this action') {
    return new AppError(403, 'FORBIDDEN', message);
  }

  // Used for out-of-tenant records too, so callers cannot learn whether another organisation's record exists.
  static notFound(message = 'Not found') {
    return new AppError(404, 'NOT_FOUND', message);
  }

  static conflict(message = 'Conflict') {
    return new AppError(409, 'CONFLICT', message);
  }
}

module.exports = AppError;
