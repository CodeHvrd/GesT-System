"use client";

import React, { useEffect, useState } from "react";
import {
  FileSpreadsheet,
  RefreshCw,
  Users,
  Building,
  Sparkles,
  ListChecks,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Upload,
  AlertTriangle,
  CheckCircle2,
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
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { money, pct } from "@/lib/format";
import { todayArgIso } from "@/lib/dates";

interface BalanceMensualPanelProps {
  defaultMesKey?: string;
}

export function BalanceMensualPanel({
  defaultMesKey,
}: BalanceMensualPanelProps) {
  const [mesKey, setMesKey] = useState<string>(
    defaultMesKey || todayArgIso().slice(0, 7)
  );
  const [sheetUrl, setSheetUrl] = useState<string>("");
  const [tabName, setTabName] = useState<string>("");
  const [csvText, setCsvText] = useState<string>("");
  const [showConfig, setShowConfig] = useState<boolean>(false);
  const [showCsvPaste, setShowCsvPaste] = useState<boolean>(false);

  const [report, setReport] = useState<any>(null);
  const [availableMonths, setAvailableMonths] = useState<string[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [syncing, setSyncing] = useState<boolean>(false);
  const [status, setStatus] = useState<{
    type: "ok" | "error";
    msg: string;
  } | null>(null);

  // Desplegables limpios para no saturar la vista
  const [openSueldos, setOpenSueldos] = useState<boolean>(true);
  const [openFijos, setOpenFijos] = useState<boolean>(true);
  const [openExtras, setOpenExtras] = useState<boolean>(false);
  const [openMovimientos, setOpenMovimientos] = useState<boolean>(false);

  const [expandedEmp, setExpandedEmp] = useState<Record<string, boolean>>({});
  const [expandedFijoCat, setExpandedFijoCat] = useState<
    Record<string, boolean>
  >({});
  const [expandedExtraCat, setExpandedExtraCat] = useState<
    Record<string, boolean>
  >({});

  async function loadSnapshot(targetMes?: string) {
    setLoading(true);
    try {
      const qs = targetMes ? `?mes=${encodeURIComponent(targetMes)}` : "";
      const res = await fetch(`/api/balance-mensual${qs}`);
      const json = await res.json();
      if (json.ok) {
        setReport(json.report || null);
        setAvailableMonths(json.available_months || []);
        if (json.configured_url) setSheetUrl(json.configured_url);
        if (!json.configured_url && !json.report) {
          setShowConfig(true);
        }
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadSnapshot(mesKey);
  }, [mesKey]);

  async function handleSync(e?: React.FormEvent) {
    if (e) e.preventDefault();
    setSyncing(true);
    setStatus(null);
    try {
      const res = await fetch("/api/balance-mensual", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mes: mesKey,
          sheet_url: sheetUrl.trim() || undefined,
          tab_name: tabName.trim() || undefined,
          csv_text: showCsvPaste && csvText.trim() ? csvText : undefined,
        }),
      });
      const json = await res.json();
      if (res.ok && json.ok) {
        setReport(json.report);
        setAvailableMonths(json.available_months || []);
        setShowConfig(false);
        setShowCsvPaste(false);
        setCsvText("");
        setStatus({
          type: "ok",
          msg: `Balance Mensual "${json.report.hoja_nombre}" procesado: ${json.report.sueldos.empleados.length} empleados, ${json.report.gastos_fijos.items.length} gastos fijos y ${json.report.gastos_extras.items.length} gastos extras.`,
        });
      } else {
        setStatus({
          type: "error",
          msg: json.error || "No se pudo sincronizar el Balance Mensual.",
        });
      }
    } catch (err) {
      setStatus({
        type: "error",
        msg: `Error de red: ${(err as Error).message}`,
      });
    } finally {
      setSyncing(false);
    }
  }

  const resumen = report?.resumen || {};
  const sueldos = report?.sueldos || { total: 0, empleados: [] };
  const fijos = report?.gastos_fijos || {
    total_planilla: 0,
    total_operativos_sin_sueldos: 0,
    total_sueldos_en_fijos: 0,
    por_categoria: [],
  };
  const extras = report?.gastos_extras || {
    total_planilla: 0,
    por_categoria: [],
  };
  const movs = report?.movimientos_detallados || {
    total_monto: 0,
    aclaraciones: [],
    con_monto: [],
  };

  return (
    <div className="space-y-4">
      {/* Encabezado y conexión a la planilla BALANCE MENSUAL */}
      <Card className="border-primary/25">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-base font-bold flex items-center gap-2">
                <FileSpreadsheet className="h-4 w-4 text-primary" />
                <span>Balance Mensual</span>
                {report?.hoja_nombre && (
                  <Badge variant="secondary" className="text-[10px]">
                    {report.hoja_nombre}
                  </Badge>
                )}
              </CardTitle>
              <CardDescription className="text-xs mt-1">
                Separa automáticamente Sueldos (fila Total por empleado), Gastos
                Fijos y Gastos Extras por categoría, y Movimientos Detallados.
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="month"
                value={mesKey}
                onChange={(e) => setMesKey(e.target.value)}
                className="h-8 w-36 text-xs"
              />
              {sheetUrl && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    className="h-8 text-xs gap-1"
                    disabled={syncing}
                    onClick={() => handleSync()}
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`}
                    />
                    {syncing ? "Sincronizando..." : "Sincronizar"}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8 text-xs"
                    asChild
                  >
                    <a href={sheetUrl} target="_blank" rel="noreferrer">
                      <ExternalLink className="h-3.5 w-3.5" />
                      Abrir Sheet
                    </a>
                  </Button>
                </>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                onClick={() => setShowConfig(!showConfig)}
              >
                {showConfig ? "Ocultar Link" : "Configurar Link / CSV"}
              </Button>
            </div>
          </div>
        </CardHeader>

        {showConfig && (
          <CardContent className="border-t pt-4 space-y-3">
            <form onSubmit={handleSync} className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="space-y-1 sm:col-span-2">
                  <label className="text-xs font-medium">
                    URL de Google Sheets — BALANCE MENSUAL
                  </label>
                  <Input
                    value={sheetUrl}
                    onChange={(e) => setSheetUrl(e.target.value)}
                    placeholder="https://docs.google.com/spreadsheets/d/.../edit#gid=..."
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium">
                    Nombre de pestaña (opcional)
                  </label>
                  <Input
                    value={tabName}
                    onChange={(e) => setTabName(e.target.value)}
                    placeholder="Ej. NOVIEMBRE 26 (auto por mes)"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs text-muted-foreground"
                  onClick={() => setShowCsvPaste(!showCsvPaste)}
                >
                  <Upload className="h-3.5 w-3.5 mr-1" />
                  {showCsvPaste
                    ? "Usar Google Sheet en vivo"
                    : "O pegar CSV exportado del Balance Mensual"}
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={syncing || (!sheetUrl.trim() && !csvText.trim())}
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`}
                  />
                  {syncing ? "Procesando..." : "Guardar y Procesar Balance"}
                </Button>
              </div>

              {showCsvPaste && (
                <textarea
                  value={csvText}
                  onChange={(e) => setCsvText(e.target.value)}
                  rows={5}
                  placeholder="Pegá aquí el CSV descargado desde Archivo -> Descargar -> Valores separados por comas (.csv) de BALANCE MENSUAL..."
                  className="w-full rounded-md border bg-background p-2 font-mono text-xs"
                />
              )}
            </form>
          </CardContent>
        )}
      </Card>

      {status && (
        <div
          className={`flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-xs font-medium ${
            status.type === "error"
              ? "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300"
              : "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
          }`}
        >
          {status.type === "error" ? (
            <AlertTriangle className="h-4 w-4 shrink-0" />
          ) : (
            <CheckCircle2 className="h-4 w-4 shrink-0" />
          )}
          <span>{status.msg}</span>
        </div>
      )}

      {availableMonths.length > 1 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-muted-foreground">Meses cargados:</span>
          {availableMonths.map((m) => (
            <Button
              key={m}
              type="button"
              variant={m === mesKey ? "default" : "outline"}
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={() => setMesKey(m)}
            >
              {m}
            </Button>
          ))}
        </div>
      )}

      {loading && !report ? (
        <div className="rounded-lg border p-8 text-center text-xs text-muted-foreground">
          Cargando Balance Mensual...
        </div>
      ) : !report ? (
        <div className="rounded-lg border border-dashed p-8 text-center space-y-2">
          <p className="text-sm font-medium">
            Todavía no conectaste el Google Sheet de Balance Mensual para{" "}
            {mesKey}
          </p>
          <p className="text-xs text-muted-foreground max-w-lg mx-auto">
            Pegá arriba el link de tu planilla <strong>BALANCE MENSUAL</strong>{" "}
            (con permiso &ldquo;Cualquier persona con el enlace puede ver&rdquo;)
            o pegá su CSV y tocá <strong>Guardar y Procesar Balance</strong>.
          </p>
        </div>
      ) : (
        <>
          {/* 4 KPIs discriminados sin doble conteo */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Card>
              <CardContent className="p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-muted-foreground">
                    Sueldos (Fila Total)
                  </span>
                  <Users className="h-4 w-4 text-primary" />
                </div>
                <div className="mt-1.5 text-xl font-bold">
                  {money(sueldos.total || 0)}
                </div>
                <span className="text-[11px] text-muted-foreground">
                  {sueldos.empleados.length} empleados
                </span>
              </CardContent>
            </Card>

            <Card>
              <CardContent className="p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-muted-foreground">
                    Gastos Fijos (Sin Sueldos)
                  </span>
                  <Building className="h-4 w-4 text-blue-500" />
                </div>
                <div className="mt-1.5 text-xl font-bold">
                  {money(fijos.total_operativos_sin_sueldos || 0)}
                </div>
                <span className="text-[11px] text-muted-foreground">
                  Total planilla c/ sueldos: {money(fijos.total_planilla || 0)}
                </span>
              </CardContent>
            </Card>

            <Card>
              <CardContent className="p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-muted-foreground">
                    Gastos Extras
                  </span>
                  <Sparkles className="h-4 w-4 text-amber-500" />
                </div>
                <div className="mt-1.5 text-xl font-bold">
                  {money(extras.total_planilla || 0)}
                </div>
                <span className="text-[11px] text-muted-foreground">
                  {extras.por_categoria.length} categorías
                </span>
              </CardContent>
            </Card>

            <Card>
              <CardContent className="p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-muted-foreground">
                    Movimientos Detallados
                  </span>
                  <ListChecks className="h-4 w-4 text-emerald-500" />
                </div>
                <div className="mt-1.5 text-xl font-bold">
                  {money(movs.total_monto || 0)}
                </div>
                <span className="text-[11px] text-muted-foreground">
                  {movs.con_monto.length} pagos · {movs.aclaraciones.length}{" "}
                  aclaraciones
                </span>
              </CardContent>
            </Card>
          </div>

          {/* 1. Sueldos por Empleado (Fila Total) */}
          <Card>
            <CardHeader
              className="py-3 cursor-pointer select-none"
              onClick={() => setOpenSueldos(!openSueldos)}
            >
              <div className="flex items-center justify-between">
                <CardTitle className="text-sm font-semibold flex items-center gap-2">
                  {openSueldos ? (
                    <ChevronDown className="h-4 w-4 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-muted-foreground" />
                  )}
                  <Users className="h-4 w-4 text-primary" />
                  <span>
                    Sueldos por Empleado — Fila Total ({sueldos.empleados.length}
                    )
                  </span>
                </CardTitle>
                <Badge variant="secondary" className="text-xs font-bold">
                  {money(sueldos.total || 0)}
                </Badge>
              </div>
            </CardHeader>
            {openSueldos && (
              <CardContent className="pt-0">
                <div className="rounded-md border overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-8"></TableHead>
                        <TableHead>Empleado</TableHead>
                        <TableHead className="text-center">
                          Pagos / Adelantos
                        </TableHead>
                        <TableHead className="text-right">
                          % del Total
                        </TableHead>
                        <TableHead className="text-right">
                          Total Mensual
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {sueldos.empleados.map((emp: any) => {
                        const isOpen = !!expandedEmp[emp.empleado];
                        return (
                          <React.Fragment key={emp.empleado}>
                            <TableRow
                              className="cursor-pointer hover:bg-muted/50"
                              onClick={() =>
                                setExpandedEmp((p) => ({
                                  ...p,
                                  [emp.empleado]: !p[emp.empleado],
                                }))
                              }
                            >
                              <TableCell className="text-center p-2">
                                {emp.adelantos?.length > 0 ? (
                                  isOpen ? (
                                    <ChevronDown className="h-3.5 w-3.5 text-muted-foreground mx-auto" />
                                  ) : (
                                    <ChevronRight className="h-3.5 w-3.5 text-muted-foreground mx-auto" />
                                  )
                                ) : null}
                              </TableCell>
                              <TableCell className="font-semibold text-xs">
                                {emp.empleado}
                              </TableCell>
                              <TableCell className="text-center text-xs text-muted-foreground">
                                {emp.adelantos_count}
                              </TableCell>
                              <TableCell className="text-right text-xs text-muted-foreground">
                                {pct(
                                  sueldos.total > 0
                                    ? emp.total / sueldos.total
                                    : 0
                                )}
                              </TableCell>
                              <TableCell className="text-right text-xs font-bold">
                                {money(emp.total)}
                              </TableCell>
                            </TableRow>
                            {isOpen && emp.adelantos?.length > 0 && (
                              <TableRow className="bg-muted/25 hover:bg-muted/25">
                                <TableCell colSpan={5} className="py-2 px-8">
                                  <div className="flex flex-wrap gap-2 text-[11px]">
                                    {emp.adelantos.map(
                                      (a: any, idx: number) => (
                                        <span
                                          key={idx}
                                          className="rounded border bg-background px-2 py-1"
                                        >
                                          <span className="text-muted-foreground mr-1">
                                            {a.fecha}:
                                          </span>
                                          <strong>{money(a.monto)}</strong>
                                        </span>
                                      )
                                    )}
                                  </div>
                                </TableCell>
                              </TableRow>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              </CardContent>
            )}
          </Card>

          {/* 2. Gastos Fijos por Categoría */}
          <Card>
            <CardHeader
              className="py-3 cursor-pointer select-none"
              onClick={() => setOpenFijos(!openFijos)}
            >
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="text-sm font-semibold flex items-center gap-2">
                  {openFijos ? (
                    <ChevronDown className="h-4 w-4 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-muted-foreground" />
                  )}
                  <Building className="h-4 w-4 text-blue-500" />
                  <span>
                    Gastos Fijos por Categoría ({fijos.por_categoria.length})
                  </span>
                </CardTitle>
                <div className="flex items-center gap-2">
                  <Badge variant="outline" className="text-xs">
                    Operativos: {money(fijos.total_operativos_sin_sueldos || 0)}
                  </Badge>
                  <Badge variant="secondary" className="text-xs font-bold">
                    Total Planilla: {money(fijos.total_planilla || 0)}
                  </Badge>
                </div>
              </div>
            </CardHeader>
            {openFijos && (
              <CardContent className="pt-0 space-y-2">
                {fijos.por_categoria.map((cat: any) => {
                  const isOpen = !!expandedFijoCat[cat.categoria];
                  return (
                    <div
                      key={cat.categoria}
                      className="rounded-md border overflow-hidden"
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedFijoCat((p) => ({
                            ...p,
                            [cat.categoria]: !p[cat.categoria],
                          }))
                        }
                        className="w-full flex items-center justify-between px-3 py-2.5 text-xs hover:bg-muted/40 transition-colors"
                      >
                        <div className="flex items-center gap-2">
                          {isOpen ? (
                            <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                          )}
                          <span className="font-semibold">{cat.categoria}</span>
                          <Badge variant="outline" className="text-[10px]">
                            {cat.items.length} ítems
                          </Badge>
                          {cat.es_sueldo && (
                            <Badge variant="warning" className="text-[10px]">
                              Incluye sueldos
                            </Badge>
                          )}
                        </div>
                        <div className="flex items-center gap-3">
                          <span className="text-muted-foreground">
                            {pct(cat.pct)}
                          </span>
                          <span className="font-bold">{money(cat.total)}</span>
                        </div>
                      </button>
                      {isOpen && (
                        <div className="border-t bg-muted/20 divide-y text-xs">
                          {cat.items.map((it: any, idx: number) => (
                            <div
                              key={idx}
                              className="flex items-center justify-between px-4 py-1.5"
                            >
                              <span>{it.concepto}</span>
                              <span className="font-semibold">
                                {money(it.monto)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </CardContent>
            )}
          </Card>

          {/* 3. Gastos Extras por Categoría */}
          <Card>
            <CardHeader
              className="py-3 cursor-pointer select-none"
              onClick={() => setOpenExtras(!openExtras)}
            >
              <div className="flex items-center justify-between">
                <CardTitle className="text-sm font-semibold flex items-center gap-2">
                  {openExtras ? (
                    <ChevronDown className="h-4 w-4 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-muted-foreground" />
                  )}
                  <Sparkles className="h-4 w-4 text-amber-500" />
                  <span>
                    Gastos Extras por Categoría ({extras.por_categoria.length})
                  </span>
                </CardTitle>
                <Badge variant="secondary" className="text-xs font-bold">
                  {money(extras.total_planilla || 0)}
                </Badge>
              </div>
            </CardHeader>
            {openExtras && (
              <CardContent className="pt-0 space-y-2">
                {extras.por_categoria.map((cat: any) => {
                  const isOpen = !!expandedExtraCat[cat.categoria];
                  return (
                    <div
                      key={cat.categoria}
                      className="rounded-md border overflow-hidden"
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedExtraCat((p) => ({
                            ...p,
                            [cat.categoria]: !p[cat.categoria],
                          }))
                        }
                        className="w-full flex items-center justify-between px-3 py-2.5 text-xs hover:bg-muted/40 transition-colors"
                      >
                        <div className="flex items-center gap-2">
                          {isOpen ? (
                            <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                          )}
                          <span className="font-semibold">{cat.categoria}</span>
                          <Badge variant="outline" className="text-[10px]">
                            {cat.items.length} ítems
                          </Badge>
                        </div>
                        <div className="flex items-center gap-3">
                          <span className="text-muted-foreground">
                            {pct(cat.pct)}
                          </span>
                          <span className="font-bold">{money(cat.total)}</span>
                        </div>
                      </button>
                      {isOpen && (
                        <div className="border-t bg-muted/20 divide-y text-xs">
                          {cat.items.map((it: any, idx: number) => (
                            <div
                              key={idx}
                              className="flex items-center justify-between px-4 py-1.5"
                            >
                              <span>{it.concepto}</span>
                              <span className="font-semibold">
                                {money(it.monto)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </CardContent>
            )}
          </Card>

          {/* 4. Movimientos Detallados y Aclaraciones */}
          <Card>
            <CardHeader
              className="py-3 cursor-pointer select-none"
              onClick={() => setOpenMovimientos(!openMovimientos)}
            >
              <div className="flex items-center justify-between">
                <CardTitle className="text-sm font-semibold flex items-center gap-2">
                  {openMovimientos ? (
                    <ChevronDown className="h-4 w-4 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-muted-foreground" />
                  )}
                  <ListChecks className="h-4 w-4 text-emerald-500" />
                  <span>
                    Movimientos Detallados ({movs.con_monto.length} pagos ·{" "}
                    {movs.aclaraciones.length} aclaraciones)
                  </span>
                </CardTitle>
                <Badge variant="secondary" className="text-xs font-bold">
                  {money(movs.total_monto || 0)}
                </Badge>
              </div>
            </CardHeader>
            {openMovimientos && (
              <CardContent className="pt-0 grid grid-cols-1 gap-4 md:grid-cols-2">
                <div className="rounded-md border overflow-hidden">
                  <div className="bg-muted/40 px-3 py-2 text-xs font-semibold">
                    Movimientos con Monto
                  </div>
                  {movs.con_monto.length > 0 ? (
                    <div className="divide-y text-xs">
                      {movs.con_monto.map((m: any, idx: number) => (
                        <div
                          key={idx}
                          className="flex items-center justify-between px-3 py-2"
                        >
                          <span>{m.movimiento}</span>
                          <span className="font-bold">{money(m.monto)}</span>
                        </div>
                      ))}
                      <div className="flex items-center justify-between px-3 py-2 bg-muted/30 font-bold">
                        <span>Total Movimientos</span>
                        <span>{money(movs.total_monto)}</span>
                      </div>
                    </div>
                  ) : (
                    <div className="p-4 text-xs text-muted-foreground text-center">
                      Sin movimientos con monto en esta hoja.
                    </div>
                  )}
                </div>

                <div className="rounded-md border overflow-hidden">
                  <div className="bg-muted/40 px-3 py-2 text-xs font-semibold">
                    Movimientos y Aclaraciones
                  </div>
                  {movs.aclaraciones.length > 0 ? (
                    <div className="divide-y text-xs">
                      {movs.aclaraciones.map((m: any, idx: number) => (
                        <div key={idx} className="px-3 py-2">
                          <div className="font-medium">{m.movimiento}</div>
                          {m.aclaracion && (
                            <div className="text-muted-foreground text-[11px]">
                              {m.aclaracion}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="p-4 text-xs text-muted-foreground text-center">
                      Sin aclaraciones cargadas en esta hoja.
                    </div>
                  )}
                </div>
              </CardContent>
            )}
          </Card>

          {resumen.total_general_sin_duplicar > 0 && (
            <div className="rounded-md border bg-muted/30 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">
                Total Estructura Mensual (Fijos Operativos + Sueldos + Extras,
                sin duplicar sueldos):
              </span>
              <span className="text-sm font-bold">
                {money(resumen.total_general_sin_duplicar)}
              </span>
            </div>
          )}
        </>
      )}
    </div>
  );
}
