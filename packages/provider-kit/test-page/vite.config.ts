import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// Built into the kit's dist/page by `npm run build`; `rap-provider test-page` serves it.
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "./",
  resolve: {
    alias: [
      { find: /^node:crypto$/, replacement: fileURLToPath(new URL("./src/node-crypto-shim.ts", import.meta.url)) },
      { find: /^crypto$/, replacement: fileURLToPath(new URL("./src/node-crypto-shim.ts", import.meta.url)) },
    ],
  },
  build: {
    outDir: fileURLToPath(new URL("../dist/page", import.meta.url)),
    emptyOutDir: true,
    target: "es2022",
    chunkSizeWarningLimit: 1500,
  },
  server: { port: 5173, strictPort: true },
});
