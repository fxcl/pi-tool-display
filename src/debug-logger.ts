import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { resolvePiAgentDir } from "./agent-dir.js";
import { toRecord } from "./tool-metadata.js";

const DEFAULT_DEBUG_CONFIG_CACHE_TTL_MS = 1_000;

export interface ToolDisplayDebugPaths {
  configFile: string;
  debugDir: string;
  debugLogFile: string;
}

/**
 * Debug state belongs to the Pi agent directory, not to the installed package,
 * so it stays writable when the extension lives inside node_modules.
 */
export function getToolDisplayDebugPaths(env = process.env): ToolDisplayDebugPaths {
  const stateDir = join(resolvePiAgentDir(env), "extensions", "pi-tool-display");
  return {
    configFile: join(stateDir, "config.json"),
    debugDir: join(stateDir, "debug"),
    debugLogFile: join(stateDir, "debug", "debug.log"),
  };
}

const SECRET_VALUE_PATTERN = /\b(?:sk-[A-Za-z0-9_-]{12,}|[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{12,})\b/g;

interface ToolDisplayDebugLoggerFileSystem {
  existsSync: typeof existsSync;
  mkdirSync: typeof mkdirSync;
  readFileSync: typeof readFileSync;
  statSync: typeof statSync;
  appendFile: typeof appendFile;
}

export interface ToolDisplayDebugLoggerOptions {
  configFile?: string;
  debugDir?: string;
  debugLogFile?: string;
  cacheTtlMs?: number;
  now?: () => number;
  createDate?: () => Date;
  fileSystem?: ToolDisplayDebugLoggerFileSystem;
}

export interface ToolDisplayDebugLogger {
  log(message: string, error?: unknown): void;
  flush(): Promise<void>;
}

const DEFAULT_FILE_SYSTEM: ToolDisplayDebugLoggerFileSystem = {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  appendFile,
};

function redactMessage(value: string): string {
  return value.replace(SECRET_VALUE_PATTERN, "[REDACTED]");
}

export function createToolDisplayDebugLogger(options: ToolDisplayDebugLoggerOptions = {}): ToolDisplayDebugLogger {
  const defaults = getToolDisplayDebugPaths();
  const configFile = options.configFile ?? defaults.configFile;
  const debugDir = options.debugDir ?? defaults.debugDir;
  const debugLogFile = options.debugLogFile ?? defaults.debugLogFile;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_DEBUG_CONFIG_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  const createDate = options.createDate ?? (() => new Date());
  const fileSystem = options.fileSystem ?? DEFAULT_FILE_SYSTEM;

  let cachedDebugFingerprint: string | undefined;
  let cachedDebugEnabled = false;
  let cachedDebugCheckedAt = 0;
  let debugDirectoryReady = false;
  let writeQueue: Promise<void> = Promise.resolve();

  function getDebugConfigFingerprint(): string {
    try {
      const stats = fileSystem.statSync(configFile);
      return `${stats.mtimeMs}:${stats.size}`;
    } catch {
      return "missing";
    }
  }

  function isDebugEnabled(): boolean {
    const checkedAt = now();
    if (cachedDebugFingerprint !== undefined && checkedAt - cachedDebugCheckedAt < cacheTtlMs) {
      return cachedDebugEnabled;
    }

    cachedDebugCheckedAt = checkedAt;
    const fingerprint = getDebugConfigFingerprint();
    if (fingerprint === cachedDebugFingerprint) {
      return cachedDebugEnabled;
    }

    cachedDebugFingerprint = fingerprint;
    cachedDebugEnabled = false;
    try {
      if (!fileSystem.existsSync(configFile)) {
        return cachedDebugEnabled;
      }

      const rawConfig = JSON.parse(fileSystem.readFileSync(configFile, "utf8") as string) as unknown;
      cachedDebugEnabled = toRecord(rawConfig).debug === true;
      return cachedDebugEnabled;
    } catch {
      return cachedDebugEnabled;
    }
  }

  function ensureDebugDirectory(): void {
    if (debugDirectoryReady) {
      return;
    }

    fileSystem.mkdirSync(debugDir, { recursive: true });
    debugDirectoryReady = true;
  }

  function appendLine(line: string): Promise<void> {
    return fileSystem.appendFile(debugLogFile, line, "utf8");
  }

  return {
    log(message: string, error?: unknown): void {
      if (!isDebugEnabled()) {
        return;
      }

      try {
        ensureDebugDirectory();
        const errorText = error instanceof Error
          ? `${error.name}: ${error.message}`
          : error === undefined
            ? ""
            : String(error);
        const suffix = errorText ? ` ${redactMessage(errorText)}` : "";
        const line = `${createDate().toISOString()} ${redactMessage(message)}${suffix}\n`;
        writeQueue = writeQueue.then(
          () => appendLine(line),
          () => appendLine(line),
        );
        void writeQueue.catch(() => undefined);
      } catch (logError) {
        // Debug logging must never affect extension behavior.
        void logError;
      }
    },
    flush(): Promise<void> {
      return writeQueue.catch(() => undefined);
    },
  };
}

const defaultDebugLogger = createToolDisplayDebugLogger();

export function logToolDisplayDebug(message: string, error?: unknown): void {
  defaultDebugLogger.log(message, error);
}
