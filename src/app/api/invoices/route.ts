import { NextResponse } from "next/server";
import {
  createInvoice,
  deleteInvoice,
  getInvoicesReport,
  updateInvoicesBatch,
  updateInvoiceStatus,
} from "@/lib/invoices/service";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const estado = searchParams.get("estado") || undefined;
    const proveedor = searchParams.get("proveedor") || undefined;

    const report = await getInvoicesReport({ estado, proveedor });
    return NextResponse.json(
      { ok: true, ...report },
      { headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: (err as Error).message },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const created = await createInvoice(body);
    if (!created.ok) {
      return NextResponse.json(created, { status: 400 });
    }
    const report = await getInvoicesReport();
    return NextResponse.json({ ...created, ...report });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: (err as Error).message },
      { status: 500 }
    );
  }
}

export async function PATCH(request: Request) {
  try {
    const body = await request.json();
    const {
      invoice_id,
      invoice_ids,
      estado,
      fecha_pago,
      fecha_vencimiento,
      fecha_emision,
      proveedor,
      numero_factura,
      descripcion,
      categoria,
      monto,
      medio_pago,
      caja_origen,
      nota_pago,
      registrar_en_caja,
      filter_estado,
      filter_proveedor,
    } = body;

    const extra = {
      fecha_vencimiento,
      fecha_emision,
      proveedor,
      numero_factura,
      descripcion,
      categoria,
      monto,
      medio_pago,
      caja_origen,
      nota_pago,
      registrar_en_caja: Boolean(registrar_en_caja),
    };

    // Actualización en lote (múltiples facturas)
    if (Array.isArray(invoice_ids) && invoice_ids.length > 0) {
      const batchRes = await updateInvoicesBatch(
        invoice_ids,
        estado || "pagado",
        fecha_pago,
        extra
      );
      if (!batchRes.ok && !batchRes.partial) {
        return NextResponse.json(batchRes, { status: 400 });
      }
      const report = await getInvoicesReport({
        estado: filter_estado,
        proveedor: filter_proveedor,
      });
      return NextResponse.json({ ...batchRes, ...report });
    }

    if (!invoice_id) {
      return NextResponse.json(
        { ok: false, error: "invoice_id o invoice_ids es obligatorio." },
        { status: 400 }
      );
    }

    const res = await updateInvoiceStatus(invoice_id, estado, fecha_pago, extra);
    if (!res.ok) {
      return NextResponse.json(res, { status: 400 });
    }

    const report = await getInvoicesReport({
      estado: filter_estado,
      proveedor: filter_proveedor,
    });
    return NextResponse.json({ ...res, ...report });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: (err as Error).message },
      { status: 500 }
    );
  }
}

export async function DELETE(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    let invoiceId = searchParams.get("id") || searchParams.get("invoice_id") || "";
    const filterEstado = searchParams.get("estado") || undefined;
    const filterProv = searchParams.get("proveedor") || undefined;

    if (!invoiceId) {
      try {
        const body = await request.json();
        invoiceId = String(body.invoice_id || body.id || "");
      } catch {
        // no body
      }
    }

    if (!invoiceId) {
      return NextResponse.json(
        { ok: false, error: "invoice_id es obligatorio para eliminar." },
        { status: 400 }
      );
    }

    const res = await deleteInvoice(invoiceId);
    if (!res.ok) {
      return NextResponse.json(res, { status: 400 });
    }

    const report = await getInvoicesReport({
      estado: filterEstado,
      proveedor: filterProv,
    });
    return NextResponse.json({ ...res, ...report });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: (err as Error).message },
      { status: 500 }
    );
  }
}
