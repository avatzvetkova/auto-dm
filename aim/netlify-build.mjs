// Builds avasolis-social-manager into the auto-dm Netlify site (runs after auto-dm's own build).
// Uses auto-dm's source (schema, validation, matcher) from ../src and instagram-mcp pinned in upstream.lock.json.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const run = (cmd, args, cwd = here) => execFileSync(cmd, args, { cwd, stdio: "inherit" });

run("npm", ["install", "--no-audit", "--no-fund", "--omit=optional"]);

const lock = JSON.parse(readFileSync(path.join(here, "upstream.lock.json"), "utf8"))["instagram-mcp"];
const igDir = path.join(here, "upstream/instagram-mcp");
if (!existsSync(path.join(igDir, "package.json"))) {
  run("git", ["init", "-q", igDir]);
  run("git", ["-C", igDir, "fetch", "-q", "--depth", "1", lock.repo, lock.commit]);
  run("git", ["-C", igDir, "checkout", "-q", "FETCH_HEAD"]);
}

// Next.js skips aim/ in its own type check, so the new code gets a strict check of its own here.
// A type error stops the deploy before anything goes live.
run(path.join(root, "node_modules/.bin/tsc"), ["-p", "tsconfig.build.json"]);

const entries = readdirSync(path.join(here, "src/entries"))
  .filter((f) => f.endsWith(".ts") && f !== "guard.ts")
  .map((f) => path.join(here, "src/entries", f));

await build({
  entryPoints: entries,
  outdir: path.join(root, "netlify/functions"),
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  logLevel: "info",
  alias: { "@": path.join(root, "src"), "@ig": path.join(igDir, "src") },
  nodePaths: [path.join(here, "node_modules"), path.join(root, "node_modules")],
  banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" },
});
