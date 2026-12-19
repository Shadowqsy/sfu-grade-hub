import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type ProxyOptions } from "vite";
import react from "@vitejs/plugin-react";

// The "dashboard" folder, as a full path so the config works from any folder.
const root = path.dirname(fileURLToPath(import.meta.url));

// `npm run dev` gets its data from the Python server: python -m scraper.server
const API = "http://127.0.0.1:5174";

const api: ProxyOptions = {
  target: API,
  changeOrigin: true,
  configure: (proxy) => {
    proxy.on("proxyReq", (proxyReq, req) => {
      // The server only accepts its own origin. Translate this dev page's origin, and no other.
      if (req.headers.origin === `http://${req.headers.host}`) proxyReq.setHeader("Origin", API);
    });
  },
};

export default defineConfig({
  root,
  publicDir: false, // nothing is copied into dist/ as is, so personal data can never end up there
  cacheDir: path.join(root, ".vite-cache"),
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: { "/api": api, "/data": api, "/files": api },
  },
  build: { outDir: "dist", emptyOutDir: true },
});
