/**
 * SQL query validator
 *
 * Ensures only SELECT statements are allowed and extracts
 * referenced table names for access control checks.
 */

import { logger } from '@moca/lambda-tools-shared';

/**
 * SQL validation result
 */
export interface SqlValidationResult {
  /** Whether the SQL is valid */
  valid: boolean;
  /** Error message if invalid */
  error?: string;
  /** Extracted table references (best-effort parsing) */
  tableReferences: { database?: string; table: string }[];
}

/**
 * SQL keywords that indicate data modification or DDL operations.
 * These are forbidden in queries executed by this tool.
 */
const FORBIDDEN_KEYWORDS = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'CREATE',
  'ALTER',
  'TRUNCATE',
  'REPLACE',
  'MERGE',
  'GRANT',
  'REVOKE',
  'CALL',
  'EXEC',
  'EXECUTE',
  'MSCK',
] as const;

const ALLOWED_START_KEYWORDS = ['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'EXPLAIN'];

/** The only catalog whose tables are governed by the database/table allow lists. */
const DEFAULT_CATALOG = 'awsdatacatalog';

/** Keywords that end a FROM clause at the same nesting level. */
const FROM_CLAUSE_TERMINATORS = new Set([
  'WITH',
  'SELECT',
  'VALUES',
  'WHERE',
  'GROUP',
  'HAVING',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'FETCH',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'WINDOW',
]);

/** Words that can open a FROM item without naming a relation. */
const NON_RELATION_WORDS = new Set(['WITH', 'SELECT', 'VALUES', 'LATERAL', 'TABLE']);

/** Functions whose argument syntax uses FROM without referencing a relation. */
const FROM_SYNTAX_FUNCTIONS = new Set(['EXTRACT', 'SUBSTRING', 'TRIM', 'OVERLAY']);

type Token =
  | { kind: 'word'; value: string }
  | { kind: 'quoted'; value: string }
  | { kind: 'string' }
  | { kind: 'symbol'; value: string };

type TableReference = SqlValidationResult['tableReferences'][number];

class SqlSyntaxError extends Error {}

function invalid(error: string): SqlValidationResult {
  return { valid: false, error, tableReferences: [] };
}

/**
 * Validate an SQL query string.
 *
 * Rules:
 * 1. Must not be empty
 * 2. Must start with SELECT, WITH, SHOW, DESCRIBE, or EXPLAIN
 * 3. Must not contain DDL/DML keywords at statement boundaries
 * 4. Must not contain multiple statements (semicolon-separated)
 *
 * The query is tokenized (string literals, quoted identifiers and comments are
 * recognised) so that the checks see the same structure Athena executes;
 * regex scanning of the raw text let literals such as `'--'` hide the rest of
 * the query from the access-control checks.
 *
 * @param sql - The SQL query string to validate
 * @returns Validation result with extracted table references
 */
export function validateSql(sql: string): SqlValidationResult {
  if (!sql || sql.trim().length === 0) {
    return invalid('SQL query must not be empty');
  }

  let tokens: Token[];
  try {
    tokens = tokenize(sql);
  } catch (error) {
    if (error instanceof SqlSyntaxError) return invalid(error.message);
    throw error;
  }

  const statements = splitStatements(tokens);
  if (statements.length === 0) {
    return invalid('SQL query must not be empty');
  }
  if (statements.length > 1) {
    return invalid('Multiple SQL statements are not allowed. Please provide a single query.');
  }

  const statement = statements[0];
  const first = statement[0];
  const firstWord = (
    first.kind === 'word' || first.kind === 'symbol' ? first.value : ''
  ).toUpperCase();

  if (first.kind !== 'word' || !ALLOWED_START_KEYWORDS.includes(firstWord)) {
    return invalid(
      `Only SELECT queries are allowed. Statement starts with '${firstWord}' which is not permitted.`
    );
  }

  const forbiddenFound = FORBIDDEN_KEYWORDS.filter((keyword) =>
    statement.some((t) => t.kind === 'word' && t.value.toUpperCase() === keyword)
  );
  if (forbiddenFound.length > 0) {
    return invalid(
      `Forbidden SQL keywords detected: ${forbiddenFound.join(', ')}. Only read-only queries (SELECT) are allowed.`
    );
  }

  let tableReferences: TableReference[];
  try {
    tableReferences = extractTableReferences(statement);
  } catch (error) {
    if (error instanceof SqlSyntaxError) return invalid(error.message);
    throw error;
  }

  logger.debug('SQL_VALIDATION', {
    valid: true,
    sqlLength: sql.length,
    firstKeyword: firstWord,
    tableReferences,
  });

  return {
    valid: true,
    tableReferences,
  };
}

/**
 * Split SQL into tokens. Whitespace and comments are dropped; string literal
 * contents are discarded because they can never name a relation or keyword.
 */
function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];

    if (/\s/.test(ch)) {
      i++;
    } else if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end + 1;
    } else if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) throw new SqlSyntaxError('Unterminated block comment in SQL query');
      i = end + 2;
    } else if (ch === "'") {
      i = skipQuoted(sql, i, "'", 'string literal');
      tokens.push({ kind: 'string' });
    } else if (ch === '"' || ch === '`') {
      const end = skipQuoted(sql, i, ch, 'quoted identifier');
      tokens.push({
        kind: 'quoted',
        value: sql
          .slice(i + 1, end - 1)
          .split(ch + ch)
          .join(ch),
      });
      i = end;
    } else if (/[\p{L}\p{N}_]/u.test(ch)) {
      let end = i + 1;
      while (end < sql.length && /[\p{L}\p{N}_]/u.test(sql[end])) end++;
      tokens.push({ kind: 'word', value: sql.slice(i, end) });
      i = end;
    } else {
      tokens.push({ kind: 'symbol', value: ch });
      i++;
    }
  }

  return tokens;
}

