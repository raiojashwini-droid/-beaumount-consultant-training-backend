'use strict';

/**
 * Data-access helpers on top of Prisma Client.
 *
 * Every query is a parameterised Prisma.sql template: values are always sent as bound parameters,
 * never concatenated. Table and column names can only be passed through `id()`, which accepts plain
 * identifiers only.
 *
 * Rows come back in the shape the services already expect:
 *   - snake_case column names, exactly as stored
 *   - DATE columns (names ending in `_date`) as 'YYYY-MM-DD'
 *   - DATETIME columns as UTC 'YYYY-MM-DD HH:MM:SS.mmm' (see utils.toIso)
 *   - COUNT/SUM results as numbers (Prisma returns BigInt)
 *
 * `client` is the Prisma Client or an interactive transaction (`tx`) from `transaction()`.
 */

const { Prisma } = require('@prisma/client');
const { getPrisma } = require('../config/database');

const { sql, join, empty, raw } = Prisma;

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;

/** A safely quoted identifier: `table` or `alias`.`column`. */
function id(name) {
  if (!IDENT.test(String(name))) throw new Error(`Invalid SQL identifier: ${name}`);
  return raw(String(name).split('.').map((part) => `\`${part}\``).join('.'));
}

const pad = (n, w = 2) => String(n).padStart(w, '0');

