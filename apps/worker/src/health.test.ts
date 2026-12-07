import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startHealthServer } from "./health";

let close: (() => void) | null = null;
afterEach(() => close?.());

describe("startHealthServer", () => {
  it("answers 200 while ready, 503 while stopping, 404 elsewhere", async () => {
    let ready = true;
    const server = await startHealthServer(0, { ready: () => ready });
    close = () => server.close();
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const ok = await fetch(`${base}/health`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ status: "ok" });

    ready = false;
    expect((await fetch(`${base}/health`)).status).toBe(503);
    expect((await fetch(`${base}/other`)).status).toBe(404);
  });
});
