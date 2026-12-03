import pg from 'pg';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PROBLEMS from './problems.seed.js';

const { Pool } = pg;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config();
dotenv.config({ path: path.join(__dirname, '../.env') });

function shouldUseSsl(connectionString) {
  if (process.env.DB_SSL === 'true') return true;
  if (process.env.DB_SSL === 'false') return false;
  if (!connectionString) return false;
  return /supabase|sslmode=require/i.test(connectionString);
}

function buildPoolConfig() {
  const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.SUPABASE_DB_URL;
  const base = {
    max: 10,
    connectionTimeoutMillis: 15000,
    idleTimeoutMillis: 30000,
  };

  if (connectionString) {
    return {
      ...base,
      connectionString,
      ssl: shouldUseSsl(connectionString) ? { rejectUnauthorized: false } : undefined,
    };
  }

  return {
    ...base,
    host: process.env.PGHOST || process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.PGPORT || process.env.DB_PORT || 5432),
    user: process.env.PGUSER || process.env.DB_USER || 'postgres',
    password: process.env.PGPASSWORD ?? process.env.DB_PASSWORD ?? '',
    database: process.env.PGDATABASE || process.env.DB_NAME || 'postgres',
    ssl: shouldUseSsl() ? { rejectUnauthorized: false } : undefined,
  };
}

function convertPlaceholders(sql) {
  let index = 0;
  return String(sql).replace(/\?/g, () => `$${++index}`);
}

function normalizeError(err) {
  if (!err || typeof err !== 'object') return err;
  if (err.code === '23505' && !err.code_mysql) err.code_mysql = 'ER_DUP_ENTRY';
  // Preserve mysql-style checks used in codebase
  if (err.code_mysql === 'ER_DUP_ENTRY') err.code = 'ER_DUP_ENTRY';
  if (err.code === '23505') err.code = 'ER_DUP_ENTRY';
  return err;
}

const rawPool = new Pool(buildPoolConfig());

function isInsertWithoutReturning(sql) {
  return /^\s*insert\s+/i.test(sql) && !/\breturning\b/i.test(sql);
}

async function queryCompat(sql, params = []) {
  const text = convertPlaceholders(sql);
  const values = Array.isArray(params) ? params : [params];
  try {
    let finalText = text;
    if (isInsertWithoutReturning(finalText)) {
      finalText = `${finalText} RETURNING id`;
    }
    const res = await rawPool.query(finalText, values);
    const rows = res.rows || [];
    // mysql2 returns [rows, fields]; code destructures [rows] or [result]
    // For INSERT, code expects result.insertId
    if (/^\s*insert\s+/i.test(text)) {
      const insertId = rows[0]?.id;
      const result = {
        insertId,
        rows,
        rowCount: res.rowCount,
        affectedRows: res.rowCount,
      };
      return [result, res.fields];
    }
    // For UPDATE/DELETE, code sometimes checks affectedRows; return rows but also attach
    if (/^\s*(update|delete)\s+/i.test(text)) {
      rows.affectedRows = res.rowCount;
      rows.rowCount = res.rowCount;
      return [rows, res.fields];
    }
    return [rows, res.fields];
  } catch (err) {
    throw normalizeError(err);
  }
}

export const pool = {
  query: (sql, params) => queryCompat(sql, params),
  execute: (sql, params) => queryCompat(sql, params),
  connect: () => rawPool.connect(),
  end: () => rawPool.end(),
  _raw: rawPool,
};

