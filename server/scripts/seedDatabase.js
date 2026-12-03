import { initDatabase, pool } from '../src/db.js';

try {
  await initDatabase();
  const [problems] = await pool.query('SELECT COUNT(*)::int AS count FROM problems');
  const [testCases] = await pool.query('SELECT COUNT(*)::int AS count FROM test_cases');
  const [contests] = await pool.query('SELECT COUNT(*)::int AS count FROM contests');
  console.log('[Seed] Complete', {
    problems: Number(problems[0]?.count || 0),
    testCases: Number(testCases[0]?.count || 0),
    contests: Number(contests[0]?.count || 0),
  });
} catch (err) {
  console.error('[Seed] Failed:', err.message);
  process.exitCode = 1;
} finally {
  await pool.end().catch(() => {});
}
