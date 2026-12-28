import fs from "node:fs";
import path from "node:path";
import { Pool, type PoolClient } from "pg";
import { ROOT_DIR } from "../config";

let pool: Pool | null = null;
let pgSchemaEnsured = false;
let pgSchemaPromise: Promise<void> | null = null;

export function loadEnvFile(envPath: string = path.join(ROOT_DIR, ".env")): void {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf-8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const idx = line.indexOf("=");
    const k = line.slice(0, idx).trim();
    const v = line
      .slice(idx + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (!process.env[k]) {
      process.env[k] = v;
    }
  }
}

export function hasPostgresUrl(): boolean {
  loadEnvFile();
  return Boolean(
    (process.env.DATABASE_URL || process.env.DATABASE_URL_DIRECT || "").trim()
  );
}

export const hasPostgresConfig = hasPostgresUrl;

export function getDatabaseUrl(direct = false): string {
  loadEnvFile();
  if (direct) {
    const directUrl = (process.env.DATABASE_URL_DIRECT || "").trim();
    if (directUrl) return directUrl;
  }
  const url = (process.env.DATABASE_URL || "").trim();
  if (!url) {
    throw new Error("Falta DATABASE_URL en las variables de entorno.");
  }
  return url;
}

export function getPgPool(): Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: getDatabaseUrl(false),
      max: 12,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
      query_timeout: 20000,
      statement_timeout: 20000,
      keepAlive: true,
    });
    pool.on("error", () => {
      // Evita que un corte de socket inactivo en Neon trabe o tire el proceso
    });
  }
  return pool;
}

export async function withPg<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await getPgPool().connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

export async function pgQueryAll<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  return withPg(async (client) => {
    const res = await client.query(sql, params);
    return (res.rows || []) as T[];
  });
}

export async function pgQueryOne<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): Promise<T | undefined> {
  const rows = await pgQueryAll<T>(sql, params);
  return rows[0];
}

export async function pgExecute(
  sql: string,
  params: unknown[] = []
): Promise<number> {
  return withPg(async (client) => {
    const res = await client.query(sql, params);
    return res.rowCount || 0;
  });
}

export async function ensurePgSchema(): Promise<void> {
  if (!hasPostgresUrl() || pgSchemaEnsured) return;
  if (pgSchemaPromise) return pgSchemaPromise;
  pgSchemaPromise = withPg(async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS supplier_invoices (
        id                BIGSERIAL PRIMARY KEY,
        external_id       TEXT UNIQUE,
        fecha_emision     DATE NOT NULL,
        fecha_vencimiento DATE,
        proveedor         TEXT NOT NULL,
        proveedor_key     TEXT NOT NULL,
        categoria         TEXT,
        numero_factura    TEXT,
        descripcion       TEXT,
        monto             NUMERIC(14, 2) NOT NULL DEFAULT 0,
        estado_pago       TEXT NOT NULL DEFAULT 'pendiente',
        medio_pago        TEXT DEFAULT 'Cta. Corriente',
        fecha_pago        DATE,
        origen            TEXT DEFAULT 'fudo',
        payload           JSONB,
        creado_en         TIMESTAMPTZ NOT NULL DEFAULT now(),
        actualizado_en    TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS ix_pg_sinv_prov ON supplier_invoices(proveedor_key);
      CREATE INDEX IF NOT EXISTS ix_pg_sinv_estado ON supplier_invoices(estado_pago);
      CREATE INDEX IF NOT EXISTS ix_pg_sinv_venc ON supplier_invoices(fecha_vencimiento);

      CREATE TABLE IF NOT EXISTS product_cost_overrides (
        venue_id   BIGINT NOT NULL,
        product_id BIGINT NOT NULL,
        cost       NUMERIC(12,4) NOT NULL,
        source     TEXT NOT NULL DEFAULT 'sheet',
        note       TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (venue_id, product_id)
      );

      CREATE TABLE IF NOT EXISTS balance_mensual_snapshots (
        mes_key        TEXT PRIMARY KEY,
        hoja_nombre    TEXT NOT NULL DEFAULT '',
        sheet_url      TEXT NOT NULL DEFAULT '',
        payload        JSONB NOT NULL,
        actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS virtual_expenses (
        id             BIGSERIAL PRIMARY KEY,
        hash           TEXT UNIQUE,
        mes_key        TEXT NOT NULL,
        fecha          DATE NOT NULL,
        proveedor      TEXT NOT NULL DEFAULT '',
        proveedor_key  TEXT NOT NULL DEFAULT '',
        billetera      TEXT NOT NULL DEFAULT 'Billetera / Banco',
        categoria      TEXT NOT NULL DEFAULT 'Gasto Virtual',
        descripcion    TEXT NOT NULL DEFAULT '',
        monto          NUMERIC(14,2) NOT NULL DEFAULT 0,
        hoja_origen    TEXT NOT NULL DEFAULT '',
        fila_origen    INTEGER DEFAULT 0,
        actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS ix_pg_vexp_mes ON virtual_expenses(mes_key);
      CREATE INDEX IF NOT EXISTS ix_pg_vexp_fecha ON virtual_expenses(fecha);
    `);
    pgSchemaEnsured = true;
  }).catch((err) => {
    pgSchemaPromise = null;
    throw err;
  });
  return pgSchemaPromise;
}

export async function pgHealthCheck(): Promise<boolean> {
  try {
    const row = await pgQueryOne<{ ok: number }>("SELECT 1 AS ok");
    return row?.ok === 1;
  } catch {
    return false;
  }
}
