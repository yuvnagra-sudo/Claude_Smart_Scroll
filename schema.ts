import { boolean, int, mysqlEnum, mysqlTable, text, timestamp, unique, varchar } from "drizzle-orm/mysql-core";

/**
 * Core user table backing auth flow.
 * Extend this file with additional tables as your product grows.
 * Columns use camelCase to match both database fields and generated types.
 */
export const users = mysqlTable("users", {
  /**
   * Surrogate primary key. Auto-incremented numeric value managed by the database.
   * Use this for relations between tables.
   */
  id: int("id").autoincrement().primaryKey(),
  /** Manus OAuth identifier (openId) returned from the OAuth callback. Unique per user. */
  openId: varchar("openId", { length: 64 }).notNull().unique(),
  name: text("name"),
  email: varchar("email", { length: 320 }),
  loginMethod: varchar("loginMethod", { length: 64 }),
  role: mysqlEnum("role", ["user", "admin"]).default("user").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  lastSignedIn: timestamp("lastSignedIn").defaultNow().notNull(),
});

export type User = typeof users.$inferSelect;
export type InsertUser = typeof users.$inferInsert;

/**
 * Enrichment jobs table - tracks user upload and processing status
 */
export const enrichmentJobs = mysqlTable("enrichmentJobs", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").notNull(),
  status: mysqlEnum("status", ["pending", "processing", "completed", "failed"]).default("pending").notNull(),
  inputFileUrl: text("inputFileUrl").notNull(),
  inputFileKey: text("inputFileKey").notNull(),
  outputFileUrl: text("outputFileUrl"),
  outputFileKey: text("outputFileKey"),
  firmCount: int("firmCount").default(0),
  processedCount: int("processedCount").default(0),
  tierFilter: mysqlEnum("tierFilter", ["tier1", "tier1-2", "all"]).default("all").notNull(),
  deepTeamProfileScraping: boolean("deepTeamProfileScraping").default(false).notNull(),
  maxTeamProfiles: int("maxTeamProfiles").default(200).notNull(),
  currentFirmName: text("currentFirmName"),
  currentTeamMemberCount: int("currentTeamMemberCount").default(0),
  errorMessage: text("errorMessage"),
  // Worker tracking fields
  workerPid: int("workerPid"), // Process ID of worker processing this job
  heartbeatAt: timestamp("heartbeatAt"), // Last heartbeat from worker
  startedAt: timestamp("startedAt"), // When processing actually started
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  completedAt: timestamp("completedAt"),
});

export type EnrichmentJob = typeof enrichmentJobs.$inferSelect;
export type InsertEnrichmentJob = typeof enrichmentJobs.$inferInsert;
/**
 * Enriched VC firm data - stores processed results
 */
