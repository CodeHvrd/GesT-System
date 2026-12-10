import { describe, it, expect, beforeEach } from "vitest";
import { DatabaseSync, executeSql, initSqliteSchema, setTestSqliteDb } from "../src/lib/db/local-db";
import { parseCsv } from "../src/lib/sheets/sync";
import {
  parseBalanceCurrency,
  parseBalanceMensualGrid,
} from "../src/lib/sheets/balance-mensual";
import { GET as getBalanceApi, POST as postBalanceApi } from "../src/app/api/balance-mensual/route";
import { GET as getVirtualApi, POST as postVirtualApi } from "../src/app/api/gastos-virtuales/route";
import { parseGastosVirtualesGrid } from "../src/lib/sheets/gastos-virtuales";
import { buildMonthReport, buildWeekReport } from "../src/lib/analytics/local-analytics";
import { crossCheckContableWithFudo, parseContableRows } from "../src/lib/sheets/contable";

const REAL_BALANCE_CSV = `,,,,,,,,,,,,,,,,
FECHA,Ulises,Leandro,Sacha,Alexis,Nicolas,Guada,Fernando,Maruna,Carolina,Maxi,,GASTOS FIJOS,,,Movimientos,Aclaracion
1/11/2026,"$271,900",,,,,,,5hs,,,,ALQUILER,"$2,258,153.52",,Pago alquiler,Transferencia
2/11/2026,,"$100,000",,,,,,OFF,,,,TARJETA LOCAL,,,,
3/11/2026,,"$32,500",,,,,,8hs,,,,CONTADOR,,,,
4/11/2026,,,,,"$56,000",,,5.5hs,,,,DOLARES prest.,"$622,000.00",,,
5/11/2026,"$20,000","$183,600",,,,,,5.5hs,"$564,000",,,DOLARES marc.,,,,
6/11/2026,"$50,000","$50,000",,,,,,"$356,000",,,,EDEA,"$1,235,052.68",,,
7/11/2026,,,"$264,500",,,,"$40,000",5hs,,"$646,000",,OSSE,"$187,931.81",,,
9/11/2026,,"$7,437",,"$840,000",,,,OFF,,,,CAMUZZI,"$404,166.59",,,
10/11/2026,,"$9,135","$100,000",,"$48,000",,,8hs,,,,MGP,,,,
11/11/2026,,"$112,000",,,,," $138,250 ",5.5hs,,,,LEANDRO,"$1,020,468.05",,,
13/11/2026,,"$83,168",,,," $320,000 ",,"$200,000",,,,ULISES,"$341,900.00",,,
14/11/2026,,,"$336,000",,,,,5hs,,,,UTHGRA,"$47,080.41",,,
15/11/2026,,"$50,310",,"$50,000",,,,5hs,,,,SUELDOS VARIOS,"$268,000.00",,,
16/11/2026,,"$30,140.00",,,,,,OFF,,,,SUELDOS EMPLEADOS,"$7,131,118.05",,Movimientos,Monto
17/11/2026,,"$27,000",,"$40,000",,,,," $324,000 ",,,PAGOS AFIP,"$174,056.90",,Quincena y media Juanma,"$150,000.00"
18/11/2026,,"$84,000",,,,,,,,,,VEP,"$518,435.44",,Cometta,"$118,000.00"
20/11/2026,,"$19,019",,,,,,,,"$200,000",,,TOTAL,"$14,208,363.45",,,
21/11/2026,,,"$394,000","$354,000",,,"$200,000",,,,,GASTOS EXTRAS,,,,
22/11/2026,,"$4,600",,,,,,,,,,Indumentaria,"$737,149",,,
23/11/2026,,"$200,000",,,,,,"$250,000",,,,Extras cocina,"$150,000",,,
24/11/2026,,,,,"$50,000",,,,,,,Stickers,"$5,600",,,
25/11/2026,,,,,,,,,,,,Deck,,,,
26/11/2026,,,,,,,,,,,,Disney,"$23,999",,,
27/11/2026,,,,,,,,,,,,GoogleADS,"$10,718",,,
28/11/2026,,,,,,,,,,,,Movistar,"$9,982",,,
29/11/2026,,,,,,,,,,,,CM Tincho,"$350,000",,,
30/11/2026,,,,,,,,,,,,Sistema FUDO,"$105,450",,,
1/12/2026,,,,,,,,,,,,Ciageser,"$132,181",,Total,"$268,000.00"
TOTAL,"$341,900","$1,020,468","$1,094,500","$1,284,000","$154,000","$320,000","$378,250","$806,000","$1,088,000","$646,000",,CDI Delivery,"$100,000",,,
,,,,,,,,,,,,Green Control,"$60,000",,,
,,,,,,,,,,,,Medinilla,"$160,270",,,
,,,,,,,,,,,,Total,"$1,845,350",,,`;

