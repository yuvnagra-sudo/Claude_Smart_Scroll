/**
 * Server-Sent Events endpoint for real-time job progress streaming.
 * 
 * FIX #8: Replaces polling every 3 seconds with efficient push-based updates.
 * The client opens a single SSE connection and receives updates as they happen.
 * 
 * Usage: GET /api/scrape/:jobId/stream
 */

import { Router, Request, Response } from "express";
import { getDb } from "./db";
import { scrapeJobs, scrapeResults } from "../drizzle/schema";
import { eq, gt } from "drizzle-orm";
import { createLogger } from "./logger";

const log = createLogger("SSE");

export function registerSSERoutes(app: Router) {
  app.get("/api/scrape/:jobId/stream", async (req: Request, res: Response) => {
    const jobId = parseInt(req.params.jobId, 10);
    if (isNaN(jobId)) {
      res.status(400).json({ error: "Invalid job ID" });
      return;
    }

    // Set SSE headers
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no"); // For nginx
    res.flushHeaders();

    const db = await getDb();
    if (!db) {
      res.write(`data: ${JSON.stringify({ type: "error", message: "Database unavailable" })}\n\n`);
      res.end();
      return;
    }

    let lastResultId = 0;
    let lastStatus = "";
    let lastProcessedCount = 0;

    const sendEvent = (type: string, data: any) => {
      try {
        res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);
      } catch {
        // Client disconnected
      }
    };

    // Send initial state
    const [job] = await db.select().from(scrapeJobs).where(eq(scrapeJobs.id, jobId)).limit(1);
    if (job) {
      sendEvent("job", {
        status: job.status,
        urlCount: job.urlCount,
        processedCount: job.processedCount,
        currentUrl: job.currentUrl,
      });
      lastStatus = job.status;
      lastProcessedCount = job.processedCount || 0;
    }

    // Send existing results
    const existingResults = await db.select().from(scrapeResults)
      .where(eq(scrapeResults.jobId, jobId));

    for (const r of existingResults) {
      sendEvent("result", {
        id: r.id,
        url: r.url,
        status: r.status,
        data: JSON.parse(r.data || "{}"),
        confidence: JSON.parse(r.confidence || "{}"),
        pagesScraped: r.pagesScraped,
        durationMs: r.durationMs,
        error: r.error,
      });
      if (r.id > lastResultId) lastResultId = r.id;
    }

    // Poll for new results every 1 second (much more efficient than client polling)
    const interval = setInterval(async () => {
      try {
        // Check for new results
        const newResults = await db.select().from(scrapeResults)
          .where(eq(scrapeResults.jobId, jobId))
          .then(rows => rows.filter(r => r.id > lastResultId));

        for (const r of newResults) {
          sendEvent("result", {
            id: r.id,
            url: r.url,
            status: r.status,
            data: JSON.parse(r.data || "{}"),
            confidence: JSON.parse(r.confidence || "{}"),
            pagesScraped: r.pagesScraped,
            durationMs: r.durationMs,
            error: r.error,
          });
          if (r.id > lastResultId) lastResultId = r.id;
        }

        // Check job status
        const [currentJob] = await db.select().from(scrapeJobs)
          .where(eq(scrapeJobs.id, jobId)).limit(1);

        if (currentJob) {
          if (currentJob.status !== lastStatus || (currentJob.processedCount || 0) !== lastProcessedCount) {
            sendEvent("job", {
              status: currentJob.status,
              urlCount: currentJob.urlCount,
              processedCount: currentJob.processedCount,
              currentUrl: currentJob.currentUrl,
            });
            lastStatus = currentJob.status;
            lastProcessedCount = currentJob.processedCount || 0;
          }

          // If job is done, send complete event and close
          if (currentJob.status === "completed" || currentJob.status === "failed") {
            sendEvent("done", {
              status: currentJob.status,
              processedCount: currentJob.processedCount,
              errorMessage: currentJob.errorMessage,
            });
            clearInterval(interval);
            res.end();
          }
        }
      } catch (err) {
        log.warn("SSE poll error:", err);
      }
    }, 1000);

    // Clean up on client disconnect
    req.on("close", () => {
      clearInterval(interval);
      log.debug(`SSE connection closed for job ${jobId}`);
    });
  });
}
