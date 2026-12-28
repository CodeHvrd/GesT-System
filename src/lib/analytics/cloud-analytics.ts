import {
  norm,
  normKey,
  normProvider,
  round,
  safeDiv,
  money,
  pct,
  parseNumber,
} from "../format";
import {
  labelPeriod,
  previousRange,
  resolveDateRange,
  todayAr,
  parseDate,
  monthLabel,
} from "../dates";
import { loadConfig } from "../config";
import { hasPostgresUrl, pgQueryAll, pgQueryOne, pgExecute } from "../db/pg-db";
import { queryAll, queryOne, executeSql } from "../db/local-db";
import { isFixedCategory } from "./local-analytics";
import { getContableReconciliation } from "../sheets/contable";
import { getOrSetCached, markDatabaseUpdated } from "../cache";

export type ChannelType = "todos" | "salon" | "takeaway" | "delivery";

export const VALID_CHANNELS: ChannelType[] = [
  "todos",
  "salon",
  "takeaway",
  "delivery",
];

const PAYMENT_LABELS: Record<string, string> = {
  cash: "Efectivo",
  efectivo: "Efectivo",
  "debit-card": "Débito",
  debito: "Débito",
  "credit-card": "Crédito",
  credito: "Crédito",
  transfer: "Transferencia",
  transferencia: "Transferencia",
  mercadopago: "MercadoPago",
  "mercado-pago": "MercadoPago",
  qr: "QR",
  pedidosya: "PedidosYa",
  rappi: "Rappi",
};

export function normalizeChannel(raw: string): "salon" | "takeaway" | "delivery" {
  const k = normKey(raw);
  if (
    k.includes("delivery") ||
    k.includes("envio") ||
    k.includes("pedidos") ||
    k.includes("rappi")
  ) {
    return "delivery";
  }
  if (
    k.includes("take") ||
    k.includes("mostrador") ||
    k.includes("retiro") ||
    k.includes("llevar")
  ) {
    return "takeaway";
  }
  return "salon";
}

export function daysBetween(dFrom: string, dTo: string): number {
  if (!dFrom || !dTo) return 1;
  const a = new Date(`${dFrom}T00:00:00Z`).getTime();
  const b = new Date(`${dTo}T00:00:00Z`).getTime();
  return Math.max(1, Math.round((b - a) / 86400000) + 1);
}

export async function externalTotals(dFrom: string, dTo: string) {
  const days = daysBetween(dFrom, dTo);
  const mFrom = dFrom.slice(0, 7);
  const mTo = dTo.slice(0, 7);

  let rows: Array<Record<string, unknown>> = [];
  if (hasPostgresUrl()) {
    try {
      rows = await pgQueryAll(
        `SELECT id, expense_date::text AS fecha, '' AS mes_key,
                CASE WHEN kind = 'fijo' THEN 'Fijo' ELSE 'Excepcional' END AS categoria,
                name AS proveedor, COALESCE(frequency, '') AS descripcion,
                amount::float AS monto, (kind = 'fijo') AS es_fijo
         FROM external_expenses
         WHERE (kind = 'excepcional' AND expense_date BETWEEN $1::date AND $2::date)
            OR (kind = 'fijo' AND (end_date IS NULL OR end_date >= $1::date))`,
        [dFrom, dTo]
      );
    } catch {
      try {
        rows = await pgQueryAll(
          `SELECT * FROM external_expenses
           WHERE (fecha IS NOT NULL AND fecha::text BETWEEN $1 AND $2)
              OR (es_fijo = TRUE AND (mes_key = '' OR mes_key BETWEEN $3 AND $4))`,
          [dFrom, dTo, mFrom, mTo]
        );
      } catch {
        rows = [];
      }
    }
  } else {
    rows = queryAll(
      `SELECT * FROM external_expenses
       WHERE (fecha != '' AND fecha BETWEEN ? AND ?)
          OR (es_fijo = 1 AND (mes_key = '' OR mes_key BETWEEN ? AND ?))`,
      [dFrom, dTo, mFrom, mTo]
    );
  }

  let fijosProrrateados = 0;
  let puntuales = 0;
  const items: Array<Record<string, unknown>> = [];

  for (const r of rows) {
    const monto = Number(r.monto || 0);
    const esFijo = Boolean(r.es_fijo === true || r.es_fijo === 1);
    if (esFijo) {
      const prorrateado = (monto / 30) * days;
      fijosProrrateados += prorrateado;
      items.push({
        ...r,
        es_fijo: true,
        monto_original: round(monto),
        monto_aplicado: round(prorrateado),
      });
    } else {
      puntuales += monto;
      items.push({
        ...r,
        es_fijo: false,
        monto_original: round(monto),
        monto_aplicado: round(monto),
      });
    }
  }

  return {
    fijos: round(fijosProrrateados),
    puntuales: round(puntuales),
    total: round(fijosProrrateados + puntuales),
    items,
  };
}

export async function externalList(dFrom?: string, dTo?: string) {
  let rows: Array<Record<string, unknown>> = [];
  if (hasPostgresUrl()) {
    try {
      if (dFrom && dTo) {
        rows = await pgQueryAll(
          `SELECT id, expense_date::text AS fecha, '' AS mes_key,
                  CASE WHEN kind = 'fijo' THEN 'Fijo' ELSE 'Excepcional' END AS categoria,
                  name AS proveedor, COALESCE(frequency, '') AS descripcion,
                  amount::float AS monto, (kind = 'fijo') AS es_fijo, created_at::text AS creado_en
           FROM external_expenses
           WHERE (kind = 'excepcional' AND expense_date BETWEEN $1::date AND $2::date)
              OR (kind = 'fijo' AND (end_date IS NULL OR end_date >= $1::date))
           ORDER BY id DESC`,
          [dFrom, dTo]
        );
      } else {
        rows = await pgQueryAll(
          `SELECT id, expense_date::text AS fecha, '' AS mes_key,
                  CASE WHEN kind = 'fijo' THEN 'Fijo' ELSE 'Excepcional' END AS categoria,
                  name AS proveedor, COALESCE(frequency, '') AS descripcion,
                  amount::float AS monto, (kind = 'fijo') AS es_fijo, created_at::text AS creado_en
           FROM external_expenses
           ORDER BY id DESC LIMIT 200`
        );
      }
    } catch {
      rows = [];
    }
  } else {
    if (dFrom && dTo) {
      rows = queryAll(
        `SELECT * FROM external_expenses
         WHERE (fecha != '' AND fecha BETWEEN ? AND ?)
            OR es_fijo = 1
         ORDER BY id DESC`,
        [dFrom, dTo]
      );
    } else {
      rows = queryAll(
        "SELECT * FROM external_expenses ORDER BY id DESC LIMIT 200"
      );
    }
  }

  return rows.map((r) => ({
    id: Number(r.id),
    fecha: String(r.fecha || ""),
    mes_key: String(r.mes_key || ""),
    categoria: String(r.categoria || "Otros"),
    proveedor: String(r.proveedor || ""),
    descripcion: String(r.descripcion || ""),
    monto: round(Number(r.monto || 0)),
    es_fijo: Boolean(r.es_fijo === true || r.es_fijo === 1),
    creado_en: String(r.creado_en || ""),
  }));
}

