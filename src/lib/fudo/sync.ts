import crypto from "node:crypto";
import { addDays, localDateFromUtc, weekKey } from "../dates";
import { norm, normKey, normProvider, round, safeDiv } from "../format";
import { executeSql, runTransaction } from "../db/local-db";
import { hasPostgresUrl, pgQueryOne, withPg } from "../db/pg-db";
import { loadConfig, saveConfig } from "../config";
import { FudoClient, type JsonApiResource, type JsonApiResponse } from "./client";

export interface CatalogProduct {
  id: string;
  name: string;
  categoryId: string;
  categoryName: string;
  price: number;
  cost: number;
  hasRecipe: boolean;
}

export interface FudoSaleLine {
  hash: string;
  semana_key: string;
  semana: string;
  fecha: string;
  mes: string;
  categoria: string;
  categoria_key: string;
  subcategoria: string;
  producto: string;
  cantidad: number;
  ingreso: number;
  costo: number;
  ganancia: number;
  ventas: number;
  cmv: number;
  cmv_pct: number;
  costo_unit: number | null;
  fuente: string;
  source: string;
  channel: string;
}

export interface PgSaleRecord {
  external_id: string;
  closed_at: string | null;
  business_date: string;
  sale_type: string | null;
  state: string;
  total: number;
  channel: string;
  channel_detail: string;
  cash_amount: number;
  virtual_amount: number;
  payload: Record<string, unknown>;
  items: Array<{
    product: string;
    category: string;
    quantity: number;
    unit_price: number | null;
    line_total: number;
    unit_cost: number | null;
    line_cost: number;
  }>;
}

/**
 * Resuelve las credenciales de Fudo desde:
 * 1) Variables de entorno / config.json local
 * 2) Tabla `fudo_credentials` en Neon PostgreSQL (si está configurada la base en la nube)
 */
export async function resolveFudoCredentials(custom?: {
  apiKey?: string | null;
  apiSecret?: string | null;
}): Promise<{
  apiKey: string;
  apiSecret: string;
  authUrl: string;
  apiUrl: string;
}> {
  const cfg = loadConfig();
  let apiKey = String(custom?.apiKey || cfg.fudo_api_key || "").trim();
  let apiSecret = String(
    custom?.apiSecret && custom.apiSecret !== "••••••••"
      ? custom.apiSecret
      : cfg.fudo_api_secret || ""
  ).trim();

  if ((!apiKey || !apiSecret) && hasPostgresUrl()) {
    try {
      const row = await pgQueryOne<{
        api_key_enc: string;
        api_secret_enc: string;
      }>(
        "SELECT api_key_enc, api_secret_enc FROM fudo_credentials ORDER BY updated_at DESC LIMIT 1"
      );
      if (row) {
        apiKey = apiKey || String(row.api_key_enc || "").trim();
        apiSecret = apiSecret || String(row.api_secret_enc || "").trim();
        if (apiKey && apiSecret) {
          saveConfig({
            fudo_api_key: apiKey,
            fudo_api_secret: apiSecret,
          });
        }
      }
    } catch {
      // tabla fudo_credentials puede no existir aún
    }
  }

  return {
    apiKey,
    apiSecret,
    authUrl: cfg.fudo_auth_url,
    apiUrl: cfg.fudo_api_url,
  };
}

/**
 * Guarda las credenciales de Fudo tanto en config.json como en `fudo_credentials` de Neon PostgreSQL.
 */
export async function saveFudoCredentialsEverywhere(
  apiKey: string,
  apiSecret: string
): Promise<void> {
  const cleanKey = String(apiKey || "").trim();
  const cleanSecret = String(apiSecret || "").trim();
  if (!cleanKey || !cleanSecret) return;

  saveConfig({
    fudo_api_key: cleanKey,
    fudo_api_secret: cleanSecret,
  });

  if (hasPostgresUrl()) {
    try {
      await withPg(async (pg) => {
        const vRow = await pg.query(
          "SELECT id FROM venues WHERE slug = 'bois' ORDER BY id ASC LIMIT 1"
        );
        let venueId = vRow.rows[0]?.id;
        if (!venueId) {
          const ins = await pg.query(
            "INSERT INTO venues (name, slug) VALUES ('Bois', 'bois') RETURNING id"
          );
          venueId = ins.rows[0]?.id;
        }
        await pg.query(`
          CREATE TABLE IF NOT EXISTS fudo_credentials (
            venue_id       bigint PRIMARY KEY REFERENCES venues(id) ON DELETE CASCADE,
            api_key_enc    text NOT NULL,
            api_secret_enc text NOT NULL,
            updated_at     timestamptz NOT NULL DEFAULT now()
          )
        `);
        await pg.query(
          `INSERT INTO fudo_credentials (venue_id, api_key_enc, api_secret_enc, updated_at)
           VALUES ($1, $2, $3, now())
           ON CONFLICT (venue_id) DO UPDATE
             SET api_key_enc = EXCLUDED.api_key_enc,
                 api_secret_enc = EXCLUDED.api_secret_enc,
                 updated_at = now()`,
          [venueId, cleanKey, cleanSecret]
        );
      });
    } catch {
      // ignore if schema differs
    }
  }
}

export function indexIncluded(
  rows?: JsonApiResource[] | null
): Map<string, JsonApiResource> {
  const idx = new Map<string, JsonApiResource>();
  for (const r of rows || []) {
    if (r.type) idx.set(`${String(r.type)}|${String(r.id)}`, r);
    idx.set(String(r.id), r);
  }
  return idx;
}

