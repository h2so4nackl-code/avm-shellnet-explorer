import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);
if (!process.argv.includes("--skip-rust"))
  execFileSync(
    process.env.CARGO || `${process.env.HOME}/.cargo/bin/cargo`,
    [
      "build",
      "--release",
      "--locked",
      "--target",
      "wasm32-unknown-unknown",
      "--manifest-path",
      "rust/Cargo.toml",
      "--lib",
    ],
    { stdio: "inherit" },
  );
const apiSource = fs.readFileSync("worker/api.js", "utf8");
const { SEEDS } = await import("../worker/api.js");
const wasm = fs.readFileSync(
  "rust/target/wasm32-unknown-unknown/release/avm_shellnet_explorer.wasm",
);
const assets = {
  "/index.html": {
    type: "text/html; charset=utf-8",
    body: fs.readFileSync("web/index.html", "utf8"),
  },
  "/style.css": {
    type: "text/css; charset=utf-8",
    body: fs.readFileSync("web/style.css", "utf8"),
  },
  "/app.js": {
    type: "text/javascript; charset=utf-8",
    body: fs
      .readFileSync("web/app.js", "utf8")
      .replace("__SEEDS__", JSON.stringify(SEEDS)),
  },
  "/snapshot.js": {
    type: "text/javascript; charset=utf-8",
    body: fs.readFileSync("web/snapshot.js", "utf8"),
  },
  "/decoder.wasm": {
    type: "application/wasm",
    body: wasm.toString("base64"),
    base64: true,
  },
};
fs.mkdirSync("build/public", { recursive: true });
for (const [name, asset] of Object.entries(assets))
  fs.writeFileSync(
    "build/public" + name,
    asset.base64 ? Buffer.from(asset.body, "base64") : asset.body,
  );
fs.rmSync("dist", { recursive: true, force: true });
fs.mkdirSync("dist/server", { recursive: true });
fs.mkdirSync("dist/.openai", { recursive: true });
const bundled =
  apiSource.replace(/^export /gm, "") +
  "\nconst assets=" +
  JSON.stringify(assets) +
  ";\n" +
  fs.readFileSync("worker/handler.js", "utf8");
fs.writeFileSync("dist/server/index.js", bundled);
if (fs.existsSync(".openai/hosting.json")) {
  fs.copyFileSync(".openai/hosting.json", "dist/.openai/hosting.json");
}
console.log(
  `Built explorer with ${wasm.length.toLocaleString()}-byte Rust WASM decoder.`,
);
