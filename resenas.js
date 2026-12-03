// Feed de reseñas de productos para Google Merchant Center (esquema 2.4).
// Lee las reseñas aprobadas de la app nativa de VTEX (vtex.reviews-and-ratings) con la misma consulta
// pública que usa la página de producto: no necesita AppKey/AppToken ni sesión.
// Las tiendas se configuran en resenas.json; los archivos quedan en public/resenas/<slug>/.
'use strict';

const fs = require('fs');
const path = require('path');

const CARPETA = 'resenas';
const POR_PAGINA = 50; // reseñas por consulta y producto
const PARALELO = 6;
const HISTORIAL = 30;
const MINIMO_GOOGLE = 50; // Google no muestra estrellas con menos de 50 reseñas en total
const FRECUENCIA_HORAS = 6; // Google pide al menos una actualización al mes; 6 h es más que suficiente
const XSD = 'http://www.google.com/shopping/reviews/schema/product/2.4/product_reviews.xsd';

const CONSULTA = `query ($id: String!, $desde: Int!, $hasta: Int!) {
  reviewsByProductId(productId: $id, from: $desde, to: $hasta, orderBy: "ReviewDateTime:desc")
    @context(provider: "vtex.reviews-and-ratings@3.x") {
    range { total }
    data { id productId sku rating title text reviewerName reviewDateTime verifiedPurchaser approved }
  }
}`;

function leerConfig(raiz) {
  try {
    return JSON.parse(fs.readFileSync(path.join(raiz, 'resenas.json'), 'utf8').replace(/^﻿/, ''));
  } catch (_) {
    return [];
  }
}

function frecuencia(t) {
  return Number(t.frecuencia_horas) > 0 ? Number(t.frecuencia_horas) : FRECUENCIA_HORAS;
}

function tocaActualizar(previo, horas) {
  if (!previo || !previo.actualizado) return true;
  return Date.now() - Date.parse(previo.actualizado) >= horas * 3600e3 - 30 * 60e3;
}

