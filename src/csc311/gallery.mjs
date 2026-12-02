import { createHash } from "node:crypto";
import { DurableObject } from "cloudflare:workers";
import { COURSE_PATH, titleKey } from "./project.mjs";

const LEGACY_DEMO = "service_request_r00000000";
const PAGE_SIZE = 24;
const TITLE_LEASE_MS = 5 * 60_000;
const ICONS = ["book-stack", "castle", "chat-bubbles", "documents", "graduation-cap", "heart",
  "lightbulb", "megaphone", "microscope", "package", "paint-palette", "shield", "terminal", "weather"];
const COLORS = [["006456", "ffba00"], ["244780", "78bfed"], ["82483b", "f3b78f"], ["59427d", "c4aaec"]];

export class ProjectDirectory extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS titles (
      title_key TEXT PRIMARY KEY, slug TEXT NOT NULL, token TEXT NOT NULL, expires INTEGER NOT NULL
    )`);
  }

  async add(slug) {
    if ([LEGACY_DEMO, "sample_student_r00000000", "csc311-portal-check"].includes(slug)) return;
    if (!await this.ctx.storage.get(slug)) await this.ctx.storage.put(slug, true);
  }

  async page(after) {
    const entries = await this.ctx.storage.list({ limit: PAGE_SIZE + 1, ...(after ? { startAfter: after } : {}) });
    const slugs = [...entries.keys()];
    const page = slugs.slice(0, PAGE_SIZE);
    return { slugs: page, next: slugs.length > PAGE_SIZE ? page.at(-1) : null };
  }

  titleClaim(key) {
    return this.ctx.storage.sql.exec("SELECT slug, token, expires FROM titles WHERE title_key = ?", key).toArray()[0];
  }

  async titleAvailable(slug, key) {
    return this.titleAvailableForClaim(slug, key, this.titleClaim(key));
  }

  async titleAvailableForClaim(slug, key, claim) {
    if (claim && claim.slug !== slug && claim.expires > Date.now()) return false;

    // Older submissions used names derived from filenames and have no title claim.
    const entries = await this.ctx.storage.list();
    const owners = new Set([LEGACY_DEMO, ...entries.keys()].filter((name) => titleKey(defaultTitle(name)) === key));
    if (claim) owners.add(claim.slug);
    owners.delete(slug);
    for (const name of owners) {
      const title = await publishedTitle(this.env, name);
      if (title !== null && titleKey(title) === key) return false;
    }
    return true;
  }

  async reserveTitle(slug, key) {
    const claim = this.titleClaim(key);
    if (!await this.titleAvailableForClaim(slug, key, claim)) return null;
    const current = this.titleClaim(key);
    if (current?.token !== claim?.token || current?.expires !== claim?.expires) return null;
    const token = crypto.randomUUID();
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO titles VALUES (?, ?, ?, ?)", key, slug, token, Date.now() + TITLE_LEASE_MS);
    return token;
  }

  renewTitle(key, token) {
    const sql = this.ctx.storage.sql;
    const claim = sql.exec("SELECT token FROM titles WHERE title_key = ?", key).toArray()[0];
    if (claim?.token !== token) return false;
    sql.exec("UPDATE titles SET expires = ? WHERE title_key = ?", Date.now() + TITLE_LEASE_MS, key);
    return true;
  }

  releaseTitle(key, token) {
    // Keep the last owner for checking whether the title is still published.
    this.ctx.storage.sql.exec("UPDATE titles SET expires = 0 WHERE title_key = ? AND token = ?", key, token);
  }
}

export function directory(env) {
  return env.PROJECT_DIRECTORY.getByName("csc311");
}

export async function listProjects(env, after) {
  const { slugs, next } = await directory(env).page(after);
  if (!after) slugs.unshift(LEGACY_DEMO);
  const projects = [];
  for (let index = 0; index < slugs.length; index += 6) {
    const batch = await Promise.all(slugs.slice(index, index + 6).map(async (slug) => {
      const title = await publishedTitle(env, slug);
      return title === null ? null : galleryCard(slug, title);
    }));
    projects.push(...batch.filter(Boolean));
  }
  return { projects, next };
}

async function publishedTitle(env, slug) {
  const response = await env.SUBMISSIONS.getByName(slug).fetch("https://submission/status");
  if (response.status === 404) return null;
  if (response.status === 204) return defaultTitle(slug);
  if (response.status !== 200) throw new Error("Unable to verify project availability");
  return (await response.json()).title;
}

function isDemo(slug) {
  return slug === LEGACY_DEMO || slug === "servicerequest" || slug === "service-request";
}

export function defaultTitle(slug) {
  const name = slug.match(/^([a-z'-]+)_([a-z'-]+)(?:_r[0-9]{8})?$/);
  return isDemo(slug) ? "servicerequest" : name ? `${name[2][0]}${name[1]}` : slug;
}

export function galleryCard(slug, title = defaultTitle(slug)) {
  const [iconIndex, colorIndex] = createHash("sha256").update(slug).digest();
  const template = isDemo(slug) ? "documents" : ICONS[iconIndex % ICONS.length];
  const [color, accent] = COLORS[colorIndex % COLORS.length];
  const style = new URLSearchParams({ style: "stroke", weight: "1.4", color: `#${color}`, accent: `#${accent}`,
    bg: "#fdfdfd", theme: "light", size: "96" });
  const icon = `https://icons.socialshields.org/api/icons/${template}.svg?${style}`;
  return { title, url: `${COURSE_PATH}/${slug}/`, icon };
}
