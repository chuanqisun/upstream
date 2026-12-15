import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

const BASE = "/upstream/";

function readLightDarkToken(css: string, name: string): { light: string; dark: string } {
  const match = css.match(new RegExp(`${name}:\\s*light-dark\\(`));
  if (!match || match.index === undefined) throw new Error(`Missing light-dark() token ${name} in src/styles/tokens.css`);

  const start = match.index + match[0].length;
  let depth = 0;
  let split = -1;
  let end = -1;
  for (let i = start; i < css.length; i++) {
    const ch = css[i];
    if (ch === "(") depth++;
    else if (ch === ")") {
      if (depth === 0) {
        end = i;
        break;
      }
      depth--;
    } else if (ch === "," && depth === 0 && split === -1) {
      split = i;
    }
  }
  if (split === -1 || end === -1) throw new Error(`Malformed light-dark() token ${name} in src/styles/tokens.css`);
  return { light: css.slice(start, split).trim(), dark: css.slice(split + 1, end).trim() };
}

const tokensCss = readFileSync(resolve(import.meta.dirname, "src/styles/tokens.css"), "utf8");
const insetColor = readLightDarkToken(tokensCss, "--bgColor-inset");
const canvasColor = readLightDarkToken(tokensCss, "--bgColor-default");

export default defineConfig({
  base: BASE,
  plugins: [
    {
      name: "theme-color-meta",
      transformIndexHtml: () => [
        { tag: "meta", attrs: { name: "theme-color", content: insetColor.dark, media: "(prefers-color-scheme: dark)" }, injectTo: "head" },
        { tag: "meta", attrs: { name: "theme-color", content: insetColor.light, media: "(prefers-color-scheme: light)" }, injectTo: "head" },
      ],
    },
    VitePWA({
      disable: Boolean(process.env.VITEST),
      strategies: "generateSW",
      registerType: "prompt",
      injectRegister: null,
      includeManifestIcons: false,
      manifest: {
        id: BASE,
        name: "Upstream",
        short_name: "Upstream",
        description: "Local-first GitHub Projects client backed by SQLite-WASM.",
        categories: ["productivity", "developer"],
        start_url: BASE,
        scope: BASE,
        display: "standalone",
        display_override: ["window-controls-overlay", "standalone"],
        launch_handler: {
          client_mode: ["focus-existing", "auto"],
        },
        background_color: canvasColor.dark,
        theme_color: insetColor.dark,
        icons: [
          { src: "pwa-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "pwa-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "pwa-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      },
      workbox: {
        // Default is **/*.{js,css,html}, which OMITS sqlite3-*.wasm and icons.
        // Intentionally excludes *.sqlite3 so real users don't precache demo/vektor.sqlite3 (393 KB).
        globPatterns: ["**/*.{js,css,html,wasm,svg,png}"],
        // Default is 2 MiB; sqlite3-*.wasm is ~0.9 MiB today, 4 MiB adds safe headroom.
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        cleanupOutdatedCaches: true,
        navigateFallback: `${BASE}index.html`,
        // Workbox matches allowlist against `url.pathname + url.search`.
        // Matches /upstream/ and /upstream/index.html with any ?view=...&item=... query string,
        // while refusing to serve index.html for missing asset/file URLs.
        navigateFallbackAllowlist: [/^\/upstream\/(?:index\.html)?(?:\?.*)?$/],
      },
      devOptions: {
        enabled: false,
      },
    }),
  ],
  build: {
    // Emit native light-dark() instead of LightningCSS fallback custom-property shims.
    cssTarget: ["chrome125", "safari17.5", "firefox128"],
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        designSystem: resolve(import.meta.dirname, "design-system.html"),
      },
    },
  },
  optimizeDeps: {
    exclude: ["@sqlite.org/sqlite-wasm"],
  },
  worker: {
    format: "es",
  },
});
