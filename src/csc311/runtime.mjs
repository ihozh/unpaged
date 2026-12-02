import { DurableObject } from "cloudflare:workers";
import { COURSE_PATH, stageJar, reply, titleKey } from "./project.mjs";
import { defaultTitle, directory } from "./gallery.mjs";

const CONTROL_PORT = 9090;
const APP_PORT = 8080;
const IDLE_TIMEOUT = 15 * 60_000;

function titleConflict() {
  return reply("Another project already uses that title. Enter a different title.", 409, { "X-Error-Field": "title" });
}

function projectRuntime(env, slug, revision) {
  // A project route change requires a fresh container with a matching APP_BASE_PATH.
  return env.JAVA_PROJECTS.getByName(`${slug}/${revision}${COURSE_PATH}`);
}

export class Submission extends DurableObject {
  uploading = false;
  listed = false;
  pending;

  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS project (id INTEGER PRIMARY KEY CHECK (id = 1), revision TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS project_owner (id INTEGER PRIMARY KEY CHECK (id = 1), key_hash TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS project_title (id INTEGER PRIMARY KEY CHECK (id = 1), title TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS jar (part INTEGER PRIMARY KEY, bytes BLOB NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS pending_jar (part INTEGER PRIMARY KEY, bytes BLOB NOT NULL)");
  }

  async fetch(request) {
    const slug = request.headers.get("X-Project-Slug");
    const url = new URL(request.url);
    if (url.hostname === "submission" && url.pathname === "/upload" && request.method === "POST") {
      return this.upload(request, slug);
    }

    const sql = this.ctx.storage.sql;
    const submission = sql.exec("SELECT revision FROM project WHERE id = 1").toArray()[0];
    if (url.hostname === "submission" && request.method === "GET") {
      if (url.pathname === "/status") {
        if (!submission) return new Response(null, { status: 404 });
        const label = sql.exec("SELECT title FROM project_title WHERE id = 1").toArray()[0];
        return label ? Response.json(label) : new Response(null, { status: 204 });
      }
      const [, source, revision] = url.pathname.split("/");
      if (source === "pending" && this.pending?.revision === revision) {
        return this.streamJar("pending_jar", this.pending.size, () => this.pending?.revision === revision);
      }
      if (source === "jar" && submission?.revision === revision) {
        const size = sql.exec("SELECT SUM(length(bytes)) AS size FROM jar").toArray()[0].size;
        return this.streamJar("jar", size, () => sql.exec("SELECT revision FROM project WHERE id = 1").toArray()[0]?.revision === revision);
      }
      return new Response(null, { status: 404 });
    }
    if (!submission) return reply("No submission is available at this address.", 404);
    if (!this.listed) {
      this.listed = true;
      this.ctx.waitUntil(directory(this.env).add(slug).catch(() => { this.listed = false; }));
    }

    const headers = new Headers(request.headers);
    headers.set("X-Project-Revision", submission.revision);
    return projectRuntime(this.env, slug, submission.revision).fetch(new Request(request, { headers }));
  }

  streamJar(table, size, isCurrent) {
    const sql = this.ctx.storage.sql;
    let part = 0;
    let remaining = size;
    const body = new ReadableStream({
      pull(controller) {
        if (!isCurrent()) return controller.error(new Error("Project was updated"));
        const row = sql.exec(`SELECT bytes FROM ${table} WHERE part = ?`, part++).toArray()[0];
        if (!row) return controller.error(new Error("Missing JAR part"));
        controller.enqueue(new Uint8Array(row.bytes));
        remaining -= row.bytes.byteLength;
        if (remaining === 0) controller.close();
      },
    });
    return new Response(body, { headers: { "X-Jar-Size": String(size) } });
  }

  async upload(request, slug) {
    if (this.uploading) return reply("An upload for this project is already in progress.", 409);
    const sql = this.ctx.storage.sql;
    const owner = request.headers.get("X-Project-Owner");
    const existing = sql.exec("SELECT revision FROM project WHERE id = 1").toArray()[0];
    const savedOwner = sql.exec("SELECT key_hash FROM project_owner WHERE id = 1").toArray()[0];
    if (existing && savedOwner?.key_hash !== owner) {
      return reply("That filename already has a project. Use the original browser to update it or choose a different filename.", 409);
    }
    const title = decodeURIComponent(request.headers.get("X-Project-Title"));
    const key = titleKey(title);
    const currentTitle = existing && (sql.exec("SELECT title FROM project_title WHERE id = 1").toArray()[0]?.title ?? defaultTitle(slug));
    const projects = directory(this.env);
    let reservation;
    this.uploading = true;
    try {
      if (!currentTitle || titleKey(currentTitle) !== key) {
        reservation = await projects.reserveTitle(slug, key);
        if (!reservation) return titleConflict();
      }
      sql.exec("DELETE FROM pending_jar");
      const pending = await stageJar(request, (part, bytes) => sql.exec("INSERT INTO pending_jar VALUES (?, ?)", part, bytes));
      if (pending instanceof Response) return pending;
      this.pending = pending;
      const { revision } = pending;
      const runtime = projectRuntime(this.env, slug, revision);
      const ready = await runtime.fetch("https://runtime/start", {
        method: "PUT", headers: { "X-Project-Slug": slug, "X-Project-Revision": revision },
      });
      if (!ready.ok) return ready;
      await projects.add(slug);
      this.listed = true;
      if (reservation && !await projects.renewTitle(key, reservation)) return titleConflict();

      this.ctx.storage.transactionSync(() => {
        sql.exec("DELETE FROM jar");
        sql.exec("INSERT INTO jar SELECT part, bytes FROM pending_jar");
        sql.exec("INSERT OR REPLACE INTO project VALUES (1, ?)", revision);
        sql.exec("INSERT OR REPLACE INTO project_owner VALUES (1, ?)", owner);
        sql.exec("INSERT OR REPLACE INTO project_title VALUES (1, ?)", title);
      });
      return Response.json({ url: `${COURSE_PATH}/${slug}` }, { status: 201, headers: { "Cache-Control": "no-store" } });
    } finally {
      this.uploading = false;
      this.pending = undefined;
      sql.exec("DELETE FROM pending_jar");
      if (reservation) this.ctx.waitUntil(projects.releaseTitle(key, reservation).catch(() => {}));
    }
  }
}

export class JavaProject extends DurableObject {
  starting;
  ready = false;

  async fetch(request) {
    const url = new URL(request.url);
    const boot = url.hostname === "runtime" && url.pathname === "/start" && request.method === "PUT";
    const slug = request.headers.get("X-Project-Slug");
    const revision = request.headers.get("X-Project-Revision");
    const container = this.ctx.container;
    try {
      if (!this.ready || !container.running) {
        this.starting ??= this.start(container, slug, revision, boot).finally(() => {
          this.starting = undefined;
        });
        const error = await this.starting;
        if (error) return error.clone();
      }
      if (boot) return new Response(null, { status: 204 });

      const headers = new Headers(request.headers);
      headers.delete("X-Project-Slug");
      headers.delete("X-Project-Revision");
      headers.set("X-Forwarded-Host", url.host);
      headers.set("X-Forwarded-Proto", url.protocol.slice(0, -1));
      url.protocol = "http:";
      url.host = "container";
      return await container.getTcpPort(APP_PORT).fetch(new Request(url, {
        method: request.method, headers, body: request.body, redirect: "manual", signal: AbortSignal.timeout(30_000),
      }));
    } catch {
      this.ready = false;
      return reply("The Java runtime is temporarily unavailable. Try again shortly.", 503);
    }
  }

  async start(container, slug, revision, upload) {
    this.ready = false;
    if (!container.running) container.start({ enableInternet: false });
    await container.setInactivityTimeout(IDLE_TIMEOUT);
    const control = container.getTcpPort(CONTROL_PORT);
    let status = await waitForControl(control);

    if (status === 404) {
      const source = upload ? "pending" : "jar";
      const artifact = await this.env.SUBMISSIONS.getByName(slug).fetch(`https://submission/${source}/${revision}`);
      if (!artifact.ok) return reply("This submission was updated. Try again to open the current project.", 409);
      const installed = await control.fetch("http://container/project", {
        method: "PUT", body: artifact.body,
        headers: { "X-Base-Path": `${COURSE_PATH}/${slug}`, "X-Jar-Size": artifact.headers.get("X-Jar-Size") },
        signal: AbortSignal.timeout(35_000),
      });
      status = installed.status;
      await installed.body?.cancel();
    }

    const deadline = Date.now() + 60_000;
    while (status === 202 && Date.now() < deadline) {
      await scheduler.wait(500);
      status = await controlStatus(control);
    }
    if (status !== 204) {
      await container.destroy();
      return reply("The JAR did not start a web server on port 8080. Check that it runs with Java 21 and has a Main-Class.", 422);
    }
    this.ready = true;
  }
}

async function controlStatus(control) {
  const response = await control.fetch("http://container/project", { signal: AbortSignal.timeout(1500) });
  await response.body?.cancel();
  return response.status;
}

async function waitForControl(control) {
  const deadline = Date.now() + 35_000;
  do {
    try {
      const status = await controlStatus(control);
      if ([202, 204, 404, 422].includes(status)) return status;
    } catch {
      // The VM can report running before the controller is listening.
    }
    await scheduler.wait(500);
  } while (Date.now() < deadline);
  throw new Error("Java container controller did not start");
}