export async function fetchProductCatalog(client: FudoClient): Promise<{
  products: Record<string, CatalogProduct>;
  categories: Record<string, string>;
  stats: {
    total: number;
    with_cost: number;
    from_components_cost: number;
    from_recipe: number;
    zero_cost: number;
    tier: string;
  };
}> {
  const categories: Record<string, string> = {};
  const productToCatId: Record<string, string> = {};
  const products: Record<string, CatalogProduct> = {};
  const ingredientsCostMap: Record<string, { cost: number; shrinkage: number }> = {};

  // Ejecutar /product-categories, /ingredients y /products EN PARALELO para reducir ~3x el tiempo de sync
  const fetchCategoriesTask = (async () => {
    try {
      let catResp: JsonApiResponse;
      try {
        catResp = await client.get("/product-categories", {
          "page[size]": 500,
          include: "products",
        });
      } catch {
        catResp = await client.get("/product-categories", {
          "page[size]": 500,
        });
      }
      for (const c of catResp.data || []) {
        const cid = String(c.id);
        categories[cid] = String(c.attributes?.name || "Sin categoría");
        const pRefs = c.relationships?.products?.data;
        if (Array.isArray(pRefs)) {
          for (const pr of pRefs) {
            if (pr?.id) productToCatId[String(pr.id)] = cid;
          }
        }
      }
    } catch {
      // optional
    }
  })();

  const fetchIngredientsTask = (async () => {
    try {
      let ingPage = 1;
      while (ingPage <= 10) {
        let ingResp: JsonApiResponse;
        try {
          ingResp = await client.get("/ingredients", {
            "page[size]": 500,
            "page[number]": ingPage,
            "fields[ingredient]": "name,cost,calculatedCost,lotsCost,shrinkage,unit",
          });
        } catch {
          try {
            ingResp = await client.get("/ingredients", {
              "page[size]": 500,
              "page[number]": ingPage,
              "fields[ingredient]": "name,cost,calculatedCost,shrinkage,unit",
            });
          } catch {
            ingResp = await client.get("/ingredients", {
              "page[size]": 500,
              "page[number]": ingPage,
            });
          }
        }
        const ingRows = ingResp.data || [];
        for (const ing of ingRows) {
          const ia = ing.attributes || {};
          const calcCost = Number(ia.calculatedCost ?? ia.calculated_cost ?? 0);
          const lotsCost = Number(ia.lotsCost ?? ia.lots_cost ?? 0);
          const directCost = Number(ia.cost ?? 0);
          const effCost =
            calcCost > 0 ? calcCost : lotsCost > 0 ? lotsCost : directCost > 0 ? directCost : 0;
          ingredientsCostMap[String(ing.id)] = {
            cost: effCost,
            shrinkage: Number(ia.shrinkage ?? 0),
          };
        }
        if (ingRows.length < 500) break;
        ingPage += 1;
      }
    } catch {
      // optional si la cuenta no tiene permiso /ingredients
    }
  })();

  let usedTier = "full";
  const productPages: JsonApiResponse[] = [];
  const fetchProductsTask = (async () => {
    let page = 1;
    while (page <= 15) {
      let data: JsonApiResponse;
      try {
        data = await client.get("/products", {
          "page[size]": 500,
          "page[number]": page,
          include: "proportions.ingredient,productProportions,productCategory",
          "fields[product]":
            "name,cost,componentsCost,lotsCost,price,active,proportions,productProportions",
          "fields[proportion]": "amount,appliedShrinkage,shrinkage,ingredient,product",
          "fields[productProportion]": "amount,bundledProduct,product",
          "fields[ingredient]": "name,cost,calculatedCost,unit",
        });
      } catch {
        try {
          usedTier = "components_minimal";
          data = await client.get("/products", {
            "page[size]": 500,
            "page[number]": page,
            include: "proportions.ingredient,productCategory",
            "fields[product]": "name,cost,componentsCost,price,active,proportions",
            "fields[proportion]": "amount,appliedShrinkage,shrinkage,ingredient,product",
            "fields[ingredient]": "name,cost,calculatedCost,unit",
          });
        } catch {
          usedTier = "fallback_basic";
          data = await client.get("/products", {
            "page[size]": 500,
            "page[number]": page,
            include: "proportions.ingredient,productCategory",
          });
        }
      }
      productPages.push(data);
      if ((data.data || []).length < 500) break;
      page += 1;
    }
  })();

  await Promise.all([fetchCategoriesTask, fetchIngredientsTask, fetchProductsTask]);

  const rawProductEntries: Array<{
    id: string;
    name: string;
    categoryId: string;
    categoryName: string;
    price: number;
    componentsCost: number;
    directOrComponentsCost: number;
    recipeCost: number;
    hasRecipe: boolean;
    bundledRefs: Array<{ bundledProductId: string; amount: number }>;
  }> = [];

  for (const data of productPages) {
    const rows = data.data || [];
    const inc = indexIncluded(data.included);

    for (const p of rows) {
      const a = p.attributes || {};
      // En Fudo, componentsCost es el costo exacto calculado de la receta/combo que muestra el panel de Fudo
      const componentsCost = Number(a.componentsCost ?? a.components_cost ?? 0);
      const lotsCost = Number(a.lotsCost ?? a.lots_cost ?? 0);
      const directCost = Number(a.cost ?? 0);

      let recipeCost = 0;
      let hasRecipe = false;
      const refs = p.relationships?.proportions?.data;
      if (Array.isArray(refs) && refs.length > 0) {
        for (const ref of refs) {
          const pr =
            inc.get(`Proportion|${String(ref.id)}`) || inc.get(String(ref.id));
          if (!pr) continue;
          const pa = pr.attributes || {};
          const ingRef = pr.relationships?.ingredient?.data;
          const ingId =
            ingRef && !Array.isArray(ingRef) ? String(ingRef.id) : null;
          const ing = ingId
            ? inc.get(`Ingredient|${ingId}`) || inc.get(ingId)
            : null;
          const ia = ing?.attributes || {};
          const mapIng = ingId ? ingredientsCostMap[ingId] : undefined;

          const ingCalc = Number(ia.calculatedCost ?? ia.calculated_cost ?? 0);
          const ingDirect = Number(ia.cost ?? 0);
          const ingUnitCost =
            ingCalc > 0
              ? ingCalc
              : ingDirect > 0
              ? ingDirect
              : mapIng?.cost || 0;

          if (ingUnitCost <= 0) continue;
          hasRecipe = true;
          const shrink = Number(
            pa.appliedShrinkage ?? pa.shrinkage ?? mapIng?.shrinkage ?? 0
          );
          const factor = shrink > 0 && shrink < 100 ? 1 + shrink / 100 : 1;
          recipeCost += Number(pa.amount || 0) * factor * ingUnitCost;
        }
      }

      // Sub-productos / combos (productProportions)
      const bundledRefs: Array<{ bundledProductId: string; amount: number }> = [];
      const ppRefs = p.relationships?.productProportions?.data;
      if (Array.isArray(ppRefs) && ppRefs.length > 0) {
        for (const ref of ppRefs) {
          const pp =
            inc.get(`ProductProportion|${String(ref.id)}`) ||
            inc.get(String(ref.id));
          if (!pp) continue;
          const ppa = pp.attributes || {};
          const bpRef =
            pp.relationships?.bundledProduct?.data ||
            pp.relationships?.product?.data;
          const bpId =
            bpRef && !Array.isArray(bpRef) ? String(bpRef.id) : "";
          const amt = Number(ppa.amount || 0);
          if (bpId && bpId !== String(p.id) && amt > 0) {
            bundledRefs.push({ bundledProductId: bpId, amount: amt });
          }
        }
      }

      const catRef = p.relationships?.productCategory?.data;
      const catId =
        (catRef && !Array.isArray(catRef) ? String(catRef.id) : "") ||
        productToCatId[String(p.id)] ||
        "";
      const catName =
        categories[catId] ||
        String(
          (inc.get(`ProductCategory|${catId}`) || inc.get(catId))?.attributes
            ?.name || "Sin categoría"
        );

      const directOrComponentsCost =
        componentsCost > 0
          ? componentsCost
          : directCost > 0
          ? directCost
          : lotsCost > 0
          ? lotsCost
          : 0;

      rawProductEntries.push({
        id: String(p.id),
        name: String(a.name || "Producto").trim() || "Producto",
        categoryId: catId,
        categoryName: catName.trim() || "Sin categoría",
        price: Number(a.price || 0),
        componentsCost: round(componentsCost, 4),
        directOrComponentsCost: round(directOrComponentsCost, 4),
        recipeCost: round(recipeCost, 4),
        hasRecipe: hasRecipe || componentsCost > 0 || directCost > 0 || lotsCost > 0,
        bundledRefs,
      });
    }
  }

  // 3. Primera pasada: poblar costos base (componentsCost / direct / recipe)
  let fromComponentsCost = 0;
  let fromRecipe = 0;
  for (const entry of rawProductEntries) {
    const baseCost =
      entry.directOrComponentsCost > 0
        ? entry.directOrComponentsCost
        : entry.recipeCost > 0
        ? entry.recipeCost
        : 0;
    if (entry.componentsCost > 0) fromComponentsCost += 1;
    else if (entry.directOrComponentsCost === 0 && entry.recipeCost > 0) fromRecipe += 1;
    products[entry.id] = {
      id: entry.id,
      name: entry.name,
      categoryId: entry.categoryId,
      categoryName: entry.categoryName,
      price: entry.price,
      cost: round(baseCost, 4),
      hasRecipe: entry.hasRecipe,
    };
  }

  // 4. Segunda pasada: resolver combos (productProportions) que no tenían componentsCost directo
  for (const entry of rawProductEntries) {
    if (products[entry.id].cost > 0 || entry.bundledRefs.length === 0) continue;
    let comboCost = entry.recipeCost;
    for (const ref of entry.bundledRefs) {
      const sub = products[ref.bundledProductId];
      if (sub && sub.cost > 0) {
        comboCost += sub.cost * ref.amount;
      }
    }
    if (comboCost > 0) {
      products[entry.id].cost = round(comboCost, 4);
      products[entry.id].hasRecipe = true;
      fromRecipe += 1;
    }
  }

  const allProdVals = Object.values(products);
  const withCost = allProdVals.filter((p) => p.cost > 0).length;
  return {
    products,
    categories,
    stats: {
      total: allProdVals.length,
      with_cost: withCost,
      from_components_cost: fromComponentsCost,
      from_recipe: fromRecipe,
      zero_cost: allProdVals.length - withCost,
      tier: usedTier,
    },
  };
}

function isClosePrice(a: number, b: number, tol = 0.02): boolean {
  if (!b) return Math.abs(a) < 1;
  return Math.abs(a - b) / Math.abs(b) <= tol;
}

function detectSalePriceMode(
  items: Array<{ qty: number; rawPrice: number }>,
  total: number
): "linea" | "unidad" {
  if (!items.length) return "linea";
  const line = items.reduce((s, i) => s + i.rawPrice, 0);
  const unit = items.reduce((s, i) => s + i.rawPrice * i.qty, 0);
  if (isClosePrice(line, total) || !isClosePrice(unit, total)) {
    return "linea";
  }
  return "unidad";
}

