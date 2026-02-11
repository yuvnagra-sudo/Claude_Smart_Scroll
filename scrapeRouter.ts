/**
 * Smart Scraper Router
 * 
 * tRPC endpoints for the chat-driven scraping interface.
 * Mounts alongside the existing enrichment router.
 */

import { router, protectedProcedure } from "../_core/trpc";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { getDb } from "../db";
import { scrapeJobs, scrapeResults, chatMessages } from "../../drizzle/schema";
import { eq, and, desc } from "drizzle-orm";
import { buildSchemaFromChat, generateChatResponse, detectPhase, extractUrlsFromMessage, SCHEMA_TEMPLATES } from "./schemaBuilder";
import { extractBatch, type ExtractionSchema, type ExtractionResult } from "./scrapeEngine";
import { createLogger } from "../logger";

const log = createLogger("ScrapeRouter");

export const scrapeRouter = router({
  // ========== Chat endpoints ==========

  /** Send a chat message and get AI response + schema updates */
  chat: protectedProcedure
    .input(z.object({
      jobId: z.number().optional(),
      message: z.string().min(1).max(5000),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database unavailable" });

      let jobId = input.jobId;

      // Create job if this is the first message
      if (!jobId) {
        const [result] = await db.insert(scrapeJobs).values({
          userId: ctx.user.id,
          status: "pending",
          schema: "{}",
          urls: "[]",
          urlCount: 0,
        });
        jobId = Number(result.insertId);
      }

      // Store user message
      await db.insert(chatMessages).values({
        jobId,
        role: "user",
        content: input.message,
      });

      // Get conversation history
      const history = await db.select()
        .from(chatMessages)
        .where(eq(chatMessages.jobId, jobId))
        .orderBy(chatMessages.createdAt);

      const messages = history.map(m => ({ role: m.role, content: m.content }));

      // Check if message contains URLs
      const urls = extractUrlsFromMessage(input.message);
      
      // Detect phase
      const job = await db.select().from(scrapeJobs).where(eq(scrapeJobs.id, jobId)).limit(1);
      const hasSchema = job[0]?.schema && job[0].schema !== "{}";
      const hasResults = (job[0]?.processedCount || 0) > 0;
      const phase = urls.length > 0 ? "awaiting_urls" : detectPhase(messages, hasSchema, hasResults);

      // Build/update schema if we're past initial phase
      let schema: ExtractionSchema | null = null;
      if (phase === "refining" || (phase === "awaiting_urls" && !hasSchema)) {
        schema = await buildSchemaFromChat(messages);
        await db.update(scrapeJobs)
          .set({ schema: JSON.stringify(schema) })
          .where(eq(scrapeJobs.id, jobId));
      } else if (hasSchema) {
        try {
          schema = JSON.parse(job[0].schema);
        } catch { /* invalid schema */ }
      }

      // If URLs were provided and we have a schema, start scraping
      let scrapingStarted = false;
      if (urls.length > 0 && schema && schema.fields && schema.fields.length > 0) {
        // If we don't have a schema yet, build one first
        if (!schema.fields.length) {
          schema = await buildSchemaFromChat(messages);
        }
        
        // Store URLs and mark for processing
        const existingUrls: string[] = JSON.parse(job[0]?.urls || "[]");
        const allUrls = [...existingUrls, ...urls];
        
        await db.update(scrapeJobs).set({
          urls: JSON.stringify(allUrls),
          urlCount: allUrls.length,
          schema: JSON.stringify(schema),
          status: "processing",
          startedAt: new Date(),
        }).where(eq(scrapeJobs.id, jobId));

        // Start scraping in background
        processScrapeJob(jobId, urls, schema, db).catch(err => {
          log.error(`Scrape job ${jobId} failed:`, err);
        });

        scrapingStarted = true;
      }

      // Generate AI response
      const responsePhase = scrapingStarted ? "scraping" : (urls.length > 0 && !schema ? "refining" : phase);
      const botResponse = await generateChatResponse(messages, schema, responsePhase);

      // Store bot response
      await db.insert(chatMessages).values({
        jobId,
        role: "assistant",
        content: botResponse,
      });

      return {
        jobId,
        response: botResponse,
        phase: responsePhase,
        schema: schema ? { fields: schema.fields.map(f => ({ key: f.key, label: f.label, type: f.type })) } : null,
        scrapingStarted,
        urlsDetected: urls.length,
      };
    }),

  // ========== Template selection ==========

  /** Use a pre-built extraction template */
  useTemplate: protectedProcedure
    .input(z.object({
      jobId: z.number().optional(),
      templateId: z.string(),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database unavailable" });

      const template = SCHEMA_TEMPLATES[input.templateId];
      if (!template) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `Unknown template: ${input.templateId}` });
      }

      let jobId = input.jobId;
      if (!jobId) {
        const [result] = await db.insert(scrapeJobs).values({
          userId: ctx.user.id,
          status: "pending",
          schema: JSON.stringify(template),
          urls: "[]",
          urlCount: 0,
        });
        jobId = Number(result.insertId);
      } else {
        await db.update(scrapeJobs)
          .set({ schema: JSON.stringify(template) })
          .where(eq(scrapeJobs.id, jobId));
      }

      return {
        jobId,
        schema: { fields: template.fields.map(f => ({ key: f.key, label: f.label, type: f.type })) },
        templateId: input.templateId,
      };
    }),

  /** List available templates */
  listTemplates: protectedProcedure.query(() => {
    return Object.entries(SCHEMA_TEMPLATES).map(([id, schema]) => ({
      id,
      name: id.replace(/-/g, " ").replace(/\b\w/g, l => l.toUpperCase()),
      fieldCount: schema.fields.length,
      fields: schema.fields.map(f => f.label),
    }));
  }),

  // ========== Job management ==========

  /** Get job status and results */
  getJob: protectedProcedure
    .input(z.object({ jobId: z.number() }))
    .query(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database unavailable" });

      const [job] = await db.select().from(scrapeJobs)
        .where(and(eq(scrapeJobs.id, input.jobId), eq(scrapeJobs.userId, ctx.user.id)))
        .limit(1);

      if (!job) throw new TRPCError({ code: "NOT_FOUND", message: "Job not found" });

      // Get results
      const results = await db.select().from(scrapeResults)
        .where(eq(scrapeResults.jobId, input.jobId))
        .orderBy(scrapeResults.createdAt);

      // Parse schema
      let schema = null;
      try { schema = JSON.parse(job.schema); } catch {}

      return {
        id: job.id,
        status: job.status,
        urlCount: job.urlCount,
        processedCount: job.processedCount,
        currentUrl: job.currentUrl,
        schema,
        errorMessage: job.errorMessage,
        createdAt: job.createdAt,
        completedAt: job.completedAt,
        results: results.map(r => ({
          id: r.id,
          url: r.url,
          status: r.status,
          data: JSON.parse(r.data || "{}"),
          confidence: JSON.parse(r.confidence || "{}"),
          pagesScraped: r.pagesScraped,
          durationMs: r.durationMs,
          error: r.error,
        })),
      };
    }),

  /** List all jobs for current user */
  listJobs: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database unavailable" });

    const jobs = await db.select().from(scrapeJobs)
      .where(eq(scrapeJobs.userId, ctx.user.id))
      .orderBy(desc(scrapeJobs.createdAt))
      .limit(50);

    return jobs.map(j => ({
      id: j.id,
      status: j.status,
      urlCount: j.urlCount,
      processedCount: j.processedCount,
      createdAt: j.createdAt,
      completedAt: j.completedAt,
    }));
  }),

  /** Get chat history for a job */
  getChatHistory: protectedProcedure
    .input(z.object({ jobId: z.number() }))
    .query(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database unavailable" });

      // Verify ownership
      const [job] = await db.select({ userId: scrapeJobs.userId }).from(scrapeJobs)
        .where(eq(scrapeJobs.id, input.jobId))
        .limit(1);
      if (!job || job.userId !== ctx.user.id) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Job not found" });
      }

      const messages = await db.select().from(chatMessages)
        .where(eq(chatMessages.jobId, input.jobId))
        .orderBy(chatMessages.createdAt);

      return messages.map(m => ({
        role: m.role,
        content: m.content,
        createdAt: m.createdAt,
      }));
    }),

  // ========== Results & Export ==========

  /** Export results as CSV */
  exportCSV: protectedProcedure
    .input(z.object({ jobId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database unavailable" });

      const [job] = await db.select().from(scrapeJobs)
        .where(and(eq(scrapeJobs.id, input.jobId), eq(scrapeJobs.userId, ctx.user.id)))
        .limit(1);
      if (!job) throw new TRPCError({ code: "NOT_FOUND", message: "Job not found" });

      const results = await db.select().from(scrapeResults)
        .where(eq(scrapeResults.jobId, input.jobId));

      if (results.length === 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "No results to export" });
      }

      // Parse schema for column headers
      const schema: ExtractionSchema = JSON.parse(job.schema);
      const headers = ["url", "status", ...schema.fields.map(f => f.key), ...schema.fields.map(f => `${f.key}_confidence`)];

      const rows = results.map(r => {
        const data = JSON.parse(r.data || "{}");
        const conf = JSON.parse(r.confidence || "{}");
        const row: string[] = [
          r.url,
          r.status,
          ...schema.fields.map(f => {
            const val = data[f.key];
            if (Array.isArray(val)) return val.join("; ");
            return String(val ?? "");
          }),
          ...schema.fields.map(f => conf[f.key] || ""),
        ];
        return row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(",");
      });

      const csv = [headers.join(","), ...rows].join("\n");

      return {
        csv,
        fileName: `scrape-results-${input.jobId}-${new Date().toISOString().slice(0, 10)}.csv`,
        resultCount: results.length,
      };
    }),

  /** Add more URLs to an existing job */
  addUrls: protectedProcedure
    .input(z.object({
      jobId: z.number(),
      urls: z.array(z.string()).min(1).max(1000),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database unavailable" });

      const [job] = await db.select().from(scrapeJobs)
        .where(and(eq(scrapeJobs.id, input.jobId), eq(scrapeJobs.userId, ctx.user.id)))
        .limit(1);
      if (!job) throw new TRPCError({ code: "NOT_FOUND", message: "Job not found" });

      const schema: ExtractionSchema = JSON.parse(job.schema);
      if (!schema.fields || schema.fields.length === 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "No extraction schema defined. Describe what to extract first." });
      }

      const existingUrls: string[] = JSON.parse(job.urls || "[]");
      const allUrls = [...existingUrls, ...input.urls];

      await db.update(scrapeJobs).set({
        urls: JSON.stringify(allUrls),
        urlCount: allUrls.length,
        status: "processing",
      }).where(eq(scrapeJobs.id, input.jobId));

      // Process only the new URLs
      processScrapeJob(input.jobId, input.urls, schema, db).catch(err => {
        log.error(`Scrape job ${input.jobId} failed:`, err);
      });

      return { urlCount: allUrls.length, newUrls: input.urls.length };
    }),
});

