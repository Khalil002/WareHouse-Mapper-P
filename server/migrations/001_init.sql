-- WarehouseMapper schema. Lengths are metres. The rules live in public/shared/model.js; the
-- constraints here are a second line of defence for the ones a database can check.
-- "ord" keeps creation order, which decides how overlapping areas stack.

CREATE TABLE app_state (
  id             boolean PRIMARY KEY DEFAULT true CHECK (id),  -- exactly one row
  schema_version integer NOT NULL,
  revision       bigint  NOT NULL,
  last_seq       bigint  NOT NULL,
  door_color     text    NOT NULL
);

CREATE TABLE box_types (
  id     text PRIMARY KEY,
  ord    bigint GENERATED ALWAYS AS IDENTITY,
  name   text NOT NULL,
  width  double precision NOT NULL CHECK (width > 0),
  depth  double precision NOT NULL CHECK (depth > 0),
  height double precision NOT NULL CHECK (height > 0),
  color  text NOT NULL
);

CREATE TABLE products (
  id            text PRIMARY KEY,
  ord           bigint GENERATED ALWAYS AS IDENTITY,
  code          text NOT NULL,
  description   text NOT NULL,
  barcode       text NOT NULL,
  category      text NOT NULL,
  units_per_box integer NOT NULL CHECK (units_per_box > 0),
  box_type_id   text REFERENCES box_types ON DELETE SET NULL,
  weight_kg     double precision NOT NULL CHECK (weight_kg >= 0),
  reorder_point bigint NOT NULL CHECK (reorder_point >= 0),
  color         text NOT NULL,
  notes         text NOT NULL,
  created_at    timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL
);
CREATE UNIQUE INDEX products_code ON products (upper(code));
CREATE INDEX products_box_type ON products (box_type_id);

