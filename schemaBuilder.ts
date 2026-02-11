/**
 * Schema Builder
 * 
 * Interprets user chat messages to build an ExtractionSchema.
 * This is the "intelligence" behind the chat-driven UX — the user describes
 * what they want in natural language, and this converts it to structured fields.
 * 
 * Uses Claude for the schema interpretation since it's a reasoning-heavy task
 * that only runs once per conversation (not per URL).
 */

import { invokeLLM } from "../_core/claudeLLM";
import type { ExtractionField, ExtractionSchema } from "./scrapeEngine";
import { createLogger } from "../logger";

const log = createLogger("SchemaBuilder");

/**
 * Build an extraction schema from a conversation history.
 * Call this after the user has described what they want to extract.
 */
export async function buildSchemaFromChat(
  messages: Array<{ role: string; content: string }>,
): Promise<ExtractionSchema> {
  const conversationText = messages
    .map(m => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
    .join("\n");

  const prompt = `You are an expert at understanding data extraction requests. Based on this conversation, determine exactly what data fields the user wants extracted from websites.

CONVERSATION:
${conversationText}

Your job: Create a precise extraction schema with the fields the user wants.

Common fields you might infer (only include what's relevant):
- company_description (text): What the company does
- team_members (list): Names and titles of team/staff
- leadership (list): CEOs, founders, C-suite executives
- emails (list): Contact email addresses found on site
- phone_numbers (list): Phone numbers found on site
- pricing (text): Pricing plans, costs, subscription tiers
- products_services (list): Products or services offered
- tech_stack (list): Technologies, frameworks, languages used
- location (text): Headquarters, office locations
- social_links (list): Social media profile URLs
- founded_year (text): Year the company was established
- company_size (text): Number of employees, team size
- funding_info (text): Funding rounds, investors, amounts
- investment_focus (text): Sectors, stages, thesis (for VCs)
- portfolio_companies (list): Portfolio/investment companies (for VCs)
- customers (list): Notable customers or clients
- competitors (list): Known competitors mentioned
- revenue (text): Revenue or financial information
- industry (text): Industry or sector classification

Be thorough — include anything the user implied even if not explicitly stated.
Include 3-8 fields depending on what the user asked for.
Write detailed descriptions that help an LLM extract accurately.

Respond with ONLY a valid JSON object (no markdown, no code fences):
{
  "fields": [
    {
      "key": "field_name_in_snake_case",
      "label": "Human Readable Label",
      "type": "text|list|number|boolean",
      "description": "Detailed description of what to extract, including examples of what this might look like on a webpage"
    }
  ],
  "instructions": "Any special extraction instructions based on what the user said"
}`;

  try {
    const response = await invokeLLM({
      messages: [{ role: "user", content: prompt }],
    });

    const content = response.choices[0]?.message?.content;
    if (typeof content !== "string") {
      throw new Error("No content in schema builder response");
    }

    const cleaned = content.replace(/```(?:json)?\s*/g, "").replace(/```\s*/g, "").trim();
    const parsed = JSON.parse(cleaned);

    // Validate the schema
    if (!parsed.fields || !Array.isArray(parsed.fields) || parsed.fields.length === 0) {
      throw new Error("Schema has no fields");
    }

    for (const field of parsed.fields) {
      if (!field.key || !field.label || !field.type || !field.description) {
        throw new Error(`Invalid field: ${JSON.stringify(field)}`);
      }
      if (!["text", "list", "number", "boolean"].includes(field.type)) {
        field.type = "text"; // Default to text for invalid types
      }
    }

    log.info(`Schema built: ${parsed.fields.length} fields`, parsed.fields.map((f: any) => f.key));
    return parsed as ExtractionSchema;
  } catch (error) {
    log.error("Schema builder failed, using defaults:", error);
    return getDefaultSchema();
  }
}

/**
 * Generate a chat response that confirms the schema with the user.
 */
export async function generateChatResponse(
  messages: Array<{ role: string; content: string }>,
  schema: ExtractionSchema | null,
  phase: "initial" | "refining" | "awaiting_urls" | "scraping" | "done",
): Promise<string> {
  const lastUserMsg = [...messages].reverse().find(m => m.role === "user")?.content || "";

  const prompt = `You are ScraperAI, a smart web scraping assistant. You're having a conversation with a user who wants to extract data from websites.

Current phase: ${phase}
${schema ? `Current extraction schema: ${JSON.stringify(schema.fields.map(f => f.label))}` : "No schema yet."}

Conversation so far:
${messages.slice(-6).map(m => `${m.role}: ${m.content}`).join("\n")}

The user just said: "${lastUserMsg}"

Respond naturally and concisely (2-3 sentences max). Your goals by phase:
- "initial": Figure out what data they want to extract. Ask what fields they need.
- "refining": They've described some fields. Ask if they want to add more or if they're ready.
- "awaiting_urls": Tell them to paste their website URLs.
- "scraping": Acknowledge progress.
- "done": Summarize what was extracted and offer next steps (export, add more URLs, modify fields).

Be direct and helpful. Don't be verbose. Use bold (**text**) sparingly for emphasis.

Respond with just the message text, nothing else.`;

  try {
    const response = await invokeLLM({
      messages: [{ role: "user", content: prompt }],
      maxTokens: 200,
    });

    return response.choices[0]?.message?.content as string || "How can I help you with web scraping?";
  } catch {
    // Fallback responses if LLM fails
    switch (phase) {
      case "initial": return "What data would you like to extract from websites? I can pull things like team members, emails, pricing, company descriptions, and more.";
      case "refining": return "Got it. Anything else you want me to look for, or are you ready to paste URLs?";
      case "awaiting_urls": return "Ready! Paste your website URLs — one per line works best.";
      case "done": return "Extraction complete! You can export the results as CSV, add more URLs, or modify the extraction fields.";
      default: return "How can I help?";
    }
  }
}

/**
 * Determine the conversation phase based on messages.
 */
export function detectPhase(
  messages: Array<{ role: string; content: string }>,
  hasSchema: boolean,
  hasResults: boolean,
): "initial" | "refining" | "awaiting_urls" | "done" {
  if (hasResults) return "done";
  if (!hasSchema) {
    const userMessages = messages.filter(m => m.role === "user");
    if (userMessages.length === 0) return "initial";
    // Check if user has described any extraction fields
    const allText = userMessages.map(m => m.content).join(" ").toLowerCase();
    const fieldKeywords = /team|email|phone|price|product|invest|tech|leader|address|linkedin|founded|social|descri|about|scrape|extract|find|get|collect|pull|name|title|service|size|fund|portfolio/;
    return fieldKeywords.test(allText) ? "refining" : "initial";
  }
  return "awaiting_urls";
}

/**
 * Check if a message contains URLs.
 */
export function extractUrlsFromMessage(text: string): string[] {
  const urlRegex = /(?:https?:\/\/)?(?:www\.)?[-a-zA-Z0-9@:%._+~#=]{1,256}\.[a-zA-Z0-9()]{1,6}\b(?:[-a-zA-Z0-9()@:%_+.~#?&/=]*)/g;
  const matches = text.match(urlRegex) || [];
  return matches.map(u => u.startsWith("http") ? u : `https://${u}`);
}

/**
 * Default fallback schema.
 */
function getDefaultSchema(): ExtractionSchema {
  return {
    fields: [
      { key: "company_description", label: "Company Description", type: "text", description: "A brief description of what the company does, their mission, or value proposition" },
      { key: "products_services", label: "Products/Services", type: "list", description: "List of products, services, or solutions the company offers" },
      { key: "emails", label: "Contact Emails", type: "list", description: "Email addresses found on the website (contact, sales, info, etc.)" },
      { key: "location", label: "Location", type: "text", description: "Company headquarters or office location" },
    ],
    instructions: "Extract basic company information",
  };
}

// ========== Pre-built Templates ==========

export const SCHEMA_TEMPLATES: Record<string, ExtractionSchema> = {
  "vc-intelligence": {
    fields: [
      { key: "firm_description", label: "Firm Description", type: "text", description: "Description of the VC firm, their mission, and investment philosophy" },
      { key: "investment_thesis", label: "Investment Thesis", type: "text", description: "The firm's investment thesis, focus areas, and what they look for in companies" },
      { key: "investment_stages", label: "Investment Stages", type: "list", description: "Stages they invest in: Pre-Seed, Seed, Series A, Series B, Growth, Late Stage, etc." },
      { key: "team_members", label: "Team Members", type: "list", description: "Names and titles of partners, principals, associates, and other team members" },
      { key: "portfolio_companies", label: "Portfolio Companies", type: "list", description: "Names of companies in their portfolio / investment track record" },
      { key: "aum", label: "AUM / Fund Size", type: "text", description: "Assets under management, fund size, or total capital under management" },
      { key: "sector_focus", label: "Sector Focus", type: "list", description: "Industries and sectors they focus on: SaaS, AI, FinTech, HealthTech, etc." },
      { key: "location", label: "Headquarters", type: "text", description: "Office location or headquarters" },
    ],
    instructions: "Focus on extracting investment-relevant information. For team members, prioritize partners and decision-makers.",
  },

  "lead-enrichment": {
    fields: [
      { key: "company_description", label: "Company Description", type: "text", description: "What the company does in 1-2 sentences" },
      { key: "leadership", label: "Leadership", type: "list", description: "CEO, founders, C-suite executives with their titles" },
      { key: "emails", label: "Email Addresses", type: "list", description: "All contact email addresses found on the site" },
      { key: "phone_numbers", label: "Phone Numbers", type: "list", description: "Phone numbers found on contact page or footer" },
      { key: "company_size", label: "Company Size", type: "text", description: "Number of employees or team size" },
      { key: "location", label: "Location", type: "text", description: "Headquarters or main office location" },
      { key: "social_links", label: "Social Links", type: "list", description: "LinkedIn, Twitter, Facebook, Instagram profile URLs" },
      { key: "industry", label: "Industry", type: "text", description: "Primary industry or business category" },
    ],
    instructions: "Prioritize contact information and company basics for sales outreach.",
  },

  "saas-profiling": {
    fields: [
      { key: "company_description", label: "Product Description", type: "text", description: "What the product/service does and who it's for" },
      { key: "pricing", label: "Pricing", type: "text", description: "Pricing tiers, plans, costs. Include all plan names and prices." },
      { key: "features", label: "Key Features", type: "list", description: "Main product features and capabilities" },
      { key: "tech_stack", label: "Tech Stack", type: "list", description: "Technologies, frameworks, integrations mentioned" },
      { key: "target_audience", label: "Target Audience", type: "text", description: "Who the product is built for (enterprise, SMB, developers, etc.)" },
      { key: "integrations", label: "Integrations", type: "list", description: "Third-party integrations and connected platforms" },
      { key: "customer_logos", label: "Notable Customers", type: "list", description: "Customer logos, testimonials, or case study companies mentioned" },
    ],
    instructions: "Focus on product capabilities, pricing structure, and competitive positioning.",
  },

  "competitive-analysis": {
    fields: [
      { key: "company_description", label: "Company Overview", type: "text", description: "Brief description of the company and what they do" },
      { key: "value_proposition", label: "Value Proposition", type: "text", description: "Their main selling point or unique value proposition" },
      { key: "pricing", label: "Pricing", type: "text", description: "Pricing structure, plans, and costs" },
      { key: "features", label: "Features", type: "list", description: "Key product features and capabilities" },
      { key: "target_market", label: "Target Market", type: "text", description: "Who they sell to — industry, company size, use case" },
      { key: "differentiators", label: "Differentiators", type: "list", description: "What makes them different from competitors, unique selling points" },
    ],
    instructions: "Extract information useful for competitive analysis and positioning.",
  },
};
