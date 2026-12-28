"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  Download,
  FileDown,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  Receipt,
  CreditCard,
  Building,
  Sparkles,
} from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { money, pct } from "@/lib/format";
import { exportMonthlyClosePdf } from "@/lib/export/pdf-report";

export function MensualSection() {
  const [monthKey, setMonthKey] = useState<string>("");
  const [report, setReport] = useState<Record<string, any> | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncingFudo, setSyncingFudo] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const [showFudoDetail, setShowFudoDetail] = useState(false);
  const [showVirtualDetail, setShowVirtualDetail] = useState(false);
  const [showMonthlyExpenses, setShowMonthlyExpenses] = useState(false);
  const monthCacheRef = useRef<Map<string, Record<string, any>>>(new Map());

  async function loadMonth(mk?: string, forceRefresh = false) {
    if (forceRefresh) {
      monthCacheRef.current.clear();
    } else if (mk && monthCacheRef.current.has(mk)) {
      const hit = monthCacheRef.current.get(mk)!;
      setReport(hit);
      setMonthKey(hit.mes_key);
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (mk) qs.set("key", mk);
      if (forceRefresh) qs.set("refresh", "1");
      const q = qs.toString() ? `?${qs.toString()}` : "";
      const res = await fetch(`/api/month${q}`, { cache: "no-store" });
      const json = await res.json();
      if (json.ok) {
        if (json.mes_key) monthCacheRef.current.set(json.mes_key, json);
        setReport(json);
        setMonthKey(json.mes_key);
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadMonth();
  }, []);

  async function handleSyncFudoMonth() {
    if (!report?.inicio || !report?.fin) return;
    setSyncingFudo(true);
    setSyncMsg(null);
    try {
      const res = await fetch("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "fudo",
          desde: report.inicio,
          hasta: report.fin,
          mes: monthKey,
        }),
      });
      const json = await res.json();
      if (json.ok && json.fudo?.ok) {
        await loadMonth(monthKey, true);
        const expCount =
          Number(json.fudo?.fudo_insumos || 0) +
          Number(json.fudo?.caja_principal || 0) +
          Number(json.fudo?.caja_grande || 0);
        const warnText = json.fudo?.expenses_warning || json.fudo?.warning || "";
        const st = json.fudo?.expenses_stats;
        const debugSuffix =
          expCount === 0 && st
            ? ` [raw:${st.total_fetched ?? 0} fecha:${st.by_date ?? 0} reg:${st.by_created_at ?? 0} rgo:${st.skipped_range ?? 0} cero:${st.skipped_zero ?? 0}]`
            : "";
        const expWarn = warnText ? ` (aviso: ${warnText})` : "";
        const pgWarn = json.fudo?.pg_error ? ` (Neon: ${json.fudo.pg_error})` : "";
        setSyncMsg(
          `Fudo sincronizado para ${report.label}: ${json.fudo?.sales_closed ?? 0} ventas y ${expCount} gastos del ${report.inicio} al ${report.fin} actualizados en Neon DB.${debugSuffix}${expWarn}${pgWarn}`
        );
      } else {
        setSyncMsg(
          json.fudo?.message || json.error || "No se pudo sincronizar Fudo."
        );
      }
    } finally {
      setSyncingFudo(false);
    }
  }

  if (loading && !report) {
    return (
      <Card>
        <CardContent className="p-8 text-center text-sm text-muted-foreground">
          Cargando cierre mensual...
        </CardContent>
      </Card>
    );
  }

  const weeks: Array<any> = report?.semanas || [];
  const monthsAvail: Array<{ key: string; label: string }> =
    report?.meses_disponibles || [];
  const gastosPorCat: Array<any> = report?.gastos?.por_categoria || [];
  const fudoItems: Array<any> = report?.gastos?.fudo_items || [];
  const virtualWallets: Array<any> = report?.gastos?.virtual_por_billetera || [];
  const virtualItems: Array<any> = report?.gastos?.virtual_items || [];
  const bal = report?.balance_mensual || null;
  const narrativa: string[] = report?.narrativa || [];

  return (
    <div
      className={`space-y-5 transition-opacity duration-150 ${
        loading ? "opacity-70" : "opacity-100"
      }`}
    >
      {/* 1. Cabecera Ejecutiva + Exportar PDF / CSV + Sincronizar Fudo del Mes */}
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle className="text-base font-bold">
              Cierre Mensual: {report?.label}
            </CardTitle>
            <CardDescription className="text-xs mt-1">
              Consolidado de las 5 semanas ({report?.inicio} al {report?.fin})
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={monthKey}
              onChange={(e) => loadMonth(e.target.value)}
              className="h-9 rounded-md border border-input bg-background px-3 text-xs font-medium"
            >
              {monthsAvail.map((m) => (
                <option key={m.key} value={m.key}>
                  {m.label} ({m.key})
                </option>
              ))}
            </select>
            <Button
              size="sm"
              onClick={() => report && exportMonthlyClosePdf(report)}
            >
              <FileDown className="h-4 w-4" />
              Exportar PDF
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={syncingFudo}
              onClick={handleSyncFudoMonth}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${syncingFudo ? "animate-spin" : ""}`}
              />
              {syncingFudo ? "Sincronizando..." : "Traer Fudo del Mes"}
            </Button>
            <Button variant="outline" size="sm" asChild>
              <a
                href={`/api/export/month.csv?key=${encodeURIComponent(monthKey)}`}
                download
              >
                <Download className="h-4 w-4" />
                CSV
              </a>
            </Button>
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          {syncMsg && (
            <div className="rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-xs text-primary font-medium">
              {syncMsg}
            </div>
          )}

          {/* 4 KPIs principales */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-lg border p-3">
              <span className="text-xs text-muted-foreground block">
                Ventas del Mes
              </span>
              <span className="text-lg font-bold">
                {money(report?.ingreso || 0)}
              </span>
            </div>
            <div className="rounded-lg border p-3">
              <span className="text-xs text-muted-foreground block">
                Ganancia Bruta
              </span>
              <span className="text-lg font-bold">
                {money(report?.ganancia_bruta || 0)}
              </span>
              <span className="text-[11px] text-muted-foreground block mt-0.5">
                CMV: {money(report?.costo || 0)} ({pct(report?.cmv_pct || 0)})
              </span>
            </div>
            <div className="rounded-lg border p-3">
              <span className="text-xs text-muted-foreground block">
                Gastos Consolidados
              </span>
              <span className="text-lg font-bold">
                {money(report?.gastos_total || 0)}
              </span>
              <span className="text-[11px] text-muted-foreground block mt-0.5">
                Fudo: {money(report?.gastos_fudo_total || 0)} · Virt:{" "}
                {money(report?.gastos_virtuales_total || 0)}
              </span>
            </div>
            <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-3">
              <span className="text-xs text-emerald-700 dark:text-emerald-400 font-medium block">
                Flujo Caja Neto
              </span>
              <span className="text-lg font-bold text-emerald-600 dark:text-emerald-400">
                {money(report?.ganancia_caja || 0)}
              </span>
              <span className="text-[11px] text-muted-foreground block mt-0.5">
                Neto Op: {money(report?.ganancia_neta || 0)}
              </span>
            </div>
          </div>

          {/* Tabla limpia de las 5 semanas S1..S5 */}
          <div className="rounded-md border overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Semana</TableHead>
                  <TableHead className="text-right">Ventas</TableHead>
                  <TableHead className="text-right">CMV</TableHead>
                  <TableHead className="text-right">Ganancia Bruta</TableHead>
                  <TableHead className="text-right">CMV %</TableHead>
                  <TableHead className="text-right">Gastos</TableHead>
                  <TableHead className="text-right">Flujo Caja</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {weeks.map((w) => (
                  <TableRow key={w.semana_key}>
                    <TableCell className="font-medium text-xs">
                      {w.label}
                    </TableCell>
                    <TableCell className="text-right font-semibold text-xs">
                      {money(w.ingreso)}
                    </TableCell>
                    <TableCell className="text-right text-xs">
                      {money(w.costo)}
                    </TableCell>
                    <TableCell className="text-right text-xs">
                      {money(w.ganancia_bruta)}
                    </TableCell>
                    <TableCell className="text-right text-xs">
                      {pct(w.cmv_pct)}
                    </TableCell>
                    <TableCell className="text-right text-xs">
                      {money(w.gastos_total)}
                    </TableCell>
                    <TableCell className="text-right font-semibold text-xs">
                      {money(w.ganancia_caja)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      {/* 2. Resumen Ejecutivo de Conclusiones */}
      {narrativa.length > 0 && (
        <Card className="border-primary/20 bg-muted/20">
          <CardHeader className="py-3 px-4">
            <CardTitle className="text-sm font-semibold flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-primary" />
              Resumen Ejecutivo del Mes
            </CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-4 pt-0 space-y-1.5 text-xs">
            {narrativa.map((line, i) => (
              <p key={i} className="leading-relaxed">
                {line.replace(/\*\*/g, "")}
              </p>
            ))}
          </CardContent>
        </Card>
      )}

      {/* 3. Discriminación clara de Gastos del Mes: Fudo vs Virtuales vs Balance/Fijos */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted-foreground">
                Gastos Fudo (Proveedores)
              </span>
              <Receipt className="h-4 w-4 text-primary" />
            </div>
            <div className="mt-1.5 text-xl font-bold">
              {money(report?.gastos_fudo_total || 0)}
            </div>
            <span className="text-[11px] text-muted-foreground">
              {report?.gastos?.fudo_count || 0} comprobantes en el mes
            </span>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted-foreground">
                Gastos Virtuales (Bancos / Billeteras)
              </span>
              <CreditCard className="h-4 w-4 text-blue-500" />
            </div>
            <div className="mt-1.5 text-xl font-bold">
              {money(report?.gastos_virtuales_total || 0)}
            </div>
            <span className="text-[11px] text-muted-foreground">
              {report?.gastos?.virtual_count || 0} movimientos virtuales
            </span>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted-foreground">
                {bal ? "Balance Mensual (Sueldos + Fijos + Extras)" : "Estructura Fija"}
              </span>
              <Building className="h-4 w-4 text-amber-500" />
            </div>
            <div className="mt-1.5 text-xl font-bold">
              {money(
                bal
                  ? bal.resumen?.total_general_sin_duplicar || 0
                  : report?.gastos_fijos || 0
              )}
            </div>
            <span className="text-[11px] text-muted-foreground">
              {bal
                ? `Sueldos ${money(bal.sueldos?.total || 0)} · Extras ${money(
                    bal.gastos_extras?.total_planilla || 0
                  )}`
                : "Conectá Balance Mensual en Gastos y Cajas"}
            </span>
          </CardContent>
        </Card>
      </div>

      {/* 4. Desplegable: Detalle de Gastos Fudo del Mes */}
      <Card>
        <button
          type="button"
          onClick={() => setShowFudoDetail(!showFudoDetail)}
          className="flex w-full items-center justify-between p-4 text-left"
        >
          <div>
            <div className="text-sm font-semibold">
              Detalle de Gastos Fudo ({fudoItems.length} comprobantes)
            </div>
            <div className="text-xs text-muted-foreground">
              Compras a proveedores sincronizadas desde Fudo para {report?.label}
            </div>
          </div>
          <Badge variant="outline" className="gap-1 text-xs">
            {showFudoDetail ? "Ocultar" : "Ver detalle"}
            {showFudoDetail ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </Badge>
        </button>
        {showFudoDetail && (
          <CardContent className="border-t pt-4">
            {fudoItems.length > 0 ? (
              <div className="rounded-md border overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Fecha</TableHead>
                      <TableHead>Proveedor</TableHead>
                      <TableHead>Categoría</TableHead>
                      <TableHead className="text-right">Monto</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {fudoItems.map((it, idx) => (
                      <TableRow key={idx}>
                        <TableCell className="text-xs whitespace-nowrap">
                          {it.fecha}
                        </TableCell>
                        <TableCell className="text-xs font-semibold">
                          {it.proveedor}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {it.categoria}
                        </TableCell>
                        <TableCell className="text-right text-xs font-bold">
                          {money(it.monto)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <div className="p-6 text-center text-xs text-muted-foreground border rounded-md space-y-2">
                <div>
                  No hay gastos de Fudo cargados para {report?.label}.
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={syncingFudo}
                  onClick={handleSyncFudoMonth}
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${syncingFudo ? "animate-spin" : ""}`}
                  />
                  Traer Gastos Fudo de {report?.label}
                </Button>
              </div>
            )}
          </CardContent>
        )}
      </Card>

      {/* 5. Desplegable: Detalle de Gastos Virtuales del Mes */}
      <Card>
        <button
          type="button"
          onClick={() => setShowVirtualDetail(!showVirtualDetail)}
          className="flex w-full items-center justify-between p-4 text-left"
        >
          <div>
            <div className="text-sm font-semibold">
              Gastos Virtuales del Mes ({virtualItems.length} movimientos)
            </div>
            <div className="text-xs text-muted-foreground">
              Pagos efectuados por billeteras virtuales y bancos
            </div>
          </div>
          <Badge variant="outline" className="gap-1 text-xs">
            {showVirtualDetail ? "Ocultar" : "Ver detalle"}
            {showVirtualDetail ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </Badge>
        </button>
        {showVirtualDetail && (
          <CardContent className="border-t pt-4 space-y-3">
            {virtualWallets.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {virtualWallets.map((w) => (
                  <Badge
                    key={w.billetera}
                    variant="secondary"
                    className="text-xs py-1 px-2.5"
                  >
                    {w.billetera}: <strong className="ml-1">{money(w.monto)}</strong> (
                    {w.items})
                  </Badge>
                ))}
              </div>
            )}
            {virtualItems.length > 0 ? (
              <div className="rounded-md border overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Fecha</TableHead>
                      <TableHead>Proveedor / Concepto</TableHead>
                      <TableHead>Billetera / Banco</TableHead>
                      <TableHead className="text-right">Monto</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {virtualItems.map((v, idx) => (
                      <TableRow key={idx}>
                        <TableCell className="text-xs whitespace-nowrap">
                          {v.fecha}
                        </TableCell>
                        <TableCell className="text-xs font-semibold">
                          {v.proveedor}
                        </TableCell>
                        <TableCell className="text-xs">
                          <Badge variant="outline" className="text-[10px]">
                            {v.billetera}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right text-xs font-bold">
                          {money(v.monto)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <div className="p-6 text-center text-xs text-muted-foreground border rounded-md">
                Sin gastos virtuales cargados para {report?.label}. Conectá tu
                planilla desde <strong>Gastos y Cajas → Gastos Virtuales</strong>.
              </div>
            )}
          </CardContent>
        )}
      </Card>

      {/* 6. Desplegable: Gastos Mensuales por Rubro */}
      <Card>
        <button
          type="button"
          onClick={() => setShowMonthlyExpenses(!showMonthlyExpenses)}
          className="flex w-full items-center justify-between p-4 text-left"
        >
          <div>
            <div className="text-sm font-semibold">
              Gastos del Mes por Categoría ({gastosPorCat.length} rubros)
            </div>
            <div className="text-xs text-muted-foreground">
              Distribución consolidada entre reposición de mercadería, gastos
              virtuales y estructura fija
            </div>
          </div>
          <Badge variant="outline" className="gap-1 text-xs">
            {showMonthlyExpenses ? "Ocultar" : "Ver rubros"}
            {showMonthlyExpenses ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </Badge>
        </button>
        {showMonthlyExpenses && (
          <CardContent className="border-t pt-4">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Categoría</TableHead>
                  <TableHead>Tipo</TableHead>
                  <TableHead className="text-right">Comprobantes</TableHead>
                  <TableHead className="text-right">% s/ Gastos</TableHead>
                  <TableHead className="text-right">Monto</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {gastosPorCat.map((g, i) => (
                  <TableRow key={i}>
                    <TableCell className="font-medium text-xs">
                      {g.categoria}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {g.fijo ? "Estructura Fija" : "Reposición / Variable"}
                    </TableCell>
                    <TableCell className="text-right text-xs">
                      {g.items}
                    </TableCell>
                    <TableCell className="text-right text-xs">
                      {pct(g.pct)}
                    </TableCell>
                    <TableCell className="text-right font-semibold text-xs">
                      {money(g.monto)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        )}
      </Card>
    </div>
  );
}
