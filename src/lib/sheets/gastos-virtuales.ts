/**
 * Parser, almacenamiento (Neon + SQLite) y reportes para la planilla de
 * "Gastos Virtuales" (billeteras digitales y bancos: Mercado Pago, Galicia,
 * Santander, Brubank, Transferencias, Débito/Crédito, etc.).
 */

import { loadConfig, saveConfig, sheetIdFromUrl } from "@/lib/config";
import { parseCsv, sha1Hash } from "@/lib/sheets/sync";
import { contableTabNameForMonth } from "@/lib/sheets/contable";
import { parseBalanceCurrency } from "@/lib/sheets/balance-mensual";
import { executeSql, queryAll, runTransaction } from "@/lib/db/local-db";
import {
  ensurePgSchema,
  hasPostgresUrl,
  pgQueryAll,
  withPg,
} from "@/lib/db/pg-db";
import { norm, normKey, normProvider, round, safeDiv } from "@/lib/format";
import { parseDate, todayArgIso } from "@/lib/dates";
import { markDatabaseUpdated } from "@/lib/cache";

export interface VirtualExpenseItem {
  id?: number;
  hash: string;
  mes_key: string;
  fecha: string;
  proveedor: string;
  proveedor_key: string;
  billetera: string;
  categoria: string;
  descripcion: string;
  monto: number;
  hoja_origen: string;
  fila_origen: number;
}

export interface VirtualExpensesSummary {
  configured_url: string;
  mes_key: string;
  total: number;
  count: number;
  por_billetera: Array<{ billetera: string; monto: number; items: number; pct: number }>;
  por_categoria: Array<{ categoria: string; monto: number; items: number; pct: number }>;
  items: VirtualExpenseItem[];
}

function detectWalletName(text: string): string {
  const k = normKey(text);
  if (k.includes("peya") && (k.includes("pvcia") || k.includes("prov"))) {
    return "Banco Provincia / PeYa";
  }
  if (k.includes("peya")) return "PedidosYa Wallet";
  if (k.includes("mercado") || k.includes("mercadopago") || /\bmp\b/.test(k)) {
    return "Mercado Pago";
  }
  if (k.includes("galicia")) return "Banco Galicia";
  if (k.includes("santander")) return "Banco Santander";
  if (k.includes("macro")) return "Banco Macro";
  if (k.includes("nacion") || k.includes("bna")) return "Banco Nación";
  if (
    k.includes("provincia") ||
    k.includes("pvcia") ||
    k.includes("cta prov") ||
    k.includes("cuenta dni") ||
    /\bdni\b/.test(k)
  ) {
    return "Banco Provincia";
  }
  if (k.includes("bbva") || k.includes("frances")) return "BBVA";
  if (k.includes("icbc")) return "ICBC";
  if (k.includes("brubank")) return "Brubank";
  if (k.includes("uala")) return "Ualá";
  if (k.includes("naranja")) return "Naranja X";
  if (k.includes("modo")) return "MODO";
  if (k.includes("transf")) return "Transferencia Bancaria";
  if (k.includes("debito") || k.includes("credito") || k.includes("tarjeta")) {
    return "Tarjeta / Débito";
  }
  return norm(text) || "Billetera / Banco";
}

function inferVirtualCategory(text: string): string {
  const k = normKey(text);
  if (/\b(alquiler|expensa|inmobiliaria)\b/.test(k)) return "Alquiler e Inmueble";
  if (/\b(edea|luz|osse|agua|camuzzi|gas|internet|wifi|movistar|fibertel|claro)\b/.test(k)) return "Servicios";
  if (/\b(afip|arca|vep|arba|impuesto|iibb|monotributo|uthgra)\b/.test(k)) return "Impuestos y Cargas";
  if (/\b(sueldo|adelanto|quincena|jornal|personal)\b/.test(k)) return "Sueldos y Personal";
  if (/\b(fudo|sistema|ads|google|meta|marketing|cm|disney)\b/.test(k)) return "Software y Marketing";
  if (/\b(delivery|flete|envio|cadete)\b/.test(k)) return "Logística / Delivery";
  return "Proveedores / Compras Virtuales";
}

