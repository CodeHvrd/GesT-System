import { NextResponse } from "next/server";
import {
  getBalanceMensualSnapshot,
  syncBalanceMensual,
} from "@/lib/sheets/balance-mensual";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const mes = searchParams.get("mes") || undefined;
    const data = await getBalanceMensualSnapshot(mes);
    return NextResponse.json({ ok: true, ...data });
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
    const report = await syncBalanceMensual({
      mesKey: body.mes ? String(body.mes) : undefined,
      sheetUrl: body.sheet_url ? String(body.sheet_url) : undefined,
      tabName: body.tab_name ? String(body.tab_name) : undefined,
      csvText: body.csv_text ? String(body.csv_text) : undefined,
    });
    const state = await getBalanceMensualSnapshot(report.mes_key);
    return NextResponse.json({ ok: true, ...state });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: (err as Error).message },
      { status: 400 }
    );
  }
}