export function buildLines(
  rawSales: JsonApiResource[],
  itemsMap: Map<string, JsonApiResource>,
  catalog: Record<string, CatalogProduct>
): {
  lines: FudoSaleLine[];
  pgSales: PgSaleRecord[];
  stats: {
    sales_total: number;
    sales_closed: number;
    items_processed: number;
    price_mode: "linea" | "unidad";
    ingreso_total: number;
    costo_total: number;
    ganancia_total: number;
    cmv_pct: number;
  };
} {
  let salesClosed = 0;
  let totalFudoSaleHeader = 0;
  let sumAsLine = 0;
  let sumAsUnit = 0;

  const rawItems: Array<{
    saleId: string;
    fecha: string;
    categoria: string;
    producto: string;
    qty: number;
    rawPrice: number;
    unitCost: number;
    channel: string;
  }> = [];

  const pgSales: PgSaleRecord[] = [];

  for (const sale of rawSales) {
    const attrs = sale.attributes || {};
    const state = String(attrs.saleState || "CLOSED").toUpperCase();
    if (state !== "CLOSED") continue;
    const fecha =
      localDateFromUtc(attrs.closedAt || attrs.createdAt) ||
      String(attrs.closedAt || attrs.createdAt || "").slice(0, 10);
    if (!fecha) continue;

    salesClosed += 1;
    const saleTotal = Number(attrs.total || 0);
    totalFudoSaleHeader += saleTotal;

    const saleType = String(attrs.saleType || "").toUpperCase();
    let origin = "";
    const orderRefs = sale.relationships?.orders?.data;
    const oRefs = Array.isArray(orderRefs)
      ? orderRefs
      : orderRefs
      ? [orderRefs]
      : [];
    for (const oRef of oRefs) {
      const ord =
        itemsMap.get(`Order|${String(oRef.id)}`) ||
        itemsMap.get(String(oRef.id));
      const oOrigin = String(ord?.attributes?.origin || "").trim();
      if (oOrigin) origin = oOrigin;
    }

    let channel: "salon" | "takeaway" | "delivery" = "salon";
    let channelDetail = "salon";
    if (saleType === "DELIVERY" || origin) {
      channel = "delivery";
      channelDetail = origin || "delivery";
    } else if (saleType === "TAKEAWAY") {
      channel = "takeaway";
      channelDetail = "takeaway";
    }

    const itemRefs = sale.relationships?.items?.data;
    const refs = Array.isArray(itemRefs)
      ? itemRefs
      : itemRefs
      ? [itemRefs]
      : [];

    const saleParsedItems: Array<{
      producto: string;
      categoria: string;
      qty: number;
      rawPrice: number;
      costVal: number;
      costIsUnit: boolean;
    }> = [];

    for (const ref of refs) {
      const item =
        itemsMap.get(`Item|${String(ref.id)}`) || itemsMap.get(String(ref.id));
      if (!item) continue;
      const ia = item.attributes || {};
      if (ia.canceled) continue;

      const qty = Number(ia.quantity || 1);
      if (qty <= 0) continue;
      const rawPrice = Number(ia.price || 0);
      const pRef = item.relationships?.product?.data;
      const pid = pRef && !Array.isArray(pRef) ? String(pRef.id) : "";
      const prodInc = pid
        ? itemsMap.get(`Product|${pid}`) || itemsMap.get(pid)
        : null;
      const catProd = catalog[pid];

      const prodName =
        (
          catProd?.name ||
          String(prodInc?.attributes?.name || ia.name || "Producto")
        ).trim() || "Producto";

      let catName = catProd?.categoryName || "";
      if (!catName && prodInc) {
        const cRef = prodInc.relationships?.productCategory?.data;
        const cid = cRef && !Array.isArray(cRef) ? String(cRef.id) : "";
        const catInc = cid
          ? itemsMap.get(`ProductCategory|${cid}`) || itemsMap.get(cid)
          : null;
        catName = String(catInc?.attributes?.name || "").trim();
      }
      if (!catName) catName = "Sin categoría";

      const rawItemCost =
        ia.cost !== null && ia.cost !== undefined ? Number(ia.cost) : 0;
      const catUnitCost = catProd && catProd.cost > 0 ? catProd.cost : 0;

      // Incluir costo de subitems/modificadores si la venta los trae incluidos
      let subitemsExtraCost = 0;
      const subRefs = item.relationships?.subitems?.data;
      const sRefs = Array.isArray(subRefs) ? subRefs : subRefs ? [subRefs] : [];
      for (const sRef of sRefs) {
        const sub =
          itemsMap.get(`Subitem|${String(sRef.id)}`) ||
          itemsMap.get(String(sRef.id));
        if (!sub) continue;
        const sa = sub.attributes || {};
        const sQty = Number(sa.quantity || 1);
        const sCost = Number(sa.cost || 0);
        if (sCost > 0) {
          subitemsExtraCost += sCost;
        } else {
          const spRef = sub.relationships?.product?.data;
          const spId = spRef && !Array.isArray(spRef) ? String(spRef.id) : "";
          const sCat = spId ? catalog[spId] : undefined;
          if (sCat && sCat.cost > 0) {
            subitemsExtraCost += sCat.cost * sQty;
          }
        }
      }

      let costVal = 0;
      let costIsUnit = true;
      if (catUnitCost > 0 && rawItemCost > 0) {
        // Si rawItemCost es muchísimo menor que el costo real de receta del catálogo (<25%),
        // significa que la venta se cerró antes de cargar/actualizar la receta en Fudo -> usar catálogo
        if (rawItemCost < catUnitCost * 0.25) {
          costVal = catUnitCost;
          costIsUnit = true;
        } else if (
          qty > 1 &&
          Math.abs(rawItemCost - catUnitCost) < Math.abs(rawItemCost - catUnitCost * qty)
        ) {
          // rawItemCost vino como costo unitario
          costVal = rawItemCost;
          costIsUnit = true;
        } else {
          // rawItemCost vino como costo total de la línea
          costVal = rawItemCost;
          costIsUnit = false;
        }
      } else if (catUnitCost > 0) {
        costVal = catUnitCost;
        costIsUnit = true;
      } else if (rawItemCost > 0) {
        costVal = rawItemCost;
        costIsUnit = false;
      }

      if (subitemsExtraCost > 0) {
        if (costIsUnit) {
          costVal = costVal + safeDiv(subitemsExtraCost, qty);
        } else {
          costVal = costVal + subitemsExtraCost;
        }
      }

      const unitCost = costIsUnit ? costVal : safeDiv(costVal, qty);

      sumAsLine += rawPrice;
      sumAsUnit += rawPrice * qty;

      rawItems.push({
        saleId: String(sale.id),
        fecha,
        categoria: catName,
        producto: prodName,
        qty,
        rawPrice,
        unitCost,
        channel,
      });

      saleParsedItems.push({
        producto: prodName,
        categoria: catName,
        qty,
        rawPrice,
        costVal,
        costIsUnit,
      });
    }

    // Medios de pago de la venta para Neon PostgreSQL
    let cashAmt = 0;
    let virtualAmt = 0;
    const payMethods: Record<string, number> = {};
    const payRefs = sale.relationships?.payments?.data;
    const pRefs = Array.isArray(payRefs)
      ? payRefs
      : payRefs
      ? [payRefs]
      : [];
    for (const pRef of pRefs) {
      const pay =
        itemsMap.get(`Payment|${String(pRef.id)}`) ||
        itemsMap.get(String(pRef.id));
      if (!pay) continue;
      const pa = pay.attributes || {};
      if (pa.canceled) continue;
      const pAmt = Number(pa.amount || 0);
      const pmRef = pay.relationships?.paymentMethod?.data;
      const pmid = pmRef && !Array.isArray(pmRef) ? String(pmRef.id) : "";
      const pm = pmid
        ? itemsMap.get(`PaymentMethod|${pmid}`) || itemsMap.get(pmid)
        : null;
      const pma = pm?.attributes || {};
      const pmName = String(pma.name || "Otro").trim() || "Otro";
      const pmCode = String(pma.code || "").trim().toLowerCase();
      payMethods[pmName] = round((payMethods[pmName] || 0) + pAmt, 2);
      if (pmCode === "cash" || pmName.toLowerCase().includes("efectivo")) {
        cashAmt += pAmt;
      } else {
        virtualAmt += pAmt;
      }
    }
    if (cashAmt === 0 && virtualAmt === 0 && saleTotal > 0) {
      if (channel === "delivery") {
        virtualAmt = saleTotal;
        payMethods["Online Pedidos Ya"] = round(saleTotal, 2);
      } else {
        cashAmt = saleTotal;
        payMethods["Efectivo"] = round(saleTotal, 2);
      }
    }

    const saleMode = detectSalePriceMode(saleParsedItems, saleTotal);
    const pgItems = saleParsedItems.map((it) => {
      const lineTotal =
        saleMode === "unidad"
          ? round(it.rawPrice * it.qty, 2)
          : round(it.rawPrice, 2);
      const unitPrice =
        saleMode === "unidad"
          ? it.rawPrice
          : it.qty
          ? round(it.rawPrice / it.qty, 4)
          : null;
      const lineCost = it.costIsUnit
        ? round(it.costVal * it.qty, 2)
        : saleMode === "unidad" && it.qty > 1 && it.costVal < lineTotal * 0.5 && it.costVal * it.qty <= lineTotal
        ? round(it.costVal * it.qty, 2)
        : round(it.costVal, 2);
      const unitCost = it.qty ? round(lineCost / it.qty, 4) : null;

      return {
        product: it.producto,
        category: it.categoria,
        quantity: it.qty,
        unit_price: unitPrice,
        line_total: lineTotal,
        unit_cost: unitCost,
        line_cost: lineCost,
      };
    });

    pgSales.push({
      external_id: String(sale.id),
      closed_at: attrs.closedAt ? String(attrs.closedAt) : null,
      business_date: fecha,
      sale_type: attrs.saleType ? String(attrs.saleType) : null,
      state,
      total: saleTotal,
      channel,
      channel_detail: channelDetail,
      cash_amount: round(cashAmt, 2),
      virtual_amount: round(virtualAmt, 2),
      payload: {
        ...sale,
        payments_summary: {
          cash: round(cashAmt, 2),
          virtual: round(virtualAmt, 2),
          methods: payMethods,
        },
      },
      items: pgItems,
    });
  }

  const diffLine = Math.abs(sumAsLine - totalFudoSaleHeader);
  const diffUnit = Math.abs(sumAsUnit - totalFudoSaleHeader);
  const priceMode: "linea" | "unidad" =
    diffLine <= diffUnit ? "linea" : "unidad";

  const grouped = new Map<string, FudoSaleLine>();

  for (const it of rawItems) {
    const lineIngreso =
      priceMode === "linea" ? it.rawPrice : it.rawPrice * it.qty;
    const lineCosto = it.unitCost * it.qty;
    const wk = weekKey(it.fecha);
    const ck = normKey(it.categoria);
    const key = `${it.fecha}|${ck}|${normKey(it.producto)}`;

    const existing = grouped.get(key);
    if (existing) {
      existing.cantidad = round(existing.cantidad + it.qty, 2);
      existing.ingreso = round(existing.ingreso + lineIngreso, 2);
      existing.costo = round(existing.costo + lineCosto, 2);
      existing.ganancia = round(existing.ingreso - existing.costo, 2);
      existing.ventas = existing.ingreso;
      existing.cmv = existing.costo;
      existing.cmv_pct = round(safeDiv(existing.costo, existing.ingreso), 4);
    } else {
      const hash = crypto
        .createHash("sha1")
        .update(key, "utf-8")
        .digest("hex");
      const ing = round(lineIngreso, 2);
      const cos = round(lineCosto, 2);
      grouped.set(key, {
        hash,
        semana_key: wk,
        semana: wk,
        fecha: it.fecha,
        mes: it.fecha.slice(0, 7),
        categoria: it.categoria,
        categoria_key: ck,
        subcategoria: "",
        producto: it.producto,
        cantidad: round(it.qty, 2),
        ingreso: ing,
        costo: cos,
        ganancia: round(ing - cos, 2),
        ventas: ing,
        cmv: cos,
        cmv_pct: round(safeDiv(cos, ing), 4),
        costo_unit: it.qty > 0 ? round(cos / it.qty, 2) : 0,
        fuente: `fudo:${it.saleId}`,
        source: "fudo",
        channel: it.channel,
      });
    }
  }

  const lines = Array.from(grouped.values()).sort((a, b) =>
    a.fecha.localeCompare(b.fecha)
  );
  const ingresoTotal = round(lines.reduce((s, l) => s + l.ingreso, 0));
  const costoTotal = round(lines.reduce((s, l) => s + l.costo, 0));
  const gananciaTotal = round(ingresoTotal - costoTotal);

  return {
    lines,
    pgSales,
    stats: {
      sales_total: rawSales.length,
      sales_closed: salesClosed,
      items_processed: rawItems.length,
      price_mode: priceMode,
      ingreso_total: ingresoTotal,
      costo_total: costoTotal,
      ganancia_total: gananciaTotal,
      cmv_pct: round(safeDiv(costoTotal, ingresoTotal), 4),
    },
  };
}