/**
 * Parsea los 3 formatos soportados de Gastos Virtuales:
 * 1. Formato multi-bloque horizontal de "FACTURACIÓN DIGITAL" (3 o 4 bloques paralelos
 *    `Fecha | Cuenta | Monto | COMENTARIOS` por billetera/titular, ej. OCTUBRE 26 y NOVIEMBRE 26).
 * 2. Planilla estructurada nueva (1 pago por fila: `Fecha | Titular | Billetera / Banco | Tipo | Categoría | Proveedor | Monto | Detalle`).
 * 3. Planilla matricial con fila final `TOTAL` por columna de cuenta.
 */
export function parseGastosVirtualesGrid(
  rows: string[][],
  meta: { mesKey: string; hojaOrigen?: string }
): VirtualExpenseItem[] {
  if (!rows || rows.length === 0) return [];
  const hojaOrigen = meta.hojaOrigen || contableTabNameForMonth(meta.mesKey);
  const [defaultYear] = meta.mesKey.split("-");

  // 0. Detectar formato MULTI-BLOQUE horizontal de "FACTURACIÓN DIGITAL"
  //    (múltiples columnas "Monto" en la misma fila de cabecera, ej. 3 bloques en Oct, 4 bloques en Nov)
  let multiHeaderRow = -1;
  let montoCols: number[] = [];
  for (let r = 0; r < Math.min(rows.length, 5); r++) {
    const row = rows[r] || [];
    const found: number[] = [];
    for (let c = 0; c < row.length; c++) {
      const k = normKey(row[c]);
      if (/^(monto|importe)$/.test(k)) {
        found.push(c);
      }
    }
    if (found.length >= 2) {
      multiHeaderRow = r;
      montoCols = found;
      break;
    }
  }

  if (multiHeaderRow >= 0 && montoCols.length >= 2) {
    const out: VirtualExpenseItem[] = [];
    const titleRow = multiHeaderRow > 0 ? rows[multiHeaderRow - 1] || [] : [];
    const headerRowCells = rows[multiHeaderRow] || [];

    for (let bIdx = 0; bIdx < montoCols.length; bIdx++) {
      const colMonto = montoCols[bIdx];
      const colCuenta = colMonto - 1 >= 0 ? colMonto - 1 : -1;
      const colFecha = colMonto - 2 >= 0 ? colMonto - 2 : -1;
      const colComentarios =
        colMonto + 1 < headerRowCells.length &&
        /(comentario|detalle|observ|nota|concepto)/.test(
          normKey(headerRowCells[colMonto + 1] || titleRow[colMonto + 1] || "")
        )
          ? colMonto + 1
          : colMonto + 1;

      // Obtener título del bloque (ej. "PAGOS TRANSFERENCIA (mercadoPAGO) Fecha" en headerRow o titleRow)
      const blockTitleRaw =
        norm(titleRow[colFecha]) ||
        norm(titleRow[colCuenta]) ||
        norm(titleRow[colMonto]) ||
        norm(headerRowCells[colFecha]) ||
        `Cuenta Virtual ${bIdx + 1}`;
      const baseWallet = detectWalletName(blockTitleRaw);

      for (let r = multiHeaderRow + 1; r < rows.length; r++) {
        const row = rows[r] || [];
        const rawFecha = colFecha >= 0 ? norm(row[colFecha]) : "";
        const rawCuenta = colCuenta >= 0 ? norm(row[colCuenta]) : "";
        const rawMonto = row[colMonto];
        const rawComent =
          colComentarios >= 0 && colComentarios < row.length
            ? norm(row[colComentarios])
            : "";

        // Saltar filas de totales al pie
        if (
          /^total\b/i.test(rawFecha) ||
          /^total\b/i.test(rawCuenta) ||
          /^total\b/i.test(norm(row[0]))
        ) {
          continue;
        }

        const monto = parseBalanceCurrency(rawMonto);
        if (monto === null || monto <= 0) continue;

        let fecha = parseDate(rawFecha);
        if (!fecha && rawFecha && /^\d{1,2}[\/.-]\d{1,2}$/.test(rawFecha)) {
          fecha = parseDate(`${rawFecha}/${defaultYear}`);
        }
        // Si no tiene fecha válida (ej. fila resumen de totales sin palabra TOTAL), omitirla
        if (!fecha) continue;

        const titular = rawCuenta ? rawCuenta.trim() : "";
        const billetera = titular ? `${baseWallet} (${titular})` : baseWallet;
        const proveedor = rawComent
          ? rawComent.slice(0, 90)
          : `Pagos del día · ${billetera}`;
        const rowMesKey = fecha.slice(0, 7) || meta.mesKey;

        const hash = sha1Hash(
          "vexp-fd",
          rowMesKey,
          bIdx,
          r + 1,
          fecha,
          normKey(billetera),
          monto
        );

        out.push({
          hash,
          mes_key: rowMesKey,
          fecha,
          proveedor,
          proveedor_key: normProvider(proveedor),
          billetera,
          categoria: "Facturación Digital (Diario)",
          descripcion: rawComent || `Movimientos consolidados del ${fecha}`,
          monto: round(monto, 2),
          hoja_origen: hojaOrigen,
          fila_origen: r + 1,
        });
      }
    }

    if (out.length > 0) {
      return out.sort((a, b) => b.fecha.localeCompare(a.fecha));
    }
  }

  // 1. Detectar si es planilla estructurada nueva (1 pago por fila con columna explícita de Monto/Importe)
  let headerRow = -1;
  let colFecha = -1;
  let colProv = -1;
  let colBilletera = -1;
  let colCat = -1;
  let colDesc = -1;
  let colMonto = -1;

  for (let r = 0; r < Math.min(rows.length, 10); r++) {
    const row = rows[r] || [];
    let hits = 0;
    for (let c = 0; c < row.length; c++) {
      const k = normKey(row[c]);
      if (!k) continue;
      if (colFecha === -1 && /^(fecha|dia|date)$/.test(k)) {
        colFecha = c;
        hits++;
      } else if (
        colBilletera === -1 &&
        /(billetera|banco|cuenta|medio|origen|plataforma|wallet)/.test(k)
      ) {
        colBilletera = c;
        hits++;
      } else if (
        colProv === -1 &&
        /(proveedor|destinatario|beneficiario|comercio|concepto|titular|nombre)/.test(k)
      ) {
        colProv = c;
        hits++;
      } else if (colCat === -1 && /(categoria|rubro|tipo|clasificacion)/.test(k)) {
        colCat = c;
        hits++;
      } else if (
        colDesc === -1 &&
        /(descripcion|detalle|observacion|nota|aclaracion|comprobante|motivo)/.test(k)
      ) {
        colDesc = c;
        hits++;
      } else if (
        colMonto === -1 &&
        /^(monto|importe|salida|egreso|debito|valor|importe total|monto total)$/.test(k)
      ) {
        colMonto = c;
        hits++;
      }
    }
    if (hits >= 2 && colMonto >= 0) {
      headerRow = r;
      break;
    }
    colFecha = colProv = colBilletera = colCat = colDesc = colMonto = -1;
  }

  // 2. Si NO tiene columna explícita de Monto, verificar formato "Facturación Digital"
  //    (columnas por cuenta/billetera + fila TOTAL al pie con los totales consolidados)
  if (headerRow === -1) {
    let totalRowIdx = -1;
    for (let r = rows.length - 1; r >= 1; r--) {
      const row = rows[r] || [];
      const hasTotalLabel = row.some((c) => /^total(es)?$/i.test(norm(c)));
      if (hasTotalLabel) {
        totalRowIdx = r;
        break;
      }
    }

    if (totalRowIdx >= 1) {
      // Buscar fila de nombres de cuentas/billeteras (primera fila con >= 2 encabezados de texto)
      let namesRowIdx = 0;
      for (let r = 0; r < Math.min(totalRowIdx, 6); r++) {
        const nonEmpty = (rows[r] || []).filter((c) => norm(c).length >= 2).length;
        if (nonEmpty >= 2) {
          namesRowIdx = r;
          break;
        }
      }

      const headerCells = rows[namesRowIdx] || [];
      const totalCells = rows[totalRowIdx] || [];
      const [y, m] = meta.mesKey.split("-").map(Number);
      const lastDay = y && m ? new Date(Date.UTC(y, m, 0)).getUTCDate() : 28;
      const closeDate = `${meta.mesKey}-${String(lastDay).padStart(2, "0")}`;

      const matrixTotals: VirtualExpenseItem[] = [];
      for (let c = 0; c < totalCells.length; c++) {
        const amount = parseBalanceCurrency(totalCells[c]);
        if (amount === null || amount <= 0) continue;
        const rawColName =
          norm(headerCells[c]) ||
          norm(rows[namesRowIdx + 1]?.[c]) ||
          `Cuenta Virtual ${matrixTotals.length + 1}`;
        if (/^fecha$/i.test(rawColName)) continue;

        const billetera = detectWalletName(rawColName);
        const hash = sha1Hash(
          "vexp-total",
          meta.mesKey,
          c,
          normKey(billetera),
          amount
        );
        matrixTotals.push({
          hash,
          mes_key: meta.mesKey,
          fecha: closeDate,
          proveedor: `Total Mensual ${billetera}`,
          proveedor_key: normProvider(billetera),
          billetera,
          categoria: "Gastos Virtuales (Total Mensual)",
          descripcion: `Total consolidado fila ${totalRowIdx + 1} (${rawColName})`,
          monto: round(amount, 2),
          hoja_origen: hojaOrigen,
          fila_origen: totalRowIdx + 1,
        });
      }

      if (matrixTotals.length > 0) {
        return matrixTotals;
      }
    }

    // Fallback de columnas estándar si no hubo fila TOTAL matricial
    headerRow = 0;
    colFecha = 0;
    colProv = 1;
    colBilletera = 2;
    colCat = 3;
    colMonto = 4;
  }

  if (colProv === -1 && colDesc >= 0) {
    colProv = colDesc;
    colDesc = -1;
  }

  const out: VirtualExpenseItem[] = [];
  let lastFecha = "";

  for (let r = headerRow + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    const rawCells = row.map((v) => norm(v));
    if (rawCells.every((v) => !v)) continue;

    // Ignorar filas de totales al pie
    const firstNonEmpty = rawCells.find((v) => v) || "";
    if (/^total\b/i.test(firstNonEmpty)) continue;

    const rawFecha = colFecha >= 0 ? rawCells[colFecha] : "";
    let fecha = parseDate(rawFecha);
    if (!fecha && rawFecha && /^\d{1,2}[\/.-]\d{1,2}$/.test(rawFecha)) {
      fecha = parseDate(`${rawFecha}/${defaultYear}`);
    }
    if (fecha) lastFecha = fecha;
    else fecha = lastFecha || `${meta.mesKey}-01`;

    // Determinar monto: columna detectada o última celda monetaria válida de la fila
    let monto: number | null =
      colMonto >= 0 ? parseBalanceCurrency(row[colMonto]) : null;
    if (monto === null || monto <= 0) {
      for (let c = row.length - 1; c >= 0; c--) {
        if (c === colFecha) continue;
        const cand = parseBalanceCurrency(row[c]);
        if (cand !== null && cand > 0) {
          monto = cand;
          break;
        }
      }
    }
    if (monto === null || monto <= 0) continue;

    const proveedor =
      (colProv >= 0 ? rawCells[colProv] : "") ||
      (colDesc >= 0 ? rawCells[colDesc] : "") ||
      "Gasto Virtual";
    const billeteraRaw = colBilletera >= 0 ? rawCells[colBilletera] : "";
    const billetera = detectWalletName(
      billeteraRaw || `${proveedor} ${colDesc >= 0 ? rawCells[colDesc] : ""}`
    );
    const desc = colDesc >= 0 ? rawCells[colDesc] : "";
    const catRaw = colCat >= 0 ? rawCells[colCat] : "";
    const categoria = catRaw || inferVirtualCategory(`${proveedor} ${desc}`);
    const rowMesKey = fecha.slice(0, 7) || meta.mesKey;

    const hash = sha1Hash(
      "vexp",
      rowMesKey,
      r + 1,
      fecha,
      normProvider(proveedor),
      normKey(billetera),
      monto
    );

    out.push({
      hash,
      mes_key: rowMesKey,
      fecha,
      proveedor,
      proveedor_key: normProvider(proveedor),
      billetera,
      categoria,
      descripcion: desc,
      monto: round(monto, 2),
      hoja_origen: hojaOrigen,
      fila_origen: r + 1,
    });
  }

  return out;
}

