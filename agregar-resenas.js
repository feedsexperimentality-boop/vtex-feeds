#!/usr/bin/env node
// Revisa qué app de reseñas usa una tienda y, si es la app nativa de VTEX, la agrega a resenas.json.
// Uso: node agregar-resenas.js https://www.mitienda.com [nombre]
// Imprime en la última línea un JSON con el resultado (lo usa el workflow "Agregar tienda de reseñas").
//
// Casos:
//   vtex       → usa vtex.reviews-and-ratings: se agrega y el feed se genera solo.
//   agregador  → usa un proveedor aprobado por Google: las reseñas se activan desde el panel del proveedor.
//   conector   → usa otra app (o no se reconoce): hace falta un conector nuevo en resenas.js.
//   sin_resenas→ no se encontró ninguna app de reseñas.
'use strict';

const fs = require('fs');
const path = require('path');
const { normalizarUrl, descargar, detectarCuenta, mismoDominio, crearSlug, nombreDesdeDominio } = require('./agregar-tienda');

const ARCHIVO = path.join(__dirname, 'resenas.json');

// Proveedores que Google acepta como agregadores de reseñas de productos
// (support.google.com/merchants/answer/14620160). La nota indica el plan que suele exigir.
const AGREGADORES = [
  { nombre: 'Yotpo', patron: /yotpo/i, nota: 'plan Starter o superior' },
  { nombre: 'Trustvox (RA Trustvox)', patron: /trustvox/i, nota: 'plan Business o Enterprise' },
  { nombre: 'Trustpilot', patron: /trustpilot/i, nota: 'mínimo 50 reseñas' },
  { nombre: 'Bazaarvoice', patron: /bazaarvoice|bvapi\.js/i },
  { nombre: 'PowerReviews', patron: /powerreviews/i },
  { nombre: 'Judge.me', patron: /judge\.me|judgeme/i, nota: 'mínimo 50 reseñas' },
  { nombre: 'Okendo', patron: /okendo/i, nota: 'mínimo 50 reseñas' },
  { nombre: 'Stamped', patron: /stamped\.io/i, nota: 'plan Business o superior' },
  { nombre: 'Loox', patron: /loox\.io/i, nota: 'plan Scale o Unlimited' },
  { nombre: 'Reviews.io', patron: /reviews\.io|reviewsio/i, nota: 'plan Premium' },
  { nombre: 'Feefo', patron: /feefo/i },
  { nombre: 'eKomi', patron: /ekomi/i },
  { nombre: 'Trusted Shops', patron: /trustedshops/i },
  { nombre: 'Shopper Approved', patron: /shopperapproved/i },
  { nombre: 'Verified Reviews / Avis Vérifiés (Skeepers)', patron: /avis-verifies|netreviews|skeepers/i },
  { nombre: 'Junip', patron: /junip/i },
  { nombre: 'Kudobuzz', patron: /kudobuzz/i, nota: 'mínimo 50 reseñas' },
  { nombre: 'TargetBay', patron: /targetbay/i, nota: 'plan Plus, Premium o Enterprise' },
  { nombre: 'Feedaty', patron: /feedaty|zoorate/i },
  { nombre: 'Revi.io', patron: /revi\.io/i },
  { nombre: 'Emplifi', patron: /emplifi|pixlee/i },
];

// Apps de reseñas conocidas que no envían a Google: necesitan un conector propio.
const OTRAS = [
  { nombre: 'Konfidency', patron: /konfidency/i },
  { nombre: 'Lily Reviews', patron: /lilyreviews|lily-reviews/i },
  { nombre: 'Opiniões Verificadas', patron: /opinioes-verificadas|opinioesverificadas/i },
  { nombre: 'Product Reviews de Shopify', patron: /productreviews\.shopifycdn|spr-badge/i },
  { nombre: 'Ali Reviews', patron: /alireviews/i },
  { nombre: 'Rivyo', patron: /rivyo/i },
];

