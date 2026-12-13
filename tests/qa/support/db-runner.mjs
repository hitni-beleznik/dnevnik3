// QA database helper. It is piped on stdin into a razrednik-app container
// (`node --input-type=module - <base64url JSON>`), the same way tests/fixture.mjs
// reaches the demo database: as the local demo administrator, synthetic data only.
import pg from './apps/api/node_modules/pg/lib/index.js';

const statements = JSON.parse(Buffer.from(process.argv[2],'base64url').toString('utf8'));
const db = new pg.Client({ connectionString:'postgres://postgres:local-demo-admin@pg-primary/postgres' });
await db.connect();
try {
  await db.query('begin');
  const results = [];
  for (const [text,values] of statements) results.push((await db.query(text,values ?? [])).rows);
  await db.query('commit');
  console.log(JSON.stringify(results));
} catch (error) {
  await db.query('rollback').catch(() => {});
  console.log(JSON.stringify({ error:error.message,code:error.code }));
  process.exitCode = 3;
} finally { await db.end(); }
