/**
 * Parser, categorizador y persistencia para la planilla "BALANCE MENSUAL".
 *
 * Estructura estándar (3 bloques por hoja mensual):
 * 1. Izquierda (Cols A..K aprox.): FECHA | Empleado 1 | Empleado 2 | ... -> Fila final "TOTAL" con sueldos por empleado.
 * 2. Centro (Cols M..N aprox.):
 *    - Bloque "GASTOS FIJOS" -> fila "TOTAL" (separados por categoría y diferenciando sueldos de fijos operativos)
 *    - Bloque "GASTOS EXTRAS" -> fila "Total" (separados por categoría)
 * 3. Derecha (Cols P..Q aprox.):
 *    - Bloque "Movimientos | Aclaracion" (detalle / aclaraciones)
 *    - Bloque "Movimientos | Monto" -> fila "Total" (ej. quincenas / pagos puntuales detallados)
 */

import { loadConfig, saveConfig, sheetIdFromUrl } from "@/lib/config";
import { parseCsv } from "@/lib/sheets/sync";
import { contableTabNameForMonth } from "@/lib/sheets/contable";
import { executeSql, queryAll, queryOne } from "@/lib/db/local-db";
import {
  ensurePgSchema,
  hasPostgresUrl,
  pgExecute,
  pgQueryAll,
  pgQueryOne,
} from "@/lib/db/pg-db";
import { norm, normKey, round, safeDiv } from "@/lib/format";
import { todayArgIso } from "@/lib/dates";
import { markDatabaseUpdated } from "@/lib/cache";

export interface BalanceEmpleadoSueldo {
  empleado: string;
  total: number;
  adelantos_count: number;
  adelantos: Array<{ fecha: string; monto: number }>;
}

export interface BalanceGastoItem {
  concepto: string;
  monto: number;
  categoria: string;
  es_sueldo: boolean;
  fila_origen: number;
}

export interface BalanceCategoriaGroup {
  categoria: string;
  total: number;
  pct: number;
  es_sueldo?: boolean;
  items: BalanceGastoItem[];
}

export interface BalanceMovimientoDetalle {
  movimiento: string;
  aclaracion?: string;
  monto?: number;
  fila_origen: number;
}

export interface BalanceMensualReport {
  mes_key: string;
  hoja_nombre: string;
  sheet_url: string;
  actualizado_en: string;
  sueldos: {
    total: number;
    empleados: BalanceEmpleadoSueldo[];
  };
  gastos_fijos: {
    total_planilla: number;
    total_calculado: number;
    total_operativos_sin_sueldos: number;
    total_sueldos_en_fijos: number;
    items: BalanceGastoItem[];
    por_categoria: BalanceCategoriaGroup[];
  };
  gastos_extras: {
    total_planilla: number;
    total_calculado: number;
    items: BalanceGastoItem[];
    por_categoria: BalanceCategoriaGroup[];
  };
  movimientos_detallados: {
    total_monto: number;
    aclaraciones: BalanceMovimientoDetalle[];
    con_monto: BalanceMovimientoDetalle[];
  };
  resumen: {
    total_sueldos_planilla: number;
    total_fijos_operativos: number;
    total_fijos_con_sueldos: number;
    total_extras: number;
    total_movimientos: number;
    total_general_sin_duplicar: number;
  };
}

/**
 * Parsea celdas monetarias de Google Sheets (soporta formato en-US `$2,258,153.52` / `$737,149`
 * y formato es-AR `$ 2.258.153,52` / `$ 737.149`).
 * Devuelve `null` para celdas de texto no monetarias como `"5hs"`, `"5.5hs"`, `"OFF"`, `"feriados"`.
 */
