/**
 * Unified Background Worker v2
 * 
 * Processes both legacy VC enrichment jobs and new smart scraper jobs.
 * 
 * KEY FIXES:
 * - FIX #3: Persistent connection POOL (was creating new connection per operation)
 * - Handles both enrichmentJobs and scrapeJobs tables
 * - Graceful shutdown with job release
 */

import "dotenv/config";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { enrichmentJobs, scrapeJobs, scrapeResults } from "../drizzle/schema";
import { eq, and, or, lt, isNull } from "drizzle-orm";
import { createLogger } from "./logger";
import { extractBatch, type ExtractionSchema, type ExtractionResult } from "./scraper-v2/scrapeEngine";

const log = createLogger("Worker");

const POLL_INTERVAL = 5000;
const HEARTBEAT_INTERVAL = 30000;
const STALE_THRESHOLD = 5 * 60 * 1000;

let isShuttingDown = false;
let heartbeatTimer: NodeJS.Timeout | null = null;
let currentJobId: number | null = null;
let currentJobType: "enrichment" | "scrape" | null = null;

// ========== FIX #3: Connection Pool ==========
// One pool for the entire worker lifetime — no more new connections per operation

let pool: mysql.Pool;
let db: ReturnType<typeof drizzle>;

async function initDb() {
  pool = mysql.createPool({
    uri: process.env.DATABASE_URL!,
    waitForConnections: true,
    connectionLimit: 10,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    idleTimeout: 60000,
  });

  // Test connection
  const conn = await pool.getConnection();
  await conn.ping();
  conn.release();

  db = drizzle(pool);
  log.info("Database pool initialized (connectionLimit: 10)");
}

// ========== Heartbeat ==========