function csvMatchesMonth(csvText: string, mesKey: string): "match" | "wrong_month" | "no_dates" {
  const [yr, mo] = mesKey.split("-");
  const targetMonth = Number(mo);
  const targetYear = Number(yr);
  if (!targetMonth || !targetYear) return "no_dates";

  let matchingDates = 0;
  let otherMonthDates = 0;
  const sample = csvText.slice(0, 12000);

  // d/m/yyyy o dd/mm/yyyy
  const dmyRe = /\b(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})\b/g;
  let m: RegExpExecArray | null;
  while ((m = dmyRe.exec(sample)) !== null) {
    const mm = Number(m[2]);
    let yy = Number(m[3]);
    if (yy < 100) yy += 2000;
    if (mm >= 1 && mm <= 12) {
      if (mm === targetMonth && yy === targetYear) matchingDates++;
      else otherMonthDates++;
    }
  }

  // yyyy-mm-dd
  const isoRe = /\b(20\d{2})-(\d{2})-(\d{2})\b/g;
  while ((m = isoRe.exec(sample)) !== null) {
    const yy = Number(m[1]);
    const mm = Number(m[2]);
    if (mm === targetMonth && yy === targetYear) matchingDates++;
    else otherMonthDates++;
  }

  if (matchingDates > 0) return "match";
  if (otherMonthDates > 0) return "wrong_month";
  return "no_dates";
}

