/**
 * Smart Scraper Engine
 * 
 * Generic website data extraction driven by user-defined schemas.
 * Replaces the hardcoded vcEnrichment.ts with a flexible, chat-driven approach.
 *
 * KEY FIXES FROM CODE REVIEW:
 * - FIX #1: Single fetch per page (was 4 separate fetches)
 * - FIX #1: Single LLM call extracts ALL fields (was 4 separate LLM calls)
 * - FIX #2: Consolidated waterfall — one pass to discover subpages, not 3
 * - FIX #5: All imports are static at top of file (was dynamic imports in loops)
 */

import { invokeLLM } from "../_core/claudeLLM";
import { fetchViaJina, fetchStats } from "../jinaFetcher";
import axios from "axios";
import * as cheerio from "cheerio";
import { createLogger } from "../logger";

const log = createLogger("ScrapeEngine");

// ========== Types ==========

export interface ExtractionField {
  key: string;           // snake_case: "team_members", "pricing"
  label: string;         // Human-readable: "Team Members", "Pricing"
  type: "text" | "list" | "number" | "boolean";
  description: string;   // Detailed description for the LLM
}

export interface ExtractionSchema {
  fields: ExtractionField[];
  instructions: string;  // User's original description + any special instructions
}

export interface ExtractionResult {
  url: string;
  status: "success" | "partial" | "error";
  data: Record<string, any>;
  confidence: Record<string, "high" | "medium" | "low">;
  pagesScraped: number;
  durationMs: number;
  error?: string;
  /** If deep crawl was triggered, each entity (e.g. person) gets its own sub-result */
  entities?: EntityResult[];
}

/** A single entity extracted from a dedicated sub-page (e.g. one team member) */
export interface EntityResult {
  sourceUrl: string;     // The sub-page URL this was extracted from (e.g. /people/roelof-botha/)
  data: Record<string, any>;
  confidence: Record<string, "high" | "medium" | "low">;
}

interface FetchResult {
  success: boolean;
  content: string | null;
  source: "jina" | "puppeteer" | "axios" | "cache";
  durationMs: number;
}

// ========== Page Cache (FIX: avoid redundant fetches) ==========

const pageCache = new Map<string, { content: string; timestamp: number }>();
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

function getCached(url: string): string | null {
  const entry = pageCache.get(url);
  if (entry && Date.now() - entry.timestamp < CACHE_TTL_MS) return entry.content;
  if (entry) pageCache.delete(url);
  return null;
}

function setCache(url: string, content: string) {
  pageCache.set(url, { content, timestamp: Date.now() });
  // Evict if cache too large
  if (pageCache.size > 500) {
    const oldest = [...pageCache.entries()].sort((a, b) => a[1].timestamp - b[1].timestamp)[0];
    if (oldest) pageCache.delete(oldest[0]);
  }
}

export function clearPageCache() {
  pageCache.clear();
}

// ========== Single-Fetch Page Retrieval (FIX #1) ==========

export async function fetchPage(url: string, useBrowser = true): Promise<FetchResult> {
  const start = Date.now();

  // Check cache first
  const cached = getCached(url);
  if (cached) {
    log.debug(`Cache hit: ${url}`);
    return { success: true, content: cached, source: "cache", durationMs: 0 };
  }

  // Strategy 1: Jina Reader (fast, returns clean markdown)
  try {
    const jinaResult = await fetchViaJina(url);
    if (jinaResult?.success && jinaResult.content && jinaResult.content.length > 200) {
      fetchStats.recordJinaSuccess(jinaResult.duration);
      setCache(url, jinaResult.content);
      log.debug(`Jina success (${Date.now() - start}ms): ${url}`);
      return { success: true, content: jinaResult.content, source: "jina", durationMs: Date.now() - start };
    }
    if (jinaResult) fetchStats.recordJinaFailure();
  } catch {
    fetchStats.recordJinaFailure();
  }

  // Strategy 2: Puppeteer (JS-rendered pages)
  if (useBrowser) {
    try {
      // Dynamic import only for Puppeteer since it's heavy and optional
      const { scrapeWebsite } = await import("../scraper");
      const result = await scrapeWebsite({
        url,
        cache: true,
        cacheTTL: 7 * 24 * 60 * 60,
        timeout: 30000,
      });
      if (result.success && result.html) {
        fetchStats.recordPuppeteerSuccess(Date.now() - start);
        setCache(url, result.html);
        log.debug(`Puppeteer success (${Date.now() - start}ms): ${url}`);
        return { success: true, content: result.html, source: "puppeteer", durationMs: Date.now() - start };
      }
      fetchStats.recordPuppeteerFailure();
    } catch {
      fetchStats.recordPuppeteerFailure();
    }
  }

  // Strategy 3: Simple HTTP GET (fast fallback for static sites)
  try {
    const resp = await axios.get(url, {
      timeout: 15000,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml",
      },
      maxRedirects: 5,
    });
    if (typeof resp.data === "string" && resp.data.length > 100) {
      setCache(url, resp.data);
      return { success: true, content: resp.data, source: "axios", durationMs: Date.now() - start };
    }
  } catch {
    // All strategies failed
  }

  return { success: false, content: null, source: "axios", durationMs: Date.now() - start };
}