function startHeartbeat(jobId: number, table: typeof enrichmentJobs | typeof scrapeJobs) {
  stopHeartbeat();
  heartbeatTimer = setInterval(async () => {
    if (isShuttingDown) return;
    try {
      await db.update(table)
        .set({ heartbeatAt: new Date() })
        .where(eq(table.id, jobId));
    } catch (err) {
      log.warn(`Heartbeat failed for job ${jobId}:`, err);
    }
  }, HEARTBEAT_INTERVAL);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

// ========== Find & Claim Jobs ==========

async function findAndClaimScrapeJob(): Promise<any | null> {
  // Check for stale scrape jobs
  const staleThreshold = new Date(Date.now() - STALE_THRESHOLD);
  const staleJobs = await db.select().from(scrapeJobs)
    .where(and(
      eq(scrapeJobs.status, "processing"),
      or(lt(scrapeJobs.heartbeatAt!, staleThreshold), isNull(scrapeJobs.heartbeatAt))
    ))
    .limit(1);

  if (staleJobs.length > 0) {
    log.warn(`Recovering stale scrape job ${staleJobs[0].id}`);
    await db.update(scrapeJobs)
      .set({ status: "pending", workerPid: null, heartbeatAt: null })
      .where(eq(scrapeJobs.id, staleJobs[0].id));
  }

  // Find pending scrape job
  const [job] = await db.select().from(scrapeJobs)
    .where(eq(scrapeJobs.status, "pending"))
    .orderBy(scrapeJobs.createdAt)
    .limit(1);

  if (!job) return null;

  // Claim atomically
  await db.update(scrapeJobs)
    .set({
      status: "processing",
      workerPid: process.pid,
      heartbeatAt: new Date(),
      startedAt: job.startedAt || new Date(),
    })
    .where(and(eq(scrapeJobs.id, job.id), eq(scrapeJobs.status, "pending")));

  return job;
}

async function findAndClaimEnrichmentJob(): Promise<any | null> {
  // Check for stale enrichment jobs
  const staleThreshold = new Date(Date.now() - STALE_THRESHOLD);
  const staleJobs = await db.select().from(enrichmentJobs)
    .where(and(
      eq(enrichmentJobs.status, "processing"),
      or(lt(enrichmentJobs.heartbeatAt!, staleThreshold), isNull(enrichmentJobs.heartbeatAt))
    ))
    .limit(1);

  if (staleJobs.length > 0) {
    log.warn(`Recovering stale enrichment job ${staleJobs[0].id}`);
    await db.update(enrichmentJobs)
      .set({ status: "pending", workerPid: null, heartbeatAt: null })
      .where(eq(enrichmentJobs.id, staleJobs[0].id));
  }

  // Find pending enrichment job
  const [job] = await db.select().from(enrichmentJobs)
    .where(eq(enrichmentJobs.status, "pending"))
    .orderBy(enrichmentJobs.createdAt)
    .limit(1);

  if (!job) return null;

  // Claim
  await db.update(enrichmentJobs)
    .set({
      status: "processing",
      workerPid: process.pid,
      heartbeatAt: new Date(),
      startedAt: job.startedAt || new Date(),
    })
    .where(and(eq(enrichmentJobs.id, job.id), eq(enrichmentJobs.status, "pending")));

  return job;
}

// ========== Process Scrape Job ==========

async function processScrapeJob(job: any) {
  currentJobId = job.id;
  currentJobType = "scrape";

  const urls: string[] = JSON.parse(job.urls || "[]");
  const schema: ExtractionSchema = JSON.parse(job.schema || "{}");

  if (!schema.fields || schema.fields.length === 0) {
    log.warn(`Job ${job.id} has no schema fields, skipping`);
    await db.update(scrapeJobs).set({
      status: "failed",
      errorMessage: "No extraction schema defined",
    }).where(eq(scrapeJobs.id, job.id));
    return;
  }

  // Resume: skip already-processed URLs
  const existingResults = await db.select({ url: scrapeResults.url })
    .from(scrapeResults)
    .where(eq(scrapeResults.jobId, job.id));
  const processedUrls = new Set(existingResults.map(r => r.url));
  const remainingUrls = urls.filter(u => !processedUrls.has(u));

  if (remainingUrls.length === 0) {
    log.info(`Job ${job.id}: All URLs already processed`);
    await db.update(scrapeJobs).set({ status: "completed", completedAt: new Date() })
      .where(eq(scrapeJobs.id, job.id));
    return;
  }

  log.info(`Job ${job.id}: Processing ${remainingUrls.length} URLs (${processedUrls.size} already done), ${schema.fields.length} fields`);

  startHeartbeat(job.id, scrapeJobs);

  try {
    await extractBatch(remainingUrls, schema, {
      concurrency: 3,
      onProgress: async (completed, total, currentUrl) => {
        const absoluteProcessed = processedUrls.size + completed;
        await db.update(scrapeJobs).set({
          processedCount: absoluteProcessed,
          currentUrl,
          updatedAt: new Date(),
        }).where(eq(scrapeJobs.id, job.id)).catch(() => {});
      },
      onResult: async (result: ExtractionResult) => {
        // If deep crawl produced per-entity results, write each entity as its own row
        if (result.entities && result.entities.length > 0) {
          for (const entity of result.entities) {
            await db.insert(scrapeResults).values({
              jobId: job.id,
              url: entity.sourceUrl,
              status: "success",
              data: JSON.stringify(entity.data),
              confidence: JSON.stringify(entity.confidence),
              pagesScraped: 1,
              durationMs: 0,
              error: null,
            }).catch(err => log.error(`Failed to write entity result:`, err));
          }
        } else {
          // Normal single-result write
          await db.insert(scrapeResults).values({
            jobId: job.id,
            url: result.url,
            status: result.status,
            data: JSON.stringify(result.data),
            confidence: JSON.stringify(result.confidence),
            pagesScraped: result.pagesScraped,
            durationMs: result.durationMs,
            error: result.error || null,
          }).catch(err => log.error(`Failed to write result for ${result.url}:`, err));
        }
      },
    });

    await db.update(scrapeJobs).set({
      status: "completed",
      processedCount: urls.length,
      completedAt: new Date(),
    }).where(eq(scrapeJobs.id, job.id));

    log.info(`Job ${job.id} completed: ${urls.length} URLs processed`);
  } catch (error) {
    log.error(`Job ${job.id} failed:`, error);
    await db.update(scrapeJobs).set({
      status: "failed",
      errorMessage: error instanceof Error ? error.message : String(error),
    }).where(eq(scrapeJobs.id, job.id));
  } finally {
    stopHeartbeat();
    currentJobId = null;
    currentJobType = null;
  }
}

// ========== Process Enrichment Job (legacy — delegates to existing code) ==========

async function processEnrichmentJobLegacy(job: any) {
  currentJobId = job.id;
  currentJobType = "enrichment";

  startHeartbeat(job.id, enrichmentJobs);

  try {
    // Import the existing processEnrichmentJob function
    const { processEnrichmentJob } = await import("./routers");
    await processEnrichmentJob(job.id);
    log.info(`Enrichment job ${job.id} completed`);
  } catch (error) {
    log.error(`Enrichment job ${job.id} failed:`, error);
    await db.update(enrichmentJobs).set({
      status: "failed",
      errorMessage: error instanceof Error ? error.message : String(error),
      completedAt: new Date(),
    }).where(eq(enrichmentJobs.id, job.id));
  } finally {
    stopHeartbeat();
    currentJobId = null;
    currentJobType = null;
  }
}

// ========== Main Loop ==========

async function workerLoop() {
  await initDb();

  log.info(`Worker started (PID: ${process.pid})`);
  log.info(`Poll: ${POLL_INTERVAL}ms | Heartbeat: ${HEARTBEAT_INTERVAL}ms | Stale: ${STALE_THRESHOLD}ms`);

  while (!isShuttingDown) {
    try {
      // Priority: scrape jobs first (newer feature), then enrichment
      const scrapeJob = await findAndClaimScrapeJob();
      if (scrapeJob) {
        await processScrapeJob(scrapeJob);
        continue; // Immediately check for more
      }

      const enrichJob = await findAndClaimEnrichmentJob();
      if (enrichJob) {
        await processEnrichmentJobLegacy(enrichJob);
        continue;
      }

      // No jobs — wait
      await new Promise(r => setTimeout(r, POLL_INTERVAL));
    } catch (error) {
      log.error("Worker loop error:", error);
      await new Promise(r => setTimeout(r, POLL_INTERVAL));
    }
  }

  log.info("Shutting down...");
}

// ========== Graceful Shutdown ==========

async function shutdown(signal: string) {
  log.info(`Received ${signal}`);
  isShuttingDown = true;
  stopHeartbeat();

  if (currentJobId && currentJobType) {
    log.info(`Releasing ${currentJobType} job ${currentJobId}`);
    const table = currentJobType === "scrape" ? scrapeJobs : enrichmentJobs;
    await db.update(table)
      .set({ status: "pending", workerPid: null, heartbeatAt: null })
      .where(eq(table.id, currentJobId))
      .catch(() => {});
  }

  await pool.end().catch(() => {});
  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

workerLoop().catch(err => {
  log.error("Fatal:", err);
  process.exit(1);
});
