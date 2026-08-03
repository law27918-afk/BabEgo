/**
 * BabEgo — menu-engine.js
 * -------------------------------------------------
 * Motor de reglas SIN IA que toma el texto crudo que sale de Tesseract
 * (OCR) y produce las recomendaciones de plato para Lawrence y Milagros,
 * aplicando el mismo sistema de prioridades y puntuación original.
 *
 * Está diseñado para tolerar tres problemas típicos del OCR sobre fotos
 * de menú:
 *   1. Líneas con DOS platos pegados (cuando el menú tiene columnas y
 *      Tesseract mezcla el orden de lectura) — se separan usando los
 *      precios como ancla.
 *   2. Errores de lectura en palabras clave (ej. "CAMARONE" en vez de
 *      "camarones") — se usa comparación aproximada (distancia de
 *      Levenshtein), no coincidencia exacta.
 *   3. Ruido / basura (símbolos sueltos, letras solas, encabezados) —
 *      se filtra antes de intentar interpretar nada.
 *
 * No hay paso de revisión manual: el resultado incluye un array
 * `advertencias` con las líneas que se descartaron o que se leyeron con
 * baja confianza, solo informativo.
 */

/* ============================================================
   1) UTILIDADES DE TEXTO / MATCHING APROXIMADO
============================================================ */

/** Distancia de Levenshtein simple (edición mínima entre dos strings) */
function levenshtein(a, b) {
  a = a.toLowerCase(); b = b.toLowerCase();
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,      // borrar
        dp[i][j - 1] + 1,      // insertar
        dp[i - 1][j - 1] + cost // sustituir
      );
    }
  }
  return dp[m][n];
}

/** Palabras comunes en español que nunca deben usarse para matching (evita falsos positivos tipo "con" ~ "bacon") */
const STOPWORDS = new Set([
  'con', 'de', 'del', 'la', 'el', 'los', 'las', 'en', 'y', 'a', 'al',
  'un', 'una', 'su', 'para', 'por', 'se', 'lo', 'como', 'sin',
]);

/** Tolerancia de error proporcional al largo de la palabra clave (~25%, mínimo 1, máximo 2) */
function toleranceFor(word) {
  return Math.max(1, Math.min(2, Math.floor(word.length * 0.25)));
}

/** ¿El texto contiene alguna palabra que se parezca (con tolerancia) a `keyword`? */
function fuzzyContains(text, keyword) {
  const words = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !STOPWORDS.has(w));
  const kw = keyword.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const tol = toleranceFor(kw);

  return words.some(w => {
    if (w === kw) return true;
    // palabras cortas (3 letras) solo matchean exacto, para evitar falsos positivos
    if (w.length < 4) return false;
    // solo comparar palabras de largo razonablemente parecido al de la keyword
    if (Math.abs(w.length - kw.length) > tol + 1) return false;
    return levenshtein(w, kw) <= tol;
  });
}

/** ¿El texto contiene alguna de una lista de palabras clave? */
function fuzzyContainsAny(text, keywords) {
  return keywords.some(k => fuzzyContains(text, k));
}

/** Qué tan "limpia" se ve una línea de texto (proporción de letras/números vs. símbolos) */
function textQuality(str) {
  const clean = str.trim();
  if (!clean) return 0;
  const alnum = (clean.match(/[a-zA-Z0-9áéíóúñÁÉÍÓÚÑ]/g) || []).length;
  return alnum / clean.length;
}

/* ============================================================
   2) PERFILES (mismas reglas que el prompt original)
============================================================ */