// ========== Text Extraction ==========

export function extractText(html: string, maxLength = 12000): string {
  // If it's already markdown (from Jina), just truncate
  if (!html.includes("</") && !html.includes("/>")) {
    return html.substring(0, maxLength);
  }

  const $ = cheerio.load(html);
  $("script, style, nav, footer, header, iframe, noscript, svg, [aria-hidden='true']").remove();

  let text = $("body").text()
    .replace(/\s+/g, " ")
    .replace(/\n\s*\n/g, "\n")
    .trim();

  return text.substring(0, maxLength);
}

// ========== Single LLM Extraction Call (FIX #1) ==========

export async function extractWithSchema(
  pageContent: string,
  url: string,
  schema: ExtractionSchema,
): Promise<{ data: Record<string, any>; confidence: Record<string, "high" | "medium" | "low"> }> {
  const text = extractText(pageContent);

  if (text.length < 50) {
    log.warn(`Very short content (${text.length} chars) for ${url}`);
    const emptyData: Record<string, any> = {};
    const emptyConf: Record<string, "high" | "medium" | "low"> = {};
    for (const f of schema.fields) {
      emptyData[f.key] = f.type === "list" ? [] : null;
      emptyConf[f.key] = "low";
    }
    return { data: emptyData, confidence: emptyConf };
  }

  const fieldDescriptions = schema.fields
    .map(f => `- "${f.key}" (${f.type}): ${f.description}`)
    .join("\n");

  const prompt = `You are a precise data extraction engine. Extract the requested fields from this webpage content.

URL: ${url}

FIELDS TO EXTRACT:
${fieldDescriptions}

${schema.instructions ? `SPECIAL INSTRUCTIONS: ${schema.instructions}` : ""}

WEBPAGE CONTENT:
${text}

RULES:
- For each field, extract the most accurate data available on the page.
- For "list" type fields, return a JSON array of strings.
- For "text" type fields, return a string or null if not found.
- For "number" type fields, return a number or null.
- For "boolean" type fields, return true/false or null.
- Rate your confidence for each field: "high" (clearly stated on page), "medium" (inferred/partial), "low" (not found or guessing).
- If data is not available, return null for text/number/boolean or [] for lists, with "low" confidence.

Respond with ONLY a valid JSON object matching this structure (no markdown, no code fences):
{
${schema.fields.map(f => `  "${f.key}": { "value": ${f.type === "list" ? "[]" : "null"}, "confidence": "low" }`).join(",\n")}
}

Where "value" contains the extracted data and "confidence" is "high", "medium", or "low".`;

  try {
    const response = await invokeLLM({
      messages: [{ role: "user", content: prompt }],
    });

    const content = response.choices[0]?.message?.content;
    if (typeof content !== "string") {
      throw new Error("No content in LLM response");
    }

    // Parse JSON, stripping any markdown fences
    const cleaned = content.replace(/```(?:json)?\s*/g, "").replace(/```\s*/g, "").trim();
    const parsed = JSON.parse(cleaned);

    // Flatten into data + confidence maps
    const data: Record<string, any> = {};
    const confidence: Record<string, "high" | "medium" | "low"> = {};

    for (const field of schema.fields) {
      const fieldResult = parsed[field.key];
      if (fieldResult && typeof fieldResult === "object" && "value" in fieldResult) {
        data[field.key] = fieldResult.value;
        confidence[field.key] = fieldResult.confidence || "low";
      } else if (fieldResult !== undefined) {
        // LLM returned the value directly without the wrapper
        data[field.key] = fieldResult;
        confidence[field.key] = "medium";
      } else {
        data[field.key] = field.type === "list" ? [] : null;
        confidence[field.key] = "low";
      }
    }

    return { data, confidence };
  } catch (error) {
    log.error(`LLM extraction error for ${url}:`, error);
    const data: Record<string, any> = {};
    const confidence: Record<string, "high" | "medium" | "low"> = {};
    for (const field of schema.fields) {
      data[field.key] = field.type === "list" ? [] : null;
      confidence[field.key] = "low";
    }
    return { data, confidence };
  }
}

