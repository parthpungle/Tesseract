/// <reference types="vitest/config" />
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  // In development the API is reached through this proxy, so the browser
  // sees one origin: no CORS, and Socket.IO upgrades work unchanged.
  const api = env.VITE_DEV_API_PROXY ?? "http://localhost:4100";
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
      // The provider here and the hooks in @tesseract/api-client must share one copy.
      dedupe: ["react", "react-dom", "@tanstack/react-query"],
    },
    server: {
      port: 5173,
      proxy: {
        "/api": api,
        "/auth/dev": api,
        "/socket.io": { target: api, ws: true },
      },
    },
    build: {
      sourcemap: true,
      rollupOptions: {
        output: {
          manualChunks: {
            react: ["react", "react-dom"],
            tanstack: ["@tanstack/react-query", "@tanstack/react-router", "@tanstack/react-table"],
            charts: ["recharts"],
          },
        },
      },
    },
    test: {
      environment: "jsdom",
      setupFiles: ["./src/test/setup.ts"],
      css: false,
    },
  };
});