async function graphql(t, variables, intentos = 4) {
  const url = `${t.dominio.replace(/\/+$/, '')}/_v/private/graphql/v1`;
  for (let intento = 1; ; intento++) {
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query: CONSULTA, variables }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status} en ${url}`);
      const json = await r.json();
      if (json.errors && json.errors.length) throw new Error(json.errors[0].message || 'error de GraphQL');
      return json.data.reviewsByProductId;
    } catch (error) {
      if (intento >= intentos) throw error;
      await new Promise((resolve) => setTimeout(resolve, 3000 * intento));
    }
  }
}

async function resenasDeProducto(t, id) {
  const lista = [];
  for (let desde = 0; ; desde += POR_PAGINA) {
    const r = await graphql(t, { id, desde, hasta: desde + POR_PAGINA - 1 });
    const datos = (r && r.data) || [];
    lista.push(...datos);
    const total = (r && r.range && r.range.total) || 0;
    if (!datos.length || desde + POR_PAGINA >= total) break;
  }
  return lista;
}

// VTEX guarda la fecha sin zona horaria (UTC). Google exige xs:dateTime y rechaza fechas futuras.
function fechaIso(valor) {
  const s = String(valor || '').trim();
  if (!s) return '';
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
  if (isNaN(d)) return '';
  return new Date(Math.min(d.getTime(), Date.now())).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

const limpio = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
const gtinValido = (v) => /^\d{8}$|^\d{12,14}$/.test(String(v || '').trim());

// Arma el producto con todos los identificadores que Google usa para emparejar la reseña con el
// catálogo: GTIN (EAN), marca + MPN (RefId) y SKU (ID del SKU en VTEX).
function datosProducto(p, t, refId) {
  const skus = (p.items || []);
  return {
    id: String(p.productId),
    nombre: limpio(p.productName).slice(0, 150),
    url: `${t.dominio.replace(/\/+$/, '')}/${encodeURI(p.linkText)}/p`,
    marca: limpio(p.brand),
    gtins: [...new Set(skus.map((s) => String(s.ean || '').trim()).filter(gtinValido))],
    // RefId del SKU; si no tiene, la referencia del producto.
    mpns: [...new Set(skus.map(refId).filter(Boolean)
      .concat(skus.some(refId) ? [] : [limpio(p.productReference)].filter((r) => r && !gtinValido(r))))],
    // El ID del producto en Merchant Center (integración de VTEX con Google) es <producto>_<sku>,
    // p. ej. 14210_13585. Se envía primero ese formato y luego el ID del SKU solo, por si la tienda usa otro.
    skus: [...new Set(skus.flatMap((s) => [`${p.productId}_${s.itemId}`, String(s.itemId)]))],
  };
}

function xmlResena(r, prod, t, xml) {
  const nombre = limpio(r.reviewerName);
  const titulo = limpio(r.title);
  const ids = [];
  if (prod.gtins.length) ids.push(`<gtins>${prod.gtins.map((g) => `<gtin>${xml(g)}</gtin>`).join('')}</gtins>`);
  // Google solo usa el MPN junto con la marca.
  if (prod.mpns.length && prod.marca) ids.push(`<mpns>${prod.mpns.map((m) => `<mpn>${xml(m)}</mpn>`).join('')}</mpns>`);
  if (prod.skus.length) ids.push(`<skus>${prod.skus.map((s) => `<sku>${xml(s)}</sku>`).join('')}</skus>`);
  if (prod.marca) ids.push(`<brands><brand>${xml(prod.marca)}</brand></brands>`);
  return [
    '<review>',
    `<review_id>${xml(r.id)}</review_id>`,
    nombre ? `<reviewer><name>${xml(nombre)}</name></reviewer>`
      : '<reviewer><name is_anonymous="true">Anónimo</name></reviewer>',
    // El orden de los elementos es el del XSD oficial (difiere del orden de la página de ayuda).
    `<review_language>${xml(t.idioma || 'es')}</review_language>`,
    t.pais ? `<review_country>${xml(t.pais)}</review_country>` : '',
    `<review_timestamp>${fechaIso(r.reviewDateTime)}</review_timestamp>`,
    titulo ? `<title>${xml(titulo)}</title>` : '',
    `<content>${xml(limpio(r.text))}</content>`,
    `<review_url type="group">${xml(prod.url)}</review_url>`,
    `<ratings><overall min="1" max="5">${Number(r.rating)}</overall></ratings>`,
    '<products><product>',
    ids.length ? `<product_ids>${ids.join('')}</product_ids>` : '',
    prod.nombre ? `<product_name>${xml(prod.nombre)}</product_name>` : '',
    `<product_url>${xml(prod.url)}</product_url>`,
    '</product></products>',
    r.verifiedPurchaser === true ? '<is_verified_purchase>true</is_verified_purchase>' : '',
    '</review>',
  ].filter(Boolean).join('');
}

function celdaCsv(v) {
  const s = String(v == null ? '' : v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function feedXml(resenas, t, xml) {
  const publicador = t.publicador || t.nombre;
  const favicon = t.favicon ? `<favicon>${xml(t.favicon)}</favicon>` : '';
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<feed xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="${XSD}">\n` +
    '<version>2.4</version>\n' +
    `<publisher><name>${xml(publicador)}</name>${favicon}</publisher>\n` +
    '<reviews>\n' + resenas.join('\n') + '\n</reviews>\n</feed>\n';
}

