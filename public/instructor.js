import { parseDeck, fillAssets, sendQuiz } from "/slide-runtime.js";
import { filesFromZip, filesFromFolder, pickDeck } from "/deck-loader.js";

const $ = (id) => document.getElementById(id);
// Keep these in sync with src/worker.js
const MAX_PAGE_CHARS = 900_000;
const MAX_ASSET_BYTES = 25 * 1024 * 1024;
const MAX_DECK_BYTES = 200 * 1024 * 1024;
const MAX_NOTES_CHARS = 20_000;
const NOTES_KEY = "unpaged.notes"; // "off" once you hide the notes panel
const TOKEN_KEY = "unpaged.session"; // the signed-in session, kept on this device

const params = new URLSearchParams(location.search);
const code = (params.get("c") || "").toUpperCase() || null;
// A projector window: opened from the teaching screen to show the page alone on a second display.
const isScreen = params.has("screen");
const clientId = crypto.randomUUID(); // tells this window's own page turns from another window's
let token = "";
try {
  token = localStorage.getItem(TOKEN_KEY) || "";
  localStorage.removeItem("unpaged.passcode"); // from before instructors had accounts
} catch {}

let course = null;
let pending = null; // deck chosen in the "Add a deck" form: { text, assets }
let room = null; // live class: { deckId, pages: [titles], index, quiz, hasNotes }
// room.quiz, when the page has one: { answered, revealed, results: [per quiz] }
const pageCache = new Map();
const notesCache = new Map();
let notesOn = true;
let presentNotes = false; // notes beside the page while presenting: off each time you start presenting
try {
  notesOn = localStorage.getItem(NOTES_KEY) !== "off";
} catch {}
let ws = null;
let retryMs = 1000;
let pingTimer = null;

function show(view) {
  for (const id of ["login", "courses", "course", "room"]) $(id).hidden = id !== view;
  $("footer").hidden = view === "room";
}

// Every instructor request carries the session. A 401 sends you back to sign-in.
async function call(path, options = {}) {
  const res = await fetch(`/api${path}`, {
    ...options,
    headers: { ...options.headers, Authorization: `Bearer ${token}` },
  });
  if (res.status === 401) {
    show("login");
    throw new Error("Sign in again.");
  }
  return res;
}
const api = (path, options) => call(`/courses${path}`, options);

const mb = (bytes) => (bytes / 1024 / 1024).toFixed(1) + " MB";
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// ---------- Courses ----------

async function showCourses() {
  const res = await api("");
  const list = await res.json();
  $("no-courses").hidden = list.length > 0;
  $("course-list").replaceChildren(
    ...list.map((c) => {
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.className = "open";
      a.href = `/instructor?c=${c.code}`;
      a.textContent = c.title;
      const meta = document.createElement("span");
      meta.className = "meta";
      meta.textContent = c.code;
      const del = document.createElement("button");
      del.className = "btn-quiet";
      del.textContent = "Delete";
      del.onclick = async () => {
        const error = await deleteCourse(c.code, c.title);
        $("list-error").textContent = error || "";
        if (error === null) showCourses();
      };
      li.append(a, meta, del);
      return li;
    }),
  );
  showAccount(await (await call("/account")).json());
  show("courses");
}

// Asks first. Returns null once the course is deleted, undefined if you said no, or what went wrong.
async function deleteCourse(courseCode, title) {
  if (!confirm(`Delete the course “${title}” (${courseCode})?\n\nAll its decks and media, the sign-in sheets and the quiz answers are deleted, and the course code stops working. This cannot be undone.`)) return undefined;
  const res = await api(`/${courseCode}`, { method: "DELETE" });
  if (res.ok) return null;
  return res.status === 409 ? "A class is live in this course. End it first." : "Could not delete the course. Try again.";
}

// ---------- Account ----------

function showAccount(account) {
  $("who").textContent = account.name;
  $("worker-now").textContent = account.worker ? `New courses are stored in ${account.worker}.` : "";
  $("worker-origin").value = account.worker || "";
  $("worker-key").value = "";
  $("worker-off").hidden = !account.worker;
  $("invites").hidden = !account.owner;
  $("account-email").value = account.email || "";
  $("email-now").textContent = account.email ? "" : "You have not given one yet.";
  $("accounts").hidden = !account.owner;
  if (account.owner) showInvites();
  if (account.owner) showAccounts(account.name);
}

// ---------- Instructor accounts and password reset links (site owner) ----------

