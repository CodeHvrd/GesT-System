import { NextResponse } from "next/server";
import {
  getGastosVirtualesSummary,
  syncGastosVirtuales,
} from "@/lib/sheets/gastos-virtuales";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const mes = searchParams.get("mes") || undefined;
    const data = await getGastosVirtualesSummary(mes);
    return NextResponse.json(
      { ok: true, ...data },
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
    const data = await syncGastosVirtuales({
      mesKey: body.mes ? String(body.mes) : undefined,
      sheetUrl: body.sheet_url ? String(body.sheet_url) : undefined,
      tabName: body.tab_name ? String(body.tab_name) : undefined,
      csvText: body.csv_text ? String(body.csv_text) : undefined,
    });
    return NextResponse.json({ ok: true, ...data });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: (err as Error).message },
      { status: 400 }
    );
  }
}
