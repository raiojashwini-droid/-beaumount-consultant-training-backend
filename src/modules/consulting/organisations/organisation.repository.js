'use strict';

const db = require('../../../database/db');
const { orgScope } = require('../../../core/middleware/authorize');

const { sql } = db;
const TABLE = 'ct_organisations';

async function list(scope, { page, pageSize, status, search }) {
  const filters = [orgScope(scope, 'o.id')];
  if (status) filters.push(sql`o.status = ${status}`);
  if (search) {
    const like = db.likeContains(search.toLowerCase());
    filters.push(sql`(LOWER(o.name) LIKE ${like} ESCAPE '!' OR LOWER(o.account_reference) LIKE ${like} ESCAPE '!')`);
  }
  return db.paginate(
    { select: sql`o.*`, from: sql`ct_organisations o`, filter: db.and(filters), orderBy: sql`o.name ASC` },
    { page, pageSize },
  );
}

/** Returns undefined when the organisation does not exist OR is outside the caller's scope. */
function findInScope(scope, id, trx) {
  return db.first(sql`SELECT o.* FROM ct_organisations o WHERE o.id = ${id} AND ${orgScope(scope, 'o.id')} LIMIT 1`, trx);
}

function accountReferenceTaken(reference, exceptId, trx) {
  return db.first(sql`
    SELECT id FROM ct_organisations
    WHERE LOWER(account_reference) = ${reference.toLowerCase()}
    ${exceptId ? sql`AND id <> ${exceptId}` : db.empty}
    LIMIT 1`, trx);
}

const insert = (trx, row) => db.insert(TABLE, row, trx);
const update = (trx, id, patch) => db.update(TABLE, { id }, patch, trx);

module.exports = { list, findInScope, accountReferenceTaken, insert, update };
