"use client";

import React, { useEffect, useState } from "react";
import {
  CreditCard,
  RefreshCw,
  ExternalLink,
  Upload,
  AlertTriangle,
  CheckCircle2,
  Search,
  Download,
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

interface GastosVirtualesPanelProps {
  defaultMesKey?: string;
}

export function GastosVirtualesPanel({
  defaultMesKey,
}: GastosVirtualesPanelProps) {
  const [mesKey, setMesKey] = useState<string>(
    defaultMesKey || todayArgIso().slice(0, 7)
  );
  const [sheetUrl, setSheetUrl] = useState<string>("");
  const [tabName, setTabName] = useState<string>("");
  const [csvText, setCsvText] = useState<string>("");
  const [showConfig, setShowConfig] = useState<boolean>(false);
  const [showCsvPaste, setShowCsvPaste] = useState<boolean>(false);
  const [search, setSearch] = useState<string>("");
  const [walletFilter, setWalletFilter] = useState<string>("todos");

  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [syncing, setSyncing] = useState<boolean>(false);
  const [status, setStatus] = useState<{
    type: "ok" | "error";
    msg: string;
  } | null>(null);

  async function loadData(targetMes?: string) {
    setLoading(true);
    try {
      const qs = targetMes ? `?mes=${encodeURIComponent(targetMes)}` : "";
      const res = await fetch(`/api/gastos-virtuales${qs}`, {
        cache: "no-store",
      });
      const json = await res.json();
      if (json.ok) {
        setData(json);
        if (json.configured_url) setSheetUrl(json.configured_url);
        if (!json.configured_url && (json.count || 0) === 0) {
          setShowConfig(true);
        }
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadData(mesKey);
  }, [mesKey]);

  async function handleSync(e?: React.FormEvent) {
    if (e) e.preventDefault();
    setSyncing(true);
    setStatus(null);
    try {
      const res = await fetch("/api/gastos-virtuales", {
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
        setData(json);
        setShowConfig(false);
        setShowCsvPaste(false);
        setCsvText("");
        setStatus({
          type: "ok",
          msg: `Gastos Virtuales sincronizados para ${json.mes_key}: ${json.count} movimientos por ${money(
            json.total || 0
          )} (ya disponibles en Cierre Semanal y Mensual para todos los usuarios).`,
        });
      } else {
        setStatus({
          type: "error",
          msg: json.error || "No se pudo sincronizar la planilla de Gastos Virtuales.",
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

  function handleDownloadTemplateCsv() {
    const csv = [
      "Fecha,Titular,Billetera / Banco,Categoria,Proveedor / Destinatario,Detalle / Comprobante,Monto",
      "02/12/2026,Leandro,Mercado Pago,Proveedores / Mercadería,Los Gringos,Transferencia factura A 0001-00012345,260662",
      "03/12/2026,Leandro,Banco Provincia,Servicios Públicos,EDEA,Pago boleta luz noviembre,420000",
      "04/12/2026,Ulises,Mercado Pago,Sueldos y Personal,Sacha,Adelanto quincena,150000",
      "05/12/2026,Ulises,Banco Provincia / PeYa,Software y Marketing,Sistema FUDO,Abono mensual,105450",
    ].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "plantilla-gastos-virtuales-gest.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  const wallets: Array<any> = data?.por_billetera || [];
  const cats: Array<any> = data?.por_categoria || [];
  const items: Array<any> = data?.items || [];

  const filteredItems = items.filter((it) => {
    if (walletFilter !== "todos" && it.billetera !== walletFilter) return false;
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return (
      String(it.proveedor || "").toLowerCase().includes(q) ||
      String(it.billetera || "").toLowerCase().includes(q) ||
      String(it.categoria || "").toLowerCase().includes(q) ||
      String(it.descripcion || "").toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-4">
      <Card className="border-primary/25">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-base font-bold flex items-center gap-2">
                <CreditCard className="h-4 w-4 text-primary" />
                <span>Gastos Virtuales (Billeteras y Bancos)</span>
                <Badge variant="secondary" className="text-[10px]">
                  {mesKey}
                </Badge>
              </CardTitle>
              <CardDescription className="text-xs mt-1">
                Pagos efectuados por Mercado Pago, bancos y transferencias. Se
                guardan en Neon DB y se integran automáticamente al Cierre
                Semanal y Mensual.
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
                className="h-8 text-xs gap-1"
                onClick={handleDownloadTemplateCsv}
                title="Descargar plantilla limpia para cargar pagos virtuales 1 por fila"
              >
                <Download className="h-3.5 w-3.5" />
                Plantilla CSV
              </Button>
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
                    URL de Google Sheets — Gastos Virtuales (Billeteras / Bancos)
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
                    : "O pegar CSV exportado"}
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={syncing || (!sheetUrl.trim() && !csvText.trim())}
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`}
                  />
                  {syncing ? "Procesando..." : "Guardar y Sincronizar"}
                </Button>
              </div>

              {showCsvPaste && (
                <textarea
                  value={csvText}
                  onChange={(e) => setCsvText(e.target.value)}
                  rows={5}
                  placeholder="Pegá aquí el CSV con columnas Fecha, Proveedor/Concepto, Billetera/Banco, Categoría, Monto..."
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

      {loading && !data ? (
        <div className="rounded-lg border p-8 text-center text-xs text-muted-foreground">
          Cargando gastos virtuales...
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-lg border border-dashed p-8 text-center space-y-2">
          <p className="text-sm font-medium">
            Sin gastos virtuales cargados para {mesKey}
          </p>
          <p className="text-xs text-muted-foreground max-w-lg mx-auto">
            Pegá arriba el link de tu planilla de <strong>Gastos Virtuales</strong>{" "}
            (Mercado Pago, Bancos, Transferencias) o pasamelo por chat para dejarlo fijo por defecto.
          </p>
        </div>
      ) : (
        <>
          {/* Resumen por Billetera / Banco */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Card className="border-primary/30 bg-primary/5">
              <CardContent className="p-4">
                <span className="text-xs text-primary font-semibold">
                  Total Gastos Virtuales
                </span>
                <div className="mt-1.5 text-xl font-bold text-primary">
                  {money(data?.total || 0)}
                </div>
                <span className="text-[11px] text-muted-foreground">
                  {data?.count || 0} movimientos en {mesKey}
                </span>
              </CardContent>
            </Card>
            {wallets.slice(0, 3).map((w) => (
              <Card key={w.billetera}>
                <CardContent className="p-4">
                  <span className="text-xs text-muted-foreground font-medium truncate block">
                    {w.billetera}
                  </span>
                  <div className="mt-1.5 text-xl font-bold">
                    {money(w.monto)}
                  </div>
                  <span className="text-[11px] text-muted-foreground">
                    {w.items} movs · {pct(w.pct)}
                  </span>
                </CardContent>
              </Card>
            ))}
          </div>

          {/* Categorías de Gastos Virtuales */}
          {cats.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {cats.map((c) => (
                <Badge key={c.categoria} variant="outline" className="text-xs py-1 px-2.5">
                  {c.categoria}: <strong className="ml-1">{money(c.monto)}</strong>
                </Badge>
              ))}
            </div>
          )}

          {/* Listado filtrable */}
          <Card>
            <CardHeader className="pb-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle className="text-sm font-semibold">
                  Movimientos Virtuales ({filteredItems.length})
                </CardTitle>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-2.5" />
                    <Input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="Buscar proveedor o detalle..."
                      className="h-8 pl-8 w-48 text-xs"
                    />
                  </div>
                  <select
                    value={walletFilter}
                    onChange={(e) => setWalletFilter(e.target.value)}
                    className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                  >
                    <option value="todos">Todas las Billeteras/Bancos</option>
                    {wallets.map((w) => (
                      <option key={w.billetera} value={w.billetera}>
                        {w.billetera} ({w.items})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </CardHeader>
            <CardContent>
              <div className="rounded-md border overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Fecha</TableHead>
                      <TableHead>Proveedor / Concepto</TableHead>
                      <TableHead>Billetera / Banco</TableHead>
                      <TableHead>Categoría</TableHead>
                      <TableHead className="text-right">Monto</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredItems.map((it) => (
                      <TableRow key={it.hash || it.id}>
                        <TableCell className="text-xs whitespace-nowrap">
                          {it.fecha}
                        </TableCell>
                        <TableCell className="text-xs font-semibold">
                          <div>{it.proveedor}</div>
                          {it.descripcion && (
                            <span className="text-[10px] font-normal text-muted-foreground">
                              {it.descripcion}
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="text-xs">
                          <Badge variant="outline" className="text-[10px]">
                            {it.billetera}
                          </Badge>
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
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
