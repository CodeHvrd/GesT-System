import { describe, it, expect, beforeEach } from "vitest";
import { DatabaseSync, initSqliteSchema, setTestSqliteDb } from "../src/lib/db/local-db";
import {
  parseCsv,
  normalizeExpenses,
  normalizeSales,
  normalizeWeekly,
  normalizeMonthly,
  replaceExpenses,
  replaceSalesWeeks,
  confirmEntries,
} from "../src/lib/sheets/sync";
import { buildLines, fetchProductCatalog, CatalogProduct } from "../src/lib/fudo/sync";
import type { FudoClient } from "../src/lib/fudo/client";
import { executeSql, queryAll } from "../src/lib/db/local-db";

describe("Google Sheets CSV & Fudo Sync Logic", () => {
  beforeEach(() => {
    const mem = new DatabaseSync(":memory:");
    initSqliteSchema(mem);
    setTestSqliteDb(mem);
  });

  it("parses CSV with quoted fields, commas, and newlines", () => {
    const csv = `Fecha,Categoria,Proveedor,Monto\n10/04/2026,"Mercadería, Fresca","Proveedor ""A""",$ 15.200,50`;
    const rows = parseCsv(csv);
    expect(rows.length).toBe(2);
    expect(rows[1][0]).toBe("10/04/2026");
    expect(rows[1][1]).toBe("Mercadería, Fresca");
    expect(rows[1][2]).toBe('Proveedor "A"');
  });

  it("normalizes expenses, sales, weekly and monthly history from sheet rows", () => {
    const expRows = [
      ["Fecha", "Mes", "Categoría", "Proveedor", "Descripción", "Cantidad", "Monto", "Medio de Pago"],
      ["12/04/2026", "Abril 2026", "Mercadería", "Distribuidora Sur SRL", "Harina y queso", "2", "$ 45.000", "Efectivo"],
      ["13/04/2026", "2026-04", "Alquiler", "Inmobiliaria", "Alquiler local", "1", "$ 350.000", "Transferencia"],
    ];
    const normExp = normalizeExpenses(expRows);
    expect(normExp.length).toBe(2);
    expect(normExp[0].fecha).toBe("2026-04-12");
    expect(normExp[0].mes_key).toBe("2026-04");
    expect(normExp[0].proveedor_key).toBe("distribuidora sur");
    expect(normExp[0].monto).toBe(45000);

    const salesRows = [
      ["Fecha", "Categoría", "Producto", "Cantidad", "Ingreso", "Costo"],
      ["10/04/2026", "Cafetería", "Café Doble", "10", "$ 30.000", "$ 7.500"],
    ];
    const normSales = normalizeSales(salesRows);
    expect(normSales.length).toBe(1);
    expect(normSales[0].semana_key).toBe("2026-04-S2");
    expect(normSales[0].ganancia).toBe(22500);

    const weeklyRows = [
      ["Semana", "Fecha Inicio", "Fecha Fin", "Ventas", "Costo", "Ganancia", "Gastos", "Observaciones"],
      ["Semana 2", "08/04/2026", "14/04/2026", "500000", "175000", "325000", "210000", "Buen fin de semana"],
    ];
    const normW = normalizeWeekly(weeklyRows);
    expect(normW.length).toBe(1);
    expect(normW[0].semana_key).toBe("2026-04-S2");
    expect(normW[0].ingreso).toBe(500000);

    const monthlyRows = [
      ["Mes", "Ventas", "Costo", "Gastos"],
      ["Abril 2026", "2000000", "700000", "900000"],
    ];
    const normM = normalizeMonthly(monthlyRows);
    expect(normM.length).toBe(1);
    expect(normM[0].mes_key).toBe("2026-04");
    expect(normM[0].ganancia).toBe(1300000);
  });

  it("replaces expenses, preserves local pending entries, and confirms matched entries", () => {
    // Insert a pending entry
    executeSql(
      `INSERT INTO entries (creado_en, fecha, mes, proveedor, categoria, descripcion, monto, cantidad, medio_pago, estado)
       VALUES ('2026-04-12T10:00:00Z', '2026-04-12', '2026-04', 'Distribuidora Sur', 'Mercadería', 'Harina', 45000, 1, 'Efectivo', 'pendiente')`
    );

    const sheetExpenses = normalizeExpenses([
      ["Fecha", "Categoría", "Proveedor", "Monto"],
      ["12/04/2026", "Mercadería", "Distribuidora Sur SRL", "45000"],
    ]);
    replaceExpenses(sheetExpenses);
    const confirmed = confirmEntries(sheetExpenses);
    expect(confirmed).toBe(1);

    const entries = queryAll<{ estado: string }>("SELECT estado FROM entries");
    expect(entries[0].estado).toBe("confirmado");
  });

  it("builds Fudo sales lines and auto-detects linea vs unidad price mode", () => {
    const catalog: Record<string, CatalogProduct> = {
      "101": {
        id: "101",
        name: "Medialuna",
        categoryId: "1",
        categoryName: "Pastelería",
        price: 1000,
        cost: 350,
        hasRecipe: true,
      },
    };

    // Case 1: item.price is line total (3 units * 1000 = 3000, matching sale.total = 3000)
    const rawSalesLinea = [
      {
        id: "S1",
        attributes: {
          createdAt: "2026-04-10T14:00:00Z",
          saleState: "CLOSED",
          total: 3000,
        },
        relationships: {
          items: { data: [{ id: "I1", type: "Item" }] },
        },
      },
    ];
    const itemsMapLinea = new Map([
      [
        "I1",
        {
          id: "I1",
          attributes: { price: 3000, quantity: 3, canceled: false },
          relationships: { product: { data: { id: "101" } } },
        },
      ],
    ]);

    const resLinea = buildLines(rawSalesLinea, itemsMapLinea, catalog);
    expect(resLinea.stats.price_mode).toBe("linea");
    expect(resLinea.lines[0].ingreso).toBe(3000);
    expect(resLinea.lines[0].costo).toBe(1050);
    expect(resLinea.lines[0].ganancia).toBe(1950);

    const dbSave = replaceSalesWeeks(resLinea.lines);
    expect(dbSave.inserted).toBe(1);
    expect(dbSave.weeks).toContain("2026-04-S2");
  });

  it("computes Fudo catalog CMV from componentsCost, sub-recipe calculatedCost, and combo productProportions with strict OpenAPI fields", async () => {
    const mockGet = async (endpoint: string, params?: Record<string, unknown>) => {
      if (endpoint === "/products" && params) {
        // Validar contrato estricto de Fudo OpenAPI: fields[product] NO acepta productCategory
        // y fields[productCategory] NO existe (additionalProperties: false)
        expect(params["fields[productCategory]"]).toBeUndefined();
        const fp = String(params["fields[product]"] || "");
        if (fp) {
          expect(fp.split(",")).not.toContain("productCategory");
          expect(fp.split(",")).toContain("componentsCost");
        }
      }
      if (endpoint === "/product-categories") {
        return {
          data: [
            {
              id: "10",
              type: "ProductCategory",
              attributes: { name: "Hamburguesas" },
              relationships: {
                products: { data: [{ id: "P1" }, { id: "P2" }, { id: "P3" }] },
              },
            },
          ],
          included: [],
        };
      }
      if (endpoint === "/ingredients") {
        return {
          data: [
            { id: "ing-carne", type: "Ingredient", attributes: { name: "Medallón", cost: null, calculatedCost: 1200, shrinkage: 0 } },
            { id: "ing-pan", type: "Ingredient", attributes: { name: "Pan Brioche", cost: 400, calculatedCost: null, shrinkage: 0 } },
          ],
          included: [],
        };
      }
      if (endpoint === "/products") {
        return {
          data: [
            // Producto con receta donde Fudo devuelve componentsCost (cost: null)
            {
              id: "P1",
              type: "Product",
              attributes: { name: "Burger Doble", price: 9000, cost: null, componentsCost: 2850 },
              relationships: { productCategory: { data: { id: "10", type: "ProductCategory" } } },
            },
            // Producto sin componentsCost pero con proportions hacia ingredientes con calculatedCost
            {
              id: "P2",
              type: "Product",
              attributes: { name: "Burger Simple", price: 6500, cost: null, componentsCost: null },
              relationships: {
                productCategory: { data: { id: "10", type: "ProductCategory" } },
                proportions: { data: [{ id: "pr1", type: "Proportion" }, { id: "pr2", type: "Proportion" }] },
              },
            },
            // Combo armado con productProportions (2x Burger Simple)
            {
              id: "P3",
              type: "Product",
              attributes: { name: "Combo x2", price: 12000, cost: null, componentsCost: null },
              relationships: {
                productCategory: { data: { id: "10", type: "ProductCategory" } },
                productProportions: { data: [{ id: "pp1", type: "ProductProportion" }] },
              },
            },
          ],
          included: [
            {
              id: "pr1",
              type: "Proportion",
              attributes: { amount: 1 },
              relationships: { ingredient: { data: { id: "ing-carne", type: "Ingredient" } } },
            },
            {
              id: "pr2",
              type: "Proportion",
              attributes: { amount: 1 },
              relationships: { ingredient: { data: { id: "ing-pan", type: "Ingredient" } } },
            },
            {
              id: "pp1",
              type: "ProductProportion",
              attributes: { amount: 2 },
              relationships: { bundledProduct: { data: { id: "P2", type: "Product" } } },
            },
          ],
        };
      }
      return { data: [], included: [] };
    };
    const mockClient = {
      get: mockGet,
      paginate: mockGet,
    } as unknown as FudoClient;

    const { products: catalog, stats: catStats } = await fetchProductCatalog(mockClient);
    expect(catStats.tier).toBe("full");
    expect(catStats.from_components_cost).toBe(1);
    expect(catStats.with_cost).toBe(3);
    expect(catalog["P1"].categoryName).toBe("Hamburguesas");
    expect(catalog["P1"].cost).toBe(2850);
    expect(catalog["P2"].cost).toBe(1600); // 1200 (calculatedCost) + 400
    expect(catalog["P3"].cost).toBe(3200); // 2 * 1600 combo

    // Verificar que buildLines use el costo real del catálogo cuando el item histórico tiene costo 0 o sub-costeado
    const rawSales = [
      {
        id: "S2",
        attributes: { createdAt: "2026-11-15T22:00:00Z", saleState: "CLOSED", total: 18000 },
        relationships: { items: { data: [{ id: "I2", type: "Item" }] } },
      },
    ];
    const itemsMap = new Map([
      [
        "I2",
        {
          id: "I2",
          attributes: { price: 18000, quantity: 2, cost: 0, canceled: false },
          relationships: { product: { data: { id: "P1" } } },
        },
      ],
    ]);
    const built = buildLines(rawSales, itemsMap, catalog);
    expect(built.lines[0].costo).toBe(5700); // 2 * 2850
    expect(built.lines[0].cmv_pct).toBeCloseTo(5700 / 18000, 3);
  });
});
