/**
 * Contract test: the orval-generated client against a real listening API.
 * Fails if openapi.json / generated code drift from the routes.
 */
import {
  ApiError,
  approveAction,
  configureApiClient,
  getDashboardSummary,
  listAnomalies,
  listResources,
} from "@cloudsnip/api-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setup } from "./helpers";

let t: Awaited<ReturnType<typeof setup>>;
let org: string | null = null;

beforeAll(async () => {
  t = await setup();
  const address = await t.app.listen({ host: "127.0.0.1", port: 0 });
  configureApiClient({
    baseUrl: address,
    getOrgId: () => org,
    getToken: () => t.users.owner.token,
  });
}, 60_000);
afterAll(async () => {
  await t?.close();
});

describe("generated client", () => {
  it("sends the token and org header and parses typed responses", async () => {
    org = t.orgA;
    const res = await listResources({ resourceType: "compute" });
    expect(res.status).toBe(200);
    if (res.status === 200) {
      expect(res.data.data.map((r) => r.externalId).sort()).toEqual(["vm-idle", "vm-web"]);
    }
    const summary = await getDashboardSummary();
    expect(summary.status === 200 && summary.data.pendingApprovals).toBe(1);
  });

  it("serialises query params and request bodies", async () => {
    org = t.orgA;
    const open = await listAnomalies({ resolved: false });
    expect(open.status === 200 && open.data.data).toHaveLength(1);

    const approved = await approveAction(t.action.pendingStop.id, { note: "via client" });
    expect(approved.status === 200 && approved.data.status).toBe("approved");
  });

  it("throws ApiError for error responses", async () => {
    org = null;
    await expect(listResources()).rejects.toBeInstanceOf(ApiError);
    org = t.orgA;
    const err = await approveAction(t.action.pendingStop.id, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
  });
});