async function fetchVirtualSheetCsv(
  sheetUrlOrId: string,
  mesKey: string,
  customTabName?: string
): Promise<{ csvText: string; hojaOrigen: string }> {
  const sheetId = sheetIdFromUrl(sheetUrlOrId);
  if (!sheetId) {
    throw new Error(
      "Falta configurar la URL o ID del Google Sheet de Gastos Virtuales."
    );
  }
  const gidMatch = /[?&#]gid=(\d+)/.exec(sheetUrlOrId);
  const gid = gidMatch ? gidMatch[1] : "";

  const mesTab = contableTabNameForMonth(mesKey);
  const [yr] = mesKey.split("-");
  const mesSolo = mesTab.split(" ")[0] || "";
  const mesCap =
    mesSolo.charAt(0).toUpperCase() + mesSolo.slice(1).toLowerCase();

  const candidates = Array.from(
    new Set(
      [
        customTabName?.trim(),
        mesTab,
        `${mesSolo} ${yr}`,
        `${mesCap} ${yr?.slice(-2)}`,
        `${mesCap} ${yr}`,
        mesSolo,
        mesCap,
      ].filter(Boolean) as string[]
    )
  );

  let firstNoDateFallback: { csvText: string; hojaOrigen: string } | null = null;

  for (const tab of candidates) {
    const url = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(
      tab
    )}`;
    try {
      const resp = await fetch(url, { cache: "no-store" });
      if (!resp.ok) continue;
      const txt = await resp.text();
      if (!txt || txt.trim().startsWith("<!DOCTYPE") || !txt.includes(",")) {
        continue;
      }
      // Google gviz devuelve silenciosamente la pestaña 0 (HTTP 200) si el nombre de hoja no existe.
      // Verificamos que las fechas del CSV correspondan realmente al mes solicitado antes de aceptarla.
      const check = csvMatchesMonth(txt, mesKey);
      if (check === "match") {
        return { csvText: txt, hojaOrigen: tab };
      }
      if (check === "no_dates" && !firstNoDateFallback) {
        firstNoDateFallback = { csvText: txt, hojaOrigen: tab };
      }
    } catch {
      // probar siguiente pestaña
    }
  }

  if (firstNoDateFallback) {
    return firstNoDateFallback;
  }

  const fallbackUrl = gid
    ? `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${gid}`
    : `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv`;
  const resp = await fetch(fallbackUrl, { cache: "no-store" });
  if (!resp.ok) {
    throw new Error(
      `No se pudo leer la planilla de Gastos Virtuales (HTTP ${resp.status}). Verificá que tenga permiso 'Cualquier persona con el enlace puede ver'.`
    );
  }
  const txt = await resp.text();
  if (!txt || txt.trim().startsWith("<!DOCTYPE")) {
    throw new Error(
      "Google Sheets devolvió una pantalla de acceso. Compartí la planilla como 'Cualquier persona con el enlace (Lector)'."
    );
  }
  return { csvText: txt, hojaOrigen: customTabName || mesTab };
}

export async function syncGastosVirtuales(params: {
  mesKey?: string;
  sheetUrl?: string;
  tabName?: string;
  csvText?: string;
}): Promise<VirtualExpensesSummary> {
  const cfg = loadConfig();
  const mesKey = params.mesKey || todayArgIso().slice(0, 7);
  const sheetUrl = (params.sheetUrl || cfg.sheet_virtual_url || "").trim();

  if (params.sheetUrl && params.sheetUrl.trim()) {
    saveConfig({ sheet_virtual_url: params.sheetUrl.trim() });
  }

  let csvText = params.csvText || "";
  let hojaOrigen = params.tabName || contableTabNameForMonth(mesKey);

  if (!csvText.trim()) {
    const fetched = await fetchVirtualSheetCsv(sheetUrl, mesKey, params.tabName);
    csvText = fetched.csvText;
    hojaOrigen = fetched.hojaOrigen;
  }

  const items = parseGastosVirtualesGrid(parseCsv(csvText), {
    mesKey,
    hojaOrigen,
  });

  // Agrupar meses presentes para reemplazar limpiamente solo los meses importados
  const affectedMonths = Array.from(
    new Set(items.length > 0 ? items.map((i) => i.mes_key) : [mesKey])
  );

  // Persistir en lote en Neon PostgreSQL
  if (hasPostgresUrl()) {
    await ensurePgSchema();
    await withPg(async (pg) => {
      await pg.query(
        "DELETE FROM virtual_expenses WHERE mes_key = ANY($1::text[])",
        [affectedMonths]
      );
      if (items.length > 0) {
        await pg.query(
          `INSERT INTO virtual_expenses (
             hash, mes_key, fecha, proveedor, proveedor_key, billetera,
             categoria, descripcion, monto, hoja_origen, fila_origen, actualizado_en
           )
           SELECT x.hash, x.mes_key, x.fecha::date, x.proveedor, x.proveedor_key, x.billetera,
                  x.categoria, x.descripcion, x.monto, x.hoja_origen, x.fila_origen, now()
             FROM jsonb_to_recordset($1::jsonb) AS x(
               hash text, mes_key text, fecha text, proveedor text, proveedor_key text,
               billetera text, categoria text, descripcion text, monto numeric,
               hoja_origen text, fila_origen int
             )
           ON CONFLICT (hash) DO UPDATE SET
             monto = EXCLUDED.monto,
             billetera = EXCLUDED.billetera,
             categoria = EXCLUDED.categoria,
             descripcion = EXCLUDED.descripcion,
             actualizado_en = now()`,
          [JSON.stringify(items)]
        );
      }
    });
  }

  // Persistir también en SQLite local (para Cierre Semanal/Mensual)
  runTransaction(() => {
    for (const mk of affectedMonths) {
      executeSql("DELETE FROM virtual_expenses WHERE mes_key = ?", [mk]);
    }
    for (const it of items) {
      executeSql(
        `INSERT OR REPLACE INTO virtual_expenses (
           hash, mes_key, fecha, proveedor, proveedor_key, billetera,
           categoria, descripcion, monto, hoja_origen, fila_origen, actualizado_en
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
        [
          it.hash,
          it.mes_key,
          it.fecha,
          it.proveedor,
          it.proveedor_key,
          it.billetera,
          it.categoria,
          it.descripcion,
          it.monto,
          it.hoja_origen,
          it.fila_origen,
        ]
      );
    }
  });

  await markDatabaseUpdated("gastos_virtuales");
  return getGastosVirtualesSummary(mesKey);
}

