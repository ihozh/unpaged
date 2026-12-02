import { createHash } from "node:crypto";

export const COURSE_PATH = "/csc311fall2026";
export const MAX_BYTES = 64 * 1024 * 1024;
export const MAX_TITLE_LENGTH = 80;
const PART_BYTES = 512 * 1024;

export const SLUG = /^[a-z0-9](?:[a-z0-9_.'-]{0,126}[a-z0-9])?$/;
export const PROJECT_KEY = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const RESERVED = new Set(["api", "portal.css", "portal.js", "projects", "projects.js"]);

export function slugFromFilename(filename) {
  const lower = filename.toLowerCase();
  const slug = lower.slice(0, -4);
  return lower.endsWith(".jar") && SLUG.test(slug) && !RESERVED.has(slug) ? slug : null;
}

export function normalizeTitle(value) {
  const title = value.normalize("NFC").trim().replace(/\s+/gu, " ");
  return title.length <= MAX_TITLE_LENGTH && !/[\p{Cc}\p{Cf}]/u.test(title) ? title : "";
}

export function titleKey(title) {
  return title.normalize("NFKC").toLowerCase();
}

export function reply(message, status, headers) {
  return Response.json({ message }, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

export async function stageJar(request, writePart) {
  const declared = Number(request.headers.get("Content-Length"));
  if (declared > MAX_BYTES) return reply("The JAR must be 64 MiB or smaller.", 413);
  if (!request.body) return reply("Choose an executable JAR file.", 400);

  const reader = request.body.getReader();
  const hash = createHash("sha256");
  const part = new Uint8Array(PART_BYTES);
  let index = 0;
  let used = 0;
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        return reply("The JAR must be 64 MiB or smaller.", 413);
      }
      hash.update(value);
      for (let position = 0; position < value.length;) {
        const length = Math.min(PART_BYTES - used, value.length - position);
        part.set(value.subarray(position, position + length), used);
        used += length;
        position += length;
        if (used === PART_BYTES) {
          if (index === 0 && !hasZipHeader(part)) {
            await reader.cancel();
            return reply("Choose an executable JAR file.", 400);
          }
          writePart(index++, part.buffer);
          used = 0;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  if (size < 22 || (index === 0 && !hasZipHeader(part))) {
    return reply("Choose an executable JAR file.", 400);
  }
  if (used) writePart(index, part.slice(0, used).buffer);
  return { size, revision: hash.digest("hex") };
}

function hasZipHeader(bytes) {
  return new DataView(bytes.buffer).getUint32(0) === 0x504b0304;
}
