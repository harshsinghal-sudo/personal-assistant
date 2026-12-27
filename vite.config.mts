import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// The built pages get a strict Content-Security-Policy. The dev server goes without,
// since React's hot reload needs an inline script.
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'";

const contentSecurityPolicy = (): Plugin => ({
  name: "content-security-policy",
  apply: "build",
  transformIndexHtml: (html) =>
    html.replace("<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`),
});

export default defineConfig({
  root: "src/renderer",
  base: "./",
  plugins: [react(), tailwindcss(), contentSecurityPolicy()],
  build: { outDir: "../../dist/renderer", emptyOutDir: true },
  server: { port: 5199, strictPort: true },
});
