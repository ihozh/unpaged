const form = document.querySelector("#submission");
const input = document.querySelector("#jar");
const title = document.querySelector("#title");
const code = document.querySelector("#code");
const status = document.querySelector("#status");
const button = document.querySelector("#submit");
const result = document.querySelector("#result");
const link = document.querySelector("#project-link");
const checkTitle = document.querySelector("#check-title");
const titleStatus = document.querySelector("#title-status");

function clearTitleCheck() {
  title.removeAttribute("aria-invalid");
  titleStatus.textContent = "";
}
title.addEventListener("input", clearTitleCheck);
input.addEventListener("change", clearTitleCheck);

checkTitle.addEventListener("click", async () => {
  if (!title.reportValidity()) return;
  const value = title.value;
  const filename = input.files[0]?.name || "";
  const query = new URLSearchParams({ title: value, filename });
  checkTitle.disabled = true;
  titleStatus.textContent = "Checking title…";
  try {
    const response = await fetch(`./api/title?${query}`);
    const data = await response.json();
    if (value !== title.value || filename !== (input.files[0]?.name || "")) return;
    if (!response.ok) throw new Error(data.message);
    titleStatus.textContent = data.available ? "Title is available." : "This title is in use. Enter a different title.";
    if (!data.available) title.setAttribute("aria-invalid", "true");
    else title.removeAttribute("aria-invalid");
  } catch (error) {
    if (value === title.value && filename === (input.files[0]?.name || "")) {
      titleStatus.textContent = error.message || "The title could not be checked.";
    }
  } finally {
    checkTitle.disabled = false;
  }
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const file = input.files[0];
  if (!file) return;

  status.removeAttribute("data-error");
  title.removeAttribute("aria-invalid");
  result.hidden = true;
  if (!/^[a-z0-9](?:[a-z0-9_.'-]{0,126}[a-z0-9])?\.jar$/i.test(file.name)) {
    error("Use a .jar filename such as lastname_firstname.jar or service-request.jar.");
    return;
  }
  if (file.size > 64 * 1024 * 1024) {
    error("The JAR must be 64 MiB or smaller.");
    return;
  }

  button.disabled = true;
  status.textContent = "Uploading and starting your app. This can take about a minute.";
  try {
    const response = await fetch("./api/submissions", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Jar-Filename": file.name,
        "X-Project-Title": encodeURIComponent(title.value.trim()),
        "X-Submission-Code": code.value.trim(),
        "X-Project-Key": projectKey(file.name),
      },
      body: file,
    });
    const data = await response.json();
    if (!response.ok) {
      error(data.message || "The upload failed. Try again.");
      if (response.headers.get("X-Error-Field") === "title") {
        title.setAttribute("aria-invalid", "true");
        title.focus();
      }
      return;
    }
    link.href = data.url;
    status.textContent = "Your project is running.";
    result.hidden = false;
    link.focus();
  } catch {
    error("The upload could not be confirmed. Try again shortly.");
  } finally {
    button.disabled = false;
  }
});

function projectKey(filename) {
  const name = `csc311:project-key:${filename.toLowerCase()}`;
  const key = crypto.randomUUID();
  try {
    const existing = localStorage.getItem(name);
    if (existing) return existing;
    localStorage.setItem(name, key);
  } catch {
    // Uploads still work when the browser blocks persistent storage.
  }
  return key;
}

function error(message) {
  status.setAttribute("data-error", "");
  status.textContent = message;
}