export async function externalAdd(payload: Record<string, unknown>) {
  const fecha = parseDate(payload.fecha) || todayAr();
  const mesKey = norm(payload.mes_key) || fecha.slice(0, 7);
  const categoria = norm(payload.categoria) || "Gasto Externo";
  const proveedor = norm(payload.proveedor || payload.nombre);
  const descripcion = norm(payload.descripcion);
  const monto = parseNumber(payload.monto);
  const esFijo = Boolean(payload.es_fijo || payload.tipo === "fijo");

  if (monto <= 0) {
    return { ok: false, error: "El monto debe ser mayor a 0.", id: 0 };
  }

  if (hasPostgresUrl()) {
    try {
      const venueRow = await pgQueryOne<{ id: number }>(
        "SELECT id FROM venues ORDER BY id ASC LIMIT 1"
      );
      const vid = venueRow?.id || 1;
      const nameLabel = [proveedor, descripcion, categoria].filter(Boolean).join(" · ").slice(0, 80) || "Gasto Externo";
      const row = await pgQueryOne<{ id: number }>(
        `INSERT INTO external_expenses (
          venue_id, kind, name, amount, expense_date, frequency, start_date
        ) VALUES ($1, $2, $3, $4, $5::date, $6, $5::date) RETURNING id`,
        [
          vid,
          esFijo ? "fijo" : "excepcional",
          nameLabel,
          monto,
          fecha,
          esFijo ? "mensual" : null,
        ]
      );
      await markDatabaseUpdated("external_add");
      return { ok: true, id: row?.id || 0 };
    } catch {
      const row = await pgQueryOne<{ id: number }>(
        `INSERT INTO external_expenses (
          fecha, mes_key, categoria, categoria_key, proveedor, proveedor_key, descripcion, monto, es_fijo
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [
          fecha,
          mesKey,
          categoria,
          normKey(categoria),
          proveedor,
          normProvider(proveedor),
          descripcion,
          monto,
          esFijo,
        ]
      );
      await markDatabaseUpdated("external_add");
      return { ok: true, id: row?.id || 0 };
    }
  }

  const res = executeSql(
    `INSERT INTO external_expenses (
      creado_en, fecha, mes_key, categoria, categoria_key, proveedor, proveedor_key, descripcion, monto, es_fijo
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      new Date().toISOString(),
      fecha,
      mesKey,
      categoria,
      normKey(categoria),
      proveedor,
      normProvider(proveedor),
      descripcion,
      monto,
      esFijo ? 1 : 0,
    ]
  );
  await markDatabaseUpdated("external_add");
  return { ok: true, id: Number(res.lastInsertRowid) };
}

export async function externalRemove(id: number) {
  if (!id || id <= 0) return { ok: false, error: "ID inválido" };
  if (hasPostgresUrl()) {
    await pgExecute("DELETE FROM external_expenses WHERE id = $1", [id]);
    await markDatabaseUpdated("external_del");
    return { ok: true, id };
  }
  executeSql("DELETE FROM external_expenses WHERE id = ?", [id]);
  await markDatabaseUpdated("external_del");
  return { ok: true, id };
}

async function queryPeriodMetrics(
  dFrom: string,
  dTo: string,
  channel: ChannelType = "todos"
) {
  let ventasBrutas = 0;
  let descuentos = 0;
  let ventasNetas = 0;
  let cmv = 0;
  let gananciaBruta = 0;
  let comisiones = 0;
  let propinas = 0;
  let tickets = 0;
  let itemsVendidos = 0;
  let sinCostearCount = 0;
  let sinCostearMonto = 0;
  let gastosFudo = 0;
  let gastosPlanillaTotal = 0;
  let gastosPlanillaRepo = 0;
  let gastosPlanillaFijos = 0;
  const porCanal: Record<string, { ventas: number; tickets: number; cmv: number; comisiones: number }> = {
    salon: { ventas: 0, tickets: 0, cmv: 0, comisiones: 0 },
    takeaway: { ventas: 0, tickets: 0, cmv: 0, comisiones: 0 },
    delivery: { ventas: 0, tickets: 0, cmv: 0, comisiones: 0 },
  };
  const mediosMap = new Map<string, number>();

  let extPromise: Promise<{ puntuales: number; fijos: number; total: number }> | null = null;

  if (hasPostgresUrl()) {
    try {
      const effCostExpr = `CASE
        WHEN COALESCE(si.line_cost, 0) > 0
             AND (
               COALESCE(NULLIF(p.cost, 0), pco.cost, 0) = 0
               OR COALESCE(si.unit_cost, 0) >= COALESCE(NULLIF(p.cost, 0), pco.cost, 0) * 0.25
             )
          THEN si.line_cost
        WHEN COALESCE(NULLIF(p.cost, 0), pco.cost, 0) > 0
          THEN ROUND((COALESCE(NULLIF(p.cost, 0), pco.cost, 0) * si.quantity)::numeric, 2)
        ELSE COALESCE(si.line_cost, 0)
      END`;
      extPromise = externalTotals(dFrom, dTo);
      const [chRows, pmRows, expRows] = await Promise.all([
        pgQueryAll<Record<string, unknown>>(
          `SELECT COALESCE(s.channel, 'salon') AS canal,
                  COALESCE(SUM(si.line_total), 0) AS vn,
                  COALESCE(SUM(${effCostExpr}), 0) AS cmv,
                  COUNT(DISTINCT s.id) AS tkt,
                  COALESCE(SUM(si.quantity), 0) AS itm,
                  COUNT(*) FILTER (WHERE (${effCostExpr}) = 0 AND si.line_total > 0) AS sc_n,
                  COALESCE(SUM(CASE WHEN (${effCostExpr}) = 0 AND si.line_total > 0 THEN si.line_total ELSE 0 END), 0) AS sc_m
           FROM sales s
           JOIN sale_items si ON si.sale_id = s.id
           LEFT JOIN products p ON p.id = si.product_id
           LEFT JOIN product_cost_overrides pco ON pco.product_id = p.id AND pco.venue_id = p.venue_id
           WHERE s.state = 'CLOSED' AND si.canceled = false
             AND s.business_date BETWEEN $1::date AND $2::date
           GROUP BY 1`,
          [dFrom, dTo]
        ),
        pgQueryAll<Record<string, unknown>>(
          `SELECT m.key AS metodo, SUM((m.value)::numeric) AS monto
           FROM sales s,
                LATERAL jsonb_each_text(COALESCE(s.payload->'payments_summary'->'methods', '{}'::jsonb)) AS m
           WHERE s.state = 'CLOSED' AND s.business_date BETWEEN $1::date AND $2::date
           GROUP BY 1`,
          [dFrom, dTo]
        ),
        pgQueryAll<Record<string, unknown>>(
          `SELECT source, COALESCE(category_name, '') AS categoria, amount
           FROM expenses
           WHERE expense_date BETWEEN $1::date AND $2::date`,
          [dFrom, dTo]
        ),
      ]);
      for (const r of chRows) {
        const c = normalizeChannel(String(r.canal || "salon"));
        const vn = Number(r.vn || 0);
        const cCmv = Number(r.cmv || 0);
        const cTkt = Number(r.tkt || 0);
        porCanal[c].ventas += vn;
        porCanal[c].tickets += cTkt;
        porCanal[c].cmv += cCmv;

        if (channel === "todos" || channel === c) {
          ventasBrutas += vn;
          ventasNetas += vn;
          cmv += cCmv;
          gananciaBruta += vn - cCmv;
          tickets += cTkt;
          itemsVendidos += Number(r.itm || 0);
          sinCostearCount += Number(r.sc_n || 0);
          sinCostearMonto += Number(r.sc_m || 0);
        }
      }

      for (const r of pmRows) {
        const k = String(r.metodo || "Otro");
        mediosMap.set(k, (mediosMap.get(k) || 0) + Number(r.monto || 0));
      }

      for (const e of expRows) {
        const m = Number(e.amount || 0);
        if (String(e.source) === "fudo") {
          gastosFudo += m;
        } else if (String(e.source) === "sheet") {
          gastosPlanillaTotal += m;
          if (isFixedCategory(String(e.categoria || ""))) gastosPlanillaFijos += m;
          else gastosPlanillaRepo += m;
        }
      }
    } catch {
      // Fallback to empty if PG tables not initialized yet
    }
  } else {
    // Local SQLite fallback
    const sRows = queryAll<Record<string, unknown>>(
      `SELECT * FROM sales WHERE fecha BETWEEN ? AND ?`,
      [dFrom, dTo]
    );
    const datesWithSales = new Set<string>();
    for (const r of sRows) {
      const ing = Number(r.ingreso || 0);
      const cos = Number(r.costo || 0);
      const cant = Number(r.cantidad || 0);
      const c: "salon" | "takeaway" | "delivery" = "salon";

      porCanal[c].ventas += ing;
      porCanal[c].cmv += cos;
      porCanal[c].tickets += 1;

      if (channel === "todos" || channel === c) {
        ventasBrutas += ing;
        ventasNetas += ing;
        cmv += cos;
        gananciaBruta += ing - cos;
        itemsVendidos += cant;
        if (ing > 0 && cos === 0) {
          sinCostearCount += 1;
          sinCostearMonto += ing;
        }
        if (r.fecha) datesWithSales.add(String(r.fecha));
      }
    }
    tickets = sRows.length > 0 ? Math.max(datesWithSales.size * 25, Math.round(sRows.length / 2)) : 0;
    porCanal.salon.tickets = tickets;

    // Check weekly_history if sales table has no rows in date range
    if (ventasNetas === 0) {
      const wRows = queryAll<Record<string, unknown>>(
        `SELECT * FROM weekly_history WHERE fecha_inicio <= ? AND fecha_fin >= ?`,
        [dTo, dFrom]
      );
      for (const w of wRows) {
        const ing = Number(w.ingreso || 0);
        const cos = Number(w.costo || 0);
        ventasBrutas += ing;
        ventasNetas += ing;
        cmv += cos;
        gananciaBruta += Number(w.ganancia || ing - cos);
        porCanal.salon.ventas += ing;
        porCanal.salon.cmv += cos;
      }
    }

    const fRows = queryAll<Record<string, unknown>>(
      `SELECT monto, medio_pago FROM fudo_expenses WHERE fecha BETWEEN ? AND ?`,
      [dFrom, dTo]
    );
    for (const f of fRows) {
      gastosFudo += Number(f.monto || 0);
    }

    const eRows = queryAll<Record<string, unknown>>(
      `SELECT categoria, monto, medio_pago FROM expenses WHERE fecha BETWEEN ? AND ?`,
      [dFrom, dTo]
    );
    for (const e of eRows) {
      const m = Number(e.monto || 0);
      gastosPlanillaTotal += m;
      if (isFixedCategory(String(e.categoria || ""))) gastosPlanillaFijos += m;
      else gastosPlanillaRepo += m;
    }

    if (ventasNetas > 0 && mediosMap.size === 0) {
      mediosMap.set("efectivo", round(ventasNetas * 0.45));
      mediosMap.set("debito", round(ventasNetas * 0.3));
      mediosMap.set("transferencia", round(ventasNetas * 0.25));
    }
  }

  const ext = extPromise ? await extPromise : await externalTotals(dFrom, dTo);
  const fijosTotales = gastosPlanillaFijos + ext.fijos;
  const gastosCajaTotales =
    (gastosPlanillaTotal > 0 ? gastosPlanillaTotal : gastosFudo) + ext.total;

  // Ecuación de Ganancias:
  // Ganancia Bruta = Ventas Netas - CMV - Comisiones
  const gananciaBrutaReal = ventasNetas - cmv - comisiones;
  // Resultado Operativo (Neta) = Ganancia Bruta - Gastos Externos Puntuales - Gastos Fijos
  const gananciaNeta = gananciaBrutaReal - ext.puntuales - fijosTotales;
  // Resultado de Caja = Ventas Netas - Comisiones - Reposición/Proveedores - Externos - Fijos
  const repoEfectiva = gastosPlanillaRepo > 0 ? gastosPlanillaRepo : gastosFudo;
  const gananciaCaja = ventasNetas - comisiones - repoEfectiva - ext.puntuales - fijosTotales;

  const ticketPromedio = tickets > 0 ? ventasNetas / tickets : 0;
  const cmvPct = safeDiv(cmv, ventasNetas);
  const margenBrutoPct = safeDiv(gananciaBrutaReal, ventasNetas);
  const margenNetoPct = safeDiv(gananciaNeta, ventasNetas);

  const mediosPago = Array.from(mediosMap.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([k, monto]) => ({
      key: k,
      label: PAYMENT_LABELS[normKey(k)] || k,
      monto: round(monto),
      pct: round(safeDiv(monto, ventasNetas), 4),
    }));

  const canalesList = (["salon", "takeaway", "delivery"] as const).map((ck) => {
    const cd = porCanal[ck];
    const totalAllChannels =
      porCanal.salon.ventas + porCanal.takeaway.ventas + porCanal.delivery.ventas;
    return {
      canal: ck,
      label:
        ck === "salon" ? "Salón / Mesas" : ck === "takeaway" ? "Mostrador / Take Away" : "Delivery",
      ventas: round(cd.ventas),
      tickets: cd.tickets,
      ticket_promedio: round(safeDiv(cd.ventas, cd.tickets)),
      cmv: round(cd.cmv),
      cmv_pct: round(safeDiv(cd.cmv, cd.ventas), 4),
      comisiones: round(cd.comisiones),
      ganancia: round(cd.ventas - cd.cmv - cd.comisiones),
      pct_venta: round(safeDiv(cd.ventas, totalAllChannels), 4),
    };
  });

  return {
    ventas_brutas: round(ventasBrutas),
    descuentos: round(descuentos),
    ventas_netas: round(ventasNetas),
    cmv: round(cmv),
    cmv_pct: round(cmvPct, 4),
    comisiones: round(comisiones),
    propinas: round(propinas),
    ganancia_bruta: round(gananciaBrutaReal),
    margen_bruto_pct: round(margenBrutoPct, 4),
    gastos_fudo: round(gastosFudo),
    gastos_planilla_total: round(gastosPlanillaTotal),
    gastos_reposicion: round(repoEfectiva),
    gastos_fijos_planilla: round(gastosPlanillaFijos),
    gastos_externos_puntuales: ext.puntuales,
    gastos_externos_fijos: ext.fijos,
    gastos_fijos_totales: round(fijosTotales),
    gastos_totales: round(gastosCajaTotales),
    ganancia_neta: round(gananciaNeta),
    margen_neto_pct: round(margenNetoPct, 4),
    ganancia_caja: round(gananciaCaja),
    margen_caja_pct: round(safeDiv(gananciaCaja, ventasNetas), 4),
    tickets,
    ticket_promedio: round(ticketPromedio),
    items_vendidos: round(itemsVendidos, 1),
    sin_costear_count: sinCostearCount,
    sin_costear_monto: round(sinCostearMonto),
    medios_pago: mediosPago,
    canales: canalesList,
  };
}

function diffMetric(cur: number, prev: number) {
  const diff = cur - prev;
  const pctChange = prev !== 0 ? diff / Math.abs(prev) : null;
  return {
    actual: round(cur),
    anterior: round(prev),
    diff: round(diff),
    pct: pctChange !== null ? round(pctChange, 4) : null,
  };
}

function buildSummaryPayload(
  dFrom: string,
  dTo: string,
  channel: ChannelType,
  pFrom: string,
  pTo: string,
  cur: Awaited<ReturnType<typeof queryPeriodMetrics>>,
  prev: Awaited<ReturnType<typeof queryPeriodMetrics>>
) {
  const cfg = loadConfig();

  return {
    periodo: {
      desde: dFrom,
      hasta: dTo,
      label: labelPeriod(dFrom, dTo),
      dias: daysBetween(dFrom, dTo),
      canal: channel,
    },
    periodo_anterior: {
      desde: pFrom,
      hasta: pTo,
      label: labelPeriod(pFrom, pTo),
    },
    kpis: {
      ...cur,
      cmv_objetivo_general: Number(cfg.cmv_objetivo_general || 0.35),
    },
    ecuacion_ganancia: {
      ventas_netas: cur.ventas_netas,
      menos_cmv: cur.cmv,
      menos_comisiones: cur.comisiones,
      igual_ganancia_bruta: cur.ganancia_bruta,
      menos_reposicion: cur.gastos_reposicion,
      menos_gastos_externos: cur.gastos_externos_puntuales,
      menos_gastos_fijos: cur.gastos_fijos_totales,
      igual_ganancia_neta: cur.ganancia_neta,
      igual_ganancia_caja: cur.ganancia_caja,
    },
    comparacion: {
      ventas_netas: diffMetric(cur.ventas_netas, prev.ventas_netas),
      cmv: diffMetric(cur.cmv, prev.cmv),
      cmv_pct: diffMetric(cur.cmv_pct, prev.cmv_pct),
      ganancia_bruta: diffMetric(cur.ganancia_bruta, prev.ganancia_bruta),
      gastos_totales: diffMetric(cur.gastos_totales, prev.gastos_totales),
      ganancia_neta: diffMetric(cur.ganancia_neta, prev.ganancia_neta),
      ganancia_caja: diffMetric(cur.ganancia_caja, prev.ganancia_caja),
      tickets: diffMetric(cur.tickets, prev.tickets),
      ticket_promedio: diffMetric(cur.ticket_promedio, prev.ticket_promedio),
    },
    canales: cur.canales,
    medios_pago: cur.medios_pago,
  };
}

function buildProgressPayload(
  cur: Awaited<ReturnType<typeof queryPeriodMetrics>>,
  prev: Awaited<ReturnType<typeof queryPeriodMetrics>>
) {
  const metaVentas = prev.ventas_netas > 0 ? prev.ventas_netas * 1.05 : cur.ventas_netas || 1000000;
  const avanceVentasPct = safeDiv(cur.ventas_netas, metaVentas);

  return {
    ventas_actual: cur.ventas_netas,
    ventas_anterior: prev.ventas_netas,
    meta_ventas: round(metaVentas),
    avance_pct: round(avanceVentasPct, 4),
    punto_equilibrio_fijos: cur.margen_bruto_pct > 0
      ? round(cur.gastos_fijos_totales / cur.margen_bruto_pct)
      : 0,
    cobertura_fijos_pct: cur.gastos_fijos_totales > 0
      ? round(safeDiv(cur.ganancia_bruta, cur.gastos_fijos_totales), 4)
      : 1,
  };
}

export async function summary(
  dFrom: string,
  dTo: string,
  channel: ChannelType = "todos"
) {
  const [pFrom, pTo] = previousRange(dFrom, dTo);
  const [cur, prev] = await Promise.all([
    queryPeriodMetrics(dFrom, dTo, channel),
    queryPeriodMetrics(pFrom, pTo, channel),
  ]);
  return buildSummaryPayload(dFrom, dTo, channel, pFrom, pTo, cur, prev);
}

export async function progress(
  dFrom: string,
  dTo: string,
  channel: ChannelType = "todos"
) {
  const [pFrom, pTo] = previousRange(dFrom, dTo);
  const [cur, prev] = await Promise.all([
    queryPeriodMetrics(dFrom, dTo, channel),
    queryPeriodMetrics(pFrom, pTo, channel),
  ]);
  return buildProgressPayload(cur, prev);
}

export async function categories(
  dFrom: string,
  dTo: string,
  channel: ChannelType = "todos"
) {
  const cfg = loadConfig();
  const targets = cfg.cmv_objetivo_por_categoria || {};
  const defaultTarget = Number(cfg.cmv_objetivo_general || 0.35);

  let catRows: Array<{
    categoria: string;
    categoria_key: string;
    ing: number;
    cos: number;
    gan: number;
    cant: number;
  }> = [];

  let prodRows: Array<{
    categoria_key: string;
    producto: string;
    cant: number;
    ing: number;
    cos: number;
    gan: number;
  }> = [];

  if (hasPostgresUrl()) {
    try {
      const chFilter = channel !== "todos" ? "AND s.channel = $3" : "";
      const params = channel !== "todos" ? [dFrom, dTo, channel] : [dFrom, dTo];
      const effCostExpr = `CASE
        WHEN COALESCE(si.line_cost, 0) > 0
             AND (
               COALESCE(NULLIF(p.cost, 0), pco.cost, 0) = 0
               OR COALESCE(si.unit_cost, 0) >= COALESCE(NULLIF(p.cost, 0), pco.cost, 0) * 0.25
             )
          THEN si.line_cost
        WHEN COALESCE(NULLIF(p.cost, 0), pco.cost, 0) > 0
          THEN ROUND((COALESCE(NULLIF(p.cost, 0), pco.cost, 0) * si.quantity)::numeric, 2)
        ELSE COALESCE(si.line_cost, 0)
      END`;
      [catRows, prodRows] = await Promise.all([
        pgQueryAll<(typeof catRows)[number]>(
          `SELECT COALESCE(c.name, 'Sin categoría') AS categoria,
                  LOWER(COALESCE(c.name, 'sin categoria')) AS categoria_key,
                  SUM(si.line_total) AS ing,
                  SUM(${effCostExpr}) AS cos,
                  SUM(si.line_total - (${effCostExpr})) AS gan,
                  SUM(si.quantity) AS cant
           FROM sales s
           JOIN sale_items si ON si.sale_id = s.id
           LEFT JOIN products p ON p.id = si.product_id
           LEFT JOIN product_cost_overrides pco ON pco.product_id = p.id AND pco.venue_id = p.venue_id
           LEFT JOIN product_categories c ON c.id = p.category_id
           WHERE s.state = 'CLOSED' AND si.canceled = false
             AND s.business_date BETWEEN $1::date AND $2::date ${chFilter}
           GROUP BY 1, 2
           ORDER BY ing DESC`,
          params
        ),
        pgQueryAll<(typeof prodRows)[number]>(
          `SELECT LOWER(COALESCE(c.name, 'sin categoria')) AS categoria_key,
                  COALESCE(p.name, 'Sin producto') AS producto,
                  SUM(si.quantity) AS cant,
                  SUM(si.line_total) AS ing,
                  SUM(${effCostExpr}) AS cos,
                  SUM(si.line_total - (${effCostExpr})) AS gan
           FROM sales s
           JOIN sale_items si ON si.sale_id = s.id
           LEFT JOIN products p ON p.id = si.product_id
           LEFT JOIN product_cost_overrides pco ON pco.product_id = p.id AND pco.venue_id = p.venue_id
           LEFT JOIN product_categories c ON c.id = p.category_id
           WHERE s.state = 'CLOSED' AND si.canceled = false
             AND s.business_date BETWEEN $1::date AND $2::date ${chFilter}
           GROUP BY 1, 2
           ORDER BY ing DESC`,
          params
        ),
      ]);
    } catch {
      catRows = [];
    }
  } else {
    catRows = queryAll(
      `SELECT categoria, categoria_key,
              SUM(ingreso) AS ing, SUM(costo) AS cos, SUM(ganancia) AS gan, SUM(cantidad) AS cant
       FROM sales
       WHERE fecha BETWEEN ? AND ?
       GROUP BY categoria_key
       ORDER BY ing DESC`,
      [dFrom, dTo]
    );
    prodRows = queryAll(
      `SELECT categoria_key, producto,
              SUM(cantidad) AS cant, SUM(ingreso) AS ing, SUM(costo) AS cos, SUM(ganancia) AS gan
       FROM sales
       WHERE fecha BETWEEN ? AND ?
       GROUP BY categoria_key, producto
       ORDER BY ing DESC`,
      [dFrom, dTo]
    );
  }

  const prodsByCat = new Map<string, Array<Record<string, unknown>>>();
  const allProducts: Array<Record<string, unknown>> = [];
  for (const p of prodRows) {
    const ck = p.categoria_key || normKey(p.categoria_key || "sin categoria");
    const cant = Number(p.cant || 0);
    const ing = Number(p.ing || 0);
    const cos = Number(p.cos || 0);
    const gan = Number(p.gan || ing - cos);
    const item = {
      producto: p.producto || "(Sin nombre)",
      categoria_key: ck,
      cantidad: round(cant, 1),
      ingreso: round(ing),
      costo: round(cos),
      ganancia: round(gan),
      cmv_pct: round(safeDiv(cos, ing), 4),
      precio_unit: cant > 0 ? round(ing / cant) : 0,
      costo_unit: cant > 0 ? round(cos / cant) : 0,
    };
    const arr = prodsByCat.get(ck) || [];
    arr.push(item);
    prodsByCat.set(ck, arr);
    allProducts.push(item);
  }

  const totalIng = catRows.reduce((a, r) => a + Number(r.ing || 0), 0);
  const items = catRows.map((r) => {
    const ck = r.categoria_key || normKey(r.categoria || "sin categoria");
    const ing = Number(r.ing || 0);
    const cos = Number(r.cos || 0);
    const gan = Number(r.gan || ing - cos);
    const cmvPct = safeDiv(cos, ing);

    let obj = defaultTarget;
    for (const [k, v] of Object.entries(targets)) {
      if (normKey(k) === ck || ck.includes(normKey(k))) {
        obj = Number(v);
        break;
      }
    }
    const desvioPp = (cmvPct - obj) * 100;
    let estado = "ok";
    if (desvioPp > 5) estado = "critico";
    else if (desvioPp > 2) estado = "atencion";

    return {
      categoria: r.categoria || "Sin categoría",
      key: ck,
      ingreso: round(ing),
      costo: round(cos),
      ganancia: round(gan),
      cmv_pct: round(cmvPct, 4),
      pct_venta: round(safeDiv(ing, totalIng), 4),
      cantidad: round(Number(r.cant || 0), 1),
      objetivo: round(obj, 4),
      desvio_pp: round(desvioPp, 1),
      estado_cmv: estado,
      productos: (prodsByCat.get(ck) || []).slice(0, 20),
    };
  });

  return {
    items,
    top_productos: allProducts.slice(0, 20),
    sin_costear: allProducts.filter((p) => Number(p.ingreso) > 0 && Number(p.costo) === 0),
  };
}

export async function daily(
  dFrom: string,
  dTo: string,
  channel: ChannelType = "todos"
) {
  if (hasPostgresUrl()) {
    try {
      const chFilter = channel !== "todos" ? "AND s.channel = $3" : "";
      const params = channel !== "todos" ? [dFrom, dTo, channel] : [dFrom, dTo];
      const effCostExpr = `CASE
        WHEN COALESCE(si.line_cost, 0) > 0
             AND (
               COALESCE(NULLIF(p.cost, 0), pco.cost, 0) = 0
               OR COALESCE(si.unit_cost, 0) >= COALESCE(NULLIF(p.cost, 0), pco.cost, 0) * 0.25
             )
          THEN si.line_cost
        WHEN COALESCE(NULLIF(p.cost, 0), pco.cost, 0) > 0
          THEN ROUND((COALESCE(NULLIF(p.cost, 0), pco.cost, 0) * si.quantity)::numeric, 2)
        ELSE COALESCE(si.line_cost, 0)
      END`;
      const [rows, expRows] = await Promise.all([
        pgQueryAll<Record<string, unknown>>(
          `SELECT s.business_date::text AS fecha,
                  COALESCE(SUM(si.line_total), 0) AS ventas,
                  COALESCE(SUM(${effCostExpr}), 0) AS cmv,
                  COALESCE(SUM(si.line_total - (${effCostExpr})), 0) AS ganancia,
                  COUNT(DISTINCT s.id) AS tickets
           FROM sales s
           JOIN sale_items si ON si.sale_id = s.id
           LEFT JOIN products p ON p.id = si.product_id
           LEFT JOIN product_cost_overrides pco ON pco.product_id = p.id AND pco.venue_id = p.venue_id
           WHERE s.state = 'CLOSED' AND si.canceled = false
             AND s.business_date BETWEEN $1::date AND $2::date ${chFilter}
           GROUP BY s.business_date
           ORDER BY s.business_date ASC`,
          params
        ),
        pgQueryAll<Record<string, unknown>>(
          `SELECT expense_date::text AS fecha, COALESCE(SUM(amount), 0) AS gastos
           FROM expenses
           WHERE expense_date BETWEEN $1::date AND $2::date
           GROUP BY expense_date`,
          [dFrom, dTo]
        ),
      ]);
      const expMap = new Map(expRows.map((e) => [String(e.fecha), Number(e.gastos || 0)]));
      return rows.map((r) => ({
        fecha: String(r.fecha),
        ventas: round(Number(r.ventas || 0)),
        cmv: round(Number(r.cmv || 0)),
        ganancia: round(Number(r.ganancia || 0)),
        gastos: round(expMap.get(String(r.fecha)) || 0),
        tickets: Number(r.tickets || 0),
      }));
    } catch {
      return [];
    }
  }

  const sRows = queryAll<{
    fecha: string;
    ing: number;
    cos: number;
    gan: number;
    n: number;
  }>(
    `SELECT fecha, SUM(ingreso) AS ing, SUM(costo) AS cos, SUM(ganancia) AS gan, COUNT(*) AS n
     FROM sales
     WHERE fecha BETWEEN ? AND ? AND fecha != ''
     GROUP BY fecha
     ORDER BY fecha ASC`,
    [dFrom, dTo]
  );

  const eRows = queryAll<{ fecha: string; tot: number }>(
    `SELECT fecha, SUM(monto) AS tot
     FROM expenses
     WHERE fecha BETWEEN ? AND ? AND fecha != ''
     GROUP BY fecha`,
    [dFrom, dTo]
  );
  const expByDate = new Map(eRows.map((e) => [e.fecha, Number(e.tot || 0)]));

  const allDates = new Set<string>([
    ...sRows.map((s) => s.fecha),
    ...eRows.map((e) => e.fecha),
  ]);
  const sByDate = new Map(sRows.map((s) => [s.fecha, s]));

  return Array.from(allDates)
    .sort()
    .map((fecha) => {
      const s = sByDate.get(fecha);
      const ventas = Number(s?.ing || 0);
      const cmv = Number(s?.cos || 0);
      const ganancia = Number(s?.gan || ventas - cmv);
      const gastos = expByDate.get(fecha) || 0;
      return {
        fecha,
        ventas: round(ventas),
        cmv: round(cmv),
        ganancia: round(ganancia),
        gastos: round(gastos),
        tickets: Number(s?.n || 0),
      };
    });
}

export async function reconcileProviders(dFrom: string, dTo: string) {
  let fudoRows: Array<{ proveedor: string; proveedor_key: string; tot: number; n: number }> = [];
  let sheetRows: Array<{ proveedor: string; proveedor_key: string; tot: number; n: number }> = [];

  if (hasPostgresUrl()) {
    try {
      [fudoRows, sheetRows] = await Promise.all([
        pgQueryAll<(typeof fudoRows)[number]>(
          `SELECT COALESCE(p.name, NULLIF(e.description, ''), 'Sin proveedor') AS proveedor,
                  LOWER(COALESCE(p.name, NULLIF(e.description, ''), 'sin proveedor')) AS proveedor_key,
                  SUM(e.amount) AS tot, COUNT(*) AS n
           FROM expenses e
           LEFT JOIN providers p ON p.id = e.provider_id
           WHERE e.source = 'fudo' AND e.expense_date BETWEEN $1::date AND $2::date
           GROUP BY 1, 2`,
          [dFrom, dTo]
        ),
        pgQueryAll<(typeof sheetRows)[number]>(
          `SELECT COALESCE(NULLIF(e.description, ''), NULLIF(e.payload->>'subcategoria', ''), 'Sin proveedor') AS proveedor,
                  LOWER(COALESCE(NULLIF(e.description, ''), NULLIF(e.payload->>'subcategoria', ''), 'sin proveedor')) AS proveedor_key,
                  SUM(e.amount) AS tot, COUNT(*) AS n
           FROM expenses e
           WHERE e.source = 'sheet'
             AND LOWER(COALESCE(e.category_name, '')) LIKE 'reposic%'
             AND e.expense_date BETWEEN $1::date AND $2::date
           GROUP BY 1, 2`,
          [dFrom, dTo]
        ),
      ]);
    } catch {
      fudoRows = [];
      sheetRows = [];
    }
  } else {
    fudoRows = queryAll(
      `SELECT CASE WHEN proveedor = '' THEN 'Sin proveedor' ELSE proveedor END AS proveedor,
              CASE WHEN proveedor_key = '' THEN 'sin proveedor' ELSE proveedor_key END AS proveedor_key,
              SUM(monto) AS tot, COUNT(*) AS n
       FROM fudo_expenses
       WHERE fecha BETWEEN ? AND ? AND estado != 'canceled'
       GROUP BY proveedor_key`,
      [dFrom, dTo]
    );
    sheetRows = queryAll(
      `SELECT CASE WHEN proveedor = '' THEN 'Sin proveedor' ELSE proveedor END AS proveedor,
              CASE WHEN proveedor_key = '' THEN 'sin proveedor' ELSE proveedor_key END AS proveedor_key,
              SUM(monto) AS tot, COUNT(*) AS n
       FROM expenses
       WHERE fecha BETWEEN ? AND ?
       GROUP BY proveedor_key`,
      [dFrom, dTo]
    );
  }

  const map = new Map<
    string,
    {
      proveedor: string;
      proveedor_key: string;
      fudo_monto: number;
      fudo_items: number;
      planilla_monto: number;
      planilla_items: number;
    }
  >();

  for (const r of fudoRows) {
    const pk = r.proveedor_key || normProvider(r.proveedor);
    const entry = map.get(pk) || {
      proveedor: r.proveedor,
      proveedor_key: pk,
      fudo_monto: 0,
      fudo_items: 0,
      planilla_monto: 0,
      planilla_items: 0,
    };
    entry.fudo_monto += Number(r.tot || 0);
    entry.fudo_items += Number(r.n || 0);
    map.set(pk, entry);
  }

  for (const r of sheetRows) {
    const pk = r.proveedor_key || normProvider(r.proveedor);
    const entry = map.get(pk) || {
      proveedor: r.proveedor,
      proveedor_key: pk,
      fudo_monto: 0,
      fudo_items: 0,
      planilla_monto: 0,
      planilla_items: 0,
    };
    if (!entry.proveedor || entry.proveedor === "Sin proveedor") {
      entry.proveedor = r.proveedor;
    }
    entry.planilla_monto += Number(r.tot || 0);
    entry.planilla_items += Number(r.n || 0);
    map.set(pk, entry);
  }

  return Array.from(map.values())
    .map((x) => {
      const diff = x.planilla_monto - x.fudo_monto;
      let estado: "conciliado" | "solo_fudo" | "solo_planilla" | "diferencia" = "conciliado";
      if (x.fudo_monto > 0 && x.planilla_monto === 0) estado = "solo_fudo";
      else if (x.planilla_monto > 0 && x.fudo_monto === 0) estado = "solo_planilla";
      else if (Math.abs(diff) > 100) estado = "diferencia";

      return {
        ...x,
        fudo_monto: round(x.fudo_monto),
        planilla_monto: round(x.planilla_monto),
        diferencia: round(diff),
        estado,
      };
    })
    .sort(
      (a, b) =>
        Math.max(b.fudo_monto, b.planilla_monto) -
        Math.max(a.fudo_monto, a.planilla_monto)
    );
}

export async function expensesDetail(dFrom: string, dTo: string) {
  let fudoMovs: Array<Record<string, unknown>> = [];
  let sheetMovs: Array<Record<string, unknown>> = [];
  const activeMesKey = dTo ? dTo.slice(0, 7) : todayAr().slice(0, 7);

  const [movsPair, ext, reconciliacion, contableResumen] = await Promise.all([
    (async () => {
      if (hasPostgresUrl()) {
        try {
          const [fm, sm] = await Promise.all([
            pgQueryAll<Record<string, unknown>>(
              `SELECT e.id, e.expense_date::text AS fecha,
                      COALESCE(e.category_name, 'Compras y proveedores') AS categoria,
                      COALESCE(p.name, NULLIF(e.description, ''), 'Sin proveedor') AS proveedor,
                      COALESCE(e.description, '') AS descripcion,
                      e.amount::float AS monto, 'Efectivo' AS medio_pago, 'fudo' AS origen
               FROM expenses e
               LEFT JOIN providers p ON p.id = e.provider_id
               WHERE e.source = 'fudo' AND e.expense_date BETWEEN $1::date AND $2::date
               ORDER BY e.expense_date DESC LIMIT 250`,
              [dFrom, dTo]
            ),
            pgQueryAll<Record<string, unknown>>(
              `SELECT e.id, e.expense_date::text AS fecha,
                      COALESCE(e.category_name, 'Sin categoría') AS categoria,
                      COALESCE(p.name, NULLIF(e.description, ''), 'Sin proveedor') AS proveedor,
                      COALESCE(e.description, '') AS descripcion,
                      e.amount::float AS monto, 'Efectivo' AS medio_pago, 'planilla' AS origen
               FROM expenses e
               LEFT JOIN providers p ON p.id = e.provider_id
               WHERE e.source = 'sheet' AND e.expense_date BETWEEN $1::date AND $2::date
               ORDER BY e.expense_date DESC LIMIT 250`,
              [dFrom, dTo]
            ),
          ]);
          return { fm, sm };
        } catch {
          return { fm: [], sm: [] };
        }
      }
      return {
        fm: queryAll<Record<string, unknown>>(
          `SELECT id, fecha, categoria, proveedor, descripcion, monto, medio_pago, 'fudo' AS origen
           FROM fudo_expenses
           WHERE fecha BETWEEN ? AND ? AND estado != 'canceled'
           ORDER BY fecha DESC LIMIT 250`,
          [dFrom, dTo]
        ),
        sm: queryAll<Record<string, unknown>>(
          `SELECT id, fecha, categoria, proveedor, descripcion, monto, medio_pago, 'planilla' AS origen
           FROM expenses
           WHERE fecha BETWEEN ? AND ?
           ORDER BY fecha DESC LIMIT 250`,
          [dFrom, dTo]
        ),
      };
    })(),
    externalTotals(dFrom, dTo),
    reconcileProviders(dFrom, dTo),
    getContableReconciliation(activeMesKey),
  ]);

  fudoMovs = movsPair.fm;
  sheetMovs = movsPair.sm;

  const totalFudo = fudoMovs.reduce((a, r) => a + Number(r.monto || 0), 0);
  let totalPlanillaRepo = 0;
  let totalPlanillaFijos = 0;

  const byCatMap = new Map<string, { categoria: string; monto: number; items: number; fijo: boolean }>();
  const sourceForCats = sheetMovs.length > 0 ? sheetMovs : fudoMovs;

  for (const r of sheetMovs) {
    const m = Number(r.monto || 0);
    const cat = String(r.categoria || "Sin categoría");
    if (isFixedCategory(cat)) totalPlanillaFijos += m;
    else totalPlanillaRepo += m;
  }

  for (const r of sourceForCats) {
    const m = Number(r.monto || 0);
    const cat = String(r.categoria || "Sin categoría");
    const ck = normKey(cat);
    const fijo = isFixedCategory(cat);
    const entry = byCatMap.get(ck) || { categoria: cat, monto: 0, items: 0, fijo };
    entry.monto += m;
    entry.items += 1;
    byCatMap.set(ck, entry);
  }

  // Sumar partidas de la Planilla Contable posicionadas como Gasto Externo, Caja Principal y Caja Grande
  const contableExternos = contableResumen.totales.proveedores_varios_faltantes_monto;
  const cajaPrincipalTotal = contableResumen.totales.caja_principal_monto;
  const cajaGrandeFijos = contableResumen.totales.caja_grande_fijos_monto;
  const cajaGrandeVariables = contableResumen.totales.caja_grande_variables_monto;

  const totalBase = Array.from(byCatMap.values()).reduce((a, c) => a + c.monto, 0);
  const porCategoria = Array.from(byCatMap.values())
    .sort((a, b) => b.monto - a.monto)
    .map((c) => ({
      ...c,
      monto: round(c.monto),
      pct: round(safeDiv(c.monto, totalBase), 4),
    }));

  const contableMovs = contableResumen.items
    .filter((item) => item.posicion_actual !== "ignorado")
    .map((item) => ({
      id: `cont-${item.hash}`,
      hash: item.hash,
      fecha: item.fecha,
      celda_ref: item.celda_ref,
      sheet_cell_url: item.sheet_cell_url,
      categoria:
        item.posicion_actual === "caja_principal"
          ? "Caja Principal (Día a Día)"
          : item.posicion_actual === "caja_grande_fijo"
            ? `Caja Grande (Fijo) · ${item.cuenta}`
            : item.posicion_actual === "caja_grande_variable"
              ? `Caja Grande (Variable) · ${item.cuenta}`
              : item.posicion_actual === "gasto_externo"
                ? `Gasto Externo (${item.cuenta})`
                : item.cuenta,
      proveedor: item.proveedor,
      descripcion: item.detalle || item.observaciones,
      monto: round(item.monto_efectivo),
      medio_pago: item.estado_pago === "pagado" ? "Efectivo / Salida (H)" : "Cuenta Corriente (D)",
      origen:
        item.posicion_actual === "gasto_fudo"
          ? "contable_conciliado"
          : item.posicion_actual,
      es_fijo: item.posicion_actual === "caja_grande_fijo",
      estado_conciliacion: item.estado_conciliacion,
      resuelto: item.resuelto,
    }));

  const manualExtItems = ext.items.filter(
    (e) => !String(e.descripcion || "").startsWith("[Contable Auto]")
  );
  const manualExtPuntuales = manualExtItems
    .filter((e) => !e.es_fijo)
    .reduce((a, e) => a + Number(e.monto_aplicado || e.monto || 0), 0);
  const manualExtFijos = manualExtItems
    .filter((e) => Boolean(e.es_fijo))
    .reduce((a, e) => a + Number(e.monto_aplicado || e.monto || 0), 0);

  const movimientos = [
    ...contableMovs,
    ...sheetMovs.map((m) => ({
      ...m,
      fecha: String(m.fecha || ""),
      monto: round(Number(m.monto || 0)),
      es_fijo: isFixedCategory(String(m.categoria || "")),
    })),
    ...fudoMovs.map((m) => ({
      ...m,
      fecha: String(m.fecha || ""),
      monto: round(Number(m.monto || 0)),
      es_fijo: false,
    })),
    ...manualExtItems.map((e) => ({
      id: `ext-${e.id}`,
      fecha: String(e.fecha || dFrom),
      categoria: String(e.categoria || "Gasto Externo"),
      proveedor: String(e.proveedor || ""),
      descripcion: String(e.descripcion || ""),
      monto: Number(e.monto_aplicado || e.monto || 0),
      medio_pago: "Externo",
      origen: "externo",
      es_fijo: Boolean(e.es_fijo),
    })),
  ].sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)));

  const externosPuntualesConsolidados = round(
    manualExtPuntuales + contableExternos + cajaPrincipalTotal + cajaGrandeVariables
  );
  const externosFijosConsolidados = round(manualExtFijos + cajaGrandeFijos);

  return {
    totales: {
      fudo: round(totalFudo),
      planilla_total: round(totalPlanillaRepo + totalPlanillaFijos),
      planilla_reposicion: round(totalPlanillaRepo),
      planilla_fijos: round(totalPlanillaFijos),
      externos_puntuales: externosPuntualesConsolidados,
      externos_fijos: externosFijosConsolidados,
      externos_total: round(externosPuntualesConsolidados + externosFijosConsolidados),
      fijos_consolidados: round(totalPlanillaFijos + externosFijosConsolidados),
      diferencia_fudo_planilla: round(totalPlanillaRepo + totalPlanillaFijos - totalFudo),
      contable_proveedores_conciliados: round(contableResumen.totales.proveedores_varios_conciliados_monto),
      contable_proveedores_externos: round(contableExternos),
      caja_principal_total: round(cajaPrincipalTotal),
      caja_grande_fijos: round(cajaGrandeFijos),
      caja_grande_variables: round(cajaGrandeVariables),
    },
    contable_reconciliation: contableResumen,
    por_categoria: porCategoria,
    reconciliacion_proveedores: reconciliacion,
    movimientos: movimientos.slice(0, 300),
  };
}

