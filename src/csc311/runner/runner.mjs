import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

const MAX_BYTES = 64 * 1024 * 1024;
const production = process.env.CSC311_CONTAINER === "1";
const jarDir = production ? "/submission" : process.cwd();
const appDir = production ? "/work" : process.cwd();
const jarPath = join(jarDir, "project.jar");
let state = 404;
let app;
let base;

const server = createServer({ requestTimeout: 40_000 }, async (request, response) => {
  const end = (status) => response.writeHead(status).end();
  if (request.url !== "/project") return end(404);
  if (request.method === "GET") {
    if (state === 202 && app) {
      try {
        const check = await fetch(`http://127.0.0.1:8080${base}/`, { redirect: "manual", signal: AbortSignal.timeout(1000) });
        await check.body?.cancel();
        if (state === 202 && check.status < 500) state = 204;
      } catch {
        // The Java process can take several seconds to begin serving HTTP.
      }
    }
    return end(state);
  }
  if (request.method !== "PUT") return end(405);
  if (state !== 404) return end(state);

  const size = Number(request.headers["x-jar-size"]);
  const path = request.headers["x-base-path"];
  if (!Number.isInteger(size) || size < 22 || size > MAX_BYTES ||
      !/^\/csc311fall2026\/[a-z0-9](?:[a-z0-9_.'-]{0,126}[a-z0-9])?$/.test(path || "")) return end(422);

  state = 202;
  base = path;
  try {
    await pipeline(request, async function* (chunks) {
      let received = 0;
      for await (const chunk of chunks) {
        received += chunk.length;
        if (received > size) throw new Error("JAR exceeds declared size");
        yield chunk;
      }
      if (received !== size) throw new Error("Incomplete JAR");
    }, createWriteStream(jarPath, { mode: 0o644, flags: "wx" }));
    launch();
    end(state);
  } catch {
    state = 422;
    end(state);
  }
});

function launch() {
  const java = ["java", "-Xmx512m", "-jar", jarPath];
  const command = production
    ? ["/usr/bin/setpriv", "--reuid=10001", "--regid=10001", "--clear-groups", "--no-new-privs", "--bounding-set=-all", ...java]
    : java;
  app = spawn(command[0], command.slice(1), {
    cwd: appDir,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: appDir,
      PORT: "8080",
      APP_BASE_PATH: base,
      SERVER_PORT: "8080",
      SERVER_ADDRESS: "0.0.0.0",
      SERVER_SERVLET_CONTEXT_PATH: base,
      SPRING_WEBFLUX_BASE_PATH: base,
      SPRING_H2_CONSOLE_ENABLED: "false",
    },
    stdio: "ignore",
  });
  app.once("error", () => { state = 422; });
  app.once("exit", () => { state = 422; });
}

server.listen(9090, "0.0.0.0");
process.on("SIGTERM", () => {
  app?.kill();
  process.exit(0);
});
