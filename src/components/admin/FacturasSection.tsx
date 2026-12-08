"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  FileText,
  Calendar,
  AlertTriangle,
  Clock,
  DollarSign,
  ChevronDown,
  ChevronRight,
  Building2,
  Check,
  CheckCircle2,
  Camera,
  Upload,
  Sparkles,
  Plus,
  Edit3,
  Trash2,
  RotateCcw,
  Wallet,
  X,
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
import { money } from "@/lib/format";
import { addDays, todayAr } from "@/lib/dates";

const PAYMENT_CHANNELS = [
  { value: "transferencia", label: "Transferencia Bancaria", medio: "Transferencia" },
  { value: "caja_grande", label: "Caja Grande (Efectivo)", medio: "Caja Grande" },
  { value: "caja_principal", label: "Caja Principal (Efectivo)", medio: "Caja Principal" },
  { value: "efectivo", label: "Efectivo", medio: "Efectivo" },
  { value: "cheque", label: "Cheque / E-Cheq", medio: "Cheque" },
] as const;

interface PayTarget {
  ids: Array<string | number>;
  label: string;
  total: number;
  hasNonFudo: boolean;
}

/**
 * Extrae texto de una imagen en el navegador usando Tesseract.js desde CDN si está disponible,
 * o devuelve cadena vacía para que el servidor use Gemini Vision / heurística.
 */
async function runBrowserOcr(imageDataUrl: string): Promise<string> {
  if (typeof window === "undefined") return "";
  try {
    const w = window as unknown as { Tesseract?: any };
    if (!w.Tesseract) {
      await new Promise<void>((resolve, reject) => {
        const script = document.createElement("script");
        script.src =
          "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error("No se pudo cargar OCR local"));
        document.head.appendChild(script);
      });
    }
    if (w.Tesseract) {
      const res = await w.Tesseract.recognize(imageDataUrl, "spa");
      return String(res?.data?.text || "").trim();
    }
  } catch {
    // Fallback al escáner del servidor
  }
  return "";
}

function compressImageFile(file: File, maxWidth = 1800): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const img = new Image();
      img.onload = () => {
        const scale = img.width > maxWidth ? maxWidth / img.width : 1;
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(result);
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", 0.9));
      };
      img.onerror = () => resolve(result);
      img.src = result;
    };
    reader.onerror = () => reject(new Error("No se pudo leer la foto"));
    reader.readAsDataURL(file);
  });
}

