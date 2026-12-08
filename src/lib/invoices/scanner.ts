import { addDays, parseDate, todayAr } from "@/lib/dates";
import { norm, normKey, normProvider, parseNumber, round } from "@/lib/format";
import { suggest } from "@/lib/analytics/local-analytics";
import { loadConfig } from "@/lib/config";

export interface ScannedInvoiceFields {
  proveedor: string;
  cuit: string;
  numero_factura: string;
  tipo_comprobante: string;
  fecha_emision: string;
  fecha_vencimiento: string;
  monto: number;
  categoria: string;
  medio_pago: string;
  descripcion: string;
  confianza: "alta" | "media" | "baja";
  campos_autocompletados: string[];
  campos_incompletos: string[];
  texto_detectado: string;
}

const CATEGORY_KEYWORDS: Array<{ categoria: string; words: string[] }> = [
  {
    categoria: "Fiambres y Lácteos",
    words: ["fiambre", "queso", "muzzarella", "jamon", "lacteo", "crema", "manteca", "leche", "gringos"],
  },
  {
    categoria: "Bebidas",
    words: ["coca", "gaseosa", "cerveza", "agua", "vino", "jugo", "fanta", "sprite", "quilmes", "bebida"],
  },
  {
    categoria: "Panificados y Harinas",
    words: ["pan", "harina", "medialuna", "tostado", "brioche", "panaderia", "marleand", "levadura"],
  },
  {
    categoria: "Descartables y Papelera",
    words: ["papelera", "bolsa", "servilleta", "vaso", "bandeja", "descartable", "rollo", "film", "caja"],
  },
  {
    categoria: "Carnes y Granja",
    words: ["carne", "pollo", "bife", "lomito", "hamburguesa", "frigorifico", "carniceria", "huevo"],
  },
  {
    categoria: "Verdulería y Frutas",
    words: ["verduleria", "tomate", "lechuga", "papa", "cebolla", "limon", "palta", "fruta", "verdura"],
  },
  {
    categoria: "Cafetería e Insumos",
    words: ["cafe", "azucar", "edulcorante", "te", "chocolate", "alfajor", "promarco"],
  },
  {
    categoria: "Servicios e Impuestos",
    words: ["luz", "edenor", "edesur", "edemsa", "ecogas", "gas", "obras sanitarias", "aysa", "internet", "afip", "arba"],
  },
];

function inferCategoryFromText(text: string): string {
  const k = normKey(text);
  for (const rule of CATEGORY_KEYWORDS) {
    if (rule.words.some((w) => k.includes(normKey(w)))) {
      return rule.categoria;
    }
  }
  return "Materia Prima / Insumos";
}

function extractCuit(text: string): string {
  const m = /\b(20|23|24|27|30|33|34)[-\s]?(\d{8})[-\s]?(\d)\b/.exec(text);
  if (!m) return "";
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function extractInvoiceNumber(text: string): { numero: string; tipo: string } {
  const tipoMatch = /\b(?:FACTURA|FACT|FC|REMITO|RECIBO|TICKET)\s*([ABCX]|NRO|N°)?\b/i.exec(text);
  const tipo = tipoMatch
    ? norm(tipoMatch[0]).toUpperCase()
    : "FACTURA";

  // Formato punto de venta + número: 0001-00012345, A1000-00450756 o 00001 - 00045678
  const pvMatch = /(?:^|[^0-9])(?:[ABCX]\s*)?(\d{4,5})\s*[-–]\s*(\d{6,8})\b/i.exec(text);
  if (pvMatch) {
    return {
      numero: `${pvMatch[1].padStart(4, "0")}-${pvMatch[2].padStart(8, "0")}`,
      tipo,
    };
  }

  // Formato N° 123456
  const nroMatch = /(?:NRO|N°|NUM|NUMERO|COMP\.?\s*NRO)[:.\s#]*([A-Z]?\s*\d{3,5}[-\s]\d{4,8}|\d{5,10})/i.exec(
    text
  );
  if (nroMatch) {
    return {
      numero: norm(nroMatch[1]).replace(/\s+/g, ""),
      tipo,
    };
  }

  return { numero: "", tipo };
}

function extractEmissionDate(text: string): string {
  // Buscar primero cerca de la palabra "Fecha"
  const labeledMatch =
    /(?:FECHA(?:\s+DE\s+EMISI[OÓ]N)?|EMISI[OÓ]N)[:.\s]*(\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4})/i.exec(
      text
    );
  if (labeledMatch) {
    const parsed = parseDate(labeledMatch[1]);
    if (parsed) return parsed;
  }

  // Buscar cualquier fecha DD/MM/YYYY o DD-MM-YY en el documento
  const allDates = text.match(/\b(\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4})\b/g) || [];
  for (const raw of allDates) {
    const parsed = parseDate(raw);
    if (parsed && parsed >= "2020-01-01" && parsed <= "2030-12-31") {
      return parsed;
    }
  }
  return "";
}