export async function fetchSales(
  client: FudoClient,
  dFrom: string,
  dTo: string
) {
  // En Argentina (UTC-3), el día comercial empieza a las 03:00:00Z
  const start = `${dFrom}T03:00:00Z`;
  const end = `${addDays(dTo, 1)}T03:00:00Z`;

  const fetchSalesPages = (async () => {
    const allSales: JsonApiResource[] = [];
    const allIncluded: JsonApiResource[] = [];

    let page = 1;
    while (page <= 40) {
      const resp = await client.get("/sales", {
        "filter[closedAt]": `and(gte.${start},lt.${end})`,
        include:
          "items,items.product,items.product.productCategory,items.subitems,items.subitems.product,orders,payments,payments.paymentMethod",
        "page[size]": 500,
        "page[number]": page,
        sort: "id",
      });

      const pageSales = resp.data || [];
      allSales.push(...pageSales);
      if (resp.included && resp.included.length > 0) {
        allIncluded.push(...resp.included);
      }

      if (pageSales.length < 500) break;
      page += 1;
    }
    return { allSales, allIncluded };
  })();

  // Descargar catálogo de productos/recetas Y ventas cerradas en PARALELO
  const [catalogData, { allSales, allIncluded }] = await Promise.all([
    fetchProductCatalog(client),
    fetchSalesPages,
  ]);

  const inc = indexIncluded(allIncluded);
  const built = buildLines(allSales, inc, catalogData.products);
  return {
    ...built,
    catalog: catalogData.products,
    catalogStats: catalogData.stats,
  };
}

export async function previewFudoSales(
  client: FudoClient,
  dFrom: string,
  dTo: string
) {
  const res = await fetchSales(client, dFrom, dTo);
  return {
    ok: true,
    desde: dFrom,
    hasta: dTo,
    stats: res.stats,
    sample: res.lines.slice(0, 25),
  };
}

export interface FudoSyncedExpense {
  external_id: string;
  fecha: string;
  fecha_vencimiento?: string;
  proveedor: string;
  proveedor_key: string;
  categoria: string;
  numero_factura?: string;
  descripcion: string;
  monto: number;
  status?: string;
  medio_pago?: string;
  origen_fudo: "insumo_receta" | "caja_principal" | "caja_grande";
  payload?: Record<string, unknown>;
}

/**
 * Descarga Gastos de Fudo (`/expenses`: ingredientes y materia prima que actualizan el costo del producto)
 * y Movimientos de Caja (`/cash-movements` o categorías de Caja Principal / Caja Grande).
 */
