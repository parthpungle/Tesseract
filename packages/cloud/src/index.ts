import type { CloudProvider } from "@tesseract/shared";
import { AwsAdapter } from "./aws";
import { AzureAdapter } from "./azure";
import { DemoAdapter } from "./demo";
import { GcpAdapter } from "./gcp";
import type { CloudAdapter } from "./types";

export * from "./aws";
export * from "./azure";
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
 *
 * `credentials_ref` by provider: GCP ignores it (Application Default
 * Credentials), AWS takes a role to assume (see parseAwsCredentialsRef),
 * Azure takes the customer's tenant id.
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
      return new AwsAdapter({
        accountId: account.externalId,
        region: account.defaultRegion ?? "us-east-1",
        ...parseAwsCredentialsRef(account.credentialsRef),
      });
    case "azure":
      return new AzureAdapter({
        subscriptionId: account.externalId,
        ...(account.credentialsRef ? { tenantId: account.credentialsRef } : {}),
      });
  }
}

/**
 * AWS `credentials_ref`: a role ARN to assume, optionally with the external id
 * its trust policy requires, e.g.
 * `arn:aws:iam::123456789012:role/TesseractAccess?externalId=abc123`.
 * Empty: the worker's own credentials (default provider chain).
 */
export function parseAwsCredentialsRef(ref: string | null): {
  roleArn?: string;
  externalId?: string;
} {
  if (!ref) return {};
  if (!ref.startsWith("arn:")) {
    throw new Error(`AWS credentials_ref must be an IAM role ARN, got "${ref}"`);
  }
  const [roleArn, query] = ref.split("?", 2) as [string, string | undefined];
  const externalId = query ? new URLSearchParams(query).get("externalId") : null;
  return { roleArn, ...(externalId ? { externalId } : {}) };
}
