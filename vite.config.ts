import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "ui", "src"),
    },
  },
  envDir: path.resolve(import.meta.dirname),
  root: path.resolve(import.meta.dirname, "ui"),
  build: {
    outDir: path.resolve(import.meta.dirname, "dist/public"),
    emptyOutDir: true,
    // Chromium do Electron (e navegadores atuais) entendem es2022 — menos
    // helpers de transpilação no bundle
    target: "es2022",
    rollupOptions: {
      output: {
        manualChunks: (id: string) => {
          // React em chunk próprio (cache estável); o resto dos node_modules
          // (hls.js etc.) segue nos chunks dos módulos que os importam
          if (/node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return "react";
        },
      },
    },
  },
  server: {
    port: 3000,
    strictPort: false,
    host: 'localhost',
    allowedHosts: ["localhost", "127.0.0.1"],
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3001",
        changeOrigin: true,
      },
      "/stream": {
        target: "https://akumast.net",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/stream/, ''),
      },
      "/i": {
        target: "https://akumast.net",
        changeOrigin: true,
      },
    },
  },
});