async function showAccounts(me) {
  const res = await call("/accounts");
  if (!res.ok) return;
  const time = (ms) => new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  $("account-list").replaceChildren(
    ...(await res.json()).map((acct) => {
      const li = document.createElement("li");
      const name = document.createElement("code");
      name.textContent = acct.name;
      const meta = document.createElement("span");
      meta.className = "meta";
      const about = [acct.name === me ? "You" : "", acct.owner ? "Site owner" : "", acct.email || "No email"].filter(Boolean);
      const describe = (until) => (meta.textContent = [...about, until ? `Reset link works until ${time(until)}` : ""].filter(Boolean).join(" · "));
      describe(acct.resetUntil);
      // The link is shown once, when it is made: only its digest is kept after that.
      const link = document.createElement("input");
      link.type = "text";
      link.readOnly = true;
      link.className = "reset-link";
      link.setAttribute("aria-label", `Reset link for ${acct.name}`);
      link.hidden = true;
      link.onfocus = () => link.select();
      const make = document.createElement("button");
      make.type = "button";
      make.className = "btn-quiet";
      make.textContent = acct.resetUntil ? "New reset link" : "Reset link";
      const withdraw = document.createElement("button");
      withdraw.type = "button";
      withdraw.className = "btn-quiet";
      withdraw.textContent = "Withdraw";
      withdraw.hidden = !acct.resetUntil;
      const path = `/accounts/${encodeURIComponent(acct.name)}/reset`;
      make.onclick = async () => {
        $("accounts-error").textContent = "";
        try {
          const res = await call(path, { method: "POST" });
          if (!res.ok) throw new Error(await res.text());
          const made = await res.json();
          link.value = `${location.origin}/instructor?reset=${made.token}&name=${encodeURIComponent(made.name)}`;
          link.hidden = false;
          withdraw.hidden = false;
          describe(made.expires);
          let copied = false;
          try {
            await navigator.clipboard.writeText(link.value);
            copied = true;
          } catch {}
          make.textContent = copied ? "Copied" : "New reset link";
          setTimeout(() => (make.textContent = "New reset link"), 1500);
        } catch (err) {
          $("accounts-error").textContent = err.message;
        }
      };
      withdraw.onclick = async () => {
        $("accounts-error").textContent = "";
        try {
          const res = await call(path, { method: "DELETE" });
          if (!res.ok) throw new Error(await res.text());
          link.hidden = true;
          withdraw.hidden = true;
          make.textContent = "Reset link";
          describe(null);
        } catch (err) {
          $("accounts-error").textContent = err.message;
        }
      };
      li.append(name, make, withdraw, meta, link);
      return li;
    }),
  );
}

// ---------- Invitation codes (site owner) ----------

async function showInvites() {
  const res = await call("/invites");
  if (!res.ok) return;
  $("invite-list").replaceChildren(
    ...(await res.json()).map((inv) => {
      const li = document.createElement("li");
      li.className = inv.usedBy ? "used" : "";
      const code = document.createElement("code");
      code.textContent = inv.code;
      const meta = document.createElement("span");
      meta.className = "meta";
      meta.textContent = [inv.note, inv.usedBy ? `Used by ${inv.usedBy}` : "Not used yet"].filter(Boolean).join(" · ");
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "btn-quiet";
      copy.textContent = "Copy link";
      copy.hidden = Boolean(inv.usedBy);
      copy.onclick = async () => {
        await navigator.clipboard.writeText(`${location.origin}/instructor?invite=${inv.code}`);
        copy.textContent = "Copied";
        setTimeout(() => (copy.textContent = "Copy link"), 1500);
      };
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "btn-quiet";
      remove.textContent = inv.usedBy ? "Remove" : "Withdraw";
      remove.onclick = async () => {
        await call(`/invites/${inv.code}`, { method: "DELETE" });
        showInvites();
      };
      li.append(code, copy, remove, meta);
      return li;
    }),
  );
}

$("invite-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("invite-error").textContent = "";
  try {
    const res = await call("/invites", { method: "POST", body: JSON.stringify({ note: $("invite-note").value }) });
    if (!res.ok) throw new Error(await res.text());
    $("invite-note").value = "";
    showInvites();
  } catch (err) {
    $("invite-error").textContent = err.message;
  }
});

