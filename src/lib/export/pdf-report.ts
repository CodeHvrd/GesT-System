/**
 * Generador de reportes ejecutivos A4 en PDF (vía vista de impresión optimizada)
 * para Cierre Semanal y Cierre Mensual de GesT System.
 */

import { money, pct } from "@/lib/format";

function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function openPrintDocument(title: string, bodyHtml: string): void {
  if (typeof window === "undefined") return;
  const win = window.open("", "_blank", "width=960,height=780");
  if (!win) {
    window.print();
    return;
  }

  const nowStr = new Date().toLocaleString("es-AR");
  win.document.open();
  win.document.write(`<!doctype html>
<html lang="es-AR">
<head>
  <meta charset="utf-8" />
  <title>${esc(title)}</title>
  <style>
    @page { size: A4; margin: 14mm; }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      color: #0f172a;
      background: #ffffff;
      margin: 0;
      padding: 0;
      font-size: 11px;
      line-height: 1.45;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
      border-bottom: 2px solid #0f172a;
      padding-bottom: 10px;
      margin-bottom: 16px;
    }
    .brand { font-size: 18px; font-weight: 800; letter-spacing: -0.02em; }
    .subtitle { font-size: 11px; color: #475569; margin-top: 2px; }
    .meta { text-align: right; font-size: 10px; color: #64748b; }
    .kpis {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 10px;
      margin-bottom: 16px;
    }
    .kpi {
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      padding: 10px 12px;
      background: #f8fafc;
    }
    .kpi-label { font-size: 9.5px; text-transform: uppercase; letter-spacing: 0.04em; color: #475569; font-weight: 600; }
    .kpi-value { font-size: 16px; font-weight: 800; margin-top: 4px; color: #0f172a; }
    .kpi-sub { font-size: 9.5px; color: #64748b; margin-top: 2px; }
    .kpi.accent { border-color: #10b981; background: #ecfdf5; }
    .kpi.accent .kpi-value { color: #047857; }
    .section { margin-bottom: 16px; page-break-inside: avoid; }
    .section-title {
      font-size: 12px;
      font-weight: 700;
      color: #0f172a;
      border-left: 3px solid #0f172a;
      padding-left: 8px;
      margin: 0 0 8px 0;
    }
    .split-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 10px;
      margin-bottom: 12px;
    }
    .mini-card {
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      padding: 8px 10px;
    }
    .mini-title { font-size: 9.5px; color: #475569; font-weight: 600; }
    .mini-val { font-size: 13px; font-weight: 700; margin-top: 2px; }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 10.5px;
    }
    th {
      background: #f1f5f9;
      color: #334155;
      font-weight: 700;
      text-align: left;
      padding: 6px 8px;
      border-bottom: 1.5px solid #cbd5e1;
    }
    td {
      padding: 5px 8px;
      border-bottom: 1px solid #e2e8f0;
    }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .bold { font-weight: 700; }
    .muted { color: #64748b; }
    .notes {
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      padding: 10px 12px;
    }
    .notes p { margin: 0 0 5px 0; }
    .notes p:last-child { margin-bottom: 0; }
    .footer {
      margin-top: 18px;
      padding-top: 8px;
      border-top: 1px solid #e2e8f0;
      font-size: 9px;
      color: #64748b;
      display: flex;
      justify-content: space-between;
    }
    @media print {
      .no-print { display: none !important; }
    }
  </style>
</head>
<body>
  ${bodyHtml}
  <div class="footer">
    <span>GesT System — Gestión Gastronómica Integral</span>
    <span>Generado el ${esc(nowStr)} (Hora ARG)</span>
  </div>
  <script>
    window.onload = function() {
      setTimeout(function() { window.print(); }, 250);
    };
  </script>
</body>
</html>`);
  win.document.close();
}

