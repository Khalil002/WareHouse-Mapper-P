# WarehouseMapper

## 1. What it is

A lightweight web app that shows where every box of product sits in a warehouse, in **2D and 3D**. Search for a product and see straight away which warehouse, floor and spot it is in.

I built it for a real store; this repository is the public demo, with sample data.

![3D view of the Store Warehouse](docs/screenshots/map-3d.jpg)

- **2D and 3D map** of several warehouses and floors. Drag boxes onto the floor; they snap to their neighbours and stack like shelves.
- **Readable labels** with product code and quantity, even when boxes are stacked. Double-click a box to highlight it.
- **Group moves.** In 2D, hold Shift and drag to select several areas, then move them together.
- **Search** by code or description, with totals per warehouse.
- **Inventory that always matches the map.** Every change in box count is recorded as a movement.
- **Live updates** in every open browser, on desktop and phone.
- **CSV import and export**, plus a [REST API](docs/API.md) for connecting an ERP.

## 2. Demo

You need [Docker](https://docs.docker.com/get-docker/).

```bash
git clone https://github.com/Khalil002/WareHouse-Mapper-P.git
cd WareHouse-Mapper-P
docker compose up --build
```

Open **http://localhost:8080** and click a demo account to sign in:

| Account | Username | Password | Can do |
| --- | --- | --- | --- |
| Admin | `admin` | `Map-Demo-2026!` | Everything, including users, API tokens and the security log |
| Worker | `worker` | `Pick-Demo-2026!` | Map, inventory, products and moves |

Things to try:

1. Search for `UMB` and click a result to jump to its boxes.
2. Switch to **3D**, rotate the warehouse and double-click a box.
3. In 2D, drag **Small box** onto the map and choose a product and quantity.
4. Hold Shift, drag over a few areas and move them together.
5. Open a second browser window and watch changes appear live.

The sample data resets every hour. To stop the demo and delete its data, run `docker compose down -v`.

![2D view of the Store Warehouse](docs/screenshots/map-2d.jpg)

## 3. Clean install

For real use: an empty app with no demo accounts and no resets.

1. If you ran the demo, delete its data first: `docker compose down -v`
2. Create a file named `.env` next to `docker-compose.yml`:

   ```bash
   DEMO_MODE=0
   ADMIN_PASSWORD='choose-a-long-password'
   POSTGRES_PASSWORD='choose-another-long-password'
   ```

3. Start it: `docker compose up --build -d`
4. Open **http://localhost:8080**, sign in as `admin` and create your first warehouse.

If you leave out `ADMIN_PASSWORD`, a random one is printed once in `docker compose logs`, and you choose a new one when you first sign in. There is no public sign-up: only admins create accounts. `POSTGRES_PASSWORD` is set when the database is first created; changing it in `.env` later does not change it in the database.

Before opening it to the internet, put it behind HTTPS with a reverse proxy such as Caddy or nginx, and set `COOKIE_SECURE` and `TRUST_PROXY`.

| Setting in `.env` | Default | Purpose |
| --- | --- | --- |
| `DEMO_MODE` | `1` | `0` for real use |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | `admin` / generated | First admin account |
| `POSTGRES_PASSWORD` | a demo password | Database password |
| `COOKIE_SECURE` | `0` | Set to `1` when served over HTTPS |
| `TRUST_PROXY` | `0` | Set to `1` behind a reverse proxy |
| `WEBHOOK_URL` | none | Receives a POST for every movement |

The app has a few more options, listed in [server/config.js](server/config.js).

**Back up** everything, including accounts:

```bash
docker compose exec -T db pg_dump -U warehouse --clean --if-exists warehouse > backup.sql
```

**Restore** it:

```bash
docker compose stop warehouse-mapper
docker compose exec -T db psql -v ON_ERROR_STOP=1 --single-transaction -U warehouse warehouse < backup.sql
docker compose start warehouse-mapper
```

**Without Docker** you need Node.js 20 or newer and an empty PostgreSQL database (tested with version 17). The tables are created on first start.

```bash
npm ci --omit=dev
DATABASE_URL="postgres://user:password@localhost:5432/warehouse" ADMIN_PASSWORD="choose-a-long-password" npm start
```

For the demo, use `npm run demo` instead of `npm start`.

## 4. Architecture and technology

| Part | Technology |
| --- | --- |
| Front end | Vanilla JavaScript (ES modules), no build step |
| 2D / 3D | HTML Canvas / three.js |
| Server | Node.js `http`, no framework; the only runtime dependency is the `pg` driver |
| Live updates | Server-Sent Events |
| Database | PostgreSQL 17, plain SQL |
| Packaging | Docker and Docker Compose |
| Tests | Node's built-in test runner. `npm test` starts a temporary PostgreSQL in Docker |

```mermaid
flowchart LR
  subgraph Browser
    UI[User interface] --> Maps[2D and 3D maps]
    UI --> Store[Store]
    Store --> M1[Shared model]
  end
  subgraph Server[Node.js server]
    Sec[Security and sign-in] --> API[REST API]
    API --> M2[Shared model]
  end
  M2 -- one transaction per change --> DB[(PostgreSQL)]
  Sec -- accounts and sessions --> DB
  Store -- REST --> Sec
  API -- live updates --> Store
  ERP[ERP or scripts] -- API token --> Sec
```

**Main design decisions**

- **One set of rules.** The browser and the server use the same file, [public/shared/model.js](public/shared/model.js), for validation, stacking, inventory and movements.
- **Inventory comes from the map.** Totals are calculated from the areas, never stored separately. Box counts change only through movements, kept in a numbered ledger that an ERP can sync from.
- **All or nothing.** A change is applied to a copy of the data, and the rows that differ are saved in one PostgreSQL transaction. If any part fails, nothing changes.
- **The database checks too.** Foreign keys, unique codes and check constraints back up the rules, and the movement ledger can only be added to.
- **Fast reads.** The server keeps the current map in memory and writes every change to PostgreSQL first. Run one app server per database: a second one would show old data until its next change.

**Security**

- Passwords are hashed with scrypt, and sign-in attempts are limited.
- Sessions use HttpOnly, SameSite=Strict cookies, with CSRF and origin checks on changes.
- Accounts are either admin or worker. API tokens are read-only or read-write and can be revoked.
- A strict Content-Security-Policy is set, and an audit log records sign-ins and account changes.
- The container runs as a non-root user on a read-only filesystem.

**Folders**

```
server/   request handling, API, accounts, database; migrations/ holds the SQL schema
public/   the web app; shared/model.js holds the common rules
test/     data model, label placement, API, database and security tests
docs/     API reference and screenshots
```