async function main() {
  const entrada = (process.argv[2] || '').trim();
  const nombreManual = (process.argv[3] || '').trim();
  const url = normalizarUrl(entrada);
  if (!url) return fallar('La URL no es válida. Ejemplo: https://www.mitienda.com');

  const inicio = await descargar(url.origin);
  if (!inicio) return fallar(`No se pudo abrir ${url.origin}`);

  // Los widgets de reseñas suelen cargarse solo en la página de producto: se revisan el inicio y un producto.
  const { cuenta } = await detectarCuenta(inicio);
  const producto = cuenta ? await productoVtex(cuenta) : await productoShopify(url.origin);
  const paginaProducto = producto ? await descargar(`${url.origin}${producto.ruta}`) : '';
  const html = `${inicio}\n${paginaProducto}`;

  // Toda tienda VTEX IO menciona "vtex.reviews-and-ratings@3.x" (dependencia del tema). Solo cuando la app se
  // usa en la página aparece con su versión exacta (p. ej. @3.20.1), porque se cargan sus componentes.
  const vtexResenas = cuenta && /vtex\.reviews-and-ratings@\d+\.\d+\.\d+/.test(html);
  const agregadores = AGREGADORES.filter((a) => a.patron.test(html));
  const otras = OTRAS.filter((o) => o.patron.test(html));
  const plataforma = cuenta ? 'VTEX' : (/cdn\.shopify\.com|Shopify\.theme/.test(inicio) ? 'Shopify' : 'otra');
  const base = { plataforma, cuenta, dominio: url.origin, agregadores: agregadores.map(nombreConNota), otras: otras.map((o) => o.nombre) };

  // La app puede estar instalada sin usarse (p. ej. la tienda usa Bazaarvoice): se buscan reseñas reales
  // en una muestra de productos.
  const muestra = vtexResenas ? await muestraResenas(cuenta, url.origin) : null;
  base.muestra = muestra;
  if (!muestra || !muestra.resenas) {
    if (agregadores.length) return terminar({ ok: true, caso: 'agregador', ...base });
    if (vtexResenas) return terminar({ ok: true, caso: 'vtex_vacia', ...base });
    if (otras.length) return terminar({ ok: true, caso: 'conector', ...base });
    return terminar({ ok: true, caso: 'sin_resenas', ...base });
  }

  const tiendas = leerTiendas();
  const existente = tiendas.find((t) => t.account === cuenta || mismoDominio(t.dominio, url.origin));
  if (existente) return terminar({ ok: true, caso: 'vtex', nueva: false, slug: existente.slug, nombre: existente.nombre, ...base });

  const slug = crearSlug(url.hostname, tiendas);
  const nombre = nombreManual || nombreDesdeDominio(url.hostname);
  tiendas.push({ slug, nombre, account: cuenta, dominio: url.origin, publicador: nombre,
    pais: paisPorDominio(url.hostname), idioma: 'es' });
  fs.writeFileSync(ARCHIVO, JSON.stringify(tiendas, null, 2) + '\n', 'utf8');
  terminar({ ok: true, caso: 'vtex', nueva: true, slug, nombre, ...base });
}

function nombreConNota(a) {
  return a.nota ? `${a.nombre} (${a.nota})` : a.nombre;
}

function leerTiendas() {
  try { return JSON.parse(fs.readFileSync(ARCHIVO, 'utf8').replace(/^﻿/, '')); } catch (_) { return []; }
}

async function json(url, opciones) {
  try {
    const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (VTEX Feeds)' }, ...opciones });
    return r.ok ? await r.json() : null;
  } catch (_) {
    return null;
  }
}

async function productoVtex(cuenta) {
  const lista = await json(`https://${cuenta}.vtexcommercestable.com.br/api/catalog_system/pub/products/search?_from=0&_to=0`);
  const p = Array.isArray(lista) && lista[0];
  return p && p.linkText ? { id: String(p.productId), ruta: `/${encodeURI(p.linkText)}/p` } : null;
}

async function productoShopify(origen) {
  const datos = await json(`${origen}/products.json?limit=1`);
  const p = datos && datos.products && datos.products[0];
  return p && p.handle ? { id: String(p.id), ruta: `/products/${p.handle}` } : null;
}

// Cuenta las reseñas aprobadas de hasta 300 productos (unos segundos). Es una muestra: el total real
// aparece en la app cuando se genera el feed.
async function muestraResenas(cuenta, origen) {
  const ids = [];
  for (let desde = 0; desde < 300; desde += 50) {
    const lote = await json(`https://${cuenta}.vtexcommercestable.com.br/api/catalog_system/pub/products/search?_from=${desde}&_to=${desde + 49}`);
    if (!Array.isArray(lote) || !lote.length) break;
    ids.push(...lote.map((p) => String(p.productId)));
    if (lote.length < 50) break;
  }
  let resenas = 0;
  let productos = 0;
  let responde = false;
  for (let i = 0; i < ids.length; i += 10) {
    await Promise.all(ids.slice(i, i + 10).map(async (id) => {
      const query = `{ averageRatingByProductId(productId: "${id}") @context(provider: "vtex.reviews-and-ratings@3.x") { total } }`;
      const r = await json(`${origen}/_v/private/graphql/v1`, {
        method: 'POST', body: JSON.stringify({ query }),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      });
      const total = r && r.data && r.data.averageRatingByProductId && r.data.averageRatingByProductId.total;
      if (typeof total === 'number') responde = true;
      if (total > 0) { resenas += total; productos++; }
    }));
  }
  return { revisados: ids.length, productos, resenas, responde };
}

function paisPorDominio(host) {
  const tld = host.split('.').pop().toLowerCase();
  const mapa = { co: 'CO', mx: 'MX', pe: 'PE', cl: 'CL', ar: 'AR', br: 'BR', ec: 'EC', do: 'DO', gt: 'GT', cr: 'CR', pa: 'PA', uy: 'UY', py: 'PY', bo: 'BO', es: 'ES' };
  return mapa[tld] || 'CO';
}

function terminar(resultado) {
  console.log(JSON.stringify(resultado));
}

function fallar(mensaje) {
  console.log(JSON.stringify({ ok: false, error: mensaje }));
  process.exitCode = 1;
}

main();
