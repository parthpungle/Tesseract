import { MlClient } from "@tesseract/pipeline";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setup } from "./helpers";

let t: Awaited<ReturnType<typeof setup>>;
/** What the fake ML service does with a request; swapped per test. */
let handler: (body: { series: { ds: string }[]; horizon: number; level: number }) => Response;
const requests: unknown[] = [];

beforeAll(async () => {
  const ml = new MlClient({
    url: "http://ml.test",
    timeoutMs: 1000,
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      return handler(body);
    },
  });
  t = await setup({ ml });
});
afterAll(() => t.close());

async function forecast() {
  const res = await t.app.inject({
    method: "GET",
    url: "/api/costs/forecast",
    headers: { authorization: `Bearer ${t.users.owner.token}`, "x-org-id": t.orgA },
  });
  expect(res.statusCode).toBe(200);
  return res.json();
}

describe("cost forecast", () => {
  it("uses the ML service's forecast when it answers", async () => {
    handler = (body) => {
      const start = Date.parse(body.series.at(-1)!.ds) + 3_600_000;
      return Response.json({
        forecast: Array.from({ length: body.horizon }, (_, i) => ({
          ds: new Date(start + i * 3_600_000).toISOString(),
          yhat: 2,
          yhat_lower: 1,
          yhat_upper: 3,
        })),
        method: "statsforecast_autoets_season_24",
      });
    };
    const body = await forecast();
    expect(requests.at(-1)).toMatchObject({ horizon: 168, level: 80 });
    expect(body.method).toBe("statsforecast_autoets_season_24");
    expect(body.forecast).toHaveLength(168);
    expect(body.forecast[0]).toMatchObject({ yhat: 2, yhatLower: 1, yhatUpper: 3 });
    expect(body.next24hCost).toBe(48);
  });

  it("falls back to Holt smoothing when the ML service fails", async () => {
    handler = () => new Response("down", { status: 503 });
    const body = await forecast();
    expect(body.method).toBe("holt_double_exponential_smoothing");
    expect(body.forecast).toHaveLength(168);
  });
});
