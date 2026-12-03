import { validateSql } from './sql-validator.js';

describe('validateSql', () => {
  describe('valid queries', () => {
    it('should accept a simple SELECT query', () => {
      const result = validateSql('SELECT * FROM users');
      expect(result.valid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should accept SELECT with WHERE clause', () => {
      const result = validateSql("SELECT id, name FROM users WHERE status = 'active'");
      expect(result.valid).toBe(true);
    });

    it('should accept SELECT with JOIN', () => {
      const result = validateSql(
        'SELECT u.name, o.total FROM users u JOIN orders o ON u.id = o.user_id'
      );
      expect(result.valid).toBe(true);
    });

    it('should accept SELECT with database-qualified table', () => {
      const result = validateSql('SELECT * FROM mydb.users');
      expect(result.valid).toBe(true);
    });

    it('should accept WITH (CTE) queries', () => {
      const result = validateSql(
        'WITH active_users AS (SELECT * FROM users WHERE active = true) SELECT * FROM active_users'
      );
      expect(result.valid).toBe(true);
    });

    it('should accept SHOW queries', () => {
      const result = validateSql('SHOW TABLES');
      expect(result.valid).toBe(true);
    });

    it('should accept DESCRIBE queries', () => {
      const result = validateSql('DESCRIBE users');
      expect(result.valid).toBe(true);
    });

    it('should accept EXPLAIN queries', () => {
      const result = validateSql('EXPLAIN SELECT * FROM users');
      expect(result.valid).toBe(true);
    });

    it('should accept queries with trailing semicolon', () => {
      const result = validateSql('SELECT * FROM users;');
      expect(result.valid).toBe(true);
    });

    it('should accept queries with comments', () => {
      const result = validateSql('-- This is a comment\nSELECT * FROM users');
      expect(result.valid).toBe(true);
    });

    it('should accept queries with block comments', () => {
      const result = validateSql('/* comment */ SELECT * FROM users');
      expect(result.valid).toBe(true);
    });

    it('should accept lowercase SELECT', () => {
      const result = validateSql('select * from users');
      expect(result.valid).toBe(true);
    });
  });

  describe('invalid queries', () => {
    it('should reject empty query', () => {
      const result = validateSql('');
      expect(result.valid).toBe(false);
      expect(result.error).toContain('empty');
    });

    it('should reject whitespace-only query', () => {
      const result = validateSql('   ');
      expect(result.valid).toBe(false);
    });

    it('should reject INSERT statements', () => {
      const result = validateSql("INSERT INTO users VALUES (1, 'test')");
      expect(result.valid).toBe(false);
      expect(result.error).toContain('INSERT');
    });

    it('should reject UPDATE statements', () => {
      const result = validateSql("UPDATE users SET name = 'test' WHERE id = 1");
      expect(result.valid).toBe(false);
    });

    it('should reject DELETE statements', () => {
      const result = validateSql('DELETE FROM users WHERE id = 1');
      expect(result.valid).toBe(false);
    });

    it('should reject DROP statements', () => {
      const result = validateSql('DROP TABLE users');
      expect(result.valid).toBe(false);
      expect(result.error).toContain('DROP');
    });

    it('should reject CREATE statements', () => {
      const result = validateSql('CREATE TABLE users (id INT, name STRING)');
      expect(result.valid).toBe(false);
    });

    it('should reject ALTER statements', () => {
      const result = validateSql('ALTER TABLE users ADD COLUMN email STRING');
      expect(result.valid).toBe(false);
    });

    it('should reject TRUNCATE statements', () => {
      const result = validateSql('TRUNCATE TABLE users');
      expect(result.valid).toBe(false);
    });

    it('should reject multiple statements', () => {
      const result = validateSql('SELECT * FROM users; SELECT * FROM orders');
      expect(result.valid).toBe(false);
      expect(result.error).toContain('Multiple');
    });

    it('should reject SELECT with embedded DROP via semicolon injection', () => {
      const result = validateSql('SELECT * FROM users; DROP TABLE users');
      expect(result.valid).toBe(false);
    });
  });

  describe('table reference extraction', () => {
    it('should extract simple table reference', () => {
      const result = validateSql('SELECT * FROM users');
      expect(result.valid).toBe(true);
      expect(result.tableReferences).toEqual([{ table: 'users' }]);
    });

    it('should extract database-qualified table reference', () => {
      const result = validateSql('SELECT * FROM mydb.users');
      expect(result.valid).toBe(true);
      expect(result.tableReferences).toEqual([{ database: 'mydb', table: 'users' }]);
    });

    it('should extract multiple table references from JOIN', () => {
      const result = validateSql('SELECT * FROM users u JOIN orders o ON u.id = o.user_id');
      expect(result.valid).toBe(true);
      expect(result.tableReferences).toHaveLength(2);
      expect(result.tableReferences).toContainEqual({ table: 'users' });
      expect(result.tableReferences).toContainEqual({ table: 'orders' });
    });

    it('should deduplicate table references', () => {
      const result = validateSql('SELECT * FROM users u1 JOIN users u2 ON u1.id = u2.manager_id');
      expect(result.valid).toBe(true);
      // Should only have one 'users' reference
      const usersRefs = result.tableReferences.filter((r) => r.table === 'users');
      expect(usersRefs).toHaveLength(1);
    });

    it('should extract from LEFT JOIN', () => {
      const result = validateSql(
        'SELECT * FROM users LEFT JOIN orders ON users.id = orders.user_id'
      );
      expect(result.valid).toBe(true);
      expect(result.tableReferences).toHaveLength(2);
    });
  });
});

describe('validateSql regressions found by property-based tests', () => {
  const refsOf = (sql: string) => {
    const result = validateSql(sql);
    expect(result.valid).toBe(true);
    return result.tableReferences;
  };

  it('extracts a JOIN target when the preceding table has no alias', () => {
    expect(refsOf('SELECT * FROM users JOIN secret_db.pii ON 1 = 1')).toContainEqual({
      database: 'secret_db',
      table: 'pii',
    });
  });

  it('extracts every table of a comma-separated FROM list', () => {
    expect(refsOf('SELECT * FROM users u, secret_db.pii AS p, orders')).toEqual([
      { table: 'users' },
      { database: 'secret_db', table: 'pii' },
      { table: 'orders' },
    ]);
  });

  it('extracts double-quoted identifiers', () => {
    expect(refsOf('SELECT * FROM "secret_db"."pii"')).toEqual([
      { database: 'secret_db', table: 'pii' },
    ]);
  });

  it.each([
    "SELECT * FROM users WHERE c = '--' UNION SELECT * FROM secret_db.pii",
    "SELECT '/*' AS a FROM secret_db.pii WHERE b = '*/'",
  ])('does not treat comment markers inside string literals as comments: %s', (sql) => {
    expect(refsOf(sql)).toContainEqual({ database: 'secret_db', table: 'pii' });
  });

  it('rejects a second statement hidden behind a literal comment marker', () => {
    expect(validateSql("SELECT * FROM users WHERE c = '--'; DROP TABLE users").valid).toBe(false);
  });

  it('extracts the DESCRIBE target', () => {
    expect(refsOf('DESCRIBE FORMATTED secret_db.pii')).toEqual([
      { database: 'secret_db', table: 'pii' },
    ]);
  });

  it('treats EXTENDED / FORMATTED as table names outside DESCRIBE', () => {
    expect(refsOf('SELECT * FROM formatted WHERE x = 1')).toEqual([{ table: 'formatted' }]);
  });

  it('rejects tables in a non-default catalog', () => {
    expect(validateSql('SELECT * FROM other_catalog.secret_db.pii').valid).toBe(false);
    expect(refsOf('SELECT * FROM AwsDataCatalog.secret_db.pii')).toEqual([
      { database: 'secret_db', table: 'pii' },
    ]);
  });

  it('extracts relations inside subqueries and parenthesized joins', () => {
    expect(
      refsOf('SELECT * FROM (users JOIN (SELECT * FROM secret_db.pii) p ON 1 = 1), orders')
    ).toEqual([{ table: 'users' }, { database: 'secret_db', table: 'pii' }, { table: 'orders' }]);
  });

  it('does not report table functions or FROM inside EXTRACT as tables', () => {
    expect(
      refsOf('SELECT EXTRACT(YEAR FROM ts) FROM users CROSS JOIN UNNEST(tags) AS t(tag)')
    ).toEqual([{ table: 'users' }]);
  });

  it('accepts semicolons and keywords that only appear inside literals or quoted identifiers', () => {
    expect(validateSql('SELECT \'a;b\' AS "update" FROM users').valid).toBe(true);
  });

  it.each(['-- only a comment', '/* only a comment */', ';'])(
    'rejects an input without a statement instead of throwing: %s',
    (sql) => {
      expect(validateSql(sql)).toMatchObject({ valid: false });
    }
  );

  it.each(["SELECT 'unterminated", 'SELECT * FROM "users', 'SELECT 1 /* open'])(
    'rejects unterminated tokens: %s',
    (sql) => {
      expect(validateSql(sql).valid).toBe(false);
    }
  );
});
