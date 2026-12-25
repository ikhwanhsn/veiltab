import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

const pages = ["index", "how-it-works", "security", "roadmap", "about", "demo", "auditor", "app", "status", "agents", "console", "404"];
const docs = ["docs", "docs-buyers", "docs-sellers", "docs-mcp", "docs-reference", "docs-privacy", "docs-errors"];

/** Where /veiltab requests go in `vite dev` and `vite preview`: a local agent by default, or the one at VEILTAB_API. */
const api = process.env.VEILTAB_API ?? "http://127.0.0.1:9000";
const proxy = Object.fromEntries(["^/veiltab$", "/veiltab/call", "/veiltab/observer", "/veiltab/warm", "/veiltab/trial", "/veiltab/status"].map((path) => [path, { target: api, changeOrigin: true }]));

const { veilTab } = JSON.parse(readFileSync(resolve(__dirname, "../shared/deployments/bsc-testnet.json"), "utf8")) as { veilTab: string };

/** The public address, for link previews: crawlers need a full URL. */
const site = (JSON.parse(readFileSync(resolve(__dirname, "../shared/site.json"), "utf8")) as { url: string }).url;

const { registry } = JSON.parse(readFileSync(resolve(__dirname, "../shared/deployments/bsc-testnet-registry.json"), "utf8")) as { registry: string };

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function sample(label: string, code: string): string {
  const shown = escape(code).replace(/(^|\s)((?:\/\/|#) .*)$/gm, '$1<span class="cm">$2</span>');
  return `<figure class="sample"><figcaption><span>${label}</span><button class="copy" type="button" data-copy="${escape(code)}">Copy</button></figcaption><pre tabindex="0"><code>${shown}</code></pre></figure>`;
}

const LABELS: Record<string, string> = { sh: "Terminal", json: "MCP settings", text: "Text to sign" };

/** Docs show the example files themselves (<!--@code path-->), so a page can't drift from the code that was run. */
function samples(html: string): string {
  return html
    .replace(/<!--@code (\S+)-->/g, (_, path: string) => sample(path, readFileSync(resolve(__dirname, "..", path), "utf8").trimEnd()))
    .replace(/<!--@(sh|json|text)\n([\s\S]*?)\n\s*-->/g, (_, kind: string, body: string) => {
      const lines = body.split("\n");
      const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.search(/\S/)));
      return sample(LABELS[kind]!, lines.map((l) => l.slice(indent)).join("\n"));
    });
}

/** Fills in the shared partials and %VEILTAB%, the live contract address from the deployment record. */
function partials(): Plugin {
  const read = (name: string) => readFileSync(resolve(__dirname, "partials", `${name}.html`), "utf8");
  return {
    name: "veiltab-partials",
    transformIndexHtml: {
      order: "pre",
      handler(html, ctx) {
        const page = basename(ctx.filename, ".html");
        return samples(html)
          .replace("<!--@head-->", read("head"))
          .replace("<!--@nav-->", read("nav"))
          .replace("<!--@footer-->", read("footer"))
          .replace("<!--@trial-->", read("trial"))
          .replace("<!--@docs-nav-->", read("docs-nav"))
          .replace(/<!--@art:([\w-]+)-->/g, (_, name: string) => read(`art/${name}`))
          .replaceAll("%VEILTAB%", veilTab)
          .replaceAll("%SITE%", site)
          .replaceAll("%PAGE%", page === "index" ? "" : page)
          .replaceAll("%DIRECTORY%", registry)
          .replace(new RegExp(`data-page="${page}"`, "g"), `data-page="${page}" aria-current="page"`)
          // The menu has one Docs entry for all docs pages; the docs' own list marks the exact page.
          .replace(/(<a href="\.\/docs\.html" data-page="docs")(>Docs<)/, page.startsWith("docs-") ? '$1 aria-current="true"$2' : "$1$2");
      },
    },
  };
}

/** The 404 page answers at any depth, so its relative links have to start at the root. */
const notFound: Plugin = {
  name: "veiltab-404",
  transformIndexHtml: { order: "post", handler: (html, ctx) => (basename(ctx.filename) === "404.html" ? html.replace(/(href|src)="\.\//g, '$1="/') : html) },
};

export default defineConfig({
  base: "./",
  plugins: [partials(), notFound],
  build: {
    target: "es2022",
    rollupOptions: {
      input: Object.fromEntries([...pages, ...docs].map((p) => [p, resolve(__dirname, `${p}.html`)])),
    },
  },
  worker: { format: "es" },
  server: { proxy },
  preview: { proxy },
});