// ========== Smart Page Discovery (FIX #2: single waterfall) ==========

export function discoverLinks(html: string, baseUrl: string): string[] {
  if (!html.includes("</") && !html.includes("/>")) {
    // Markdown content — extract URLs with regex
    const urlRegex = /https?:\/\/[^\s\)>\]"']+/g;
    const matches = html.match(urlRegex) || [];
    try {
      const base = new URL(baseUrl);
      return [...new Set(matches.filter(u => {
        try { return new URL(u).hostname === base.hostname; } catch { return false; }
      }))];
    } catch { return []; }
  }

  const $ = cheerio.load(html);
  const links: string[] = [];

  try {
    const base = new URL(baseUrl);
    $("a[href]").each((_, el) => {
      try {
        const href = $(el).attr("href");
        if (!href || href.startsWith("#") || href.startsWith("mailto:") || href.startsWith("tel:")) return;
        const resolved = new URL(href, baseUrl);
        if (resolved.hostname === base.hostname && !links.includes(resolved.href)) {
          links.push(resolved.href);
        }
      } catch { /* invalid URL */ }
    });
  } catch { /* invalid base URL */ }

  return links;
}

export async function pickRelevantPages(
  links: string[],
  baseUrl: string,
  schema: ExtractionSchema,
  maxPages: number,
): Promise<string[]> {
  if (links.length <= maxPages) return links;

  // Quick heuristic: score links by keyword relevance to field descriptions
  const keywords = schema.fields
    .flatMap(f => [
      f.key.replace(/_/g, " "),
      f.label.toLowerCase(),
      ...f.description.toLowerCase().split(/\s+/).filter(w => w.length > 3),
    ]);

  const scored = links.map(link => {
    const path = link.toLowerCase();
    let score = 0;
    for (const kw of keywords) {
      if (path.includes(kw.replace(/\s+/g, "-"))) score += 3;
      if (path.includes(kw.replace(/\s+/g, ""))) score += 2;
    }
    // Boost common high-value paths
    if (path.includes("/team") || path.includes("/people") || path.includes("/about")) score += 5;
    if (path.includes("/pricing") || path.includes("/plans")) score += 5;
    if (path.includes("/portfolio") || path.includes("/investments")) score += 5;
    if (path.includes("/contact")) score += 3;
    if (path.includes("/products") || path.includes("/services") || path.includes("/solutions")) score += 4;
    // Penalize noise
    if (path.includes("/blog/") || path.includes("/news/") || path.includes("/press/")) score -= 2;
    if (path.includes("/careers") || path.includes("/jobs")) score -= 1;
    if (path.match(/\.(pdf|png|jpg|gif|css|js|xml|zip)$/i)) score -= 10;
    return { url: link, score };
  });

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, maxPages)
    .filter(s => s.score > 0)
    .map(s => s.url);
}

// ========== Circuit Breaker (FIX #10) ==========

class CircuitBreaker {
  private failures = 0;
  private lastFailure = 0;
  private state: "closed" | "open" | "half-open" = "closed";
  
  constructor(
    private threshold: number = 5,
    private resetTimeMs: number = 60000,
  ) {}

  canProceed(): boolean {
    if (this.state === "closed") return true;
    if (this.state === "open") {
      if (Date.now() - this.lastFailure > this.resetTimeMs) {
        this.state = "half-open";
        return true;
      }
      return false;
    }
    return true; // half-open: allow one request
  }

  recordSuccess() {
    this.failures = 0;
    this.state = "closed";
  }

  recordFailure() {
    this.failures++;
    this.lastFailure = Date.now();
    if (this.failures >= this.threshold) {
      this.state = "open";
      log.warn(`Circuit breaker OPEN after ${this.failures} consecutive failures`);
    }
  }

  getState() {
    return { state: this.state, failures: this.failures };
  }
}

const llmCircuitBreaker = new CircuitBreaker(5, 60000);

