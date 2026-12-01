/**
 * Structured server logs with their own date.
 *
 * Webflow Cloud shows a clock time for each line, but the date is not on the
 * line. A log that carries an ISO timestamp can be placed in time even when
 * the viewer only shows `11:34:40 AM`, and the extra fields let an operator
 * find the project, job or request without guessing which run it was.
 *
 * This is for server-side `console.error` and `console.warn` only. Client
 * logging and the collector's own structured events have separate homes.
 */

type LogLevel = "error" | "warn";

export interface LogFields {
  /** A human sentence for the first line. Defaults to the event name. */
  message?: string;
  /** The thing that failed, if this is a failure. */
  error?: unknown;
  [key: string]: unknown;
}

/** The parts of an error that survive JSON, with a bounded stack. */
function describeError(error: unknown): unknown {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(error.stack ? { stack: error.stack.slice(0, 2000) } : {}),
    };
  }
  if (typeof error === "string") return error;
  try {
    return JSON.parse(JSON.stringify(error)) as unknown;
  } catch {
    return String(error);
  }
}

function write(level: LogLevel, event: string, fields: LogFields): void {
  const { error, message, ...context } = fields;
  const line = {
    at: new Date().toISOString(),
    level,
    service: "page-watch",
    event,
    message: message ?? event,
    ...context,
    ...(error === undefined ? {} : { error: describeError(error) }),
  };
  const output = JSON.stringify(line);
  if (level === "error") console.error(output);
  else console.warn(output);
}

/** One error line, with the date and whatever context the caller knows. */
export function logError(event: string, fields: LogFields = {}): void {
  write("error", event, fields);
}

/** One warning line, shaped the same way as an error. */
export function logWarn(event: string, fields: LogFields = {}): void {
  write("warn", event, fields);
}