async function columnExists(table, column) {
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ? AND column_name = ? LIMIT 1`,
    [table, column]
  );
  return rows.length > 0;
}

export async function initDatabase() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        username VARCHAR(40) NOT NULL UNIQUE,
        email VARCHAR(150) NOT NULL UNIQUE,
        password_hash VARCHAR(255) NOT NULL,
        is_admin BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS problems (
        id SERIAL PRIMARY KEY,
        slug VARCHAR(100) NOT NULL UNIQUE,
        title VARCHAR(180) NOT NULL,
        difficulty VARCHAR(20) NOT NULL CHECK (difficulty IN ('Easy','Medium','Hard')),
        tags VARCHAR(255) NOT NULL,
        description TEXT NOT NULL,
        input_format TEXT,
        output_format TEXT,
        example_input TEXT,
        example_output TEXT,
        solved_count INTEGER DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    console.log('[Database] Seeding default problems...');
    for (const p of PROBLEMS) {
      await pool.execute(
        `INSERT INTO problems (slug, title, difficulty, tags, description, input_format, output_format, example_input, example_output, solved_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (slug) DO UPDATE SET
           title = EXCLUDED.title,
           difficulty = EXCLUDED.difficulty,
           tags = EXCLUDED.tags,
           description = EXCLUDED.description,
           input_format = EXCLUDED.input_format,
           output_format = EXCLUDED.output_format,
           example_input = EXCLUDED.example_input,
           example_output = EXCLUDED.example_output,
           solved_count = EXCLUDED.solved_count`,
        [p.slug, p.title, p.difficulty, p.tags, p.description, p.input_format || '', p.output_format || '', p.example_input || '', p.example_output || '', Number(p.solved_count || 0)]
      );
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS test_cases (
        id SERIAL PRIMARY KEY,
        problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
        input_data TEXT NOT NULL,
        expected_output TEXT NOT NULL,
        is_sample BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    if (!(await columnExists('test_cases', 'is_sample'))) {
      await pool.query('ALTER TABLE test_cases ADD COLUMN is_sample BOOLEAN DEFAULT FALSE');
    }

    const [problems] = await pool.query('SELECT id, slug FROM problems');
    const problemBySlug = new Map(problems.map((p) => [p.slug, p.id]));
    const seededProblemIds = [];
    for (const p of PROBLEMS) {
      const problemId = problemBySlug.get(p.slug);
      if (!problemId) continue;
      seededProblemIds.push(problemId);
    }
    if (seededProblemIds.length) {
      const placeholders = seededProblemIds.map(() => '?').join(',');
      await pool.execute(`DELETE FROM test_cases WHERE problem_id IN (${placeholders})`, seededProblemIds);
      for (const p of PROBLEMS) {
        const problemId = problemBySlug.get(p.slug);
        if (!problemId) continue;
        for (const tc of (p.test_cases || [])) {
          await pool.execute(
            'INSERT INTO test_cases (problem_id, input_data, expected_output, is_sample) VALUES (?, ?, ?, ?)',
            [problemId, tc.input_data, tc.expected_output, Boolean(tc.is_sample)]
          );
        }
      }
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS contests (
        id SERIAL PRIMARY KEY,
        title VARCHAR(180) NOT NULL,
        starts_at TIMESTAMPTZ NOT NULL,
        duration_minutes INTEGER NOT NULL,
        status VARCHAR(20) DEFAULT 'Upcoming' CHECK (status IN ('Upcoming','Live','Finished'))
      )
    `);

    if (!(await columnExists('users', 'is_admin'))) {
      await pool.query('ALTER TABLE users ADD COLUMN is_admin BOOLEAN DEFAULT FALSE');
    }

    const [contestCountRows] = await pool.query('SELECT COUNT(*)::int AS count FROM contests');
    const contestCount = Number(contestCountRows[0]?.count || 0);
    if (contestCount === 0) {
      await pool.query(`
        INSERT INTO contests (id, title, starts_at, duration_minutes, status) VALUES
        (1, 'Weekly Challenge #1', NOW() + INTERVAL '2 days', 120, 'Upcoming'),
        (2, 'Algorithms Sprint 2026', NOW() - INTERVAL '1 hour', 90, 'Live'),
        (3, 'Beginner Byte Battle', NOW() - INTERVAL '5 days', 60, 'Finished')
        ON CONFLICT (id) DO NOTHING
      `);
      await pool.query(`SELECT setval(pg_get_serial_sequence('contests','id'), GREATEST((SELECT MAX(id) FROM contests), 1))`);
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS submissions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
        contest_id INTEGER NULL,
        language VARCHAR(30) NOT NULL,
        source_code TEXT NOT NULL,
        status VARCHAR(20) DEFAULT 'queued' CHECK (status IN ('queued','processing','completed','failed')),
        verdict VARCHAR(30) NOT NULL DEFAULT 'Queued',
        runtime_ms INTEGER NULL,
        memory_mb INTEGER NULL,
        passed_test_cases INTEGER DEFAULT 0,
        total_test_cases INTEGER DEFAULT 0,
        error_detail TEXT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    if (!(await columnExists('submissions', 'memory_mb'))) {
      await pool.query('ALTER TABLE submissions ADD COLUMN memory_mb INTEGER NULL');
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS contest_problems (
        id SERIAL PRIMARY KEY,
        contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
        problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
        letter_order VARCHAR(4) NOT NULL DEFAULT 'A',
        points INTEGER NOT NULL DEFAULT 100,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (contest_id, problem_id)
      )
    `);

    const [existingCPRows] = await pool.query('SELECT COUNT(*)::int AS count FROM contest_problems');
    if (Number(existingCPRows[0]?.count || 0) === 0) {
      await pool.query(`
        INSERT INTO contest_problems (contest_id, problem_id, letter_order, points) VALUES
        (1, 1, 'A', 100),
        (1, 2, 'B', 200),
        (1, 3, 'C', 300),
        (2, 2, 'A', 100),
        (2, 4, 'B', 300)
        ON CONFLICT DO NOTHING
      `).catch(() => {});
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS contest_registrations (
        id SERIAL PRIMARY KEY,
        contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        registered_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (contest_id, user_id)
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS discussions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category VARCHAR(50) NOT NULL DEFAULT 'Solutions',
        title VARCHAR(255) NOT NULL,
        content TEXT NOT NULL,
        likes INTEGER DEFAULT 0,
        replies_count INTEGER DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    const [existingUsers] = await pool.query('SELECT COUNT(*)::int AS count FROM users');
    if (Number(existingUsers[0]?.count || 0) === 0) {
      await pool.query(`
        INSERT INTO users (name, username, email, password_hash, is_admin) VALUES
        ('CodeTest Admin', 'admin', 'admin@CodeTest.dev', '$2a$10$wO082w1v2gUf7UomJk582OB2B1B6F64gK.aP9mR5O3C/e0fFfJgXW', TRUE)
        ON CONFLICT (username) DO NOTHING
      `).catch(() => {});
    }

    const [existingDiscussions] = await pool.query('SELECT COUNT(*)::int AS count FROM discussions');
    if (Number(existingDiscussions[0]?.count || 0) === 0) {
      const [users] = await pool.query('SELECT id FROM users ORDER BY id ASC LIMIT 1');
      if (users.length > 0) {
        const authorId = users[0].id;
        await pool.query(`
          INSERT INTO discussions (user_id, category, title, content, likes, replies_count) VALUES
          (?, 'Solutions', 'Optimal O(n) Hash Map approach for Two Sum in Python & C++', 'Instead of using two nested loops which takes O(n^2), we can use a hash map to store complements in a single pass.', 87, 12),
          (?, 'Help', 'Why did my sliding window solution exceed the 3-second time limit on test case 4?', 'Make sure you are incrementing the left pointer and deleting characters from the set properly to avoid infinite while loops.', 24, 5),
          (?, 'Contests', 'Weekly Challenge #1 Discussion & Editorial thread', 'Great contest everyone! For problem C (Merge Intervals), remember to sort intervals by start time first.', 115, 28),
          (?, 'Algorithms', 'Interval scheduling and greedy sorting patterns cheatsheet', 'Key greedy patterns: 1. Earliest finish time first. 2. Min-heap for active concurrent events. 3. Sweep line algorithm.', 64, 8)
        `, [authorId, authorId, authorId, authorId]).catch(() => {});
      }
    }

    console.log('[Database] Auto-migration & seed completed successfully.');
  } catch (error) {
    console.warn('[Database] Auto-migration notice:', error.message);
  }
}