CREATE TABLE warehouses (
  id         text PRIMARY KEY,
  ord        bigint GENERATED ALWAYS AS IDENTITY,
  code       text NOT NULL,
  name       text NOT NULL,
  width      double precision NOT NULL CHECK (width > 0),
  length     double precision NOT NULL CHECK (length > 0),
  created_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX warehouses_code ON warehouses (upper(code));

CREATE TABLE floors (
  id           text PRIMARY KEY,
  ord          bigint GENERATED ALWAYS AS IDENTITY,
  warehouse_id text NOT NULL REFERENCES warehouses,
  level        integer NOT NULL,
  name         text NOT NULL,
  height       double precision NOT NULL CHECK (height > 0),
  width        double precision CHECK (width > 0),   -- null: same as the warehouse
  length       double precision CHECK (length > 0),
  UNIQUE (id, warehouse_id)
);
CREATE INDEX floors_warehouse ON floors (warehouse_id);

-- Box areas. "boxes" always equals the sum of the area's movements.
CREATE TABLE placements (
  id           text PRIMARY KEY,
  ord          bigint GENERATED ALWAYS AS IDENTITY,
  warehouse_id text NOT NULL REFERENCES warehouses,
  floor_id     text,                                 -- null: in stock but not on the map yet
  label        text NOT NULL,
  x            double precision NOT NULL,
  y            double precision NOT NULL,
  box_type_id  text REFERENCES box_types ON DELETE SET NULL,
  box_width    double precision NOT NULL CHECK (box_width > 0),
  box_depth    double precision NOT NULL CHECK (box_depth > 0),
  box_height   double precision NOT NULL CHECK (box_height > 0),
  width        double precision NOT NULL CHECK (width > 0),
  depth        double precision NOT NULL CHECK (depth > 0),
  product_id   text REFERENCES products ON DELETE SET NULL,
  boxes        bigint NOT NULL CHECK (boxes >= 0),
  note         text NOT NULL,
  created_at   timestamptz NOT NULL,
  updated_at   timestamptz NOT NULL,
  FOREIGN KEY (floor_id, warehouse_id) REFERENCES floors (id, warehouse_id),
  CHECK (boxes = 0 OR product_id IS NOT NULL)
);
CREATE UNIQUE INDEX placements_label ON placements (warehouse_id, upper(label));
CREATE INDEX placements_floor ON placements (floor_id);
CREATE INDEX placements_product ON placements (product_id);
CREATE INDEX placements_box_type ON placements (box_type_id);

CREATE TABLE doors (
  id           text PRIMARY KEY,
  ord          bigint GENERATED ALWAYS AS IDENTITY,
  warehouse_id text NOT NULL REFERENCES warehouses,
  floor_id     text NOT NULL,
  label        text NOT NULL,
  x            double precision NOT NULL,
  y            double precision NOT NULL,
  width        double precision NOT NULL CHECK (width > 0),
  depth        double precision NOT NULL CHECK (depth > 0),
  height       double precision NOT NULL CHECK (height > 0),
  note         text NOT NULL,
  FOREIGN KEY (floor_id, warehouse_id) REFERENCES floors (id, warehouse_id)
);
CREATE UNIQUE INDEX doors_label ON doors (warehouse_id, upper(label));
CREATE INDEX doors_floor ON doors (floor_id);

-- Append-only ledger. It has no foreign keys on purpose: history outlives the products,
-- areas and warehouses it mentions. "seq" is assigned by the app so that it has no gaps.
CREATE TABLE movements (
  seq               bigint PRIMARY KEY,
  id                text NOT NULL UNIQUE,
  ts                timestamptz NOT NULL,
  type              text NOT NULL CHECK (type IN ('receipt', 'issue', 'transfer', 'adjustment')),
  product_id        text NOT NULL,
  product_code      text NOT NULL,
  qty               bigint NOT NULL CHECK (qty > 0 OR (type = 'adjustment' AND qty <> 0)),
  units             bigint NOT NULL,
  from_id           text,
  from_code         text,
  from_warehouse_id text,
  to_id             text,
  to_code           text,
  to_warehouse_id   text,
  reference         text NOT NULL,
  external_id       text,
  note              text NOT NULL,
  user_name         text NOT NULL,
  removed_areas     text[],
  CHECK (from_id IS NOT NULL OR to_id IS NOT NULL)
);
CREATE UNIQUE INDEX movements_external_id ON movements (external_id);
CREATE INDEX movements_product ON movements (product_id, seq);

CREATE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END $$;
CREATE TRIGGER movements_append_only BEFORE UPDATE OR DELETE ON movements
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- Accounts. Passwords, session tokens and API tokens are stored only as hashes.
CREATE TABLE users (
  id                   text PRIMARY KEY,
  ord                  bigint GENERATED ALWAYS AS IDENTITY,
  username             text NOT NULL UNIQUE,
  name                 text NOT NULL,
  role                 text NOT NULL CHECK (role IN ('admin', 'worker')),
  salt                 text NOT NULL,
  hash                 text NOT NULL,
  must_change_password boolean NOT NULL,
  demo                 boolean NOT NULL DEFAULT false,
  created_at           timestamptz NOT NULL DEFAULT now(),
  last_login_at        timestamptz
);

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users ON DELETE CASCADE,
  csrf       text NOT NULL,
  created_at timestamptz NOT NULL,
  last_seen  timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  ip         text NOT NULL,
  user_agent text NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE api_tokens (
  id            text PRIMARY KEY,
  ord           bigint GENERATED ALWAYS AS IDENTITY,
  name          text NOT NULL,
  scope         text NOT NULL CHECK (scope IN ('read', 'read-write')),
  prefix        text NOT NULL,
  token_hash    text NOT NULL UNIQUE,
  created_by    text NOT NULL,
  created_by_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz
);
CREATE INDEX api_tokens_creator ON api_tokens (created_by_id);

CREATE TABLE audit_log (
  id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ts      timestamptz NOT NULL DEFAULT now(),
  event   text NOT NULL,
  details jsonb NOT NULL
);
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