$("worker-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("worker-error").textContent = "";
  try {
    const res = await call("/account/worker", { method: "PUT", body: JSON.stringify({ origin: $("worker-origin").value, key: $("worker-key").value }) });
    if (!res.ok) throw new Error(await res.text());
    await showCourses(); // courses already in that Worker are listed now
  } catch (err) {
    $("worker-error").textContent = err.message;
  }
});
$("worker-off").addEventListener("click", async () => {
  if (!confirm("New courses will be stored on this site. Courses already in your Worker stay there, and you will not be able to manage them from here until you enter it again.")) return;
  const res = await call("/account/worker", { method: "DELETE" });
  if (res.ok) showAccount(await res.json());
});

$("email-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("email-error").textContent = "";
  $("email-done").textContent = "";
  try {
    const res = await call("/account/email", { method: "PUT", body: JSON.stringify({ email: $("account-email").value, current: $("email-current").value }) });
    if (!res.ok) throw new Error(await res.text());
    const saved = (await res.json()).email;
    $("email-current").value = "";
    $("email-now").textContent = saved ? "" : "You have not given one yet.";
    $("email-done").textContent = saved ? "Saved." : "Removed.";
  } catch (err) {
    $("email-error").textContent = err.message;
  }
});
$("password-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("password-error").textContent = "";
  $("password-done").textContent = "";
  try {
    const res = await call("/account/password", { method: "POST", body: JSON.stringify({ current: $("password-current").value, password: $("password-new").value }) });
    if (!res.ok) throw new Error(await res.text());
    e.target.reset();
    $("password-done").textContent = "Changed.";
  } catch (err) {
    $("password-error").textContent = err.message;
  }
});

$("new-course").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("course-error").textContent = "";
  try {
    const res = await api("", { method: "POST", body: JSON.stringify({ title: $("course-name").value }) });
    if (!res.ok) throw new Error("Could not create the course. Try again.");
    location.href = `/instructor?c=${(await res.json()).code}`;
  } catch (err) {
    $("course-error").textContent = err.message;
  }
});

// ---------- One course ----------

async function loadCourse() {
  const res = await api(`/${code}`);
  if (!res.ok) return false;
  course = await res.json();
  document.title = `${course.title} · Unpaged · Social Shields`;
  $("course-title").textContent = course.title;
  $("course-code").textContent = code;
  $("no-decks").hidden = course.decks.length > 0;
  $("deck-list").replaceChildren(...course.decks.map(deckRow));
  return true;
}

function deckRow(d) {
  const li = document.createElement("li");
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = d.title;
  const meta = document.createElement("span");
  meta.className = "meta";
  meta.textContent = plural(d.pages, "page");
  const badge = document.createElement("span");
  badge.className = d.status === "live" ? "badge live" : "badge";
  badge.textContent = { draft: "Not taught yet", live: "Live now", released: "Open to students" }[d.status];

  const start = document.createElement("button");
  start.className = "ss-btn";
  start.textContent = d.status === "live" ? "Resume class" : d.status === "released" ? "Teach again" : "Start class";
  start.disabled = Boolean(course.live) && course.live.deckId !== d.id;
  start.onclick = () => startClass(d);

  const del = document.createElement("button");
  del.className = "btn-quiet";
  del.textContent = "Delete";
  del.disabled = d.status === "live";
  del.onclick = async () => {
    if (!confirm(`Delete “${d.title}”? Students will no longer be able to open it.`)) return;
    const res = await api(`/${code}/decks/${d.id}`, { method: "DELETE" });
    $("deck-error").textContent = res.ok ? "" : "Could not delete the deck.";
    loadCourse();
  };

  // Ask students for their RAM ID during a live class of this deck.
  const ask = document.createElement("label");
  ask.className = "check";
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = d.requireId;
  box.disabled = d.status === "live";
  box.onchange = async () => {
    const res = await api(`/${code}/decks/${d.id}/settings`, { method: "POST", body: JSON.stringify({ requireId: box.checked }) });
    $("deck-error").textContent = res.ok ? "" : "Could not change that setting.";
    loadCourse();
  };
  ask.append(box, " Ask for RAM ID");

  li.append(name, badge, meta, ask);
  if (d.requireId && d.status !== "draft") {
    const sheet = document.createElement("button");
    sheet.className = "btn-quiet";
    sheet.textContent = "Sign-in sheet";
    sheet.title = "Who signed in to the last class of this deck and what they answered, as a CSV file.";
    sheet.onclick = () => downloadSheet(d);
    li.append(sheet);
  }
  li.append(start, del);
  return li;
}