function extractCurrencyCandidates(line: string): Array<{
  val: number;
  hasDecimalOrSymbol: boolean;
}> {
  const out: Array<{ val: number; hasDecimalOrSymbol: boolean }> = [];
  // Coincide montos con signo $, separador de miles, o decimales (.XX / ,XX), o enteros de monto
  const re =
    /(\$\s*)?([0-9]{1,3}(?:[.,][0-9]{3})+(?:[.,][0-9]{1,2})?|[0-9]{1,9}[.,][0-9]{2}|[0-9]{3,9})\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const hasDollar = Boolean(m[1]);
    const rawNum = m[2];
    const hasDec = /[.,][0-9]{2}$/.test(rawNum);
    const hasThousands = /[.,][0-9]{3}(?:[.,]|$)/.test(rawNum);
    const val = parseNumber(rawNum);
    if (val <= 0 || val >= 80_000_000) continue;
    // Descartar códigos de producto / CUIT / años / cantidades pequeñas si no tienen $ ni decimales
    if (!hasDollar && !hasDec && !hasThousands) {
      // Si parece año (2020..2035) o entero sin decimales menor a 1000 (ej. 288 unidades), marcarlo como baja confianza
      if (val >= 2018 && val <= 2035) continue;
    }
    out.push({
      val: round(val, 2),
      hasDecimalOrSymbol: hasDollar || hasDec || hasThousands,
    });
  }
  return out;
}

const UNIT_TOTAL_LINE_RE =
  /(?:TOTAL\s+(?:DE\s+)?(?:UNIDADES|UNID\.?|U\.?|CANT(?:IDAD)?|BULTOS|ITEMS|[ÍI]TEMS|ART[ÍI]CULOS|CAJAS|PAQUETES|KG|KILOS|LITROS|PIEZAS|ENVASES|DOCENAS)|(?:CANT(?:IDAD)?|UNID(?:ADES)?|BULTOS)\.?\s+TOTAL)/i;

function extractTotalAmount(text: string): number {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Recolectar primero todos los importes monetarios claros (con $ o con decimales .XX / ,XX) en todo el texto
  const globalStrongAmounts: number[] = [];
  for (const line of lines) {
    if (UNIT_TOTAL_LINE_RE.test(line)) continue;
    for (const c of extractCurrencyCandidates(line)) {
      if (c.hasDecimalOrSymbol) {
        globalStrongAmounts.push(c.val);
      }
    }
  }
  const maxGlobalStrong =
    globalStrongAmounts.length > 0 ? Math.max(...globalStrongAmounts) : 0;

  // 1. Buscar líneas con TOTAL / IMPORTE TOTAL / A PAGAR (ignorando totales de unidades/bultos/cantidades)
  const totalLabelRe =
    /(?:IMPORTE\s+TOTAL|TOTAL\s+A\s+PAGAR|TOTAL\s+FACTURA|TOTAL\s+GENERAL|NETO\s+A\s+PAGAR|\bTOTAL\b)/i;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (UNIT_TOTAL_LINE_RE.test(line)) continue;
    if (/SUB\s*TOTAL/i.test(line) && !/(?:IMPORTE\s+TOTAL|\bTOTAL\s*$|\bTOTAL\b[^A-Z]*[0-9$])/i.test(line)) {
      continue;
    }
    const labelMatch = totalLabelRe.exec(line);
    if (!labelMatch) continue;

    // 1a. Buscar importes en la misma línea DESPUÉS de la palabra TOTAL
    const afterTotal = line.slice(labelMatch.index + labelMatch[0].length);
    const sameLineCands = extractCurrencyCandidates(afterTotal);
    const strongSame = sameLineCands.filter((c) => c.hasDecimalOrSymbol);
    if (strongSame.length > 0) {
      // Tomar el último/mayor importe fuerte en esa línea
      return strongSame[strongSame.length - 1].val;
    }

    // 1b. Factura tabular AFIP (ej. cabecera "SUBTOTAL ... IVA ... TOTAL" en línea i y montos en línea i+1)
    const nextLine = lines[i + 1] || "";
    if (nextLine && !UNIT_TOTAL_LINE_RE.test(nextLine)) {
      const nextCands = extractCurrencyCandidates(nextLine);
      const strongNext = nextCands.filter((c) => c.hasDecimalOrSymbol);
      if (strongNext.length > 0) {
        // En pies tabulares AFIP el TOTAL está en la última columna y es el mayor monto de la fila
        const lastVal = strongNext[strongNext.length - 1].val;
        const maxNext = Math.max(...strongNext.map((c) => c.val));
        return lastVal >= maxNext * 0.9 ? lastVal : maxNext;
      }
    }

    // 1c. Solo aceptar entero sin decimales si es razonable (>= 1000) y NO hay importes con decimales mayores en el documento
    const fallbackInt = sameLineCands.filter((c) => c.val >= 1000);
    if (fallbackInt.length > 0 && maxGlobalStrong === 0) {
      return fallbackInt[fallbackInt.length - 1].val;
    }
  }

  // 2. Fallback: tomar el mayor importe monetario claro (con $ o decimales .XX/,XX) del comprobante
  if (maxGlobalStrong > 0) {
    return round(maxGlobalStrong, 2);
  }

  return 0;
}

