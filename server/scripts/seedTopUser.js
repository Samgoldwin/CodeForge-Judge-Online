import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config();

const { Pool } = pg;

const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.SUPABASE_DB_URL;
const useSsl = process.env.DB_SSL === 'true' || /supabase|sslmode=require/i.test(connectionString || '');

const pool = new Pool(connectionString ? {
  connectionString,
  ssl: useSsl ? { rejectUnauthorized: false } : undefined,
} : {
  host: process.env.PGHOST || process.env.DB_HOST,
  port: Number(process.env.PGPORT || process.env.DB_PORT || 5432),
  user: process.env.PGUSER || process.env.DB_USER,
  password: process.env.PGPASSWORD ?? process.env.DB_PASSWORD,
  database: process.env.PGDATABASE || process.env.DB_NAME,
  ssl: useSsl ? { rejectUnauthorized: false } : undefined,
});

async function insertSubmission({
  userId,
  problemId,
  contestId = null,
  language,
  sourceCode,
  verdict = 'Accepted',
  runtimeMs = 42,
  memoryMb = 32,
  passedTestCases = 3,
  totalTestCases = 3
}) {
  try {
    const { rows } = await pool.query(
      `INSERT INTO submissions
        (user_id, problem_id, contest_id, language, source_code, status, verdict, runtime_ms, memory_mb, passed_test_cases, total_test_cases)
       VALUES ($1, $2, $3, $4, $5, 'completed', $6, $7, $8, $9, $10)
       RETURNING id`,
      [userId, problemId, contestId, language, sourceCode, verdict, runtimeMs, memoryMb, passedTestCases, totalTestCases]
    );
    return rows[0].id;
  } catch (err) {
    // legacy schema fallback
    const { rows } = await pool.query(
      `INSERT INTO submissions (user_id, problem_id, language, source_code, verdict, runtime_ms)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [userId, problemId, language, sourceCode, verdict, runtimeMs]
    );
    return rows[0].id;
  }
}

async function seedTopUser() {
  try {
    console.log('Connecting to DB...');
    const client = await pool.connect();

    // 1. Get or create the user
    const username = '9739431299@SGW';
    let userRes = await client.query('SELECT id FROM users WHERE username = $1', [username]);
    let userId;

    if (userRes.rows.length === 0) {
      console.log(`User ${username} not found, creating...`);
      const insertUser = await client.query(
        `INSERT INTO users (name, username, email, password_hash)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        ['Top User', username, 'topuser@example.com', '$2a$10$wO082w1v2gUf7UomJk582OB2B1B6F64gK.aP9mR5O3C/e0fFfJgXW']
      );
      userId = insertUser.rows[0].id;
    } else {
      userId = userRes.rows[0].id;
      console.log(`Found user ${username} with ID ${userId}`);
    }

    // 2. Clear existing submissions for a clean leaderboard slate for this user
    console.log(`Clearing existing submissions for user ${userId}...`);
    await client.query('DELETE FROM submissions WHERE user_id = $1', [userId]);

    // 3. Fetch all problems
    const problemsRes = await client.query('SELECT id, title, difficulty, slug FROM problems ORDER BY id ASC');
    const problems = problemsRes.rows;
    console.log(`Found ${problems.length} problems. Seeding accepted submissions...`);

    // 4. Seed 100% accepted submissions
    let count = 0;
    for (const prob of problems) {
      const lang = 'JavaScript';
      const code = `// Solution for ${prob.title}\n// Solved perfectly\nconsole.log("Optimal solution");`;
      await insertSubmission({
        userId,
        problemId: prob.id,
        language: lang,
        sourceCode: code,
        verdict: 'Accepted',
        runtimeMs: Math.floor(Math.random() * 50) + 10,
        memoryMb: 32,
        passedTestCases: 3,
        totalTestCases: 3
      });
      count++;
    }

    console.log(`Successfully seeded ${count} accepted submissions for ${username}!`);
    console.log(`They now have a score of ${count * 100}.`);

    client.release();
  } catch (err) {
    console.error('Error seeding top user:', err);
  } finally {
    await pool.end();
  }
}

seedTopUser();
