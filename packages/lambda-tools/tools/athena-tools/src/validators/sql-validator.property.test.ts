import fc from 'fast-check';
import { validateSql } from './sql-validator.js';

type Ref = { database?: string; table: string };
type Style = 'plain' | 'backtick' | 'double';

const NAMES = ['users', 'orders', 'secret', 'pii', 'sales_2024', 'logs'] as const;
const DATABASES = ['analytics', 'secret_db', 'raw'] as const;

const quote = (name: string, style: Style): string => {
  if (style === 'backtick') return `\`${name}\``;
  if (style === 'double') return `"${name}"`;
  return name;
};

const styleArb = fc.constantFrom<Style>('plain', 'backtick', 'double');

const baseRefArb: fc.Arbitrary<{ ref: Ref; sql: string }> = fc
  .record({
    database: fc.option(fc.constantFrom(...DATABASES), { nil: undefined }),
    table: fc.constantFrom(...NAMES),
    dbStyle: styleArb,
    tableStyle: styleArb,
    alias: fc.option(fc.constantFrom('a', 'b', 'AS x', 'AS y'), { nil: undefined }),
  })
  .map(({ database, table, dbStyle, tableStyle, alias }) => {
    const name = database
      ? `${quote(database, dbStyle)}.${quote(table, tableStyle)}`
      : quote(table, tableStyle);
    return {
      ref: database ? { database, table } : { table },
      sql: alias ? `${name} ${alias}` : name,
    };
  });

/** A FROM item: a table, optionally wrapped in a subquery or a parenthesized relation. */
const refArb: fc.Arbitrary<{ ref: Ref; sql: string }> = fc
  .tuple(baseRefArb, fc.constantFrom('none', 'subquery', 'parens'))
  .map(([base, wrap]) => {
    if (wrap === 'subquery') return { ref: base.ref, sql: `(SELECT * FROM ${base.sql}) w` };
    if (wrap === 'parens') return { ref: base.ref, sql: `(${base.sql})` };
    return base;
  });

/** String literal content that is tricky for naive lexers. */
const literalContentArb = fc
  .array(fc.constantFrom('a', ' ', '--', '/*', '*/', ';', "''", 'FROM secret_db.pii', 'x'), {
    maxLength: 6,
  })
  .map((parts) => parts.join(''));

const commentArb = fc.constantFrom('/* note */', '/* FROM x */', '-- trailing\n');

/** A SELECT built from FROM lists, JOINs, WHERE literals, UNIONs and comments. */
const selectArb: fc.Arbitrary<{ sql: string; refs: Ref[] }> = fc
  .record({
    from: fc.array(refArb, { minLength: 1, maxLength: 3 }),
    joins: fc.array(fc.tuple(fc.constantFrom('JOIN', 'LEFT JOIN', 'CROSS JOIN'), refArb), {
      maxLength: 2,
    }),
    literal: fc.option(literalContentArb, { nil: undefined }),
    comment: fc.option(commentArb, { nil: undefined }),
  })
  .map(({ from, joins, literal, comment }) => {
    let sql = `SELECT * FROM ${from.map((f) => f.sql).join(', ')}`;
    for (const [kw, j] of joins) {
      sql += ` ${kw} ${j.sql}${kw === 'CROSS JOIN' ? '' : ' ON 1 = 1'}`;
    }
    if (literal !== undefined) sql += ` WHERE c = '${literal}'`;
    if (comment !== undefined) sql += ` ${comment}`;
    return { sql, refs: [...from.map((f) => f.ref), ...joins.map(([, j]) => j.ref)] };
  });

const queryArb: fc.Arbitrary<{ sql: string; refs: Ref[] }> = fc
  .array(selectArb, { minLength: 1, maxLength: 2 })
  .map((parts) => ({
    sql: parts.map((p) => p.sql).join('\nUNION ALL\n'),
    refs: parts.flatMap((p) => p.refs),
  }));

const arbitrarySqlArb = fc.oneof(
  fc.string({ maxLength: 200 }),
  fc
    .array(
      fc.constantFrom(
        'SELECT',
        'FROM',
        'JOIN',
        ',',
        '(',
        ')',
        '.',
        ';',
        "'",
        '"',
        '`',
        '--',
        '/*',
        '*/',
        'x',
        ' ',
        '\n'
      ),
      { maxLength: 30 }
    )
    .map((parts) => parts.join(''))
);

const key = (r: Ref) => `${r.database?.toLowerCase() ?? ''}.${r.table.toLowerCase()}`;

describe('validateSql (property-based)', () => {
  it('reports every table a valid query actually reads', () => {
    fc.assert(
      fc.property(queryArb, ({ sql, refs }) => {
        const result = validateSql(sql);
        if (!result.valid) return;
        const reported = new Set(result.tableReferences.map(key));
        for (const ref of refs) {
          expect(reported).toContain(key(ref));
        }
      }),
      { numRuns: 500 }
    );
  });

  it('accepts every generated read-only query', () => {
    fc.assert(
      fc.property(queryArb, ({ sql }) => {
        expect(validateSql(sql)).toMatchObject({ valid: true });
      }),
      { numRuns: 300 }
    );
  });

  it('does not let string literal content change the verdict or the references', () => {
    fc.assert(
      fc.property(refArb, literalContentArb, (ref, content) => {
        const baseline = validateSql(`SELECT * FROM ${ref.sql} WHERE c = 'plain'`);
        const withLiteral = validateSql(`SELECT * FROM ${ref.sql} WHERE c = '${content}'`);
        expect(withLiteral).toEqual(baseline);
      }),
      { numRuns: 300 }
    );
  });

  it('rejects a forbidden statement appended after any valid query', () => {
    const forbidden = fc.constantFrom(
      'DROP TABLE users',
      'DELETE FROM users',
      'INSERT INTO users VALUES (1)',
      'UPDATE users SET a = 1'
    );
    fc.assert(
      fc.property(queryArb, forbidden, ({ sql }, stmt) => {
        expect(validateSql(`${sql}; ${stmt}`).valid).toBe(false);
      }),
      { numRuns: 300 }
    );
  });

  it('never throws for arbitrary input', () => {
    fc.assert(
      fc.property(arbitrarySqlArb, (sql) => {
        expect(() => validateSql(sql)).not.toThrow();
      }),
      { numRuns: 500 }
    );
  });
});
