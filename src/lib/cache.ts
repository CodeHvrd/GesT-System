/**
 * Caché de servidor compartida para lecturas frecuentes desde Neon DB,
 * con invalidación inmediata ante cualquier escritura/sincronización
 * y sincronización de versión global vía tabla `settings` en Neon para
 * que cuando un usuario actualiza la DB, todos los usuarios futuros reciban
 * instantáneamente los datos actualizados.
 */

import { hasPostgresUrl, pgExecute, pgQueryOne } from "./db/pg-db";

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  version: string;
}

const store = new Map<string, CacheEntry<unknown>>();
const inFlight = new Map<string, Promise<unknown>>();
let localVersion = "v0";
let lastVersionCheckAt = 0;
let cachedRemoteVersion = "v0";
const VERSION_CHECK_TTL_MS = 5_000;

export function invalidateServerCaches(): void {
  store.clear();
  inFlight.clear();
  localVersion = `v-${Date.now()}`;
  cachedRemoteVersion = localVersion;
  lastVersionCheckAt = Date.now();
}

/**
 * Incrementa la versión global de datos en Neon DB para que cualquier instancia
 * y cualquier usuario futuro lea inmediatamente los datos actualizados.
 */
export async function markDatabaseUpdated(reason = "sync"): Promise<string> {
  const nextVer = `${Date.now()}-${reason}`;
  store.clear();
  localVersion = nextVer;
  cachedRemoteVersion = nextVer;
  lastVersionCheckAt = Date.now();

  if (hasPostgresUrl()) {
    try {
      const vRow = await pgQueryOne<{ id: number }>(
        "SELECT id FROM venues ORDER BY id ASC LIMIT 1"
      );
      const vid = vRow?.id || 1;
      await pgExecute(
        `INSERT INTO settings (venue_id, key, value, updated_at)
         VALUES ($1, 'data_version', to_jsonb($2::text), now())
         ON CONFLICT (venue_id, key) DO UPDATE
           SET value = EXCLUDED.value,
               updated_at = now()`,
        [vid, nextVer]
      );
    } catch {
      // non-fatal si la tabla settings tiene otro esquema
    }
  }
  return nextVer;
}

async function resolveCurrentVersion(): Promise<string> {
  if (!hasPostgresUrl()) return localVersion;
  const now = Date.now();
  if (now - lastVersionCheckAt < VERSION_CHECK_TTL_MS) {
    return cachedRemoteVersion;
  }
  lastVersionCheckAt = now;
  try {
    const row = await pgQueryOne<{ val: string }>(
      "SELECT value #>> '{}' AS val FROM settings WHERE key = 'data_version' ORDER BY updated_at DESC LIMIT 1"
    );
    if (row?.val) {
      if (row.val !== cachedRemoteVersion) {
        store.clear();
        cachedRemoteVersion = row.val;
        localVersion = row.val;
      }
    }
  } catch {
    // fallback a localVersion
  }
  return cachedRemoteVersion;
}

export async function getOrSetCached<T>(
  key: string,
  ttlMs: number,
  loader: () => Promise<T>
): Promise<T> {
  // En entornos de test (vitest) no cachear entre tests con DB en memoria
  if (process.env.VITEST) {
    return loader();
  }

  const ver = await resolveCurrentVersion();
  const now = Date.now();
  const hit = store.get(key);
  if (hit && hit.expiresAt > now && hit.version === ver) {
    return hit.value as T;
  }

  const flightKey = `${ver}:${key}`;
  const pending = inFlight.get(flightKey);
  if (pending) {
    return pending as Promise<T>;
  }

  const promise = loader()
    .then((value) => {
      store.set(key, {
        value,
        expiresAt: Date.now() + ttlMs,
        version: ver,
      });

      // Evitar crecimiento indefinido en memoria
      if (store.size > 100) {
        const firstKey = store.keys().next().value;
        if (firstKey) store.delete(firstKey);
      }
      return value;
    })
    .finally(() => {
      inFlight.delete(flightKey);
    });

  inFlight.set(flightKey, promise);
  return promise;
}
