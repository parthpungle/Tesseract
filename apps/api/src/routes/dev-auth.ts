/**
 * Development sign-in: mints a token for any email. Registered only when
 * AUTH_MODE=dev, which config.ts refuses in production.
 */
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { signDevToken } from "../auth/tokens";
import type { Config } from "../config";
import { ErrorResponse } from "../schemas";

const TTL = "12h";

export const devAuthRoutes: FastifyPluginAsyncZod<{ config: Config }> = async (app, opts) => {
  app.post(
    "/token",
    {
      schema: {
        tags: ["auth"],
        operationId: "createDevToken",
        description:
          "Development only (AUTH_MODE=dev): returns a bearer token for this email. The user is created on first use; create an organization with POST /api/orgs or accept an invite.",
        security: [],
        body: z.object({
          email: z.email().max(320),
          name: z.string().trim().min(1).max(200).optional(),
        }),
        response: {
          200: z.object({
            token: z.string(),
            tokenType: z.literal("Bearer"),
            expiresIn: z.string(),
          }),
          400: ErrorResponse,
        },
      },
    },
    async (req) => ({
      token: await signDevToken(opts.config.DEV_AUTH_SECRET, req.body, TTL),
      tokenType: "Bearer" as const,
      expiresIn: TTL,
    }),
  );
};