export function parseBalanceCurrency(raw: unknown): number | null {
  const original = norm(raw);
  if (!original) return null;

  // Ignorar horas trabajadas, francos y notas de texto
  if (/[a-zA-Z]/.test(original.replace(/ARS|USD|U\$S/gi, ""))) {
    return null;
  }

  let s = original
    .replace(/\u2212/g, "-")
    .replace(/ARS|USD|U\$S/gi, "")
    .replace(/\$/g, "")
    .replace(/[\s\u00a0]/g, "");

  let neg = false;
  if (s.startsWith("(") && s.endsWith(")")) {
    neg = true;
    s = s.slice(1, -1);
  }
  if (s.startsWith("-")) {
    neg = true;
    s = s.slice(1);
  }

  s = s.replace(/[^0-9.,]/g, "");
  if (!s) return null;

  const hasComma = s.includes(",");
  const hasDot = s.includes(".");

  if (hasComma && hasDot) {
    if (s.lastIndexOf(",") > s.lastIndexOf(".")) {
      // Formato es-AR: 2.258.153,52
      s = s.replace(/\./g, "").replace(",", ".");
    } else {
      // Formato en-US: 2,258,153.52
      s = s.replace(/,/g, "");
    }
  } else if (hasComma) {
    const parts = s.split(",");
    if (parts.length > 2) {
      // 1,020,468 -> miles con coma
      s = s.replace(/,/g, "");
    } else if (parts[1].length === 3 && parts[0].length >= 1 && !s.startsWith("0,")) {
      // 737,149 o 56,000 o 5,600 -> miles con coma (formato Google Sheets US)
      s = s.replace(/,/g, "");
    } else {
      // 150,50 -> decimal con coma
      s = s.replace(",", ".");
    }
  } else if (hasDot) {
    const parts = s.split(".");
    if (
      parts.length > 2 ||
      (parts.length === 2 &&
        parts[1].length === 3 &&
        parts[0].length >= 1 &&
        !s.startsWith("0."))
    ) {
      s = s.replace(/\./g, "");
    }
  }

  const val = Number.parseFloat(s);
  if (!Number.isFinite(val)) return null;
  return round(neg ? -val : val, 2);
}

export function classifyGastoFijo(concepto: string): {
  categoria: string;
  es_sueldo: boolean;
} {
  const k = normKey(concepto);
  if (
    /\b(alquiler|expensa|inmobiliaria|local|locacion)\b/.test(k) &&
    !k.includes("tarjeta")
  ) {
    return { categoria: "Alquiler e Inmueble", es_sueldo: false };
  }
  if (
    /\b(edea|luz|energia|electricidad|osse|agua|camuzzi|gas|mgp|municipal|abl|tasa)\b/.test(
      k
    )
  ) {
    return { categoria: "Servicios Públicos", es_sueldo: false };
  }
  if (
    /\b(sueldo|sueldos|uthgra|sindicato|aguinaldo|sac|leandro|ulises|jornal|quincena|personal)\b/.test(
      k
    )
  ) {
    return { categoria: "Sueldos y Sindicato", es_sueldo: true };
  }
  if (
    /\b(afip|arca|vep|iibb|ingresos brutos|iva|impuesto|monotributo|cargas sociales|aportes|contribucion|arba)\b/.test(
      k
    )
  ) {
    return { categoria: "Impuestos y Cargas Fiscales", es_sueldo: false };
  }
  if (
    /\b(tarjeta|contador|estudio|dolar|dolares|prest|marc|banco|comision|seguro|bancario|credito)\b/.test(
      k
    )
  ) {
    return { categoria: "Financieros y Administración", es_sueldo: false };
  }
  return { categoria: "Otros Gastos Fijos", es_sueldo: false };
}