function extractProviderAndItems(
  text: string,
  knownProviders: Array<{ proveedor: string; proveedor_key?: string; categoria?: string; medio_pago?: string }>
): {
  proveedor: string;
  categoria: string;
  medio_pago: string;
  descripcion: string;
} {
  const textKey = normKey(text);

  // 1. Cruzar contra el padrón de proveedores conocidos del negocio
  for (const kp of knownProviders) {
    const pk = normProvider(kp.proveedor);
    if (pk.length >= 3 && textKey.includes(pk)) {
      return {
        proveedor: kp.proveedor,
        categoria: kp.categoria || inferCategoryFromText(text),
        medio_pago: kp.medio_pago || "Cta. Corriente",
        descripcion: "",
      };
    }
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => norm(l))
    .filter((l) => l.length >= 3);

  // 2. Buscar primero el EMISOR en el encabezado (S.A. / S.R.L. / S.A.S. / DISTRIBUIDORA / PAPELERA / FRIGORIFICO)
  //    antes que "Razón Social:", que en facturas AFIP suele ser el cliente comprador.
  for (const line of lines.slice(0, 8)) {
    if (
      /\b(S\.?R\.?L\.?|S\.?A\.?S?\.?|DISTRIBUIDORA|FRIGORIFICO|PAPELERA|PANADERIA|LACTEOS|BEBIDAS|COMERCIAL)\b/i.test(
        line
      ) &&
      !/^(FACTURA|ORIGINAL|DUPLICADO|FECHA|CUIT|RESPONSABLE|RAZ[OÓ]N\s+SOCIAL|DOMICILIO|ALIAS)/i.test(
        line
      )
    ) {
      const clean = line
        .replace(/\bCUIT\b.*$/i, "")
        .replace(/\bCOMPROBANTE\b.*$/i, "")
        .replace(/\bFACTURA\b.*$/i, "")
        .trim()
        .replace(/\s+[ABCX]$/, "")
        .trim();
      if (clean.length >= 3 && clean.length <= 60) {
        return {
          proveedor: clean,
          categoria: inferCategoryFromText(text),
          medio_pago: "Cta. Corriente",
          descripcion: "",
        };
      }
    }
  }

  // 3. Buscar línea explícita de Proveedor / Emisor (evitando "Razón Social" del receptor/cliente si tiene código de cliente)
  for (const line of lines.slice(0, 12)) {
    const m = /(?:PROVEEDOR|EMISOR)[:.\s]+(.+)/i.exec(line);
    if (m && norm(m[1]).length >= 3) {
      const prov = norm(m[1]).replace(/\s+CUIT.*$/i, "");
      return {
        proveedor: prov,
        categoria: inferCategoryFromText(text),
        medio_pago: "Cta. Corriente",
        descripcion: "",
      };
    }
  }

  // 4. Primera línea limpia del encabezado que no sea metadato fiscal
  for (const line of lines.slice(0, 6)) {
    if (
      !/^(FACTURA|REMITO|RECIBO|ORIGINAL|DUPLICADO|FECHA|CUIT|ING\.?\s*BRUTOS|INICIO|IVA|CONDICI[OÓ]N|DOMICILIO|TEL)/i.test(
        line
      ) &&
      !/^\d+$/.test(line) &&
      line.length >= 3 &&
      line.length <= 50
    ) {
      return {
        proveedor: line,
        categoria: inferCategoryFromText(text),
        medio_pago: "Cta. Corriente",
        descripcion: "",
      };
    }
  }

  return {
    proveedor: "",
    categoria: inferCategoryFromText(text),
    medio_pago: "Cta. Corriente",
    descripcion: "",
  };
}

