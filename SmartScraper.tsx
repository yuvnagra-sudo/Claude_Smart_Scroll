/**
 * Smart Scraper Page
 * 
 * Chat-driven interface for defining extraction schemas and scraping websites.
 * Left panel: Chat with AI to describe what to extract
 * Right panel: Real-time results table with export
 */

import { useState, useRef, useEffect, useCallback } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "sonner";
import {
  Send,
  Globe,
  Download,
  Zap,
  Loader2,
  Check,
  X,
  Plus,
  Trash2,
  Table2,
  Play,
  FileText,
  LayoutTemplate,
} from "lucide-react";

// ========== Types ==========

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

interface ScrapeResultRow {
  id?: number;
  url: string;
  status: "success" | "partial" | "error";
  data: Record<string, any>;
  confidence: Record<string, string>;
  pagesScraped?: number;
  durationMs?: number;
  error?: string;
}

interface SchemaField {
  key: string;
  label: string;
  type: string;
}

// ========== Component ==========

export default function SmartScraper() {
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      role: "assistant",
      content:
        "Hey! I'm your smart scraper. Tell me what data you want to pull from websites — things like **team members, emails, pricing, tech stack, company descriptions, investment info** — whatever you need.\n\nWhat should I look for?",
    },
  ]);
  const [input, setInput] = useState("");
  const [jobId, setJobId] = useState<number | null>(null);
  const [schema, setSchema] = useState<SchemaField[]>([]);
  const [results, setResults] = useState<ScrapeResultRow[]>([]);
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState({ current: 0, total: 0, currentUrl: "" });

  const chatEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const eventSourceRef = useRef<EventSource | null>(null);

  // tRPC mutations
  const chatMutation = trpc.scrape.chat.useMutation();
  const exportMutation = trpc.scrape.exportCSV.useMutation();
  const templateMutation = trpc.scrape.useTemplate.useMutation();
  const templatesQuery = trpc.scrape.listTemplates.useQuery();

  // Scroll chat to bottom
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  // SSE connection for real-time results
  const connectSSE = useCallback((id: number) => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
    }

    const es = new EventSource(`/api/scrape/${id}/stream`);
    eventSourceRef.current = es;

    es.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);

        if (data.type === "result") {
          setResults((prev) => {
            // Avoid duplicates
            if (prev.some((r) => r.url === data.url)) return prev;
            return [...prev, data];
          });
        }

        if (data.type === "job") {
          setProgress({
            current: data.processedCount || 0,
            total: data.urlCount || 0,
            currentUrl: data.currentUrl || "",
          });
          if (data.status === "completed" || data.status === "failed") {
            setIsProcessing(false);
          }
        }

        if (data.type === "done") {
          setIsProcessing(false);
          if (data.status === "completed") {
            setMessages((prev) => [
              ...prev,
              {
                role: "assistant",
                content: `Done! Scraped **${data.processedCount} sites**. Check the results table — you can export to CSV anytime.`,
              },
            ]);
          }
          es.close();
        }
      } catch (err) {
        console.error("SSE parse error:", err);
      }
    };

    es.onerror = () => {
      // Will auto-reconnect, or we close it when done
    };

    return () => es.close();
  }, []);

  // Clean up SSE on unmount
  useEffect(() => {
    return () => {
      eventSourceRef.current?.close();
    };
  }, []);

  // ========== Send Chat Message ==========

  const sendMessage = async () => {
    const text = input.trim();
    if (!text || chatMutation.isPending) return;

    setInput("");
    setMessages((prev) => [...prev, { role: "user", content: text }]);

    try {
      const result = await chatMutation.mutateAsync({
        jobId: jobId ?? undefined,
        message: text,
      });

      if (result.jobId && !jobId) {
        setJobId(result.jobId);
      }

      if (result.schema?.fields) {
        setSchema(result.schema.fields);
      }

      setMessages((prev) => [...prev, { role: "assistant", content: result.response }]);

      if (result.scrapingStarted && result.jobId) {
        setIsProcessing(true);
        connectSSE(result.jobId);
      }
    } catch (err) {
      toast.error("Failed to send message");
      setMessages((prev) => [
        ...prev,
        { role: "assistant", content: "Sorry, something went wrong. Please try again." },
      ]);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  };

  // ========== Template Selection ==========

  const selectTemplate = async (templateId: string) => {
    try {
      const result = await templateMutation.mutateAsync({
        jobId: jobId ?? undefined,
        templateId,
      });

      if (result.jobId && !jobId) setJobId(result.jobId);
      if (result.schema?.fields) setSchema(result.schema.fields);

      setMessages((prev) => [
        ...prev,
        { role: "user", content: `Use the ${templateId.replace(/-/g, " ")} template` },
        {
          role: "assistant",
          content: `Template loaded with **${result.schema.fields.length} fields**: ${result.schema.fields.map((f) => f.label).join(", ")}.\n\nNow paste your website URLs — one per line.`,
        },
      ]);
    } catch {
      toast.error("Failed to load template");
    }
  };

  // ========== Export ==========

  const exportCSV = async () => {
    if (!jobId) return;
    try {
      const result = await exportMutation.mutateAsync({ jobId });
      const blob = new Blob([result.csv], { type: "text/csv" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = result.fileName;
      a.click();
      URL.revokeObjectURL(url);
      toast.success(`Exported ${result.resultCount} results`);
    } catch {
      toast.error("Export failed");
    }
  };

  // ========== Clear ==========

  const clearAll = () => {
    setResults([]);
    setSchema([]);
    setJobId(null);
    setIsProcessing(false);
    eventSourceRef.current?.close();
    setMessages([
      {
        role: "assistant",
        content: "Fresh start! What data do you want to extract from websites this time?",
      },
    ]);
  };

  // ========== Render Helpers ==========

  const renderMarkdown = (text: string) => {
    const parts = text.split(/(\*\*[^*]+\*\*)/g);
    return parts.map((part, i) => {
      if (part.startsWith("**") && part.endsWith("**")) {
        return (
          <strong key={i} className="font-semibold text-foreground">
            {part.slice(2, -2)}
          </strong>
        );
      }
      return part.split("\n").map((line, j) => (
        <span key={`${i}-${j}`}>
          {j > 0 && <br />}
          {line}
        </span>
      ));
    });
  };

  // ========== Layout ==========

  return (
    <div className="flex h-screen bg-background text-foreground">
      {/* Sidebar: Chat */}
      <div className="w-[400px] min-w-[400px] border-r flex flex-col">
        {/* Header */}
        <div className="p-4 border-b flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-primary flex items-center justify-center">
              <Zap className="w-4 h-4 text-primary-foreground" />
            </div>
            <span className="font-bold text-lg">ScraperAI</span>
            <Badge variant="secondary" className="text-xs">
              Pro
            </Badge>
          </div>
          <div className="flex gap-1">
            {results.length > 0 && (
              <Button variant="ghost" size="sm" onClick={exportCSV} disabled={exportMutation.isPending}>
                <Download className="w-4 h-4 mr-1" />
                CSV
              </Button>
            )}
            {results.length > 0 && (
              <Button variant="ghost" size="sm" onClick={clearAll} className="text-destructive">
                <Trash2 className="w-4 h-4" />
              </Button>
            )}
          </div>
        </div>

        {/* Templates Quick Access */}
        {schema.length === 0 && (
          <div className="p-3 border-b">
            <p className="text-xs text-muted-foreground mb-2 font-medium">Quick start templates:</p>
            <div className="flex flex-wrap gap-1.5">
              {(templatesQuery.data || []).map((t) => (
                <Button
                  key={t.id}
                  variant="outline"
                  size="sm"
                  className="text-xs h-7"
                  onClick={() => selectTemplate(t.id)}
                  disabled={templateMutation.isPending}
                >
                  <LayoutTemplate className="w-3 h-3 mr-1" />
                  {t.name}
                </Button>
              ))}
            </div>
          </div>
        )}

        {/* Schema display */}
        {schema.length > 0 && (
          <div className="p-3 border-b">
            <p className="text-xs text-muted-foreground mb-1.5">Extracting:</p>
            <div className="flex flex-wrap gap-1">
              {schema.map((f) => (
                <Badge key={f.key} variant="secondary" className="text-xs">
                  {f.label}
                </Badge>
              ))}
            </div>
          </div>
        )}

        {/* Chat Messages */}
        <ScrollArea className="flex-1 p-4">
          <div className="flex flex-col gap-3">
            {messages.map((msg, i) => (
              <div
                key={i}
                className={`max-w-[85%] px-4 py-2.5 text-sm leading-relaxed ${
                  msg.role === "user"
                    ? "self-end bg-primary text-primary-foreground rounded-[16px_16px_4px_16px]"
                    : "self-start bg-muted rounded-[16px_16px_16px_4px]"
                }`}
              >
                {renderMarkdown(msg.content)}
              </div>
            ))}
            {(chatMutation.isPending || isProcessing) && (
              <div className="self-start bg-muted rounded-[16px_16px_16px_4px] px-4 py-2.5 text-sm flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin" />
                {isProcessing ? (
                  <span>
                    Scraping{" "}
                    <span className="font-medium text-primary">
                      {progress.currentUrl?.replace(/^https?:\/\/(www\.)?/, "").slice(0, 30)}
                    </span>
                    ... ({progress.current}/{progress.total})
                  </span>
                ) : (
                  "Thinking..."
                )}
              </div>
            )}
            <div ref={chatEndRef} />
          </div>
        </ScrollArea>

        {/* Chat Input */}
        <div className="p-3 border-t flex gap-2">
          <Input
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              schema.length === 0
                ? "What data should I extract?"
                : results.length > 0
                  ? "Add more URLs or ask anything..."
                  : "Paste URLs here..."
            }
            disabled={chatMutation.isPending}
          />
          <Button
            onClick={sendMessage}
            disabled={!input.trim() || chatMutation.isPending}
            size="icon"
          >
            <Send className="w-4 h-4" />
          </Button>
        </div>
      </div>

      {/* Main: Results */}
      <div className="flex-1 flex flex-col overflow-hidden">
        {/* Results Header */}
        <div className="p-5 border-b flex items-center justify-between">
          <div>
            <h2 className="text-lg font-bold">
              {results.length > 0 ? "Extraction Results" : "Results"}
            </h2>
            <p className="text-sm text-muted-foreground">
              {results.length > 0
                ? `${results.length} site${results.length !== 1 ? "s" : ""} scraped · ${schema.length} fields`
                : "Tell me what to extract in the chat, then paste your URLs"}
            </p>
          </div>
        </div>

        {/* Results Body */}
        <div className="flex-1 overflow-auto p-5">
          {results.length === 0 && !isProcessing ? (
            /* Empty State */
            <div className="flex flex-col items-center justify-center h-full gap-6 opacity-50">
              <div className="w-20 h-20 rounded-2xl bg-muted border-2 border-dashed flex items-center justify-center">
                <Table2 className="w-8 h-8" />
              </div>
              <div className="text-center">
                <p className="text-base font-semibold mb-2">No results yet</p>
                <p className="text-sm text-muted-foreground max-w-md">
                  Use the chat to tell me what data to extract, then paste a list of website URLs.
                </p>
              </div>
              <div className="flex gap-8 mt-4">
                {[
                  { icon: "💬", label: "Describe fields" },
                  { icon: "🔗", label: "Paste URLs" },
                  { icon: "📊", label: "Get results" },
                ].map((step, i) => (
                  <div key={i} className="text-center">
                    <div className="text-2xl mb-1">{step.icon}</div>
                    <div className="text-xs font-medium">{step.label}</div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <>
              {/* Progress Bar */}
              {isProcessing && (
                <div className="mb-5 p-4 bg-muted rounded-lg border">
                  <div className="flex justify-between mb-2 text-sm">
                    <span className="font-medium">
                      <span className="text-primary">Scraping:</span>{" "}
                      {progress.currentUrl?.replace(/^https?:\/\/(www\.)?/, "").slice(0, 45)}
                    </span>
                    <span className="text-muted-foreground">
                      {progress.current}/{progress.total}
                    </span>
                  </div>
                  <div className="h-1 bg-border rounded-full overflow-hidden">
                    <div
                      className="h-full bg-primary rounded-full transition-all duration-500"
                      style={{ width: `${progress.total ? (progress.current / progress.total) * 100 : 0}%` }}
                    />
                  </div>
                </div>
              )}

              {/* Results Table */}
              <div className="overflow-x-auto rounded-lg border">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-muted/50">
                      <th className="text-left p-3 font-medium text-muted-foreground text-xs uppercase tracking-wider sticky left-0 bg-muted/50">
                        URL
                      </th>
                      <th className="text-center p-3 font-medium text-muted-foreground text-xs uppercase tracking-wider">
                        Status
                      </th>
                      {schema.map((f) => (
                        <th
                          key={f.key}
                          className="text-left p-3 font-medium text-muted-foreground text-xs uppercase tracking-wider min-w-[200px]"
                        >
                          {f.label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {results.map((row, i) => (
                      <tr key={i} className="border-t hover:bg-muted/30 transition-colors">
                        <td className="p-3 sticky left-0 bg-background">
                          <div className="flex items-center gap-1.5">
                            <Globe className="w-3.5 h-3.5 text-muted-foreground flex-shrink-0" />
                            <a
                              href={row.url}
                              target="_blank"
                              rel="noopener"
                              className="text-primary hover:underline font-mono text-xs truncate max-w-[200px]"
                            >
                              {row.url.replace(/^https?:\/\/(www\.)?/, "").slice(0, 35)}
                            </a>
                          </div>
                        </td>
                        <td className="p-3 text-center">
                          <Badge
                            variant={row.status === "success" ? "default" : row.status === "error" ? "destructive" : "secondary"}
                            className="text-xs"
                          >
                            {row.status === "success" && <Check className="w-3 h-3 mr-1" />}
                            {row.status === "error" && <X className="w-3 h-3 mr-1" />}
                            {row.status}
                          </Badge>
                        </td>
                        {schema.map((f) => (
                          <td key={f.key} className="p-3 max-w-[300px]">
                            {Array.isArray(row.data[f.key]) ? (
                              <div className="flex flex-wrap gap-1">
                                {(row.data[f.key] as string[]).slice(0, 5).map((item, j) => (
                                  <Badge key={j} variant="outline" className="text-xs font-normal">
                                    {typeof item === "string" ? item.slice(0, 50) : String(item)}
                                  </Badge>
                                ))}
                                {(row.data[f.key] as any[]).length > 5 && (
                                  <Badge variant="outline" className="text-xs">
                                    +{(row.data[f.key] as any[]).length - 5} more
                                  </Badge>
                                )}
                              </div>
                            ) : (
                              <span className={row.data[f.key] ? "" : "text-muted-foreground"}>
                                {row.data[f.key]
                                  ? String(row.data[f.key]).slice(0, 120)
                                  : "—"}
                              </span>
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Stats Footer */}
              {!isProcessing && results.length > 0 && (
                <div className="mt-5 p-4 bg-muted rounded-lg border flex items-center gap-8 text-sm">
                  <div>
                    <span className="text-muted-foreground">Sites: </span>
                    <span className="font-bold">{results.length}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground">Fields: </span>
                    <span className="font-bold">{schema.length}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground">Success: </span>
                    <span className="font-bold text-green-500">
                      {Math.round(
                        (results.filter((r) => r.status === "success").length / results.length) * 100
                      )}
                      %
                    </span>
                  </div>
                  <div className="ml-auto">
                    <Button onClick={exportCSV} disabled={exportMutation.isPending} size="sm">
                      <Download className="w-4 h-4 mr-1.5" />
                      Download CSV
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
