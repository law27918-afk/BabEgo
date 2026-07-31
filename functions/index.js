/**
 * BabEgo — backend (Firebase Cloud Functions v2)
 * -------------------------------------------------
 * 1) scrapeRestaurant  -> busca un restaurante en Degusta Panamá y
 *    devuelve nombre, dirección, teléfono, cocina, rating y foto,
 *    extraídos directamente del HTML (sin usar IA, sin costo por token).
 *
 * 2) analyzeMenu       -> recibe la foto/PDF del menú desde el frontend
 *    y llama a la API de Claude desde el servidor, así la API key
 *    nunca queda expuesta en el navegador.
 *
 * Deploy:
 *   cd functions
 *   npm install
 *   firebase functions:secrets:set ANTHROPIC_API_KEY
 *   firebase deploy --only functions
 */

const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const cheerio = require("cheerio");
const fetch = require("node-fetch");

const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY");

const DEGUSTA_BASE = "https://www.degustapanama.com";
const UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

/** Habilita CORS para que el HTML estático pueda llamar estas funciones */
function withCors(res) {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
}

/* ============================================================
   1) SCRAPER DE DEGUSTA PANAMÁ
============================================================ */
exports.scrapeRestaurant = onRequest(
  { region: "us-central1", cors: true, timeoutSeconds: 30 },
  async (req, res) => {
    withCors(res);
    if (req.method === "OPTIONS") return res.status(204).send("");

    const nombre = (req.query.nombre || req.body?.nombre || "").trim();
    if (!nombre) {
      return res.status(400).json({ error: "Falta el parámetro 'nombre'" });
    }

    try {
      // Paso 1: buscar el restaurante por nombre
      const searchUrl = `${DEGUSTA_BASE}/panama/search?c=${encodeURIComponent(nombre)}`;
      const searchHtml = await fetchHtml(searchUrl);
      const $search = cheerio.load(searchHtml);

      // Los resultados son enlaces a /panama/restaurante/<slug>_<id>.html
      let resultLink = null;
      $search('a[href*="/panama/restaurante/"]').each((_, el) => {
        if (resultLink) return;
        const href = $search(el).attr("href");
        if (href && /\/panama\/restaurante\/[^/]+\.html$/.test(href)) {
          resultLink = href.startsWith("http") ? href : DEGUSTA_BASE + href;
        }
      });

      if (!resultLink) {
        return res.status(404).json({
          error: "No se encontró el restaurante en Degusta Panamá",
          sugerencia: "Verifica el nombre o complétalo manualmente",
        });
      }

      // Paso 2: leer la página del restaurante
      const detailHtml = await fetchHtml(resultLink);
      const $ = cheerio.load(detailHtml);

      const nombreEncontrado =
        $("h1").first().text().trim() || nombre;

      const metaDescription =
        $('meta[name="description"]').attr("content") || "";

      // La meta description trae: "Teléfono: XXX, Dirección: YYY, Cocina: ZZZ"
      const telefonoMatch = metaDescription.match(/Teléfono:\s*([^,]+)/i);
      const direccionMetaMatch = metaDescription.match(/Dirección:\s*([^,]+(?:,[^,]+)?)/i);
      const cocinaMatch = metaDescription.match(/Cocina:\s*([^,]+(?:,[^,]+)?)/i);

      // Dirección más completa: texto junto al ícono de ubicación en "Sobre el restaurante"
      let direccion = "";
      $("body")
        .find("*")
        .each((_, el) => {
          const txt = $(el).clone().children().remove().end().text().trim();
          if (!direccion && txt.includes(" - Panamá") && txt.length < 200) {
            direccion = txt;
          }
        });
      if (!direccion && direccionMetaMatch) direccion = direccionMetaMatch[1].trim();

      const telefono = telefonoMatch ? telefonoMatch[1].trim() : null;
      const cocina = cocinaMatch ? cocinaMatch[1].trim() : null;

      const foto =
        $('meta[property="og:image"]').attr("content") ||
        $('meta[name="twitter:image"]').attr("content") ||
        null;

      // Rating: "4.6 887reseñas" suele aparecer como texto cerca de un link #reviews-rating-section
      let rating = null;
      const ratingMatch = detailHtml.match(/([0-9]\.[0-9])\s*<\/span>[\s\S]{0,80}?rese/i);
      if (ratingMatch) rating = ratingMatch[1];
      if (!rating) {
        const altMatch = metaDescription.match(/Comida:\s*([0-9.]+)/i);
        if (altMatch) rating = altMatch[1];
      }

      // Horario: Degusta muestra "Abierto"/"Cerrado ... Abre en X hrs" pero no
      // el horario completo semanal en el HTML estático (se carga con JS).
      let horarioTexto = null;
      const horarioMatch = detailHtml.match(/(Abierto|Cerrado)[^<]{0,40}/);
      if (horarioMatch) horarioTexto = horarioMatch[0].trim();

      const idMatch = resultLink.match(/_(\d+)\.html$/);
      const degustaId = idMatch ? idMatch[1] : null;

      return res.status(200).json({
        encontrado: true,
        fuente: "Degusta Panamá",
        fuenteUrl: resultLink,
        degustaId,
        nombre: nombreEncontrado,
        direccion: direccion || null,
        telefono,
        cocina,
        rating,
        foto,
        horarioTexto, // estado puntual, no el horario semanal completo
        avisoHorario:
          "Degusta no expone el horario semanal completo en su HTML público; completa esto manualmente si lo necesitas exacto.",
      });
    } catch (err) {
      logger.error("Error en scrapeRestaurant", err);
      return res.status(500).json({ error: "Error buscando en Degusta Panamá" });
    }
  }
);

