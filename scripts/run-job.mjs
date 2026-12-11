// Runs one of the admin jobs (daily-post / generate-seo / refresh-analytics)
// directly inside GitHub Actions — no Render, no running web server.
//
// It reuses the exact same handler code that the Next.js API routes use
// (pages/api/admin/*.js), so behavior stays identical to what the dashboard
// and the old Render-based workflows did. The handler is just called with a
// small fake req/res instead of an HTTP request.
//
// Usage (run through tsx so the extensionless ESM imports in lib/ resolve):
//   npx tsx scripts/run-job.mjs daily-post
//   npx tsx scripts/run-job.mjs generate-seo '{"count":10}'
//   npx tsx scripts/run-job.mjs refresh-analytics

import { randomBytes } from 'node:crypto';

const JOBS = {
  // strict: a single failed line marks the whole run red.
  // Non-strict jobs only go red on a fatal error — a single video failing
  // (e.g. a temporary Gemini "503 high demand") is simply retried on the next
  // daily run, so it shouldn't show up as a failed run.
  'daily-post': { file: '../pages/api/admin/daily-post.js', body: { mode: 'schedule' }, needs: [], strict: true },
  'generate-seo': { file: '../pages/api/admin/generate-seo.js', body: { count: 10 }, needs: ['GEMINI_API_KEY'], strict: false },
  'refresh-analytics': { file: '../pages/api/admin/refresh-analytics.js', body: {}, needs: [], strict: false },
};

const [jobName, bodyArg] = process.argv.slice(2);
const job = JOBS[jobName];
if (!job) {
  console.error(`Unknown job "${jobName}". Use one of: ${Object.keys(JOBS).join(', ')}`);
  process.exit(2);
}

const required = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', ...job.needs];
const missing = required.filter((k) => !process.env[k] || !String(process.env[k]).trim());
if (missing.length) {
  console.error(`Missing required secret(s)/env var(s): ${missing.join(', ')}`);
  console.error('Add them in GitHub: Settings -> Secrets and variables -> Actions.');
  process.exit(2);
}

// The handlers check an x-admin-secret header. Here the "request" is made by
// this very process, so we generate a throwaway secret just for this run —
// nothing sensitive needs to be stored in GitHub for it.
const internalSecret = randomBytes(24).toString('hex');
process.env.ADMIN_SECRET = internalSecret;

let body = job.body;
if (bodyArg) {
  try { body = JSON.parse(bodyArg); } catch { console.error('Second argument must be valid JSON.'); process.exit(2); }
}

const mod = await import(new URL(job.file, import.meta.url).href);
let handler = mod.default;
if (handler && typeof handler !== 'function' && typeof handler.default === 'function') handler = handler.default;
if (typeof handler !== 'function') {
  console.error(`Could not find a handler function in ${job.file}`);
  process.exit(2);
}

let statusCode = 200;
let payload;
const req = { method: 'POST', headers: { 'x-admin-secret': internalSecret }, body, query: {} };
const res = {
  status(code) { statusCode = code; return res; },
  json(data) { payload = data; return res; },
  setHeader() { return res; },
  end() { return res; },
};

console.log(`=== ${jobName} started ${new Date().toISOString()} ===`);
try {
  await handler(req, res);
} catch (err) {
  console.error(`Unhandled error: ${err?.stack || err}`);
  process.exit(1);
}

const log = Array.isArray(payload?.log) ? payload.log : [];
for (const line of log) console.log(line);
if (payload?.error) console.error(`Error: ${payload.error}`);
console.log(`=== ${jobName} finished (HTTP-equivalent status ${statusCode}) ===`);

// Fail the Actions run (red X + GitHub's failure email) on real problems,
// so a broken run never goes unnoticed.
const isFatal = (l) => typeof l === 'string' && l.startsWith('Fatal error');
const isItemFailure = (l) => typeof l === 'string' && l.startsWith('✗');
const failed = statusCode !== 200 || log.some(isFatal) || (job.strict && log.some(isItemFailure));
if (!failed && log.some(isItemFailure)) {
  console.log('Note: some items failed but will be retried on the next run. Run is not marked as failed.');
}
// Always exit explicitly. Open network connections (e.g. the database client's
// websocket) can otherwise keep the process alive after the job is done, which
// makes the GitHub run look "stuck" for hours even though the work has finished.
process.exit(failed ? 1 : 0);
