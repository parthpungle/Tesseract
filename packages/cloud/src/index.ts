import type { CloudProvider } from "@cloudsnip/shared";
import { DemoAdapter } from "./demo";
import { GcpAdapter } from "./gcp";
import type { CloudAdapter } from "./types";

export * from "./changes";
export * from "./demo";
export * from "./gcp";
export * from "./pricing";
export * from "./types";

/** `credentials_ref` value that marks a cloud account as a demo account. */
export const DEMO_CREDENTIALS_REF = "demo";

export interface AccountRef {
  provider: CloudProvider;
  externalId: string;
  defaultRegion: string | null;
  credentialsRef: string | null;
}

export type CloudMode = "demo" | "live";

/**
 * Pick the adapter for a cloud account. In `demo` mode every account uses
 * the demo adapter. In `live` mode only accounts marked as demo do.
 */
export function createAdapter(account: AccountRef, mode: CloudMode): CloudAdapter {
  if (mode === "demo" || account.credentialsRef === DEMO_CREDENTIALS_REF) {
    return new DemoAdapter(account.externalId);
  }
  switch (account.provider) {
    case "gcp":
      return new GcpAdapter({
        projectId: account.externalId,
        region: account.defaultRegion ?? "us-central1",
      });
    case "aws":
    case "azure":
      throw new Error(`${account.provider} adapter arrives in phase 8`);
  }
}
