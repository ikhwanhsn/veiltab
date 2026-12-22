import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

const pages = ["index", "how-it-works", "security", "roadmap", "about", "demo", "auditor", "app"];

function partials(): Plugin {
  const read = (name: string) => readFileSync(resolve(__dirname, "partials", `${name}.html`), "utf8");
  return {
    name: "veiltab-partials",
    transformIndexHtml: {
      order: "pre",
      handler(html, ctx) {
        const page = basename(ctx.filename, ".html");
        return html
          .replace("<!--@head-->", read("head"))
          .replace("<!--@nav-->", read("nav"))
          .replace("<!--@footer-->", read("footer"))
          .replace(new RegExp(`data-page="${page}"`, "g"), `data-page="${page}" aria-current="page"`);
      },
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [partials()],
  build: {
    target: "es2022",
    rollupOptions: {
      input: Object.fromEntries(pages.map((p) => [p, resolve(__dirname, `${p}.html`)])),
    },
  },
  worker: { format: "es" },
  server: {
    proxy: {
      "^/veiltab$": "http://127.0.0.1:9000",
      "/veiltab/call": "http://127.0.0.1:9000",
      "/veiltab/observer": "http://127.0.0.1:9000",
      "/veiltab/warm": "http://127.0.0.1:9000",
    },
  },
});