// ayudas = { salida, rastrear, enParalelo, refId, xml, escribir, leerJson }
async function generarResenasTienda(t, previo, ayudas) {
  const { salida, rastrear, enParalelo, refId, xml, escribir } = ayudas;
  if (t.plataforma && t.plataforma !== 'vtex') throw new Error('por ahora solo se leen reseñas de tiendas VTEX');
  const inicio = Date.now();
  const productos = new Map();
  await rastrear(t, (lote) => { for (const p of lote) productos.set(String(p.productId), p); });

  const bloques = [];
  const conteo = { productos_con_resenas: 0, omitidas_sin_texto: 0, omitidas_sin_fecha: 0, suma: 0, estrellas: [0, 0, 0, 0, 0] };
  const vistas = new Set();
  const filas = []; // lista legible de las reseñas para la app y el CSV
  await enParalelo([...productos.values()], PARALELO, async (p) => {
    const lista = await resenasDeProducto(t, String(p.productId));
    const aprobadas = lista.filter((r) => r.approved !== false && Number(r.rating) >= 1 && !vistas.has(r.id));
    if (!aprobadas.length) return;
    const prod = datosProducto(p, t, refId);
    let publicadas = 0;
    for (const r of aprobadas) {
      vistas.add(r.id);
      if (!limpio(r.text)) { conteo.omitidas_sin_texto++; continue; } // Google exige el texto de la reseña
      if (!fechaIso(r.reviewDateTime)) { conteo.omitidas_sin_fecha++; continue; }
      const nota = Math.min(5, Math.max(1, Number(r.rating)));
      conteo.suma += nota;
      conteo.estrellas[Math.round(nota) - 1]++;
      bloques.push(xmlResena(r, prod, t, xml));
      filas.push({ id: r.id, fecha: fechaIso(r.reviewDateTime), estrellas: nota, autor: limpio(r.reviewerName),
        titulo: limpio(r.title), texto: limpio(r.text), producto: prod.nombre, url: prod.url,
        id_merchant: prod.skus.filter((x) => x.includes('_')).join(' '), verificada: r.verifiedPurchaser === true });
      publicadas++;
    }
    if (publicadas) conteo.productos_con_resenas++;
  });

  // Google borra las reseñas que no vengan en el siguiente archivo: una lectura incompleta de VTEX
  // no debe reemplazar el feed. Si llegan menos de la mitad que la vez anterior, se conserva el anterior.
  if (previo && previo.resenas && bloques.length < previo.resenas * 0.5) {
    throw new Error(`VTEX devolvió solo ${bloques.length} reseñas frente a ${previo.resenas} de la última vez`);
  }
  if (!productos.size) throw new Error('VTEX no devolvió productos');

  const dir = path.join(salida, CARPETA, t.slug);
  fs.mkdirSync(dir, { recursive: true });
  bloques.sort(); // orden estable: el archivo solo cambia cuando cambian las reseñas
  escribir(path.join(dir, 'resenas.xml'), feedXml(bloques, t, xml));
  filas.sort((a, b) => (a.fecha < b.fecha ? 1 : -1));
  escribir(path.join(dir, 'lista.json'), JSON.stringify(filas));
  // BOM para que Excel abra bien las tildes.
  escribir(path.join(dir, 'resenas.csv'), '﻿' + [['id_resena', 'fecha', 'estrellas', 'autor', 'titulo', 'comentario', 'producto', 'url_producto', 'id_producto_merchant', 'compra_verificada']]
    .concat(filas.map((f) => [f.id, f.fecha.slice(0, 10), f.estrellas, f.autor, f.titulo, f.texto, f.producto, f.url, f.id_merchant, f.verificada ? 'sí' : 'no']))
    .map((fila) => fila.map(celdaCsv).join(',')).join('\n') + '\n');

  const actualizado = new Date().toISOString();
  const anterior = (previo && previo.resenas) || 0;
  const historial = [{ fecha: actualizado, resenas: bloques.length, productos: conteo.productos_con_resenas,
    nuevas: previo ? Math.max(0, bloques.length - anterior) : bloques.length }]
    .concat((previo && previo.historial) || []).slice(0, HISTORIAL);
  const estado = {
    tienda: t.nombre,
    actualizado,
    frecuencia_horas: frecuencia(t),
    duracion_segundos: Math.round((Date.now() - inicio) / 1000),
    productos_revisados: productos.size,
    productos_con_resenas: conteo.productos_con_resenas,
    resenas: bloques.length,
    promedio: bloques.length ? Math.round((conteo.suma / bloques.length) * 100) / 100 : 0,
    estrellas: conteo.estrellas,
    omitidas_sin_texto: conteo.omitidas_sin_texto,
    omitidas_sin_fecha: conteo.omitidas_sin_fecha,
    minimo_google: MINIMO_GOOGLE,
    historial,
  };
  escribir(path.join(dir, 'estado.json'), JSON.stringify(estado, null, 2));
  console.log(`[resenas/${t.slug}] ${bloques.length} reseñas · ${conteo.productos_con_resenas} productos con reseñas de ` +
    `${productos.size} revisados · ${estado.duracion_segundos}s`);
  return estado;
}

