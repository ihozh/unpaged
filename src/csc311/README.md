# CSC 311 project submissions

Open the [submission portal](https://unpaged.flyingwave.workers.dev/csc311fall2026/). Submit a Java 21 executable JAR of up to 64 MiB, such as `rivera_alex.jar` or `service-request.jar`, with the shared course code from the instructor. A RAM ID is optional. The project link uses the lowercase filename without `.jar`. Anyone with the link can open it.

The public [project gallery](https://unpaged.flyingwave.workers.dev/csc311fall2026/projects/) shows the title you enter above the submission code and links to your app. Use **Check title** before uploading. Titles must be unique across projects, regardless of capitalization and spacing. You can reuse your title when updating from the same browser with the same filename. Use a filename without a RAM ID to keep it out of the public project URL.

## Package the Java app

- Include `Main-Class` and the application's dependencies in the JAR so `java -jar` starts the server.
- Listen on port `8080`. Read `APP_BASE_PATH` and serve the home page and assets beneath that path. Use relative links or prepend the configured base path. For Spring Boot, the runner sets `SERVER_PORT`, `SERVER_SERVLET_CONTEXT_PATH` and `SPRING_WEBFLUX_BASE_PATH` automatically.
- Keep all assets within the app. The hosted preview allows JavaScript, form submissions and API calls under the project path. It uses an opaque origin and does not forward browser cookies, so use relative URLs and design the project without cookie-based login, browser storage or external services. Outbound network access is disabled in the Java container.

To update a project, use the same filename and browser profile. The browser keeps a private key that protects the project from replacement by other people who know the course code. Existing links created before this change still open. To submit an updated version of a legacy project, use a new filename. A replacement goes live after it starts serving HTTP. Containers can sleep after 15 minutes of inactivity and restart from the saved JAR on the next visit. Runtime files and application memory are temporary.

## Deploy on Cloudflare

The `unpaged` Worker uses the Wrangler configuration at the repository root. In **Workers & Pages → unpaged → Settings → Builds**, use the repository root and `npm run deploy` (or `npx wrangler deploy`) on `main`. Cloudflare Workers Builds can build the Java Docker image as part of the deployment. A local full deploy requires a running Docker engine.

Unpaged stores submissions and gallery entries in its own Durable Objects. Projects submitted on the previous Worker remain in its separate storage.

### Set the course submission code

Set `CSC311_SUBMISSION_CODE` as a Worker secret. Share the code with students in your class.

```sh
npx wrangler secret put CSC311_SUBMISSION_CODE
```

Submissions open after the secret is set. Changing the code affects future uploads. Existing project links remain available.

## Verify

Run `node --test src/csc311/test/*.test.mjs` with Node.js 24 for the submission and proxy checks. Run `npm run dev` with Docker to test against a local Worker and Java container. For an end-to-end deployment check, upload a known Java 21 application using the course code and open its project link.