// ========== LLM-Guided Link Recommendation ==========

/**
 * Ask the LLM which links to explore next based on what data is still missing.
 * This is the key difference — the LLM sees the page content AND knows what's missing,
 * so it can intelligently recommend "go check /team for team members" etc.
 */
async function llmRecommendLinks(
  pageContent: string,
  pageUrl: string,
  allLinks: string[],
  missingFields: ExtractionField[],
  visitedUrls: Set<string>,
): Promise<string[]> {
  // Filter out already-visited URLs
  const unvisited = allLinks.filter(u => !visitedUrls.has(u));
  if (unvisited.length === 0) return [];

  // Cap at 30 candidates to keep the prompt small
  const candidates = unvisited.slice(0, 30);

  const prompt = `You are a web scraper deciding which pages to visit next.

I'm trying to extract these fields from a website, but I STILL NEED data for:
${missingFields.map(f => `- "${f.label}" (${f.type}): ${f.description}`).join("\n")}

I just scraped: ${pageUrl}

Here are internal links I found. Which ones are MOST LIKELY to contain the missing data?

CANDIDATE LINKS:
${candidates.map((u, i) => `${i + 1}. ${u}`).join("\n")}

Rules:
- Pick 1-5 links max that are most likely to have the MISSING fields.
- Prefer specific pages (/team, /about, /pricing, /portfolio, /contact) over generic ones.
- Skip blog posts, news articles, career pages, legal pages unless specifically relevant.
- If no links look useful, return an empty list.

Respond with ONLY a JSON array of the URL strings to visit (no numbers, no explanation):
["https://...", "https://..."]`;

  try {
    const response = await invokeLLM({
      messages: [{ role: "user", content: prompt }],
      maxTokens: 500,
    });

    const content = response.choices[0]?.message?.content;
    if (typeof content !== "string") return [];

    const cleaned = content.replace(/```(?:json)?\s*/g, "").replace(/```\s*/g, "").trim();
    const recommended: string[] = JSON.parse(cleaned);

    // Validate — only return URLs that are in our candidate list
    return recommended.filter(u => candidates.includes(u)).slice(0, 5);
  } catch (error) {
    log.warn("LLM link recommendation failed, falling back to heuristics:", error);
    // Fallback: use keyword scoring
    return pickRelevantPages(candidates, pageUrl, { fields: missingFields, instructions: "" }, 3);
  }
}

// ========== Directory Detection (Deep Crawl) ==========

/**
 * Detects if a page is a directory/listing of entities that each have their own dedicated
 * sub-page. This is the Sequoia pattern:
 * 
 *   /our-team/          → grid of 17 people, each linking to /people/{name}/
 *   /people/roelof-botha → full profile with email, LinkedIn, portfolio
 * 
 * When detected, returns ALL the profile URLs so we can deep-crawl every single one.
 */
interface DirectoryDetection {
  isDirectory: boolean;
  entityType: string;          // e.g. "team_member", "portfolio_company"
  profileUrls: string[];       // ALL individual profile URLs found
  entityLabel: string;         // e.g. "Team Members", "Portfolio Companies"
}