export function classifyGastoExtra(concepto: string): string {
  const k = normKey(concepto);
  if (/\b(indumentaria|uniforme|ropa|remera|delantal|gorra|calzado)\b/.test(k)) {
    return "Personal e Indumentaria";
  }
  if (
    /\b(cocina|equipamiento|bazar|utensilio|maquinaria|freezer|heladera|horno|vajilla)\b/.test(
      k
    )
  ) {
    return "Cocina y Equipamiento";
  }
  if (
    /\b(sticker|googleads|google ads|meta ads|ads|cm|community|marketing|publicidad|redes|diseno|folleto|cartel|tincho|branding)\b/.test(
      k
    )
  ) {
    return "Marketing y Publicidad";
  }
  if (
    /\b(fudo|sistema|disney|movistar|internet|wifi|fibertel|personal|claro|telecom|spotify|netflix|software|hosting|suscripcion|app)\b/.test(
      k
    )
  ) {
    return "Software y Suscripciones";
  }
  if (
    /\b(ciageser|green control|fumigacion|plagas|medinilla|residuos|limpieza|higiene|grasa|sanitario|bromatologia)\b/.test(
      k
    )
  ) {
    return "Higiene y Servicios Técnicos";
  }
  if (/\b(delivery|cdi|flete|envio|cadeteria|moto|logistica|reparto)\b/.test(k)) {
    return "Logística y Delivery";
  }
  if (
    /\b(deck|obra|pintura|plomero|electricista|albanil|arreglo|reparacion|mantenimiento|ferreteria|carpinteria|vidrio)\b/.test(
      k
    )
  ) {
    return "Mantenimiento y Obra";
  }
  return "Otros Gastos Extras";
}

function groupByCategoria(items: BalanceGastoItem[]): BalanceCategoriaGroup[] {
  const totalAll = items.reduce((s, i) => s + i.monto, 0);
  const map = new Map<string, BalanceCategoriaGroup>();

  for (const it of items) {
    const cur = map.get(it.categoria);
    if (cur) {
      cur.total = round(cur.total + it.monto, 2);
      cur.items.push(it);
      if (it.es_sueldo) cur.es_sueldo = true;
    } else {
      map.set(it.categoria, {
        categoria: it.categoria,
        total: round(it.monto, 2),
        pct: 0,
        es_sueldo: it.es_sueldo,
        items: [it],
      });
    }
  }

  return Array.from(map.values())
    .map((g) => ({
      ...g,
      pct: round(safeDiv(g.total, totalAll), 4),
      items: g.items.sort((a, b) => b.monto - a.monto),
    }))
    .sort((a, b) => b.total - a.total);
}

/**
 * Parsea la matriz completa de una hoja de BALANCE MENSUAL (3 bloques horizontales).
 */
