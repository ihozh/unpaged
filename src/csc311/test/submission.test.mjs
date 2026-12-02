import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { COURSE_PATH, MAX_BYTES, normalizeTitle, stageJar, slugFromFilename, titleKey } from "../project.mjs";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") {
      return { url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }", shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { default: worker, Submission } = await import("../worker.mjs");
const { galleryCard, listProjects, ProjectDirectory } = await import("../gallery.mjs");
hooks.deregister();

// Node requires an explicit duplex flag for a streaming Request body.
const NodeRequest = globalThis.Request;
globalThis.Request = class extends NodeRequest {
  constructor(input, init) { super(input, { duplex: "half", ...init }); }
};

const origin = "https://unpaged.flyingwave.workers.dev";
const filename = "Rivera_Alex.jar";
const slug = "rivera_alex";
const project = `${origin}${COURSE_PATH}/${slug}`;
const code = "test-course-code";
const projectKey = randomUUID();
const fakeJar = Uint8Array.from([0x50, 0x4b, 3, 4, ...new Uint8Array(28)]);

function sqlDriver(database) {
  return {
    exec(query, ...args) {
      const statement = database.prepare(query);
      if (query.startsWith("SELECT")) return { toArray: () => statement.all(...args) };
      statement.run(...args.map((arg) => arg instanceof ArrayBuffer ? new Uint8Array(arg) : arg));
    },
  };
}

test("validates filenames and the streamed JAR limit", async () => {
  assert.equal(slugFromFilename(filename), slug);
  assert.equal(slugFromFilename("Rivera_Alex_R01234567.jar"), "rivera_alex_r01234567");
  assert.equal(slugFromFilename("service-request-0.0.1-SNAPSHOT.jar"), "service-request-0.0.1-snapshot");
  assert.equal(slugFromFilename("portal.js.jar"), null);
  assert.equal(slugFromFilename("../Rivera_Alex_R01234567.jar"), null);
  const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(MAX_BYTES + 1)); controller.close(); } });
  assert.equal((await stageJar(new Request(`${origin}/`, { method: "POST", body }))).status, 413);
});

test("stages multi-part JARs without changing their bytes or digest", async () => {
  const jar = new Uint8Array(25 * 1024 * 1024 + 15).fill(7);
  jar.set(fakeJar);
  const parts = [];
  const request = new Request(origin, { method: "POST", body: jar });
  const result = await stageJar(request, (part, bytes) => { parts[part] = Buffer.from(bytes.slice(0)); });
  assert.equal(result.size, jar.byteLength);
  assert.equal(result.revision, createHash("sha256").update(jar).digest("hex"));
  assert.ok(parts.length > 1);
  assert.equal(Buffer.compare(Buffer.concat(parts), jar), 0);
});

test("uses same-origin gallery links and omits removed projects", async () => {
  const student = galleryCard("alex_john");
  assert.equal(student.title, "jalex");
  assert.equal(student.url, "/csc311fall2026/alex_john/");
  assert.match(student.icon, /^https:\/\/icons\.socialshields\.org\/api\/icons\/[a-z-]+\.svg\?/);
  assert.equal(galleryCard("alex_john_r01234567").title, "jalex");
  assert.deepEqual(galleryCard("alex_john"), student);
  const env = {
    PROJECT_DIRECTORY: { getByName: () => ({ page: async () => ({ slugs: ["alex_john", "removed"], next: null }) }) },
    SUBMISSIONS: { getByName: (name) => ({ fetch: async () => new Response(null, { status: name === "removed" ? 404 : 204 }) }) },
  };
  assert.deepEqual((await listProjects(env, "")).projects.map(({ title }) => title), ["servicerequest", "jalex"]);
});