export async function fetchFudoExpensesAndCashMovements(
  client: FudoClient,
  dFrom: string,
  dTo: string
): Promise<{
  expenses: FudoSyncedExpense[];
  cash_principal: FudoSyncedExpense[];
  cash_grande: FudoSyncedExpense[];
  stats?: {
    total_fetched: number;
    by_date: number;
    by_created_at: number;
    fallback_recent: number;
    skipped_canceled: number;
    skipped_range: number;
    skipped_zero: number;
    pages_fetched: number;
  };
  error?: string;
}> {
  const expenses: FudoSyncedExpense[] = [];
  const cashPrincipal: FudoSyncedExpense[] = [];
  const cashGrande: FudoSyncedExpense[] = [];
  let expensesError: string | undefined;

  const seenExpenseIds = new Set<string>();
  const rawEntries: Array<{ exp: JsonApiResource; inc: Map<string, JsonApiResource> }> = [];
  let pagesFetched = 0;
  let byDateCount = 0;
  let byCreatedAtCount = 0;
  let fallbackRecentCount = 0;
  let skippedCanceled = 0;
  let skippedRange = 0;
  let skippedZero = 0;

  const fetchExpensesPage = async (
    baseParams: Record<string, string | number>,
    page: number
  ): Promise<JsonApiResponse> => {
    const tiers: Array<Record<string, string>> = [
      {
        include: "provider,expenseCategory,cashRegister,paymentMethod,payments",
        "fields[expense]":
          "amount,date,description,status,canceled,createdAt,dueDate,receiptNumber,provider,expenseCategory,cashRegister,paymentMethod,payments",
        "fields[provider]": "name",
        "fields[expenseCategory]": "name",
        "fields[cashRegister]": "name",
        "fields[paymentMethod]": "name",
        "fields[payment]": "amount,canceled",
      },
      {
        include: "provider,expenseCategory,cashRegister,paymentMethod",
      },
      {
        include: "provider,expenseCategory",
      },
      {},
    ];
    let lastErr: unknown = null;
    for (const extra of tiers) {
      try {
        const q: Record<string, string | number> = {
          ...baseParams,
          ...extra,
          "page[size]": 500,
          "page[number]": page,
        };
        return await client.get("/expenses", q);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr;
  };

  const collectPages = async (
    baseParams: Record<string, string | number>,
    onAdded: () => void,
    stopBeforeDate?: string
  ) => {
    const passSeen = new Set<string>();
    let page = 1;
    while (page <= 30) {
      const resp = await fetchExpensesPage(baseParams, page);
      pagesFetched += 1;
      const rows = resp.data || [];
      if (rows.length === 0) break;

      const inc = indexIncluded(resp.included);
      let newInPass = 0;
      let oldestDateInPage = "";

      for (const exp of rows) {
        const id = String(exp.id || "");
        if (!id || passSeen.has(id)) continue;
        passSeen.add(id);
        newInPass += 1;

        const attrs = exp.attributes || {};
        const dStr =
          String(attrs.date || "").slice(0, 10) ||
          localDateFromUtc(attrs.createdAt) ||
          String(attrs.createdAt || "").slice(0, 10);
        if (dStr && (!oldestDateInPage || dStr < oldestDateInPage)) {
          oldestDateInPage = dStr;
        }

        if (!seenExpenseIds.has(id)) {
          seenExpenseIds.add(id);
          rawEntries.push({ exp, inc });
          onAdded();
        }
      }

      if (newInPass === 0) break;
      if (stopBeforeDate && oldestDateInPage && oldestDateInPage < stopBeforeDate) {
        break;
      }
      page += 1;
    }
  };

  try {
    // Pasada 1: por Fecha de comprobante (date) — patrón exacto OpenAPI Fudo
    try {
      await collectPages(
        {
          "filter[date]": `and(gte.${dFrom},lte.${dTo})`,
          sort: "id",
        },
        () => {
          byDateCount += 1;
        }
      );
    } catch (err) {
      expensesError = (err as Error).message;
    }

    // Pasada 2: por Fecha de registro (createdAt en hora ARG = UTC-3) — OpenAPI exige lte. (no lt.)
    try {
      const createdStart = `${dFrom}T03:00:00Z`;
      const createdEnd = `${addDays(dTo, 1)}T02:59:59Z`;
      await collectPages(
        {
          "filter[createdAt]": `and(gte.${createdStart},lte.${createdEnd})`,
          sort: "id",
        },
        () => {
          byCreatedAtCount += 1;
        }
      );
      if (byCreatedAtCount > 0) expensesError = undefined;
    } catch (err) {
      if (!expensesError && byDateCount === 0) {
        expensesError = (err as Error).message;
      }
    }

    // Pasada 3 (respaldo): si ambas pasadas filtradas trajeron 0, barrer /expenses descendente (-id)
    if (rawEntries.length === 0) {
      try {
        const stopDate = addDays(dFrom, -7);
        await collectPages(
          { sort: "-id" },
          () => {
            fallbackRecentCount += 1;
          },
          stopDate
        );
      } catch (err) {
        if (!expensesError) expensesError = (err as Error).message;
      }
    }

    for (const { exp, inc } of rawEntries) {
      const attrs = exp.attributes || {};
      if (attrs.canceled) {
        skippedCanceled += 1;
        continue;
      }

      const dateAttr = String(attrs.date || "").slice(0, 10);
      const createdAttr =
        localDateFromUtc(attrs.createdAt) ||
        String(attrs.createdAt || "").slice(0, 10);
      const fecha = dateAttr || createdAttr;
      if (!fecha) {
        skippedRange += 1;
        continue;
      }

      const inRange =
        (dateAttr >= dFrom && dateAttr <= dTo) ||
        (createdAttr >= dFrom && createdAttr <= dTo);
      if (!inRange) {
        skippedRange += 1;
        continue;
      }

      // Calcular monto: cabecera (amount/total/paidAmount) o suma de payments si cabecera viene en 0
      let rawAmount = Math.abs(
        Number(attrs.amount ?? attrs.total ?? attrs.paidAmount ?? attrs.cost ?? 0)
      );
      if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
        const payRefs = exp.relationships?.payments?.data;
        if (Array.isArray(payRefs) && payRefs.length > 0) {
          let pSum = 0;
          for (const pr of payRefs) {
            const po = inc.get(`Payment|${String(pr.id)}`) || inc.get(String(pr.id));
            if (po?.attributes?.canceled) continue;
            pSum += Math.abs(Number(po?.attributes?.amount || 0));
          }
          if (pSum > 0) rawAmount = pSum;
        }
      }

      const monto = round(rawAmount, 2);
      if (monto <= 0) {
        skippedZero += 1;
        continue;
      }

      const pRef = exp.relationships?.provider?.data;
      const pid = pRef && !Array.isArray(pRef) ? String(pRef.id) : "";
      const provObj = pid ? inc.get(`Provider|${pid}`) || inc.get(pid) : null;
      const proveedor = norm(provObj?.attributes?.name || "");

      const cRef = exp.relationships?.expenseCategory?.data;
      const cid = cRef && !Array.isArray(cRef) ? String(cRef.id) : "";
      const catObj = cid
        ? inc.get(`ExpenseCategory|${cid}`) || inc.get(cid)
        : null;
      const categoria = norm(
        catObj?.attributes?.name || "Materia Prima / Insumos"
      );

      const crRef = exp.relationships?.cashRegister?.data;
      const crid = crRef && !Array.isArray(crRef) ? String(crRef.id) : "";
      const crObj = crid
        ? inc.get(`CashRegister|${crid}`) || inc.get(crid)
        : null;
      const cajaNombre = normKey(crObj?.attributes?.name || "");

      const pmRef = exp.relationships?.paymentMethod?.data;
      const pmid = pmRef && !Array.isArray(pmRef) ? String(pmRef.id) : "";
      const pmObj = pmid
        ? inc.get(`PaymentMethod|${pmid}`) || inc.get(pmid)
        : null;
      const pmName = norm(pmObj?.attributes?.name || "");

      const descripcion = norm(
        attrs.description || attrs.receiptNumber || ""
      );
      const numeroFactura = norm(
        attrs.receiptNumber || attrs.invoiceNumber || ""
      );
      const fechaVenc = attrs.dueDate ? String(attrs.dueDate).slice(0, 10) : "";
      const rawStatus = String(
        attrs.status || attrs.paymentStatus || ""
      ).toLowerCase();
      const medioPago =
        pmName ||
        norm(
          attrs.paymentMethod ||
            attrs.paymentType ||
            (rawStatus === "unpaid" || rawStatus === "pending"
              ? "Cta. Corriente"
              : "Efectivo")
        );
      const textKey = `${normKey(categoria)} ${normKey(descripcion)} ${cajaNombre}`;

      // Si el gasto tiene Proveedor asignado (ej. "Los gringos Carniceria" en "Compras y proveedores"),
      // SIEMPRE entra como compra de proveedor/insumo aunque se haya pagado desde Caja Grande o Principal.
      let origenFudo: "insumo_receta" | "caja_principal" | "caja_grande" =
        "insumo_receta";
      if (!proveedor) {
        if (
          cajaNombre.includes("grande") ||
          textKey.includes("caja grande")
        ) {
          origenFudo = "caja_grande";
        } else if (
          cajaNombre.includes("principal") ||
          textKey.includes("movimientos de caja") ||
          textKey.includes("retiro caja principal")
        ) {
          origenFudo = "caja_principal";
        }
      }

      const item: FudoSyncedExpense = {
        external_id: String(exp.id),
        fecha,
        fecha_vencimiento: fechaVenc,
        proveedor: proveedor || descripcion || "Sin proveedor",
        proveedor_key: normProvider(proveedor || descripcion),
        categoria,
        numero_factura: numeroFactura,
        descripcion,
        monto,
        status:
          rawStatus === "paid" || rawStatus === "pagado"
            ? "paid"
            : rawStatus === "unpaid" || rawStatus === "pending"
            ? "unpaid"
            : rawStatus || "cargado",
        medio_pago: medioPago,
        origen_fudo: origenFudo,
        payload: exp as unknown as Record<string, unknown>,
      };

      if (origenFudo === "caja_principal") {
        cashPrincipal.push(item);
      } else if (origenFudo === "caja_grande") {
        cashGrande.push(item);
      } else {
        expenses.push(item);
      }
    }
  } catch (err) {
    expensesError = (err as Error).message;
  }

  // Intentar también el endpoint de movimientos de caja (/cash-movements) si está disponible en la cuenta Fudo
  try {
    const start = `${dFrom}T03:00:00Z`;
    const end = `${addDays(dTo, 1)}T03:00:00Z`;
    const cmResp = await client.get("/cash-movements", {
      "filter[createdAt]": `and(gte.${start},lt.${end})`,
      include: "cashRegister",
      "page[size]": 500,
    });
    const inc = indexIncluded(cmResp.included);

    for (const cm of cmResp.data || []) {
      const attrs = cm.attributes || {};
      if (attrs.canceled) continue;
      const rawAmount = Number(attrs.amount || 0);
      const movType = normKey(attrs.type || attrs.movementType || "out");
      if (movType.includes("in") || movType.includes("ingreso")) continue;
      const monto = round(Math.abs(rawAmount), 2);
      if (monto <= 0) continue;

      const fecha =
        localDateFromUtc(attrs.createdAt || attrs.date) ||
        String(attrs.createdAt || attrs.date || dFrom).slice(0, 10);

      const crRef = cm.relationships?.cashRegister?.data;
      const crid = crRef && !Array.isArray(crRef) ? String(crRef.id) : "";
      const crObj = crid
        ? inc.get(`CashRegister|${crid}`) || inc.get(crid)
        : null;
      const cajaRaw = norm(crObj?.attributes?.name || "Principal");
      const cajaKey = normKey(cajaRaw);
      const desc = norm(attrs.description || attrs.comment || "Retiro de Caja");

      const isCajaGrande = cajaKey.includes("grande");
      const item: FudoSyncedExpense = {
        external_id: `cm-${cm.id}`,
        fecha,
        proveedor: desc,
        proveedor_key: normProvider(desc),
        categoria: isCajaGrande
          ? "Movimientos Caja Grande"
          : "Movimientos de Caja > Principal",
        descripcion: `${cajaRaw}: ${desc}`,
        monto,
        status: "cargado",
        origen_fudo: isCajaGrande ? "caja_grande" : "caja_principal",
        payload: cm as unknown as Record<string, unknown>,
      };

      if (isCajaGrande) {
        cashGrande.push(item);
      } else {
        cashPrincipal.push(item);
      }
    }
  } catch {
    // /cash-movements es opcional según permisos del token Fudo
  }

  return {
    expenses,
    cash_principal: cashPrincipal,
    cash_grande: cashGrande,
    stats: {
      total_fetched: rawEntries.length,
      by_date: byDateCount,
      by_created_at: byCreatedAtCount,
      fallback_recent: fallbackRecentCount,
      skipped_canceled: skippedCanceled,
      skipped_range: skippedRange,
      skipped_zero: skippedZero,
      pages_fetched: pagesFetched,
    },
    error: expensesError,
  };
}

export function saveFudoExpensesAndCashToLocalDb(data: {
  expenses: FudoSyncedExpense[];
  cash_principal: FudoSyncedExpense[];
  cash_grande: FudoSyncedExpense[];
}) {
  return runTransaction(() => {
    for (const e of data.expenses) {
      executeSql(
        `INSERT INTO fudo_expenses (
          external_id, fecha, categoria, proveedor, proveedor_key, descripcion, monto, medio_pago, estado
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Fudo Insumos', 'confirmed')
        ON CONFLICT(external_id) DO UPDATE SET
          fecha = excluded.fecha,
          categoria = excluded.categoria,
          proveedor = excluded.proveedor,
          proveedor_key = excluded.proveedor_key,
          descripcion = excluded.descripcion,
          monto = excluded.monto`,
        [
          e.external_id,
          e.fecha,
          e.categoria,
          e.proveedor,
          e.proveedor_key,
          e.descripcion,
          e.monto,
        ]
      );

      // Guardar también en supplier_invoices (Facturas de Proveedores)
      const estadoPago =
        e.status === "paid" || e.status === "pagado" || e.medio_pago === "Efectivo"
          ? "pagado"
          : "pendiente";
      const medioPago = e.medio_pago || "Cta. Corriente";
      const fechaVenc = e.fecha_vencimiento || addDays(e.fecha, 7);

      executeSql(
        `INSERT INTO supplier_invoices (
          external_id, fecha_emision, fecha_vencimiento, proveedor, proveedor_key,
          categoria, numero_factura, descripcion, monto, estado_pago, medio_pago,
          origen, payload, actualizado_en
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'fudo', ?, datetime('now'))
        ON CONFLICT(external_id) DO UPDATE SET
          fecha_emision = excluded.fecha_emision,
          fecha_vencimiento = COALESCE(NULLIF(excluded.fecha_vencimiento, ''), supplier_invoices.fecha_vencimiento),
          proveedor = excluded.proveedor,
          proveedor_key = excluded.proveedor_key,
          categoria = excluded.categoria,
          numero_factura = COALESCE(NULLIF(excluded.numero_factura, ''), supplier_invoices.numero_factura),
          descripcion = excluded.descripcion,
          monto = excluded.monto,
          estado_pago = CASE WHEN supplier_invoices.estado_pago = 'pagado' THEN 'pagado' ELSE excluded.estado_pago END,
          medio_pago = excluded.medio_pago,
          actualizado_en = datetime('now')`,
        [
          e.external_id,
          e.fecha,
          fechaVenc,
          e.proveedor,
          e.proveedor_key,
          e.categoria,
          e.numero_factura || "",
          e.descripcion,
          e.monto,
          estadoPago,
          medioPago,
          JSON.stringify(e.payload || {}),
        ]
      );
    }

    for (const cp of data.cash_principal) {
      const extDesc = `[Caja Principal] ${cp.descripcion || cp.proveedor}`;
      const existing = executeSql(
        `UPDATE external_expenses
         SET monto = ?, fecha = ?, mes_key = ?
         WHERE proveedor_key = ? AND descripcion = ?`,
        [
          cp.monto,
          cp.fecha,
          cp.fecha.slice(0, 7),
          cp.proveedor_key,
          extDesc,
        ]
      );
      if (existing.changes === 0) {
        executeSql(
          `INSERT INTO external_expenses (
            fecha, mes_key, categoria, categoria_key, proveedor, proveedor_key, descripcion, monto, es_fijo
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
          [
            cp.fecha,
            cp.fecha.slice(0, 7),
            "Movimientos de Caja > Principal",
            "movimientos de caja principal",
            cp.proveedor,
            cp.proveedor_key,
            extDesc,
            cp.monto,
          ]
        );
      }
    }

    return {
      fudo_insumos: data.expenses.length,
      caja_principal: data.cash_principal.length,
      caja_grande: data.cash_grande.length,
    };
  });
}

/**
 * Sincroniza ventas, ítems, catálogo, gastos y corridas (`sync_runs`) directamente en Neon PostgreSQL.
 */
export async function syncFudoToPostgres(params: {
  dFrom: string;
  dTo: string;
  pgSales: PgSaleRecord[];
  catalog: Record<string, CatalogProduct>;
  expData?: {
    expenses: FudoSyncedExpense[];
    cash_principal: FudoSyncedExpense[];
    cash_grande: FudoSyncedExpense[];
  };
}): Promise<{
  ok: boolean;
  sales_written: number;
  expenses_written: number;
  backfilled_items?: number;
  run_id?: number;
}> {
  if (!hasPostgresUrl()) {
    return { ok: false, sales_written: 0, expenses_written: 0, backfilled_items: 0 };
  }

  return withPg(async (pg) => {
    const vRes = await pg.query(
      "SELECT id FROM venues WHERE slug = 'bois' ORDER BY id ASC LIMIT 1"
    );
    let venueId = vRes.rows[0]?.id;
    if (!venueId) {
      const ins = await pg.query(
        "INSERT INTO venues (name, slug) VALUES ('Bois', 'bois') RETURNING id"
      );
      venueId = ins.rows[0]?.id;
    }

    await pg.query(
      "ALTER TABLE sales ADD COLUMN IF NOT EXISTS cash_amount numeric(12,2) NOT NULL DEFAULT 0"
    );
    await pg.query(
      "ALTER TABLE sales ADD COLUMN IF NOT EXISTS virtual_amount numeric(12,2) NOT NULL DEFAULT 0"
    );

    const runRes = await pg.query(
      `INSERT INTO sync_runs (venue_id, kind, range_start, range_end, started_at, status)
       VALUES ($1, 'fudo_sales', $2::date, $3::date, clock_timestamp(), 'running')
       RETURNING id`,
      [venueId, params.dFrom, params.dTo]
    );
    const runId = runRes.rows[0]?.id;

    try {
      const categoriesSet = new Set<string>();
      const productsMap = new Map<
        string,
        {
          fudo_id: string | null;
          name: string;
          category: string;
          cost: number | null;
          price: number | null;
        }
      >();

      for (const p of Object.values(params.catalog || {})) {
        if (p.categoryName) categoriesSet.add(p.categoryName);
        productsMap.set(p.name, {
          fudo_id: p.id || null,
          name: p.name,
          category: p.categoryName || "Sin categoría",
          cost: p.cost > 0 ? p.cost : null,
          price: p.price > 0 ? p.price : null,
        });
      }

      for (const s of params.pgSales) {
        for (const it of s.items) {
          categoriesSet.add(it.category || "Sin categoría");
          if (!productsMap.has(it.product)) {
            productsMap.set(it.product, {
              fudo_id: null,
              name: it.product,
              category: it.category || "Sin categoría",
              cost: it.unit_cost,
              price: it.unit_price,
            });
          }
        }
      }

      const catIdMap = new Map<string, number>();
      if (categoriesSet.size > 0) {
        const catPayload = Array.from(categoriesSet).map((name) => ({ name }));
        const cRows = await pg.query(
          `INSERT INTO product_categories (venue_id, name)
           SELECT $1, x.name
             FROM jsonb_to_recordset($2::jsonb) AS x(name text)
           ON CONFLICT (venue_id, name) DO UPDATE
             SET name = EXCLUDED.name
           RETURNING id, name`,
          [venueId, JSON.stringify(catPayload)]
        );
        for (const r of cRows.rows) {
          catIdMap.set(String(r.name), Number(r.id));
        }
      }

      const prodIdMap = new Map<string, number>();
      let backfilledItems = 0;
      if (productsMap.size > 0) {
        // Garantizar que product_cost_overrides exista antes del backfill
        await pg.query(
          `CREATE TABLE IF NOT EXISTS product_cost_overrides (
             venue_id   BIGINT NOT NULL,
             product_id BIGINT NOT NULL,
             cost       NUMERIC(12,4) NOT NULL,
             source     TEXT NOT NULL DEFAULT 'sheet',
             note       TEXT,
             updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
             PRIMARY KEY (venue_id, product_id)
           )`
        );

        const prodPayload = Array.from(productsMap.values()).map((p) => ({
          fudo_id: p.fudo_id,
          name: p.name,
          category_id: catIdMap.get(p.category) || null,
          cost: p.cost,
          price: p.price,
        }));
        const pRows = await pg.query(
          `INSERT INTO products (venue_id, fudo_id, name, category_id, cost, price)
           SELECT $1, x.fudo_id, x.name, x.category_id, x.cost, x.price
             FROM jsonb_to_recordset($2::jsonb) AS x(
               fudo_id text, name text, category_id bigint, cost numeric, price numeric
             )
           ON CONFLICT (venue_id, name) DO UPDATE
             SET fudo_id = COALESCE(EXCLUDED.fudo_id, products.fudo_id),
                 category_id = COALESCE(EXCLUDED.category_id, products.category_id),
                 cost = CASE
                   WHEN EXCLUDED.cost IS NOT NULL AND EXCLUDED.cost > 0 THEN EXCLUDED.cost
                   ELSE products.cost
                 END,
                 price = COALESCE(EXCLUDED.price, products.price),
                 updated_at = now()
           RETURNING id, name`,
          [venueId, JSON.stringify(prodPayload)]
        );
        for (const r of pRows.rows) {
          prodIdMap.set(String(r.name), Number(r.id));
        }

        // Propagar costos también a productos históricos con distinta capitalización o espacios
        const costedOnly = prodPayload.filter((p) => p.cost && p.cost > 0);
        if (costedOnly.length > 0) {
          await pg.query(
            `UPDATE products p
                SET cost = x.cost,
                    fudo_id = COALESCE(p.fudo_id, x.fudo_id),
                    updated_at = now()
               FROM jsonb_to_recordset($2::jsonb) AS x(
                 fudo_id text, name text, cost numeric
               )
              WHERE p.venue_id = $1
                AND x.cost > 0
                AND (
                  (p.fudo_id IS NOT NULL AND x.fudo_id IS NOT NULL AND p.fudo_id = x.fudo_id)
                  OR LOWER(TRIM(p.name)) = LOWER(TRIM(x.name))
                )
                AND (COALESCE(p.cost, 0) = 0 OR p.cost <> x.cost)`,
            [venueId, JSON.stringify(costedOnly)]
          );
        }

        // Backfill automático de costos históricos en sale_items (ej. Octubre, Noviembre, etc.)
        // cuando el producto ahora tiene costo real de receta/componentsCost en Fudo
        const bfRes = await pg.query(
          `UPDATE sale_items si
              SET unit_cost = COALESCE(NULLIF(p.cost, 0), pco.cost),
                  line_cost = ROUND((COALESCE(NULLIF(p.cost, 0), pco.cost) * si.quantity)::numeric, 2)
             FROM products p
             LEFT JOIN product_cost_overrides pco
               ON pco.product_id = p.id AND pco.venue_id = p.venue_id
            WHERE si.product_id = p.id
              AND p.venue_id = $1
              AND COALESCE(NULLIF(p.cost, 0), pco.cost, 0) > 0
              AND (
                COALESCE(si.line_cost, 0) = 0
                OR COALESCE(si.unit_cost, 0) < COALESCE(NULLIF(p.cost, 0), pco.cost) * 0.25
              )`,
          [venueId]
        );
        backfilledItems = bfRes.rowCount || 0;
      }

      let salesWritten = 0;
      if (params.pgSales.length > 0) {
        const salesPayload = params.pgSales.map((s) => ({
          external_id: s.external_id,
          closed_at: s.closed_at,
          business_date: s.business_date,
          sale_type: s.sale_type,
          state: s.state,
          total: s.total,
          channel: s.channel,
          channel_detail: s.channel_detail,
          cash_amount: s.cash_amount,
          virtual_amount: s.virtual_amount,
          payload: s.payload,
        }));

        const sRows = await pg.query(
          `INSERT INTO sales (
             venue_id, source, external_id, closed_at, business_date,
             sale_type, state, total, channel, channel_detail,
             cash_amount, virtual_amount, payload
           )
           SELECT $1, 'fudo', x.external_id, x.closed_at::timestamptz, x.business_date::date,
                  x.sale_type, x.state, x.total, x.channel, x.channel_detail,
                  COALESCE(x.cash_amount, 0), COALESCE(x.virtual_amount, 0), x.payload
             FROM jsonb_to_recordset($2::jsonb) AS x(
               external_id text, closed_at text, business_date text,
               sale_type text, state text, total numeric,
               channel text, channel_detail text,
               cash_amount numeric, virtual_amount numeric, payload jsonb
             )
           ON CONFLICT (venue_id, source, external_id) DO UPDATE
             SET closed_at = EXCLUDED.closed_at,
                 business_date = EXCLUDED.business_date,
                 sale_type = EXCLUDED.sale_type,
                 state = EXCLUDED.state,
                 total = EXCLUDED.total,
                 channel = EXCLUDED.channel,
                 channel_detail = EXCLUDED.channel_detail,
                 cash_amount = EXCLUDED.cash_amount,
                 virtual_amount = EXCLUDED.virtual_amount,
                 payload = EXCLUDED.payload,
                 fetched_at = now()
           RETURNING id, external_id`,
          [venueId, JSON.stringify(salesPayload)]
        );

        const saleIdMap = new Map<string, number>();
        const saleIds: number[] = [];
        for (const r of sRows.rows) {
          const sid = Number(r.id);
          saleIdMap.set(String(r.external_id), sid);
          saleIds.push(sid);
        }

        if (saleIds.length > 0) {
          await pg.query("DELETE FROM sale_items WHERE sale_id = ANY($1::bigint[])", [
            saleIds,
          ]);
        }

        const flatItems: Array<Record<string, unknown>> = [];
        for (const s of params.pgSales) {
          const sid = saleIdMap.get(s.external_id);
          if (!sid) continue;
          for (const it of s.items) {
            flatItems.push({
              sale_id: sid,
              product_id: prodIdMap.get(it.product) || null,
              quantity: it.quantity,
              unit_price: it.unit_price,
              line_total: it.line_total,
              unit_cost: it.unit_cost,
              line_cost: it.line_cost,
            });
          }
        }

        if (flatItems.length > 0) {
          await pg.query(
            `INSERT INTO sale_items (
               sale_id, product_id, quantity, unit_price, line_total,
               unit_cost, line_cost, canceled
             )
             SELECT x.sale_id, x.product_id, x.quantity, x.unit_price, x.line_total,
                    x.unit_cost, x.line_cost, false
               FROM jsonb_to_recordset($1::jsonb) AS x(
                 sale_id bigint, product_id bigint, quantity numeric,
                 unit_price numeric, line_total numeric, unit_cost numeric, line_cost numeric
               )`,
            [JSON.stringify(flatItems)]
          );
        }

        const syncedDates = Array.from(
          new Set(params.pgSales.map((s) => s.business_date))
        );
        if (syncedDates.length > 0) {
          await pg.query(
            "DELETE FROM sales WHERE venue_id = $1 AND source = 'sheet' AND business_date = ANY($2::date[])",
            [venueId, syncedDates]
          );
        }

        salesWritten = params.pgSales.length;
      }

      let expensesWritten = 0;
      const allFudoExp = [
        ...(params.expData?.expenses || []),
        ...(params.expData?.cash_principal || []),
        ...(params.expData?.cash_grande || []),
      ];

      if (allFudoExp.length > 0) {
        const provSet = new Set<string>();
        const expCatSet = new Set<string>();
        for (const e of allFudoExp) {
          if (e.proveedor) provSet.add(e.proveedor);
          if (e.categoria) expCatSet.add(e.categoria);
        }

        const provIdMap = new Map<string, number>();
        if (provSet.size > 0) {
          const pRows = await pg.query(
            `INSERT INTO providers (venue_id, name)
             SELECT $1, x.name
               FROM jsonb_to_recordset($2::jsonb) AS x(name text)
             ON CONFLICT (venue_id, name) DO UPDATE
               SET name = EXCLUDED.name
             RETURNING id, name`,
            [venueId, JSON.stringify(Array.from(provSet).map((name) => ({ name })))]
          );
          for (const r of pRows.rows) {
            provIdMap.set(String(r.name), Number(r.id));
          }
        }

        const ecIdMap = new Map<string, number>();
        if (expCatSet.size > 0) {
          const ecRows = await pg.query(
            `INSERT INTO expense_categories (venue_id, name)
             SELECT $1, x.name
               FROM jsonb_to_recordset($2::jsonb) AS x(name text)
             ON CONFLICT (venue_id, name) DO UPDATE
               SET name = EXCLUDED.name
             RETURNING id, name`,
            [venueId, JSON.stringify(Array.from(expCatSet).map((name) => ({ name })))]
          );
          for (const r of ecRows.rows) {
            ecIdMap.set(String(r.name), Number(r.id));
          }
        }

        const uniqueExpMap = new Map<string, FudoSyncedExpense>();
        for (const e of allFudoExp) {
          uniqueExpMap.set(e.external_id, e);
        }
        const uniqueFudoExp = Array.from(uniqueExpMap.values());

        const expPayload = uniqueFudoExp.map((e) => ({
          external_id: e.external_id,
          expense_date: e.fecha,
          amount: e.monto,
          description: e.descripcion || e.proveedor,
          provider_id: provIdMap.get(e.proveedor) || null,
          category_id: ecIdMap.get(e.categoria) || null,
          category_name: e.categoria,
          status: e.status || "cargado",
          payload: e.payload || {},
        }));

        await pg.query(
          `INSERT INTO expenses (
             venue_id, source, external_id, expense_date, amount, description,
             provider_id, category_id, category_name, status, payload
           )
           SELECT $1, 'fudo', x.external_id, x.expense_date::date, x.amount, x.description,
                  x.provider_id, x.category_id, x.category_name, x.status, x.payload
             FROM jsonb_to_recordset($2::jsonb) AS x(
               external_id text, expense_date text, amount numeric, description text,
               provider_id bigint, category_id bigint, category_name text,
               status text, payload jsonb
             )
           ON CONFLICT (venue_id, source, external_id) DO UPDATE
             SET expense_date = EXCLUDED.expense_date,
                 amount = EXCLUDED.amount,
                 description = EXCLUDED.description,
                 provider_id = EXCLUDED.provider_id,
                 category_id = EXCLUDED.category_id,
                 category_name = EXCLUDED.category_name,
                 status = EXCLUDED.status,
                 payload = EXCLUDED.payload,
                 fetched_at = now()`,
          [venueId, JSON.stringify(expPayload)]
        );

        // Guardar facturas de proveedores también en supplier_invoices de Postgres (protegido con SAVEPOINT)
        const invPayload = uniqueFudoExp.map((e) => {
          const estadoPago =
            e.status === "paid" || e.status === "pagado" || e.medio_pago === "Efectivo"
              ? "pagado"
              : "pendiente";
          const medioPago = e.medio_pago || "Cta. Corriente";
          const fechaVenc = e.fecha_vencimiento || addDays(e.fecha, 7);
          return {
            external_id: e.external_id,
            fecha_emision: e.fecha,
            fecha_vencimiento: fechaVenc,
            proveedor: e.proveedor || "Sin proveedor",
            proveedor_key: e.proveedor_key || normProvider(e.proveedor || ""),
            categoria: e.categoria || "",
            numero_factura: e.numero_factura || "",
            descripcion: e.descripcion || "",
            monto: e.monto,
            estado_pago: estadoPago,
            medio_pago: medioPago,
            payload: e.payload || {},
          };
        });

        try {
          await pg.query("SAVEPOINT sp_supplier_invoices");
          await pg.query(
            `CREATE TABLE IF NOT EXISTS supplier_invoices (
               id                BIGSERIAL PRIMARY KEY,
               external_id       TEXT UNIQUE,
               fecha_emision     DATE NOT NULL,
               fecha_vencimiento DATE,
               proveedor         TEXT NOT NULL,
               proveedor_key     TEXT NOT NULL,
               categoria         TEXT,
               numero_factura    TEXT,
               descripcion       TEXT,
               monto             NUMERIC(14, 2) NOT NULL DEFAULT 0,
               estado_pago       TEXT NOT NULL DEFAULT 'pendiente',
               medio_pago        TEXT DEFAULT 'Cta. Corriente',
               fecha_pago        DATE,
               origen            TEXT DEFAULT 'fudo',
               payload           JSONB,
               creado_en         TIMESTAMPTZ NOT NULL DEFAULT now(),
               actualizado_en    TIMESTAMPTZ NOT NULL DEFAULT now()
             );
             CREATE INDEX IF NOT EXISTS ix_pg_sinv_prov ON supplier_invoices(proveedor_key);
             CREATE INDEX IF NOT EXISTS ix_pg_sinv_estado ON supplier_invoices(estado_pago);
             CREATE INDEX IF NOT EXISTS ix_pg_sinv_venc ON supplier_invoices(fecha_vencimiento);`
          );

          await pg.query(
            `INSERT INTO supplier_invoices (
               external_id, fecha_emision, fecha_vencimiento, proveedor, proveedor_key,
               categoria, numero_factura, descripcion, monto, estado_pago, medio_pago,
               origen, payload, actualizado_en
             )
             SELECT x.external_id, x.fecha_emision::date, NULLIF(x.fecha_vencimiento, '')::date,
                    x.proveedor, x.proveedor_key, x.categoria, x.numero_factura,
                    x.descripcion, x.monto, x.estado_pago, x.medio_pago,
                    'fudo', x.payload, now()
               FROM jsonb_to_recordset($1::jsonb) AS x(
                 external_id text, fecha_emision text, fecha_vencimiento text,
                 proveedor text, proveedor_key text, categoria text,
                 numero_factura text, descripcion text, monto numeric,
                 estado_pago text, medio_pago text, payload jsonb
               )
             ON CONFLICT (external_id) DO UPDATE
               SET fecha_emision = EXCLUDED.fecha_emision,
                   fecha_vencimiento = COALESCE(EXCLUDED.fecha_vencimiento, supplier_invoices.fecha_vencimiento),
                   proveedor = EXCLUDED.proveedor,
                   proveedor_key = EXCLUDED.proveedor_key,
                   categoria = EXCLUDED.categoria,
                   numero_factura = COALESCE(NULLIF(EXCLUDED.numero_factura, ''), supplier_invoices.numero_factura),
                   descripcion = EXCLUDED.descripcion,
                   monto = EXCLUDED.monto,
                   estado_pago = CASE WHEN supplier_invoices.estado_pago = 'pagado' THEN 'pagado' ELSE EXCLUDED.estado_pago END,
                   medio_pago = EXCLUDED.medio_pago,
                   actualizado_en = now()`,
            [JSON.stringify(invPayload)]
          );
          await pg.query("RELEASE SAVEPOINT sp_supplier_invoices");
        } catch {
          await pg.query("ROLLBACK TO SAVEPOINT sp_supplier_invoices").catch(() => {});
        }
        expensesWritten = allFudoExp.length;
      }

      if (runId) {
        await pg.query(
          `UPDATE sync_runs
              SET status = 'ok',
                  rows_read = $1,
                  rows_written = $2,
                  finished_at = clock_timestamp()
            WHERE id = $3`,
          [params.pgSales.length, salesWritten, runId]
        );
      }

      return {
        ok: true,
        sales_written: salesWritten,
        expenses_written: expensesWritten,
        backfilled_items: backfilledItems,
        run_id: runId,
      };
    } catch (err) {
      if (runId) {
        await pg.query(
          `UPDATE sync_runs
              SET status = 'error',
                  message = $1,
                  finished_at = clock_timestamp()
            WHERE id = $2`,
          [String((err as Error).message || err).slice(0, 1000), runId]
        );
      }
      throw err;
    }
  });
}