/**
 * Interpreta el texto extraído de una foto de factura/comprobante y devuelve
 * los campos autocompletados junto con la lista de campos que quedaron ilegibles
 * para que el usuario los complete manualmente.
 * Por defecto el recordatorio de vencimiento se fija 7 días después de cargada la factura.
 */
export function parseInvoiceOcrText(
  rawText: string,
  customLoadedDate: string = todayAr()
): ScannedInvoiceFields {
  const cleanedText = String(rawText || "").trim();
  const sug = suggest();
  const knownProviders = (sug.proveedores || []) as Array<{
    proveedor: string;
    proveedor_key?: string;
    categoria?: string;
    medio_pago?: string;
  }>;

  const cuit = extractCuit(cleanedText);
  const { numero: numeroFactura, tipo: tipoComprobante } =
    extractInvoiceNumber(cleanedText);
  const detectedEmission = extractEmissionDate(cleanedText);
  const monto = extractTotalAmount(cleanedText);
  const { proveedor, categoria, medio_pago } = extractProviderAndItems(
    cleanedText,
    knownProviders
  );

  // Recordatorio de vencimiento: por default 7 días después de cargada la factura
  const fechaCarga = parseDate(customLoadedDate) || todayAr();
  const fechaVencimiento = addDays(fechaCarga, 7);

  const camposAutocompletados: string[] = [];
  const camposIncompletos: string[] = [];

  if (proveedor) camposAutocompletados.push("proveedor");
  else camposIncompletos.push("proveedor");

  if (monto > 0) camposAutocompletados.push("monto");
  else camposIncompletos.push("monto");

  if (numeroFactura) camposAutocompletados.push("numero_factura");
  else camposIncompletos.push("numero_factura");

  if (detectedEmission) camposAutocompletados.push("fecha_emision");
  else camposIncompletos.push("fecha_emision");

  camposAutocompletados.push("fecha_vencimiento", "categoria");

  const descParts: string[] = [];
  if (tipoComprobante && numeroFactura) {
    descParts.push(`${tipoComprobante} ${numeroFactura}`);
  } else if (numeroFactura) {
    descParts.push(`Comp. ${numeroFactura}`);
  }
  if (cuit) {
    descParts.push(`CUIT ${cuit}`);
  }

  let confianza: "alta" | "media" | "baja" = "baja";
  if (proveedor && monto > 0 && (numeroFactura || detectedEmission)) {
    confianza = "alta";
  } else if (proveedor || monto > 0) {
    confianza = "media";
  }

  return {
    proveedor,
    cuit,
    numero_factura: numeroFactura,
    tipo_comprobante: tipoComprobante,
    fecha_emision: detectedEmission || fechaCarga,
    fecha_vencimiento: fechaVencimiento,
    monto,
    categoria,
    medio_pago,
    descripcion: descParts.join(" · "),
    confianza,
    campos_autocompletados: camposAutocompletados,
    campos_incompletos: camposIncompletos,
    texto_detectado: cleanedText,
  };
}

/**
 * Si hay configurada una API Key de Gemini (`GEMINI_API_KEY` o `GOOGLE_API_KEY`),
 * utiliza visión multimodal para leer fotos de facturas borrosas o manuscritas.
 * Si no, o como complemento, procesa el texto OCR con `parseInvoiceOcrText`.
 */
