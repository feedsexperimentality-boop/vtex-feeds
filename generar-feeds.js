#!/usr/bin/env node
// Genera feeds de catálogo para Meta, Google Merchant Center, TikTok y Pinterest
// desde las APIs públicas de VTEX. No usa AppKey ni AppToken.
// Uso: node generar-feeds.js [slug] [--forzar]
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const resenas = require('./resenas');

const RAIZ = __dirname;
const SALIDA = path.join(RAIZ, 'public');
const PAGINA = 50;
const LIMITE_VTEX = Number(process.env.LIMITE_VTEX) || 2500; // tope de _from/_to en Catalog Search
const UMBRAL_GRANDE = 2500; // desde aquí la tienda se actualiza una vez al día
const PARALELO = 4;
const PRECIO_MAXIMO = 1e9;
const MAX_IMAGENES = 4; // principal + 3 adicionales por SKU
const HISTORIAL = 30; // actualizaciones que se muestran en la app
const SIN_DECIMALES = ['COP', 'CLP', 'PYG', 'JPY', 'KRW'];

// Repositorio principal (app + tiendas pequeñas) y espacios adicionales de 1 GB para tiendas grandes.
const DUENO = (process.env.GITHUB_REPOSITORY_OWNER || process.env.GITHUB_REPOSITORY || 'feedsexperimentality-boop').split('/')[0];
const REPO_PRINCIPAL = 'vtex-feeds';
const baseEspacio = (n) => `https://${DUENO}.github.io/${n ? `${REPO_PRINCIPAL}-espacio-${n}` : REPO_PRINCIPAL}`;
const espacioDe = (t) => Number(t.espacio) || 0;

