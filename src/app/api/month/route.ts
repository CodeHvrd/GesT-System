import { NextResponse } from "next/server";
import { buildMonthReport } from "@/lib/analytics/local-analytics";
import { hydrateLocalFromPostgres } from "@/lib/db/pg-sync";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const force = searchParams.get("refresh") === "1";
    await hydrateLocalFromPostgres(force);
    const mk = searchParams.get("key") || searchParams.get("month") || undefined;
    const data = buildMonthReport(mk);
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