// Genera las reseñas de las tiendas a las que les toca. Devuelve { tiendas, estados, errores }.
async function generarResenas(raiz, ayudas, { filtro = '', forzar = false } = {}) {
  const tiendas = leerConfig(raiz).filter((t) => t.activo !== false);
  const base = path.join(ayudas.salida, CARPETA);
  // Retira carpetas de tiendas que ya no están en resenas.json.
  if (fs.existsSync(base)) {
    const slugs = new Set(tiendas.map((t) => t.slug));
    for (const e of fs.readdirSync(base, { withFileTypes: true })) {
      if (e.isDirectory() && !slugs.has(e.name)) fs.rmSync(path.join(base, e.name), { recursive: true, force: true });
    }
  }
  let errores = 0;
  const estados = {};
  for (const t of tiendas) {
    const previo = ayudas.leerJson(path.join(base, t.slug, 'estado.json'));
    estados[t.slug] = previo;
    if (filtro && t.slug !== filtro) continue;
    if (!forzar && !tocaActualizar(previo, frecuencia(t))) {
      console.log(`[resenas/${t.slug}] al día (cada ${frecuencia(t)} h; última: ${previo.actualizado})`);
      continue;
    }
    try {
      estados[t.slug] = await generarResenasTienda(t, previo, ayudas);
    } catch (error) {
      errores++;
      console.error(`[resenas/${t.slug}] ERROR: ${error.message}. Se conserva el feed anterior.`);
    }
  }
  return { tiendas, estados, errores };
}

function proximaActualizacion(estado) {
  return new Date(Date.parse(estado.actualizado) + (estado.frecuencia_horas || FRECUENCIA_HORAS) * 3600e3).toISOString();
}

// Vista "Reseñas Merchant Center" de la app. Devuelve el HTML de la pestaña.
const MAX_TABLA = 3000; // reseñas que se muestran en la tabla de la app; el CSV las trae todas

function tablaResenas(lista, total, csv, html, numero) {
  if (!lista || !lista.length) return '';
  const filas = lista.slice(0, MAX_TABLA).map((f) => `<tr data-buscar="${html(`${f.id} ${f.producto} ${f.texto} ${f.titulo} ${f.autor} ${f.id_merchant}`.toLowerCase())}">` +
    `<td class="nota">${'★'.repeat(Math.round(f.estrellas))}</td>` +
    `<td class="texto">${f.titulo ? `<b>${html(f.titulo)}</b> ` : ''}${html(f.texto)}<small>${html(f.autor || 'Anónimo')}${f.verificada ? ' · compra verificada' : ''}</small></td>` +
    `<td class="texto"><a href="${html(f.url)}" target="_blank" rel="noopener">${html(f.producto || f.url)}</a><small>ID en Merchant: ${html(f.id_merchant || '—')}</small></td>` +
    `<td>${html(f.fecha.slice(0, 10))}</td><td><code>${html(f.id)}</code></td></tr>`).join('');
  return `<details class="ver-resenas"><summary>Ver reseñas (${numero(total)})</summary>
<div class="ver-cabecera"><input type="search" class="buscar-resena" placeholder="Buscar por ID de la reseña (el que muestra Merchant), producto o texto…" aria-label="Buscar reseña">
<a class="tecnico" href="${csv}" download>Descargar CSV</a></div>
${lista.length > MAX_TABLA ? `<p class="sutil">Se muestran las ${numero(MAX_TABLA)} más recientes; el CSV trae todas.</p>` : ''}
<div class="tabla"><table class="tabla-resenas"><thead><tr><th>Estrellas</th><th>Reseña</th><th>Producto</th><th>Fecha</th><th>ID de la reseña</th></tr></thead><tbody>${filas}</tbody></table></div>
<p class="sutil sin-coincidencias" hidden>Ninguna reseña coincide.</p></details>`;
}

