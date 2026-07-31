/**
 * BabEgo — seed-catalog.js
 * -------------------------------------------------
 * Script de un solo uso (correr desde tu computadora, NO es una Cloud
 * Function) que recorre Degusta Panamá por zonas, extrae los
 * restaurantes listados, y los guarda en Firestore en la colección
 * "restaurantes" para tener un catálogo pre-existente al abrir la app.
 *
 * REQUISITOS:
 *   1. npm install firebase-admin cheerio node-fetch@2
 *   2. Descarga tu Service Account Key:
 *      Firebase Console > Configuración del proyecto > Cuentas de servicio
 *      > Generar nueva clave privada. Guárdala como serviceAccountKey.json
 *      en esta misma carpeta (NUNCA la subas a git / la compartas).
 *   3. Correr: node seed-catalog.js
 *
 * Es respetuoso con el sitio: espera ~400ms entre peticiones y usa un
 * User-Agent normal de navegador. Puedes ajustar NEIGHBORHOODS y
 * DETAIL_FETCH_LIMIT según cuánto catálogo quieras juntar.
 */

const admin = require("firebase-admin");
const cheerio = require("cheerio");
const fetch = require("node-fetch");
const fs = require("fs");

const serviceAccount = require("./serviceAccountKey.json");
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const db = admin.firestore();

const DEGUSTA_BASE = "https://www.degustapanama.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

// Zonas de Ciudad de Panamá a recorrer. Agrega o quita según lo que te interese.
const NEIGHBORHOODS = [
  "Bella Vista", "San Francisco", "Costa del Este", "Obarrio", "Marbella",
  "Punta Pacífica", "Paitilla", "El Cangrejo", "Casco Antiguo", "Av. Balboa",
  "Area Bancaria", "El Dorado", "Coco del Mar", "Costa Sur", "Albrook",
  "Ancon", "Brisas del Golf", "Calidonia", "Campo Alegre", "Chanis",
  "Clayton", "Condado del Rey", "Parque Lefevre", "San Antonio",
  "Santa María", "Via Brasil", "Via España", "Villa Lucre", "Coronado",
];

const DETAIL_FETCH_LIMIT = 500; // tope de páginas de detalle a leer (seguridad/tiempo)
const DELAY_MS = 400;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildSearchUrl(neighborhood) {
  const filters = { neighborhood: [neighborhood], sort: "food" };
  const encoded = Buffer.from(JSON.stringify(filters)).toString("base64");
  return `${DEGUSTA_BASE}/panama/search?filters=${encodeURIComponent(encoded)}`;
}

async function fetchHtml(url) {
  const r = await fetch(url, {
    headers: { "User-Agent": UA, "Accept-Language": "es-PA,es;q=0.9" },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} en ${url}`);
  return await r.text();
}

/** Extrae los links a fichas de restaurante desde una página de resultados */
function extractRestaurantLinks(html) {
  const $ = cheerio.load(html);
  const links = new Set();
  $('a[href*="/panama/restaurante/"]').each((_, el) => {
    const href = $(el).attr("href");
    if (href && /\/panama\/restaurante\/[^/]+\.html$/.test(href)) {
      links.add(href.startsWith("http") ? href : DEGUSTA_BASE + href);
    }
  });
  return [...links];
}

/** Lee la ficha de un restaurante y extrae los datos que nos interesan */
async function scrapeDetail(url) {
  const html = await fetchHtml(url);
  const $ = cheerio.load(html);

  const nombre = $("h1").first().text().trim();
  if (!nombre) return null;

  const metaDescription = $('meta[name="description"]').attr("content") || "";
  const telefonoMatch = metaDescription.match(/Teléfono:\s*([^,]+)/i);
  const cocinaMatch = metaDescription.match(/Cocina:\s*([^,]+(?:,[^,]+)?)/i);

  let direccion = "";
  $("body").find("*").each((_, el) => {
    const txt = $(el).clone().children().remove().end().text().trim();
    if (!direccion && txt.includes(" - Panamá") && txt.length < 200) {
      direccion = txt;
    }
  });

  const foto =
    $('meta[property="og:image"]').attr("content") ||
    $('meta[name="twitter:image"]').attr("content") ||
    null;

  const ratingMatch = metaDescription.match(/Comida:\s*([0-9.]+)/i);

  const idMatch = url.match(/_(\d+)\.html$/);
  const degustaId = idMatch ? idMatch[1] : null;

  return {
    nombre,
    direccion: direccion || null,
    telefono: telefonoMatch ? telefonoMatch[1].trim() : null,
    cocina: cocinaMatch ? cocinaMatch[1].trim() : null,
    rating: ratingMatch ? ratingMatch[1] : null,
    foto,
    instagram: "",
    horarios: "",
    degustaId,
    degustaUrl: url,
    fuente: "Degusta Panamá",
    analisis: null,
    visitas: [],
    creado: admin.firestore.FieldValue.serverTimestamp(),
  };
}

async function main() {
  console.log(`Recorriendo ${NEIGHBORHOODS.length} zonas en Degusta Panamá...\n`);

  const allLinks = new Set();
  for (const zona of NEIGHBORHOODS) {
    try {
      const url = buildSearchUrl(zona);
      const html = await fetchHtml(url);
      const links = extractRestaurantLinks(html);
      links.forEach((l) => allLinks.add(l));
      console.log(`  ${zona}: ${links.length} restaurantes encontrados`);
    } catch (e) {
      console.warn(`  ${zona}: error (${e.message})`);
    }
    await sleep(DELAY_MS);
  }

  const linksArray = [...allLinks].slice(0, DETAIL_FETCH_LIMIT);
  console.log(`\nTotal único: ${allLinks.size} restaurantes. Leyendo detalle de ${linksArray.length}...\n`);

  // Evitar duplicados con lo que ya exista en Firestore (por degustaId)
  const existingSnap = await db.collection("restaurantes").where("degustaId", "!=", null).get();
  const existingIds = new Set(existingSnap.docs.map((d) => d.data().degustaId));

  let guardados = 0, saltados = 0, errores = 0;
  let batch = db.batch();
  let batchCount = 0;

  for (let i = 0; i < linksArray.length; i++) {
    const url = linksArray[i];
    try {
      const data = await scrapeDetail(url);
      if (!data) { errores++; continue; }

      if (data.degustaId && existingIds.has(data.degustaId)) {
        saltados++;
        continue;
      }

      const ref = db.collection("restaurantes").doc();
      batch.set(ref, data);
      batchCount++;
      guardados++;

      if (batchCount >= 400) {
        await batch.commit();
        batch = db.batch();
        batchCount = 0;
        console.log(`  ... ${guardados} guardados hasta ahora`);
      }
    } catch (e) {
      errores++;
      console.warn(`  Error en ${url}: ${e.message}`);
    }
    await sleep(DELAY_MS);
  }

  if (batchCount > 0) await batch.commit();

  console.log(`\nListo.`);
  console.log(`  Guardados: ${guardados}`);
  console.log(`  Ya existían (saltados): ${saltados}`);
  console.log(`  Errores: ${errores}`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("Error fatal:", e);
    process.exit(1);
  });