async function detectDirectory(
  pageContent: string,
  pageUrl: string,
  allLinks: string[],
  schema: ExtractionSchema,
): Promise<DirectoryDetection> {
  const text = extractText(pageContent, 6000);

  const prompt = `Analyze this webpage and determine if it is a DIRECTORY or LISTING PAGE — a page that shows a grid/list of entities (people, companies, products, etc.) where each entity has its own dedicated sub-page with more detail.

EXAMPLES OF DIRECTORY PAGES:
- A VC firm's "/team" page showing partners, each linking to "/people/john-doe"  
- A company's "/portfolio" page listing companies, each linking to "/portfolio/acme-corp"
- An agency's "/our-work" page showing clients, each linking to "/case-studies/client-name"

NON-DIRECTORY PAGES:
- An "About Us" page with a paragraph of text
- A blog post listing
- A homepage with mixed content
- A single person's profile page (this is the TARGET of a directory, not a directory itself)

URL: ${pageUrl}

INTERNAL LINKS FOUND ON THIS PAGE (first 80):
${allLinks.slice(0, 80).map((u, i) => `${i + 1}. ${u}`).join("\n")}

PAGE CONTENT (preview):
${text}

DATA I'M TRYING TO EXTRACT:
${schema.fields.map(f => `- ${f.label} (${f.type}): ${f.description}`).join("\n")}

${schema.instructions ? `USER'S FILTERING INSTRUCTIONS: ${schema.instructions}\nIMPORTANT: If the user specified a filter (e.g. "only partners", "only decision makers", "only C-suite"), apply it — only include profile URLs for entities matching the filter. If no filter is specified, include ALL profiles.` : "Include ALL profile/detail page URLs — do not skip any."}

If this IS a directory page, identify:
1. What type of entity is listed (e.g. "team_member", "portfolio_company")
2. ALL the individual profile/detail page URLs from the links above (applying user filter if specified)
3. A human label (e.g. "Team Members")

Respond with ONLY valid JSON (no markdown, no code fences):
{
  "is_directory": true/false,
  "entity_type": "team_member",
  "entity_label": "Team Members",
  "profile_urls": ["https://...", "https://..."]
}

If it is NOT a directory page, respond: {"is_directory": false, "entity_type": null, "entity_label": null, "profile_urls": []}`;

  try {
    const response = await invokeLLM({
      messages: [{ role: "user", content: prompt }],
      maxTokens: 8000, // Large to handle directories with 1000+ profile URLs
    });

    const content = response.choices[0]?.message?.content;
    if (typeof content !== "string") return { isDirectory: false, entityType: "", profileUrls: [], entityLabel: "" };

    const cleaned = content.replace(/```(?:json)?\s*/g, "").replace(/```\s*/g, "").trim();
    const parsed = JSON.parse(cleaned);

    if (parsed.is_directory && Array.isArray(parsed.profile_urls) && parsed.profile_urls.length > 0) {
      // Validate that the profile URLs are real links from the page
      const validUrls = parsed.profile_urls.filter((u: string) =>
        allLinks.some(link => link === u || link.includes(u) || u.includes(link))
      );

      log.info(`Directory detected: ${parsed.entity_label} — ${validUrls.length} profile pages found`);
      return {
        isDirectory: true,
        entityType: parsed.entity_type || "entity",
        profileUrls: validUrls.length > 0 ? validUrls : parsed.profile_urls,
        entityLabel: parsed.entity_label || "Entities",
      };
    }

    return { isDirectory: false, entityType: "", profileUrls: [], entityLabel: "" };
  } catch (error) {
    log.warn("Directory detection failed:", error);
    return { isDirectory: false, entityType: "", profileUrls: [], entityLabel: "" };
  }
}

/**
 * Deep crawl: scrape every individual profile page from a directory listing.
 * Each profile becomes its own EntityResult with the full extraction schema applied.
 * 
 * Concurrency-limited to avoid hammering the target site.
 */
async function deepCrawlProfiles(
  profileUrls: string[],
  schema: ExtractionSchema,
  options: {
    concurrency?: number;
    onProgress?: (msg: string) => void;
  } = {},
): Promise<EntityResult[]> {
  const { concurrency = 3, onProgress } = options;
  const results: EntityResult[] = [];
  let completed = 0;

  // Simple concurrency limiter
  let active = 0;
  const queue: Array<() => void> = [];
  const limit = <T>(fn: () => Promise<T>): Promise<T> => {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        active++;
        fn().then(resolve, reject).finally(() => {
          active--;
          if (queue.length > 0) queue.shift()!();
        });
      };
      if (active < concurrency) run();
      else queue.push(run);
    });
  };

  const promises = profileUrls.map((profileUrl) =>
    limit(async () => {
      try {
        const page = await fetchPage(profileUrl, true);
        if (!page.success || !page.content) {
          log.debug(`Failed to fetch profile: ${profileUrl}`);
          return;
        }

        const extraction = await extractWithSchema(page.content, profileUrl, schema);

        // Only include if we actually extracted something useful
        const hasData = Object.values(extraction.data).some(v =>
          v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0) && v !== ""
        );

        if (hasData) {
          results.push({
            sourceUrl: profileUrl,
            data: extraction.data,
            confidence: extraction.confidence,
          });
        }

        completed++;
        onProgress?.(`[${completed}/${profileUrls.length}] Scraped ${profileUrl.replace(/^https?:\/\/(www\.)?/, "").slice(0, 50)}`);
      } catch (error) {
        log.warn(`Profile extraction failed for ${profileUrl}:`, error);
        completed++;
      }
    })
  );

  await Promise.allSettled(promises);
  return results;
}

// ========== Main Extraction Pipeline (Recursive, LLM-Guided) ==========

/**
 * Recursively explores a website until all extraction fields are satisfied.
 * 
 * Flow:
 * 1. Fetch starting URL via Jina
 * 2. LLM extracts all fields + rates confidence
 * 3. LLM looks at discovered links and recommends which to explore for missing data
 * 4. Fetch recommended links, extract missing fields
 * 5. Repeat until all fields are high/medium confidence OR page budget exhausted
 * 
 * Key: Never visits the same URL twice. LLM drives the exploration, not dumb heuristics.
 */
export async function extractFromWebsite(
  url: string,
  schema: ExtractionSchema,
  options: {
    followLinks?: boolean;
    onProgress?: (msg: string) => void;
  } = {},
): Promise<ExtractionResult> {
  const { followLinks = true, onProgress } = options;
  const start = Date.now();

  // Normalize URL
  const normalizedUrl = url.startsWith("http") ? url : `https://${url}`;

  // Check circuit breaker
  if (!llmCircuitBreaker.canProceed()) {
    log.warn(`Circuit breaker open, skipping ${normalizedUrl}`);
    return {
      url: normalizedUrl, status: "error", data: {}, confidence: {},
      pagesScraped: 0, durationMs: Date.now() - start,
      error: "LLM circuit breaker open — too many consecutive failures",
    };
  }

  // State for the exploration loop
  const visitedUrls = new Set<string>();
  let data: Record<string, any> = {};
  let confidence: Record<string, "high" | "medium" | "low"> = {};
  const entities: EntityResult[] = [];
  // Initialize all fields as low confidence
  for (const f of schema.fields) {
    data[f.key] = f.type === "list" ? [] : null;
    confidence[f.key] = "low";
  }

  // Queue of URLs to explore (seed with the starting URL)
  const urlQueue: string[] = [normalizedUrl];
  // All discovered internal links across all pages
  let allDiscoveredLinks: string[] = [];

  // ========== Exploration Loop ==========
  // No page budget — keeps exploring until all fields are satisfied or no more relevant pages
  while (urlQueue.length > 0) {
    const currentUrl = urlQueue.shift()!;

    // Skip if already visited
    if (visitedUrls.has(currentUrl)) continue;
    visitedUrls.add(currentUrl);

    // Check if we still have fields that need data
    const missingFields = schema.fields.filter(f =>
      confidence[f.key] === "low" || confidence[f.key] === "medium"
    );
    const criticallyMissing = schema.fields.filter(f => confidence[f.key] === "low");

    // If all fields are high confidence, we're done
    if (criticallyMissing.length === 0 && missingFields.length === 0) {
      onProgress?.(`All ${schema.fields.length} fields satisfied after ${visitedUrls.size} pages`);
      break;
    }

    // Fetch the page
    onProgress?.(`[page ${visitedUrls.size}] Fetching ${currentUrl.replace(/^https?:\/\/(www\.)?/, "").slice(0, 50)}...`);
    const page = await fetchPage(currentUrl, true);
    if (!page.success || !page.content) {
      log.debug(`Failed to fetch ${currentUrl}, skipping`);
      continue;
    }

    // Extract fields from this page
    // On first page: extract ALL fields
    // On subsequent pages: only extract fields that are still low/medium confidence
    const fieldsToExtract = visitedUrls.size === 1
      ? schema.fields
      : schema.fields.filter(f => confidence[f.key] !== "high");

    if (fieldsToExtract.length === 0) break;

    onProgress?.(`[page ${visitedUrls.size}] Extracting ${fieldsToExtract.length} fields...`);
    const extraction = await extractWithSchema(
      page.content,
      currentUrl,
      { ...schema, fields: fieldsToExtract },
    );

    // Circuit breaker tracking
    const hasHighConf = Object.values(extraction.confidence).some(c => c === "high");
    if (hasHighConf) llmCircuitBreaker.recordSuccess();
    else if (visitedUrls.size === 1) llmCircuitBreaker.recordFailure();

    // Merge results — always upgrade, never downgrade
    const confOrder = { high: 3, medium: 2, low: 1 };
    for (const field of fieldsToExtract) {
      const newConf = extraction.confidence[field.key] || "low";
      const oldConf = confidence[field.key] || "low";

      if (confOrder[newConf] > confOrder[oldConf]) {
        data[field.key] = extraction.data[field.key];
        confidence[field.key] = newConf;
      } else if (newConf === oldConf && oldConf !== "high") {
        // Same confidence — merge lists, keep longer text
        if (field.type === "list") {
          const oldList = Array.isArray(data[field.key]) ? data[field.key] : [];
          const newList = Array.isArray(extraction.data[field.key]) ? extraction.data[field.key] : [];
          const merged = [...new Set([...oldList, ...newList])];
          if (merged.length > oldList.length) {
            data[field.key] = merged;
            // Upgrade to medium if we found more items
            if (merged.length > 0 && oldConf === "low") confidence[field.key] = "medium";
          }
        } else if (typeof extraction.data[field.key] === "string" && typeof data[field.key] === "string") {
          if (extraction.data[field.key].length > data[field.key].length) {
            data[field.key] = extraction.data[field.key];
          }
        }
      }
    }

    // Discover links from this page
    if (followLinks) {
      const newLinks = discoverLinks(page.content, currentUrl);
      const trulyNew = newLinks.filter(l => !visitedUrls.has(l) && !allDiscoveredLinks.includes(l));
      allDiscoveredLinks = [...allDiscoveredLinks, ...trulyNew];

      // ========== Directory Detection (Deep Crawl) ==========
      // Check if this page is a directory/listing with dedicated sub-pages
      // e.g. Sequoia's /our-team/ with links to /people/roelof-botha/
      // If detected, deep-crawl ALL profile pages and produce per-entity results
      
      if (newLinks.length >= 3) {
        const directory = await detectDirectory(page.content, currentUrl, newLinks, schema);

        if (directory.isDirectory && directory.profileUrls.length > 0) {
          // Check for pagination — large directories may span multiple listing pages
          // Look for "next page", "page 2", "load more" type links
          let allProfileUrls = [...directory.profileUrls];
          const paginationLinks = allLinks.filter(link => {
            const lower = link.toLowerCase();
            return (
              lower.includes("page=") || lower.includes("/page/") ||
              lower.includes("offset=") || lower.includes("?p=") ||
              lower.match(/[?&]page=\d+/) || lower.match(/\/page\/\d+/)
            );
          }).filter(l => !visitedUrls.has(l));

          // Crawl additional listing pages to find more profile URLs
          for (const pagLink of paginationLinks) {
            if (visitedUrls.has(pagLink)) continue;
            visitedUrls.add(pagLink);

            onProgress?.(`Checking additional listing page: ${pagLink.replace(/^https?:\/\/(www\.)?/, "").slice(0, 50)}`);
            const pagPage = await fetchPage(pagLink, true);
            if (!pagPage.success || !pagPage.content) continue;

            const pagLinks = discoverLinks(pagPage.content, pagLink);
            const pagDirectory = await detectDirectory(pagPage.content, pagLink, pagLinks, schema);
            if (pagDirectory.isDirectory && pagDirectory.profileUrls.length > 0) {
              const newProfiles = pagDirectory.profileUrls.filter(u => !allProfileUrls.includes(u));
              allProfileUrls.push(...newProfiles);
              log.info(`Pagination: found ${newProfiles.length} more profiles from ${pagLink}`);
            }
          }

          onProgress?.(`Directory found: ${directory.entityLabel} — deep crawling ${allProfileUrls.length} profile pages...`);
          log.info(`Deep crawl triggered: ${allProfileUrls.length} ${directory.entityType} profiles from ${currentUrl}`);

          // Deep crawl ALL profile pages — no cap
          const profileResults = await deepCrawlProfiles(
            allProfileUrls,
            schema,
            { concurrency: 5, onProgress },
          );

          // Store as entities on the result
          entities.push(...profileResults);

          // Mark all profile URLs as visited so we don't re-crawl them
          for (const pUrl of allProfileUrls) {
            visitedUrls.add(pUrl);
          }

          // Also merge the best data from profiles back into the main data
          // (this helps if some fields like firm description come from the main page
          //  and individual fields come from profiles)
          for (const entity of profileResults) {
            for (const field of schema.fields) {
              if (field.type === "list") {
                // For list fields, accumulate data from all entities
                const oldList = Array.isArray(data[field.key]) ? data[field.key] : [];
                const entityVal = entity.data[field.key];
                if (entityVal !== null && entityVal !== undefined) {
                  const newItems = Array.isArray(entityVal) ? entityVal : [entityVal];
                  const merged = [...new Set([...oldList, ...newItems])];
                  if (merged.length > oldList.length) {
                    data[field.key] = merged;
                    confidence[field.key] = "high";
                  }
                }
              }
              // For non-list fields, don't overwrite — each entity has its own version
              // and the summary data stays as the main result's data
            }
          }

          // If we got entities, mark person-level fields as high confidence
          if (entities.length > 0) {
            for (const f of schema.fields) {
              if (confidence[f.key] !== "high") {
                const anyEntityHas = entities.some(e => {
                  const v = e.data[f.key];
                  return v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0) && v !== "";
                });
                if (anyEntityHas) confidence[f.key] = "high";
              }
            }
          }

          // Skip regular link recommendation since we already deep-crawled
          continue;
        }
      }

      // ========== Regular Link Exploration ==========
      // Check if we still need more data
      const stillMissing = schema.fields.filter(f => confidence[f.key] === "low");
      const needsImprovement = schema.fields.filter(f => confidence[f.key] !== "high");

      if (stillMissing.length > 0 && trulyNew.length > 0) {
        // Ask the LLM which links to explore for the missing data
        onProgress?.(`${stillMissing.length} fields still missing — LLM picking next pages...`);
        const recommended = await llmRecommendLinks(
          page.content,
          currentUrl,
          allDiscoveredLinks.filter(l => !visitedUrls.has(l)),
          stillMissing,
          visitedUrls,
        );

        // Add recommended URLs to the front of the queue (highest priority first)
        for (const recUrl of recommended.reverse()) {
          if (!visitedUrls.has(recUrl) && !urlQueue.includes(recUrl)) {
            urlQueue.unshift(recUrl);
          }
        }

        log.debug(`LLM recommended ${recommended.length} links for ${stillMissing.length} missing fields`);
      } else if (needsImprovement.length > 0 && urlQueue.length === 0 && trulyNew.length > 0) {
        // No critically missing fields but some medium — try a couple more pages
        const bonus = await pickRelevantPages(
          trulyNew.filter(l => !visitedUrls.has(l)),
          currentUrl,
          { ...schema, fields: needsImprovement },
          2,
        );
        urlQueue.push(...bonus);
      }
    }
  }

  // ========== Final Assessment ==========
  const pagesScraped = visitedUrls.size;
  const hasData = Object.values(data).some(v =>
    v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0) && v !== "",
  ) || entities.length > 0;
  const allHigh = Object.values(confidence).every(c => c === "high");
  const anyLow = Object.values(confidence).some(c => c === "low");

  const status = !hasData ? "error" : anyLow ? "partial" : "success";

  if (entities.length > 0) {
    onProgress?.(`Done: ${pagesScraped} pages scraped, ${entities.length} individual profiles extracted`);
  } else {
    onProgress?.(`Done: ${pagesScraped} pages scraped, ${Object.values(confidence).filter(c => c === "high").length}/${schema.fields.length} fields high-confidence`);
  }

  return {
    url: normalizedUrl,
    status,
    data,
    confidence,
    pagesScraped,
    durationMs: Date.now() - start,
    entities: entities.length > 0 ? entities : undefined,
  };
}

