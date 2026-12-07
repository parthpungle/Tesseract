/**
 * Contract with services/ml: the same fixtures are validated against the
 * service's pydantic models (services/ml/tests/test_api.py).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MlClient,
  MlDetectRequest,
  MlDetectResponse,
  MlForecastRequest,
  MlForecastResponse,
  MlServiceError,
  mlClient,
} from "./ml";

const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../../../services/ml/contract/${name}.json`, import.meta.url)),
      "utf8",
    ),
  );

describe("ML service contract", () => {
  it("accepts the shared fixtures", () => {
    expect(MlDetectRequest.safeParse(fixture("detect-request")).success).toBe(true);
    expect(MlDetectResponse.safeParse(fixture("detect-response")).success).toBe(true);
    expect(MlForecastRequest.safeParse(fixture("forecast-request")).success).toBe(true);
    const forecast = MlForecastResponse.parse(fixture("forecast-response"));
    expect(forecast.forecast[0]?.ds).toBeInstanceOf(Date);
  });

  it("builds requests without fields the service would reject", () => {
    const req = fixture("detect-request") as { points: Record<string, unknown>[] };
    req.points[0]!.extra = 1;
    expect(MlDetectRequest.safeParse(req).success).toBe(false);
  });
});

describe("MlClient", () => {
  const ok = (body: unknown) => async () => Response.json(body);

  it("posts with the bearer token and parses the response", async () => {
    let seen: { url: string; auth: string | null } | null = null;
    const client = new MlClient({
      url: "http://ml.test/",
      token: "secret",
      timeoutMs: 1000,
      fetch: async (url, init) => {
        seen = { url: String(url), auth: new Headers(init?.headers).get("authorization") };
        return Response.json(fixture("forecast-response"));
      },
    });
    const res = await client.forecast(MlForecastRequest.parse(fixture("forecast-request")));
    expect(seen).toEqual({ url: "http://ml.test/v1/forecast", auth: "Bearer secret" });
    expect(res.method).toBe("statsforecast_autoets_season_1");
  });

  it("turns HTTP errors and unexpected bodies into MlServiceError", async () => {
    const failing = new MlClient({
      url: "http://ml.test",
      timeoutMs: 1000,
      fetch: async () => new Response("nope", { status: 401 }),
    });
    await expect(failing.detect(MlDetectRequest.parse(fixture("detect-request")))).rejects.toThrow(
      /returned 401: nope/,
    );
    const garbled = new MlClient({ url: "http://ml.test", timeoutMs: 1000, fetch: ok({ x: 1 }) });
    await expect(
      garbled.detect(MlDetectRequest.parse(fixture("detect-request"))),
    ).rejects.toBeInstanceOf(MlServiceError);
  });

  it("is absent without a URL", () => {
    expect(mlClient({ mlServiceUrl: null, mlServiceToken: null, mlTimeoutMs: 1 })).toBeNull();
    expect(
      mlClient({ mlServiceUrl: "http://ml.test", mlServiceToken: null, mlTimeoutMs: 1 }),
    ).toBeInstanceOf(MlClient);
  });
});