export const enrichedFirms = mysqlTable("enrichedFirms", {
  id: int("id").autoincrement().primaryKey(),
  jobId: int("jobId").notNull(),
  companyName: text("companyName").notNull(),
  websiteUrl: text("websiteUrl"),
  description: text("description"),
  websiteVerified: varchar("websiteVerified", { length: 10 }),
  verificationMessage: text("verificationMessage"),
  investorType: text("investorType"),
  investorTypeConfidence: int("investorTypeConfidence"),
  investorTypeSourceUrl: text("investorTypeSourceUrl"),
  investmentStages: text("investmentStages"),
  investmentStagesConfidence: int("investmentStagesConfidence"),
  investmentStagesSourceUrl: text("investmentStagesSourceUrl"),
  investmentNiches: text("investmentNiches"),
  nichesConfidence: int("nichesConfidence"),
  nichesSourceUrl: text("nichesSourceUrl"),
  // NEW: Structured firm-level investment mandate fields
  investmentThesis: text("investmentThesis"), // Investment philosophy/mandate
  aum: text("aum"), // Assets under management (e.g., "$90B")
  sectorFocus: text("sectorFocus"), // Detailed sector list (JSON array as string)
  geographicFocus: text("geographicFocus"), // Geographic preferences (JSON array as string)
  foundedYear: text("foundedYear"), // Year founded
  headquarters: text("headquarters"), // HQ location
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

export type EnrichedFirm = typeof enrichedFirms.$inferSelect;
export type InsertEnrichedFirm = typeof enrichedFirms.$inferInsert;

/**
 * Team members extracted from VC firms
 */
export const teamMembers = mysqlTable("teamMembers", {
  id: int("id").autoincrement().primaryKey(),
  jobId: int("jobId").notNull(),
  firmId: int("firmId").notNull(), // References enrichedFirms.id
  vcFirm: varchar("vcFirm", { length: 255 }).notNull(),
  name: varchar("name", { length: 255 }).notNull(),
  title: text("title"),
  jobFunction: text("jobFunction"),
  specialization: text("specialization"),
  linkedinUrl: text("linkedinUrl"),
  email: text("email"),
  portfolioCompanies: text("portfolioCompanies"), // Comma-separated list of portfolio companies associated with this team member
  // Individual investment mandate fields
  investmentFocus: text("investmentFocus"), // Specific sectors/areas they invest in
  stagePreference: text("stagePreference"), // Investment stages (Seed, Series A, Growth, etc.)
  checkSizeRange: text("checkSizeRange"), // Typical check size ($500K-$5M, etc.)
  geographicFocus: text("geographicFocus"), // Geographic preferences (US, Europe, Global, etc.)
  investmentThesis: text("investmentThesis"), // Personal investment philosophy
  notableInvestments: text("notableInvestments"), // Key investments/board seats (comma-separated)
  yearsExperience: text("yearsExperience"), // Years in VC/investing
  background: text("background"), // Professional background before VC
  dataSourceUrl: text("dataSourceUrl"),
  confidenceScore: int("confidenceScore"),
  decisionMakerTier: varchar("decisionMakerTier", { length: 20 }),
  tierPriority: int("tierPriority"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});
// Note: Unique constraint removed - deduplication handled in-memory before insert

export type TeamMember = typeof teamMembers.$inferSelect;
export type InsertTeamMember = typeof teamMembers.$inferInsert;

/**
 * Portfolio companies extracted from VC firms
 */
export const portfolioCompanies = mysqlTable("portfolioCompanies", {
  id: int("id").autoincrement().primaryKey(),
  jobId: int("jobId").notNull(),
  firmId: int("firmId").notNull(), // References enrichedFirms.id
  vcFirm: text("vcFirm").notNull(),
  portfolioCompany: text("portfolioCompany").notNull(),
  investmentDate: text("investmentDate"),
  websiteUrl: text("websiteUrl"),
  investmentNiche: text("investmentNiche"),
  dataSourceUrl: text("dataSourceUrl"),
  confidenceScore: text("confidenceScore"),
  recencyScore: int("recencyScore"),
  recencyCategory: text("recencyCategory"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

export type PortfolioCompany = typeof portfolioCompanies.$inferSelect;
export type InsertPortfolioCompany = typeof portfolioCompanies.$inferInsert;

/**
 * Investment thesis generated for each VC firm
 */
export const investmentThesis = mysqlTable("investmentThesis", {
  id: int("id").autoincrement().primaryKey(),
  jobId: int("jobId").notNull(),
  firmId: int("firmId").notNull(), // References enrichedFirms.id
  vcFirm: text("vcFirm").notNull(),
  websiteUrl: text("websiteUrl"),
  investorType: text("investorType"),
  primaryFocusAreas: text("primaryFocusAreas"),
  emergingInterests: text("emergingInterests"),
  preferredStages: text("preferredStages"),
  averageCheckSize: text("averageCheckSize"),
  recentInvestmentPace: text("recentInvestmentPace"),
  keyDecisionMakers: text("keyDecisionMakers"),
  totalTeamSize: int("totalTeamSize"),
  tier1Count: int("tier1Count"),
  tier2Count: int("tier2Count"),
  portfolioSize: int("portfolioSize"),
  recentPortfolioCount: int("recentPortfolioCount"),
  talkingPoints: text("talkingPoints"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

export type InvestmentThesis = typeof investmentThesis.$inferSelect;
export type InsertInvestmentThesis = typeof investmentThesis.$inferInsert;

// =========================================================================
// Smart Scraper Tables (new chat-driven generic scraping)
// =========================================================================

import { index, uniqueIndex } from "drizzle-orm/mysql-core";

/**
 * Scrape jobs — tracks user scraping sessions
 */
export const scrapeJobs = mysqlTable("scrapeJobs", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").notNull(),
  status: mysqlEnum("status", ["pending", "processing", "completed", "failed"]).default("pending").notNull(),
  schema: text("schema").notNull(),         // ExtractionSchema as JSON
  urls: text("urls").notNull(),             // JSON array of URLs
  urlCount: int("urlCount").default(0).notNull(),
  processedCount: int("processedCount").default(0).notNull(),
  currentUrl: text("currentUrl"),
  errorMessage: text("errorMessage"),
  workerPid: int("workerPid"),
  heartbeatAt: timestamp("heartbeatAt"),
  startedAt: timestamp("startedAt"),
  completedAt: timestamp("completedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (table) => [
  index("idx_sj_userId_status").on(table.userId, table.status),
  index("idx_sj_status_heartbeat").on(table.status, table.heartbeatAt),
  index("idx_sj_status_created").on(table.status, table.createdAt),
]);

export type ScrapeJob = typeof scrapeJobs.$inferSelect;
export type InsertScrapeJob = typeof scrapeJobs.$inferInsert;

/**
 * Scrape results — one row per URL, written incrementally (FIX #6)
 */
export const scrapeResults = mysqlTable("scrapeResults", {
  id: int("id").autoincrement().primaryKey(),
  jobId: int("jobId").notNull(),
  url: text("url").notNull(),
  status: mysqlEnum("status", ["success", "partial", "error"]).default("success").notNull(),
  data: text("data").notNull(),             // Extracted data as JSON
  confidence: text("confidence").notNull(), // Confidence scores as JSON
  pagesScraped: int("pagesScraped").default(0),
  durationMs: int("durationMs").default(0),
  error: text("error"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (table) => [
  index("idx_sr_jobId").on(table.jobId),
]);

export type ScrapeResult = typeof scrapeResults.$inferSelect;
export type InsertScrapeResult = typeof scrapeResults.$inferInsert;

/**
 * Chat messages — stores the conversation that defined the extraction schema
 */
export const chatMessages = mysqlTable("chatMessages", {
  id: int("id").autoincrement().primaryKey(),
  jobId: int("jobId").notNull(),
  role: mysqlEnum("role", ["user", "assistant"]).notNull(),
  content: text("content").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (table) => [
  index("idx_cm_jobId").on(table.jobId),
]);