// ========== Batch extraction with concurrency limiting (FIX #4) ==========

export async function extractBatch(
  urls: string[],
  schema: ExtractionSchema,
  options: {
    concurrency?: number;
    onProgress?: (completed: number, total: number, currentUrl: string) => void;
    onResult?: (result: ExtractionResult, index: number) => Promise<void>;
  } = {},
): Promise<ExtractionResult[]> {
  const { concurrency = 3, onProgress, onResult } = options;
  const results: ExtractionResult[] = [];

  // Simple concurrency limiter (FIX #4: was Promise.allSettled on 500 items)
  let active = 0;
  const queue: Array<() => void> = [];

  const limit = <T>(fn: () => Promise<T>): Promise<T> => {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        active++;
        fn()
          .then(resolve, reject)
          .finally(() => {
            active--;
            if (queue.length > 0) queue.shift()!();
          });
      };
      if (active < concurrency) run();
      else queue.push(run);
    });
  };

  const promises = urls.map((url, i) =>
    limit(async () => {
      const result = await extractFromWebsite(url, schema, {
        followLinks: true,
        onProgress: (msg) => log.debug(`[${i + 1}/${urls.length}] ${msg}`),
      });

      results[i] = result;
      onProgress?.(i + 1, urls.length, url);

      if (onResult) {
        await onResult(result, i);
      }

      return result;
    }),
  );

  await Promise.allSettled(promises);
  return results;
}
