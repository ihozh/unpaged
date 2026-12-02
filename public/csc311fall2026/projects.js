const grid = document.querySelector("#projects");
const status = document.querySelector("#gallery-status");
const more = document.querySelector("#more-projects");
let cursor = "";

more.addEventListener("click", loadProjects);
loadProjects();

async function loadProjects() {
  more.disabled = true;
  status.textContent = "Loading projects…";
  try {
    const url = new URL("../api/projects", location.href);
    if (cursor) url.searchParams.set("after", cursor);
    const response = await fetch(url);
    if (!response.ok) throw new Error("Gallery unavailable");
    const { projects, next } = await response.json();
    grid.append(...projects.map(projectTile));
    cursor = next;
    status.textContent = grid.children.length ? "" : next ? "No projects on this page." : "No projects have been published yet.";
    more.textContent = "Load more projects";
    more.hidden = !next;
  } catch {
    status.textContent = "Projects could not be loaded.";
    more.textContent = "Retry";
    more.hidden = false;
  } finally {
    more.disabled = false;
  }
}

function projectTile(project) {
  const item = document.createElement("li");
  const link = document.createElement("a");
  link.href = project.url;
  const art = document.createElement("span");
  art.className = "project-art";
  art.setAttribute("aria-hidden", "true");
  const initials = document.createElement("span");
  initials.textContent = project.title.slice(0, 2).toUpperCase();
  art.append(initials);
  if (project.icon) {
    const image = document.createElement("img");
    image.alt = "";
    image.width = 64;
    image.height = 64;
    image.loading = "lazy";
    image.style.visibility = "hidden";
    image.addEventListener("load", () => {
      image.style.visibility = "";
      initials.hidden = true;
    }, { once: true });
    image.src = project.icon;
    art.append(image);
  }
  const title = document.createElement("span");
  title.textContent = project.title;
  link.append(art, title);
  item.append(link);
  return item;
}