// The sign-in sheet: one row per RAM ID, with when it signed in and what it answered.
async function downloadSheet(d) {
  const res = await api(`/${code}/decks/${d.id}/report`);
  if (!res.ok) return ($("deck-error").textContent = "Could not get the sign-in sheet.");
  const { signedIn, quizzes } = await res.json();
  const ids = [...new Set([...Object.keys(signedIn), ...quizzes.flatMap((q) => Object.keys(q.answers))])].sort();
  const letter = (n) => String.fromCharCode(65 + n);
  const rows = [["RAM ID", "Signed in", ...quizzes.map((q) => `Page ${q.page + 1} Q${q.quiz + 1} (answer ${q.correct.map(letter).join("") || "none"})`), "Correct"]];
  for (const id of ids) {
    const given = quizzes.map((q) => q.answers[id]);
    const right = quizzes.filter((q, i) => q.correct.includes(given[i])).length;
    rows.push([id, signedIn[id] ? new Date(signedIn[id]).toLocaleString() : "", ...given.map((g) => (g === undefined ? "" : letter(g))), `${right} of ${quizzes.length}`]);
  }
  const csv = rows.map((r) => r.map((cell) => `"${String(cell).replaceAll('"', '""')}"`).join(",")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv" }));
  a.download = `${d.title} sign-in sheet.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

$("copy").addEventListener("click", async () => {
  await navigator.clipboard.writeText(`${location.origin}/?c=${code}`);
  $("copy").textContent = "Copied";
  setTimeout(() => ($("copy").textContent = "Copy student link"), 1500);
});

$("delete-course").addEventListener("click", async () => {
  const error = await deleteCourse(code, course.title);
  $("course-delete-error").textContent = error || "";
  if (error === null) location.href = "/instructor";
});

// ---------- Add a deck ----------

function failDeck(message) {
  pending = null;
  $("add-error").textContent = message;
  $("deck-info").textContent = "";
  $("add").disabled = true;
}

async function chooseDeck(read, fallbackTitle) {
  $("add-error").textContent = "";
  try {
    const { text, assets } = await read();
    const deck = parseDeck(text, assets.size > 0);
    const tooBig = deck.pages.findIndex((p) => p.html.length > MAX_PAGE_CHARS);
    if (tooBig >= 0) {
      return failDeck(`Page ${tooBig + 1} is too large. Put images and other media in separate files next to the deck instead of embedding them.`);
    }
    const longNotes = deck.pages.findIndex((p) => (p.notes || "").length > MAX_NOTES_CHARS);
    if (longNotes >= 0) return failDeck(`The speaker notes on page ${longNotes + 1} are too long. Keep them under ${MAX_NOTES_CHARS.toLocaleString()} characters a page.`);
    let total = 0;
    for (const [path, blob] of assets) {
      if (blob.size > MAX_ASSET_BYTES) return failDeck(`“${path}” is ${mb(blob.size)}. Each media file can be at most ${mb(MAX_ASSET_BYTES)}.`);
      total += blob.size;
    }
    if (total > MAX_DECK_BYTES) return failDeck(`This deck's media adds up to ${mb(total)}. The limit is ${mb(MAX_DECK_BYTES)}.`);

    pending = { pages: deck.pages, assets };
    $("deck-name").value = deck.title || fallbackTitle;
    const withNotes = deck.pages.filter((p) => p.notes).length;
    $("deck-info").textContent =
      plural(deck.pages.length, "page") +
      (withNotes ? `, speaker notes on ${withNotes}` : "") +
      (assets.size ? `, ${plural(assets.size, "media file")} (${mb(total)})` : "");
    $("add").disabled = false;
  } catch (err) {
    failDeck(err.message || "Could not read this deck.");
  }
}

$("file").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  $("folder").value = "";
  const name = file.name.replace(/\.(html?|zip)$/i, "");
  if (/\.zip$/i.test(file.name)) chooseDeck(async () => pickDeck(await filesFromZip(file)), name);
  else chooseDeck(async () => ({ text: await file.text(), assets: new Map() }), name);
});
$("folder").addEventListener("change", (e) => {
  const files = e.target.files;
  if (!files.length) return;
  $("file").value = "";
  chooseDeck(() => pickDeck(filesFromFolder(files)), (files[0].webkitRelativePath || "").split("/")[0] || "Untitled deck");
});