const PERFIL_MILAGROS = {
  prioridad: [
    { categoria: 'pasta', keywords: ['pasta', 'spaghetti', 'fettuccine', 'linguine', 'ravioli', 'penne'] },
    { categoria: 'pizza', keywords: ['pizza', 'margherita', 'pepperoni', 'prosciutto'] },
    { categoria: 'carne', keywords: ['res', 'carne', 'angus', 'wagyu', 'sliders', 'carpaccio', 'ribs', 'short rib'] },
    { categoria: 'pollo', keywords: ['pollo', 'chicken'] },
    { categoria: 'cerdo', keywords: ['cerdo', 'bacon', 'tocino', 'jamon', 'chorizo', 'pork'] },
    { categoria: 'salmón', keywords: ['salmon', 'salmón'] },
    { categoria: 'corvina', keywords: ['corvina'] },
    { categoria: 'pescado blanco', keywords: ['pescado', 'fish', 'mero', 'white fish'] },
  ],
  evitar: [
    'sushi', 'camaron', 'camarones', 'shrimp', 'pulpo', 'calamar', 'calamares',
    'ostra', 'ostras', 'oyster', 'mejillon', 'mejillones', 'mussel',
    'poke', 'nigiri', 'sashimi', 'kani', 'hiramasa', 'tuna', 'atun',
  ],
};

const PERFIL_LAWRENCE = {
  evitar: ['ostra', 'ostras', 'oyster'],
};

const POSTRE_KEYWORDS = ['tiramisu', 'tiramisú'];
const ENTRADA_KEYWORDS = [
  'dip', 'wings', 'sliders', 'carpaccio', 'guacamole', 'antipasto',
  'starter', 'appetizer', 'onion rings', 'ceviche', 'cocktail',
];
// acompañamientos: nunca deben elegirse como "el plato" de alguien, solo son sides
const SIDE_KEYWORDS = [
  'fries', 'papas', 'mashed potatoes', 'puré', 'pure de papa', 'coleslaw',
  'cole slaw', 'rice', 'arroz', 'spinach', 'espinaca', 'broccolini',
  'brussels', 'repollitos', 'ratatouille', 'portobello hash',
];
const PLATO_MINIMO_PRECIO = 8; // debajo de esto, casi seguro es un acompañamiento/entrada suelta, no un plato principal

/* ============================================================
   3) PARSEO DEL TEXTO CRUDO DE OCR -> LISTA DE PLATOS
============================================================ */

// precio: 1-3 dígitos, opcional separador decimal, 2 decimales — ej: 12.50, 7,50, 100.00
const PRICE_REGEX = /\$?\s*(\d{1,3}[.,]\d{2})\b/g;

/**
 * Limpia el nombre de un plato recién separado:
 * quita basura al inicio/fin (símbolos sueltos, letras solas repetidas).
 */