export async function scanInvoicePayload(payload: {
  image_base64?: string;
  mime_type?: string;
  ocr_text?: string;
  file_name?: string;
}): Promise<ScannedInvoiceFields> {
  const today = todayAr();
  const cfg = loadConfig();
  const geminiKey = (
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_GEMINI_API_KEY ||
    cfg.google_api_key ||
    ""
  ).trim();

  const rawBase64 = String(payload.image_base64 || "")
    .replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "")
    .trim();
  const mimeType = payload.mime_type || "image/jpeg";

  if (rawBase64 && geminiKey) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(
        geminiKey
      )}`;
      const prompt = `Analizá esta foto de una factura o comprobante de proveedor gastronómico en Argentina.
IMPORTANTE:
- "proveedor" es el EMISOR de la factura (encabezado superior, ej. "Comercial del Mar S.A."), NO el comprador/cliente ("Razón Social" debajo).
- "monto" es el IMPORTE TOTAL EN PESOS ($) al pie de la factura (ej. 183533.24), NUNCA la cantidad total de unidades/bultos ni el subtotal.
Extraé todo lo que sea legible y devolvé ÚNICAMENTE un JSON válido con estas claves:
{
  "proveedor": "nombre del proveedor emisor o vacío si es ilegible",
  "cuit": "XX-XXXXXXXX-X del emisor o vacío",
  "numero_factura": "0001-00012345 o vacío si es ilegible",
  "tipo_comprobante": "FACTURA A / FACTURA B / REMITO / TICKET",
  "fecha_emision": "YYYY-MM-DD o vacío si es ilegible",
  "monto": número decimal del IMPORTE TOTAL en pesos (0 si es ilegible; nunca cantidad de unidades),
  "descripcion": "resumen corto de los artículos o insumos",
  "texto_transcrito": "transcripción de las líneas visibles"
}`;

      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                {
                  inlineData: {
                    mimeType,
                    data: rawBase64,
                  },
                },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json",
          },
        }),
      });

      if (res.ok) {
        const json = await res.json();
        const textOut =
          json?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        const parsedJson = JSON.parse(textOut);
        const fallback = parseInvoiceOcrText(
          `${parsedJson.proveedor || ""}\n${parsedJson.numero_factura || ""}\n${parsedJson.fecha_emision || ""}\nTOTAL $${parsedJson.monto || 0}\n${parsedJson.texto_transcrito || ""}`,
          today
        );

        const prov = norm(parsedJson.proveedor) || fallback.proveedor;
        const monto =
          round(parseNumber(parsedJson.monto), 2) || fallback.monto;
        const num =
          norm(parsedJson.numero_factura) || fallback.numero_factura;
        const emision =
          parseDate(parsedJson.fecha_emision) || fallback.fecha_emision;

        const autocompletados: string[] = ["fecha_vencimiento", "categoria"];
        const incompletos: string[] = [];

        if (prov) autocompletados.push("proveedor");
        else incompletos.push("proveedor");

        if (monto > 0) autocompletados.push("monto");
        else incompletos.push("monto");

        if (num) autocompletados.push("numero_factura");
        else incompletos.push("numero_factura");

        if (parseDate(parsedJson.fecha_emision))
          autocompletados.push("fecha_emision");
        else incompletos.push("fecha_emision");

        return {
          proveedor: prov,
          cuit: norm(parsedJson.cuit) || fallback.cuit,
          numero_factura: num,
          tipo_comprobante:
            norm(parsedJson.tipo_comprobante) || fallback.tipo_comprobante,
          fecha_emision: emision || today,
          fecha_vencimiento: addDays(today, 7),
          monto,
          categoria: fallback.categoria,
          medio_pago: fallback.medio_pago,
          descripcion:
            norm(parsedJson.descripcion) || fallback.descripcion,
          confianza:
            prov && monto > 0 ? "alta" : prov || monto > 0 ? "media" : "baja",
          campos_autocompletados: autocompletados,
          campos_incompletos: incompletos,
          texto_detectado:
            norm(parsedJson.texto_transcrito) || fallback.texto_detectado,
        };
      }
    } catch {
      // Si falla Gemini Vision, usar el texto OCR extraído
    }
  }

  // Fallback a OCR text + pistas del nombre del archivo
  const combinedText = [payload.ocr_text || "", payload.file_name || ""]
    .filter(Boolean)
    .join("\n");
  return parseInvoiceOcrText(combinedText, today);
}
