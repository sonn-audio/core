import { logBuffer } from '@/shared/logging/logBuffer';
import { problemLog } from '@/shared/logging/problemLog';
import type { LogLevel } from '@/types/logLevel';

/**
 * Minimal structured logger with hierarchical scopes and optional JSON output.
 * `spam` is below debug for very noisy traces.
 */
export type { LogLevel } from '@/types/logLevel';

const WEIGHTS: Record<LogLevel, number> = {
  spam: 5,
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  none: 100,
};

/**
 * The least a host wants on the console, whatever the saved setting says.
 *
 * The saved level starts at `none`: on a fresh installation nothing is written, which suits
 * someone who looks in the admin screen and not a program that runs this one and has only its
 * output to go by. That program sets this variable. The saved level still applies when it asks
 * for more than this; it cannot ask for less.
 */
export const LOG_LEVEL_ENV = 'SONN_LOG_LEVEL';

export function hostLogLevel(): LogLevel | null {
  const value = (process.env[LOG_LEVEL_ENV] ?? '').trim().toLowerCase();
  return value in WEIGHTS ? (value as LogLevel) : null;
}

/** The level to log at for a saved or chosen level: that one, or the host's when it asks for more. */
export function effectiveLogLevel(level: LogLevel): LogLevel {
  const floor = hostLogLevel();
  return floor && WEIGHTS[floor] < WEIGHTS[level] ? floor : level;
}

/**
 * What the admin screen's log keeps when nobody has asked for anything: enough to read back what
 * the server did, without the debug lines that would push it out again in seconds.
 */
const KEPT_LEVEL: LogLevel = 'info';

interface LoggerConfig {
  /** What is written to the console. */
  level: LogLevel;
  /** How many are reading the log as it comes. While anyone is, every line is kept for them. */
  watchers: number;
  json: boolean;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

export interface LoggerOptions {
  level?: LogLevel;
  json?: boolean;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

export type LogContext = Record<string, unknown>;

class LogManager {
  private readonly config: LoggerConfig = {
    level: 'info',
    watchers: 0,
    json: false,
    stdout: process.stdout,
    stderr: process.stderr,
  };

  public configure(options: LoggerOptions): void {
    this.config.level = options.level ?? this.config.level;
    this.config.json = options.json ?? this.config.json;
    this.config.stdout = options.stdout ?? this.config.stdout;
    this.config.stderr = options.stderr ?? this.config.stderr;
  }

  public create(component: string, ...scopes: string[]): ComponentLogger {
    return new ComponentLogger(this.config, [component, ...scopes]);
  }

  /**
   * Someone opens the log to read along. Until they let go, every line reaches the log's buffer,
   * down to the noisiest: what they see is theirs to filter. The saved level is not touched, so
   * the server goes back to what it was the moment the last reader leaves.
   */
  public watch(): () => void {
    this.config.watchers += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.config.watchers = Math.max(0, this.config.watchers - 1);
    };
  }
}

export const logManager = new LogManager();

/**
 * Creates a scoped logger using the global configuration.
 */
export function createLogger(component: string, ...scopes: string[]): ComponentLogger {
  return logManager.create(component, ...scopes);
}

/**
 * Logger instance bound to a set of scopes (component names).
 */
export class ComponentLogger {
  constructor(
    private readonly config: LoggerConfig,
    private readonly scopes: string[],
  ) {}

  public debug(message: string, context?: LogContext): void {
    this.write('debug', message, context);
  }

  public spam(message: string, context?: LogContext): void {
    this.write('spam', message, context);
  }

  public info(message: string, context?: LogContext): void {
    this.write('info', message, context);
  }

  public warn(message: string, context?: LogContext): void {
    this.write('warn', message, context);
  }

  public error(message: string, context?: LogContext): void {
    this.write('error', message, context);
  }

  public isEnabled(level: LogLevel): boolean {
    return this.toConsole(level) || this.toBuffer(level);
  }

  private toConsole(level: LogLevel): boolean {
    return WEIGHTS[level] >= WEIGHTS[this.config.level];
  }

  /** The log the admin screen shows keeps its own counsel: see `KEPT_LEVEL` and `watch`. */
  private toBuffer(level: LogLevel): boolean {
    return this.config.watchers > 0 || WEIGHTS[level] >= WEIGHTS[KEPT_LEVEL];
  }

  private write(level: LogLevel, message: string, context?: LogContext): void {
    // What went wrong is kept whatever the level is: see `problemLog`.
    if (level === 'warn' || level === 'error') {
      problemLog.record(level, this.scopes.join('|'), message, context, this.formatContext(context).trim());
    }
    const toConsole = this.toConsole(level);
    const toBuffer = this.toBuffer(level);
    if (!toConsole && !toBuffer) {
      return;
    }

    const payload = this.config.json
      ? this.formatJson(level, message, context)
      : this.formatLine(level, message, context);

    if (toConsole) {
      const stream = level === 'error' ? this.config.stderr : this.config.stdout;
      stream.write(`${payload}\n`);
    }
    if (toBuffer) {
      logBuffer.append(payload);
    }
  }

  private formatLine(level: LogLevel, message: string, context?: LogContext): string {
    const ts = new Date().toISOString();
    const scope = this.scopes.join('|');
    const ctx = this.formatContext(context);
    return `[${ts}][${level.toUpperCase()}][${scope}]${ctx} ${message}`;
  }

  private formatJson(level: LogLevel, message: string, context?: LogContext): string {
    return JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      scopes: this.scopes,
      message,
      context: context ?? {},
    });
  }

  private formatContext(context?: LogContext): string {
    if (!context || Object.keys(context).length === 0) return '';
    const entries = Object.entries(context)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => `${key}=${this.stringifyValue(value)}`)
      .join(' ');
    return ` [${entries}]`;
  }

  private stringifyValue(value: unknown): string {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'string') {
      if (value.length === 0) return '""';
      if (/[\s"\\[\]]/.test(value)) return JSON.stringify(value);
      return value;
    }
    // An error has no fields of its own to list: without this it was written as `{}`.
    if (value instanceof Error) {
      return this.stringifyValue(value.message || value.name);
    }
    if (typeof value === 'object') {
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    }
    return String(value);
  }
}