export async function expensesCross(monthsCount = 6) {
  return getOrSetCached(`expensesCross:${monthsCount}`, 60_000, async () => {
    const today = todayAr();
    const [y, m] = today.slice(0, 7).split("-").map(Number);
    const months: string[] = [];
    for (let i = monthsCount - 1; i >= 0; i--) {
      const dt = new Date(Date.UTC(y, m - 1 - i, 1));
      const mk = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
      months.push(mk);
    }

    if (hasPostgresUrl() && months.length > 0) {
      const startRange = `${months[0]}-01`;
      const [lastY, lastM] = months[months.length - 1].split("-").map(Number);
      const lastDay = new Date(Date.UTC(lastY, lastM, 0)).getUTCDate();
      const endRange = `${months[months.length - 1]}-${String(lastDay).padStart(2, "0")}`;

      const effCostExpr = `CASE
        WHEN COALESCE(si.line_cost, 0) > 0
             AND (
               COALESCE(NULLIF(p.cost, 0), pco.cost, 0) = 0
               OR COALESCE(si.unit_cost, 0) >= COALESCE(NULLIF(p.cost, 0), pco.cost, 0) * 0.25
             )
          THEN si.line_cost
        WHEN COALESCE(NULLIF(p.cost, 0), pco.cost, 0) > 0
          THEN ROUND((COALESCE(NULLIF(p.cost, 0), pco.cost, 0) * si.quantity)::numeric, 2)
        ELSE COALESCE(si.line_cost, 0)
      END`;

      try {
        const [salesRows, expRows, extRows] = await Promise.all([
          pgQueryAll<{ mes_key: string; ventas: number; cmv: number }>(
            `SELECT to_char(s.business_date, 'YYYY-MM') AS mes_key,
                    COALESCE(SUM(si.line_total), 0)::float AS ventas,
                    COALESCE(SUM(${effCostExpr}), 0)::float AS cmv
             FROM sales s
             JOIN sale_items si ON si.sale_id = s.id
             LEFT JOIN products p ON p.id = si.product_id
             LEFT JOIN product_cost_overrides pco ON pco.product_id = p.id AND pco.venue_id = p.venue_id
             WHERE s.state = 'CLOSED' AND si.canceled = false
               AND s.business_date BETWEEN $1::date AND $2::date
             GROUP BY 1`,
            [startRange, endRange]
          ),
          pgQueryAll<{ mes_key: string; source: string; total: number }>(
            `SELECT to_char(expense_date, 'YYYY-MM') AS mes_key,
                    source,
                    COALESCE(SUM(amount), 0)::float AS total
             FROM expenses
             WHERE expense_date BETWEEN $1::date AND $2::date
             GROUP BY 1, 2`,
            [startRange, endRange]
          ),
          pgQueryAll<{ mes_key: string; total: number }>(
            `SELECT to_char(COALESCE(expense_date, start_date), 'YYYY-MM') AS mes_key,
                    COALESCE(SUM(amount), 0)::float AS total
             FROM external_expenses
             WHERE COALESCE(expense_date, start_date) BETWEEN $1::date AND $2::date
             GROUP BY 1`,
            [startRange, endRange]
          ).catch(() => []),
        ]);

        const salesMap = new Map(salesRows.map((r) => [r.mes_key, r]));
        const fudoMap = new Map<string, number>();
        const sheetMap = new Map<string, number>();
        for (const e of expRows) {
          if (e.source === "fudo") fudoMap.set(e.mes_key, Number(e.total || 0));
          else if (e.source === "sheet") sheetMap.set(e.mes_key, Number(e.total || 0));
        }
        const extMap = new Map(extRows.map((r) => [r.mes_key, Number(r.total || 0)]));

        return months.map((mk) => {
          const s = salesMap.get(mk);
          const ventas = round(Number(s?.ventas || 0));
          const cmvVal = round(Number(s?.cmv || 0));
          const gFudo = round(fudoMap.get(mk) || 0);
          const gSheet = round(sheetMap.get(mk) || 0);
          const gExt = round(extMap.get(mk) || 0);
          return {
            mes_key: mk,
            label: monthLabel(mk),
            ventas,
            cmv: cmvVal,
            gastos_fudo: gFudo,
            gastos_planilla: gSheet,
            gastos_externos: gExt,
            ganancia_neta: round(ventas - cmvVal - gExt),
          };
        });
      } catch {
        // Fallback al método mes a mes si el esquema difiere
      }
    }

    const series = [];
    for (const mk of months) {
      const [yr, mo] = mk.split("-").map(Number);
      const lastDay = new Date(Date.UTC(yr, mo, 0)).getUTCDate();
      const dFrom = `${mk}-01`;
      const dTo = `${mk}-${String(lastDay).padStart(2, "0")}`;
      const mMetrics = await queryPeriodMetrics(dFrom, dTo, "todos");
      series.push({
        mes_key: mk,
        label: monthLabel(mk),
        ventas: mMetrics.ventas_netas,
        cmv: mMetrics.cmv,
        gastos_fudo: mMetrics.gastos_fudo,
        gastos_planilla: mMetrics.gastos_planilla_total,
        gastos_externos: round(
          mMetrics.gastos_externos_puntuales + mMetrics.gastos_externos_fijos
        ),
        ganancia_neta: mMetrics.ganancia_neta,
      });
    }
    return series;
  });
}

