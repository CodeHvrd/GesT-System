import { NextResponse } from "next/server";
import { syncAllSheets, replaceSalesWeeks } from "@/lib/sheets/sync";
import { syncAndReconcileContableMonth } from "@/lib/sheets/contable";
import { saveConfig } from "@/lib/config";
import { setSetting } from "@/lib/db/local-db";
import { FudoClient } from "@/lib/fudo/client";
import {
  fetchSales,
  fetchFudoExpensesAndCashMovements,
  saveFudoExpensesAndCashToLocalDb,
  resolveFudoCredentials,
  saveFudoCredentialsEverywhere,
  syncFudoToPostgres,
} from "@/lib/fudo/sync";
import { addDays, resolveDateRange, todayArgIso } from "@/lib/dates";
import {
  evaluateScheduleStatus,
  runFullFudoAndContableSync,
} from "@/lib/scheduler";
import { hydrateLocalFromPostgres } from "@/lib/db/pg-sync";
import { markDatabaseUpdated } from "@/lib/cache";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const autorun =
      searchParams.get("autorun") === "1" ||
      searchParams.get("autorun") === "true";
    const status = evaluateScheduleStatus();

    if (autorun && status.should_run) {
      const syncResult = await runFullFudoAndContableSync({
        daysBack: 30,
        slotKey: status.slot_key,
      });
      return NextResponse.json({
        ok: true,
        triggered_scheduled_sync: true,
        schedule: evaluateScheduleStatus(),
        sync_result: syncResult,
      });
    }

    return NextResponse.json({
      ok: true,
      triggered_scheduled_sync: false,
      schedule: status,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: (err as Error).message },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  try {
    let body: Record<string, unknown> = {};
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }

    const mode = String(body.source || body.mode || "all");
    const results: Record<string, unknown> = {};

    if (mode === "scheduled_cron") {
      const schedule = evaluateScheduleStatus();
      const cronRes = await runFullFudoAndContableSync({
        daysBack: Number(body.days_back || 30),
        slotKey: schedule.slot_key || `${todayArgIso()}@cron`,
      });
      return NextResponse.json({
        ok: true,
        mode: "scheduled_cron",
        schedule: evaluateScheduleStatus(),
        ...cronRes,
      });
    }

    if (mode === "all" || mode === "sheets") {
      results.sheets = await syncAllSheets();
    }

    const today = todayArgIso();
    const [rawFrom, rawTo] = resolveDateRange(
      String(body.preset || "este-mes"),
      body.desde ? String(body.desde) : null,
      body.hasta ? String(body.hasta) : null
    );

    // Garantizar que la sincronización de Fudo cubra siempre hasta hoy (hora ARG)
    // y para gastos cubra al menos desde el 1° del mes anterior para que la conciliación
    // Contable vs Fudo (ej. NOVIEMBRE 26) siempre tenga el mes completo en Neon.
    const minRecentFrom = addDays(today, -15);
    const dFrom = rawFrom < minRecentFrom ? rawFrom : minRecentFrom;
    const dTo = rawTo > today ? rawTo : today;
    const prevMonthStart = (() => {
      const [y, m] = today.split("-").map(Number);
      const pm = m === 1 ? 12 : m - 1;
      const py = m === 1 ? y - 1 : y;
      return `${py}-${String(pm).padStart(2, "0")}-01`;
    })();
    const expFrom = dFrom < prevMonthStart ? dFrom : prevMonthStart;
    const mesKey = String(body.mes || dTo.slice(0, 7) || today.slice(0, 7));

    if (mode === "all" || mode === "fudo") {
      const reqKey = body.api_key ? String(body.api_key).trim() : "";
      const reqSecret = body.api_secret ? String(body.api_secret).trim() : "";
      if (reqKey && reqSecret && reqSecret !== "••••••••") {
        await saveFudoCredentialsEverywhere(reqKey, reqSecret);
      }

      const creds = await resolveFudoCredentials({
        apiKey: reqKey || null,
        apiSecret: reqSecret || null,
      });

      if (creds.apiKey && creds.apiSecret) {
        const client = new FudoClient({
          apiKey: creds.apiKey,
          apiSecret: creds.apiSecret,
          authUrl: creds.authUrl,
          apiUrl: creds.apiUrl,
        });
        // Ejecutar descarga de ventas+catálogo Y gastos+cajas de Fudo EN PARALELO
        let expData:
          | Awaited<ReturnType<typeof fetchFudoExpensesAndCashMovements>>
          | undefined;
        let expensesInfo: Record<string, unknown> = {};

        const [fudoRes, expResult] = await Promise.all([
          fetchSales(client, dFrom, dTo),
          fetchFudoExpensesAndCashMovements(client, expFrom, dTo)
            .then((data) => ({ ok: true as const, data }))
            .catch((err) => ({ ok: false as const, error: (err as Error).message })),
        ]);

        if (fudoRes.lines.length > 0) {
          replaceSalesWeeks(fudoRes.lines);
        }

        if (expResult.ok) {
          expData = expResult.data;
          const saved = saveFudoExpensesAndCashToLocalDb(expData);
          expensesInfo = {
            ...saved,
            expenses_range: `${expFrom}..${dTo}`,
            expenses_stats: expData.stats,
            ...(expData.error ? { expenses_warning: expData.error } : {}),
          };
        } else {
          expensesInfo = { warning: expResult.error };
        }

        let pgInfo: Record<string, unknown> = {};
        try {
          const pgSync = await syncFudoToPostgres({
            dFrom,
            dTo,
            pgSales: fudoRes.pgSales,
            catalog: fudoRes.catalog,
            expData,
          });
          pgInfo = {
            pg_synced: pgSync.ok,
            pg_sales_written: pgSync.sales_written,
            pg_expenses_written: pgSync.expenses_written,
            pg_backfilled_items: pgSync.backfilled_items || 0,
          };
        } catch (pgErr) {
          pgInfo = {
            pg_synced: false,
            pg_error: (pgErr as Error).message,
          };
        }

        const nowIso = new Date().toISOString();
        setSetting("last_sync", nowIso);
        saveConfig({ last_sync_at: nowIso, last_sync_status: "ok" });
        // Invalidar caché global en Neon para que TODOS los usuarios futuros lean la nueva versión
        await markDatabaseUpdated("fudo_sync");
        // Refrescar caché local SQLite en segundo plano sin bloquear la respuesta HTTP
        void hydrateLocalFromPostgres(true).catch(() => {});

        results.fudo = {
          ok: true,
          desde: dFrom,
          hasta: dTo,
          inserted: fudoRes.lines.length,
          sales_closed: fudoRes.stats.sales_closed,
          stats: fudoRes.stats,
          catalog_stats: fudoRes.catalogStats,
          ...expensesInfo,
          ...pgInfo,
        };
      } else {
        results.fudo = {
          ok: false,
          skipped: true,
          needs_credentials: true,
          message:
            "Credenciales de Fudo no configuradas. Hacé clic en 'Fudo API' arriba a la derecha para ingresarlas.",
        };
      }
    }

    if (
      mode === "all" ||
      mode === "contable" ||
      mode === "sheets" ||
      mode === "fudo"
    ) {
      try {
        const contableRes = await syncAndReconcileContableMonth({
          mesKey,
          skipFudoExpenseRefresh: mode === "all" || mode === "fudo",
        });
        results.contable = {
          ok: true,
          hoja_mes: contableRes.hoja_mes,
          mes_key: contableRes.mes_key,
          filas_procesadas: contableRes.totales.filas_procesadas,
          proveedores_varios_conciliados:
            contableRes.totales.proveedores_varios_conciliados_count,
          proveedores_varios_faltantes_en_fudo:
            contableRes.totales.proveedores_varios_faltantes_count,
          discrepancias_pendientes: contableRes.discrepancias_pendientes.length,
        };
      } catch (contErr) {
        results.contable = {
          ok: false,
          error: (contErr as Error).message,
        };
      }
    }

    results.schedule = evaluateScheduleStatus();

    return NextResponse.json({
      ok: true,
      ...results,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: (err as Error).message },
      { status: 500 }
    );
  }
}