$("add-deck").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!pending) return;
  $("add").disabled = true;
  $("add-error").textContent = "";
  const id = crypto.randomUUID();
  const { pages, assets } = pending;
  try {
    // Media first, so the deck never appears with missing files.
    const queue = [...assets];
    let done = 0;
    const worker = async () => {
      for (let item; (item = queue.shift()); ) {
        const [path, blob] = item;
        const url = `/${code}/decks/${id}/assets/` + path.split("/").map(encodeURIComponent).join("/");
        const res = await api(url, { method: "PUT", body: blob });
        if (!res.ok) throw new Error(`Uploading “${path}” failed.`);
        $("deck-info").textContent = `Uploading media: ${++done} of ${assets.size}`;
      }
    };
    await Promise.all([worker(), worker(), worker()]);

    const res = await api(`/${code}/decks`, { method: "POST", body: JSON.stringify({ id, title: $("deck-name").value, pages }) });
    if (!res.ok) throw new Error("Could not save the deck. Try again.");
  } catch (err) {
    $("add-error").textContent = err.message;
    $("add").disabled = false;
    return;
  }
  pending = null;
  e.target.reset();
  $("deck-info").textContent = "Deck added. Students cannot open it until you have taught it.";
  loadCourse();
});

// ---------- Teaching ----------

async function startClass(d) {
  $("deck-error").textContent = "";
  const started = await api(`/${code}/decks/${d.id}/start`, { method: "POST" });
  if (!started.ok) {
    $("deck-error").textContent = started.status === 409 ? "Another class is live in this course. End it first." : "Could not start the class.";
    return;
  }
  const live = await started.json();
  const deck = await (await api(`/${code}/decks/${d.id}`)).json();
  room = { deckId: d.id, pages: deck.pages, index: -1, hasNotes: Boolean(deck.notes) };
  pageCache.clear();
  notesCache.clear();
  $("notes-toggle").hidden = !room.hasNotes;
  layoutNotes();

  $("room-title").textContent = deck.title;
  $("room-code").textContent = code;
  $("page-list").replaceChildren(
    ...deck.pages.map((title, i) => {
      const b = document.createElement("button");
      b.textContent = `${i + 1}. ${title}`;
      b.title = title;
      b.onclick = () => go(i);
      return b;
    }),
  );
  show("room");
  await go(live.index, false);
}

async function pageHtml(index) {
  if (!pageCache.has(index)) {
    const res = await api(`/${code}/decks/${room.deckId}/pages/${index}`);
    pageCache.set(index, fillAssets(await res.text(), code, room.deckId));
  }
  return pageCache.get(index);
}

// Speaker notes. They are never part of the page students get: this is a separate,
// instructor-only request.
async function pageNotes(index) {
  if (!notesCache.has(index)) {
    const res = await api(`/${code}/decks/${room.deckId}/pages/${index}/notes`);
    if (!res.ok) return "";
    notesCache.set(index, await res.text());
  }
  return notesCache.get(index);
}

// Notes come from the deck file, so only plain formatting is kept: no attributes, no scripts,
// nothing that loads or links anywhere.
const NOTE_TAGS = new Set("P BR HR UL OL LI STRONG B EM I U S MARK CODE PRE BLOCKQUOTE SUB SUP SPAN DIV H1 H2 H3 H4 H5 H6 TABLE THEAD TBODY TR TH TD".split(" "));
function cleanNotes(html) {
  const out = document.createDocumentFragment();
  const copy = (from, to) => {
    for (const node of from.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) to.append(node.textContent);
      if (node.nodeType !== Node.ELEMENT_NODE || /^(script|style|template)$/i.test(node.tagName)) continue;
      const el = NOTE_TAGS.has(node.tagName) ? document.createElement(node.tagName) : null;
      if (el) to.append(el);
      copy(node, el || to);
    }
  };
  copy(new DOMParser().parseFromString(html, "text/html").body, out);
  return out;
}

// While presenting, notes show only when asked for: that screen may be the one on the projector.
// A projector window never shows them.
function layoutNotes() {
  const on = Boolean(room?.hasNotes) && !isScreen && (presenting ? presentNotes : notesOn);
  $("room").classList.toggle("has-notes", on);
  $("notes").hidden = !on;
  $("present-notes").hidden = !presenting || isScreen || !room?.hasNotes;
  $("present-notes").setAttribute("aria-pressed", String(presentNotes));
  $("notes-toggle").textContent = notesOn ? "Hide notes" : "Show notes";
  $("notes-toggle").setAttribute("aria-pressed", String(notesOn));
}

