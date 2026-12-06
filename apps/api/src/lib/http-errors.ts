export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new HttpError(404, `${what} not found`);
export const conflict = (message: string, details?: unknown) =>
  new HttpError(409, message, details);
export const notImplemented = (message: string) => new HttpError(501, message);
export const serviceUnavailable = (message: string) => new HttpError(503, message);

/** The job client, or a 503 when this deployment runs no background jobs. */
export function requireJobs<T>(jobs: T | null): T {
  if (!jobs) throw serviceUnavailable("Background jobs are disabled (WORKER_MODE=off)");
  return jobs;
}
