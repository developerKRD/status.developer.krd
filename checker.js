const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const Database = require('better-sqlite3');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const DB_PATH = path.join(__dirname, 'data', 'status.db');

// Load config
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

// Ensure data directory exists
if (!fs.existsSync(path.join(__dirname, 'data'))) {
  fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
}

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

// Ensure tables exist
db.exec(`
  CREATE TABLE IF NOT EXISTS checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    service_name TEXT NOT NULL,
    service_url TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('up', 'down', 'degraded')),
    response_time INTEGER,
    status_code INTEGER,
    error_message TEXT,
    checked_at DATETIME DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_checks_service ON checks(service_name, checked_at);
  CREATE INDEX IF NOT EXISTS idx_checks_date ON checks(checked_at);
`);

function checkService(service) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const url = new URL(service.url);
    const mod = url.protocol === 'https:' ? https : http;

    const req = mod.get(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        timeout: config.settings.timeout_seconds * 1000,
        headers: {
          'User-Agent': 'developer.krd-status-checker/1.0',
        },
        rejectUnauthorized: true,
      },
      (res) => {
        const responseTime = Date.now() - startTime;
        const statusCode = res.statusCode;

        let status = 'up';
        if (statusCode !== service.expected_status) {
          status = statusCode >= 500 ? 'down' : 'degraded';
        } else if (responseTime > 5000) {
          status = 'degraded';
        }

        // Consume response data to free up memory
        res.resume();

        resolve({
          service_name: service.name,
          service_url: service.url,
          status,
          response_time: responseTime,
          status_code: statusCode,
          error_message: null,
        });
      }
    );

    req.on('error', (err) => {
      const responseTime = Date.now() - startTime;
      resolve({
        service_name: service.name,
        service_url: service.url,
        status: 'down',
        response_time: responseTime,
        status_code: null,
        error_message: err.message,
      });
    });

    req.on('timeout', () => {
      req.destroy();
      const responseTime = Date.now() - startTime;
      resolve({
        service_name: service.name,
        service_url: service.url,
        status: 'down',
        response_time: responseTime,
        status_code: null,
        error_message: 'Request timed out',
      });
    });
  });
}

async function runChecks() {
  console.log(`[${new Date().toISOString()}] Running status checks for ${config.services.length} services...`);

  const insert = db.prepare(`
    INSERT INTO checks (service_name, service_url, status, response_time, status_code, error_message, checked_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
  `);

  const results = await Promise.all(config.services.map((s) => checkService(s)));

  const insertMany = db.transaction((checks) => {
    for (const check of checks) {
      insert.run(
        check.service_name,
        check.service_url,
        check.status,
        check.response_time,
        check.status_code,
        check.error_message
      );
      const icon = check.status === 'up' ? '✓' : check.status === 'degraded' ? '⚠' : '✗';
      console.log(`  ${icon} ${check.service_name}: ${check.status} (${check.response_time}ms)`);
    }
  });

  insertMany(results);

  // Purge old records beyond history_days
  const purge = db.prepare(`
    DELETE FROM checks WHERE checked_at < datetime('now', ?)
  `);
  purge.run(`-${config.settings.history_days} days`);

  // Delete records for services no longer in config
  const activeNames = config.services.map((s) => s.name);
  const placeholders = activeNames.map(() => '?').join(',');
  db.prepare(`DELETE FROM checks WHERE service_name NOT IN (${placeholders})`).run(...activeNames);
  db.prepare(`DELETE FROM incidents WHERE service_name NOT IN (${placeholders})`).run(...activeNames);

  console.log(`[${new Date().toISOString()}] Checks complete. Old records purged.`);
}

runChecks()
  .then(() => {
    db.close();
    process.exit(0);
  })
  .catch((err) => {
    console.error('Error running checks:', err);
    db.close();
    process.exit(1);
  });