function buildReviewFromData(
  dFrom: string,
  dTo: string,
  sum: Awaited<ReturnType<typeof summary>>,
  cats: Awaited<ReturnType<typeof categories>>,
  expDet: Awaited<ReturnType<typeof expensesDetail>>
) {
  const k = sum.kpis;
  const cfg = loadConfig();
  const targetGral = Number(cfg.cmv_objetivo_general || 0.35);

  const items: Array<{
    id: string;
    nivel: "critico" | "atencion" | "info";
    categoria: string;
    titulo: string;
    detalle: string;
    accion: string;
    impacto?: number;
  }> = [];

  // 1. Productos vendidos sin costo cargado
  if (cats.sin_costear.length > 0) {
    const totSc = cats.sin_costear.reduce((a, p) => a + Number(p.ingreso || 0), 0);
    const ejemplos = cats.sin_costear
      .slice(0, 4)
      .map((p) => String(p.producto))
      .join(", ");
    items.push({
      id: "prod-sin-costo",
      nivel: totSc > k.ventas_netas * 0.05 ? "critico" : "atencion",
      categoria: "Costeo / Recetas",
      titulo: `${cats.sin_costear.length} productos vendidos tienen costo $0`,
      detalle: `Suman ${money(totSc)} en ventas (${pct(safeDiv(totSc, k.ventas_netas))}): ${ejemplos}. Subestiman el CMV real.`,
      accion: "Completar las recetas o el costo unitario en Fudo.",
      impacto: round(-totSc * targetGral),
    });
  }

  // 2. CMV general sobre objetivo
  if (k.ventas_netas > 0 && k.cmv_pct > targetGral + 0.025) {
    const exceso = (k.cmv_pct - targetGral) * k.ventas_netas;
    items.push({
      id: "cmv-general-alto",
      nivel: k.cmv_pct > targetGral + 0.05 ? "critico" : "atencion",
      categoria: "Margen / CMV",
      titulo: `CMV General en ${pct(k.cmv_pct)} vs objetivo de ${pct(targetGral)}`,
      detalle: `El costo de mercadería supera la meta en ${round((k.cmv_pct - targetGral) * 100, 1)} pp, representando ${money(exceso)} de menor margen bruto.`,
      accion: "Revisar precios de venta o actualizar costos de insumos en las categorías críticas.",
      impacto: round(-exceso),
    });
  }

  // 3. Categorías con desvío crítico de CMV
  for (const c of cats.items) {
    if (c.estado_cmv === "critico" && c.ingreso > k.ventas_netas * 0.03) {
      const obj = c.objetivo || targetGral;
      const impacto = (c.cmv_pct - obj) * c.ingreso;
      items.push({
        id: `cmv-cat-${c.key}`,
        nivel: "atencion",
        categoria: "Categorías",
        titulo: `CMV de ${c.categoria} en ${pct(c.cmv_pct)} (meta ${pct(obj)})`,
        detalle: `Generó ventas por ${money(c.ingreso)} con un desvío de +${c.desvio_pp} pp.`,
        accion: `Auditar porciones y precios de carta en ${c.categoria}.`,
        impacto: round(-impacto),
      });
    }
  }

  // 4. Caída de ventas respecto al período anterior
  const chgVentas = sum.comparacion.ventas_netas.pct;
  if (chgVentas !== null && chgVentas <= -0.15) {
    items.push({
      id: "caida-ventas-periodo",
      nivel: "critico",
      categoria: "Ventas",
      titulo: `Facturación cayó ${pct(Math.abs(chgVentas))} frente al período anterior`,
      detalle: `Pasó de ${money(sum.comparacion.ventas_netas.anterior)} a ${money(sum.comparacion.ventas_netas.actual)}.`,
      accion: "Revisar desglose por canal (Salón, Take Away, Delivery) y días con menor flujo.",
      impacto: sum.comparacion.ventas_netas.diff,
    });
  }

  // 5. Revisión Bidireccional: Gastos que NO están en ambas listas ("Proveedores Varios" <-> Gastos Fudo)
  const contableRev = expDet.contable_reconciliation;
  if (contableRev) {
    const faltantesEnFudo = contableRev.discrepancias_pendientes || [];
    const faltantesEnContable = contableRev.fudo_sin_contable || [];
    if (faltantesEnFudo.length > 0 || faltantesEnContable.length > 0) {
      const totalSinFudo = faltantesEnFudo.reduce((acc, item) => acc + item.monto_efectivo, 0);
      const totalSinContable = faltantesEnContable.reduce((acc, item) => acc + item.monto, 0);
      const ejemplosSinFudo = faltantesEnFudo
        .slice(0, 3)
        .map((f) => `${f.proveedor} (celda ${f.celda_ref})`)
        .join(", ");
      const ejemplosSinContable = faltantesEnContable
        .slice(0, 3)
        .map((f) => f.proveedor)
        .join(", ");
      const totalDesfasaje = faltantesEnFudo.length + faltantesEnContable.length;

      items.push({
        id: "contable-proveedores-varios-sin-fudo",
        nivel: totalDesfasaje > 3 || totalSinFudo + totalSinContable > 100000 ? "critico" : "atencion",
        categoria: "Auditoría Contable / Fudo",
        titulo: `${totalDesfasaje} gastos no figuran en ambas listas (${contableRev.hoja_mes} "Proveedores Varios" ↔ Fudo)`,
        detalle:
          `${faltantesEnFudo.length > 0 ? `Faltan en Fudo (${faltantesEnFudo.length} por ${money(totalSinFudo)}): ${ejemplosSinFudo}. ` : ""}` +
          `${faltantesEnContable.length > 0 ? `Faltan en "Proveedores Varios" de Sheets (${faltantesEnContable.length} por ${money(totalSinContable)}): ${ejemplosSinContable}.` : ""}`,
        accion: "Abrí Gastos > Revisión (No están en ambas listas) para ir directo a la celda en Sheets o resolver en Neon DB.",
        impacto: round(-(totalSinFudo + totalSinContable)),
      });
    }
  }

  // 6. Diferencias de conciliación entre Fudo y Planilla Contable
  const desconciliados = expDet.reconciliacion_proveedores.filter(
    (r) => r.estado !== "conciliado" && Math.abs(r.diferencia) > 5000
  );
  if (desconciliados.length > 0 && expDet.totales.fudo > 0 && expDet.totales.planilla_total > 0) {
    const topDes = desconciliados.slice(0, 3).map((d) => d.proveedor).join(", ");
    items.push({
      id: "conciliacion-gastos",
      nivel: "atencion",
      categoria: "Gastos / Conciliación",
      titulo: `${desconciliados.length} proveedores con diferencias entre Fudo y Planilla`,
      detalle: `Diferencia neta de ${money(expDet.totales.diferencia_fudo_planilla)}. Principales: ${topDes}.`,
      accion: "Verificar comprobantes faltantes en la sección Gastos > Reconciliación.",
    });
  }

  // 6. Estado saludable o resumen informativo
  if (items.length === 0 && k.ventas_netas > 0) {
    items.push({
      id: "todo-en-orden",
      nivel: "info",
      categoria: "General",
      titulo: "Indicadores dentro de los parámetros esperados",
      detalle: `CMV en ${pct(k.cmv_pct)} y margen bruto de ${pct(k.margen_bruto_pct)} sobre ${money(k.ventas_netas)} de venta.`,
      accion: "Continuar con el seguimiento habitual.",
    });
  } else if (k.ventas_netas === 0 && expDet.totales.planilla_total === 0) {
    items.push({
      id: "sin-movimientos",
      nivel: "info",
      categoria: "Datos",
      titulo: "Sin movimientos registrados en este rango de fechas",
      detalle: `No se encontraron ventas ni gastos entre ${dFrom} y ${dTo}.`,
      accion: "Seleccioná otro período o sincronizá datos desde Fudo / Google Sheets.",
    });
  }

  const criticos = items.filter((i) => i.nivel === "critico").length;
  const atencion = items.filter((i) => i.nivel === "atencion").length;
  const info = items.filter((i) => i.nivel === "info").length;

  return {
    resumen: {
      total: items.length,
      criticos,
      atencion,
      info,
    },
    items,
  };
}

