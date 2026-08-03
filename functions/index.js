/**
 * BabEgo — backend (Firebase Cloud Functions v2)
 * -------------------------------------------------
 * scrapeRestaurant -> busca un restaurante en Degusta Panamá y
 * devuelve nombre, dirección, teléfono, cocina, rating y foto,
 * extraídos directamente del HTML (sin usar IA, sin costo por token).
 *
 * El análisis de menú (OCR + motor de reglas) ahora corre 100% en el
 * navegador — ver menu-engine.js — así que ya no necesita backend ni
 * API key de Anthropic.
 *
 * Deploy:
 *   cd functions
 *   npm install
 *   firebase deploy --only functions
 */

const { onRequest } = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");
const cheerio = require("cheerio");
const fetch = require("node-fetch");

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