function cleanDishName(raw) {
  let name = raw
    .replace(/[|_~^]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // quita tokens iniciales que son solo 1-2 caracteres no alfabéticos o letras sueltas sin sentido
  const tokens = name.split(' ');
  while (tokens.length && (
    /^[^a-zA-Z0-9áéíóúñÁÉÍÓÚÑ]{1,2}$/.test(tokens[0]) ||
    (tokens[0].length === 1 && tokens.length > 1)
  )) {
    tokens.shift();
  }
  name = tokens.join(' ').trim();

  // capitaliza bonito si vino en mayúsculas completas
  if (name === name.toUpperCase() && name.length > 3) {
    name = name.toLowerCase().replace(/(^|\s)\S/g, c => c.toUpperCase());
  }

  return name;
}

/**
 * Parsea el texto crudo del OCR y devuelve los platos detectados.
 * Maneja el caso de dos platos pegados en una misma línea usando
 * los precios como puntos de corte.
 */
function parseMenuText(rawText) {
  const lines = rawText.split('\n').map(l => l.trim()).filter(Boolean);
  const platos = [];
  const advertencias = [];

  for (const line of lines) {
    const matches = [...line.matchAll(PRICE_REGEX)];

    if (matches.length === 0) {
      // línea sin precio: probablemente descripción, encabezado o ruido — se ignora
      continue;
    }

    let cursor = 0;
    for (const match of matches) {
      const segment = line.slice(cursor, match.index);
      const priceStr = match[1].replace(',', '.');
      const precio = parseFloat(priceStr);
      cursor = match.index + match[0].length;

      const nombre = cleanDishName(segment);
      const quality = textQuality(nombre);

      if (!nombre || nombre.length < 3 || isNaN(precio) || precio <= 0 || precio > 500) {
        advertencias.push(`Línea descartada por baja calidad de lectura: "${line}"`);
        continue;
      }

      platos.push({
        nombre,
        precio,
        confianza: quality >= 0.75 ? 'alta' : quality >= 0.5 ? 'media' : 'baja',
        raw: line,
      });

      if (quality < 0.5) {
        advertencias.push(`Posible error de lectura en "${nombre}" (línea original: "${line}")`);
      }
    }
  }

  return { platos, advertencias };
}

/* ============================================================
   4) CLASIFICACIÓN DE PLATOS SEGÚN LOS PERFILES
============================================================ */

function clasificarPlato(plato) {
  // OJO: se usa SOLO plato.nombre (ya separado), no plato.raw — si dos platos
  // venían pegados en la misma línea original (columnas mezcladas), usar la
  // línea completa contaminaría la clasificación de ambos con palabras del otro.
  const texto = plato.nombre;

  const esOstra = fuzzyContainsAny(texto, ['ostra', 'ostras', 'oyster']);
  const evitaLawrence = fuzzyContainsAny(texto, PERFIL_LAWRENCE.evitar);
  const evitaMilagros = fuzzyContainsAny(texto, PERFIL_MILAGROS.evitar);

  let categoriaMilagros = null;
  let prioridadMilagros = 999;
  PERFIL_MILAGROS.prioridad.forEach((cat, idx) => {
    if (categoriaMilagros) return;
    if (fuzzyContainsAny(texto, cat.keywords)) {
      categoriaMilagros = cat.categoria;
      prioridadMilagros = idx;
    }
  });

  const esPostre = fuzzyContainsAny(texto, POSTRE_KEYWORDS);
  const esEntrada = fuzzyContainsAny(texto, ENTRADA_KEYWORDS);
  const esSide = fuzzyContainsAny(texto, SIDE_KEYWORDS) || plato.precio < PLATO_MINIMO_PRECIO;

  return {
    ...plato,
    aptoLawrence: !evitaLawrence,
    aptoMilagros: !evitaMilagros && categoriaMilagros !== null,
    categoriaMilagros,
    prioridadMilagros,
    esPostre,
    esEntrada,
    esSide,
    esOstra,
  };
}

/* ============================================================
   5) ARMADO DE COMBINACIONES + PUNTUACIÓN (0-100)
============================================================ */

function construirOpciones(platosClasificados) {
  const platosMilagros = platosClasificados
    .filter(p => p.aptoMilagros && !p.esSide && !p.esEntrada && !p.esPostre)
    .sort((a, b) => a.prioridadMilagros - b.prioridadMilagros || a.precio - b.precio);

  const platosLawrence = platosClasificados
    .filter(p => p.aptoLawrence && !p.esEntrada && !p.esPostre && !p.esSide)
    .sort((a, b) => a.precio - b.precio);

  const entradas = platosClasificados
    .filter(p => p.esEntrada && p.aptoLawrence)
    .sort((a, b) => a.precio - b.precio);

  const postres = platosClasificados
    .filter(p => p.esPostre)
    .sort((a, b) => a.precio - b.precio);

  if (platosMilagros.length === 0 || platosLawrence.length === 0) {
    return {
      opciones: [],
      ranking: [],
      advertencia: 'No se detectaron suficientes platos aptos para ambos — revisa la foto o intenta con mejor luz/ángulo.',
    };
  }

  const platoMilagrosBarato = platosMilagros[0];
  // plato de Lawrence: prioriza especialidad/variedad respecto al de Milagros, luego precio
  const platoLawrence = platosLawrence.find(p => p.categoriaMilagros !== platoMilagrosBarato.categoriaMilagros)
    || platosLawrence[0];

  const entrada = entradas[0] || null;
  const postre = postres[0] || null;

  function totalDe(items) { return items.reduce((s, p) => s + p.precio, 0); }

  const base = [platoMilagrosBarato, platoLawrence];
  const opciones = [];

  // Opción A: económica (solo los dos platos)
  opciones.push({
    tipo: 'economica',
    titulo: 'Opción más económica',
    platos: [
      { rol: 'Plato Milagros', nombre: platoMilagrosBarato.nombre, precio: platoMilagrosBarato.precio },
      { rol: 'Plato Lawrence', nombre: platoLawrence.nombre, precio: platoLawrence.precio },
    ],
    total: totalDe(base),
    porque: 'La combinación más barata que respeta lo que ambos comen.',
  });

  // Opción B: con entrada compartible, si hay
  if (entrada) {
    const totalB = totalDe([...base, entrada]);
    opciones.push({
      tipo: 'valor',
      titulo: 'Con entrada para compartir',
      platos: [
        { rol: 'Entrada', nombre: entrada.nombre, precio: entrada.precio },
        { rol: 'Plato Milagros', nombre: platoMilagrosBarato.nombre, precio: platoMilagrosBarato.precio },
        { rol: 'Plato Lawrence', nombre: platoLawrence.nombre, precio: platoLawrence.precio },
      ],
      total: totalB,
      porque: 'Suma una entrada económica y compartible para completar la experiencia.',
    });
  }

  // Opción C: con postre, si hay (prioriza Tiramisú por diseño de POSTRE_KEYWORDS)
  if (postre) {
    const totalC = totalDe([...base, postre]);
    opciones.push({
      tipo: 'postre',
      titulo: fuzzyContainsAny(postre.nombre, POSTRE_KEYWORDS) ? '🍰 Con Tiramisú' : 'Con postre',
      platos: [
        { rol: 'Plato Milagros', nombre: platoMilagrosBarato.nombre, precio: platoMilagrosBarato.precio },
        { rol: 'Plato Lawrence', nombre: platoLawrence.nombre, precio: platoLawrence.precio },
        { rol: 'Postre', nombre: postre.nombre, precio: postre.precio },
      ],
      total: totalC,
      porque: 'El menú tiene postre disponible — dulce para cerrar.',
    });
  }

  // Ranking simple sobre 100: 40 precio (relativo al total más barato), 25 compatibilidad
  // (siempre alta porque ya filtramos), 20 calidad (confianza de lectura), 15 experiencia (variedad)
  const totales = opciones.map(o => o.total);
  const minTotal = Math.min(...totales);
  const maxTotal = Math.max(...totales);

  const ranking = opciones.map(o => {
    const precioScore = maxTotal === minTotal ? 40 : 40 * (1 - (o.total - minTotal) / (maxTotal - minTotal));
    const compatScore = 25; // ya garantizado por el filtro de aptos
    const confianzaProm = o.platos.reduce((s, p) => {
      const match = platosClasificados.find(pc => pc.nombre === p.nombre);
      return s + (match?.confianza === 'alta' ? 1 : match?.confianza === 'media' ? 0.6 : 0.3);
    }, 0) / o.platos.length;
    const calidadScore = 20 * confianzaProm;
    const experienciaScore = 15 * (o.platos.length / 3);
    const puntaje = Math.round(precioScore + compatScore + calidadScore + experienciaScore);

    return {
      nombre: o.titulo,
      total: o.total,
      puntaje: Math.min(100, puntaje),
      motivo: o.tipo === 'economica' ? 'La más barata' : o.tipo === 'postre' ? 'Incluye postre' : 'Mejor completa',
    };
  }).sort((a, b) => b.puntaje - a.puntaje);

  return { opciones, ranking };
}

/* ============================================================
   6) FUNCIÓN PRINCIPAL — punto de entrada único
============================================================ */

/**
 * @param {string} rawText - texto crudo devuelto por Tesseract
 * @returns {{opciones, ranking, advertencias, platosDetectados}}
 */
function analizarMenuLocal(rawText) {
  const { platos, advertencias } = parseMenuText(rawText);
  const clasificados = platos.map(clasificarPlato);
  const resultado = construirOpciones(clasificados);

  return {
    moneda: '$',
    advertencias: [...advertencias, ...(resultado.advertencia ? [resultado.advertencia] : [])],
    opciones: resultado.opciones || [],
    ranking: resultado.ranking || [],
    platosDetectados: clasificados, // útil para depurar / mostrar de forma informativa
  };
}

// Exponer para uso en <script> plano (sin bundler) y también como módulo
if (typeof window !== 'undefined') window.analizarMenuLocal = analizarMenuLocal;
if (typeof module !== 'undefined') module.exports = { analizarMenuLocal, parseMenuText, clasificarPlato };