describe("Balance Mensual parser, categorization & Contable provider grouping", () => {
  beforeEach(() => {
    const mem = new DatabaseSync(":memory:");
    initSqliteSchema(mem);
    setTestSqliteDb(mem);
  });

  it("parses Google Sheets en-US and es-AR currencies while ignoring hours/OFF", () => {
    expect(parseBalanceCurrency("$2,258,153.52")).toBe(2258153.52);
    expect(parseBalanceCurrency("$737,149")).toBe(737149);
    expect(parseBalanceCurrency("$1,020,468")).toBe(1020468);
    expect(parseBalanceCurrency("$ 2.258.153,52")).toBe(2258153.52);
    expect(parseBalanceCurrency("5hs")).toBeNull();
    expect(parseBalanceCurrency("5.5hs")).toBeNull();
    expect(parseBalanceCurrency("OFF")).toBeNull();
  });

  it("separates Sueldos TOTAL row, Gastos Fijos by category, Gastos Extras by category, and Movimientos Detallados", () => {
    const grid = parseCsv(REAL_BALANCE_CSV);
    const rep = parseBalanceMensualGrid(grid, {
      mesKey: "2026-11",
      hojaNombre: "NOVIEMBRE 26",
    });

    // 1. Sueldos fila TOTAL (10 empleados)
    expect(rep.sueldos.empleados.length).toBe(10);
    expect(rep.sueldos.total).toBe(7133118);
    const maruna = rep.sueldos.empleados.find((e) => e.empleado === "Maruna");
    expect(maruna?.total).toBe(806000);
    // Ignoró "5hs", "OFF", "8hs", "5.5hs" en los adelantos de Maruna
    expect(maruna?.adelantos_count).toBe(3);

    // 2. Gastos Fijos separados por categoría y diferenciando sueldos
    expect(rep.gastos_fijos.total_planilla).toBe(14208363.45);
    expect(rep.gastos_fijos.por_categoria.some((c) => c.categoria === "Alquiler e Inmueble")).toBe(true);
    expect(rep.gastos_fijos.por_categoria.some((c) => c.categoria === "Servicios Públicos")).toBe(true);
    expect(rep.gastos_fijos.por_categoria.some((c) => c.categoria === "Sueldos y Sindicato")).toBe(true);
    expect(rep.gastos_fijos.por_categoria.some((c) => c.categoria === "Impuestos y Cargas Fiscales")).toBe(true);
    expect(rep.gastos_fijos.total_operativos_sin_sueldos).toBeLessThan(rep.gastos_fijos.total_planilla);

    // 3. Gastos Extras separados por categoría
    expect(rep.gastos_extras.total_planilla).toBe(1845350);
    expect(rep.gastos_extras.total_calculado).toBe(1845349);
    expect(rep.gastos_extras.por_categoria.some((c) => c.categoria === "Marketing y Publicidad")).toBe(true);
    expect(rep.gastos_extras.por_categoria.some((c) => c.categoria === "Software y Suscripciones")).toBe(true);
    expect(rep.gastos_extras.por_categoria.some((c) => c.categoria === "Higiene y Servicios Técnicos")).toBe(true);

    // 4. Movimientos detallados (aclaraciones + montos)
    expect(rep.movimientos_detallados.total_monto).toBe(268000);
    expect(rep.movimientos_detallados.con_monto.length).toBe(2);
    expect(rep.movimientos_detallados.aclaraciones.length).toBe(1);
  });

  it("persists and retrieves Balance Mensual through /api/balance-mensual", async () => {
    const postRes = await postBalanceApi(
      new Request("http://localhost:3000/api/balance-mensual", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mes: "2026-11",
          tab_name: "NOVIEMBRE 26",
          csv_text: REAL_BALANCE_CSV,
        }),
      })
    );
    const postJson = await postRes.json();
    expect(postJson.ok).toBe(true);
    expect(postJson.report.gastos_extras.total_planilla).toBe(1845350);

    const getRes = await getBalanceApi(
      new Request("http://localhost:3000/api/balance-mensual?mes=2026-11")
    );
    const getJson = await getRes.json();
    expect(getJson.ok).toBe(true);
    expect(getJson.report.sueldos.empleados.length).toBe(10);
  });

  it("groups Cuenta Contable vs Fudo by provider and highlights disidencias", () => {
    const csv = `Fecha,Descripción,Cuenta,Tipo,Descripción,Entrada (D),Salida (H),Saldo,Observaciones
02/11/2026,Los Gringos,Proveedores Varios,Egresos Mercaderia,Fiambres,"$225.735,00",0,"$225.735,00",OK
02/11/2026,Papelera Sur,Proveedores Varios,Egresos Mercaderia,Bolsas,"$34.480,00",0,"$260.215,00",Falta Fudo`;
    const rows = parseContableRows(parseCsv(csv), "NOVIEMBRE 26");
    const check = crossCheckContableWithFudo(rows, [
      { id: "f1", fecha: "2026-11-02", proveedor: "Los Gringos", monto: 225735 },
      { id: "f2", fecha: "2026-11-03", proveedor: "CocaCola", monto: 90000 },
    ]);

    expect(check.proveedores_resumen.length).toBe(3);
    const gringos = check.proveedores_resumen.find((p) => p.proveedor === "Los Gringos");
    const papelera = check.proveedores_resumen.find((p) => p.proveedor === "Papelera Sur");
    const coca = check.proveedores_resumen.find((p) => p.proveedor === "CocaCola");

    expect(gringos?.estado).toBe("ok");
    expect(papelera?.estado).toBe("faltante_en_fudo");
    expect(coca?.estado).toBe("faltante_en_contable");
  });

  it("merges provider aliases like 'Los Gringos' (Sheets) with 'Los gringos Carniceria' (Fudo) and matches duplicate amounts by closest date", () => {
    const csv = `Fecha,Descripción,Cuenta,Tipo,Descripción,Entrada (D),Salida (H),Saldo,Observaciones
02/11/2026,Los Gringos,Proveedores Varios,Egresos Mercaderia,Carne,"$260.662,00",0,"$260.662,00",
07/11/2026,Los Gringos,Proveedores Varios,Egresos Mercaderia,Carne,"$198.625,00",0,"$459.287,00",
09/11/2026,Los Gringos,Proveedores Varios,Egresos Mercaderia,Carne,"$131.887,00",0,"$591.174,00",
20/11/2026,Los Gringos,Proveedores Varios,Egresos Mercaderia,Carne,"$131.887,00",0,"$723.061,00",`;
    const rows = parseContableRows(parseCsv(csv), "NOVIEMBRE 26");
    const check = crossCheckContableWithFudo(rows, [
      { id: "f1", fecha: "2026-11-02", proveedor: "Los gringos Carniceria", monto: 260662 },
      { id: "f2", fecha: "2026-11-10", proveedor: "Los gringos Carniceria", monto: 198625 },
      { id: "f3", fecha: "2026-11-09", proveedor: "Los gringos Carniceria", monto: 131887 },
      { id: "f4", fecha: "2026-11-21", proveedor: "Los gringos Carniceria", monto: 131887 },
    ]);

    // Debe consolidar ambos nombres en UN SOLO proveedor conciliado (0 disidencias)
    expect(check.proveedores_resumen.length).toBe(1);
    const merged = check.proveedores_resumen[0];
    expect(merged.proveedor).toBe("Los Gringos");
    expect(merged.fudo_nombres).toContain("Los gringos Carniceria");
    expect(merged.contable_count).toBe(4);
    expect(merged.fudo_count).toBe(4);
    expect(merged.diferencia).toBe(0);
    expect(merged.estado).toBe("ok");
    expect(check.discrepancias_pendientes.length).toBe(0);

    // Verificar que los dos montos repetidos ($131.887) matchearon por fecha más cercana
    const item09 = check.items.find((i) => i.fecha === "2026-11-09");
    const item20 = check.items.find((i) => i.fecha === "2026-11-20");
    expect(item09?.fudo_expense_id).toBe("f3");
    expect(item20?.fudo_expense_id).toBe("f4");
  });

  it("syncs Gastos Virtuales and integrates both Fudo expenses and Virtual expenses into Weekly and Monthly closes", async () => {
    // 1. Cargar gasto de Fudo en fudo_expenses para Noviembre S1
    executeSql(
      `INSERT INTO fudo_expenses (external_id, fecha, categoria, proveedor, proveedor_key, descripcion, monto, medio_pago, estado)
       VALUES ('fudo-nov-1', '2026-11-03', 'Compras y proveedores', 'Los gringos Carniceria', 'los gringos carniceria', 'Carne', 260662, 'Efectivo', 'confirmed')`
    );

    // 2. Cargar Gastos Virtuales (Mercado Pago + Galicia) vía /api/gastos-virtuales
    const virtualCsv = `Fecha,Proveedor,Billetera,Categoria,Detalle,Monto
04/11/2026,Sistema FUDO,Mercado Pago,Software,Abono mensual,"$105,450"
05/11/2026,EDEA,Banco Galicia,Servicios,Factura luz,"$420,000"`;

    const postV = await postVirtualApi(
      new Request("http://localhost:3000/api/gastos-virtuales", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mes: "2026-11",
          tab_name: "NOVIEMBRE 26",
          csv_text: virtualCsv,
        }),
      })
    );
    const vJson = await postV.json();
    expect(vJson.ok).toBe(true);
    expect(vJson.count).toBe(2);
    expect(vJson.total).toBe(525450);
    expect(vJson.por_billetera.length).toBe(2);

    const getV = await (
      await getVirtualApi(new Request("http://localhost:3000/api/gastos-virtuales?mes=2026-11"))
    ).json();
    expect(getV.ok).toBe(true);
    expect(getV.total).toBe(525450);

    // 3. Verificar que Cierre Semanal (2026-11-S1) y Mensual (2026-11) incluyan AMBOS (Fudo + Virtuales)
    const wk = buildWeekReport("2026-11-S1");
    expect(wk.gastos_fudo.total).toBe(260662);
    expect(wk.gastos_fudo.count).toBe(1);
    expect(wk.gastos_virtuales.total).toBe(525450);
    expect(wk.gastos_virtuales.count).toBe(2);
    expect(wk.resumen.gastos_total).toBe(786112);

    const mo = buildMonthReport("2026-11");
    expect(mo.gastos_fudo_total).toBe(260662);
    expect(mo.gastos_virtuales_total).toBe(525450);
    expect(mo.gastos_total).toBe(786112);
  });

  it("extracts the 3 bottom account totals from Facturación Digital matrix format", () => {
    const matrixCsv = `Fecha,Mercado Pago,Banco Galicia,Banco Macro
01/11/2026,"Luz 50k + Gas 30k","Proveedor A + Proveedor B",""
02/11/2026,"Varios","Alquiler","Impuestos"
TOTAL,"$1,250,000.00","$2,840,500.50","$610,000.00"`;

    const parsed = parseGastosVirtualesGrid(parseCsv(matrixCsv), {
      mesKey: "2026-11",
      hojaOrigen: "NOVIEMBRE 26",
    });

    expect(parsed.length).toBe(3);
    expect(parsed[0].billetera).toBe("Mercado Pago");
    expect(parsed[0].monto).toBe(1250000);
    expect(parsed[1].billetera).toBe("Banco Galicia");
    expect(parsed[1].monto).toBe(2840500.5);
    expect(parsed[2].billetera).toBe("Banco Macro");
    expect(parsed[2].monto).toBe(610000);
  });

  it("parses live multi-block Facturación Digital format (NOVIEMBRE 26) with 4 wallet blocks and exact dates", () => {
    const novDigitalCsv = `"PAGOS TRANSFERENCIA (mercadoPAGO) Fecha","Cuenta","Monto","COMENTARIOS ","PAGOS TRANSFERENCIA (Cta prov) Fecha","Cuenta","Monto","COMENTARIOS ","PAGOS TRANSFERENCIA (mercado pago) Fecha","Cuenta","Monto","COMENTARIOS ","","PAGOS TRANSFERENCIA (pvcia y PEYA) Fecha","Cuenta","Monto","COMENTARIOS "
"1/11/2026","Leandro","","","1/11/2026","Leandro","","","1/11/2026","Ulises","$405,450.00","Sacha - Fudo","","1/11/2026","Ulises","$271,900.00","Ulises (peya)"
"5/11/2026","Leandro","$905,600.00","LosGringos / AmiGrafica","5/11/2026","Leandro","$947,600.00","Leandro / Carolina / TinchoCM","5/11/2026","Ulises","","","","5/11/2026","Ulises","",""
"","","$905,600.00","","","","$947,600.00","","","","$405,450.00","","","","","$271,900.00",""`;

    const parsed = parseGastosVirtualesGrid(parseCsv(novDigitalCsv), {
      mesKey: "2026-11",
      hojaOrigen: "NOVIEMBRE 26",
    });

    expect(parsed.length).toBe(4);
    const total = parsed.reduce((s, r) => s + r.monto, 0);
    expect(total).toBe(905600 + 947600 + 405450 + 271900);
    expect(parsed.some((r) => r.billetera === "Mercado Pago (Leandro)" && r.monto === 905600)).toBe(true);
    expect(parsed.some((r) => r.billetera === "Banco Provincia (Leandro)" && r.monto === 947600)).toBe(true);
    expect(parsed.some((r) => r.billetera === "Mercado Pago (Ulises)" && r.monto === 405450)).toBe(true);
    expect(parsed.some((r) => r.billetera === "Banco Provincia / PeYa (Ulises)" && r.monto === 271900)).toBe(true);
  });
});