test("reserves a normalized title for only one project and checks existing gallery labels", async () => {
  const database = new DatabaseSync(":memory:");
  const entries = new Map([["alex_john", true]]);
  const labels = new Map([["alex_john", "jalex"], ["service_request_r00000000", "servicerequest"]]);
  const env = {
    SUBMISSIONS: { getByName: (name) => ({
      fetch: async () => labels.has(name) ? Response.json({ title: labels.get(name) }) : new Response(null, { status: 404 }),
    }) },
  };
  const directory = new ProjectDirectory({ storage: { sql: sqlDriver(database), list: async () => entries } }, env);
  try {
    assert.equal(await directory.reserveTitle("rivera_alex", "jalex"), null);
    assert.equal(await directory.titleAvailable("rivera_alex", "jalex"), false);
    assert.equal(await directory.titleAvailable("alex_john", "jalex"), true);
    assert.equal(await directory.reserveTitle("rivera_alex", "servicerequest"), null);
    const key = titleKey(normalizeTitle("  Résumé   Viewer "));
    assert.equal(key, "résumé viewer");
    const contestants = ["rivera_alex", "test_morgan"];
    const claims = await Promise.all(contestants.map((slug) => directory.reserveTitle(slug, key)));
    assert.equal(claims.filter(Boolean).length, 1);
    const winner = claims.findIndex(Boolean);
    const loser = contestants[1 - winner];
    const winningSlug = contestants[winner];
    const token = claims[winner];
    assert.equal(directory.renewTitle(key, token), true);
    labels.set(winningSlug, "Résumé Viewer");
    directory.releaseTitle(key, token);
    assert.equal(await directory.reserveTitle(loser, key), null);
    labels.set(winningSlug, "A different title");
    assert.ok(await directory.reserveTitle(loser, key));
  } finally {
    database.close();
  }
});

test("canonicalizes course, gallery and project links on Unpaged", async () => {
  for (const [path, destination] of [
    ["", "/"],
    ["/projects", "/projects/"],
    ["/rivera_alex?year=2026", "/rivera_alex/?year=2026"],
  ]) {
    const response = await worker.fetch(new Request(`${origin}${COURSE_PATH}${path}`), {});
    assert.equal(response.status, 308);
    assert.equal(response.headers.get("Location"), `${origin}${COURSE_PATH}${destination}`);
  }
});

test("serves the portal and title checker from the Unpaged course path", async () => {
  const env = {
    ASSETS: { fetch: async (request) => new Response(new URL(request.url).pathname) },
    PROJECT_DIRECTORY: { getByName: () => ({
      titleAvailable: async (slug, key) => slug === "rivera_alex" && key === "résumé viewer",
    }) },
  };
  for (const path of ["/", "/projects/", "/portal.js"]) {
    const response = await worker.fetch(new Request(origin + COURSE_PATH + path), env);
    assert.equal(await response.text(), COURSE_PATH + path);
    assert.match(response.headers.get("Content-Security-Policy"), /default-src 'self'/);
    assert.equal(response.headers.get("Content-Security-Policy").includes("https://icons.socialshields.org"), path === "/projects/");
  }
  const query = new URLSearchParams({ title: " Résumé   Viewer ", filename });
  const checked = await worker.fetch(new Request(`${origin}${COURSE_PATH}/api/title?${query}`), env);
  assert.deepEqual(await checked.json(), { available: true });
  const invalid = await worker.fetch(new Request(`${origin}${COURSE_PATH}/api/title`), env);
  assert.equal(invalid.status, 400);
});