export async function getGastosVirtualesSummary(
  mesKey?: string
): Promise<VirtualExpensesSummary> {
  const cfg = loadConfig();
  const targetMes = mesKey || todayArgIso().slice(0, 7);
  let rows: VirtualExpenseItem[] = [];

  if (hasPostgresUrl()) {
    try {
      await ensurePgSchema();
      const pgRows = await pgQueryAll<Record<string, unknown>>(
        `SELECT id, hash, mes_key, to_char(fecha, 'YYYY-MM-DD') AS fecha,
                proveedor, proveedor_key, billetera, categoria, descripcion,
                COALESCE(monto, 0)::float AS monto, hoja_origen, fila_origen
         FROM virtual_expenses
         WHERE mes_key = $1::text
         ORDER BY fecha DESC, id DESC`,
        [targetMes]
      );
      rows = pgRows.map((r) => ({
        id: Number(r.id),
        hash: String(r.hash || ""),
        mes_key: String(r.mes_key || targetMes),
        fecha: String(r.fecha || ""),
        proveedor: String(r.proveedor || ""),
        proveedor_key: String(r.proveedor_key || ""),
        billetera: String(r.billetera || "Billetera / Banco"),
        categoria: String(r.categoria || "Gasto Virtual"),
        descripcion: String(r.descripcion || ""),
        monto: round(Number(r.monto || 0), 2),
        hoja_origen: String(r.hoja_origen || ""),
        fila_origen: Number(r.fila_origen || 0),
      }));
    } catch {
      rows = [];
    }
  } else {
    const localRows = queryAll<Record<string, unknown>>(
      `SELECT id, hash, mes_key, fecha, proveedor, proveedor_key, billetera,
              categoria, descripcion, monto, hoja_origen, fila_origen
       FROM virtual_expenses
       WHERE mes_key = ?
       ORDER BY fecha DESC, id DESC`,
      [targetMes]
    );
    rows = localRows.map((r) => ({
      id: Number(r.id),
      hash: String(r.hash || ""),
      mes_key: String(r.mes_key || targetMes),
      fecha: String(r.fecha || ""),
      proveedor: String(r.proveedor || ""),
      proveedor_key: String(r.proveedor_key || ""),
      billetera: String(r.billetera || "Billetera / Banco"),
      categoria: String(r.categoria || "Gasto Virtual"),
      descripcion: String(r.descripcion || ""),
      monto: round(Number(r.monto || 0), 2),
      hoja_origen: String(r.hoja_origen || ""),
      fila_origen: Number(r.fila_origen || 0),
    }));
  }

  const total = round(rows.reduce((s, r) => s + r.monto, 0), 2);
  const byWallet = new Map<string, { billetera: string; monto: number; items: number }>();
  const byCat = new Map<string, { categoria: string; monto: number; items: number }>();

  for (const r of rows) {
    const wk = normKey(r.billetera);
    const we = byWallet.get(wk) || { billetera: r.billetera, monto: 0, items: 0 };
    we.monto += r.monto;
    we.items += 1;
    byWallet.set(wk, we);

    const ck = normKey(r.categoria);
    const ce = byCat.get(ck) || { categoria: r.categoria, monto: 0, items: 0 };
    ce.monto += r.monto;
    ce.items += 1;
    byCat.set(ck, ce);
  }

  return {
    configured_url: cfg.sheet_virtual_url || "",
    mes_key: targetMes,
    total,
    count: rows.length,
    por_billetera: Array.from(byWallet.values())
      .sort((a, b) => b.monto - a.monto)
      .map((x) => ({
        ...x,
        monto: round(x.monto, 2),
        pct: round(safeDiv(x.monto, total), 4),
      })),
    por_categoria: Array.from(byCat.values())
      .sort((a, b) => b.monto - a.monto)
      .map((x) => ({
        ...x,
        monto: round(x.monto, 2),
        pct: round(safeDiv(x.monto, total), 4),
      })),
    items: rows,
  };
}
