# Promotion and Pricing Engine

Phase 1 provides a Fastify service and a PostgreSQL connection through Drizzle. The server runs a schema-free `SELECT 1` at startup. `GET /health` reports process liveness and returns HTTP 200 with `{"status":"ok"}`. Health tests build the Fastify app directly and use request injection.

## Run with Docker Compose

Requires Docker with the Compose plugin. From the project directory, run:

```sh
cp .env.example .env
docker compose up --build --wait
curl --fail http://localhost:3000/health
```

Compose defaults to local development credentials and persists PostgreSQL data in a named volume. Run `docker compose down` to stop the services. If you change the published port in `.env`, use that port for the health request.

## Run the app with Node.js

Requires Node.js 24 or later and a running PostgreSQL instance. Use `docker compose up -d --wait db` to start PostgreSQL only, or set `DATABASE_URL` in `.env` to your PostgreSQL connection string. Use URL encoding for reserved characters in database connection URLs. For Compose credential overrides, use URL-safe characters.

```sh
cp .env.example .env
npm ci
npm run build
npm start
```

The app listens on `127.0.0.1:3000` by default when started with Node.js. `HOST` and `PORT` can be set in `.env`. Keep `DATABASE_URL` in sync if you change PostgreSQL credentials or its published port.

## Checks

```sh
npm ci
npm test
npm run typecheck
npm run build
```

## Project layout

- `src/app.ts` builds the Fastify app. `src/server.ts` opens the database connection, starts HTTP, and closes resources on shutdown.
- `src/routes/` contains HTTP routes. `src/db/` contains the Drizzle and PostgreSQL pool setup.
- `src/engine/`, `src/services/`, and `src/types/` are reserved for later phases.
- `tests/` contains automated tests. `harness/` is reserved for future harness code.
