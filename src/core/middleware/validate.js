'use strict';

const AppError = require('../errors/AppError');

/**
 * Validate req.params / req.query / req.body and put the parsed values on req.valid.{params,query,body}.
 * Controllers must read from req.valid, never from the raw request.
 * Unknown body fields are rejected (schemas use .strict()), so clients cannot smuggle columns
 * such as organisation_id or status into an update.
 */
function validate(schemas) {
  return (req, res, next) => {
    for (const part of ['params', 'query', 'body']) {
      const schema = schemas[part];
      if (!schema) continue;
      const result = schema.safeParse(req[part] ?? {});
      if (!result.success) {
        const details = result.error.issues.map((i) => ({
          field: [part, ...i.path].join('.'),
          message: i.message,
        }));
        return next(AppError.validation(details));
      }
      // Express 5 exposes req.query as a getter; store parsed values on req.valid as well.
      req.valid = req.valid || {};
      req.valid[part] = result.data;
    }
    return next();
  };
}

module.exports = { validate };
