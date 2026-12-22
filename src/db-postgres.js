const { Pool } = require('pg');

const connectionString = process.env.NEON_DATABASE_URL || process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('NEON_DATABASE_URL (ou DATABASE_URL) doit etre defini pour utiliser PostgreSQL.');
}

const pool = new Pool({
  connectionString,
  max: Number(process.env.PG_POOL_MAX || 5),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  ssl: connectionString.includes('localhost') ? false : { rejectUnauthorized: false },
});

pool.on('error', (error) => {
  console.error('[hevea-app] Erreur inattendue du pool PostgreSQL :', error.message);
});

module.exports = pool;