async function showNotes(index) {
  if (!room.hasNotes) return;
  const html = await pageNotes(index);
  if (room?.index !== index) return;
  const body = $("notes-body");
  body.classList.toggle("none", !html);
  body.replaceChildren(html ? cleanNotes(html) : "No notes for this page.");
  $("notes").scrollTop = 0;
}

function toggleNotes() {
  if (!room?.hasNotes || isScreen) return;
  if (presenting) presentNotes = !presentNotes;
  else {
    notesOn = !notesOn;
    try {
      localStorage.setItem(NOTES_KEY, notesOn ? "on" : "off");
    } catch {}
  }
  layoutNotes();
}
$("notes-toggle").addEventListener("click", toggleNotes);
$("present-notes").addEventListener("click", toggleNotes);

// Presenting: only the page, full screen, for when your screen is the one on the projector.
// The page list, notes and bars go away; the arrow keys still turn pages. N brings the notes
// back beside the page, for when the screen is yours alone.
let presenting = false;
function setPresenting(on) {
  if (!room) on = false;
  presenting = on;
  presentNotes = false;
  $("room").classList.toggle("presenting", on);
  $("present-exit").hidden = !on;
  layoutNotes();
  if (on) fullScreen();
  else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  syncFull();
}
// Without full screen (an iPhone, or a window that opened without a click) the page still fills the window.
function fullScreen() {
  Promise.resolve($("room").requestFullscreen?.()).catch(() => {}).then(syncFull);
}
const canFull = () => presenting && !document.fullscreenElement && Boolean(document.fullscreenEnabled);
function syncFull() {
  $("present-full").hidden = !canFull();
}
$("present-full").addEventListener("click", fullScreen);
// The projector window. It uses the sign-in remembered on this device.
$("screen").addEventListener("click", () => {
  if (!window.open(`/instructor?c=${code}&screen`, "unpaged-screen", "popup,width=1280,height=720")) setConn(false, "Allow pop-ups to open the projector window.");
});
// The controls show while the pointer moves over them and go again soon after it stops or leaves.
// A timer, not :hover, which can stay stuck once the pointer has moved onto the page in its iframe.
const nav = $("room").querySelector(".nav");
let navTimer = 0;
function wakeNav(on) {
  clearTimeout(navTimer);
  nav.classList.toggle("awake", on);
  if (on) navTimer = setTimeout(wakeNav, 2500, false);
}
nav.addEventListener("pointermove", () => wakeNav(true));
nav.addEventListener("pointerdown", () => wakeNav(true));
nav.addEventListener("pointerleave", () => wakeNav(false));
$("present").addEventListener("click", () => setPresenting(true));
$("present-exit").addEventListener("click", () => setPresenting(false));
// Esc in full screen is handled by the browser; follow it.
// A projector window keeps showing the page alone.
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement && presenting && !isScreen) setPresenting(false);
  syncFull();
});

async function go(index, publish = true) {
  if (!room || index < 0 || index >= room.pages.length || index === room.index) return;
  room.index = index;
  $("pos").textContent = $("present-pos").textContent = `${index + 1} / ${room.pages.length}`;
  $("prev").disabled = index === 0;
  $("next").disabled = index === room.pages.length - 1;
  [...$("page-list").children].forEach((b, i) => {
    b.setAttribute("aria-current", String(i === index));
    if (i === index) b.scrollIntoView({ block: "nearest" });
  });
  // Students first; your own preview loads alongside.
  const sent = publish ? api(`/${code}/goto`, { method: "POST", body: JSON.stringify({ index, from: clientId }) }) : null;
  showNotes(index).catch(() => {});
  const html = await pageHtml(index);
  if (room?.index !== index) return;
  room.quiz = null;
  showQuiz();
  $("stage").srcdoc = html;
  if (sent && !(await sent).ok) setConn(false, "Page turn did not reach students. Try again.");
  const info = await (await api(`/${code}/decks/${room.deckId}/pages/${index}/quiz`)).json();
  if (room?.index !== index || !info.key.length) return;
  room.quiz = { answered: info.answered || 0, revealed: Boolean(info.revealed), results: info.results || [] };
  showQuiz();
}

