import crypto from "node:crypto";
import { queryAll, queryOne, executeSql } from "@/lib/db/local-db";
import {
  pgQueryAll,
  pgQueryOne,
  pgExecute,
  hasPostgresUrl,
  ensurePgSchema,
} from "@/lib/db/pg-db";
import { externalAdd } from "@/lib/analytics/cloud-analytics";
import { markDatabaseUpdated } from "@/lib/cache";
import { todayAr, addDays, diffDays, parseDate } from "@/lib/dates";
import { norm, normKey, normProvider, parseNumber, round } from "@/lib/format";

export interface InvoiceItem {
  id: string | number;
  external_id: string;
  fecha_emision: string;
  fecha_vencimiento: string;
  dias_desde_carga: number;
  dias_para_vencer: number;
  proveedor: string;
  proveedor_key: string;
  categoria: string;
  numero_factura: string;
  descripcion: string;
  monto: number;
  estado_pago: "pendiente" | "pagado" | "anulado";
  medio_pago: string;
  fecha_pago: string | null;
  origen: string;
  caja_origen: string;
  nota_pago: string;
  proximo_dia_pago: "Martes" | "Viernes" | "Vencida" | "Al día";
  fecha_proximo_pago: string;
  prioridad_pago: "alta" | "media" | "baja";
}

export interface ProviderAccountSummary {
  proveedor: string;
  proveedor_key: string;
  total_deuda: number;
  total_pagado: number;
  facturas_pendientes: number;
  facturas_pagadas: number;
  facturas_vencidas: number;
  proximo_vencimiento: string | null;
  monto_proximo_lote: number;
  facturas: InvoiceItem[];
}

export interface UpdateInvoiceExtra {
  fecha_vencimiento?: string;
  fecha_emision?: string;
  proveedor?: string;
  numero_factura?: string;
  descripcion?: string;
  categoria?: string;
  monto?: number;
  medio_pago?: string;
  caja_origen?: string;
  nota_pago?: string;
  registrar_en_caja?: boolean;
}