// ========== Background Processing ==========

async function processScrapeJob(
  jobId: number,
  urls: string[],
  schema: ExtractionSchema,
  db: NonNullable<Awaited<ReturnType<typeof getDb>>>,
) {
  log.info(`Starting scrape job ${jobId}: ${urls.length} URLs, ${schema.fields.length} fields`);

  try {
    await extractBatch(urls, schema, {
      concurrency: 3,
      onProgress: async (completed, total, currentUrl) => {
        await db.update(scrapeJobs).set({
          processedCount: completed,
          currentUrl,
          updatedAt: new Date(),
          heartbeatAt: new Date(),
        }).where(eq(scrapeJobs.id, jobId)).catch(() => {});

        log.info(`Job ${jobId}: ${completed}/${total} — ${currentUrl}`);
      },
      onResult: async (result: ExtractionResult, index: number) => {
        // If deep crawl produced per-entity results, write EACH entity as its own row
        if (result.entities && result.entities.length > 0) {
          log.info(`Job ${jobId}: Deep crawl found ${result.entities.length} entities from ${result.url}`);

          for (const entity of result.entities) {
            await db.insert(scrapeResults).values({
              jobId,
              url: entity.sourceUrl,
              status: "success",
              data: JSON.stringify(entity.data),
              confidence: JSON.stringify(entity.confidence),
              pagesScraped: 1,
              durationMs: 0,
              error: null,
            }).catch(err => log.error(`Failed to write entity result:`, err));
          }

          // Also write a summary row for the main URL
          await db.insert(scrapeResults).values({
            jobId,
            url: result.url,
            status: result.status,
            data: JSON.stringify({ ...result.data, _entity_count: result.entities.length }),
            confidence: JSON.stringify(result.confidence),
            pagesScraped: result.pagesScraped,
            durationMs: result.durationMs,
            error: null,
          }).catch(err => log.error(`Failed to write summary result:`, err));
        } else {
          // Normal single-result write
          await db.insert(scrapeResults).values({
            jobId,
            url: result.url,
            status: result.status,
            data: JSON.stringify(result.data),
            confidence: JSON.stringify(result.confidence),
            pagesScraped: result.pagesScraped,
            durationMs: result.durationMs,
            error: result.error || null,
          });
        }
      },
    });

    // Mark complete
    const totalResults = await db.select({ id: scrapeResults.id })
      .from(scrapeResults).where(eq(scrapeResults.jobId, jobId));

    await db.update(scrapeJobs).set({
      status: "completed",
      processedCount: totalResults.length,
      completedAt: new Date(),
    }).where(eq(scrapeJobs.id, jobId));

    log.info(`Job ${jobId} completed: ${totalResults.length} total result rows`);
  } catch (error) {
    log.error(`Job ${jobId} failed:`, error);
    await db.update(scrapeJobs).set({
      status: "failed",
      errorMessage: error instanceof Error ? error.message : String(error),
    }).where(eq(scrapeJobs.id, jobId));
  }
}
