import type { LogLevel } from "../config/env.js";
import type { LoggerPort } from "../ports/index.js";

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

/** Logger that writes JSON-ish lines to stderr (stdout belongs to MCP stdio). */
export const createStderrLogger = (level: LogLevel = "info"): LoggerPort => {
  const log =
    (lvl: Exclude<LogLevel, "silent">) => (message: string, meta?: Record<string, unknown>) => {
      if (ORDER[lvl] < ORDER[level]) return;
      const suffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : "";
      process.stderr.write(`[video-transcript-fetcher] ${lvl.toUpperCase()} ${message}${suffix}\n`);
    };
  return { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") };
};

export const silentLogger: LoggerPort = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