/** Return the index just past the closing quote; a doubled quote is an escape. */
function skipQuoted(sql: string, start: number, quote: string, what: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  throw new SqlSyntaxError(`Unterminated ${what} in SQL query`);
}

function splitStatements(tokens: Token[]): Token[][] {
  const statements: Token[][] = [[]];
  for (const token of tokens) {
    if (token.kind === 'symbol' && token.value === ';') {
      statements.push([]);
    } else {
      statements[statements.length - 1].push(token);
    }
  }
  return statements.filter((s) => s.length > 0);
}

const isSymbol = (t: Token | undefined, value: string): boolean =>
  t?.kind === 'symbol' && t.value === value;

const isIdentifier = (t: Token | undefined): t is Extract<Token, { kind: 'word' | 'quoted' }> =>
  t?.kind === 'word' || t?.kind === 'quoted';

/**
 * Extract every relation a statement reads.
 *
 * A relation starts right after FROM, after JOIN, after a comma inside a FROM
 * clause, and (for DESCRIBE) after the statement keyword. Subqueries are not
 * skipped: their own FROM clauses are visited by the same scan. Names that are
 * immediately followed by `(` are table functions such as UNNEST and are not
 * relations.
 */
function extractTableReferences(statement: Token[]): TableReference[] {
  const references: TableReference[] = [];
  const seen = new Set<string>();
  const inFrom: boolean[] = [false];
  const parenOwner: (string | undefined)[] = [undefined];
  let relationStart = false;

  const record = (index: number): void => {
    const parts: string[] = [];
    let i = index;
    while (isIdentifier(statement[i])) {
      parts.push((statement[i] as { value: string }).value);
      if (!isSymbol(statement[i + 1], '.')) break;
      i += 2;
    }
    if (parts.length === 0 || isSymbol(statement[i + 1], '(')) return;
    if (parts.length === 1 && statement[index].kind === 'word') {
      const upper = parts[0].toUpperCase();
      if (NON_RELATION_WORDS.has(upper)) return;
      if (index === 1 && (upper === 'EXTENDED' || upper === 'FORMATTED')) {
        relationStart = true;
        return;
      }
    }
    if (parts.length > 3) {
      throw new SqlSyntaxError(`Invalid table name '${parts.join('.')}'`);
    }
    if (parts.length === 3 && parts[0].toLowerCase() !== DEFAULT_CATALOG) {
      throw new SqlSyntaxError(
        `Access to catalog '${parts[0]}' is not allowed. Only '${DEFAULT_CATALOG}' tables can be queried.`
      );
    }
    const [database, table] = parts.length === 1 ? [undefined, parts[0]] : parts.slice(-2);
    const key = database ? `${database}.${table}` : table;
    if (!seen.has(key.toLowerCase())) {
      seen.add(key.toLowerCase());
      references.push(database ? { database, table } : { table });
    }
  };

  for (let i = 0; i < statement.length; i++) {
    const token = statement[i];
    const depth = inFrom.length - 1;
    const atRelationStart: boolean = relationStart;
    relationStart = false;

    if (atRelationStart) record(i);

    if (token.kind === 'symbol' && token.value === '(') {
      const prev = statement[i - 1];
      inFrom.push(atRelationStart);
      parenOwner.push(prev?.kind === 'word' ? prev.value.toUpperCase() : undefined);
      relationStart = atRelationStart;
    } else if (token.kind === 'symbol' && token.value === ')') {
      if (depth > 0) {
        inFrom.pop();
        parenOwner.pop();
      }
    } else if (token.kind === 'symbol' && token.value === ',') {
      relationStart = inFrom[depth];
    } else if (token.kind === 'word') {
      const upper = token.value.toUpperCase();
      if (i === 0 && upper === 'DESCRIBE') {
        relationStart = true;
      } else if (upper === 'FROM' && !FROM_SYNTAX_FUNCTIONS.has(parenOwner[depth] ?? '')) {
        inFrom[depth] = true;
        relationStart = true;
      } else if (upper === 'JOIN') {
        relationStart = true;
      } else if (FROM_CLAUSE_TERMINATORS.has(upper)) {
        inFrom[depth] = false;
      }
    }
  }

  return references;
}
