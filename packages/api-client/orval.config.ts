import { defineConfig } from "orval";

export default defineConfig({
  tesseract: {
    input: { target: "./openapi.json" },
    output: {
      mode: "tags-split",
      target: "./src/generated/endpoints",
      schemas: "./src/generated/model",
      client: "react-query",
      httpClient: "fetch",
      clean: true,
      override: {
        mutator: { path: "./src/fetcher.ts", name: "apiFetch" },
        query: { signal: true },
        // apiFetch throws ApiError on non-2xx, so calls resolve to the success body only.
        fetch: { includeHttpResponseReturnType: false },
      },
    },
  },
});