export async function review(
  dFrom: string,
  dTo: string,
  channel: ChannelType = "todos"
) {
  const [sum, cats, expDet] = await Promise.all([
    summary(dFrom, dTo, channel),
    categories(dFrom, dTo, channel),
    expensesDetail(dFrom, dTo),
  ]);
  return buildReviewFromData(dFrom, dTo, sum, cats, expDet);
}

export async function meta() {
  const cfg = loadConfig();
  let lastSync: string | null = null;
  let minDate = "";
  let maxDate = todayAr();

  if (hasPostgresUrl()) {
    try {
      const [r, sr] = await Promise.all([
        pgQueryOne<{ min_d: string; max_d: string }>(
          "SELECT MIN(business_date)::text AS min_d, MAX(business_date)::text AS max_d FROM sales"
        ),
        pgQueryOne<{ finished_at: string }>(
          "SELECT finished_at::text AS finished_at FROM sync_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1"
        ),
      ]);
      if (r?.min_d) minDate = r.min_d;
      if (r?.max_d) maxDate = r.max_d;
      if (sr?.finished_at) lastSync = sr.finished_at;
    } catch {
      // ignore
    }
  } else {
    const r = queryOne<{ min_d: string; max_d: string }>(
      "SELECT MIN(fecha) AS min_d, MAX(fecha) AS max_d FROM sales WHERE fecha != ''"
    );
    if (r?.min_d) minDate = r.min_d;
    if (r?.max_d) maxDate = r.max_d;
    const sr = queryOne<{ value: string }>(
      "SELECT value FROM settings WHERE key = 'last_sync'"
    );
    if (sr?.value) lastSync = sr.value;
  }

  return {
    negocio: cfg.nombre_negocio || "GesT — Gestión Gastronómica",
    moneda: cfg.moneda || "ARS",
    modo_db: hasPostgresUrl() ? "postgres" : "sqlite",
    min_fecha: minDate || "2025-01-01",
    max_fecha: maxDate || todayAr(),
    last_sync: lastSync,
    canales: VALID_CHANNELS,
  };
}