async function main() {
  const args = process.argv.slice(2);
  const forzar = args.includes('--forzar');
  const filtro = args.find((a) => !a.startsWith('--'));
  // --espacio=N: este proceso corre en el repositorio "vtex-feeds-espacio-N" y solo genera sus tiendas.
  const espacio = Number((args.find((a) => a.startsWith('--espacio=')) || '').split('=')[1]) || 0;
  const tiendas = JSON.parse(fs.readFileSync(path.join(RAIZ, 'tiendas.json'), 'utf8').replace(/^﻿/, ''));
  fs.mkdirSync(SALIDA, { recursive: true });
  fs.writeFileSync(path.join(SALIDA, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
  fs.writeFileSync(path.join(SALIDA, '.nojekyll'), '');
  const propias = tiendas.filter((t) => t.activo !== false && espacioDe(t) === espacio);
  limpiarTiendasAjenas(propias);

  // Las tiendas pequeñas van primero para que su actualización horaria no espere a las grandes.
  const pendientes = propias
    .filter((t) => !filtro || t.slug === filtro)
    .map((t) => ({ t, previo: leerJson(path.join(SALIDA, t.slug, 'estado.json')) }))
    .sort((a, b) => productosPrevios(a.previo) - productosPrevios(b.previo));

  // --fase=pequenas / --fase=grandes permite publicar primero las tiendas pequeñas
  // para que una tienda grande no retrase su actualización horaria.
  const fase = (args.find((a) => a.startsWith('--fase=')) || '').split('=')[1] || '';
  let errores = 0;
  for (const { t, previo } of pendientes) {
    if (fase) {
      // Shopify no informa el total sin recorrer el catálogo: una tienda nueva se trata como pequeña.
      const tamano = previo ? productosPrevios(previo)
        : t.plataforma === 'shopify' ? 0 : await contar(t, '').catch(() => 0);
      const grande = tamano >= UMBRAL_GRANDE;
      if ((fase === 'pequenas' && grande) || (fase === 'grandes' && !grande)) continue;
    }
    const horas = frecuenciaHoras(t, previo);
    // Un cambio en la configuración de la tienda (exclusiones, categorías…) se aplica en la siguiente hora.
    const configCambio = previo && previo.config !== huellaConfig(t);
    if (!forzar && !configCambio && !tocaActualizar(previo, horas)) {
      console.log(`[${t.slug}] al día (se actualiza cada ${horas} h; última: ${previo.actualizado})`);
      continue;
    }
    try {
      await generarTienda(t, previo);
    } catch (error) {
      errores++;
      console.error(`[${t.slug}] ERROR: ${error.message}. Se conservan los feeds anteriores.`);
    }
  }
  // Reseñas de productos para Merchant Center: solo en el repositorio principal y en la fase de tiendas pequeñas.
  let datosResenas = { tiendas: [], estados: {} };
  if (!espacio) {
    if (fase === 'grandes') datosResenas = await resenas.generarResenas(RAIZ, ayudasResenas, { filtro: '-' });
    else {
      datosResenas = await resenas.generarResenas(RAIZ, ayudasResenas, { filtro, forzar });
      errores += datosResenas.errores;
    }
  }
  const uso = medirEspacio(espacio);
  if (!espacio) {
    // La app vive en el repositorio principal y reúne el estado de todos los espacios.
    const activas = tiendas.filter((t) => t.activo !== false);
    const remotos = await leerEstadosRemotos(activas.filter((t) => espacioDe(t) > 0));
    uso.espacios = [{ numero: 0, bytes: uso.bytes, porcentaje: uso.porcentaje }]
      .concat(await leerUsoEspacios(leerEspacios()));
    uso.alerta = uso.alerta || uso.espacios.some((e) => e.alerta);
    escribir(path.join(SALIDA, 'uso.json'), JSON.stringify(uso, null, 2));
    escribirIndice(activas, uso, remotos, datosResenas);
  }
  if (errores) process.exitCode = 1;
}

// Borra carpetas de tiendas que ya no pertenecen a este espacio (movidas o eliminadas).
function limpiarTiendasAjenas(propias) {
  const slugs = new Set(propias.map((t) => t.slug));
  for (const entrada of fs.readdirSync(SALIDA, { withFileTypes: true })) {
    if (entrada.name === resenas.CARPETA) continue; // feeds de reseñas (los administra resenas.js)
    if (entrada.isDirectory() && /^[a-z0-9-]+$/.test(entrada.name) && !slugs.has(entrada.name)) {
      fs.rmSync(path.join(SALIDA, entrada.name), { recursive: true, force: true });
      console.log(`[${entrada.name}] carpeta retirada de este espacio`);
    }
  }
}

function leerEspacios() {
  const config = leerJson(path.join(RAIZ, 'espacios.json'));
  return (config && config.espacios) || [];
}

async function leerJsonRemoto(url) {
  try {
    const r = await fetch(`${url}?t=${Date.now()}`, { headers: { Accept: 'application/json' } });
    return r.ok ? await r.json() : null;
  } catch (_) {
    return null;
  }
}

async function leerEstadosRemotos(tiendas) {
  const estados = {};
  await Promise.all(tiendas.map(async (t) => {
    estados[t.slug] = await leerJsonRemoto(`${baseEspacio(espacioDe(t))}/${t.slug}/estado.json`);
  }));
  return estados;
}

async function leerUsoEspacios(numeros) {
  return Promise.all(numeros.map(async (n) => {
    const uso = await leerJsonRemoto(`${baseEspacio(n)}/uso.json`);
    return { numero: n, bytes: (uso && uso.bytes) || 0, porcentaje: (uso && uso.porcentaje) || 0, alerta: Boolean(uso && uso.alerta) };
  }));
}

// ---------- Espacio de GitHub Pages ----------

const LIMITE_SITIO = 1024 ** 3; // 1 GB por sitio de GitHub Pages
const LIMITE_ARCHIVO = 100 * 1024 ** 2; // 100 MB por archivo en git
const ALERTA = 0.8;

// Mide lo publicado y lo guarda en uso.json; el workflow lo usa para avisar por correo.
function medirEspacio(espacio) {
  let bytes = 0;
  let mayor = { archivo: '', bytes: 0 };
  const recorrer = (dir) => {
    for (const entrada of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entrada.name === '.git') continue;
      const ruta = path.join(dir, entrada.name);
      if (entrada.isDirectory()) { recorrer(ruta); continue; }
      const tamano = fs.statSync(ruta).size;
      bytes += tamano;
      if (tamano > mayor.bytes) mayor = { archivo: path.relative(SALIDA, ruta).replace(/\\/g, '/'), bytes: tamano };
    }
  };
  recorrer(SALIDA);
  const uso = {
    espacio, bytes, limite: LIMITE_SITIO, porcentaje: Math.round((bytes / LIMITE_SITIO) * 1000) / 10,
    archivo_mayor: mayor.archivo, archivo_mayor_bytes: mayor.bytes, limite_archivo: LIMITE_ARCHIVO,
    alerta: bytes >= LIMITE_SITIO * ALERTA || mayor.bytes >= LIMITE_ARCHIVO * 0.9,
  };
  escribir(path.join(SALIDA, 'uso.json'), JSON.stringify(uso, null, 2));
  console.log(`Espacio: ${(bytes / 1024 ** 2).toFixed(1)} MB de 1024 MB (${uso.porcentaje} %) · ` +
    `archivo mayor: ${mayor.archivo} (${(mayor.bytes / 1024 ** 2).toFixed(1)} MB)`);
  return uso;
}

// ---------- Página principal ----------

const FEEDS_INDICE = [
  ['meta', 'Meta', 'meta.csv'], ['tiktok', 'TikTok', 'tiktok.csv'],
  ['pinterest', 'Pinterest', 'pinterest.csv'], ['google', 'Google Merchant Center', 'google.xml'],
];

// El cron corre en el minuto 7 de cada hora; las tiendas diarias pueden correr desde las 23,5 h.
// Las tiendas "cada hora" esperan 50 minutos y la tarea corre en los minutos 7, 27 y 47 (en los
// espacios de tiendas grandes, en los 17, 37 y 57): la próxima es el primero de esos horarios después de la espera.
function proximaActualizacion(estado) {
  const horas = estado.frecuencia_horas || 1;
  const desde = Date.parse(estado.actualizado) + (horas > 1 ? horas * 3600e3 - 30 * 60e3 : 50 * 60e3);
  const minutos = horas > 1 ? [7, 17, 27, 37, 47, 57] : [7, 27, 47];
  const hora = new Date(desde);
  hora.setUTCMinutes(0, 0, 0);
  for (let h = 0; h < 3; h++) {
    for (const m of minutos.slice().sort((a, b) => a - b)) {
      const opcion = hora.getTime() + h * 3600e3 + m * 60e3;
      if (opcion >= desde) return new Date(opcion).toISOString();
    }
  }
  return new Date(desde).toISOString();
}

function textoCambios(c) {
  if (!c) return '—';
  if (c.primera_vez) return 'Primera publicación';
  const partes = [];
  if (c.modificados) partes.push(`${c.modificados} modificados`);
  if (c.nuevos) partes.push(`${c.nuevos} nuevos`);
  if (c.eliminados) partes.push(`${c.eliminados} retirados (agotados o despublicados)`);
  return partes.length ? partes.join(', ') : 'Sin cambios';
}

const TIPOS_EXCLUSION = { categoria: 'Categoría', coleccion: 'Colección', marca: 'Marca', sku: 'SKU', producto: 'Producto' };
const NOMBRES_FEED = { meta: 'Meta', tiktok: 'TikTok', pinterest: 'Pinterest', google: 'Google' };

function bloqueExclusiones(t, estado, repo, html, numero) {
  const reglas = t.exclusiones || [];
  const formulario = `https://github.com/${repo}/issues/new?template=excluir-productos.yml&tienda=${encodeURIComponent(t.slug)}`;
  const pendiente = estado && estado.config !== huellaConfig(t);
  const destino = (r) => (r.feeds && r.feeds.length ? r.feeds.map((f) => NOMBRES_FEED[f] || f).join(', ') : 'Todos los feeds');
  // SKUs y productos se agrupan (pueden ser miles); el resto se lista una por una.
  const grupos = new Map();
  const filas = [];
  for (const r of reglas) {
    if (r.tipo === 'sku' || r.tipo === 'producto') {
      const k = `${r.tipo}|${destino(r)}`;
      if (!grupos.has(k)) grupos.set(k, { tipo: r.tipo, destino: destino(r), valores: [] });
      grupos.get(k).valores.push(r.valor);
    } else {
      filas.push(`<li><span class="chip">${TIPOS_EXCLUSION[r.tipo] || html(r.tipo)}</span>` +
        `<span class="valor">${html(r.valor)}</span><small>${destino(r)}</small></li>`);
    }
  }
  for (const g of grupos.values()) {
    const vista = g.valores.slice(0, 40).map(html).join(', ') + (g.valores.length > 40 ? ` y ${numero(g.valores.length - 40)} más` : '');
    filas.push(`<li><span class="chip">${TIPOS_EXCLUSION[g.tipo]}</span><span class="valor">${numero(g.valores.length)} ` +
      `${g.tipo === 'sku' ? 'SKUs' : 'productos'}</span><small>${g.destino}</small>` +
      `<details class="ids"><summary>ver</summary><span>${vista}</span></details></li>`);
  }
  const lista = reglas.length
    ? `<ul class="reglas">${filas.join('')}</ul>`
    : '<p class="sutil">Sin exclusiones: se envían todos los productos con stock.</p>';
  return `<div class="exclusiones">
  <div class="excl-cabecera"><strong>Exclusiones${reglas.length ? ` (${reglas.length})` : ''}</strong>
  <a class="enlace solo-admin" href="${formulario}" target="_blank" rel="noopener">+ Excluir o volver a incluir</a></div>
  ${pendiente ? '<p class="sutil">⏳ Hay cambios en las exclusiones que se aplican en la próxima actualización.</p>' : ''}
  ${lista}
</div>`;
}

// Etiqueta de la plataforma de la tienda (VTEX por defecto).
function etiquetaPlataforma(t, mini) {
  const shopify = t.plataforma === 'shopify';
  return `<span class="chip ${shopify ? 'shopify' : 'vtex'}${mini ? ' mini' : ''}">${shopify ? 'Shopify' : 'VTEX'}</span>`;
}

function escribirIndice(tiendas, uso, remotos, datosResenas = { tiendas: [], estados: {} }) {
  const repo = `${DUENO}/${REPO_PRINCIPAL}`;
  const html = (v) => String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const fecha = (iso) => `<time datetime="${html(iso)}">${html(iso)}</time>`;
  const numero = (n) => Number(n || 0).toLocaleString('es-CO');
  const estados = tiendas.map((t) => (espacioDe(t)
    ? remotos[t.slug] : leerJson(path.join(SALIDA, t.slug, 'estado.json'))));
  const capacidad = uso.espacios.length * LIMITE_SITIO;
  const usado = uso.espacios.reduce((s, e) => s + e.bytes, 0);
  const masLleno = uso.espacios.reduce((a, e) => (e.porcentaje > a.porcentaje ? e : a), uso.espacios[0]);
  const totalPublicados = estados.reduce((s, e) => s + ((e && e.skus) || 0), 0);
  const ultima = estados.map((e) => e && e.actualizado).filter(Boolean).sort().pop();

  const tarjetas = tiendas.map((t, indice) => {
    const estado = estados[indice];
    const base = baseEspacio(espacioDe(t));
    const feeds = t.feeds || FEEDS_INDICE.map((f) => f[0]);
    const excluidos = (estado && estado.excluidos) || {};
    const filas = FEEDS_INDICE.filter(([id]) => feeds.includes(id)).map(([id, nombre, archivo]) => {
      const url = `${base}/${t.slug}/${archivo}`;
      const fuera = excluidos[id] ? `<small class="fuera">−${numero(excluidos[id])}</small>` : '';
      return `<div class="feed"><span class="plataforma"><i class="marca marca-${id}">${nombre[0]}</i>${nombre}${fuera}</span>` +
        `<input readonly value="${html(url)}" aria-label="Enlace ${nombre}">` +
        `<button type="button" class="copiar" data-copiar="${html(url)}">Copiar</button></div>`;
    }).join('');
    const historial = (estado && estado.historial) || [];
    const frecuencia = estado && estado.frecuencia_horas > 1 ? 'Diaria' : 'Cada hora';
    const cuerpo = estado ? `
<div class="metricas">
  <div class="metrica"><span>Última actualización</span><strong>${fecha(estado.actualizado)}</strong></div>
  <div class="metrica"><span>Próxima (aprox.)</span><strong data-proxima="${html(proximaActualizacion(estado))}">${fecha(proximaActualizacion(estado))}</strong></div>
  <div class="metrica"><span>Cambios en el feed</span><strong>${textoCambios(estado.cambios)}</strong></div>
  <div class="metrica"><span>Encontrados en ${t.plataforma === 'shopify' ? 'Shopify' : 'VTEX'}</span><strong>${numero(estado.skus_encontrados)} <small>SKUs · ${numero(estado.productos)} productos</small></strong></div>
  <div class="metrica destacada"><span>Publicados con stock</span><strong>${numero(estado.skus)}</strong></div>
  <div class="metrica"><span>Agotados · no se envían</span><strong>${numero(estado.agotados)}</strong></div>
</div>
${estado.productos_sin_precio ? `<p class="aviso">${numero(estado.productos_sin_precio)} productos agotados aparecen en VTEX con precio 0 (en la tienda se ven como «No disponible»). Están incluidos en los agotados y en la lista descargable.</p>` : ''}
${estado.incompletos ? `<p class="aviso">${numero(estado.incompletos)} SKUs con stock no se envían porque les falta imagen o precio en VTEX.</p>` : ''}
${estado.link_roto ? `<details class="aviso"><summary>${numero(estado.link_roto)} SKUs no se envían porque su página no existe en la tienda (error 404). Corrígelo en VTEX.</summary>` +
  `<p>En VTEX → Catálogo → Productos, abre cada producto y quita los espacios del campo <b>Texto del link</b>:</p><ul>` +
  (estado.links_rotos || []).map((l) => `<li>ID ${html(l.producto)} · ${html(l.nombre)} · <code>${html(l.texto_link)}</code></li>`).join('') +
  '</ul></details>' : ''}
${impuestoMixto(estado.fuente_precio) ? `<p class="aviso">${numero(estado.fuente_precio.base)} SKUs llegan sin impuesto mientras el resto sí lo trae: revisa que su precio coincida con la tienda.</p>` : ''}
<div class="feeds">${filas}</div>
${bloqueExclusiones(t, estado, repo, html, numero)}
<div class="pie-tarjeta">
${historial.length ? `<details><summary>Historial de actualizaciones (${historial.length})</summary><div class="tabla"><table>
<thead><tr><th>Fecha</th><th>Encontrados</th><th>Publicados</th><th>Agotados</th><th>Cambios</th></tr></thead><tbody>
${historial.map((h) => `<tr><td>${fecha(h.fecha)}</td><td>${h.skus_encontrados == null ? '—' : numero(h.skus_encontrados)}</td>` +
  `<td>${numero(h.skus)}</td><td>${h.agotados == null ? '—' : numero(h.agotados)}</td><td>${textoCambios(h)}</td></tr>`).join('\n')}
</tbody></table></div></details>` : '<span></span>'}
<span>${estado.agotados && estado.lista_agotados ? `<a class="tecnico" href="${base}/${t.slug}/agotados.csv" download>Descargar agotados (${numero(estado.agotados)})</a> · ` : ''}<a class="tecnico" href="${base}/${t.slug}/estado.json" target="_blank">Estado técnico</a></span>
</div>`
      : `<p class="generando"><span class="punto"></span>Generando los feeds por primera vez. En catálogos grandes puede tardar varios minutos; los enlaces funcionarán cuando aparezca la fecha de actualización.</p>
<div class="feeds">${filas}</div>`;
    return `<section class="tienda" id="tienda-${html(t.slug)}" data-slug="${html(t.slug)}"${estado ? '' : ` data-pendiente="${html(`${base}/${t.slug}/estado.json`)}"`}>
<header class="cabecera">
  <div><h2>${html(t.nombre)}</h2><a href="${html(t.dominio)}" target="_blank" rel="noopener">${html(t.dominio.replace(/^https?:\/\/(www\.)?/, ''))}</a></div>
  <div class="chips">${etiquetaPlataforma(t)}${estado ? `<span class="chip">${frecuencia}</span><span class="chip estado" data-estado="${html(proximaActualizacion(estado))}">Al día</span>` : '<span class="chip gris">Generando</span>'}</div>
</header>${cuerpo}
</section>`;
  }).join('\n');

  // Lista lateral ordenada alfabéticamente; cada elemento abre el detalle de su tienda.
  const lista = tiendas.map((t, indice) => ({ t, estado: estados[indice] }))
    .sort((a, b) => a.t.nombre.localeCompare(b.t.nombre, 'es'))
    .map(({ t, estado }) => `<button type="button" class="item" data-abrir="${html(t.slug)}" data-buscar="${html(`${t.nombre} ${t.dominio} ${t.account} ${t.plataforma || 'vtex'}`.toLowerCase())}">
  <span class="luz${estado ? '' : ' gris'}"${estado ? ` data-estado="${html(proximaActualizacion(estado))}"` : ''}></span>
  <span class="item-texto"><strong>${html(t.nombre)} ${etiquetaPlataforma(t, true)}</strong><small>${estado ? `${numero(estado.skus)} SKUs · ${estado.frecuencia_horas > 1 ? 'Diaria' : 'Cada hora'}` : 'Generando…'}</small></span>
</button>`).join('\n');

  escribir(path.join(SALIDA, 'index.html'), protegerPagina(`<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Feeds de catálogo · Experimentality</title>
<link rel="icon" href="https://www.experimentality.co/icon.svg">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
:root {
  --fondo:#f8f8f8; --tarjeta:#fff; --texto:#0a0a0a; --suave:#717171; --borde:#e5e5e5;
  --verde:#73d15b; --celeste:#0bbef0; --verde-texto:#2f8a1c; --verde-suave:#eef9ea;
  --degradado:linear-gradient(90deg, var(--verde) 0%, var(--celeste) 100%);
  --aviso:#9a6700; --aviso-fondo:#fff8e6; --error:#e40014; --error-fondo:#fdecee; --radio:10px;
}
* { box-sizing:border-box; }
body { margin:0; background:var(--fondo); color:var(--texto); font:15px/1.55 Poppins, ui-sans-serif, system-ui, sans-serif; }
a { color:inherit; }
.barra { background:rgba(255,255,255,.85); backdrop-filter:blur(8px); border-bottom:1px solid var(--borde); position:sticky; top:0; z-index:5; }
.barra-in { max-width:1040px; margin:0 auto; padding:14px 16px; display:flex; align-items:center; justify-content:space-between; gap:12px; }
.logo { display:flex; align-items:center; gap:12px; text-decoration:none; }
.logo img { height:30px; display:block; }
.logo span { font-size:13px; color:var(--suave); border-left:1px solid var(--borde); padding-left:12px; }
.boton { background:var(--degradado); color:#fff; text-decoration:none; font-weight:600; font-size:14px; padding:10px 18px; border-radius:8px; white-space:nowrap; box-shadow:0 6px 18px rgba(11,190,240,.22); transition:transform .15s, box-shadow .15s; }
.boton:hover { transform:translateY(-1px); box-shadow:0 10px 24px rgba(11,190,240,.3); }
main { max-width:1040px; margin:0 auto; padding:40px 16px 72px; }
.hero { text-align:center; margin-bottom:36px; }
.pildora { display:inline-flex; align-items:center; gap:8px; background:var(--verde-suave); border:1px solid #cdeec3; color:#2b4d22; font-size:13px; padding:6px 14px; border-radius:999px; }
.pildora::before { content:""; width:8px; height:8px; border-radius:50%; background:var(--verde); }
h1 { font-size:clamp(28px, 4.6vw, 44px); line-height:1.15; font-weight:700; margin:18px 0 10px; letter-spacing:-.01em; }
.resaltado { background:var(--degradado); -webkit-background-clip:text; background-clip:text; color:transparent; text-decoration:underline; text-decoration-color:var(--verde); text-underline-offset:6px; text-decoration-thickness:3px; }
.hero p { color:var(--suave); max-width:640px; margin:0 auto; }
.resumen-global { display:grid; grid-template-columns:repeat(4, 1fr); gap:12px; margin:0 0 28px; }
.resumen-global small { font-size:12px; font-weight:400; color:var(--suave); }
.barra-uso { height:6px; border-radius:999px; background:#eee; margin-top:8px; overflow:hidden; }
.barra-uso i { display:block; height:100%; border-radius:999px; background:var(--degradado); }
.uso.lleno .barra-uso i { background:linear-gradient(90deg, #f5a623, var(--error)); }
.resumen-global div { background:var(--tarjeta); border:1px solid var(--borde); border-radius:var(--radio); padding:14px 16px; }
.resumen-global span { display:block; font-size:12px; color:var(--suave); }
.resumen-global strong { font-size:22px; font-weight:700; }
.tienda { background:var(--tarjeta); border:1px solid var(--borde); border-radius:var(--radio); padding:22px; margin-bottom:18px; box-shadow:0 1px 2px rgba(0,0,0,.03); }
.cabecera { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:flex-start; gap:10px; }
h2 { margin:0; font-size:20px; font-weight:600; }
.cabecera a { font-size:13px; color:var(--suave); text-decoration:none; }
.cabecera a:hover { color:var(--texto); text-decoration:underline; }
.chips { display:flex; gap:6px; flex-wrap:wrap; }
.chip { font-size:12px; font-weight:500; padding:4px 10px; border-radius:999px; background:#f1f5f9; color:#334155; }
.chip.estado { background:var(--verde-suave); color:var(--verde-texto); }
.chip.atrasada { background:var(--error-fondo); color:var(--error); }
.chip.gris { background:#f1f1f1; color:var(--suave); }
.chip.vtex { background:#fde8ef; color:#c4124d; }
.chip.shopify { background:#e9f5e1; color:#3d7a1f; }
.chip.mini { font-size:10px; padding:1px 7px; vertical-align:middle; font-weight:600; }
.metricas { display:grid; grid-template-columns:repeat(3, 1fr); gap:10px; margin:18px 0 6px; }
.metrica { border:1px solid var(--borde); border-radius:8px; padding:10px 12px; min-width:0; }
.metrica span { display:block; font-size:12px; color:var(--suave); }
.metrica strong { display:block; font-size:15px; font-weight:600; }
.metrica small { font-size:12px; font-weight:400; color:var(--suave); }
.metrica.destacada { border-color:#cdeec3; background:var(--verde-suave); }
.metrica.destacada strong { color:var(--verde-texto); font-size:18px; }
.metrica strong.atrasada { color:var(--error); }
.aviso { background:var(--aviso-fondo); color:var(--aviso); font-size:13px; border-radius:8px; padding:8px 12px; margin:10px 0 0; }
.generando { display:flex; gap:10px; align-items:flex-start; color:var(--suave); font-size:14px; margin:16px 0 4px; }
.punto { flex:none; width:10px; height:10px; margin-top:6px; border-radius:50%; background:var(--celeste); animation:pulso 1.2s ease-in-out infinite; }
@keyframes pulso { 50% { opacity:.3; } }
.feeds { margin-top:14px; border-top:1px solid var(--borde); padding-top:6px; }
.feed { display:grid; grid-template-columns:220px 1fr auto; gap:10px; align-items:center; padding:7px 0; }
.plataforma { display:flex; align-items:center; gap:10px; font-weight:500; font-size:14px; }
.marca { font-style:normal; width:26px; height:26px; border-radius:7px; display:grid; place-items:center; color:#fff; font-size:13px; font-weight:700; }
.marca-meta { background:#0866ff; } .marca-tiktok { background:#111; } .marca-pinterest { background:#e60023; } .marca-google { background:#34a853; }
input { width:100%; min-width:0; font:13px ui-monospace, "Cascadia Code", Consolas, monospace; color:#334155; padding:8px 10px; border:1px solid var(--borde); border-radius:8px; background:#fafafa; }
.copiar { font:inherit; font-size:13px; font-weight:500; padding:8px 14px; border-radius:8px; border:1px solid var(--borde); background:#fff; color:var(--texto); cursor:pointer; transition:border-color .15s, color .15s; }
.copiar:hover { border-color:var(--verde); }
.copiar.ok { background:var(--verde-suave); border-color:var(--verde); color:var(--verde-texto); }
.fuera { font-size:11px; font-weight:600; color:var(--aviso); background:var(--aviso-fondo); border-radius:999px; padding:1px 7px; }
.exclusiones { margin-top:12px; border:1px dashed var(--borde); border-radius:8px; padding:10px 12px; font-size:13px; }
.excl-cabecera { display:flex; justify-content:space-between; align-items:center; gap:10px; }
.enlace { color:#0a7fa3; font-weight:500; text-decoration:none; white-space:nowrap; }
.enlace:hover { text-decoration:underline; }
.sutil { color:var(--suave); margin:6px 0 0; }
.reglas { list-style:none; margin:8px 0 0; padding:0; display:flex; flex-direction:column; gap:6px; }
.reglas li { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
.reglas .valor { font-weight:500; }
.reglas small { color:var(--suave); }
.ids { flex-basis:100%; }
.ids summary { font-size:12px; }
.ids span { display:block; margin-top:4px; font:12px ui-monospace, Consolas, monospace; color:var(--suave); word-break:break-all; }
.pie-tarjeta { display:flex; justify-content:space-between; align-items:flex-start; gap:12px; margin-top:10px; font-size:13px; }
.tecnico { color:var(--suave); white-space:nowrap; }
details { flex:1; min-width:0; }
summary { cursor:pointer; font-weight:500; color:#0a7fa3; }
.tabla { overflow-x:auto; }
table { width:100%; border-collapse:collapse; margin-top:10px; }
th, td { text-align:left; padding:7px 10px; border-bottom:1px solid var(--borde); white-space:nowrap; }
th { font-size:12px; color:var(--suave); font-weight:500; }
.vacio { text-align:center; color:var(--suave); padding:40px 0; }
.espacio { display:grid; grid-template-columns:280px minmax(0, 1fr); gap:18px; align-items:start; }
.lateral { background:var(--tarjeta); border:1px solid var(--borde); border-radius:var(--radio); padding:14px; position:sticky; top:78px; max-height:calc(100vh - 96px); display:flex; flex-direction:column; }
.lateral-cabecera { display:flex; justify-content:space-between; align-items:center; padding:2px 4px 10px; }
.lateral-cabecera span { font-size:12px; color:var(--suave); background:#f1f1f1; border-radius:999px; padding:2px 9px; }
.buscar { font:inherit; font-size:14px; margin-bottom:8px; background:#fafafa; }
.buscar:focus { outline:none; border-color:var(--verde); box-shadow:0 0 0 3px var(--verde-suave); }
.lista { overflow-y:auto; display:flex; flex-direction:column; gap:2px; margin:0 -4px; padding:0 4px; }
.item { display:flex; align-items:center; gap:10px; width:100%; text-align:left; font:inherit; background:none; border:1px solid transparent; border-radius:8px; padding:9px 10px; cursor:pointer; color:var(--texto); }
.item:hover { background:#f6f6f6; }
.item[hidden] { display:none; }
.item.activo { background:var(--verde-suave); border-color:#cdeec3; }
.item-texto { min-width:0; display:flex; flex-direction:column; }
.item-texto strong { font-size:14px; font-weight:500; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.item-texto small { font-size:12px; color:var(--suave); }
.luz { flex:none; width:9px; height:9px; border-radius:50%; background:var(--verde); box-shadow:0 0 0 3px var(--verde-suave); }
.luz.atrasada { background:var(--error); box-shadow:0 0 0 3px var(--error-fondo); }
.luz.gris { background:#c4c4c4; box-shadow:0 0 0 3px #f1f1f1; }
.sin-resultados { font-size:13px; color:var(--suave); margin:8px 4px; }
.detalle .tienda { margin-bottom:0; }
.detalle .tienda[hidden] { display:none; }
.pestanas { display:flex; gap:4px; justify-content:center; margin:-12px auto 28px; background:#efefef; border-radius:999px; padding:4px; width:max-content; max-width:100%; }
.pestanas button { font:inherit; font-size:14px; font-weight:500; border:0; background:none; color:var(--suave); padding:8px 18px; border-radius:999px; cursor:pointer; }
.pestanas button[aria-selected="true"] { background:#fff; color:var(--texto); box-shadow:0 1px 3px rgba(0,0,0,.08); }
.vista[hidden] { display:none; }
.estrellas { display:flex; flex-direction:column; gap:4px; margin:14px 0 4px; max-width:420px; font-size:13px; }
.estrellas div { display:grid; grid-template-columns:36px 1fr 40px; gap:8px; align-items:center; }
.estrellas i { height:8px; background:#eee; border-radius:999px; overflow:hidden; }
.estrellas b { display:block; height:100%; background:#f5b301; border-radius:999px; }
.estrellas small { color:var(--suave); }
.pasos { margin-top:12px; font-size:13px; }
.ver-resenas { margin-top:14px; font-size:13px; }
.espacio > *, .tienda { min-width:0; }
.ver-cabecera { display:flex; gap:10px; align-items:center; margin-top:10px; }
.ver-cabecera input { font:inherit; font-size:13px; background:#fafafa; }
.tabla-resenas td { vertical-align:top; }
.tabla-resenas td.texto { white-space:normal; min-width:220px; max-width:360px; }
.tabla-resenas td small { display:block; color:var(--suave); font-size:12px; margin-top:2px; }
.tabla-resenas td.nota { color:#f5b301; letter-spacing:1px; }
.tabla-resenas tr[hidden] { display:none; }
.pasos ol { margin:8px 0 0; padding-left:20px; }
.pasos li { margin-bottom:4px; }
footer { text-align:center; color:var(--suave); font-size:13px; padding:0 16px 40px; }
footer a { color:var(--suave); }
/* Los controles de administración solo se muestran en navegadores activados con ?admin=expe */
.solo-admin { display:none !important; }
body.admin .enlace.solo-admin, body.admin span.solo-admin { display:inline !important; }
body.admin .boton.solo-admin { display:inline-block !important; }
@media (max-width:860px) { .espacio { grid-template-columns:1fr; } .lateral { position:static; max-height:none; } .lista { max-height:260px; } }
@media (max-width:760px) { .metricas, .resumen-global { grid-template-columns:1fr 1fr; } .feed { grid-template-columns:1fr auto; } .plataforma { grid-column:1 / -1; } .logo span { display:none; } }
</style>
</head>
<body>
<div class="barra"><div class="barra-in">
  <a class="logo" href="https://www.experimentality.co/es" target="_blank" rel="noopener"><img src="https://www.experimentality.co/logo-light.svg" alt="Experimentality"><span>Feeds de catálogo</span></a>
  <a class="boton solo-admin" id="agregar" href="https://github.com/${repo}/issues/new?template=nueva-tienda.yml" data-feeds="https://github.com/${repo}/issues/new?template=nueva-tienda.yml" data-resenas="https://github.com/${repo}/issues/new?template=nueva-resena.yml" target="_blank" rel="noopener">+ Agregar tienda</a>
</div></div>
<main>
<nav class="pestanas" role="tablist">
  <button type="button" role="tab" data-pestana="feeds">Feeds de catálogo</button>
  <button type="button" role="tab" data-pestana="resenas">Reseñas Merchant Center</button>
</nav>
<div class="vista" data-vista="resenas" hidden>
<section class="hero">
  <span class="pildora">Google Merchant Center · Calificaciones de productos</span>
  <h1>Reseñas que se <span class="resaltado">actualizan</span> solas</h1>
  <p>Las reseñas aprobadas en VTEX se convierten en el feed XML de Google (esquema 2.4). Copia el enlace y regístralo una vez en Merchant Center como fuente programada.</p>
</section>
${resenas.vistaResenas(datosResenas, { baseUrl: baseEspacio(0), repo, html, numero, fecha, salida: SALIDA, leerJson })}
</div>
<div class="vista" data-vista="feeds">
<section class="hero">
  <span class="pildora">Meta · TikTok · Pinterest · Google Merchant Center</span>
  <h1>Feeds de catálogo que se <span class="resaltado">actualizan</span> solos</h1>
  <p>Copia el enlace de cada plataforma y pégalo como feed programado. Menos de 2.500 productos: cada hora. Desde 2.500: una vez al día.</p>
</section>
<div class="resumen-global">
  <div><span>Tiendas</span><strong>${numero(tiendas.length)}</strong></div>
  <div><span>SKUs publicados</span><strong>${numero(totalPublicados)}</strong></div>
  <div><span>Última actualización</span><strong style="font-size:16px">${ultima ? fecha(ultima) : '—'}</strong></div>
  <div class="uso${uso.alerta ? ' lleno' : ''}" title="${html(uso.espacios.map((e) => `${e.numero ? `Espacio ${e.numero}` : 'Principal'}: ${e.porcentaje} %`).join(' · '))}">
    <span>Espacio usado</span><strong style="font-size:16px">${numero(Math.round(usado / 1024 ** 2))} MB <small>de ${numero(capacidad / 1024 ** 3)} GB</small></strong>
    <div class="barra-uso"><i style="width:${Math.min(100, (usado / capacidad) * 100).toFixed(1)}%"></i></div>
  </div>
</div>
${uso.alerta ? `<p class="aviso" style="margin:-14px 0 24px">Un espacio está por llenarse (${masLleno.numero ? `espacio ${masLleno.numero}` : 'principal'}: ${masLleno.porcentaje} %). Hay que agregar un espacio nuevo para las próximas tiendas grandes.</p>` : ''}
${tiendas.length ? `<div class="espacio">
<aside class="lateral">
  <div class="lateral-cabecera"><strong>Tiendas</strong><span>${numero(tiendas.length)}</span></div>
  <input type="search" class="buscar" placeholder="Buscar tienda…" aria-label="Buscar tienda">
  <nav class="lista">${lista}</nav>
  <p class="sin-resultados" hidden>No hay tiendas con ese nombre.</p>
</aside>
<div class="detalle">${tarjetas}</div>
</div>` : '<p class="vacio">Aún no hay tiendas. Pulsa “Agregar tienda”.</p>'}
</div>
</main>
<footer>
  <span class="solo-admin"><a href="https://github.com/${repo}/actions" target="_blank" rel="noopener">Ver ejecuciones</a> ·
  <a href="https://github.com/${repo}/edit/main/tiendas.json" target="_blank" rel="noopener">Editar tiendas</a> ·</span>
  Hecho por <a href="https://www.experimentality.co/es" target="_blank" rel="noopener">Experimentality</a>
</footer>
<script>
document.querySelectorAll('time').forEach(function (t) {
  var d = new Date(t.getAttribute('datetime'));
  if (!isNaN(d)) t.textContent = d.toLocaleString('es-CO', { dateStyle: 'medium', timeStyle: 'short' });
});
// Si la próxima actualización ya debió ocurrir hace más de 2 horas, se marca como atrasada.
// Modo administrador: se activa con ?admin=expe y se desactiva con ?admin=salir; lo recuerda el navegador.
(function () {
  var p = new URLSearchParams(location.search).get('admin');
  try {
    if (p === 'expe') localStorage.setItem('feeds-admin', '1');
    if (p === 'salir') localStorage.removeItem('feeds-admin');
    if (localStorage.getItem('feeds-admin') === '1') document.body.classList.add('admin');
  } catch (e) {}
  if (p) history.replaceState(null, '', location.pathname + location.hash);
})();
var atrasada = function (iso) { return Date.now() - new Date(iso).getTime() > 2 * 3600e3; };
document.querySelectorAll('[data-proxima]').forEach(function (el) {
  if (atrasada(el.getAttribute('data-proxima'))) { el.classList.add('atrasada'); el.insertAdjacentText('beforeend', ' · atrasada'); }
});
document.querySelectorAll('[data-estado]').forEach(function (el) {
  if (!atrasada(el.getAttribute('data-estado'))) return;
  el.classList.add('atrasada');
  if (el.classList.contains('chip')) el.textContent = 'Atrasada';
});

// Lista lateral: muestra una tienda a la vez y recuerda la última elegida.
var tarjetas = document.querySelectorAll('[data-vista="feeds"] .detalle .tienda');
var items = document.querySelectorAll('[data-vista="feeds"] [data-abrir]');
function abrir(slug, desplazar) {
  var existe = document.getElementById('tienda-' + slug);
  if (!existe) slug = items.length ? items[0].getAttribute('data-abrir') : '';
  tarjetas.forEach(function (t) { t.hidden = t.getAttribute('data-slug') !== slug; });
  items.forEach(function (i) { i.classList.toggle('activo', i.getAttribute('data-abrir') === slug); });
  try { localStorage.setItem('feeds-tienda', slug); } catch (e) {}
  if (location.hash !== '#' + slug) history.replaceState(null, '', '#' + slug);
  if (desplazar && window.innerWidth <= 860) document.querySelector('[data-vista="feeds"] .detalle').scrollIntoView({ behavior: 'smooth' });
}
items.forEach(function (i) { i.addEventListener('click', function () { abrir(i.getAttribute('data-abrir'), true); }); });
var guardada = ''; try { guardada = localStorage.getItem('feeds-tienda') || ''; } catch (e) {}
if (!/^#resenas/.test(location.hash)) abrir(decodeURIComponent(location.hash.slice(1)) || guardada, false);
// Tiendas que aún no tenían feeds al armar esta página (p. ej. recién agregadas a un espacio):
// se consulta su estado directamente cada minuto, para mostrarlas listas sin esperar al próximo armado.
function revisarPendientes() {
  var pendientes = document.querySelectorAll('[data-pendiente]');
  pendientes.forEach(function (sec) {
    fetch(sec.getAttribute('data-pendiente') + '?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (e) {
        if (!e || !e.actualizado) return;
        sec.removeAttribute('data-pendiente');
        var slug = sec.getAttribute('data-slug');
        var skus = Number(e.skus || 0).toLocaleString('es-CO');
        var frec = e.frecuencia_horas > 1 ? 'Diaria' : 'Cada hora';
        var cuando = new Date(e.actualizado).toLocaleString('es-CO', { dateStyle: 'medium', timeStyle: 'short' });
        var p = sec.querySelector('.generando');
        if (p) { p.className = 'aviso'; p.textContent = 'Feeds listos: ' + skus + ' SKUs publicados (' + cuando + '). Los enlaces ya funcionan; el detalle completo aparecerá en la próxima actualización de esta página.'; }
        var chip = sec.querySelector('.chip.gris');
        if (chip) { chip.classList.remove('gris'); chip.textContent = frec; }
        var item = document.querySelector('[data-abrir="' + slug + '"]');
        if (item) {
          var luz = item.querySelector('.luz'); if (luz) luz.classList.remove('gris');
          var small = item.querySelector('.item-texto small'); if (small) small.textContent = skus + ' SKUs · ' + frec;
        }
      })
      .catch(function () {});
  });
  if (pendientes.length) setTimeout(revisarPendientes, 60000);
}
revisarPendientes();
// Pestañas: Feeds de catálogo y Reseñas Merchant Center. La de reseñas usa el hash #resenas/<tienda>.
var tarjetasR = document.querySelectorAll('[data-vista="resenas"] .detalle .tienda');
var itemsR = document.querySelectorAll('[data-vista="resenas"] [data-abrir]');
function abrirResena(slug, desplazar) {
  if (!document.getElementById('resena-' + slug)) slug = itemsR.length ? itemsR[0].getAttribute('data-abrir') : '';
  tarjetasR.forEach(function (t) { t.hidden = t.getAttribute('data-slug') !== slug; });
  itemsR.forEach(function (i) { i.classList.toggle('activo', i.getAttribute('data-abrir') === slug); });
  try { localStorage.setItem('feeds-resena', slug); } catch (e) {}
  var h = '#resenas' + (slug ? '/' + slug : '');
  if (location.hash !== h) history.replaceState(null, '', h);
  if (desplazar && window.innerWidth <= 860) document.querySelector('[data-vista="resenas"] .detalle').scrollIntoView({ behavior: 'smooth' });
}
itemsR.forEach(function (i) { i.addEventListener('click', function () { abrirResena(i.getAttribute('data-abrir'), true); }); });
function mostrarVista(vista) {
  document.querySelectorAll('.vista').forEach(function (v) { v.hidden = v.getAttribute('data-vista') !== vista; });
  document.querySelectorAll('[data-pestana]').forEach(function (b) { b.setAttribute('aria-selected', String(b.getAttribute('data-pestana') === vista)); });
  // El botón "+ Agregar tienda" abre el formulario de la pestaña activa.
  var agregar = document.getElementById('agregar');
  if (agregar) agregar.href = agregar.getAttribute(vista === 'resenas' ? 'data-resenas' : 'data-feeds');
}
function desdeHash() {
  var h = decodeURIComponent(location.hash.slice(1));
  if (/^resenas/.test(h)) {
    mostrarVista('resenas');
    var guardadaR = ''; try { guardadaR = localStorage.getItem('feeds-resena') || ''; } catch (e) {}
    abrirResena(h.split('/')[1] || guardadaR, false);
  } else {
    mostrarVista('feeds');
    if (h) abrir(h, false);
  }
}
document.querySelectorAll('[data-pestana]').forEach(function (b) {
  b.addEventListener('click', function () {
    if (b.getAttribute('data-pestana') === 'resenas') { location.hash = 'resenas'; return; }
    var g = ''; try { g = localStorage.getItem('feeds-tienda') || ''; } catch (e) {}
    mostrarVista('feeds'); abrir(g, false);
  });
});
desdeHash();
window.addEventListener('hashchange', desdeHash);
// Buscador de la tabla "Ver reseñas": por ID de la reseña (el que muestra Merchant Center), producto o texto.
document.querySelectorAll('.ver-resenas').forEach(function (bloque) {
  var campo = bloque.querySelector('.buscar-resena');
  var filasR = bloque.querySelectorAll('tbody tr');
  campo.addEventListener('input', function () {
    var q = campo.value.trim().toLowerCase(), n = 0;
    filasR.forEach(function (f) { var ok = f.getAttribute('data-buscar').indexOf(q) >= 0; f.hidden = !ok; if (ok) n++; });
    bloque.querySelector('.sin-coincidencias').hidden = n > 0;
  });
});

document.querySelectorAll('.vista').forEach(function (vista) {
  var buscar = vista.querySelector('.buscar');
  if (!buscar) return;
  var propios = vista.querySelectorAll('[data-abrir]');
  buscar.addEventListener('input', function () {
    var q = buscar.value.trim().toLowerCase(), visibles = 0;
    propios.forEach(function (i) { var ok = i.getAttribute('data-buscar').indexOf(q) >= 0; i.hidden = !ok; if (ok) visibles++; });
    vista.querySelector('.sin-resultados').hidden = visibles > 0;
  });
});
document.addEventListener('click', function (e) {
  var b = e.target.closest('[data-copiar]');
  if (!b) return;
  var listo = function () { b.textContent = 'Copiado'; b.classList.add('ok'); setTimeout(function () { b.textContent = 'Copiar'; b.classList.remove('ok'); }, 1500); };
  if (navigator.clipboard) navigator.clipboard.writeText(b.dataset.copiar).then(listo, function () { b.previousElementSibling.select(); });
  else { b.previousElementSibling.select(); document.execCommand('copy'); listo(); }
});
</script>
</body>
</html>
`));
}

// ---------- Contraseña de la app ----------
// La página se publica cifrada (AES-GCM, clave derivada con PBKDF2 de la contraseña CLAVE_APP, que se
// guarda como secreto del repositorio). Sin la contraseña no se ve ni cuántas tiendas hay. Los feeds
// no cambian: siguen siendo enlaces públicos para las plataformas.
const SAL_APP = 'vtex-feeds-experimentality-app';
const ITERACIONES_APP = 310000;

function protegerPagina(pagina) {
  const clave = process.env.CLAVE_APP || '';
  if (!clave) {
    // En GitHub nunca se publica la app sin cifrar; en este computador sí, para probarla.
    if (!process.env.GITHUB_ACTIONS) return pagina;
    return paginaBloqueo('', 'La app no tiene contraseña configurada (secreto CLAVE_APP).');
  }
  const llave = crypto.pbkdf2Sync(clave, SAL_APP, ITERACIONES_APP, 32, 'sha256');
  const iv = crypto.randomBytes(12);
  const cifrador = crypto.createCipheriv('aes-256-gcm', llave, iv);
  const datos = Buffer.concat([cifrador.update(pagina, 'utf8'), cifrador.final(), cifrador.getAuthTag()]);
  return paginaBloqueo(Buffer.concat([iv, datos]).toString('base64'), '');
}

function paginaBloqueo(cifrado, error) {
  // Recuperación: solo la cuenta de GitHub de feeds (cuyo correo recibe la recuperación de GitHub)
  // puede abrir estos enlaces y poner una contraseña nueva.
  const repo = `https://github.com/${DUENO}/${REPO_PRINCIPAL}`;
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Feeds de catálogo · Experimentality</title>
<link rel="icon" href="https://www.experimentality.co/icon.svg">
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600&display=swap" rel="stylesheet">
<style>
body { margin:0; min-height:100vh; display:grid; place-items:center; background:#f6f7f9; font-family:Poppins, system-ui, sans-serif; color:#111; padding:16px; box-sizing:border-box; }
form { background:#fff; border:1px solid #e5e7eb; border-radius:14px; padding:28px; width:100%; max-width:360px; box-shadow:0 8px 30px rgba(0,0,0,.05); }
h1 { font-size:18px; margin:0 0 6px; } p { font-size:13px; color:#6b7280; margin:0 0 18px; }
input { width:100%; box-sizing:border-box; padding:11px 12px; border:1px solid #d1d5db; border-radius:8px; font:inherit; font-size:14px; }
#acceso button { margin-top:12px; width:100%; padding:11px; border:0; border-radius:8px; font:inherit; font-weight:600; color:#fff; background:linear-gradient(90deg,#5bd16a,#0bbef0); cursor:pointer; }
.error { color:#c0262d; font-size:13px; min-height:18px; margin:10px 0 0; }
details { margin-top:6px; font-size:13px; color:#374151; }
summary { cursor:pointer; color:#0a8fb8; font-weight:500; list-style:none; }
summary::-webkit-details-marker { display:none; }
ol { padding-left:18px; margin:10px 0 0; } li { margin-bottom:8px; line-height:1.45; }
details a { color:#0a8fb8; }
</style>
</head>
<body>
<form id="acceso" hidden>
  <h1>Feeds de catálogo</h1>
  <p>Escribe la contraseña del equipo para entrar.</p>
  <input id="clave" type="password" autocomplete="current-password" aria-label="Contraseña" autofocus>
  <button type="submit">Entrar</button>
  <p class="error" id="error">${error}</p>
  <details>
    <summary>¿Olvidaste la contraseña?</summary>
    <ol>
      <li>Entra a <a href="https://github.com/login" target="_blank" rel="noopener">GitHub</a> con la cuenta de feeds. Si no recuerdas su clave, usa «Forgot password?»: GitHub envía la recuperación al correo de feeds.</li>
      <li>Escribe una contraseña nueva en <a href="${repo}/settings/secrets/actions/CLAVE_APP" target="_blank" rel="noopener">CLAVE_APP</a> y guarda con «Update secret».</li>
      <li>Abre <a href="${repo}/actions/workflows/feeds.yml" target="_blank" rel="noopener">Feeds VTEX</a>, toca «Run workflow» y luego el botón verde. En unos 2 minutos la app pide la contraseña nueva.</li>
    </ol>
  </details>
</form>
<script>
var CIFRADO = '${cifrado}';
var GUARDADA = 'feeds-llave';
function bytes(b64) { return Uint8Array.from(atob(b64), function (c) { return c.charCodeAt(0); }); }
function descifrar(llave) {
  var d = bytes(CIFRADO);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: d.slice(0, 12) }, llave, d.slice(12)).then(function (claro) {
    return new TextDecoder().decode(claro);
  });
}
function mostrar(html) { document.open(); document.write(html); document.close(); }
function derivar(clave) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(clave), 'PBKDF2', false, ['deriveKey']).then(function (base) {
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: new TextEncoder().encode('${SAL_APP}'), iterations: ${ITERACIONES_APP}, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, true, ['decrypt']);
  });
}
var form = document.getElementById('acceso'), err = document.getElementById('error');
// ?salir olvida la contraseña en este navegador.
if (/[?&]salir/.test(location.search)) { try { localStorage.removeItem(GUARDADA); } catch (e) {} history.replaceState(null, '', location.pathname + location.hash); }
var guardada = null; try { guardada = localStorage.getItem(GUARDADA); } catch (e) {}
(CIFRADO && guardada
  ? crypto.subtle.importKey('raw', bytes(guardada), 'AES-GCM', false, ['decrypt']).then(descifrar).then(mostrar)
  : Promise.reject()).catch(function () { form.hidden = false; document.getElementById('clave').focus(); });
form.addEventListener('submit', function (e) {
  e.preventDefault();
  if (!CIFRADO) return;
  err.textContent = 'Verificando…';
  derivar(document.getElementById('clave').value).then(function (llave) {
    return descifrar(llave).then(function (html) {
      return crypto.subtle.exportKey('raw', llave).then(function (raw) {
        try { localStorage.setItem(GUARDADA, btoa(String.fromCharCode.apply(null, new Uint8Array(raw)))); } catch (e) {}
        return html;
      });
    });
  }).then(mostrar, function () { err.textContent = 'Contraseña incorrecta.'; });
});
</script>
</body>
</html>
`;
}

function productosPrevios(previo) {
  return (previo && previo.productos) || 0;
}

function frecuenciaHoras(t, previo) {
  if (Number(t.frecuencia_horas) > 0) return Number(t.frecuencia_horas);
  return productosPrevios(previo) >= UMBRAL_GRANDE ? 24 : 1;
}

function huellaConfig(t) {
  return crypto.createHash('sha1').update(JSON.stringify(t)).digest('base64').slice(0, 12);
}

// ---------- Exclusiones ----------
// Reglas por tienda: { "tipo": "categoria|coleccion|marca|sku|producto", "valor": "...", "feeds": ["google"] }.
// Sin "feeds" la regla aplica a todos. Las categorías aceptan ruta ("Bebidas > Cervezas") o ID.

const normalizar = (s) => String(s == null ? '' : s).toLowerCase().normalize('NFD')
  .replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();

function coincideExclusion(i, regla) {
  const valor = String(regla.valor == null ? '' : regla.valor).trim();
  if (!valor) return false;
  switch (regla.tipo) {
    case 'sku': return i.id === valor;
    case 'producto': return i.grupo === valor;
    case 'marca': return normalizar(i.marcaVtex) === normalizar(valor) || i.marcaId === valor;
    case 'coleccion': return i.colecciones.some((c) => c.id === valor || normalizar(c.nombre) === normalizar(valor));
    case 'categoria': {
      if (/^\d+$/.test(valor)) return i.categoriaIds.includes(valor);
      const ruta = valor.split(/[>/]/).map(normalizar).filter(Boolean).join('/');
      return i.rutas.some((r) => r === ruta || r.startsWith(`${ruta}/`));
    }
    default: return false;
  }
}

function filtrarExclusiones(items, reglas, feed) {
  const activas = (reglas || []).filter((r) => !r.feeds || !r.feeds.length || r.feeds.includes(feed));
  if (!activas.length) return items;
  // SKUs y productos pueden ser miles: se buscan en un conjunto en vez de recorrer regla por regla.
  const skus = new Set(activas.filter((r) => r.tipo === 'sku').map((r) => String(r.valor).trim()));
  const productos = new Set(activas.filter((r) => r.tipo === 'producto').map((r) => String(r.valor).trim()));
  const otras = activas.filter((r) => r.tipo !== 'sku' && r.tipo !== 'producto');
  return items.filter((i) => !skus.has(i.id) && !productos.has(i.grupo) && !otras.some((r) => coincideExclusion(i, r)));
}

function tocaActualizar(previo, horas) {
  if (!previo || !previo.actualizado) return true;
  const transcurrido = Date.now() - Date.parse(previo.actualizado);
  // La tarea corre 3 veces por hora: una tienda "cada hora" espera al menos 50 minutos.
  if (horas <= 1) return transcurrido >= 50 * 60e3;
  // Margen de 30 min para los retrasos del cron de GitHub.
  return !(transcurrido < horas * 3600e3 - 30 * 60e3);
}

async function generarTienda(t, previo) {
  const inicio = Date.now();
  const items = [];
  const fuentes = {};
  const productos = new Set();
  const skus = new Set();
  const conteo = { encontrados: 0, agotados: 0, incompletos: 0, link_roto: 0, links_rotos: [], lista_agotados: [] };
  const leer = t.plataforma === 'shopify' ? rastrearShopify : rastrear;
  const rastreo = await leer(t, (lote) => {
    for (const p of lote) {
      productos.add(p.productId);
      agregarItems(p, t, items, skus, fuentes, conteo);
    }
  });
  if (!items.length) {
    throw new Error(`ningún SKU con stock para publicar (${conteo.encontrados} encontrados, ${conteo.agotados} agotados)`);
  }

  // Protección: una respuesta parcial de VTEX no debe vaciar el catálogo en las plataformas.
  // Se compara con los SKUs encontrados (no con los publicados) para no bloquear agotamientos reales.
  const encontradosAntes = previo && (previo.skus_encontrados || previo.skus);
  if (encontradosAntes && conteo.encontrados < encontradosAntes * 0.5) {
    throw new Error(`VTEX devolvió solo ${conteo.encontrados} SKUs frente a ${encontradosAntes} de la última vez`);
  }

  const dir = path.join(SALIDA, t.slug);
  fs.mkdirSync(dir, { recursive: true });
  const feeds = t.feeds || ['meta', 'google', 'tiktok', 'pinterest'];
  const excluidos = {};
  const paraFeed = (feed) => {
    const lista = filtrarExclusiones(items, t.exclusiones, feed);
    excluidos[feed] = items.length - lista.length;
    return lista;
  };
  if (feeds.includes('meta')) escribir(path.join(dir, 'meta.csv'), feedMeta(paraFeed('meta'), t));
  if (feeds.includes('google')) escribir(path.join(dir, 'google.xml'), feedGoogle(paraFeed('google'), t));
  if (feeds.includes('tiktok')) escribir(path.join(dir, 'tiktok.csv'), feedTikTok(paraFeed('tiktok'), t));
  if (feeds.includes('pinterest')) escribir(path.join(dir, 'pinterest.csv'), feedPinterest(paraFeed('pinterest'), t));

  // Lista descargable de lo que no se envía por estar agotado (se puede revisar con el cliente).
  escribir(path.join(dir, 'agotados.csv'), csv([['sku', 'producto', 'nombre', 'referencia', 'categoria', 'marca', 'precio', 'enlace'],
    ...conteo.lista_agotados.map((i) => [i.id, i.grupo, i.titulo, i.mpn, i.categoria, i.marcaVtex || i.marca,
      precio(i.oferta || i.precio, t.moneda), i.link])]));
  const cambios = registrarCambios(dir, items);
  const segundos = Math.round((Date.now() - inicio) / 1000);
  const actualizado = new Date().toISOString();
  const historial = [{ fecha: actualizado, skus: items.length, skus_encontrados: conteo.encontrados,
    agotados: conteo.agotados, incompletos: conteo.incompletos, ...cambios }]
    .concat((previo && previo.historial) || []).slice(0, HISTORIAL);
  escribir(path.join(dir, 'estado.json'), JSON.stringify({
    tienda: t.nombre,
    actualizado,
    frecuencia_horas: frecuenciaHoras(t, { productos: productos.size }),
    duracion_segundos: segundos,
    productos_vtex: rastreo.total,
    productos: productos.size,
    grupos_de_precio: rastreo.grupos,
    skus_encontrados: conteo.encontrados,
    skus: items.length,
    agotados: conteo.agotados,
    // Productos agotados que VTEX reporta con precio 0; en catálogos grandes no se descargan.
    productos_sin_precio: rastreo.sin_precio || 0,
    lista_agotados: true, // agotados.csv existe

    incompletos: conteo.incompletos,
    link_roto: conteo.link_roto,
    links_rotos: conteo.links_rotos,
    cambios,
    fuente_precio: fuentes,
    feeds,
    exclusiones: t.exclusiones || [],
    excluidos,
    config: huellaConfig(t),
    historial,
  }, null, 2));

  console.log(`[${t.slug}] ${productos.size}/${rastreo.total} productos · SKUs: ${conteo.encontrados} encontrados, ` +
    `${items.length} publicados, ${conteo.agotados} agotados, ${conteo.incompletos} sin imagen o precio · ${segundos}s` +
    ` (${rastreo.grupos} grupos) · cambios: ${JSON.stringify(cambios)} · precio: ${JSON.stringify(fuentes)}`);
  if (impuestoMixto(fuentes)) {
    console.warn(`[${t.slug}] AVISO: ${fuentes.base} SKUs sin impuesto mientras el resto sí lo trae; revisa su precio en la tienda`);
  }
}

// Si ningún SKU trae impuesto, la tienda publica precios con IVA incluido (común en México)
// y el precio de VTEX ya es el del front. Solo es sospechoso cuando se mezclan ambos casos.
function impuestoMixto(fuentes) {
  if (!fuentes || !fuentes.base) return false;
  return Object.keys(fuentes).some((f) => f !== 'base' && fuentes[f] > 0);
}

// Compara cada SKU con la publicación anterior (precio, oferta, stock, título, link e imágenes)
// para mostrar en la app cuántos cambiaron realmente.
function registrarCambios(dir, items) {
  const archivo = path.join(dir, 'huellas.json');
  const anteriores = leerJson(archivo);
  const actuales = {};
  // Se guarda una firma corta por SKU (no el texto completo) para ocupar poco espacio.
  for (const i of items) {
    const datos = [i.precio, i.oferta, i.disponible, i.titulo, i.link, i.imagenes.join(' ')].join('|');
    actuales[i.id] = crypto.createHash('sha1').update(datos).digest('base64').slice(0, 12);
  }
  escribir(archivo, JSON.stringify(actuales));
  if (!anteriores) return { primera_vez: true, nuevos: items.length, modificados: 0, eliminados: 0 };
  // Compatibilidad: las huellas antiguas guardaban el texto completo; se convierten a firma.
  for (const id of Object.keys(anteriores)) {
    if (String(anteriores[id]).includes('|')) {
      anteriores[id] = crypto.createHash('sha1').update(anteriores[id]).digest('base64').slice(0, 12);
    }
  }
  let nuevos = 0;
  let modificados = 0;
  for (const id of Object.keys(actuales)) {
    if (!(id in anteriores)) nuevos++;
    else if (anteriores[id] !== actuales[id]) modificados++;
  }
  const eliminados = Object.keys(anteriores).filter((id) => !(id in actuales)).length;
  return { nuevos, modificados, eliminados };
}

// ---------- VTEX ----------

async function pedir(url, intentos = 4) {
  for (let intento = 1; ; intento++) {
    try {
      const respuesta = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!respuesta.ok) throw new Error(`HTTP ${respuesta.status} en ${url.split('?')[0]}`);
      return respuesta;
    } catch (error) {
      if (intento >= intentos) throw error;
      await new Promise((resolve) => setTimeout(resolve, 3000 * intento));
    }
  }
}

function urlBusqueda(t, fq, desde, hasta) {
  const query = new URLSearchParams({ _from: desde, _to: hasta, sc: t.sc || 1 });
  for (const f of [].concat(fq || [])) query.append('fq', f);
  if (t.region_id) query.set('regionId', t.region_id);
  // El firewall de VTEX rechaza "+" como espacio en fq; se envía %20.
  const qs = String(query).replace(/\+/g, '%20');
  return `https://${t.account}.vtexcommercestable.com.br/api/catalog_system/pub/products/search?${qs}`;
}

// VTEX informa el total en el encabezado "resources: 0-0/13000".
async function contar(t, fq) {
  const respuesta = await pedir(urlBusqueda(t, fq, 0, 0));
  await respuesta.arrayBuffer();
  const match = String(respuesta.headers.get('resources') || '').match(/\/(\d+)$/);
  if (!match) throw new Error('VTEX no informó el total de productos');
  return Number(match[1]);
}

// La API pública no pagina más allá de 2.500 productos. Los catálogos grandes
// se dividen por rangos de precio hasta que cada grupo quede por debajo del tope.
async function dividirPorPrecio(t, min, max, info = {}) {
  const fq = `P:[${min} TO ${max}]`;
  const total = await contar(t, fq);
  if (total === 0) return [];
  if (total <= LIMITE_VTEX) return [{ fq, total }];
  // VTEX filtra con el precio de venta, que es 0 cuando el producto está agotado. Esos productos no se
  // publican (se exige stock y precio), así que si son demasiados se omiten y se pide desde 0,01.
  if (min === 0 && max - min < 2) {
    info.sin_precio = total - await contar(t, `P:[0.01 TO ${max}]`);
    console.log(`  ${info.sin_precio} productos agotados (precio 0) omitidos al dividir el catálogo`);
    return dividirPorPrecio(t, 0.01, max, info);
  }
  if (max - min < 2) throw new Error(`más de ${LIMITE_VTEX} productos con precio cercano a ${min}; no se puede dividir`);
  const medio = Math.floor((min + max) / 2);
  return [...await dividirPorPrecio(t, min, medio, info), ...await dividirPorPrecio(t, medio, max, info)];
}

async function arbolCategorias(t) {
  const r = await pedir(`https://${t.account}.vtexcommercestable.com.br/api/catalog_system/pub/category/tree/5`);
  return r.json();
}

// Divide una consulta por categorías (y subcategorías) hasta que cada grupo quede bajo el tope de VTEX.
async function dividirPorCategoria(t, fqBase, categorias, ruta = '/') {
  const grupos = [];
  for (const c of categorias || []) {
    const fq = [fqBase, `C:${ruta}${c.id}/`];
    const total = await contar(t, fq);
    if (!total) continue;
    if (total <= LIMITE_VTEX || !(c.children || []).length) {
      if (total > LIMITE_VTEX) console.log(`  categoría ${c.name}: ${total} productos, solo se listan ${LIMITE_VTEX}`);
      grupos.push({ fq, total: Math.min(total, LIMITE_VTEX) });
    } else {
      grupos.push(...await dividirPorCategoria(t, fqBase, c.children, `${ruta}${c.id}/`));
    }
  }
  return grupos;
}

// ---------- Shopify ----------
// Lee el catálogo público (/products.json) y convierte cada producto al mismo formato que entrega
// VTEX, para que el resto del proceso (precios, exclusiones, ropa y feeds) funcione igual.
// Shopify limita las consultas (HTTP 429): se va de a una página, con pausas y reintentos.

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pedirShopify(url, intentos = 8) {
  for (let intento = 1; ; intento++) {
    const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (VTEX Feeds)' } });
    if (r.ok) return r.json();
    if (intento >= intentos || ![429, 430, 500, 502, 503, 504].includes(r.status)) {
      throw new Error(`HTTP ${r.status} en ${url.split('?')[0]}`);
    }
    const espera = Number(r.headers.get('retry-after')) * 1000 || 10000 * intento;
    await esperar(Math.min(espera, 90000));
  }
}

async function rastrearShopify(t, alRecibirLote) {
  const base = t.dominio.replace(/\/+$/, '');
  let total = 0;
  for (let pagina = 1; pagina <= 400; pagina++) {
    const { products } = await pedirShopify(`${base}/products.json?limit=250&page=${pagina}`);
    if (!Array.isArray(products) || !products.length) break;
    total += products.length;
    alRecibirLote(products.map((p) => productoDesdeShopify(p, base)));
    if (products.length < 250) break;
    await esperar(1500);
  }
  return { total, grupos: 1 };
}

function productoDesdeShopify(p, base) {
  const opciones = (p.options || []).filter((o) => o.name && o.name !== 'Title');
  const fotosProducto = (p.images || []).map((i) => i.src);
  return {
    productId: String(p.id),
    productName: p.title || '',
    description: p.body_html || '',
    linkText: p.handle || '',
    brand: p.vendor || '',
    brandId: '',
    // El tipo de producto hace de categoría y las etiquetas (tags) de colecciones para las exclusiones.
    categories: p.product_type ? [`/${p.product_type}/`] : [],
    categoriesIds: [],
    productClusters: Object.fromEntries((p.tags || []).map((tag) => [tag, tag])),
    items: (p.variants || []).map((v) => {
      const propias = (p.images || []).filter((i) => (i.variant_ids || []).includes(v.id)).map((i) => i.src);
      const fotos = [...new Set([...(v.featured_image ? [v.featured_image.src] : []), ...propias, ...fotosProducto])];
      const precio = Number(v.price) || 0;
      const antes = Number(v.compare_at_price) || 0;
      const sku = {
        itemId: String(v.id),
        name: v.title === 'Default Title' ? '' : (v.title || ''),
        ean: v.barcode || '',
        referenceId: v.sku ? [{ Key: 'RefId', Value: v.sku }] : [],
        __url: `${base}/products/${p.handle}?variant=${v.id}`,
        images: fotos.map((src) => ({ imageUrl: src })),
        variations: opciones.map((o) => o.name),
        sellers: [{
          sellerId: '1', sellerDefault: true,
          commertialOffer: {
            Price: precio, ListPrice: antes > precio ? antes : precio, Tax: 0,
            // Shopify solo indica si hay stock, no la cantidad.
            AvailableQuantity: v.available ? 1 : 0, IsAvailable: Boolean(v.available),
          },
        }],
      };
      for (const o of opciones) sku[o.name] = [v[`option${o.position}`]].filter(Boolean);
      return sku;
    }),
  };
}

async function rastrear(t, alRecibirLote) {
  const total = await contar(t, '');
  const info = {};
  const grupos = total <= LIMITE_VTEX ? [{ fq: '', total }] : await dividirPorPrecio(t, 0, PRECIO_MAXIMO, info);
  // Los agotados con precio 0 no se pueden dividir por precio: se piden por categoría para listarlos en agotados.csv.
  if (info.sin_precio) grupos.push(...await dividirPorCategoria(t, 'P:[0 TO 0]', await arbolCategorias(t)));
  const paginas = [];
  for (const g of grupos) {
    for (let desde = 0; desde < g.total; desde += PAGINA) paginas.push({ fq: g.fq, desde });
  }
  await enParalelo(paginas, PARALELO, async ({ fq, desde }) => {
    const lote = await (await pedir(urlBusqueda(t, fq, desde, desde + PAGINA - 1))).json();
    if (!Array.isArray(lote)) throw new Error('respuesta inesperada de VTEX');
    alRecibirLote(lote);
  });
  return { total, grupos: grupos.length, sin_precio: info.sin_precio || 0 };
}

async function enParalelo(lista, limite, tarea) {
  let siguiente = 0;
  const trabajador = async () => {
    while (siguiente < lista.length) await tarea(lista[siguiente++]);
  };
  await Promise.all(Array.from({ length: Math.min(limite, lista.length) }, trabajador));
}

// ---------- Normalización ----------

// Solo se publica lo que el cliente puede comprar en el front: con stock, precio e imagen.
function agregarItems(p, t, items, vistos, fuentes, conteo) {
  for (const sku of p.items || []) {
    if (vistos.has(sku.itemId)) continue;
    vistos.add(sku.itemId);
    conteo.encontrados++;
    // Un texto de link con espacios en VTEX produce una página 404: no se envía y se reporta en la app.
    if (/\s/.test(p.linkText || '')) {
      conteo.link_roto++;
      if (!conteo.links_rotos.some((l) => l.producto === p.productId) && conteo.links_rotos.length < 50) {
        conteo.links_rotos.push({ producto: p.productId, nombre: p.productName, texto_link: p.linkText });
      }
      continue;
    }
    const seller = elegirSeller(sku.sellers || []);
    const oferta = (seller && seller.commertialOffer) || {};
    const venta = precioFront(oferta.Price, oferta, t);
    const lista = oferta.ListPrice > oferta.Price ? precioFront(oferta.ListPrice, oferta, t) : venta;
    const titulo = tituloSku(p, sku, t);
    const fotos = (sku.images || []).slice(0, Number(t.max_imagenes) || MAX_IMAGENES);
    const item = {
      id: String(sku.itemId),
      grupo: String(p.productId),
      titulo,
      descripcion: limpiarHtml(p.description || p.metaTagDescription) || t.descripcion_default || titulo,
      link: sku.__url || `${t.dominio.replace(/\/+$/, '')}/${encodeURI(p.linkText)}/p?skuId=${sku.itemId}`,
      imagenes: fotos.map((i) => imagen(i.imageUrl, t.tamano_imagen || 800)).filter(Boolean),
      imagenesPinterest: fotos.map((i) => imagen(i.imageUrl, 1000, 1500)).filter(Boolean),
      disponible: venta.valor > 0 && (oferta.AvailableQuantity > 0 || oferta.IsAvailable === true),
      precio: lista.valor,
      oferta: lista.valor - venta.valor >= 1 ? venta.valor : 0,
      marca: t.marca || p.brand || t.nombre,
      gtin: /^\d{8}$|^\d{12,14}$/.test(sku.ean || '') ? sku.ean : '',
      categoria: categoria(p),
      color: (variacionesSku(sku).find((v) => /color/i.test(v.nombre)) || {}).valor || '',
      talla: (variacionesSku(sku).find((v) => /talla|size|tama/i.test(v.nombre)) || {}).valor || '',
      // Datos opcionales para "google_extras" (solo se publican si la tienda los pide).
      mpn: refId(sku),
      nombreProducto: String(p.productName || '').trim().slice(0, 150),
      detalles: especificaciones(p),
      video: ((sku.Videos || sku.videos || []).find((v) => /^https?:\/\//i.test(v)) || ''),
      // Datos para las reglas de exclusión.
      rutas: (p.categories || []).map((r) => r.split('/').map(normalizar).filter(Boolean).join('/')),
      categoriaIds: [...new Set((p.categoriesIds || []).flatMap((r) => r.split('/').filter(Boolean)))],
      marcaVtex: p.brand || '',
      marcaId: String(p.brandId || ''),
      colecciones: Object.entries(p.productClusters || {}).map(([id, nombre]) => ({ id, nombre })),
    };
    if (!item.disponible) { conteo.agotados++; conteo.lista_agotados.push(item); continue; }
    if (!item.titulo || !item.imagenes.length || !(item.precio > 0)) { conteo.incompletos++; continue; }
    fuentes[venta.fuente] = (fuentes[venta.fuente] || 0) + 1;
    items.push(item);
  }
}

// Referencia del SKU en VTEX (RefId), útil como MPN. Se ignora si es igual al GTIN.
function refId(sku) {
  const ref = (sku.referenceId || []).find((r) => r && r.Value);
  const valor = ref ? String(ref.Value).trim() : '';
  return valor && valor !== String(sku.ean || '').trim() && valor.length <= 70 ? valor : '';
}

// Especificaciones del producto en VTEX (ej. Composición, Cuidados) → [{ nombre, valor }].
function especificaciones(p) {
  return (p.allSpecifications || [])
    .map((nombre) => ({ nombre: String(nombre).slice(0, 140), valor: [].concat(p[nombre] || []).join(', ').trim().slice(0, 1000) }))
    // Solo datos cortos y limpios (Composición, Cuidados…): los textos largos o con formato son descripciones, no detalles.
    .filter((e) => e.nombre && e.valor && e.valor.length <= 300 && !/[\r\n*#<>]/.test(e.valor))
    .slice(0, 100);
}

// Reproduce el precio que muestra el front: base + impuesto informado por VTEX.
function precioFront(base, oferta, t) {
  base = Number(base) || 0;
  const price = Number(oferta.Price) || 0;
  if (base <= 0) return { valor: 0, fuente: 'sin_precio' };
  const tax = Number(oferta.Tax) || 0;
  if (tax > 0 && price > 0) return { valor: base * (1 + tax / price), fuente: 'tax' };
  const cuota = (oferta.Installments || []).find(
    (x) => x.NumberOfInstallments === 1 && x.TotalValuePlusInterestRate > price + 0.01
  );
  if (cuota && price > 0) return { valor: base * (cuota.TotalValuePlusInterestRate / price), fuente: 'cuota' };
  const tasa = Number(oferta.taxPercentage) || 0;
  if (tasa > 0) return { valor: base * (1 + tasa), fuente: 'taxPercentage' };
  const ajuste = Number(t.ajuste_precio) || 1;
  return { valor: base * ajuste, fuente: ajuste !== 1 ? 'ajuste_manual' : 'base' };
}

function elegirSeller(sellers) {
  const conPrecio = sellers.filter((s) => s.commertialOffer && s.commertialOffer.Price > 0);
  return conPrecio.find((s) => s.sellerDefault) || conPrecio[0] || sellers[0] || null;
}

function tituloSku(p, sku, t) {
  const nombre = (p.productName || '').trim();
  const variante = (sku.name || '').trim();
  const valores = variacionesSku(sku).map((v) => v.valor).filter(Boolean);
  let titulo;
  if (t && t.titulos_variaciones && valores.length && variante.toLowerCase().startsWith(nombre.toLowerCase())) {
    // "titulos_variaciones": true — el SKU repite el nombre del producto (ej. "BLUSA BELICE-AZUL-XS"),
    // así que el título se arma con sus variaciones: "BLUSA BELICE - Azul - XS".
    titulo = `${nombre} - ${valores.join(' - ')}`;
  } else {
    titulo = variante && !nombre.toLowerCase().includes(variante.toLowerCase()) ? `${nombre} - ${variante}` : nombre;
  }
  if (t && t.titulos_formato === 'normal') titulo = formatoTitulo(titulo);
  return titulo.slice(0, 150);
}

// Variaciones del SKU en VTEX (ej. Color, Talla) con su primer valor.
function variacionesSku(sku) {
  return (sku.variations || []).map((v) => ({ nombre: String(v), valor: String((sku[v] || [])[0] || '').trim() }));
}

const PALABRAS_MENORES = new Set(['de', 'del', 'la', 'las', 'el', 'los', 'y', 'e', 'o', 'con', 'para', 'en', 'a', 'al', 'por', 'sin']);
// Pasa palabras en MAYÚSCULAS a formato normal ("BODY CAMELET" → "Body Camelet"), conservando tallas y códigos.
function formatoTitulo(texto) {
  return String(texto).split(/(\s+|-|\/)/).map((palabra, i) => {
    if (!/[A-ZÁÉÍÓÚÑ]{2,}/.test(palabra) || palabra !== palabra.toUpperCase()) return palabra;
    if (/\d/.test(palabra) || /^(X{0,3}[SL]|XX+L|M|U|UN|XS)$/.test(palabra)) return palabra;
    const minuscula = palabra.toLowerCase();
    if (i > 0 && PALABRAS_MENORES.has(minuscula)) return minuscula;
    return minuscula.charAt(0).toUpperCase() + minuscula.slice(1);
  }).join('');
}

function imagen(url, ancho, alto = ancho) {
  if (!url) return '';
  // Shopify redimensiona con el parámetro width (conserva la proporción de la foto).
  if (/cdn\.shopify\.com|\/cdn\/shop\//.test(url)) {
    return `${String(url).replace(/^\/\//, 'https://').replace(/^http:/, 'https:')}${url.includes('?') ? '&' : '?'}width=${ancho}`;
  }
  return String(url)
    .replace(/^http:/, 'https:')
    .replace(/(\/arquivos\/ids\/\d+)(-\d+-\d+)?/, `$1-${ancho}-${alto}`);
}

function categoria(p) {
  const ruta = (p.categories || []).slice().sort((a, b) => b.length - a.length)[0] || '';
  return ruta.split('/').filter(Boolean).slice(0, 5).join(' > ');
}

function limpiarHtml(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ').trim().slice(0, 5000);
}

// ---------- Formatos ----------

function precio(valor, moneda) {
  if (!(valor > 0)) return '';
  const monto = SIN_DECIMALES.includes(moneda) ? String(Math.round(valor)) : valor.toFixed(2);
  return `${monto} ${moneda}`;
}

function csv(filas) {
  const celda = (v) => {
    const s = String(v == null ? '' : v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return filas.map((f) => f.map(celda).join(',')).join('\n') + '\n';
}

function xml(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

// Ropa: con "ropa": {"genero": "female", "edad": "adult"} los feeds agregan color, talla, género y edad.
// El color y la talla salen de las variaciones del SKU en VTEX; el género puede variar por categoría
// principal con "generos_categoria": {"Hombre": "male"}.
const COLS_ROPA = ['color', 'size', 'gender', 'age_group'];
const colsRopa = (t) => (t.ropa ? COLS_ROPA : []);
function valoresRopa(i, t) {
  if (!t.ropa) return [];
  const raiz = String(i.categoria || '').split(' > ')[0];
  const genero = (t.ropa.generos_categoria && t.ropa.generos_categoria[raiz]) || t.ropa.genero || '';
  return [i.color, i.talla, genero, t.ropa.edad || 'adult'];
}

// Por defecto cada SKU es un producto independiente en Meta (sin item_group_id,
// que es lo que agrupa variantes bajo un producto padre). "agrupar_meta": true lo activa.
function feedMeta(items, t) {
  const agrupar = t.agrupar_meta === true;
  const cols = ['id', 'title', 'description', 'availability', 'condition', 'price', 'sale_price', 'link',
    'image_link', 'additional_image_link', 'brand', ...(agrupar ? ['item_group_id'] : []), 'product_type', 'gtin',
    ...colsRopa(t)];
  return csv([cols, ...items.map((i) => [
    i.id, i.titulo, i.descripcion, i.disponible ? 'in stock' : 'out of stock', 'new',
    precio(i.precio, t.moneda), precio(i.oferta, t.moneda), i.link,
    i.imagenes[0], i.imagenes.slice(1, 10).join(','), i.marca, ...(agrupar ? [i.grupo] : []), i.categoria, i.gtin,
    ...valoresRopa(i, t),
  ])]);
}

// Categoría de la taxonomía de Google: primero la definida para la categoría principal de VTEX
// ("categorias_google": {"Bebidas": "..."}), luego la de la tienda ("google_product_category").
// Equivalencias por tienda: primero la subcategoría ("Supermercado > Bebidas"), luego la principal
// ("Supermercado") y por último la categoría general de la tienda.
function categoriaGoogle(i, t) {
  const niveles = String(i.categoria || '').split(' > ');
  const mapa = t.categorias_google || {};
  return mapa[niveles.slice(0, 2).join(' > ')] || mapa[niveles[0]] || t.google_product_category || '';
}

const tresNiveles = (ruta) => String(ruta || '').split(' > ').slice(0, 3).join(' > ');

// TikTok admite máximo 3 niveles en product_type y google_product_category.
function feedTikTok(items, t) {
  const cols = ['sku_id', 'title', 'description', 'availability', 'condition', 'price', 'sale_price', 'link',
    'image_link', 'additional_image_link', 'brand', 'item_group_id', 'product_type', 'google_product_category',
    ...colsRopa(t)];
  return csv([cols, ...items.map((i) => [
    i.id, i.titulo, i.descripcion, i.disponible ? 'in stock' : 'out of stock', 'new',
    precio(i.precio, t.moneda), precio(i.oferta, t.moneda), i.link,
    i.imagenes[0], i.imagenes.slice(1, 10).join(','), i.marca, i.grupo, tresNiveles(i.categoria),
    tresNiveles(categoriaGoogle(i, t)), ...valoresRopa(i, t),
  ])]);
}

// Pinterest recomienda imágenes 2:3 y admite hasta 10 adicionales.
function feedPinterest(items, t) {
  const cols = ['id', 'title', 'description', 'link', 'image_link', 'additional_image_link', 'price',
    'sale_price', 'availability', 'condition', 'brand', 'item_group_id', 'product_type',
    'google_product_category', ...colsRopa(t)];
  return csv([cols, ...items.map((i) => [
    i.id, i.titulo, i.descripcion, i.link, i.imagenesPinterest[0], i.imagenesPinterest.slice(1, 11).join(','),
    precio(i.precio, t.moneda), precio(i.oferta, t.moneda), i.disponible ? 'in stock' : 'out of stock',
    'new', i.marca, i.grupo, i.categoria, categoriaGoogle(i, t), ...valoresRopa(i, t),
  ])]);
}

// Atributos adicionales de Google, opt-in por tienda: "google_extras": ["mpn", "material", "product_detail", "item_group_title", "video_link"].
// Sin la opción no se agrega nada y el feed queda exactamente igual.
function extrasGoogle(i, t, tag) {
  const pedidos = new Set(t.google_extras || []);
  if (!pedidos.size) return [];
  const salida = [];
  if (pedidos.has('mpn') && i.mpn) salida.push(tag('mpn', i.mpn));
  if (pedidos.has('item_group_title')) salida.push(tag('item_group_title', i.nombreProducto));
  if (pedidos.has('material')) {
    const m = i.detalles.find((d) => /^(composici[oó]n|material)/i.test(d.nombre));
    if (m) salida.push(tag('material', m.valor.slice(0, 200)));
  }
  if (pedidos.has('product_detail')) {
    for (const d of i.detalles) {
      salida.push('<g:product_detail>' + tag('section_name', 'Especificaciones') + tag('attribute_name', d.nombre) +
        tag('attribute_value', d.valor) + '</g:product_detail>');
    }
  }
  if (pedidos.has('video_link') && i.video) salida.push(tag('video_link', i.video));
  return salida;
}

function feedGoogle(items, t) {
  const tag = (nombre, valor) => (valor ? `<g:${nombre}>${xml(valor)}</g:${nombre}>` : '');
  const cuerpo = items.map((i) => [
    '<item>',
    tag('id', i.id), tag('title', i.titulo), tag('description', i.descripcion), tag('link', i.link),
    tag('image_link', i.imagenes[0]),
    ...i.imagenes.slice(1, 11).map((img) => tag('additional_image_link', img)),
    tag('availability', i.disponible ? 'in_stock' : 'out_of_stock'), tag('condition', 'new'),
    tag('price', precio(i.precio, t.moneda)), tag('sale_price', precio(i.oferta, t.moneda)),
    tag('brand', i.marca), i.gtin ? tag('gtin', i.gtin)
      // Con marca + MPN el producto ya tiene identificador: no se declara identifier_exists=no.
      : ((t.google_extras || []).includes('mpn') && i.mpn && i.marca ? '' : tag('identifier_exists', 'no')),
    tag('item_group_id', i.grupo), tag('product_type', i.categoria),
    tag('google_product_category', categoriaGoogle(i, t)),
    ...(t.ropa ? COLS_ROPA.map((c, n) => tag(c, valoresRopa(i, t)[n])) : []),
    ...extrasGoogle(i, t, tag),
    ...(t.google_excluir_destinos || []).map((d) => tag('excluded_destination', d)),
    '</item>',
  ].filter(Boolean).join('\n')).join('\n');
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">\n<channel>\n' +
    `<title>${xml(t.nombre)}</title>\n<link>${xml(t.dominio)}</link>\n<description>${xml(t.nombre)}</description>\n` +
    cuerpo + '\n</channel>\n</rss>\n';
}

// ---------- Archivos ----------

function escribir(archivo, contenido) {
  const temporal = archivo + '.tmp';
  fs.writeFileSync(temporal, contenido, 'utf8');
  fs.renameSync(temporal, archivo);
}

const ayudasResenas = { salida: SALIDA, rastrear, enParalelo, refId, xml, escribir, leerJson };

function leerJson(archivo) {
  try { return JSON.parse(fs.readFileSync(archivo, 'utf8').replace(/^﻿/, '')); } catch (_) { return null; }
}

main();