function formatDate(d) {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function formatDateTime(d) {
  return `${formatDate(d)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
}

function normalizeValue(key, value) {
  if (value instanceof Date) return key.endsWith('_date') ? formatDate(value) : formatDateTime(value);
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Prisma.Decimal) return value.toNumber();
  return value;
}

function normalizeRow(row) {
  const out = {};
  for (const [key, value] of Object.entries(row)) out[key] = normalizeValue(key, value);
  return out;
}

const client = (c) => c || getPrisma();

/** Run a SELECT and return normalised rows. */
async function query(statement, c) {
  const rows = await client(c).$queryRaw(statement);
  return rows.map(normalizeRow);
}

/** Run a SELECT and return the first row, or undefined. */
async function first(statement, c) {
  const rows = await query(statement, c);
  return rows[0];
}

/** Run INSERT/UPDATE/DELETE; returns the number of affected rows. */
async function execute(statement, c) {
  return Number(await client(c).$executeRaw(statement));
}

/** `column = value` for one condition; null -> IS NULL; array -> IN (...) (empty array matches nothing). */
function condition(column, value) {
  if (value === null) return sql`${id(column)} IS NULL`;
  if (Array.isArray(value)) return inList(column, value);
  return sql`${id(column)} = ${value}`;
}

/** `column IN (...)`; an empty list matches nothing rather than everything. */
function inList(column, values) {
  if (!values.length) return sql`1 = 0`;
  return sql`${id(column)} IN (${join(values)})`;
}

/** AND together fragments (empty/undefined parts are skipped). No parts -> TRUE. */
function and(...parts) {
  const list = parts.flat().filter((p) => p && p !== empty);
  if (!list.length) return sql`1 = 1`;
  return join(list, ' AND ');
}

/** WHERE fragment from an object of column -> value (undefined values are skipped). */
function where(conditions = {}) {
  return and(Object.entries(conditions).filter(([, v]) => v !== undefined).map(([k, v]) => condition(k, v)));
}

/**
 * INSERT one row or many. `ignoreDuplicates` skips rows that hit a UNIQUE key (other errors still throw);
 * the return value then counts only the rows really inserted (MySQL reports 0 for a skipped duplicate).
 */
async function insert(table, rows, c, { ignoreDuplicates = false } = {}) {
  const list = Array.isArray(rows) ? rows : [rows];
  if (!list.length) return 0;
  // Every column used by any row; a row with no value for one gets the column DEFAULT (rows may differ in keys).
  const columns = [...new Set(list.flatMap((row) => Object.keys(row)))];
  const DEFAULT = raw('DEFAULT');
  const values = list.map((row) => sql`(${join(columns.map((col) => (row[col] === undefined ? DEFAULT : row[col])))})`);
  const onDuplicate = ignoreDuplicates ? sql` ON DUPLICATE KEY UPDATE \`id\` = \`id\`` : empty;
  return execute(sql`INSERT INTO ${id(table)} (${join(columns.map((col) => id(col)))}) VALUES ${join(values)}${onDuplicate}`, c);
}

/** UPDATE table SET patch WHERE conditions; returns affected rows. Refuses an empty WHERE. */
async function update(table, conditions, patch, c) {
  const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
  if (!entries.length) return 0;
  if (!Object.keys(conditions).length) throw new Error('update() requires at least one condition');
  const sets = join(entries.map(([k, v]) => sql`${id(k)} = ${v}`));
  return execute(sql`UPDATE ${id(table)} SET ${sets} WHERE ${where(conditions)}`, c);
}

/** UPDATE table SET column = column + by WHERE conditions. */
async function increment(table, conditions, column, by = 1, c) {
  if (!Object.keys(conditions).length) throw new Error('increment() requires at least one condition');
  return execute(sql`UPDATE ${id(table)} SET ${id(column)} = ${id(column)} + ${by} WHERE ${where(conditions)}`, c);
}

/** DELETE FROM table WHERE conditions; returns affected rows. Refuses an empty WHERE. */
async function remove(table, conditions, c) {
  if (!Object.keys(conditions).length) throw new Error('remove() requires at least one condition');
  return execute(sql`DELETE FROM ${id(table)} WHERE ${where(conditions)}`, c);
}

/** First row of `table` matching conditions. `forUpdate` locks it (inside a transaction). */
async function findOne(table, conditions, c, { forUpdate = false, orderBy } = {}) {
  return first(sql`SELECT * FROM ${id(table)} WHERE ${where(conditions)}${orderBy ? sql` ORDER BY ${orderBy}` : empty} LIMIT 1${forUpdate ? sql` FOR UPDATE` : empty}`, c);
}

/** All rows of `table` matching conditions. */
async function findMany(table, conditions, c, { orderBy, columns } = {}) {
  const select = columns ? join(columns.map((col) => id(col))) : sql`*`;
  return query(sql`SELECT ${select} FROM ${id(table)} WHERE ${where(conditions)}${orderBy ? sql` ORDER BY ${orderBy}` : empty}`, c);
}

/** COUNT(*) of `table` matching conditions (or a WHERE fragment). */
async function count(table, conditions, c) {
  const filter = conditions && conditions.strings ? conditions : where(conditions);
  const row = await first(sql`SELECT COUNT(*) AS n FROM ${id(table)} WHERE ${filter}`, c);
  return Number(row?.n ?? 0);
}

/** Run fn(tx) in one interactive transaction; everything commits or rolls back together. */
async function transaction(fn) {
  return getPrisma().$transaction((tx) => fn(tx));
}

/**
 * Paginated list. `from` is the FROM/JOIN part, `filter` the WHERE fragment, `select` the column list,
 * `orderBy` the ORDER BY fragment. Returns { rows, meta: { page, pageSize, total } }.
 */
async function paginate({ select = sql`*`, from, filter = sql`1 = 1`, orderBy }, { page = 1, pageSize = 25 } = {}, c) {
  const countRow = await first(sql`SELECT COUNT(*) AS total FROM ${from} WHERE ${filter}`, c);
  const rows = await query(
    sql`SELECT ${select} FROM ${from} WHERE ${filter}${orderBy ? sql` ORDER BY ${orderBy}` : empty} LIMIT ${Number(pageSize)} OFFSET ${(Number(page) - 1) * Number(pageSize)}`,
    c,
  );
  return { rows, meta: { page, pageSize, total: Number(countRow?.total ?? 0) } };
}

/** True when a write failed on a UNIQUE constraint (MySQL error 1062). */
function isDuplicateKeyError(err) {
  if (!err) return false;
  if (err.code === 'P2002') return true;
  if (err.code === 'P2010' && String(err.meta?.code) === '1062') return true;
  return /\b1062\b|Duplicate entry/.test(String(err.message || ''));
}

/** Escape a user-supplied value for LIKE ... ESCAPE '!' (portable; no backslash escaping). */
function likeContains(value) {
  return `%${String(value).replace(/[!%_]/g, (ch) => `!${ch}`)}%`;
}

module.exports = {
  sql,
  join,
  empty,
  raw,
  id,
  query,
  first,
  execute,
  condition,
  inList,
  and,
  where,
  insert,
  update,
  increment,
  remove,
  findOne,
  findMany,
  count,
  transaction,
  paginate,
  isDuplicateKeyError,
  likeContains,
  normalizeRow,
  formatDate,
  formatDateTime,
};
