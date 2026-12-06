import { z } from "zod";

/** Dates travel as ISO-8601 strings; handlers work with Date objects. */
export const IsoDate = z.codec(z.iso.datetime({ offset: true }), z.date(), {
  decode: (s) => new Date(s),
  encode: (d) => d.toISOString(),
});

export const ErrorResponse = z
  .object({
    statusCode: z.number().int(),
    error: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  })
  .meta({ id: "ErrorResponse" });

export const IdParams = z.object({ id: z.uuid() });

export const ListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const Message = z.object({ message: z.string() });

export const errors = {
  400: ErrorResponse,
  401: ErrorResponse,
  403: ErrorResponse,
  404: ErrorResponse,
} as const;

/** Round to `d` decimals, the way the legacy API presented money. */
export const round = (n: number, d = 2) => Number(n.toFixed(d));

export const HOURS_PER_MONTH = 730;

/** Query-string boolean: typed as boolean for clients, accepts "true"/"false" on the wire. */
export const QueryBool = z.union([z.boolean(), z.stringbool()]);
