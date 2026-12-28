"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { HeaderBar } from "@/components/layout/HeaderBar";
import { AppSidebar } from "@/components/layout/AppSidebar";
import { PeriodFilterBar } from "@/components/layout/PeriodFilterBar";
import { DashboardSection } from "@/components/dashboard/DashboardSection";
import { VentasSection } from "@/components/dashboard/VentasSection";
import { GananciasSection } from "@/components/dashboard/GananciasSection";
import { GastosSection } from "@/components/dashboard/GastosSection";
import { NotificacionesSection } from "@/components/dashboard/NotificacionesSection";
import { SemanalSection } from "@/components/admin/SemanalSection";
import { MensualSection } from "@/components/admin/MensualSection";
import { CargaGastosSection } from "@/components/admin/CargaGastosSection";
import { FacturasSection } from "@/components/admin/FacturasSection";
import { DatosSection } from "@/components/admin/DatosSection";
import { EnlacesConfigSection } from "@/components/admin/EnlacesConfigSection";

export default function HomePage() {
  const [activeTab, setActiveTab] = useState("dashboard");
  const [preset, setPreset] = useState("este-mes");
  const [desde, setDesde] = useState("");
  const [hasta, setHasta] = useState("");
  const [canal, setCanal] = useState("todos");
  const [darkMode, setDarkMode] = useState(false);

  const [dashboardData, setDashboardData] = useState<Record<string, any> | null>(
    null
  );
  const [localAlerts, setLocalAlerts] = useState<Array<any>>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [versionInfo, setVersionInfo] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [bannerMsg, setBannerMsg] = useState<string | null>(null);
  const dashAbortRef = useRef<AbortController | null>(null);
  const dashCacheRef = useRef<Map<string, Record<string, any>>>(new Map());
  const prefetchedRef = useRef<Set<string>>(new Set());

  const fetchAuxData = useCallback(async (includeVersion = false) => {
    try {
      const reqs: Promise<Response>[] = [
        fetch("/api/alerts", { cache: "no-store" }),
        fetch("/api/entries", { cache: "no-store" }),
      ];
      if (includeVersion) {
        reqs.push(fetch("/api/version", { cache: "no-store" }));
      }
      const responses = await Promise.all(reqs);
      const alertsJson = await responses[0].json();
      const entJson = await responses[1].json();
      if (alertsJson.ok) setLocalAlerts(alertsJson.alertas || []);
      if (entJson.ok) setPendingCount((entJson.pendientes || []).length);
      if (includeVersion && responses[2]) {
        const verJson = await responses[2].json();
        if (verJson.ok) setVersionInfo(verJson);
      }
    } catch {
      // non-fatal aux refresh
    }
  }, []);

  const prefetchPreset = useCallback(async (targetPreset: string, targetCanal = "todos") => {
    const cacheKey = `${targetPreset}|||${targetCanal}`;
    if (dashCacheRef.current.has(cacheKey) || prefetchedRef.current.has(cacheKey)) {
      return;
    }
    prefetchedRef.current.add(cacheKey);
    try {
      const qs = new URLSearchParams({ preset: targetPreset, canal: targetCanal });
      const res = await fetch(`/api/dashboard?${qs.toString()}`, { cache: "no-store" });
      const json = await res.json();
      if (json.ok) {
        dashCacheRef.current.set(cacheKey, json);
      }
    } catch {
      prefetchedRef.current.delete(cacheKey);
    }
  }, []);

  const fetchAllData = useCallback(
    async (opts?: {
      customPreset?: string;
      customDesde?: string;
      customHasta?: string;
      customCanal?: string;
      refreshAux?: boolean;
      forceRefresh?: boolean;
    }) => {
      if (opts?.forceRefresh) {
        dashCacheRef.current.clear();
        prefetchedRef.current.clear();
      }

      const p = opts?.customPreset !== undefined ? opts.customPreset : preset;
      const d1 = opts?.customDesde !== undefined ? opts.customDesde : desde;
      const d2 = opts?.customHasta !== undefined ? opts.customHasta : hasta;
      const ch = opts?.customCanal !== undefined ? opts.customCanal : canal;

      const cacheKey = p ? `${p}|||${ch}` : `|${d1}|${d2}|${ch}`;
      const cached = !opts?.forceRefresh ? dashCacheRef.current.get(cacheKey) : undefined;

      if (cached) {
        setDashboardData(cached);
        if (cached.periodo?.desde) setDesde(cached.periodo.desde);
        if (cached.periodo?.hasta) setHasta(cached.periodo.hasta);
        setLoading(false);
        return;
      }

      if (dashAbortRef.current) {
        dashAbortRef.current.abort();
      }
      const controller = new AbortController();
      dashAbortRef.current = controller;

      setLoading(true);
      setLoadError(null);
      const timeoutId = setTimeout(() => controller.abort("timeout"), 35000);
      try {
        const qs = new URLSearchParams();
        if (p) qs.set("preset", p);
        if (!p && d1) qs.set("desde", d1);
        if (!p && d2) qs.set("hasta", d2);
        if (ch) qs.set("canal", ch);

        const dashRes = await fetch(`/api/dashboard?${qs.toString()}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!dashRes.ok) {
          throw new Error(`El servidor respondió HTTP ${dashRes.status}`);
        }
        const dashJson = await dashRes.json();

        if (dashJson.ok) {
          dashCacheRef.current.set(cacheKey, dashJson);
          setDashboardData(dashJson);
          if (dashJson.periodo?.desde) setDesde(dashJson.periodo.desde);
          if (dashJson.periodo?.hasta) setHasta(dashJson.periodo.hasta);

          // Precargar en segundo plano el mes complementario para transiciones instantáneas
          if (p === "este-mes") {
            setTimeout(() => void prefetchPreset("mes-anterior", ch), 400);
          } else if (p === "mes-anterior") {
            setTimeout(() => void prefetchPreset("este-mes", ch), 400);
          }
        } else {
          setLoadError(dashJson.error || "No se pudieron cargar los datos del tablero.");
        }

        if (opts?.refreshAux) {
          void fetchAuxData(false);
        }
      } catch (err) {
        const isAbort = (err as Error)?.name === "AbortError";
        if (isAbort && controller.signal.reason !== "timeout") return;
        setLoadError(
          controller.signal.reason === "timeout"
            ? "La consulta tardó más de 25 segundos (posible arranque en frío de Render/Neon). Probá reintentar."
            : (err as Error)?.message || "Error de conexión con el servidor."
        );
      } finally {
        clearTimeout(timeoutId);
        if (dashAbortRef.current === controller) {
          setLoading(false);
        }
      }
    },
    [preset, desde, hasta, canal, fetchAuxData, prefetchPreset]
  );

  useEffect(() => {
    fetchAllData();
    void fetchAuxData(true);
  }, []);

  function handleToggleDark() {
    const next = !darkMode;
    setDarkMode(next);
    if (typeof document !== "undefined") {
      document.documentElement.classList.toggle("dark", next);
    }
  }

  function handleChangePreset(newPreset: string) {
    setPreset(newPreset);
    fetchAllData({
      customPreset: newPreset,
      customDesde: "",
      customHasta: "",
    });
  }

  function handleChangeDates(newDesde: string, newHasta: string) {
    setPreset("");
    setDesde(newDesde);
    setHasta(newHasta);
    fetchAllData({
      customPreset: "",
      customDesde: newDesde,
      customHasta: newHasta,
    });
  }

  function handleChangeCanal(newCanal: string) {
    setCanal(newCanal);
    fetchAllData({ customCanal: newCanal });
  }

  async function handleSyncAll() {
    setSyncing(true);
    setBannerMsg(null);
    try {
      const res = await fetch("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "all",
          preset: preset || undefined,
          desde: desde || undefined,
          hasta: hasta || undefined,
        }),
      });
      const json = await res.json();
      if (json.ok) {
        setBannerMsg(
          "Sincronización completada con éxito (Google Sheets + Fudo)."
        );
        await fetchAllData({ refreshAux: true, forceRefresh: true });
      } else {
        setBannerMsg(`Error al sincronizar: ${json.error}`);
      }
    } finally {
      setSyncing(false);
    }
  }

  async function handleSyncFudo() {
    setSyncing(true);
    setBannerMsg(null);
    try {
      const res = await fetch("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "fudo",
          preset: preset || undefined,
          desde: desde || undefined,
          hasta: hasta || undefined,
        }),
      });
      const json = await res.json();
      if (json.ok && json.fudo?.ok) {
        const count =
          json.fudo.sales_closed ??
          json.fudo.pg_sales_written ??
          json.fudo.inserted ??
          0;
        const cs = json.fudo.catalog_stats;
        const catTxt = cs
          ? ` · Catálogo CMV: ${cs.with_cost}/${cs.total} con costo (${cs.from_components_cost} receta Fudo)`
          : "";
        const bfTxt =
          json.fudo.pg_backfilled_items > 0
            ? ` · ${json.fudo.pg_backfilled_items} ítems históricos actualizados`
            : "";
        const expCount =
          Number(json.fudo.fudo_insumos || 0) +
          Number(json.fudo.caja_principal || 0) +
          Number(json.fudo.caja_grande || 0);
        const expSt = json.fudo.expenses_stats;
        const expDebug =
          expCount === 0 && expSt
            ? ` [raw:${expSt.total_fetched ?? 0} fecha:${expSt.by_date ?? 0} reg:${expSt.by_created_at ?? 0} rgo:${expSt.skipped_range ?? 0} cero:${expSt.skipped_zero ?? 0}]`
            : "";
        const expWarnTxt =
          json.fudo.expenses_warning || json.fudo.warning
            ? ` · Aviso Gastos: ${json.fudo.expenses_warning || json.fudo.warning}`
            : "";
        const pgErrTxt = json.fudo.pg_error
          ? ` · Aviso Neon: ${json.fudo.pg_error}`
          : "";
        setBannerMsg(
          `Fudo sincronizado: ${count} ventas y ${expCount} gastos (${json.fudo.desde} al ${json.fudo.hasta})${catTxt}${bfTxt}${expDebug}${expWarnTxt}${pgErrTxt}.`
        );
        await fetchAllData({ refreshAux: true, forceRefresh: true });
      } else {
        setBannerMsg(
          json.fudo?.message || json.error || "No se pudo sincronizar Fudo."
        );
      }
    } finally {
      setSyncing(false);
    }
  }

  const meta = dashboardData?.meta || {};
  const reviewItems = dashboardData?.review?.items || [];
  const alertCount =
    reviewItems.filter(
      (i: any) => i.nivel === "critico" || i.nivel === "atencion"
    ).length;

  const showPeriodBar = [
    "dashboard",
    "ventas",
    "ganancias",
    "gastos",
    "notificaciones",
  ].includes(activeTab);

  return (
    <div className="min-h-screen flex flex-col">
      <HeaderBar
        negocio={meta.negocio}
        modoDb={meta.modo_db}
        lastSync={meta.last_sync}
        versionInfo={versionInfo}
        reviewItems={reviewItems}
        syncing={syncing}
        onSyncAll={handleSyncAll}
        onSyncFudo={handleSyncFudo}
        onNavigateTab={setActiveTab}
        darkMode={darkMode}
        onToggleDark={handleToggleDark}
        onCredentialsSaved={() => fetchAllData()}
      />

      {bannerMsg && (
        <div className="border-b bg-primary/10 px-4 py-2 text-center text-xs font-medium text-primary">
          {bannerMsg}
        </div>
      )}

      <div className="mx-auto flex w-full max-w-[1600px] flex-1 flex-col gap-6 p-4 lg:flex-row lg:p-6">
        <AppSidebar
          activeTab={activeTab}
          onSelectTab={setActiveTab}
          alertCount={alertCount}
          pendingEntriesCount={pendingCount}
        />

        <main className="flex-1 min-w-0 space-y-6">
          {showPeriodBar && (
            <PeriodFilterBar
              preset={preset}
              desde={desde}
              hasta={hasta}
              canal={canal}
              periodLabel={dashboardData?.periodo?.label || ""}
              onChangePreset={handleChangePreset}
              onChangeDates={handleChangeDates}
              onChangeCanal={handleChangeCanal}
            />
          )}

          {loadError && !dashboardData ? (
            <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-8 text-center space-y-3">
              <p className="text-sm font-medium text-destructive">{loadError}</p>
              <button
                type="button"
                onClick={() => fetchAllData({ forceRefresh: true })}
                className="inline-flex items-center rounded-md bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground hover:bg-primary/90"
              >
                Reintentar carga
              </button>
            </div>
          ) : loading && !dashboardData ? (
            <div className="rounded-xl border bg-card p-12 text-center text-sm text-muted-foreground animate-pulse">
              Cargando datos del sistema...
            </div>
          ) : (
            <div
              className={`space-y-6 transition-opacity duration-150 ${
                loading && showPeriodBar ? "opacity-65 pointer-events-none" : "opacity-100"
              }`}
            >
              {loading && showPeriodBar && (
                <div className="h-1 w-full overflow-hidden rounded-full bg-primary/15">
                  <div className="h-full w-1/3 animate-pulse rounded-full bg-primary" />
                </div>
              )}
              {activeTab === "dashboard" && (
                <DashboardSection
                  data={dashboardData || {}}
                  onNavigateTab={setActiveTab}
                />
              )}
              {activeTab === "ventas" && (
                <VentasSection data={dashboardData || {}} />
              )}
              {activeTab === "ganancias" && (
                <GananciasSection data={dashboardData || {}} />
              )}
              {activeTab === "gastos" && (
                <GastosSection
                  data={dashboardData || {}}
                  onRefresh={() => fetchAllData({ forceRefresh: true })}
                />
              )}
              {activeTab === "notificaciones" && (
                <NotificacionesSection
                  reviewData={dashboardData?.review || {}}
                  localAlerts={localAlerts}
                />
              )}
              {activeTab === "semanal" && <SemanalSection />}
              {activeTab === "mensual" && <MensualSection />}
              {activeTab === "carga" && (
                <CargaGastosSection onEntriesChanged={() => fetchAllData({ forceRefresh: true })} />
              )}
              {activeTab === "facturas" && <FacturasSection />}
              {activeTab === "datos" && <DatosSection />}
              {activeTab === "config" && (
                <EnlacesConfigSection onConfigUpdated={() => fetchAllData({ forceRefresh: true })} />
              )}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