export function FacturasSection() {
  const today = todayAr();
  const defaultDue7 = addDays(today, 7);

  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [filterEstado, setFilterEstado] = useState<string>("todos");
  const [filterProv, setFilterProv] = useState<string>("todos");
  const [activeSubTab, setActiveSubTab] = useState<
    "lote" | "cuentas" | "pagadas" | "facturas"
  >("lote");
  const [expandedProv, setExpandedProv] = useState<Record<string, boolean>>({});
  const [busyId, setBusyId] = useState<string | number | null>(null);

  // Feedback global de acciones (pagar, deshacer, eliminar, errores)
  const [actionBanner, setActionBanner] = useState<{
    type: "success" | "error";
    message: string;
    undoIds?: Array<string | number>;
  } | null>(null);

  // Selección múltiple en Planificador Martes/Viernes
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  // Modal de confirmación de pago (individual, lote o proveedor completo)
  const [payTarget, setPayTarget] = useState<PayTarget | null>(null);
  const [payDate, setPayDate] = useState<string>(today);
  const [payChannel, setPayChannel] = useState<string>("transferencia");
  const [payNote, setPayNote] = useState<string>("");
  const [payRecordInCash, setPayRecordInCash] = useState<boolean>(false);
  const [submittingPay, setSubmittingPay] = useState<boolean>(false);

  // Confirmación de eliminación
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | number | null>(
    null
  );

  // Estado de carga de factura (Foto + Autocompletado + Manual) - cerrado por defecto
  const [showLoadCard, setShowLoadCard] = useState(false);
  const [photoPreview, setPhotoPreview] = useState<string | null>(null);
  const [scanningPhoto, setScanningPhoto] = useState(false);
  const [scanStatus, setScanStatus] = useState<string | null>(null);
  const [autoFields, setAutoFields] = useState<string[]>([]);
  const [missingFields, setMissingFields] = useState<string[]>([]);
  const [manualOcrHint, setManualOcrHint] = useState("");
  const [showTextHelper, setShowTextHelper] = useState(false);

  const [formProveedor, setFormProveedor] = useState("");
  const [formNumero, setFormNumero] = useState("");
  const [formCategoria, setFormCategoria] = useState("Materia Prima / Insumos");
  const [formFechaEmision, setFormFechaEmision] = useState(today);
  const [formFechaVencimiento, setFormFechaVencimiento] = useState(defaultDue7);
  const [formMonto, setFormMonto] = useState("");
  const [formMedioPago, setFormMedioPago] = useState("Cta. Corriente");
  const [formEstadoPago, setFormEstadoPago] = useState<"pendiente" | "pagado">(
    "pendiente"
  );
  const [formDescripcion, setFormDescripcion] = useState("");
  const [savingInvoice, setSavingInvoice] = useState(false);

  // Edición rápida de recordatorio de vencimiento y monto en tabla
  const [editingDueId, setEditingDueId] = useState<string | number | null>(
    null
  );
  const [editingDueDate, setEditingDueDate] = useState<string>("");
  const [editingAmountId, setEditingAmountId] = useState<string | number | null>(
    null
  );
  const [editingAmountVal, setEditingAmountVal] = useState<string>("");

  const [suggestions, setSuggestions] = useState<{
    proveedores: Array<any>;
    categorias: string[];
  }>({ proveedores: [], categorias: [] });

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);

  async function loadInvoices() {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (filterEstado !== "todos") qs.set("estado", filterEstado);
      if (filterProv !== "todos") qs.set("proveedor", filterProv);

      const [res, sugRes] = await Promise.all([
        fetch(`/api/invoices?${qs.toString()}`),
        fetch("/api/suggest"),
      ]);
      const json = await res.json();
      const sugJson = await sugRes.json();
      if (json.ok) {
        setData(json);
      } else {
        setActionBanner({
          type: "error",
          message: json.error || "No se pudieron cargar las facturas.",
        });
      }
      if (sugJson.ok) {
        setSuggestions({
          proveedores: sugJson.proveedores || [],
          categorias: sugJson.categorias || [],
        });
      }
    } catch (err) {
      setActionBanner({
        type: "error",
        message: `Error de conexión: ${(err as Error).message}`,
      });
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadInvoices();
  }, [filterEstado, filterProv]);

  function openPayDialog(target: PayTarget) {
    setPayTarget(target);
    setPayDate(todayAr());
    setPayChannel("transferencia");
    setPayNote("");
    setPayRecordInCash(false);
  }

  function handlePayChannelChange(nextCh: string) {
    setPayChannel(nextCh);
    if (
      (nextCh === "caja_grande" || nextCh === "caja_principal") &&
      payTarget?.hasNonFudo
    ) {
      setPayRecordInCash(true);
    } else {
      setPayRecordInCash(false);
    }
  }

  async function handleConfirmPayment(e: React.FormEvent) {
    e.preventDefault();
    if (!payTarget || payTarget.ids.length === 0) return;

    const chMeta =
      PAYMENT_CHANNELS.find((c) => c.value === payChannel) ||
      PAYMENT_CHANNELS[0];
    setSubmittingPay(true);
    setActionBanner(null);

    try {
      const payload: Record<string, unknown> = {
        estado: "pagado",
        fecha_pago: payDate || todayAr(),
        medio_pago: chMeta.medio,
        caja_origen: chMeta.value,
        nota_pago: payNote.trim(),
        registrar_en_caja: payRecordInCash,
        filter_estado: filterEstado,
        filter_proveedor: filterProv,
      };

      if (payTarget.ids.length === 1) {
        payload.invoice_id = payTarget.ids[0];
      } else {
        payload.invoice_ids = payTarget.ids;
      }

      const res = await fetch("/api/invoices", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();

      if (!res.ok || !json.ok) {
        setActionBanner({
          type: "error",
          message:
            json.error ||
            "No se pudo registrar el pago en la base de datos. Reintentá.",
        });
        return;
      }

      setData(json);
      const paidIds = [...payTarget.ids];
      const count = paidIds.length;
      setSelectedIds((prev) =>
        prev.filter((id) => !paidIds.map(String).includes(id))
      );
      setPayTarget(null);
      setActionBanner({
        type: "success",
        message:
          count === 1
            ? `Factura marcada como pagada (${chMeta.medio} · ${money(
                payTarget.total
              )}) y quitada de pendientes.`
            : `${count} facturas marcadas como pagadas (${chMeta.medio} · ${money(
                payTarget.total
              )}) y quitadas de pendientes.`,
        undoIds: paidIds,
      });
    } catch (err) {
      setActionBanner({
        type: "error",
        message: `Error al registrar el pago: ${(err as Error).message}`,
      });
    } finally {
      setSubmittingPay(false);
    }
  }

  async function handleRevertToPending(ids: Array<string | number>) {
    if (ids.length === 0) return;
    setBusyId(ids[0]);
    setActionBanner(null);
    try {
      const body: Record<string, unknown> = {
        estado: "pendiente",
        filter_estado: filterEstado,
        filter_proveedor: filterProv,
      };
      if (ids.length === 1) body.invoice_id = ids[0];
      else body.invoice_ids = ids;

      const res = await fetch("/api/invoices", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      if (res.ok && json.ok) {
        setData(json);
        setActionBanner({
          type: "success",
          message:
            ids.length === 1
              ? "Factura devuelta a estado pendiente."
              : `${ids.length} facturas devueltas a estado pendiente.`,
        });
      } else {
        setActionBanner({
          type: "error",
          message: json.error || "No se pudo revertir el estado de pago.",
        });
      }
    } catch (err) {
      setActionBanner({
        type: "error",
        message: `Error al revertir: ${(err as Error).message}`,
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleDeleteInvoice(invoiceId: string | number) {
    setBusyId(invoiceId);
    setActionBanner(null);
    try {
      const qs = new URLSearchParams({ id: String(invoiceId) });
      if (filterEstado !== "todos") qs.set("estado", filterEstado);
      if (filterProv !== "todos") qs.set("proveedor", filterProv);

      const res = await fetch(`/api/invoices?${qs.toString()}`, {
        method: "DELETE",
      });
      const json = await res.json();
      if (res.ok && json.ok) {
        setData(json);
        setConfirmDeleteId(null);
        setSelectedIds((prev) => prev.filter((id) => id !== String(invoiceId)));
        setActionBanner({
          type: "success",
          message: "Factura eliminada correctamente.",
        });
      } else {
        setActionBanner({
          type: "error",
          message: json.error || "No se pudo eliminar la factura.",
        });
      }
    } catch (err) {
      setActionBanner({
        type: "error",
        message: `Error al eliminar: ${(err as Error).message}`,
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleSaveCustomDueDate(invoiceId: string | number) {
    if (!editingDueDate) return;
    setBusyId(invoiceId);
    try {
      const res = await fetch("/api/invoices", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          invoice_id: invoiceId,
          fecha_vencimiento: editingDueDate,
          filter_estado: filterEstado,
          filter_proveedor: filterProv,
        }),
      });
      const json = await res.json();
      if (res.ok && json.ok) {
        setData(json);
        setEditingDueId(null);
        setActionBanner({
          type: "success",
          message: `Recordatorio actualizado al ${editingDueDate}.`,
        });
      } else {
        setActionBanner({
          type: "error",
          message: json.error || "No se pudo actualizar el vencimiento.",
        });
      }
    } finally {
      setBusyId(null);
    }
  }

  async function handleSaveCustomAmount(invoiceId: string | number) {
    const parsed = Number(editingAmountVal);
    if (!parsed || parsed <= 0) return;
    setBusyId(invoiceId);
    try {
      const res = await fetch("/api/invoices", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          invoice_id: invoiceId,
          monto: parsed,
          filter_estado: filterEstado,
          filter_proveedor: filterProv,
        }),
      });
      const json = await res.json();
      if (res.ok && json.ok) {
        setData(json);
        setEditingAmountId(null);
        setActionBanner({
          type: "success",
          message: `Monto actualizado a ${money(parsed)}.`,
        });
      } else {
        setActionBanner({
          type: "error",
          message: json.error || "No se pudo actualizar el monto.",
        });
      }
    } finally {
      setBusyId(null);
    }
  }

  function resetInvoiceForm() {
    const nowDay = todayAr();
    setFormProveedor("");
    setFormNumero("");
    setFormCategoria("Materia Prima / Insumos");
    setFormFechaEmision(nowDay);
    setFormFechaVencimiento(addDays(nowDay, 7));
    setFormMonto("");
    setFormMedioPago("Cta. Corriente");
    setFormEstadoPago("pendiente");
    setFormDescripcion("");
    setManualOcrHint("");
    setAutoFields([]);
    setMissingFields([]);
  }

  function applyScannedResult(scanned: any, sourceLabel: string) {
    if (!scanned) return;
    const nowDay = todayAr();
    // Sobrescribir SIEMPRE cada campo (nunca conservar valores viejos de una factura anterior)
    setFormProveedor(scanned.proveedor || "");
    setFormNumero(scanned.numero_factura || "");
    setFormCategoria(scanned.categoria || "Materia Prima / Insumos");
    setFormFechaEmision(scanned.fecha_emision || nowDay);
    setFormFechaVencimiento(scanned.fecha_vencimiento || addDays(nowDay, 7));
    setFormMonto(
      scanned.monto && Number(scanned.monto) > 0 ? String(scanned.monto) : ""
    );
    setFormMedioPago(scanned.medio_pago || "Cta. Corriente");
    setFormDescripcion(scanned.descripcion || "");

    const auto: string[] = scanned.campos_autocompletados || [];
    const inc: string[] = scanned.campos_incompletos || [];
    setAutoFields(auto);
    setMissingFields(inc);

    if (inc.length === 0) {
      setScanStatus(
        `${sourceLabel}: Se autocompletó toda la factura. Recordatorio fijado a 7 días (${
          scanned.fecha_vencimiento || defaultDue7
        }).`
      );
    } else {
      const labelsMap: Record<string, string> = {
        proveedor: "Proveedor",
        monto: "Monto Total",
        numero_factura: "N° de Comprobante",
        fecha_emision: "Fecha de Emisión",
      };
      const missingLabels = inc.map((k) => labelsMap[k] || k).join(", ");
      setScanStatus(
        `${sourceLabel}: Completá o verificá manualmente (${missingLabels}). Recordatorio: ${
          scanned.fecha_vencimiento || defaultDue7
        }.`
      );
    }
  }

  async function handlePhotoSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;

    // Limpiar por completo cualquier dato y texto OCR de una factura anterior antes de analizar la nueva foto
    resetInvoiceForm();
    setShowLoadCard(true);
    setScanningPhoto(true);
    setScanStatus(
      "Procesando nueva foto de la factura y extrayendo datos legibles..."
    );
    try {
      const dataUrl = await compressImageFile(file);
      setPhotoPreview(dataUrl);

      const localText = await runBrowserOcr(dataUrl);
      const res = await fetch("/api/invoices/scan", {
        method: "POST",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          image_base64: dataUrl,
          mime_type: file.type || "image/jpeg",
          ocr_text: localText,
          file_name: file.name,
        }),
      });
      const json = await res.json();
      if (json.ok && json.scanned) {
        setManualOcrHint(json.scanned.texto_detectado || localText || "");
        applyScannedResult(json.scanned, "Foto analizada");
      } else {
        setScanStatus(
          "Foto cargada. Algunas partes no se distinguen automáticamente; completá los campos mirando la imagen."
        );
        setMissingFields(["proveedor", "monto", "numero_factura"]);
      }
    } catch (err) {
      setScanStatus(
        `Foto adjuntada (${(err as Error).message}). Completá los campos manualmente mirando la vista previa.`
      );
    } finally {
      setScanningPhoto(false);
      e.target.value = "";
    }
  }

  async function handleAnalyzeTextHint() {
    if (!manualOcrHint.trim()) return;
    setScanningPhoto(true);
    try {
      const res = await fetch("/api/invoices/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ocr_text: manualOcrHint }),
      });
      const json = await res.json();
      if (json.ok && json.scanned) {
        applyScannedResult(json.scanned, "Texto de factura analizado");
      }
    } finally {
      setScanningPhoto(false);
    }
  }

  async function handleCreateInvoice(e: React.FormEvent) {
    e.preventDefault();
    if (!formMonto || Number(formMonto) <= 0) {
      setScanStatus("Ingresá un monto válido mayor a $0.");
      return;
    }
    setSavingInvoice(true);
    setScanStatus(null);
    try {
      const res = await fetch("/api/invoices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          proveedor: formProveedor || "Proveedor a confirmar",
          numero_factura: formNumero,
          categoria: formCategoria,
          fecha_emision: formFechaEmision || today,
          fecha_vencimiento: formFechaVencimiento || defaultDue7,
          monto: formMonto,
          medio_pago: formMedioPago,
          estado_pago: formEstadoPago,
          descripcion: formDescripcion,
          origen: photoPreview ? "foto_app" : "manual_app",
        }),
      });
      const json = await res.json();
      if (json.ok) {
        setData(json);
        resetInvoiceForm();
        setPhotoPreview(null);
        setShowLoadCard(false);
        setActionBanner({
          type: "success",
          message: `Factura guardada con recordatorio de vencimiento para el ${
            json.fecha_vencimiento || formFechaVencimiento
          }.`,
        });
      } else {
        setScanStatus(`Error al guardar: ${json.error}`);
      }
    } finally {
      setSavingInvoice(false);
    }
  }

  function toggleProv(provKey: string) {
    setExpandedProv((prev) => ({ ...prev, [provKey]: !prev[provKey] }));
  }

  function toggleSelectInvoice(id: string | number) {
    const key = String(id);
    setSelectedIds((prev) =>
      prev.includes(key) ? prev.filter((x) => x !== key) : [...prev, key]
    );
  }

  function fieldBadge(fieldName: string) {
    if (missingFields.includes(fieldName)) {
      return (
        <span className="ml-1.5 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
          Completar manual
        </span>
      );
    }
    if (autoFields.includes(fieldName)) {
      return (
        <span className="ml-1.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
          Autocompletado
        </span>
      );
    }
    return null;
  }

  const kpis = data?.kpis || {};
  const proximoCorte = data?.proximo_corte || { dayName: "Martes", date: "" };
  const lote: any[] = data?.lote_sugerido || [];
  const pagadas: any[] = data?.pagadas || [];
  const cuentas: any[] = data?.cuentas_corrientes || [];
  const facturas: any[] = data?.facturas || [];

  const selectedLoteItems = lote.filter((item) =>
    selectedIds.includes(String(item.id))
  );
  const selectedLoteTotal = selectedLoteItems.reduce(
    (sum, item) => sum + Number(item.monto || 0),
    0
  );
  const allLoteSelected =
    lote.length > 0 && selectedLoteItems.length === lote.length;

  function toggleSelectAllLote() {
    if (allLoteSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(lote.map((item) => String(item.id)));
    }
  }

  return (
    <div className="space-y-5">
      {/* Banner de feedback (éxito con botón Deshacer / error real de DB) */}
      {actionBanner && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3.5 py-2.5 text-xs font-medium ${
            actionBanner.type === "error"
              ? "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300"
              : "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
          }`}
        >
          <div className="flex items-center gap-2">
            {actionBanner.type === "error" ? (
              <AlertTriangle className="h-4 w-4 shrink-0" />
            ) : (
              <CheckCircle2 className="h-4 w-4 shrink-0" />
            )}
            <span>{actionBanner.message}</span>
          </div>
          <div className="flex items-center gap-2">
            {actionBanner.undoIds && actionBanner.undoIds.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 text-xs gap-1"
                onClick={() => handleRevertToPending(actionBanner.undoIds!)}
              >
                <RotateCcw className="h-3 w-3" />
                Deshacer
              </Button>
            )}
            <button
              type="button"
              onClick={() => setActionBanner(null)}
              className="opacity-70 hover:opacity-100"
              aria-label="Cerrar aviso"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Modal de Confirmación de Pago */}
      {payTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
          <Card className="w-full max-w-md border-primary/40 shadow-xl">
            <CardHeader className="pb-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <CardTitle className="text-base flex items-center gap-2">
                    <Wallet className="h-4 w-4 text-emerald-500" />
                    Registrar Pago
                  </CardTitle>
                  <CardDescription className="text-xs mt-1">
                    {payTarget.label}
                  </CardDescription>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  onClick={() => setPayTarget(null)}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleConfirmPayment} className="space-y-3.5">
                <div className="rounded-md border bg-muted/40 px-3 py-2.5 flex items-center justify-between">
                  <span className="text-xs text-muted-foreground">
                    Total a abonar ({payTarget.ids.length}{" "}
                    {payTarget.ids.length === 1 ? "factura" : "facturas"})
                  </span>
                  <span className="text-lg font-bold text-emerald-600 dark:text-emerald-400">
                    {money(payTarget.total)}
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label className="text-xs font-medium">Fecha de Pago</label>
                    <Input
                      type="date"
                      value={payDate}
                      onChange={(e) => setPayDate(e.target.value)}
                      required
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium">
                      Medio / Caja de Origen
                    </label>
                    <select
                      value={payChannel}
                      onChange={(e) => handlePayChannelChange(e.target.value)}
                      className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs font-medium"
                    >
                      {PAYMENT_CHANNELS.map((ch) => (
                        <option key={ch.value} value={ch.value}>
                          {ch.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-medium">
                    Referencia / Comprobante de Pago (opcional)
                  </label>
                  <Input
                    value={payNote}
                    onChange={(e) => setPayNote(e.target.value)}
                    placeholder="Ej. Transf. Galicia #4812, Efectivo turno tarde..."
                  />
                </div>

                <label className="flex items-start gap-2 rounded-md border bg-muted/20 p-2.5 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={payRecordInCash}
                    onChange={(e) => setPayRecordInCash(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>
                    <strong className="font-semibold">
                      Imputar egreso en Gastos / Cajas
                    </strong>
                    <span className="block text-[11px] text-muted-foreground">
                      Usalo solo si el pago salió de Caja Principal/Grande y no
                      fue ya cargado en Fudo o en la Planilla Contable.
                    </span>
                  </span>
                </label>

                <div className="flex items-center justify-end gap-2 pt-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setPayTarget(null)}
                    disabled={submittingPay}
                  >
                    Cancelar
                  </Button>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={submittingPay}
                    className="bg-emerald-600 hover:bg-emerald-700 text-white"
                  >
                    <Check className="h-3.5 w-3.5" />
                    {submittingPay ? "Guardando..." : "Confirmar Pago"}
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>
        </div>
      )}

      {/* 1. Carga Inteligente de Facturas por Foto / Cámara + Vencimiento a 7 días */}
      <Card className="border-primary/30">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-base font-bold flex items-center gap-2">
                <Camera className="h-4 w-4 text-primary" />
                <span>Cargar Factura</span>
                <Badge variant="secondary" className="text-[10px]">
                  Vto. default: +7 días ({defaultDue7})
                </Badge>
              </CardTitle>
              <CardDescription className="text-xs mt-1">
                Sacá foto para autocompletar o cargá manualmente. Lo ilegible
                queda marcado para completar a mano.
              </CardDescription>
            </div>
            <div className="flex items-center gap-2">
              <input
                ref={cameraInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                onChange={handlePhotoSelected}
                className="hidden"
              />
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                onChange={handlePhotoSelected}
                className="hidden"
              />
              <Button
                type="button"
                size="sm"
                onClick={() => cameraInputRef.current?.click()}
                disabled={scanningPhoto}
              >
                <Camera className="h-3.5 w-3.5" />
                {scanningPhoto ? "Leyendo..." : "Tomar Foto"}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => fileInputRef.current?.click()}
                disabled={scanningPhoto}
              >
                <Upload className="h-3.5 w-3.5" />
                Subir Imagen
              </Button>
              <Button
                type="button"
                variant={showLoadCard ? "secondary" : "outline"}
                size="sm"
                onClick={() => setShowLoadCard(!showLoadCard)}
                className="text-xs gap-1"
              >
                <Plus className="h-3.5 w-3.5" />
                {showLoadCard ? "Ocultar" : "Manual"}
              </Button>
            </div>
          </div>
        </CardHeader>

        {showLoadCard && (
          <CardContent className="space-y-4">
            <div className="flex justify-end">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 text-[11px] text-muted-foreground"
                onClick={() => setShowTextHelper(!showTextHelper)}
              >
                <Sparkles className="h-3 w-3 mr-1" />
                {showTextHelper
                  ? "Ocultar texto OCR"
                  : "Pegar texto de factura digital"}
              </Button>
            </div>

            {showTextHelper && (
              <div className="rounded-lg border bg-muted/30 p-3 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    Pegá el texto de una factura para autocompletar:
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={handleAnalyzeTextHint}
                    disabled={scanningPhoto}
                  >
                    <Sparkles className="h-3 w-3" />
                    Autocompletar
                  </Button>
                </div>
                <textarea
                  value={manualOcrHint}
                  onChange={(e) => setManualOcrHint(e.target.value)}
                  rows={3}
                  placeholder="Texto detectado en la foto o pegado manualmente..."
                  className="w-full rounded-md border bg-background p-2 font-mono text-xs"
                />
              </div>
            )}

            {scanStatus && (
              <div className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs font-medium text-foreground flex items-center justify-between gap-2">
                <span>{scanStatus}</span>
                {missingFields.length > 0 && (
                  <Badge variant="warning" className="text-[10px] shrink-0">
                    {missingFields.length} campo(s) a completar
                  </Badge>
                )}
              </div>
            )}

            <div
              className={`grid grid-cols-1 gap-4 ${
                photoPreview ? "lg:grid-cols-3" : ""
              }`}
            >
              {photoPreview && (
                <div className="rounded-lg border bg-muted/20 p-3 flex flex-col justify-between space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-muted-foreground">
                      Vista previa
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6"
                      onClick={() => setPhotoPreview(null)}
                      title="Quitar foto"
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                  <div className="relative overflow-hidden rounded border bg-black/5 flex items-center justify-center max-h-64">
                    <img
                      src={photoPreview}
                      alt="Foto de factura"
                      className="max-h-64 w-auto object-contain"
                    />
                  </div>
                </div>
              )}

              <form
                onSubmit={handleCreateInvoice}
                className={`grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 ${
                  photoPreview ? "lg:col-span-2" : ""
                }`}
              >
                <div className="space-y-1">
                  <label className="text-xs font-medium flex items-center">
                    <span>Proveedor</span>
                    {fieldBadge("proveedor")}
                  </label>
                  <Input
                    list="inv-proveedores-list"
                    value={formProveedor}
                    onChange={(e) => setFormProveedor(e.target.value)}
                    placeholder="Ej. Los Gringos, CocaCola..."
                    className={
                      missingFields.includes("proveedor")
                        ? "border-amber-500 ring-1 ring-amber-500/30"
                        : ""
                    }
                    required
                  />
                  <datalist id="inv-proveedores-list">
                    {suggestions.proveedores.map((p, i) => (
                      <option key={i} value={p.proveedor} />
                    ))}
                  </datalist>
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-medium flex items-center">
                    <span>Monto Total ($)</span>
                    {fieldBadge("monto")}
                  </label>
                  <Input
                    type="number"
                    step="any"
                    value={formMonto}
                    onChange={(e) => setFormMonto(e.target.value)}
                    placeholder="0.00"
                    className={
                      missingFields.includes("monto")
                        ? "border-amber-500 ring-1 ring-amber-500/30"
                        : ""
                    }
                    required
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-medium flex items-center">
                    <span>N° Comprobante</span>
                    {fieldBadge("numero_factura")}
                  </label>
                  <Input
                    value={formNumero}
                    onChange={(e) => setFormNumero(e.target.value)}
                    placeholder="0001-00045812 (opcional)"
                    className={
                      missingFields.includes("numero_factura")
                        ? "border-amber-500 ring-1 ring-amber-500/30"
                        : ""
                    }
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-medium flex items-center">
                    <span>Categoría / Rubro</span>
                    {fieldBadge("categoria")}
                  </label>
                  <Input
                    list="inv-categorias-list"
                    value={formCategoria}
                    onChange={(e) => setFormCategoria(e.target.value)}
                    placeholder="Materia Prima, Bebidas..."
                  />
                  <datalist id="inv-categorias-list">
                    {suggestions.categorias.map((c, i) => (
                      <option key={i} value={c} />
                    ))}
                  </datalist>
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-medium flex items-center">
                    <span>Fecha de Emisión</span>
                    {fieldBadge("fecha_emision")}
                  </label>
                  <Input
                    type="date"
                    value={formFechaEmision}
                    onChange={(e) => setFormFechaEmision(e.target.value)}
                    required
                  />
                </div>

                <div className="space-y-1 sm:col-span-2">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <label className="text-xs font-semibold text-primary">
                      Recordatorio Vto. (Editable)
                    </label>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() =>
                          setFormFechaVencimiento(addDays(today, 7))
                        }
                        className="rounded border px-1.5 py-0.5 text-[10px] hover:bg-muted"
                      >
                        +7d
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setFormFechaVencimiento(addDays(today, 14))
                        }
                        className="rounded border px-1.5 py-0.5 text-[10px] hover:bg-muted"
                      >
                        +14d
                      </button>
                      {proximoCorte.date && (
                        <button
                          type="button"
                          onClick={() =>
                            setFormFechaVencimiento(proximoCorte.date)
                          }
                          className="rounded border px-1.5 py-0.5 text-[10px] hover:bg-muted"
                        >
                          Próx. {proximoCorte.dayName}
                        </button>
                      )}
                    </div>
                  </div>
                  <Input
                    type="date"
                    value={formFechaVencimiento}
                    onChange={(e) => setFormFechaVencimiento(e.target.value)}
                    required
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-medium">Estado Inicial</label>
                  <select
                    value={formEstadoPago}
                    onChange={(e) =>
                      setFormEstadoPago(
                        e.target.value as "pendiente" | "pagado"
                      )
                    }
                    className="h-9 w-full rounded-md border border-input bg-background px-3 text-xs font-medium"
                  >
                    <option value="pendiente">Pendiente (Cta. Cte.)</option>
                    <option value="pagado">Ya Pagada</option>
                  </select>
                </div>

                <div className="space-y-1 sm:col-span-3">
                  <label className="text-xs font-medium">Detalle / Notas</label>
                  <Input
                    value={formDescripcion}
                    onChange={(e) => setFormDescripcion(e.target.value)}
                    placeholder="Detalle de mercadería u observaciones"
                  />
                </div>

                <div className="flex items-end">
                  <Button
                    type="submit"
                    className="w-full"
                    disabled={savingInvoice}
                  >
                    <Plus className="h-4 w-4" />
                    {savingInvoice ? "Guardando..." : "Guardar Factura"}
                  </Button>
                </div>
              </form>
            </div>
          </CardContent>
        )}
      </Card>

      {/* 2. KPIs Principales de Tesorería y Pagos */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Card className="border-border">
          <CardContent className="p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground font-medium">
                Pendiente de Pago
              </span>
              <DollarSign className="h-4 w-4 text-primary" />
            </div>
            <div className="mt-2 text-2xl font-bold">
              {money(kpis.total_deuda || 0)}
            </div>
            <span className="text-[11px] text-muted-foreground">
              {kpis.total_facturas_pendientes || 0} facturas pendientes
            </span>
          </CardContent>
        </Card>

        <Card className="border-primary/40 bg-primary/5">
          <CardContent className="p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs text-primary font-semibold">
                Lote {proximoCorte.dayName}
              </span>
              <Calendar className="h-4 w-4 text-primary" />
            </div>
            <div className="mt-2 text-2xl font-bold text-primary">
              {money(kpis.monto_proximo_corte || 0)}
            </div>
            <span className="text-[11px] text-muted-foreground">
              Corte: {proximoCorte.date || "Programado"} · {lote.length} ítems
            </span>
          </CardContent>
        </Card>

        <Card className="border-border">
          <CardContent className="p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground font-medium">
                Vencidas / +7 días
              </span>
              <AlertTriangle className="h-4 w-4 text-red-500" />
            </div>
            <div className="mt-2 text-2xl font-bold text-red-600 dark:text-red-400">
              {kpis.total_vencidas || 0}
            </div>
            <span className="text-[11px] text-muted-foreground">
              {kpis.total_mas_de_una_semana || 0} con ≥ 7 días cargadas
            </span>
          </CardContent>
        </Card>

        <Card className="border-emerald-500/30 bg-emerald-500/5">
          <CardContent className="p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs text-emerald-700 dark:text-emerald-400 font-medium">
                Abonadas
              </span>
              <CheckCircle2 className="h-4 w-4 text-emerald-500" />
            </div>
            <div className="mt-2 text-2xl font-bold text-emerald-600 dark:text-emerald-400">
              {money(kpis.total_pagado || 0)}
            </div>
            <span className="text-[11px] text-muted-foreground">
              {kpis.total_facturas_pagadas || 0} facturas pagadas
            </span>
          </CardContent>
        </Card>
      </div>

      {/* 3. Selector de Subpestañas */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant={activeSubTab === "lote" ? "default" : "outline"}
            size="sm"
            onClick={() => setActiveSubTab("lote")}
            className="text-xs"
          >
            <Calendar className="h-3.5 w-3.5 mr-1.5" />
            Lote {proximoCorte.dayName} ({lote.length})
          </Button>
          <Button
            variant={activeSubTab === "cuentas" ? "default" : "outline"}
            size="sm"
            onClick={() => setActiveSubTab("cuentas")}
            className="text-xs"
          >
            <Building2 className="h-3.5 w-3.5 mr-1.5" />
            Proveedores ({cuentas.length})
          </Button>
          <Button
            variant={activeSubTab === "pagadas" ? "default" : "outline"}
            size="sm"
            onClick={() => setActiveSubTab("pagadas")}
            className="text-xs"
          >
            <CheckCircle2 className="h-3.5 w-3.5 mr-1.5" />
            Pagadas ({pagadas.length})
          </Button>
          <Button
            variant={activeSubTab === "facturas" ? "default" : "outline"}
            size="sm"
            onClick={() => setActiveSubTab("facturas")}
            className="text-xs"
          >
            <FileText className="h-3.5 w-3.5 mr-1.5" />
            Todas ({facturas.length})
          </Button>
        </div>

        {activeSubTab === "facturas" && (
          <div className="flex items-center gap-2">
            <select
              value={filterEstado}
              onChange={(e) => setFilterEstado(e.target.value)}
              className="h-8 rounded-md border border-input bg-background px-2.5 text-xs font-medium"
            >
              <option value="todos">Todos los Estados</option>
              <option value="pendiente">Solo Pendientes</option>
              <option value="pagado">Solo Pagadas</option>
            </select>
          </div>
        )}
      </div>

      {/* 4. Vista 1: Planificador de Pagos (Martes y Viernes) con pago por lote */}
      {activeSubTab === "lote" && (
        <Card className="border-primary/20">
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="text-base font-bold flex items-center gap-2">
                  <span>Próximo Lote de Pagos: {proximoCorte.dayName}</span>
                  <Badge
                    variant="outline"
                    className="text-xs bg-primary/10 text-primary"
                  >
                    {proximoCorte.date}
                  </Badge>
                </CardTitle>
                <CardDescription className="text-xs mt-1">
                  Facturas vencidas o próximas a vencer listas para abonar. Al
                  registrar el pago desaparecen de esta lista y pasan a
                  &ldquo;Pagadas&rdquo;.
                </CardDescription>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {selectedLoteItems.length > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    className="h-8 text-xs bg-emerald-600 hover:bg-emerald-700 text-white"
                    onClick={() =>
                      openPayDialog({
                        ids: selectedLoteItems.map((i) => i.id),
                        label: `Lote seleccionado (${selectedLoteItems.length} facturas)`,
                        total: selectedLoteTotal,
                        hasNonFudo: selectedLoteItems.some(
                          (i) => i.origen !== "fudo"
                        ),
                      })
                    }
                  >
                    <Wallet className="h-3.5 w-3.5" />
                    Pagar {selectedLoteItems.length} seleccionadas (
                    {money(selectedLoteTotal)})
                  </Button>
                )}
                {lote.length > 0 && selectedLoteItems.length === 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8 text-xs"
                    onClick={() =>
                      openPayDialog({
                        ids: lote.map((i) => i.id),
                        label: `Lote completo ${proximoCorte.dayName} (${lote.length} facturas)`,
                        total: lote.reduce(
                          (s, i) => s + Number(i.monto || 0),
                          0
                        ),
                        hasNonFudo: lote.some((i) => i.origen !== "fudo"),
                      })
                    }
                  >
                    <Check className="h-3.5 w-3.5 text-emerald-600" />
                    Pagar Todo el Lote ({money(kpis.monto_proximo_corte || 0)})
                  </Button>
                )}
              </div>
            </div>
          </CardHeader>
          <CardContent>
            {loading && !data ? (
              <div className="p-8 text-center text-xs text-muted-foreground">
                Cargando facturas...
              </div>
            ) : lote.length > 0 ? (
              <div className="rounded-md border overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-9 text-center">
                        <input
                          type="checkbox"
                          checked={allLoteSelected}
                          onChange={toggleSelectAllLote}
                          aria-label="Seleccionar todas"
                        />
                      </TableHead>
                      <TableHead>Proveedor</TableHead>
                      <TableHead>Comprobante</TableHead>
                      <TableHead>Emisión</TableHead>
                      <TableHead>Vto. (Editable)</TableHead>
                      <TableHead className="text-right">Monto</TableHead>
                      <TableHead className="text-right">Acción</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {lote.map((item: any) => {
                      const isChecked = selectedIds.includes(String(item.id));
                      return (
                        <TableRow key={item.id} className="hover:bg-muted/50">
                          <TableCell className="text-center">
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={() => toggleSelectInvoice(item.id)}
                              aria-label={`Seleccionar factura de ${item.proveedor}`}
                            />
                          </TableCell>
                          <TableCell className="font-semibold text-xs">
                            <div>{item.proveedor}</div>
                            <span className="text-[10px] text-muted-foreground font-normal">
                              {item.dias_desde_carga}d cargada · {item.origen}
                            </span>
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">
                            {item.numero_factura || item.descripcion || "S/N"}
                          </TableCell>
                          <TableCell className="text-xs">
                            {item.fecha_emision}
                          </TableCell>
                          <TableCell className="text-xs">
                            {editingDueId === item.id ? (
                              <div className="flex items-center gap-1">
                                <Input
                                  type="date"
                                  value={editingDueDate}
                                  onChange={(e) =>
                                    setEditingDueDate(e.target.value)
                                  }
                                  className="h-7 w-32 text-xs"
                                />
                                <Button
                                  size="sm"
                                  className="h-7 px-2 text-xs"
                                  disabled={busyId === item.id}
                                  onClick={() =>
                                    handleSaveCustomDueDate(item.id)
                                  }
                                >
                                  OK
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="h-7 px-1.5 text-xs"
                                  onClick={() => setEditingDueId(null)}
                                >
                                  <X className="h-3 w-3" />
                                </Button>
                              </div>
                            ) : (
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={
                                    item.fecha_vencimiento < today
                                      ? "text-red-500 font-semibold"
                                      : "text-foreground"
                                  }
                                >
                                  {item.fecha_vencimiento}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingDueId(item.id);
                                    setEditingDueDate(item.fecha_vencimiento);
                                  }}
                                  className="text-muted-foreground hover:text-primary"
                                  title="Modificar fecha de vencimiento"
                                >
                                  <Edit3 className="h-3 w-3" />
                                </button>
                              </div>
                            )}
                          </TableCell>
                          <TableCell className="text-right text-xs font-bold">
                            {editingAmountId === item.id ? (
                              <div className="flex items-center justify-end gap-1">
                                <Input
                                  type="number"
                                  step="any"
                                  value={editingAmountVal}
                                  onChange={(e) =>
                                    setEditingAmountVal(e.target.value)
                                  }
                                  className="h-7 w-24 text-xs text-right"
                                />
                                <Button
                                  size="sm"
                                  className="h-7 px-2 text-xs"
                                  disabled={busyId === item.id}
                                  onClick={() =>
                                    handleSaveCustomAmount(item.id)
                                  }
                                >
                                  OK
                                </Button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                className="hover:underline"
                                title="Clic para corregir monto"
                                onClick={() => {
                                  setEditingAmountId(item.id);
                                  setEditingAmountVal(String(item.monto));
                                }}
                              >
                                {money(item.monto)}
                              </button>
                            )}
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex items-center justify-end gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                disabled={busyId === item.id}
                                onClick={() =>
                                  openPayDialog({
                                    ids: [item.id],
                                    label: `${item.proveedor} · ${
                                      item.numero_factura ||
                                      item.descripcion ||
                                      "Factura"
                                    }`,
                                    total: Number(item.monto || 0),
                                    hasNonFudo: item.origen !== "fudo",
                                  })
                                }
                                className="h-7 text-xs gap-1 bg-emerald-600 hover:bg-emerald-700 text-white"
                              >
                                <Check className="h-3 w-3" />
                                Pagar
                              </Button>
                              {confirmDeleteId === item.id ? (
                                <Button
                                  type="button"
                                  variant="destructive"
                                  size="sm"
                                  className="h-7 px-2 text-[11px]"
                                  disabled={busyId === item.id}
                                  onClick={() => handleDeleteInvoice(item.id)}
                                >
                                  ¿Borrar?
                                </Button>
                              ) : (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  className="h-7 w-7 text-muted-foreground hover:text-red-500"
                                  title="Eliminar factura"
                                  onClick={() => setConfirmDeleteId(item.id)}
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </Button>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <div className="p-8 text-center text-xs text-muted-foreground border rounded-md">
                Todo al día: no hay facturas pendientes para el lote de{" "}
                {proximoCorte.dayName}.
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* 5. Vista 2: Cuentas Corrientes por Proveedor */}
      {activeSubTab === "cuentas" && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold">
              Cuentas Corrientes por Proveedor
            </CardTitle>
            <CardDescription className="text-xs">
              Hacé clic en un proveedor para ver sus comprobantes, pagar
              individualmente o saldar todas sus pendientes.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {cuentas.length > 0 ? (
              <div className="rounded-md border overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-9"></TableHead>
                      <TableHead>Proveedor</TableHead>
                      <TableHead className="text-center">Pendientes</TableHead>
                      <TableHead className="text-center">Vencidas</TableHead>
                      <TableHead>Próx. Vto.</TableHead>
                      <TableHead className="text-right">Pagado</TableHead>
                      <TableHead className="text-right">Saldo Deuda</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {cuentas.map((c: any) => {
                      const isExpanded = !!expandedProv[c.proveedor_key];
                      const pendingList = (c.facturas || []).filter(
                        (f: any) => f.estado_pago === "pendiente"
                      );
                      return (
                        <React.Fragment key={c.proveedor_key}>
                          <TableRow
                            className="cursor-pointer hover:bg-muted/50 transition-colors"
                            onClick={() => toggleProv(c.proveedor_key)}
                          >
                            <TableCell className="text-center p-2">
                              {isExpanded ? (
                                <ChevronDown className="h-4 w-4 text-muted-foreground mx-auto" />
                              ) : (
                                <ChevronRight className="h-4 w-4 text-muted-foreground mx-auto" />
                              )}
                            </TableCell>
                            <TableCell className="font-semibold text-xs">
                              {c.proveedor}
                            </TableCell>
                            <TableCell className="text-center text-xs">
                              <Badge
                                variant={
                                  c.facturas_pendientes > 0
                                    ? "warning"
                                    : "secondary"
                                }
                                className="text-[10px]"
                              >
                                {c.facturas_pendientes}
                              </Badge>
                            </TableCell>
                            <TableCell className="text-center text-xs">
                              {c.facturas_vencidas > 0 ? (
                                <Badge
                                  variant="destructive"
                                  className="text-[10px]"
                                >
                                  {c.facturas_vencidas}
                                </Badge>
                              ) : (
                                <span className="text-muted-foreground">0</span>
                              )}
                            </TableCell>
                            <TableCell className="text-xs text-muted-foreground">
                              {c.proximo_vencimiento || "-"}
                            </TableCell>
                            <TableCell className="text-right text-xs text-emerald-600 dark:text-emerald-400">
                              {money(c.total_pagado || 0)}
                            </TableCell>
                            <TableCell className="text-right text-xs font-bold text-foreground">
                              {money(c.total_deuda)}
                            </TableCell>
                          </TableRow>

                          {isExpanded && (
                            <TableRow className="bg-muted/30 hover:bg-muted/30">
                              <TableCell colSpan={7} className="p-3 pl-6">
                                <div className="rounded-lg border bg-background/90 p-3 space-y-2.5">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <span className="text-xs font-semibold text-muted-foreground">
                                      Comprobantes de {c.proveedor} (
                                      {c.facturas.length})
                                    </span>
                                    {pendingList.length > 0 && (
                                      <Button
                                        type="button"
                                        size="sm"
                                        className="h-7 text-xs bg-emerald-600 hover:bg-emerald-700 text-white"
                                        onClick={() =>
                                          openPayDialog({
                                            ids: pendingList.map(
                                              (f: any) => f.id
                                            ),
                                            label: `Saldar ${c.proveedor} (${pendingList.length} facturas pendientes)`,
                                            total: Number(c.total_deuda || 0),
                                            hasNonFudo: pendingList.some(
                                              (f: any) => f.origen !== "fudo"
                                            ),
                                          })
                                        }
                                      >
                                        <Wallet className="h-3 w-3" />
                                        Pagar Todas las Pendientes (
                                        {money(c.total_deuda)})
                                      </Button>
                                    )}
                                  </div>
                                  <div className="divide-y divide-border text-xs">
                                    {c.facturas.map((f: any) => (
                                      <div
                                        key={f.id}
                                        className="flex flex-wrap items-center justify-between py-2 gap-3"
                                      >
                                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                                          <span className="font-medium truncate">
                                            {f.numero_factura ||
                                              f.descripcion ||
                                              "Factura"}
                                          </span>
                                          <span className="text-[11px] text-muted-foreground">
                                            Emitida: {f.fecha_emision} · Vto:{" "}
                                            {f.fecha_vencimiento}
                                          </span>
                                          {f.estado_pago === "pagado" &&
                                            f.fecha_pago && (
                                              <span className="text-[11px] text-emerald-600 dark:text-emerald-400">
                                                Pagada {f.fecha_pago} (
                                                {f.medio_pago})
                                              </span>
                                            )}
                                        </div>
                                        <div className="flex items-center gap-2.5 shrink-0">
                                          <span className="font-bold">
                                            {money(f.monto)}
                                          </span>
                                          <Badge
                                            variant={
                                              f.estado_pago === "pagado"
                                                ? "success"
                                                : "warning"
                                            }
                                            className="text-[10px]"
                                          >
                                            {f.estado_pago}
                                          </Badge>
                                          {f.estado_pago === "pagado" ? (
                                            <Button
                                              type="button"
                                              variant="outline"
                                              size="sm"
                                              disabled={busyId === f.id}
                                              onClick={() =>
                                                handleRevertToPending([f.id])
                                              }
                                              className="h-7 px-2 text-[11px]"
                                            >
                                              <RotateCcw className="h-3 w-3" />
                                              Pendiente
                                            </Button>
                                          ) : (
                                            <Button
                                              type="button"
                                              size="sm"
                                              disabled={busyId === f.id}
                                              onClick={() =>
                                                openPayDialog({
                                                  ids: [f.id],
                                                  label: `${c.proveedor} · ${
                                                    f.numero_factura ||
                                                    f.descripcion ||
                                                    "Factura"
                                                  }`,
                                                  total: Number(f.monto || 0),
                                                  hasNonFudo:
                                                    f.origen !== "fudo",
                                                })
                                              }
                                              className="h-7 px-2.5 text-[11px] bg-emerald-600 hover:bg-emerald-700 text-white"
                                            >
                                              <Check className="h-3 w-3" />
                                              Pagar
                                            </Button>
                                          )}
                                        </div>
                                      </div>
                                    ))}
                                  </div>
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
            ) : (
              <div className="p-8 text-center text-xs text-muted-foreground border rounded-md">
                No hay cuentas corrientes registradas.
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* 6. Vista 3: Historial de Facturas Pagadas */}
      {activeSubTab === "pagadas" && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-emerald-500" />
              Historial de Facturas Pagadas
            </CardTitle>
            <CardDescription className="text-xs">
              Comprobantes ya abonados con fecha, medio/caja y referencia. Podés
              revertir cualquier pago a pendiente si hubo un error.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {pagadas.length > 0 ? (
              <div className="rounded-md border overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Fecha Pago</TableHead>
                      <TableHead>Proveedor</TableHead>
                      <TableHead>Comprobante</TableHead>
                      <TableHead>Medio / Caja</TableHead>
                      <TableHead>Nota</TableHead>
                      <TableHead className="text-right">Monto</TableHead>
                      <TableHead className="text-right">Acción</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {pagadas.map((f: any) => (
                      <TableRow key={f.id} className="hover:bg-muted/50">
                        <TableCell className="text-xs font-medium text-emerald-700 dark:text-emerald-400">
                          {f.fecha_pago || f.fecha_emision}
                        </TableCell>
                        <TableCell className="font-semibold text-xs">
                          {f.proveedor}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {f.numero_factura || f.descripcion || "S/N"}
                        </TableCell>
                        <TableCell className="text-xs">
                          <Badge variant="outline" className="text-[10px]">
                            {f.medio_pago}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground max-w-[180px] truncate">
                          {f.nota_pago || "-"}
                        </TableCell>
                        <TableCell className="text-right text-xs font-bold">
                          {money(f.monto)}
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busyId === f.id}
                            onClick={() => handleRevertToPending([f.id])}
                            className="h-7 text-xs gap-1"
                          >
                            <RotateCcw className="h-3 w-3" />
                            Volver a Pendiente
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <div className="p-8 text-center text-xs text-muted-foreground border rounded-md">
                Todavía no hay facturas marcadas como pagadas.
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* 7. Vista 4: Listado General de Facturas */}
      {activeSubTab === "facturas" && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold">
              Todas las Facturas
            </CardTitle>
            <CardDescription className="text-xs">
              Historial completo de compras cargadas por foto, manualmente o
              sincronizadas desde Fudo.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {facturas.length > 0 ? (
              <div className="rounded-md border overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Emisión</TableHead>
                      <TableHead>Proveedor</TableHead>
                      <TableHead>Comprobante</TableHead>
                      <TableHead>Vto. (Editable)</TableHead>
                      <TableHead>Medio</TableHead>
                      <TableHead className="text-right">Monto</TableHead>
                      <TableHead className="text-center">Estado</TableHead>
                      <TableHead className="text-right">Acciones</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {facturas.map((f: any) => (
                      <TableRow key={f.id} className="hover:bg-muted/50">
                        <TableCell className="text-xs">
                          {f.fecha_emision}
                        </TableCell>
                        <TableCell className="font-semibold text-xs">
                          {f.proveedor}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {f.numero_factura || f.descripcion || "S/N"}
                        </TableCell>
                        <TableCell className="text-xs">
                          {editingDueId === f.id ? (
                            <div className="flex items-center gap-1">
                              <Input
                                type="date"
                                value={editingDueDate}
                                onChange={(e) =>
                                  setEditingDueDate(e.target.value)
                                }
                                className="h-7 w-32 text-xs"
                              />
                              <Button
                                size="sm"
                                className="h-7 px-2 text-xs"
                                onClick={() => handleSaveCustomDueDate(f.id)}
                              >
                                OK
                              </Button>
                            </div>
                          ) : (
                            <div className="flex items-center gap-1.5">
                              <span>{f.fecha_vencimiento}</span>
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingDueId(f.id);
                                  setEditingDueDate(f.fecha_vencimiento);
                                }}
                                className="text-muted-foreground hover:text-primary"
                                title="Modificar recordatorio de vencimiento"
                              >
                                <Edit3 className="h-3 w-3" />
                              </button>
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {f.medio_pago}
                        </TableCell>
                        <TableCell className="text-right text-xs font-bold">
                          {money(f.monto)}
                        </TableCell>
                        <TableCell className="text-center text-xs">
                          <Badge
                            variant={
                              f.estado_pago === "pagado" ? "success" : "warning"
                            }
                            className="text-[10px]"
                          >
                            {f.estado_pago}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex items-center justify-end gap-1.5">
                            {f.estado_pago === "pagado" ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={busyId === f.id}
                                onClick={() => handleRevertToPending([f.id])}
                                className="h-7 text-xs gap-1"
                              >
                                <RotateCcw className="h-3 w-3" />
                                Pendiente
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                size="sm"
                                disabled={busyId === f.id}
                                onClick={() =>
                                  openPayDialog({
                                    ids: [f.id],
                                    label: `${f.proveedor} · ${
                                      f.numero_factura ||
                                      f.descripcion ||
                                      "Factura"
                                    }`,
                                    total: Number(f.monto || 0),
                                    hasNonFudo: f.origen !== "fudo",
                                  })
                                }
                                className="h-7 text-xs gap-1 bg-emerald-600 hover:bg-emerald-700 text-white"
                              >
                                <Check className="h-3 w-3" />
                                Pagar
                              </Button>
                            )}
                            {confirmDeleteId === f.id ? (
                              <Button
                                type="button"
                                variant="destructive"
                                size="sm"
                                className="h-7 px-2 text-[11px]"
                                disabled={busyId === f.id}
                                onClick={() => handleDeleteInvoice(f.id)}
                              >
                                ¿Borrar?
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 text-muted-foreground hover:text-red-500"
                                title="Eliminar factura"
                                onClick={() => setConfirmDeleteId(f.id)}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <div className="p-8 text-center text-xs text-muted-foreground border rounded-md">
                No se encontraron facturas con los filtros seleccionados.
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