export function parseBalanceMensualGrid(
  rows: string[][],
  meta: { mesKey: string; hojaNombre?: string; sheetUrl?: string }
): BalanceMensualReport {
  const cell = (r: number, c: number): string =>
    norm(rows[r]?.[c] ?? "");

  // 1. Detectar posiciones de cabeceras clave dinámicamente
  let fechaRow = -1;
  let fechaCol = -1;
  let fijosRow = -1;
  let fijosCol = -1;
  let extrasRow = -1;
  let extrasCol = -1;
  const movHeaders: Array<{ r: number; c: number; secondColLabel: string }> = [];

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r] || [];
    for (let c = 0; c < row.length; c++) {
      const k = normKey(row[c]);
      if (!k) continue;
      if (fechaRow === -1 && k === "fecha" && r <= 5) {
        fechaRow = r;
        fechaCol = c;
      } else if (fijosRow === -1 && k === "gastos fijos") {
        fijosRow = r;
        fijosCol = c;
      } else if (extrasRow === -1 && k === "gastos extras") {
        extrasRow = r;
        extrasCol = c;
      } else if (k === "movimientos") {
        const rightLabel = normKey(row[c + 1]);
        if (
          rightLabel === "aclaracion" ||
          rightLabel === "aclaraciones" ||
          rightLabel === "monto" ||
          rightLabel === "importe" ||
          rightLabel === "detalle"
        ) {
          movHeaders.push({ r, c, secondColLabel: rightLabel });
        }
      }
    }
  }

  // 2. Bloque Sueldos por empleado (fila FECHA -> fila TOTAL)
  const empleados: BalanceEmpleadoSueldo[] = [];
  if (fechaRow >= 0 && fechaCol >= 0) {
    const maxEmpCol = fijosCol > fechaCol ? fijosCol - 1 : (rows[fechaRow]?.length || 12) - 1;
    const empCols: Array<{ col: number; name: string }> = [];
    for (let c = fechaCol + 1; c <= maxEmpCol; c++) {
      const name = cell(fechaRow, c);
      if (name && normKey(name) !== "total") {
        empCols.push({ col: c, name });
      }
    }

    // Buscar la fila TOTAL debajo de FECHA
    let totalRow = -1;
    for (let r = fechaRow + 1; r < rows.length; r++) {
      if (normKey(cell(r, fechaCol)) === "total") {
        totalRow = r;
        break;
      }
    }
    const endDataRow = totalRow >= 0 ? totalRow : rows.length;

    for (const emp of empCols) {
      const adelantos: Array<{ fecha: string; monto: number }> = [];
      let sumAdelantos = 0;
      for (let r = fechaRow + 1; r < endDataRow; r++) {
        const fechaVal = cell(r, fechaCol);
        const amount = parseBalanceCurrency(rows[r]?.[emp.col]);
        if (amount !== null && amount > 0) {
          sumAdelantos += amount;
          adelantos.push({ fecha: fechaVal, monto: amount });
        }
      }

      const rowTotalVal =
        totalRow >= 0 ? parseBalanceCurrency(rows[totalRow]?.[emp.col]) : null;
      const finalTotal =
        rowTotalVal !== null && rowTotalVal > 0
          ? rowTotalVal
          : round(sumAdelantos, 2);

      empleados.push({
        empleado: emp.name,
        total: round(finalTotal, 2),
        adelantos_count: adelantos.length,
        adelantos,
      });
    }
  }
  empleados.sort((a, b) => b.total - a.total);
  const totalSueldosEmpleados = round(
    empleados.reduce((s, e) => s + e.total, 0),
    2
  );

  // 3. Bloque GASTOS FIJOS (separados por categoría)
  const fijosItems: BalanceGastoItem[] = [];
  let fijosTotalPlanilla = 0;
  if (fijosRow >= 0 && fijosCol >= 0) {
    const valCol = fijosCol + 1;
    const limitRow = extrasRow > fijosRow ? extrasRow : rows.length;
    for (let r = fijosRow + 1; r < limitRow; r++) {
      const concepto = cell(r, fijosCol);
      const key = normKey(concepto);
      if (!concepto) continue;
      if (key === "total" || key === "total gastos fijos") {
        const t = parseBalanceCurrency(rows[r]?.[valCol]);
        if (t !== null) fijosTotalPlanilla = t;
        break;
      }
      const monto = parseBalanceCurrency(rows[r]?.[valCol]);
      if (monto === null || monto === 0) continue;
      const { categoria, es_sueldo } = classifyGastoFijo(concepto);
      fijosItems.push({
        concepto,
        monto,
        categoria,
        es_sueldo,
        fila_origen: r + 1,
      });
    }
  }

  const fijosTotalCalculado = round(
    fijosItems.reduce((s, i) => s + i.monto, 0),
    2
  );
  const fijosSueldosTotal = round(
    fijosItems.filter((i) => i.es_sueldo).reduce((s, i) => s + i.monto, 0),
    2
  );
  const fijosOperativosSinSueldos = round(
    fijosItems.filter((i) => !i.es_sueldo).reduce((s, i) => s + i.monto, 0),
    2
  );

  // 4. Bloque GASTOS EXTRAS (separados por categoría)
  const extrasItems: BalanceGastoItem[] = [];
  let extrasTotalPlanilla = 0;
  if (extrasRow >= 0 && extrasCol >= 0) {
    const valCol = extrasCol + 1;
    for (let r = extrasRow + 1; r < rows.length; r++) {
      const concepto = cell(r, extrasCol);
      const key = normKey(concepto);
      if (!concepto) continue;
      if (key === "total" || key === "total gastos extras") {
        const t = parseBalanceCurrency(rows[r]?.[valCol]);
        if (t !== null) extrasTotalPlanilla = t;
        break;
      }
      const monto = parseBalanceCurrency(rows[r]?.[valCol]);
      if (monto === null || monto === 0) continue;
      extrasItems.push({
        concepto,
        monto,
        categoria: classifyGastoExtra(concepto),
        es_sueldo: false,
        fila_origen: r + 1,
      });
    }
  }
  const extrasTotalCalculado = round(
    extrasItems.reduce((s, i) => s + i.monto, 0),
    2
  );

  // 5. Bloque MOVIMIENTOS DETALLADOS (Aclaraciones + Montos)
  const aclaraciones: BalanceMovimientoDetalle[] = [];
  const conMonto: BalanceMovimientoDetalle[] = [];
  let movTotalPlanilla = 0;

  for (let i = 0; i < movHeaders.length; i++) {
    const mh = movHeaders[i];
    const nextHeaderRow =
      movHeaders[i + 1] && movHeaders[i + 1].c === mh.c
        ? movHeaders[i + 1].r
        : rows.length;

    const isMontoTable =
      mh.secondColLabel === "monto" || mh.secondColLabel === "importe";

    for (let r = mh.r + 1; r < nextHeaderRow; r++) {
      const label = cell(r, mh.c);
      const secondRaw = cell(r, mh.c + 1);
      if (!label && !secondRaw) continue;
      const kLabel = normKey(label);
      if (kLabel === "total") {
        if (isMontoTable) {
          const t = parseBalanceCurrency(secondRaw);
          if (t !== null) movTotalPlanilla = t;
        }
        break;
      }

      if (isMontoTable) {
        const monto = parseBalanceCurrency(secondRaw);
        if (label || (monto !== null && monto > 0)) {
          conMonto.push({
            movimiento: label || "Movimiento",
            monto: monto ?? 0,
            fila_origen: r + 1,
          });
        }
      } else {
        if (label || secondRaw) {
          aclaraciones.push({
            movimiento: label || "Nota",
            aclaracion: secondRaw,
            fila_origen: r + 1,
          });
        }
      }
    }
  }

  const movTotalCalculado = round(
    conMonto.reduce((s, m) => s + Number(m.monto || 0), 0),
    2
  );
  const movTotalFinal =
    movTotalPlanilla > 0 ? movTotalPlanilla : movTotalCalculado;

  const fijosFinal =
    fijosTotalPlanilla > 0 ? fijosTotalPlanilla : fijosTotalCalculado;
  const extrasFinal =
    extrasTotalPlanilla > 0 ? extrasTotalPlanilla : extrasTotalCalculado;

  // Para evitar doble conteo: si Gastos Fijos ya incluye SUELDOS EMPLEADOS / LEANDRO / ULISES,
  // el total general sin duplicar suma Fijos Operativos + max(Sueldos Fila Total, Sueldos en Fijos) + Extras
  const sueldosEfectivos = Math.max(totalSueldosEmpleados, fijosSueldosTotal);
  const totalGeneralSinDuplicar = round(
    fijosOperativosSinSueldos + sueldosEfectivos + extrasFinal,
    2
  );

  return {
    mes_key: meta.mesKey,
    hoja_nombre: meta.hojaNombre || contableTabNameForMonth(meta.mesKey),
    sheet_url: meta.sheetUrl || "",
    actualizado_en: new Date().toISOString(),
    sueldos: {
      total: totalSueldosEmpleados,
      empleados,
    },
    gastos_fijos: {
      total_planilla: fijosFinal,
      total_calculado: fijosTotalCalculado,
      total_operativos_sin_sueldos: fijosOperativosSinSueldos,
      total_sueldos_en_fijos: fijosSueldosTotal,
      items: fijosItems,
      por_categoria: groupByCategoria(fijosItems),
    },
    gastos_extras: {
      total_planilla: extrasFinal,
      total_calculado: extrasTotalCalculado,
      items: extrasItems,
      por_categoria: groupByCategoria(extrasItems),
    },
    movimientos_detallados: {
      total_monto: movTotalFinal,
      aclaraciones,
      con_monto: conMonto,
    },
    resumen: {
      total_sueldos_planilla: totalSueldosEmpleados,
      total_fijos_operativos: fijosOperativosSinSueldos,
      total_fijos_con_sueldos: fijosFinal,
      total_extras: extrasFinal,
      total_movimientos: movTotalFinal,
      total_general_sin_duplicar: totalGeneralSinDuplicar,
    },
  };
}