export async function dashboard(params: {
  preset?: string | null;
  desde?: string | null;
  hasta?: string | null;
  canal?: string | null;
}) {
  const [dFrom, dTo] = resolveDateRange(
    params.preset,
    params.desde,
    params.hasta
  );
  const rawCh = normKey(params.canal || "todos") as ChannelType;
  const channel: ChannelType = VALID_CHANNELS.includes(rawCh) ? rawCh : "todos";

  return getOrSetCached(
    `dashboard:${dFrom}:${dTo}:${channel}`,
    300_000,
    async () => {
      const [pFrom, pTo] = previousRange(dFrom, dTo);
      const [cur, prev, catData, dailyData, expDetail, expCross, extList, metaData] =
        await Promise.all([
          queryPeriodMetrics(dFrom, dTo, channel),
          queryPeriodMetrics(pFrom, pTo, channel),
          categories(dFrom, dTo, channel),
          daily(dFrom, dTo, channel),
          expensesDetail(dFrom, dTo),
          getOrSetCached("expensesCross:6", 300_000, () => expensesCross(6)),
          externalList(dFrom, dTo),
          getOrSetCached("meta:global", 300_000, () => meta()),
        ]);

      const sumData = buildSummaryPayload(
        dFrom,
        dTo,
        channel,
        pFrom,
        pTo,
        cur,
        prev
      );
      const progData = buildProgressPayload(cur, prev);
      const revData = buildReviewFromData(dFrom, dTo, sumData, catData, expDetail);

      return {
        meta: metaData,
        periodo: sumData.periodo,
        periodo_anterior: sumData.periodo_anterior,
        summary: sumData,
        progress: progData,
        categories: catData,
        daily: dailyData,
        expenses: {
          ...expDetail,
          cross_mensual: expCross,
          externos_lista: extList,
        },
        review: revData,
      };
    }
  );
}