function vistaResenas({ tiendas, estados }, { baseUrl, repo, html, numero, fecha, salida, leerJson }) {
  const ordenadas = tiendas.slice().sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
  const formulario = `https://github.com/${repo}/issues/new?template=nueva-resena.yml`;
  if (!ordenadas.length) {
    return `<p class="vacio">Aún no hay tiendas con reseñas. <a class="enlace solo-admin" href="${formulario}" target="_blank" rel="noopener">+ Agregar tienda</a></p>`;
  }
  const tarjetas = ordenadas.map((t) => {
    const e = estados[t.slug];
    const url = `${baseUrl}/${CARPETA}/${t.slug}/resenas.xml`;
    const enlace = `<div class="feeds"><div class="feed"><span class="plataforma"><i class="marca marca-google">G</i>Reseñas de productos</span>` +
      `<input readonly value="${html(url)}" aria-label="Enlace del feed de reseñas">` +
      `<button type="button" class="copiar" data-copiar="${html(url)}">Copiar</button></div></div>`;
    let cuerpo;
    if (!e) {
      cuerpo = `<p class="generando"><span class="punto"></span>Leyendo las reseñas por primera vez. El enlace funcionará cuando aparezca la fecha de actualización.</p>${enlace}`;
    } else {
      const faltan = Math.max(0, (e.minimo_google || MINIMO_GOOGLE) - e.resenas);
      const total = e.estrellas ? e.estrellas.reduce((s, n) => s + n, 0) : 0;
      const barras = total ? `<div class="estrellas">${[5, 4, 3, 2, 1].map((n) => {
        const c = e.estrellas[n - 1];
        return `<div><span>${n} ★</span><i><b style="width:${((c / total) * 100).toFixed(1)}%"></b></i><small>${numero(c)}</small></div>`;
      }).join('')}</div>` : '';
      const historial = (e.historial || []);
      cuerpo = `
<div class="metricas">
  <div class="metrica"><span>Última actualización</span><strong>${fecha(e.actualizado)}</strong></div>
  <div class="metrica"><span>Próxima (aprox.)</span><strong data-proxima="${html(proximaActualizacion(e))}">${fecha(proximaActualizacion(e))}</strong></div>
  <div class="metrica"><span>Calificación promedio</span><strong>${e.resenas ? `${String(e.promedio).replace('.', ',')} ★` : '—'}</strong></div>
  <div class="metrica destacada"><span>Reseñas en el feed</span><strong>${numero(e.resenas)}</strong></div>
  <div class="metrica"><span>Productos con reseñas</span><strong>${numero(e.productos_con_resenas)} <small>de ${numero(e.productos_revisados)}</small></strong></div>
  <div class="metrica"><span>Mínimo de Google</span><strong>${faltan ? `Faltan ${numero(faltan)}` : '✓ Cumple (50+)'}</strong></div>
</div>
${faltan ? `<p class="aviso">Google necesita al menos ${numero(e.minimo_google || MINIMO_GOOGLE)} reseñas en total para mostrar estrellas. El feed se puede registrar desde ya y se actualiza solo.</p>` : ''}
${e.omitidas_sin_texto ? `<p class="aviso">${numero(e.omitidas_sin_texto)} reseñas solo tienen estrellas, sin comentario: Google exige texto, así que no se envían.</p>` : ''}
${barras}
${enlace}
${tablaResenas(leerJson && leerJson(path.join(salida, CARPETA, t.slug, 'lista.json')), e.resenas, `${baseUrl}/${CARPETA}/${t.slug}/resenas.csv`, html, numero)}
<details class="pasos"><summary>Cómo registrarlo en Merchant Center</summary><ol>
  <li>En Merchant Center: <b>Configuración → Fuentes de datos → Fuentes de reseñas de productos</b> (o <b>Reseñas → Reseñas de productos → Añadir reseñas</b>).</li>
  <li>Elige <b>Añadir reseñas de productos desde un archivo → Introduce un enlace a tu archivo</b>, pega el enlace de arriba y programa la descarga <b>diaria</b>.</li>
  <li>Google revisa la fuente (hasta 7 días). Las estrellas pueden tardar de 2 a 4 semanas en verse en Shopping.</li>
</ol><p class="sutil">Solo se envían reseñas aprobadas en VTEX. Google borra las que dejen de venir en el archivo, por eso si VTEX responde incompleto se conserva el feed anterior.</p></details>
<div class="pie-tarjeta">
${historial.length ? `<details><summary>Historial de actualizaciones (${historial.length})</summary><div class="tabla"><table>
<thead><tr><th>Fecha</th><th>Reseñas</th><th>Productos</th><th>Nuevas</th></tr></thead><tbody>
${historial.map((h) => `<tr><td>${fecha(h.fecha)}</td><td>${numero(h.resenas)}</td><td>${numero(h.productos)}</td><td>${numero(h.nuevas)}</td></tr>`).join('\n')}
</tbody></table></div></details>` : '<span></span>'}
<span><a class="tecnico" href="${baseUrl}/${CARPETA}/${t.slug}/estado.json" target="_blank">Estado técnico</a></span>
</div>`;
    }
    return `<section class="tienda" id="resena-${html(t.slug)}" data-slug="${html(t.slug)}">
<header class="cabecera">
  <div><h2>${html(t.nombre)}</h2><a href="${html(t.dominio)}" target="_blank" rel="noopener">${html(t.dominio.replace(/^https?:\/\/(www\.)?/, ''))}</a></div>
  <div class="chips"><span class="chip vtex">VTEX Reviews</span>${e ? `<span class="chip">Cada ${frecuencia(t)} h</span><span class="chip estado" data-estado="${html(proximaActualizacion(e))}">Al día</span>` : '<span class="chip gris">Generando</span>'}</div>
</header>${cuerpo}
</section>`;
  }).join('\n');

  const lista = ordenadas.map((t) => {
    const e = estados[t.slug];
    return `<button type="button" class="item" data-abrir="${html(t.slug)}" data-buscar="${html(`${t.nombre} ${t.dominio} ${t.account}`.toLowerCase())}">
  <span class="luz${e ? '' : ' gris'}"${e ? ` data-estado="${html(proximaActualizacion(e))}"` : ''}></span>
  <span class="item-texto"><strong>${html(t.nombre)}</strong><small>${e ? `${numero(e.resenas)} reseñas${e.resenas ? ` · ${String(e.promedio).replace('.', ',')} ★` : ''}` : 'Generando…'}</small></span>
</button>`;
  }).join('\n');

  return `<div class="espacio">
<aside class="lateral">
  <div class="lateral-cabecera"><strong>Tiendas</strong><span>${numero(ordenadas.length)}</span></div>
  <input type="search" class="buscar" placeholder="Buscar tienda…" aria-label="Buscar tienda">
  <nav class="lista">${lista}</nav>
  <p class="sin-resultados" hidden>No hay tiendas con ese nombre.</p>
  <a class="enlace solo-admin" style="margin:8px 4px 0" href="${formulario}" target="_blank" rel="noopener">+ Agregar tienda</a>
</aside>
<div class="detalle">${tarjetas}</div>
</div>`;
}

module.exports = { generarResenas, vistaResenas, leerConfig, CARPETA };