test("authenticates an upload, preserves the last good revision, and sandboxes its HTML", async () => {
  const database = new DatabaseSync(":memory:");
  const storage = { sql: sqlDriver(database), transactionSync: (callback) => callback() };
  let rejection = false;
  let revision;
  let bootRequests = 0;
  let outgoing;
  const gallery = new Set();
  const env = {
    CSC311_SUBMISSION_CODE: code,
    PROJECT_DIRECTORY: { getByName: () => ({ add: async (name) => gallery.add(name),
      reserveTitle: async (_, key) => key === "reserved title" ? null : randomUUID(), renewTitle: async () => true,
      releaseTitle: async () => {} }) },
    SUBMISSIONS: { getByName: () => ({ fetch: (input, init) => submission.fetch(new Request(input, init)) }) },
    JAVA_PROJECTS: {
      getByName: (key) => ({
        async fetch(input, init) {
          const request = new Request(input, init);
          if (request.url === "https://runtime/start") {
            bootRequests++;
            if (rejection) return Response.json({ message: "Did not start" }, { status: 422 });
            revision = key.split("/")[1];
            const pending = await submission.fetch(new Request(`https://submission/pending/${revision}`));
            assert.deepEqual(new Uint8Array(await pending.arrayBuffer()), fakeJar);
            return new Response(null, { status: 204 });
          }
          assert.equal(key, `${slug}/${revision}${COURSE_PATH}`);
          outgoing = request;
          const headers = { "Content-Type": "text/html", "Set-Cookie": "untrusted=1" };
          if (new URL(request.url).pathname.endsWith("/outside")) {
            return new Response(null, { status: 302, headers: { ...headers, Location: "/unrelated" } });
          }
          return new Response("<h1>Student project</h1>", { headers });
        },
      }),
    },
  };
  const submission = new Submission({ storage, waitUntil() {} }, env);
  try {
    const upload = (overrides, body = fakeJar) => worker.fetch(new Request(`${origin}${COURSE_PATH}/api/submissions`, {
      method: "POST", body, headers: {
        Origin: origin, "Content-Type": "application/octet-stream", "X-Jar-Filename": filename, "X-Submission-Code": code,
        "X-Project-Key": projectKey, "X-Project-Title": "My%20Project", ...overrides,
      },
    }), env);

    assert.equal((await upload({ Origin: "https://other.example" })).status, 403);
    assert.equal((await upload({ "X-Submission-Code": "invalid" })).status, 403);
    assert.equal((await upload({ "X-Project-Title": "" })).headers.get("X-Error-Field"), "title");
    const duplicate = await upload({ "X-Project-Title": "Reserved%20Title" });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.headers.get("X-Error-Field"), "title");
    assert.equal((await upload({}, "invalid archive")).status, 400);
    assert.equal(bootRequests, 0);
    assert.equal(gallery.size, 0);
    assert.equal((await worker.fetch(new Request(`${project}/`), env)).status, 404);

    const submitted = await upload({});
    assert.equal(submitted.status, 201);
    assert.deepEqual(await submitted.json(), { url: new URL(project).pathname });
    assert.deepEqual([...gallery], [slug]);
    const titleStatus = await submission.fetch(new Request("https://submission/status"));
    assert.deepEqual(await titleStatus.json(), { title: "My Project" });
    assert.equal((await upload({ "X-Project-Key": randomUUID() })).status, 409);
    assert.equal(bootRequests, 1);
    assert.equal((await upload({ "X-Project-Title": "my%20project" })).status, 201);
    const stored = await submission.fetch(new Request(`https://submission/jar/${revision}`));
    assert.deepEqual(new Uint8Array(await stored.arrayBuffer()), fakeJar);

    rejection = true;
    const replacement = Uint8Array.from(fakeJar);
    replacement[10] = 1;
    assert.equal((await upload({}, replacement)).status, 422);

    const redirect = await worker.fetch(new Request(project), env);
    assert.equal(redirect.headers.get("Location"), `${project}/`);
    const response = await worker.fetch(new Request(`${project}/`, { headers: { Cookie: "private=1" } }), env);
    assert.equal(await response.text(), "<h1>Student project</h1>");
    assert.match(response.headers.get("Content-Security-Policy"), /^sandbox allow-scripts allow-forms;/);
    assert.equal(response.headers.get("Set-Cookie"), null);
    assert.equal(outgoing.headers.get("Cookie"), null);
    assert.equal((await worker.fetch(new Request(`${project}/outside`), env)).status, 502);
  } finally {
    database.close();
  }
});