// Quiz controls under the page: how many students have answered, and the button that shows the answers.
function showQuiz() {
  const q = room?.quiz;
  $("quiz-ctl").hidden = !q;
  $("reveal").hidden = !q || q.revealed;
  // While presenting, a quiz that is still open keeps its count and Show answers on screen.
  $("room").classList.toggle("quiz-open", Boolean(q) && !q.revealed);
  if (!q) return;
  $("answered").textContent = `${q.answered} answered` + (q.revealed ? " · answers shown" : "");
  sendQuiz($("stage"), { selected: [], results: q.results });
}

$("reveal").addEventListener("click", async () => {
  const index = room.index;
  const res = await api(`/${code}/reveal`, { method: "POST" });
  if (!res.ok) return setConn(false, "Could not show the answers. Try again.");
  const results = await res.json();
  if (room?.index !== index || !room.quiz) return;
  room.quiz.revealed = true;
  room.quiz.results = results;
  showQuiz();
});

function setConn(ok, label) {
  $("dot").classList.toggle("on", ok);
  $("conn").textContent = label || (ok ? "Connected" : "Reconnecting…");
}

$("prev").addEventListener("click", () => go(room.index - 1));
$("next").addEventListener("click", () => go(room.index + 1));
async function leaveRoom() {
  $("leave-dialog").close();
  setPresenting(false);
  room = null;
  await loadCourse();
  show("course");
}
async function endClass() {
  const res = await api(`/${code}/end`, { method: "POST" });
  if (!res.ok) return setConn(false, "Could not end the class. Try again.");
  await leaveRoom();
}
// Leaving the teaching screen ends the class unless you choose to keep it live.
$("leave").addEventListener("click", () => {
  $("leave-dialog").returnValue = "";
  $("leave-dialog").showModal();
});
$("leave-dialog").addEventListener("close", (e) => {
  if (e.target.returnValue === "end") endClass();
  if (e.target.returnValue === "keep") leaveRoom();
});
$("end").addEventListener("click", () => {
  if (confirm("End this class? The deck then opens to students, who can browse it on their own.")) endClass();
});

function onKey(key) {
  if (!room) return;
  if (key === "ArrowRight" || key === "PageDown") go(room.index + 1);
  if (key === "ArrowLeft" || key === "PageUp") go(room.index - 1);
}
document.addEventListener("keydown", (e) => {
  if (e.target.closest("input, textarea, dialog")) return;
  onKey(e.key);
  if (!room || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === "n" || e.key === "N") toggleNotes();
  if (e.key === "f" || e.key === "F") canFull() ? fullScreen() : setPresenting(!presenting);
  if (e.key === "Escape" && !isScreen) setPresenting(false);
});
// Arrow keys pressed while focus is inside the page iframe.
window.addEventListener("message", (e) => {
  if (e.source !== $("stage").contentWindow || !e.data) return;
  if (e.data.unpagedKey) onKey(e.data.unpagedKey);
  if (e.data.unpagedReady) showQuiz(); // the page has loaded and asks for its quiz state
});

