# EixoLink

EixoLink is the product name; the repository and packages keep the technical
name `tare-weight-ticket` / `@tare/*`.

Fully automatic truck weighbridge ("tare weight") system. One installation
runs independently per physical scale/PC: an entrance camera and an exit
camera identify trucks by plate, a Digi-Tron Isis New indicator provides the
weight, and a ticket is printed automatically once both an entry and exit
weight are recorded.

This repository is the base/engineering project for **EixoLink**, the
product name the Admin UI is branded with (see the Admin UI section below).
The repo, package names, and docs keep the original "Tare Weight Ticket"
working title; only the user-facing Admin UI uses the product name.

See `CLAUDE.md` for architecture/workflow guidance and `docs/plans/` for the
full development plan and any in-progress feature plans.

For Windows driver setup, serial capture procedures, field findings, and remaining
scale validation, see the [Isis New serial setup runbook](docs/runbooks/isis-new-serial-setup.md).
`apps/scale-bridge` is the native process (outside Docker, like the print
bridge) that owns the physical COM port and relays it to `core-service`;
run it with `npm run dev --workspace=@tare/scale-bridge` once
`SCALE_BRIDGE_COM_PORT` is set.

## Development

Requires Node 24 (see `.nvmrc`).

```
npm install
npm run lint
npm run typecheck
npm run test
```

### Admin UI

`apps/admin-ui` is a standalone React/Vite SPA. By default it runs against
an in-memory mock of the admin API (via MSW), so it's fully usable before
the real backend routes exist:

```
npm run dev --workspace=@tare/admin-ui
```

Sign in with `admin` / `admin123` (the mock credentials). Set
`VITE_API_MODE=proxy` (see `apps/admin-ui/.env.example`) to instead proxy
`/api` to a real `core-service` running on `localhost:3000`.

The UI is translated (`react-i18next`, see `src/i18n/`) and defaults to
Portuguese (pt-BR), the language of this system's actual operators; English
is also available via the language switcher in the header/login page. The
in-app language choice is remembered per browser (`localStorage`) and
independently also drives date/number formatting.

A handful of Playwright smoke tests (`apps/admin-ui/e2e/`) cover the
critical manual-fix flow against the MSW mock fixtures. One-time setup,
then run:

```
npx playwright install chromium --with-deps
npm run test:e2e --workspace=@tare/admin-ui
```

## Docker

`docker/docker-compose.yml` requires a `.env` file at the repo root (copy
`.env.example` and fill it in — at minimum set a real `ADMIN_SESSION_SECRET`;
`docker compose up` refuses to start without one):

```
cp .env.example .env
docker compose --env-file .env -f docker/docker-compose.yml build
docker compose --env-file .env -f docker/docker-compose.yml up
```

`--env-file .env` is required here, not optional — without it Compose
looks for `.env` relative to `docker/` (the compose file's own directory),
not the repo root, and silently falls back to every `${VAR:-default}`
default in `docker-compose.yml` instead of erroring. See
`docs/runbooks/per-pc-deployment.md` for the production incident this was
found from.

This only runs `core-service`. `apps/print-bridge` and `apps/scale-bridge`
are native Windows processes, started separately — see
`docs/runbooks/per-pc-deployment.md`.