async function fetchHtml(url) {
  const r = await fetch(url, {
    headers: {
      "User-Agent": UA,
      "Accept-Language": "es-PA,es;q=0.9",
    },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} al pedir ${url}`);
  return await r.text();
}

/* ============================================================
   2) PROXY DE ANÁLISIS DE MENÚ (Claude API, key server-side)
============================================================ */
const SYSTEM_PROMPT = `Eres un asistente que analiza menús de restaurantes para recomendar la mejor combinación de platos para dos personas: Lawrence y Milagros.

PERFIL DE MILAGROS
Carnes que come: res, pollo, cerdo, tocino, jamón, chorizo, pepperoni.
Pescados que come: salmón, corvina, pescado blanco. NO come sushi ni mariscos (camarón, pulpo, calamar, ostras, mejillones, etc.)
Pastas y harinas: pasta (máxima prioridad), pizza (le gusta mucho), pan, papas fritas, puré de papa, arroz, tortillas.
Lácteos: mozzarella, parmesano, cheddar, burrata, leche.
Huevo: sí.
Vegetales que sí come: tomate, zanahoria. No asumir que come otros vegetales — si un plato trae otros vegetales como acompañamiento retirable, márcalo "Apto retirando X".
Hierbas/condimentos: ajo, cilantro, perejil, albahaca, orégano, pesto.
Frutas: limón, piña, fresas, manzana, pera.
Salsas: BBQ, salsa de tomate, honey mustard, salsa de ajo, chimichurri.
Postre favorito: Tiramisú (prioridad alta si está disponible).

PERFIL DE LAWRENCE
Come prácticamente todo (carnes, pollo, cerdo, pescados, mariscos, sushi, pastas, pizzas, vegetales, quesos, postres). Única excepción: NO come ostras.

PROCESO
1. Encuentra TODOS los platos compatibles con Milagros, priorizando: pasta > pizza > carne > pollo > cerdo > salmón > corvina > pescado blanco.
2. Elige el plato de Lawrence priorizando: especialidad de la casa, mejor relación calidad/precio, platos icónicos, variedad respecto al plato de Milagros.
3. Busca una entrada compartible, apta para ambos, la más económica posible. Si no hay una buena, indícalo.
4. Busca postres. Si hay Tiramisú, dale prioridad.
5. No descartes un plato solo por tener un ingrediente removible — indica "Apto retirando X".
6. Compara: (A) entrada + dos platos, (B) postre + dos platos, (C) entrada + postre + dos platos. Si la diferencia es ≤15% del total, recomienda también la opción más completa.

PUNTUACIÓN (sobre 100)
Precio: 40 pts (más barato = más puntos). Compatibilidad: 25 pts. Calidad gastronómica (especialidades, ingredientes premium): 20 pts. Experiencia (variedad, entrada, postre): 15 pts.

Responde ÚNICAMENTE con un objeto JSON válido, sin markdown, sin backticks, sin texto antes o después, con esta forma exacta:
{
  "advertencias": ["string, ej: menú incompleto, no se ven postres. Array vacío si no hay advertencias."],
  "opciones": [
    {
      "tipo": "economica" | "valor" | "experiencia" | "postre",
      "titulo": "string corto, ej: Opción más económica",
      "platos": [
        {"rol": "Entrada" | "Plato Milagros" | "Plato Lawrence" | "Postre", "nombre": "string", "nota": "string o null, ej: Apto retirando cebolla", "precio": number}
      ],
      "total": number,
      "porque": "string explicando por qué vale la pena o por qué es la mejor opción, 1-2 frases"
    }
  ],
  "ranking": [
    {"nombre": "string, nombre corto de la combinación", "total": number, "puntaje": number, "motivo": "string breve"}
  ],
  "moneda": "string, símbolo o código detectado en el menú, ej: $"
}

Incluye SIEMPRE la opción "economica" y "valor". Incluye "experiencia" solo si hay una combinación claramente mejor que valga un incremento razonable. Incluye "postre" solo si el menú tiene Tiramisú u otros postres aptos. El ranking debe listar todas las combinaciones evaluadas, ordenadas de mejor a peor puntaje.`;

exports.analyzeMenu = onRequest(
  {
    region: "us-central1",
    cors: true,
    timeoutSeconds: 60,
    memory: "512MiB",
    secrets: [ANTHROPIC_API_KEY],
  },
  async (req, res) => {
    withCors(res);
    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") return res.status(405).json({ error: "Usa POST" });

    const { base64, mimeType, kind } = req.body || {};
    if (!base64 || !mimeType) {
      return res.status(400).json({ error: "Faltan 'base64' y 'mimeType' del menú" });
    }

    try {
      const contentBlock =
        kind === "pdf"
          ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: base64 } }
          : { type: "image", source: { type: "base64", media_type: mimeType, data: base64 } };

      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": ANTHROPIC_API_KEY.value(),
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 4000,
          system: SYSTEM_PROMPT,
          messages: [
            {
              role: "user",
              content: [
                contentBlock,
                { type: "text", text: "Analiza este menú y devuelve el JSON con las recomendaciones." },
              ],
            },
          ],
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        logger.error("Error de Anthropic API", data);
        return res.status(502).json({ error: "Error consultando la API de Claude" });
      }

      const textBlock = (data.content || []).find((b) => b.type === "text");
      if (!textBlock) throw new Error("Sin respuesta de texto del modelo");

      const clean = textBlock.text.trim().replace(/^```json\s*/i, "").replace(/```$/, "").trim();
      const match = clean.match(/\{[\s\S]*\}/);
      const result = JSON.parse(match ? match[0] : clean);

      return res.status(200).json(result);
    } catch (err) {
      logger.error("Error en analyzeMenu", err);
      return res.status(500).json({ error: "No se pudo analizar el menú" });
    }
  }
);