// The socket reports how many students are connected and how many have answered a quiz.
function connect() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}/api/courses/${code}/ws?role=instructor`);
  ws.onopen = () => {
    retryMs = 1000;
    setConn(true);
    clearInterval(pingTimer);
    pingTimer = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("ping"), 30000);
  };
  ws.onmessage = (e) => {
    if (e.data === "pong") return;
    const msg = JSON.parse(e.data);
    if (msg.type === "count") $("count").textContent = msg.students;
    // Another of your windows turned the page, showed the answers or ended the class.
    if (msg.type === "goto" && room && msg.deckId === room.deckId && msg.from !== clientId) go(msg.index, false);
    if (msg.type === "reveal" && room?.quiz && msg.deckId === room.deckId && msg.page === room.index) {
      room.quiz.revealed = true;
      room.quiz.results = msg.results;
      showQuiz();
    }
    if (msg.type === "end" && room) {
      if (isScreen) window.close();
      leaveRoom();
    }
    if (msg.type === "gone") location.href = "/instructor"; // the course was deleted in another window
    if (msg.type === "answered" && room?.quiz && msg.page === room.index) {
      room.quiz.answered = msg.count;
      showQuiz();
    }
  };
  ws.onclose = () => {
    clearInterval(pingTimer);
    setConn(false);
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 10000);
  };
}

// ---------- Sign-in and startup ----------

async function enter() {
  if (!code) return showCourses();
  // Anyone can read a course, so check here that it is this instructor's before showing the controls.
  if (!(await loadCourse()) || !course.mine) {
    location.href = "/instructor";
    return;
  }
  show("course");
  connect();
  if (isScreen && course.live) {
    await startClass(course.decks.find((d) => d.id === course.live.deckId));
    setPresenting(true);
    wakeNav(true); // show the controls for a moment, with Full screen among them
  }
}

// The sign-in form also creates an account, and asks for a reset link by email.
let signingUp = false;
let forgetting = false;
function setLoginMode(mode) {
  signingUp = mode === "signup";
  forgetting = mode === "forgot";
  $("name-field").hidden = forgetting;
  $("name").required = !forgetting;
  $("password-field").hidden = forgetting;
  $("password").required = !forgetting;
  $("email-field").hidden = !signingUp && !forgetting;
  $("email").required = forgetting;
  $("email-label").textContent = signingUp ? "Email (optional, for a forgotten password)" : "Email";
  $("invite-field").hidden = !signingUp;
  $("invite").required = signingUp;
  $("password").autocomplete = signingUp ? "new-password" : "current-password";
  $("login-submit").textContent = forgetting ? "Send reset link" : signingUp ? "Create account" : "Sign in";
  $("login-submit").hidden = false;
  $("login-mode").textContent = forgetting ? "Back to sign in" : signingUp ? "I have an account" : "Create an account";
  $("login-forgot").hidden = mode !== "signin";
  $("login-error").textContent = "";
  $("login-done").hidden = true;
}
const setSigningUp = (on) => setLoginMode(on ? "signup" : "signin");
$("login-forgot").addEventListener("click", () => setLoginMode("forgot"));
// A reset link: /instructor?reset=TOKEN&name=NAME asks only for the new password.
const resetting = Boolean(params.get("reset"));
$("login-mode").addEventListener("click", () => (resetting ? location.assign("/instructor") : setLoginMode(signingUp || forgetting ? "signin" : "signup")));
if (resetting) {
  $("login-h").textContent = "Set a new password";
  $("login-lede").textContent = "Choose a new password for your instructor account. Devices signed in to it are signed out.";
  $("name").value = params.get("name") || "";
  $("name").readOnly = true;
  $("password").autocomplete = "new-password";
  $("password-label").textContent = "New password";
  $("login-forgot").hidden = true;
  $("login-submit").textContent = "Set password";
  $("login-mode").textContent = "Sign in instead";
}
// An invitation link: /instructor?invite=CODE opens the sign-up form with the code filled in.
if (params.get("invite")) {
  setSigningUp(true);
  $("invite").value = params.get("invite");
  $("invite").type = "text";
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("login-error").textContent = "";
  try {
    if (forgetting) {
      const res = await fetch("/api/forgot", { method: "POST", body: JSON.stringify({ email: $("email").value }) });
      if (!res.ok) throw new Error(await res.text());
      $("login-done").textContent = `If an instructor account has ${$("email").value.trim()} as its email, a link to set a new password is on its way. It works for one hour. No email? Ask the site owner for a reset link.`;
      $("login-done").hidden = false;
      $("email-field").hidden = true;
      $("login-submit").hidden = true;
      return;
    }
    const res = await fetch(resetting ? "/api/reset" : signingUp ? "/api/signup" : "/api/login", {
      method: "POST",
      body: JSON.stringify({ name: $("name").value, password: $("password").value, invite: $("invite").value, email: signingUp ? $("email").value : undefined, token: params.get("reset") || undefined }),
    });
    if (!res.ok) throw new Error(await res.text());
    token = (await res.json()).token;
    try {
      localStorage.setItem(TOKEN_KEY, token); // stay signed in on this device
    } catch {}
    $("password").value = "";
    $("invite").value = "";
    $("email").value = "";
    // The link is spent: leave it, so that a reload does not ask for a password again.
    if (resetting) return location.replace("/instructor");
    await enter();
  } catch (err) {
    $("login-error").textContent = err.message;
  }
});
$("sign-out").addEventListener("click", async () => {
  // Signing out ends any class you left live.
  try {
    const list = await (await api("")).json();
    await Promise.all(
      list.map(async (c) => {
        const res = await api(`/${c.code}`);
        if (res.ok && (await res.json()).live) await api(`/${c.code}/end`, { method: "POST" });
      }),
    );
  } catch {}
  await call("/logout", { method: "POST" }).catch(() => {});
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {}
  token = "";
  show("login");
});

if (params.get("invite") || resetting) show("login");
else if (token) enter().catch(() => show("login"));
else show("login");
