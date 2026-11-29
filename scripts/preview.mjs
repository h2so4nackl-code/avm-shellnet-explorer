import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
// The managed preview uses the environment's HTTP proxy through curl.
// Production Workers use the platform fetch implementation directly.
globalThis.fetch = async (url, options = {}) => {
  if (!String(url).startsWith("https://shellnet.ackinacki.org/"))
    throw new Error("Unexpected upstream");
  const args = [
    "--silent",
    "--show-error",
    "--max-time",
    "20",
    "--max-filesize",
    "16000000",
    "--write-out",
    "\n%{http_code}",
    String(url),
  ];
  if (options.method === "POST")
    args.push(
      "--header",
      "Content-Type: application/json",
      "--data-binary",
      options.body,
    );
  const { stdout } = await exec("curl", args, {
    maxBuffer: 17000000,
    signal: options.signal,
  });
  const boundary = stdout.lastIndexOf("\n");
  const status = Number(stdout.slice(boundary + 1));
  return new Response(stdout.slice(0, boundary), { status: status || 502 });
};
const { default: worker } = await import("../dist/server/index.js");
const portArgument = process.argv.indexOf("--port");
const port = Number(
  process.env.PORT ||
    (portArgument >= 0 ? process.argv[portArgument + 1] : 3000),
);
http
  .createServer(async (req, res) => {
    try {
      const response = await worker.fetch(
        new Request(`http://localhost:${port}${req.url}`, {
          method: req.method,
        }),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: error.message }));
    }
  })
  .listen(port, "0.0.0.0", () =>
    console.log(`Explorer preview listening on ${port}`),
  );