export function exportWeeklyClosePdf(report: Record<string, any>): void {
  const r = report?.resumen || {};
  const cats: Array<any> = (report?.categorias || []).slice(0, 15);
  const fudoComps: Array<any> = (report?.gastos_fudo?.comprobantes || []).slice(0, 25);
  const virtWallets: Array<any> = report?.gastos_virtuales?.por_billetera || [];
  const narrativa: string[] = report?.narrativa || [];

  const title = `Cierre Semanal — ${report?.label || report?.semana_key || ""}`;
  const html = `
    <div class="header">
      <div>
        <div class="brand">Cierre Semanal: ${esc(report?.label || report?.semana_key)}</div>
        <div class="subtitle">Período: ${esc(report?.inicio)} al ${esc(report?.fin)} (${esc(report?.dias_totales || 7)} días)</div>
      </div>
      <div class="meta">
        <div><strong>Clave:</strong> ${esc(report?.semana_key)}</div>
        <div><strong>Estado:</strong> ${esc(String(report?.status?.estado || "abierta").toUpperCase())}</div>
      </div>
    </div>

    <div class="kpis">
      <div class="kpi">
        <div class="kpi-label">Ventas Semana</div>
        <div class="kpi-value">${esc(money(r.ingreso || 0))}</div>
        <div class="kpi-sub">Promedio: ${esc(money(r.ingreso_promedio_diario || 0))}/día</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">CMV Receta</div>
        <div class="kpi-value">${esc(money(r.costo || 0))}</div>
        <div class="kpi-sub">CMV: ${esc(pct(r.cmv_pct || 0))} · Bruto: ${esc(pct(r.margen_bruto_pct || 0))}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Gastos Totales</div>
        <div class="kpi-value">${esc(money(r.gastos_total || 0))}</div>
        <div class="kpi-sub">Fudo: ${esc(money(report?.gastos_fudo?.total || 0))} · Virt: ${esc(money(report?.gastos_virtuales?.total || 0))}</div>
      </div>
      <div class="kpi accent">
        <div class="kpi-label">Flujo Caja Neto</div>
        <div class="kpi-value">${esc(money(r.ganancia_caja || 0))}</div>
        <div class="kpi-sub">Margen Caja: ${esc(pct(r.margen_caja_pct || 0))}</div>
      </div>
    </div>

    <div class="section">
      <h2 class="section-title">Discriminación de Gastos de la Semana</h2>
      <div class="split-grid">
        <div class="mini-card">
          <div class="mini-title">Gastos Fudo (Proveedores / Insumos)</div>
          <div class="mini-val">${esc(money(report?.gastos_fudo?.total || 0))}</div>
          <div class="kpi-sub">${esc(report?.gastos_fudo?.count || 0)} comprobantes</div>
        </div>
        <div class="mini-card">
          <div class="mini-title">Gastos Virtuales (Billeteras / Bancos)</div>
          <div class="mini-val">${esc(money(report?.gastos_virtuales?.total || 0))}</div>
          <div class="kpi-sub">${esc(report?.gastos_virtuales?.count || 0)} movimientos</div>
        </div>
        <div class="mini-card">
          <div class="mini-title">Estructura Fija / Cajas</div>
          <div class="mini-val">${esc(money(r.gastos_fijos || 0))}</div>
          <div class="kpi-sub">Reposición total: ${esc(money(r.gastos_reposicion || 0))}</div>
        </div>
      </div>
      ${
        virtWallets.length > 0
          ? `<table>
              <thead><tr><th>Billetera / Banco (Gastos Virtuales)</th><th class="num">Movs</th><th class="num">%</th><th class="num">Monto</th></tr></thead>
              <tbody>
                ${virtWallets
                  .map(
                    (w) =>
                      `<tr><td>${esc(w.billetera)}</td><td class="num">${esc(w.items)}</td><td class="num">${esc(pct(w.pct))}</td><td class="num bold">${esc(money(w.monto))}</td></tr>`
                  )
                  .join("")}
              </tbody>
            </table>`
          : ""
      }
    </div>

    ${
      cats.length > 0
        ? `<div class="section">
            <h2 class="section-title">Ventas y CMV % por Categoría</h2>
            <table>
              <thead>
                <tr>
                  <th>Categoría</th>
                  <th class="num">Unid.</th>
                  <th class="num">Ventas</th>
                  <th class="num">% Venta</th>
                  <th class="num">CMV</th>
                  <th class="num">Ganancia</th>
                  <th class="num">CMV %</th>
                </tr>
              </thead>
              <tbody>
                ${cats
                  .map(
                    (c) => `<tr>
                      <td class="bold">${esc(c.categoria)}</td>
                      <td class="num">${esc(c.cantidad)}</td>
                      <td class="num">${esc(money(c.ingreso))}</td>
                      <td class="num">${esc(pct(c.pct_venta))}</td>
                      <td class="num">${esc(money(c.costo))}</td>
                      <td class="num">${esc(money(c.ganancia))}</td>
                      <td class="num bold">${esc(pct(c.cmv_pct))}</td>
                    </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>`
        : ""
    }

    ${
      fudoComps.length > 0
        ? `<div class="section">
            <h2 class="section-title">Detalle de Gastos Fudo (${fudoComps.length} mostrados)</h2>
            <table>
              <thead><tr><th>Fecha</th><th>Proveedor</th><th>Categoría</th><th class="num">Monto</th></tr></thead>
              <tbody>
                ${fudoComps
                  .map(
                    (f) =>
                      `<tr><td>${esc(f.fecha)}</td><td class="bold">${esc(f.proveedor)}</td><td class="muted">${esc(f.categoria)}</td><td class="num bold">${esc(money(f.monto))}</td></tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>`
        : ""
    }

    ${
      narrativa.length > 0
        ? `<div class="section">
            <h2 class="section-title">Conclusiones Analíticas</h2>
            <div class="notes">
              ${narrativa.map((l) => `<p>• ${esc(l.replace(/\*\*/g, ""))}</p>`).join("")}
            </div>
          </div>`
        : ""
    }
  `;

  openPrintDocument(title, html);
}

export function exportMonthlyClosePdf(report: Record<string, any>): void {
  const weeks: Array<any> = report?.semanas || [];
  const cats: Array<any> = (report?.categorias || []).slice(0, 15);
  const gastosPorCat: Array<any> = (report?.gastos?.por_categoria || []).slice(0, 20);
  const virtWallets: Array<any> = report?.gastos?.virtual_por_billetera || [];
  const bal = report?.balance_mensual || null;
  const narrativa: string[] = report?.narrativa || [];

  const title = `Cierre Mensual — ${report?.label || report?.mes_key || ""}`;
  const html = `
    <div class="header">
      <div>
        <div class="brand">Cierre Mensual: ${esc(report?.label || report?.mes_key)}</div>
        <div class="subtitle">Período completo: ${esc(report?.inicio)} al ${esc(report?.fin)}</div>
      </div>
      <div class="meta">
        <div><strong>Mes:</strong> ${esc(report?.mes_key)}</div>
        <div><strong>Semanas:</strong> S1 a S5</div>
      </div>
    </div>

    <div class="kpis">
      <div class="kpi">
        <div class="kpi-label">Ventas del Mes</div>
        <div class="kpi-value">${esc(money(report?.ingreso || 0))}</div>
        <div class="kpi-sub">CMV: ${esc(money(report?.costo || 0))} (${esc(pct(report?.cmv_pct || 0))})</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Ganancia Bruta</div>
        <div class="kpi-value">${esc(money(report?.ganancia_bruta || 0))}</div>
        <div class="kpi-sub">Margen Bruto: ${esc(pct(report?.margen_bruto_pct || 0))}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Gastos Registrados</div>
        <div class="kpi-value">${esc(money(report?.gastos_total || 0))}</div>
        <div class="kpi-sub">Fudo: ${esc(money(report?.gastos_fudo_total || 0))} · Virt: ${esc(money(report?.gastos_virtuales_total || 0))}</div>
      </div>
      <div class="kpi accent">
        <div class="kpi-label">Resultado Neto / Caja</div>
        <div class="kpi-value">${esc(money(report?.ganancia_caja || 0))}</div>
        <div class="kpi-sub">Neto Op: ${esc(money(report?.ganancia_neta || 0))}</div>
      </div>
    </div>

    <div class="section">
      <h2 class="section-title">Evolución por Semana (S1 a S5)</h2>
      <table>
        <thead>
          <tr>
            <th>Semana</th>
            <th class="num">Ventas</th>
            <th class="num">CMV</th>
            <th class="num">Ganancia Bruta</th>
            <th class="num">CMV %</th>
            <th class="num">Gastos</th>
            <th class="num">Flujo Caja</th>
          </tr>
        </thead>
        <tbody>
          ${weeks
            .map(
              (w) => `<tr>
                <td class="bold">${esc(w.label)}</td>
                <td class="num bold">${esc(money(w.ingreso))}</td>
                <td class="num">${esc(money(w.costo))}</td>
                <td class="num">${esc(money(w.ganancia_bruta))}</td>
                <td class="num">${esc(pct(w.cmv_pct))}</td>
                <td class="num">${esc(money(w.gastos_total))}</td>
                <td class="num bold">${esc(money(w.ganancia_caja))}</td>
              </tr>`
            )
            .join("")}
        </tbody>
      </table>
    </div>

    <div class="section">
      <h2 class="section-title">Discriminación de Gastos del Mes</h2>
      <div class="split-grid">
        <div class="mini-card">
          <div class="mini-title">Gastos Fudo (Proveedores)</div>
          <div class="mini-val">${esc(money(report?.gastos_fudo_total || 0))}</div>
          <div class="kpi-sub">${esc(report?.gastos?.fudo_count || 0)} comprobantes</div>
        </div>
        <div class="mini-card">
          <div class="mini-title">Gastos Virtuales (Bancos / Billeteras)</div>
          <div class="mini-val">${esc(money(report?.gastos_virtuales_total || 0))}</div>
          <div class="kpi-sub">${esc(report?.gastos?.virtual_count || 0)} movimientos</div>
        </div>
        <div class="mini-card">
          <div class="mini-title">Estructura Fija / Balance</div>
          <div class="mini-val">${esc(money(bal ? bal.resumen?.total_general_sin_duplicar || 0 : report?.gastos_fijos || 0))}</div>
          <div class="kpi-sub">${bal ? `Sueldos ${money(bal.sueldos?.total || 0)} · Extras ${money(bal.gastos_extras?.total_planilla || 0)}` : "Fijos cargados en DB"}</div>
        </div>
      </div>
      ${
        virtWallets.length > 0
          ? `<table style="margin-bottom:10px;">
              <thead><tr><th>Billetera / Banco</th><th class="num">Movs</th><th class="num">%</th><th class="num">Monto</th></tr></thead>
              <tbody>
                ${virtWallets
                  .map(
                    (w) =>
                      `<tr><td>${esc(w.billetera)}</td><td class="num">${esc(w.items)}</td><td class="num">${esc(pct(w.pct))}</td><td class="num bold">${esc(money(w.monto))}</td></tr>`
                  )
                  .join("")}
              </tbody>
            </table>`
          : ""
      }
      ${
        gastosPorCat.length > 0
          ? `<table>
              <thead><tr><th>Categoría / Rubro</th><th>Tipo</th><th class="num">Ítems</th><th class="num">%</th><th class="num">Monto</th></tr></thead>
              <tbody>
                ${gastosPorCat
                  .map(
                    (g) =>
                      `<tr><td class="bold">${esc(g.categoria)}</td><td class="muted">${g.fijo ? "Estructura Fija" : "Variable / Reposición"}</td><td class="num">${esc(g.items)}</td><td class="num">${esc(pct(g.pct))}</td><td class="num bold">${esc(money(g.monto))}</td></tr>`
                  )
                  .join("")}
              </tbody>
            </table>`
          : ""
      }
    </div>

    ${
      cats.length > 0
        ? `<div class="section">
            <h2 class="section-title">Ventas y CMV % por Categoría del Mes</h2>
            <table>
              <thead><tr><th>Categoría</th><th class="num">Ventas</th><th class="num">CMV</th><th class="num">Ganancia</th><th class="num">CMV %</th></tr></thead>
              <tbody>
                ${cats
                  .map(
                    (c) =>
                      `<tr><td class="bold">${esc(c.categoria)}</td><td class="num">${esc(money(c.ingreso))}</td><td class="num">${esc(money(c.costo))}</td><td class="num">${esc(money(c.ganancia))}</td><td class="num bold">${esc(pct(c.cmv_pct))}</td></tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>`
        : ""
    }

    ${
      narrativa.length > 0
        ? `<div class="section">
            <h2 class="section-title">Resumen Ejecutivo</h2>
            <div class="notes">
              ${narrativa.map((l) => `<p>• ${esc(l.replace(/\*\*/g, ""))}</p>`).join("")}
            </div>
          </div>`
        : ""
    }
  `;

  openPrintDocument(title, html);
}