function parsePayloadObject(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Calcula la próxima fecha de corte de tesorería (Martes o Viernes).
 */
export function getNextPaymentDay(fromDateStr: string = todayAr()): {
  dayName: "Martes" | "Viernes";
  date: string;
} {
  const parts = fromDateStr.split("-").map(Number);
  const cur = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  const dayOfWeek = cur.getUTCDay(); // 0 = Dom, 1 = Lun, 2 = Mar, 3 = Mié, 4 = Jue, 5 = Vie, 6 = Sáb

  let daysToAdd = 0;
  let targetDay: "Martes" | "Viernes" = "Martes";

  if (dayOfWeek === 0) {
    daysToAdd = 2;
    targetDay = "Martes";
  } else if (dayOfWeek === 1) {
    daysToAdd = 1;
    targetDay = "Martes";
  } else if (dayOfWeek === 2) {
    daysToAdd = 0;
    targetDay = "Martes";
  } else if (dayOfWeek === 3) {
    daysToAdd = 2;
    targetDay = "Viernes";
  } else if (dayOfWeek === 4) {
    daysToAdd = 1;
    targetDay = "Viernes";
  } else if (dayOfWeek === 5) {
    daysToAdd = 0;
    targetDay = "Viernes";
  } else if (dayOfWeek === 6) {
    daysToAdd = 3;
    targetDay = "Martes";
  }

  const nextDateStr = addDays(fromDateStr, daysToAdd);
  return {
    dayName: targetDay,
    date: nextDateStr,
  };
}

/**
 * Por defecto el recordatorio de vencimiento es 7 días después de cargada la factura.
 */
export function defaultInvoiceDueDate(loadedDate: string = todayAr()): string {
  return addDays(loadedDate || todayAr(), 7);
}

/**
 * Garantiza que todos los gastos de Fudo ya importados existan como filas reales
 * persistidas en `supplier_invoices` (sin filas fantasma en memoria).
 */
async function ensureInvoicesHydrated(): Promise<void> {
  const today = todayAr();

  if (hasPostgresUrl()) {
    try {
      await ensurePgSchema();
      await pgExecute(
        `INSERT INTO supplier_invoices (
           external_id, fecha_emision, fecha_vencimiento, proveedor, proveedor_key,
           categoria, numero_factura, descripcion, monto, estado_pago, medio_pago,
           origen, payload, actualizado_en
         )
         SELECT
           COALESCE(NULLIF(e.external_id, ''), 'fudo-exp-' || e.id::text),
           e.expense_date,
           (e.expense_date + INTERVAL '7 days')::date,
           COALESCE(NULLIF(p.name, ''), NULLIF(e.description, ''), 'Sin proveedor'),
           LOWER(REGEXP_REPLACE(COALESCE(NULLIF(p.name, ''), NULLIF(e.description, ''), 'sin proveedor'), '[^a-zA-Z0-9]+', '', 'g')),
           COALESCE(NULLIF(e.category_name, ''), 'Materia Prima'),
           COALESCE(e.payload->>'numero_factura', ''),
           COALESCE(e.description, ''),
           COALESCE(e.amount, 0),
           CASE
             WHEN LOWER(COALESCE(e.status, '')) IN ('paid', 'pagado') THEN 'pagado'
             ELSE 'pendiente'
           END,
           COALESCE(NULLIF(e.payload->>'medio_pago', ''), 'Cta. Corriente'),
           'fudo',
           COALESCE(e.payload, '{}'::jsonb),
           now()
         FROM expenses e
         LEFT JOIN providers p ON p.id = e.provider_id
         WHERE e.source = 'fudo'
           AND COALESCE(e.amount, 0) > 0
           AND e.expense_date IS NOT NULL
         ON CONFLICT (external_id) DO NOTHING`
      );
    } catch {
      // Si expenses aún no existe o tiene esquema distinto, seguimos con lo que haya en supplier_invoices
    }
    return;
  }

  // Modo SQLite local: persistir fudo_expenses faltantes como filas reales en supplier_invoices
  try {
    const fudoRows = queryAll<Record<string, unknown>>(
      `SELECT external_id, fecha, proveedor, proveedor_key, categoria, descripcion, monto, medio_pago, status
       FROM fudo_expenses
       WHERE external_id IS NOT NULL AND external_id != '' AND monto > 0
       ORDER BY fecha DESC LIMIT 250`
    );
    for (const r of fudoRows) {
      const extId = String(r.external_id || "");
      if (!extId) continue;
      const fecha = String(r.fecha || today);
      const prov = String(r.proveedor || "Sin proveedor");
      const status = String(r.status || "").toLowerCase();
      const estado =
        status === "paid" || status === "pagado" ? "pagado" : "pendiente";
      executeSql(
        `INSERT OR IGNORE INTO supplier_invoices (
           external_id, fecha_emision, fecha_vencimiento, proveedor, proveedor_key,
           categoria, numero_factura, descripcion, monto, estado_pago, medio_pago,
           fecha_pago, origen, payload, actualizado_en
         ) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, 'fudo', '{}', datetime('now'))`,
        [
          extId,
          fecha,
          addDays(fecha, 7),
          prov,
          String(r.proveedor_key || normProvider(prov)),
          String(r.categoria || "Materia Prima"),
          String(r.descripcion || ""),
          round(Number(r.monto || 0), 2),
          estado,
          String(r.medio_pago || "Cta. Corriente"),
          estado === "pagado" ? fecha : "",
        ]
      );
    }
  } catch {
    // non-fatal
  }
}

/**
 * Obtiene todas las facturas y calcula el estatus de Cuentas Corrientes y planificación de pagos.
 */
export async function getInvoicesReport(options?: {
  estado?: string;
  proveedor?: string;
}) {
  const today = todayAr();
  const nextPayment = getNextPaymentDay(today);

  await ensureInvoicesHydrated();

  let rawInvoices: Array<Record<string, unknown>> = [];

  if (hasPostgresUrl()) {
    await ensurePgSchema();
    const sql = `
      SELECT id,
             external_id,
             to_char(fecha_emision, 'YYYY-MM-DD') AS fecha_emision,
             to_char(fecha_vencimiento, 'YYYY-MM-DD') AS fecha_vencimiento,
             proveedor,
             proveedor_key,
             categoria,
             numero_factura,
             descripcion,
             COALESCE(monto, 0)::float AS monto,
             estado_pago,
             medio_pago,
             to_char(fecha_pago, 'YYYY-MM-DD') AS fecha_pago,
             origen,
             payload,
             to_char(creado_en, 'YYYY-MM-DD') AS fecha_carga
      FROM supplier_invoices
      ORDER BY fecha_emision DESC, id DESC
    `;
    rawInvoices = await pgQueryAll<Record<string, unknown>>(sql);
  } else {
    rawInvoices = queryAll<Record<string, unknown>>(
      `SELECT id, external_id, fecha_emision, fecha_vencimiento,
              proveedor, proveedor_key, categoria, numero_factura, descripcion,
              monto, estado_pago, medio_pago, fecha_pago, origen, payload,
              SUBSTR(creado_en, 1, 10) AS fecha_carga
       FROM supplier_invoices
       ORDER BY fecha_emision DESC, id DESC`
    );
  }

  let totalDeuda = 0;
  let totalFacturasPendientes = 0;
  let totalPagado = 0;
  let totalFacturasPagadas = 0;
  let totalVencidas = 0;
  let totalLoteMartes = 0;
  let totalLoteViernes = 0;
  let totalMasDeUnaSemana = 0;

  const invoices: InvoiceItem[] = rawInvoices.map((inv) => {
    const monto = round(Number(inv.monto || 0));
    const emision = String(inv.fecha_emision || today);
    const baseCarga =
      inv.fecha_carga && /^\d{4}-\d{2}-\d{2}$/.test(String(inv.fecha_carga))
        ? String(inv.fecha_carga)
        : emision;
    const diasDesdeCarga = Math.max(0, diffDays(emision, today));
    const venc = String(inv.fecha_vencimiento || "") || addDays(baseCarga, 7);
    const diasParaVencer = diffDays(today, venc);
    const estado = String(inv.estado_pago || "pendiente").toLowerCase() as
      | "pendiente"
      | "pagado"
      | "anulado";
    const payloadObj = parsePayloadObject(inv.payload);

    const isVencida = estado === "pendiente" && venc < today;
    const esMasDeUnaSemana = estado === "pendiente" && diasDesdeCarga >= 7;

    let proximoDiaPago: "Martes" | "Viernes" | "Vencida" | "Al día" = "Al día";
    let fechaProximoPago = nextPayment.date;
    let prioridad: "alta" | "media" | "baja" = "baja";

    if (estado === "pendiente") {
      totalDeuda += monto;
      totalFacturasPendientes += 1;
      if (esMasDeUnaSemana) totalMasDeUnaSemana += 1;
      if (isVencida) totalVencidas += 1;

      if (isVencida) {
        proximoDiaPago = "Vencida";
        prioridad = "alta";
      } else if (esMasDeUnaSemana || venc <= nextPayment.date) {
        proximoDiaPago = nextPayment.dayName;
        prioridad = "alta";
      } else {
        const targetNext = getNextPaymentDay(venc);
        proximoDiaPago = targetNext.dayName;
        fechaProximoPago = targetNext.date;
        prioridad = "media";
      }

      if (
        proximoDiaPago === "Martes" ||
        (nextPayment.dayName === "Martes" && isVencida)
      ) {
        totalLoteMartes += monto;
      } else if (
        proximoDiaPago === "Viernes" ||
        (nextPayment.dayName === "Viernes" && isVencida)
      ) {
        totalLoteViernes += monto;
      }
    } else if (estado === "pagado") {
      totalPagado += monto;
      totalFacturasPagadas += 1;
    }

    return {
      id: inv.id as string | number,
      external_id: String(inv.external_id || inv.id),
      fecha_emision: emision,
      fecha_vencimiento: venc,
      dias_desde_carga: diasDesdeCarga,
      dias_para_vencer: diasParaVencer,
      proveedor: String(inv.proveedor || "Sin proveedor"),
      proveedor_key: String(
        inv.proveedor_key || normProvider(String(inv.proveedor || ""))
      ),
      categoria: String(inv.categoria || "Materia Prima"),
      numero_factura: String(inv.numero_factura || ""),
      descripcion: String(inv.descripcion || ""),
      monto,
      estado_pago: estado,
      medio_pago: String(inv.medio_pago || "Cta. Corriente"),
      fecha_pago: inv.fecha_pago ? String(inv.fecha_pago) : null,
      origen: String(inv.origen || "fudo"),
      caja_origen: String(payloadObj.caja_origen || ""),
      nota_pago: String(payloadObj.nota_pago || ""),
      proximo_dia_pago: proximoDiaPago,
      fecha_proximo_pago: fechaProximoPago,
      prioridad_pago: prioridad,
    };
  });

  const providerMap = new Map<string, ProviderAccountSummary>();
  for (const inv of invoices) {
    if (inv.estado_pago === "anulado") continue;
    const pk = inv.proveedor_key || inv.proveedor;
    let prov = providerMap.get(pk);
    if (!prov) {
      prov = {
        proveedor: inv.proveedor,
        proveedor_key: pk,
        total_deuda: 0,
        total_pagado: 0,
        facturas_pendientes: 0,
        facturas_pagadas: 0,
        facturas_vencidas: 0,
        proximo_vencimiento: null,
        monto_proximo_lote: 0,
        facturas: [],
      };
      providerMap.set(pk, prov);
    }
    prov.facturas.push(inv);
    if (inv.estado_pago === "pendiente") {
      prov.total_deuda += inv.monto;
      prov.facturas_pendientes += 1;
      if (inv.fecha_vencimiento < today) {
        prov.facturas_vencidas += 1;
      }
      if (
        !prov.proximo_vencimiento ||
        inv.fecha_vencimiento < prov.proximo_vencimiento
      ) {
        prov.proximo_vencimiento = inv.fecha_vencimiento;
      }
      if (inv.prioridad_pago === "alta") {
        prov.monto_proximo_lote += inv.monto;
      }
    } else if (inv.estado_pago === "pagado") {
      prov.total_pagado += inv.monto;
      prov.facturas_pagadas += 1;
    }
  }

  const cuentasCorrientes = Array.from(providerMap.values())
    .map((p) => ({
      ...p,
      total_deuda: round(p.total_deuda),
      total_pagado: round(p.total_pagado),
      monto_proximo_lote: round(p.monto_proximo_lote),
      facturas: [...p.facturas].sort((a, b) => {
        if (a.estado_pago === "pendiente" && b.estado_pago !== "pendiente")
          return -1;
        if (a.estado_pago !== "pendiente" && b.estado_pago === "pendiente")
          return 1;
        return b.fecha_emision.localeCompare(a.fecha_emision);
      }),
    }))
    .sort((a, b) => b.total_deuda - a.total_deuda);

  let filteredInvoices = invoices.filter((i) => i.estado_pago !== "anulado");
  if (options?.estado && options.estado !== "todos") {
    filteredInvoices = filteredInvoices.filter(
      (i) => i.estado_pago === options.estado
    );
  }
  if (options?.proveedor && options.proveedor !== "todos") {
    filteredInvoices = filteredInvoices.filter(
      (i) => i.proveedor_key === options.proveedor
    );
  }

  const facturasProximoLote = invoices
    .filter(
      (i) =>
        i.estado_pago === "pendiente" &&
        (i.prioridad_pago === "alta" || i.dias_desde_carga >= 7)
    )
    .sort((a, b) => a.fecha_vencimiento.localeCompare(b.fecha_vencimiento));

  const facturasPagadas = invoices
    .filter((i) => i.estado_pago === "pagado")
    .sort((a, b) => {
      const da = a.fecha_pago || a.fecha_emision;
      const db = b.fecha_pago || b.fecha_emision;
      return db.localeCompare(da);
    });

  return {
    default_due_date: defaultInvoiceDueDate(today),
    kpis: {
      total_deuda: round(totalDeuda),
      total_facturas_pendientes: totalFacturasPendientes,
      total_pagado: round(totalPagado),
      total_facturas_pagadas: totalFacturasPagadas,
      total_vencidas: totalVencidas,
      total_mas_de_una_semana: totalMasDeUnaSemana,
      proximo_corte: nextPayment,
      monto_proximo_corte: round(
        nextPayment.dayName === "Martes" ? totalLoteMartes : totalLoteViernes
      ),
      total_martes: round(totalLoteMartes),
      total_viernes: round(totalLoteViernes),
    },
    proximo_corte: nextPayment,
    lote_sugerido: facturasProximoLote,
    pagadas: facturasPagadas,
    cuentas_corrientes: cuentasCorrientes,
    facturas: filteredInvoices,
  };
}

/**
 * Crea una nueva factura (manual o desde escaneo por foto) con recordatorio de vencimiento
 * por defecto a 7 días después de la fecha de carga, pero 100% editable por el usuario.
 */
export async function createInvoice(input: Record<string, unknown>) {
  const today = todayAr();
  const fechaEmision = parseDate(input.fecha_emision || input.fecha) || today;
  const fechaVencimiento =
    parseDate(input.fecha_vencimiento) || defaultInvoiceDueDate(today);
  const proveedor = norm(input.proveedor) || "Proveedor a confirmar";
  const proveedorKey = normProvider(proveedor);
  const categoria = norm(input.categoria) || "Materia Prima / Insumos";
  const numeroFactura = norm(input.numero_factura || input.comprobante);
  const descripcion = norm(input.descripcion);
  const monto = round(parseNumber(input.monto), 2);
  const estadoPago = (
    norm(input.estado_pago).toLowerCase() === "pagado" ? "pagado" : "pendiente"
  ) as "pendiente" | "pagado";
  const medioPago = norm(input.medio_pago) || "Cta. Corriente";
  const origen = norm(input.origen) || "foto_app";

  if (monto <= 0) {
    return { ok: false, error: "El monto de la factura debe ser mayor a $0." };
  }

  const extId = `inv-${Date.now()}-${crypto
    .createHash("sha1")
    .update(`${fechaEmision}|${proveedorKey}|${numeroFactura}|${monto}`)
    .digest("hex")
    .slice(0, 8)}`;

  const payloadJson = JSON.stringify({
    loaded_at: today,
    due_days: diffDays(today, fechaVencimiento),
  });

  let pgId: number | string | null = null;
  if (hasPostgresUrl()) {
    await ensurePgSchema();
    const row = await pgQueryOne<{ id: number }>(
      `INSERT INTO supplier_invoices (
         external_id, fecha_emision, fecha_vencimiento, proveedor, proveedor_key,
         categoria, numero_factura, descripcion, monto, estado_pago, medio_pago,
         fecha_pago, origen, payload, actualizado_en
       ) VALUES ($1::text, $2::date, $3::date, $4::text, $5::text, $6::text, $7::text, $8::text, $9::numeric, $10::text, $11::text, $12::date, $13::text, $14::jsonb, now())
       ON CONFLICT (external_id) DO UPDATE
         SET fecha_vencimiento = EXCLUDED.fecha_vencimiento,
             monto = EXCLUDED.monto,
             numero_factura = EXCLUDED.numero_factura,
             descripcion = EXCLUDED.descripcion,
             estado_pago = EXCLUDED.estado_pago,
             actualizado_en = now()
       RETURNING id`,
      [
        extId,
        fechaEmision,
        fechaVencimiento,
        proveedor,
        proveedorKey,
        categoria,
        numeroFactura,
        descripcion,
        monto,
        estadoPago,
        medioPago,
        estadoPago === "pagado" ? today : null,
        origen,
        payloadJson,
      ]
    );
    pgId = row?.id || null;
  }

  let localId: number | bigint = 0;
  try {
    const localRes = executeSql(
      `INSERT INTO supplier_invoices (
         external_id, fecha_emision, fecha_vencimiento, proveedor, proveedor_key,
         categoria, numero_factura, descripcion, monto, estado_pago, medio_pago,
         fecha_pago, origen, payload, actualizado_en
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
      [
        extId,
        fechaEmision,
        fechaVencimiento,
        proveedor,
        proveedorKey,
        categoria,
        numeroFactura,
        descripcion,
        monto,
        estadoPago,
        medioPago,
        estadoPago === "pagado" ? today : "",
        origen,
        payloadJson,
      ]
    );
    localId = localRes.lastInsertRowid || 0;

    executeSql(
      `INSERT INTO expenses (
         hash, fecha, mes, mes_key, categoria, categoria_key,
         proveedor, proveedor_key, descripcion, cantidad, monto, medio_pago, comprobante, fuente
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      [
        extId,
        fechaEmision,
        fechaEmision.slice(0, 7),
        fechaEmision.slice(0, 7),
        categoria,
        normKey(categoria),
        proveedor,
        proveedorKey,
        descripcion || `Factura ${numeroFactura}`,
        monto,
        medioPago,
        numeroFactura,
        `invoice:${extId}`,
      ]
    );
  } catch {
    // En Render con Neon, SQLite es caché secundaria
  }

  await markDatabaseUpdated("invoice_create");

  return {
    ok: true,
    id: pgId || localId || extId,
    external_id: extId,
    fecha_emision: fechaEmision,
    fecha_vencimiento: fechaVencimiento,
  };
}

/**
 * Registra el pago (con medio/caja, fecha, nota y opcional imputación en Gastos Externos),
 * edición de recordatorio de vencimiento o actualización de campos de una factura.
 */
export async function updateInvoiceStatus(
  invoiceId: string | number,
  estado?: "pendiente" | "pagado" | "anulado",
  fechaPago?: string,
  extra?: UpdateInvoiceExtra
) {
  const today = todayAr();
  const idText = String(invoiceId ?? "").trim();
  if (!idText) {
    return { ok: false, error: "Identificador de factura vacío." };
  }

  const nextVenc = extra?.fecha_vencimiento
    ? parseDate(extra.fecha_vencimiento)
    : undefined;
  const nextEmision = extra?.fecha_emision
    ? parseDate(extra.fecha_emision)
    : undefined;
  const nextProv =
    extra?.proveedor !== undefined && norm(extra.proveedor)
      ? norm(extra.proveedor)
      : undefined;
  const nextNum =
    extra?.numero_factura !== undefined
      ? norm(extra.numero_factura)
      : undefined;
  const nextDesc =
    extra?.descripcion !== undefined ? norm(extra.descripcion) : undefined;
  const nextCat =
    extra?.categoria !== undefined && norm(extra.categoria)
      ? norm(extra.categoria)
      : undefined;
  const nextMonto =
    extra?.monto !== undefined && parseNumber(extra.monto) > 0
      ? round(parseNumber(extra.monto), 2)
      : undefined;
  const nextMedio =
    extra?.medio_pago !== undefined && norm(extra.medio_pago)
      ? norm(extra.medio_pago)
      : undefined;
  const nextCajaOrigen =
    extra?.caja_origen !== undefined ? norm(extra.caja_origen) : undefined;
  const nextNotaPago =
    extra?.nota_pago !== undefined ? norm(extra.nota_pago) : undefined;

  const resolvedPayDate =
    estado === "pagado" ? parseDate(fechaPago) || today : null;

  const payloadPatch: Record<string, unknown> = {};
  if (nextCajaOrigen !== undefined) payloadPatch.caja_origen = nextCajaOrigen;
  if (nextNotaPago !== undefined) payloadPatch.nota_pago = nextNotaPago;
  if (estado === "pagado") {
    payloadPatch.paid_at = resolvedPayDate;
    if (nextMedio) payloadPatch.paid_method = nextMedio;
  }

  let matchedRow: {
    id: string | number;
    external_id: string;
    proveedor: string;
    numero_factura: string;
    monto: number;
    origen: string;
    payload: Record<string, unknown>;
  } | null = null;

  if (hasPostgresUrl()) {
    await ensurePgSchema();

    const sets: string[] = ["actualizado_en = now()"];
    const values: unknown[] = [];
    const pushParam = (val: unknown, cast = "text") => {
      values.push(val);
      return `$${values.length}::${cast}`;
    };

    if (estado) {
      sets.push(`estado_pago = ${pushParam(estado, "text")}`);
      if (estado === "pagado") {
        sets.push(`fecha_pago = ${pushParam(resolvedPayDate, "date")}`);
      } else if (estado === "pendiente") {
        sets.push(`fecha_pago = NULL`);
      }
    }
    if (nextVenc) {
      sets.push(`fecha_vencimiento = ${pushParam(nextVenc, "date")}`);
    }
    if (nextEmision) {
      sets.push(`fecha_emision = ${pushParam(nextEmision, "date")}`);
    }
    if (nextProv) {
      sets.push(`proveedor = ${pushParam(nextProv, "text")}`);
      sets.push(`proveedor_key = ${pushParam(normProvider(nextProv), "text")}`);
    }
    if (nextNum !== undefined) {
      sets.push(`numero_factura = ${pushParam(nextNum, "text")}`);
    }
    if (nextDesc !== undefined) {
      sets.push(`descripcion = ${pushParam(nextDesc, "text")}`);
    }
    if (nextCat) {
      sets.push(`categoria = ${pushParam(nextCat, "text")}`);
    }
    if (nextMonto !== undefined) {
      sets.push(`monto = ${pushParam(nextMonto, "numeric")}`);
    }
    if (nextMedio) {
      sets.push(`medio_pago = ${pushParam(nextMedio, "text")}`);
    }
    if (Object.keys(payloadPatch).length > 0) {
      sets.push(
        `payload = COALESCE(payload, '{}'::jsonb) || ${pushParam(
          JSON.stringify(payloadPatch),
          "jsonb"
        )}`
      );
    }

    const whereParam = pushParam(idText, "text");
    const updated = await pgQueryOne<Record<string, unknown>>(
      `UPDATE supplier_invoices
       SET ${sets.join(", ")}
       WHERE id::text = ${whereParam} OR external_id = ${whereParam}
       RETURNING id, external_id, proveedor, numero_factura, COALESCE(monto, 0)::float AS monto, origen, payload`,
      values
    );

    if (!updated) {
      return {
        ok: false,
        error: `No se encontró la factura (${idText}) en la base de datos.`,
      };
    }

    matchedRow = {
      id: updated.id as string | number,
      external_id: String(updated.external_id || updated.id),
      proveedor: String(updated.proveedor || ""),
      numero_factura: String(updated.numero_factura || ""),
      monto: Number(updated.monto || 0),
      origen: String(updated.origen || ""),
      payload: parsePayloadObject(updated.payload),
    };
  }

  // Sincronizar también en SQLite local (fuente principal si no hay Neon, o caché local)
  try {
    const existingLocal = queryOne<Record<string, unknown>>(
      `SELECT id, external_id, proveedor, numero_factura, monto, origen, payload
       FROM supplier_invoices
       WHERE CAST(id AS TEXT) = ? OR external_id = ?`,
      [idText, idText]
    );

    if (existingLocal) {
      const mergedPayload = {
        ...parsePayloadObject(existingLocal.payload),
        ...payloadPatch,
      };
      const sets: string[] = ["actualizado_en = datetime('now')"];
      const params: unknown[] = [];

      if (estado) {
        sets.push("estado_pago = ?");
        params.push(estado);
        if (estado === "pagado") {
          sets.push("fecha_pago = ?");
          params.push(resolvedPayDate || today);
        } else if (estado === "pendiente") {
          sets.push("fecha_pago = ''");
        }
      }
      if (nextVenc) {
        sets.push("fecha_vencimiento = ?");
        params.push(nextVenc);
      }
      if (nextEmision) {
        sets.push("fecha_emision = ?");
        params.push(nextEmision);
      }
      if (nextProv) {
        sets.push("proveedor = ?", "proveedor_key = ?");
        params.push(nextProv, normProvider(nextProv));
      }
      if (nextNum !== undefined) {
        sets.push("numero_factura = ?");
        params.push(nextNum);
      }
      if (nextDesc !== undefined) {
        sets.push("descripcion = ?");
        params.push(nextDesc);
      }
      if (nextCat) {
        sets.push("categoria = ?");
        params.push(nextCat);
      }
      if (nextMonto !== undefined) {
        sets.push("monto = ?");
        params.push(nextMonto);
      }
      if (nextMedio) {
        sets.push("medio_pago = ?");
        params.push(nextMedio);
      }
      if (Object.keys(payloadPatch).length > 0) {
        sets.push("payload = ?");
        params.push(JSON.stringify(mergedPayload));
      }

      params.push(idText, idText);
      executeSql(
        `UPDATE supplier_invoices SET ${sets.join(", ")} WHERE CAST(id AS TEXT) = ? OR external_id = ?`,
        params
      );

      if (!matchedRow) {
        matchedRow = {
          id: existingLocal.id as string | number,
          external_id: String(existingLocal.external_id || existingLocal.id),
          proveedor: nextProv || String(existingLocal.proveedor || ""),
          numero_factura:
            nextNum !== undefined
              ? nextNum
              : String(existingLocal.numero_factura || ""),
          monto: nextMonto ?? Number(existingLocal.monto || 0),
          origen: String(existingLocal.origen || ""),
          payload: mergedPayload,
        };
      }
    } else if (!hasPostgresUrl()) {
      return {
        ok: false,
        error: `No se encontró la factura (${idText}) en la base local.`,
      };
    }
  } catch (err) {
    if (!hasPostgresUrl()) {
      return { ok: false, error: (err as Error).message };
    }
  }

  // Si el usuario eligió imputar el retiro en Gastos / Cajas (Caja Principal o Caja Grande)
  let cashEntryId: number | null = null;
  if (
    estado === "pagado" &&
    extra?.registrar_en_caja &&
    matchedRow &&
    matchedRow.monto > 0 &&
    !matchedRow.payload.cash_expense_recorded
  ) {
    const cajaLabel =
      nextCajaOrigen === "caja_grande"
        ? "Caja Grande"
        : nextCajaOrigen === "caja_principal"
          ? "Caja Principal"
          : nextMedio || "Pago Proveedor";
    const descParts = [
      `Pago factura`,
      matchedRow.numero_factura ? `#${matchedRow.numero_factura}` : "",
      nextNotaPago || "",
    ].filter(Boolean);

    try {
      const extRes = await externalAdd({
        fecha: resolvedPayDate || today,
        categoria: cajaLabel,
        proveedor: matchedRow.proveedor,
        descripcion: descParts.join(" · "),
        monto: matchedRow.monto,
        es_fijo: false,
      });
      if (extRes.ok && extRes.id) {
        cashEntryId = extRes.id;
        const flagJson = JSON.stringify({
          cash_expense_recorded: true,
          cash_expense_id: extRes.id,
        });
        if (hasPostgresUrl()) {
          await pgExecute(
            `UPDATE supplier_invoices
             SET payload = COALESCE(payload, '{}'::jsonb) || $1::jsonb
             WHERE id::text = $2::text OR external_id = $2::text`,
            [flagJson, idText]
          );
        }
        try {
          const merged = {
            ...matchedRow.payload,
            cash_expense_recorded: true,
            cash_expense_id: extRes.id,
          };
          executeSql(
            `UPDATE supplier_invoices SET payload = ? WHERE CAST(id AS TEXT) = ? OR external_id = ?`,
            [JSON.stringify(merged), idText, idText]
          );
        } catch {
          // ignore local cache error
        }
      }
    } catch {
      // No bloquear el pago de la factura si fallara el registro secundario de caja
    }
  }

  await markDatabaseUpdated("invoice_update");

  return {
    ok: true,
    invoice_id: matchedRow?.id ?? invoiceId,
    external_id: matchedRow?.external_id ?? idText,
    estado: estado || "actualizado",
    fecha_pago: resolvedPayDate,
    fecha_vencimiento: nextVenc,
    medio_pago: nextMedio,
    cash_expense_id: cashEntryId,
  };
}

/**
 * Actualiza múltiples facturas en lote (por ejemplo, pagar lote Martes/Viernes o todas las de un proveedor).
 */
export async function updateInvoicesBatch(
  invoiceIds: Array<string | number>,
  estado: "pendiente" | "pagado" | "anulado",
  fechaPago?: string,
  extra?: UpdateInvoiceExtra
) {
  const uniqueIds = Array.from(
    new Set(invoiceIds.map((id) => String(id).trim()).filter(Boolean))
  );
  if (uniqueIds.length === 0) {
    return {
      ok: false,
      error: "Seleccioná al menos una factura para actualizar.",
      updated_count: 0,
      failed_ids: [] as string[],
    };
  }

  let updatedCount = 0;
  const failedIds: string[] = [];
  const errors: string[] = [];

  for (const id of uniqueIds) {
    const res = await updateInvoiceStatus(id, estado, fechaPago, extra);
    if (res.ok) {
      updatedCount += 1;
    } else {
      failedIds.push(id);
      if (res.error) errors.push(res.error);
    }
  }

  return {
    ok: updatedCount > 0 && failedIds.length === 0,
    partial: updatedCount > 0 && failedIds.length > 0,
    updated_count: updatedCount,
    failed_ids: failedIds,
    error: errors[0],
  };
}

/**
 * Elimina una factura de supplier_invoices (Neon + SQLite local).
 */
export async function deleteInvoice(invoiceId: string | number) {
  const idText = String(invoiceId ?? "").trim();
  if (!idText) {
    return { ok: false, error: "Identificador de factura vacío." };
  }

  let deletedPg = 0;
  let extId = idText;

  if (hasPostgresUrl()) {
    await ensurePgSchema();
    const row = await pgQueryOne<{ id: number; external_id: string }>(
      `DELETE FROM supplier_invoices
       WHERE id::text = $1::text OR external_id = $1::text
       RETURNING id, external_id`,
      [idText]
    );
    if (row) {
      deletedPg = 1;
      if (row.external_id) extId = String(row.external_id);
    }
  }

  let deletedLocal = 0;
  try {
    const existing = queryOne<{ external_id: string }>(
      `SELECT external_id FROM supplier_invoices WHERE CAST(id AS TEXT) = ? OR external_id = ?`,
      [idText, idText]
    );
    if (existing?.external_id) extId = String(existing.external_id);

    const res = executeSql(
      `DELETE FROM supplier_invoices WHERE CAST(id AS TEXT) = ? OR external_id = ?`,
      [idText, idText]
    );
    deletedLocal = Number(res.changes || 0);

    if (extId) {
      executeSql(`DELETE FROM expenses WHERE fuente = ? OR hash = ?`, [
        `invoice:${extId}`,
        extId,
      ]);
    }
  } catch {
    // ignore in cloud mode
  }

  if (hasPostgresUrl() && deletedPg === 0) {
    return {
      ok: false,
      error: `No se encontró la factura (${idText}) para eliminar.`,
    };
  }
  if (!hasPostgresUrl() && deletedLocal === 0) {
    return {
      ok: false,
      error: `No se encontró la factura (${idText}) para eliminar.`,
    };
  }

  await markDatabaseUpdated("invoice_delete");

  return { ok: true, deleted_id: idText };
}