/**
 * Descarga una hoja del Google Sheet "BALANCE MENSUAL" por nombre de pestaña o gid.
 */
async function fetchBalanceSheetCsv(
  sheetUrlOrId: string,
  mesKey: string,
  customTabName?: string
): Promise<{ csvText: string; hojaNombre: string }> {
  const sheetId = sheetIdFromUrl(sheetUrlOrId);
  if (!sheetId) {
    throw new Error("Falta configurar la URL o ID del Google Sheet de Balance Mensual.");
  }

  const gidMatch = /[?&#]gid=(\d+)/.exec(sheetUrlOrId);
  const gid = gidMatch ? gidMatch[1] : "";

  const tabCandidates: string[] = [];
  if (customTabName && customTabName.trim()) {
    tabCandidates.push(customTabName.trim());
  }
  const mesTab = contableTabNameForMonth(mesKey); // Ej: "NOVIEMBRE 26"
  const [yr, mo] = mesKey.split("-");
  const mesSolo = mesTab.split(" ")[0] || ""; // Ej: "NOVIEMBRE"
  const mesCap =
    mesSolo.charAt(0).toUpperCase() + mesSolo.slice(1).toLowerCase(); // "Noviembre"
  tabCandidates.push(
    mesTab,
    `${mesSolo} ${yr}`,
    `${mesCap} ${yr?.slice(-2)}`,
    `${mesCap} ${yr}`,
    mesSolo,
    mesCap
  );

  // 1. Probar por nombre de pestaña del mes
  for (const tab of Array.from(new Set(tabCandidates.filter(Boolean)))) {
    const url = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(
      tab
    )}`;
    try {
      const resp = await fetch(url, { cache: "no-store" });
      if (!resp.ok) continue;
      const txt = await resp.text();
      if (
        txt &&
        !txt.trim().startsWith("<!DOCTYPE") &&
        /gastos\s+fijos|gastos\s+extras|fecha/i.test(txt)
      ) {
        return { csvText: txt, hojaNombre: tab };
      }
    } catch {
      // probar siguiente candidato
    }
  }

  // 2. Fallback: descargar directamente el gid de la URL (hoja activa que pegó el usuario)
  const fallbackUrl = gid
    ? `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${gid}`
    : `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv`;
  const resp = await fetch(fallbackUrl, { cache: "no-store" });
  if (!resp.ok) {
    throw new Error(
      `No se pudo leer la planilla Balance Mensual (HTTP ${resp.status}). Verificá que el link tenga permiso 'Cualquier persona con el enlace puede ver'.`
    );
  }
  const txt = await resp.text();
  if (!txt || txt.trim().startsWith("<!DOCTYPE")) {
    throw new Error(
      "Google Sheets devolvió una pantalla de acceso. Asegurate de compartir la planilla como 'Cualquier persona con el enlace (Lector)'."
    );
  }
  return { csvText: txt, hojaNombre: customTabName || mesTab };
}

export async function saveBalanceMensualSnapshot(
  report: BalanceMensualReport
): Promise<void> {
  const payloadJson = JSON.stringify(report);

  if (hasPostgresUrl()) {
    await ensurePgSchema();
    await pgExecute(
      `INSERT INTO balance_mensual_snapshots (mes_key, hoja_nombre, sheet_url, payload, actualizado_en)
       VALUES ($1::text, $2::text, $3::text, $4::jsonb, now())
       ON CONFLICT (mes_key) DO UPDATE
         SET hoja_nombre = EXCLUDED.hoja_nombre,
             sheet_url = EXCLUDED.sheet_url,
             payload = EXCLUDED.payload,
             actualizado_en = now()`,
      [report.mes_key, report.hoja_nombre, report.sheet_url, payloadJson]
    );
  }

  try {
    executeSql(
      `INSERT INTO balance_mensual_snapshots (mes_key, hoja_nombre, sheet_url, payload, actualizado_en)
       VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT(mes_key) DO UPDATE SET
         hoja_nombre = excluded.hoja_nombre,
         sheet_url = excluded.sheet_url,
         payload = excluded.payload,
         actualizado_en = datetime('now')`,
      [report.mes_key, report.hoja_nombre, report.sheet_url, payloadJson]
    );
  } catch {
    // non-fatal local cache
  }
}

export async function getBalanceMensualSnapshot(
  mesKey?: string
): Promise<{
  configured_url: string;
  available_months: string[];
  report: BalanceMensualReport | null;
}> {
  const cfg = loadConfig();
  const targetMes = mesKey || todayArgIso().slice(0, 7);
  let availableMonths: string[] = [];
  let found: BalanceMensualReport | null = null;

  if (hasPostgresUrl()) {
    try {
      await ensurePgSchema();
      const rows = await pgQueryAll<{ mes_key: string }>(
        "SELECT mes_key FROM balance_mensual_snapshots ORDER BY mes_key DESC"
      );
      availableMonths = rows.map((r) => String(r.mes_key));

      let row = await pgQueryOne<{ payload: unknown }>(
        "SELECT payload FROM balance_mensual_snapshots WHERE mes_key = $1::text",
        [targetMes]
      );
      if (!row && availableMonths.length > 0 && !mesKey) {
        row = await pgQueryOne<{ payload: unknown }>(
          "SELECT payload FROM balance_mensual_snapshots WHERE mes_key = $1::text",
          [availableMonths[0]]
        );
      }
      if (row?.payload) {
        found = (
          typeof row.payload === "string"
            ? JSON.parse(row.payload)
            : row.payload
        ) as BalanceMensualReport;
      }
    } catch {
      // fallback a SQLite
    }
  }

  if (!found) {
    try {
      const rows = queryAll<{ mes_key: string }>(
        "SELECT mes_key FROM balance_mensual_snapshots ORDER BY mes_key DESC"
      );
      if (availableMonths.length === 0) {
        availableMonths = rows.map((r) => String(r.mes_key));
      }
      let row = queryOne<{ payload: string }>(
        "SELECT payload FROM balance_mensual_snapshots WHERE mes_key = ?",
        [targetMes]
      );
      if (!row && availableMonths.length > 0 && !mesKey) {
        row = queryOne<{ payload: string }>(
          "SELECT payload FROM balance_mensual_snapshots WHERE mes_key = ?",
          [availableMonths[0]]
        );
      }
      if (row?.payload) {
        found = JSON.parse(row.payload) as BalanceMensualReport;
      }
    } catch {
      // ignore
    }
  }

  return {
    configured_url: cfg.sheet_balance_url || found?.sheet_url || "",
    available_months: availableMonths,
    report: found,
  };
}

export async function syncBalanceMensual(params: {
  mesKey?: string;
  sheetUrl?: string;
  tabName?: string;
  csvText?: string;
}): Promise<BalanceMensualReport> {
  const cfg = loadConfig();
  const mesKey = params.mesKey || todayArgIso().slice(0, 7);
  const sheetUrl = (params.sheetUrl || cfg.sheet_balance_url || "").trim();

  if (params.sheetUrl && params.sheetUrl.trim()) {
    saveConfig({ sheet_balance_url: params.sheetUrl.trim() });
  }

  let csvText = params.csvText || "";
  let hojaNombre = params.tabName || contableTabNameForMonth(mesKey);

  if (!csvText.trim()) {
    const fetched = await fetchBalanceSheetCsv(sheetUrl, mesKey, params.tabName);
    csvText = fetched.csvText;
    hojaNombre = fetched.hojaNombre;
  }

  const grid = parseCsv(csvText);
  const report = parseBalanceMensualGrid(grid, {
    mesKey,
    hojaNombre,
    sheetUrl,
  });

  await saveBalanceMensualSnapshot(report);
  await markDatabaseUpdated("balance_mensual");
  return report;
}
