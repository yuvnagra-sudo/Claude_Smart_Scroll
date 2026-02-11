/**
 * Structured Logger
 * Replaces 80+ emoji-heavy console.log calls with leveled, filterable logging.
 * Set LOG_LEVEL env var to: debug | info | warn | error (default: info)
 */

type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const MIN_LEVEL: LogLevel = (process.env.LOG_LEVEL as LogLevel) || "info";

const COLORS: Record<LogLevel, string> = {
  debug: "\x1b[36m", // cyan
  info: "\x1b[32m",  // green
  warn: "\x1b[33m",  // yellow
  error: "\x1b[31m", // red
};
const RESET = "\x1b[0m";

export function createLogger(module: string) {
  const log = (level: LogLevel, msg: string, data?: any) => {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[MIN_LEVEL]) return;

    const timestamp = new Date().toISOString().slice(11, 23);
    const color = COLORS[level];
    const prefix = `${timestamp} ${color}${level.toUpperCase().padEnd(5)}${RESET} [${module}]`;

    if (data !== undefined) {
      if (data instanceof Error) {
        console.log(`${prefix} ${msg}`, data.message);
        if (level === "error") console.log(data.stack);
      } else {
        console.log(`${prefix} ${msg}`, typeof data === "object" ? JSON.stringify(data) : data);
      }
    } else {
      console.log(`${prefix} ${msg}`);
    }
  };

  return {
    debug: (msg: string, data?: any) => log("debug", msg, data),
    info: (msg: string, data?: any) => log("info", msg, data),
    warn: (msg: string, data?: any) => log("warn", msg, data),
    error: (msg: string, data?: any) => log("error", msg, data),
  };
}

export type Logger = ReturnType<typeof createLogger>;
