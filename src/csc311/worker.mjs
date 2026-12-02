import { createHash, timingSafeEqual } from "node:crypto";
import { COURSE_PATH, MAX_TITLE_LENGTH, normalizeTitle, PROJECT_KEY, reply, SLUG, slugFromFilename, titleKey } from "./project.mjs";
import { directory, listProjects } from "./gallery.mjs";
export { ProjectDirectory } from "./gallery.mjs";
export { JavaProject, Submission } from "./runtime.mjs";

const ASSETS = new Map([["/", "/"], ["/portal.css", "/portal.css"], ["/portal.js", "/portal.js"],
  ["/projects/", "/projects/"], ["/projects.js", "/projects.js"]]);
const REQUEST_HEADERS = ["accept", "accept-language", "content-type", "if-modified-since", "if-none-match", "range"];
const RESPONSE_HEADERS = ["accept-ranges", "content-encoding", "content-language", "content-range", "content-type", "etag", "last-modified"];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === COURSE_PATH) return redirect(url, `${COURSE_PATH}/`);
    if (!url.pathname.startsWith(`${COURSE_PATH}/`)) return new Response("Page not found.", { status: 404 });

    const path = url.pathname.slice(COURSE_PATH.length);
    if (path === "/api/submissions") return submit(request, env, url);
    if (path === "/api/title") return checkTitle(request, env, url);
    if (path === "/projects") return redirect(url, `${COURSE_PATH}/projects/`);
    if (path === "/api/projects") {
      if (request.method !== "GET") return reply("Use GET to view projects.", 405, { Allow: "GET" });
      const after = url.searchParams.get("after") || "";
      if (after && !SLUG.test(after)) return reply("Invalid project cursor.", 400);
      try {
        const headers = new Headers({ "Cache-Control": "no-store" });
        setPrivacyHeaders(headers);
        return Response.json(await listProjects(env, after), { headers });
      } catch {
        return reply("The project gallery is temporarily unavailable.", 503);
      }
    }

    const asset = ASSETS.get(path);
    if (asset && ["GET", "HEAD"].includes(request.method)) {
      const response = await env.ASSETS.fetch(new Request(new URL(COURSE_PATH + asset, url), { method: request.method }));
      const headers = new Headers(response.headers);
      const galleryImages = path === "/projects/" ? " img-src 'self' https://icons.socialshields.org;" : "";
      headers.set("Content-Security-Policy", `default-src 'self';${galleryImages} frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
      setPrivacyHeaders(headers);
      return new Response(response.body, { status: response.status, headers });
    }

    const slug = path.split("/", 2)[1];
    if (!SLUG.test(slug)) return new Response("Page not found.", { status: 404 });
    const base = `${COURSE_PATH}/${slug}`;
    if (url.pathname === base) return redirect(url, `${base}/`);
    return openProject(request, env, url, slug, base);
  },
};

async function checkTitle(request, env, url) {
  if (request.method !== "GET") return reply("Use GET to check a title.", 405, { Allow: "GET" });
  const title = normalizeTitle(url.searchParams.get("title") || "");
  if (!title) return reply(`Enter a project title of 1 to ${MAX_TITLE_LENGTH} characters.`, 400);
  const slug = slugFromFilename(url.searchParams.get("filename") || "");
  try {
    const available = await directory(env).titleAvailable(slug, titleKey(title));
    return Response.json({ available }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return reply("The title could not be checked. Try again shortly.", 503);
  }
}

function redirect(url, pathname) {
  const target = new URL(url);
  target.pathname = pathname;
  return new Response(null, { status: 308, headers: { Location: target.href, "Referrer-Policy": "no-referrer" } });
}

async function submit(request, env, url) {
  if (request.method !== "POST") return reply("Use the submission form to upload a JAR.", 405, { Allow: "POST" });
  if (request.headers.get("Origin") !== url.origin || request.headers.get("Content-Type") !== "application/octet-stream") {
    return reply("Upload your file using the CSC 311 submission form.", 403);
  }
  if (!env.CSC311_SUBMISSION_CODE) return reply("Submissions are currently closed.", 503);
  const slug = slugFromFilename(request.headers.get("X-Jar-Filename") || "");
  if (!slug) return reply("Use a .jar filename such as lastname_firstname.jar or service-request.jar.", 400);

  const code = request.headers.get("X-Submission-Code") || "";
  if (!timingSafeEqual(sha256(code), sha256(env.CSC311_SUBMISSION_CODE))) {
    return reply("The submission code is incorrect. Check the code from your instructor.", 403);
  }

  let title = "";
  try { title = normalizeTitle(decodeURIComponent(request.headers.get("X-Project-Title") || "")); } catch { /* Reject invalid encodings. */ }
  if (!title) return reply(`Enter a project title of 1 to ${MAX_TITLE_LENGTH} characters.`, 400, { "X-Error-Field": "title" });

  const suppliedKey = request.headers.get("X-Project-Key");
  if (suppliedKey !== null && !PROJECT_KEY.test(suppliedKey)) return reply("The project key is invalid.", 400);
  const projectKey = suppliedKey ?? crypto.randomUUID();
  const headers = new Headers({ "X-Project-Slug": slug, "X-Project-Owner": sha256(projectKey).toString("hex"),
    "X-Project-Title": encodeURIComponent(title) });
  if (request.headers.has("Content-Length")) headers.set("Content-Length", request.headers.get("Content-Length"));
  try {
    const response = await env.SUBMISSIONS.getByName(slug).fetch("https://submission/upload", {
      method: "POST", headers, body: request.body,
    });
    if (!response.ok || suppliedKey !== null) return response;
    return Response.json({ ...await response.json(), projectKey }, { status: response.status, headers: response.headers });
  } catch {
    return reply("The submission service is temporarily unavailable. Try again shortly.", 503);
  }
}

function sha256(value) {
  return createHash("sha256").update(value).digest();
}

async function openProject(request, env, url, slug, base) {
  const origin = request.headers.get("Origin");
  if (request.method === "OPTIONS" && origin === "null") {
    return new Response(null, { status: 204, headers: {
      "Access-Control-Allow-Origin": "null",
      "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE",
      "Access-Control-Allow-Headers": "Content-Type, If-None-Match, Range",
      "Cache-Control": "no-store",
    } });
  }
  const methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
  if (!methods.includes(request.method)) return reply("This request method is unavailable.", 405, { Allow: methods.join(", ") });
  if (!["GET", "HEAD"].includes(request.method) && origin !== "null" && origin !== url.origin) return reply("This request origin is unavailable.", 403);

  const headers = copyHeaders(request.headers, REQUEST_HEADERS);
  headers.set("X-Project-Slug", slug);
  try {
    const response = await env.SUBMISSIONS.getByName(slug).fetch(new Request(url, {
      method: request.method, headers, body: request.body, redirect: "manual",
    }));
    const result = copyHeaders(response.headers, RESPONSE_HEADERS);
    const location = response.headers.get("Location");
    if (location) {
      const destination = new URL(location, url);
      if (destination.hostname === "container" && destination.protocol === "http:") {
        destination.protocol = url.protocol;
        destination.host = url.host;
      }
      if (destination.origin !== url.origin || (destination.pathname !== base && !destination.pathname.startsWith(`${base}/`))) {
        return reply("That redirect is outside this project.", 502);
      }
      result.set("Location", destination.href);
    }
    const source = `${url.origin}${base}/`;
    result.set("Content-Type", result.get("Content-Type") || "application/octet-stream");
    result.set("Content-Security-Policy", [
      "sandbox allow-scripts allow-forms", "default-src 'none'", "base-uri 'none'", "object-src 'none'",
      "frame-src 'none'", "frame-ancestors 'none'", `form-action ${source}`, `connect-src ${source}`,
      `script-src ${source} 'unsafe-inline'`, `style-src ${source} 'unsafe-inline'`,
      `img-src ${source} data: blob:`, `font-src ${source} data:`, `media-src ${source} blob:`,
    ].join("; "));
    result.set("Access-Control-Allow-Origin", "null");
    result.set("Cache-Control", "no-store");
    setPrivacyHeaders(result);
    return new Response(response.body, { status: response.status, headers: result });
  } catch {
    return reply("This project is temporarily unavailable. Reload to try again.", 503);
  }
}

function copyHeaders(source, names) {
  const headers = new Headers();
  for (const name of names) if (source.has(name)) headers.set(name, source.get(name));
  return headers;
}

function setPrivacyHeaders(headers) {
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Robots-Tag", "noindex, nofollow");
}
