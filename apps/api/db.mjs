import pg from 'pg';

export function pool(url, max = 6) {
  const instance = new pg.Pool({ connectionString: url, max, connectionTimeoutMillis: 2500 });
  instance.on('error', () => console.error('database_idle_connection_error'));
  return instance;
}

export async function transaction(db, work, readOnly = false) {
  const client = await db.connect();
  let unusable = false;
  try {
    await client.query(readOnly ? 'BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY' : 'BEGIN ISOLATION LEVEL READ COMMITTED');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { unusable = true; }
    throw error;
  } finally {
    client.release(unusable);
  }
}
