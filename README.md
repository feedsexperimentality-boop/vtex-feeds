# VTEX Feeds (tiendas pequeñas)

Genera cada hora los feeds de **Meta**, **Google Merchant Center**, **TikTok** y **Pinterest** desde las APIs públicas de VTEX.

- Sin AppKey/AppToken, sin Google Sheets, sin Outlook y **sin tarjeta de crédito** (GitHub Actions + GitHub Pages gratis).
- Precio igual al front: `Price + Tax` informado por VTEX → total en 1 cuota → `taxPercentage` → `ajuste_precio` manual.
- Tiendas de cualquier tamaño. La API pública solo pagina 2.500 productos, así que los catálogos grandes se dividen automáticamente por rangos de precio (`fq=P:[min TO max]`) y se deduplican.
- Frecuencia automática:
  - **menos de 2.500 productos → cada hora**
  - **2.500 productos o más → una vez al día**
  - Se puede forzar por tienda con `"frecuencia_horas"`.
- Si VTEX falla o devuelve menos de la mitad de SKUs que la vez anterior, se conservan los feeds anteriores.

## Plataformas

- **VTEX:** APIs públicas de catálogo (precio con el impuesto que informa VTEX, regionalización, colecciones).
- **Shopify:** catálogo público `/products.json` y `/meta.json`. Cada variante es un SKU; el tipo de producto hace de categoría y las etiquetas (tags) de colecciones para las exclusiones. Shopify solo informa si hay stock (no la cantidad) y limita las consultas, por eso se lee con pausas y reintentos.

El formulario detecta la plataforma solo. En `tiendas.json`, las tiendas Shopify llevan `"plataforma": "shopify"`.

## URLs de los feeds

```
https://<usuario>.github.io/<repositorio>/<slug>/meta.csv
https://<usuario>.github.io/<repositorio>/<slug>/google.xml
https://<usuario>.github.io/<repositorio>/<slug>/tiktok.csv
https://<usuario>.github.io/<repositorio>/<slug>/pinterest.csv   ← imágenes 1000×1500
https://<usuario>.github.io/<repositorio>/<slug>/estado.json   ← auditoría
```

## Instalación (una sola vez)

1. Crear una cuenta en [github.com](https://github.com) con cualquier correo (el corporativo sirve).
2. **New repository** → nombre `vtex-feeds` → **Public** → Create.
   (GitHub Pages gratis solo funciona con repositorios públicos. Los feeds contienen solo datos que ya son públicos en cada tienda.)
3. **Add file → Upload files** y subir: `generar-feeds.js`, `tiendas.json`, `README.md` y la carpeta `.github/workflows/feeds.yml`
   (si el navegador no sube la carpeta oculta, usar **Add file → Create new file** con el nombre `.github/workflows/feeds.yml` y pegar su contenido).
4. **Settings → Pages → Source: GitHub Actions**.
5. **Actions → Feeds VTEX → Run workflow**. Al terminar (≈1 min) abrir la URL de `estado.json`.
6. Registrar las URLs en cada plataforma con frecuencia **cada hora**:
   - Meta Commerce Manager → Catálogo → Orígenes de datos → Feed de datos → Programado → `meta.csv`
   - TikTok Catalog Manager → Agregar productos → Programar feed de datos → `tiktok.csv`
   - Google Merchant Center → Productos → Fuentes → Agregar → Archivo desde URL → `google.xml`
   - Pinterest Business → Catálogos → Crear catálogo → Fuente de datos → URL → `pinterest.csv`

## Agregar una tienda

Editar `tiendas.json` en GitHub (ícono del lápiz) y agregar un bloque:

```json
{
  "slug": "mitienda",
  "nombre": "Mi Tienda",
  "account": "mitiendaco",
  "dominio": "https://www.mitienda.com.co",
  "moneda": "COP",
  "sc": 1,
  "marca": "Mi Tienda",
  "descripcion_default": "",
  "ajuste_precio": 1,
  "feeds": ["meta", "google", "tiktok", "pinterest"]
}
```

| Campo | Uso |
|---|---|
| `account` | Cuenta VTEX (lo que va antes de `.vtexcommercestable.com.br`) |
| `sc` | Política comercial / canal de venta |
| `region_id` | Opcional, si el precio depende de la región |
| `marca` | Si se deja vacío usa la marca de cada producto en VTEX |
| `ajuste_precio` | Solo se aplica cuando VTEX **no** informa impuesto. Ej.: `1.19` si la tienda suma el IVA en el front |
| `google_product_category` | Opcional, ID de la taxonomía de Google |
| `frecuencia_horas` | Opcional. Por defecto 1 h (menos de 2.500 productos) o 24 h (2.500 o más) |
| `activo` | `false` para pausar la tienda |
| `titulos_formato` | `"normal"` pasa títulos en MAYÚSCULAS a formato normal ("BODY CAMELET" → "Body Camelet") |
| `titulos_variaciones` | `true` arma el título con las variaciones del SKU cuando VTEX repite el nombre ("Blusa Belice - Azul - XS") |
| `ropa` | `{"genero": "female", "edad": "adult"}` agrega color, talla, género y edad (color y talla salen de las variaciones del SKU). Opcional: `"generos_categoria": {"Hombre": "male"}` |
| `google_excluir_destinos` | Lista de `excluded_destination` para Google, ej. `["Free_local_listings", "Local_inventory_ads"]` cuando Merchant pide inventario local |
| `google_extras` | Atributos opcionales solo para el feed de Google: `["mpn", "material", "product_detail", "item_group_title", "video_link"]`. `mpn` sale del RefId de VTEX (y quita `identifier_exists=no` si hay marca + MPN); `material` y `product_detail` salen de las especificaciones cortas del producto (Composición, Cuidados…); `video_link` del campo Videos del SKU. Sin esta opción el feed no cambia |

En `estado.json`, `fuente_precio` indica de dónde salió cada precio. Si aparece `base`, esos SKUs no traen impuesto en la API: comparar con el front y ajustar `ajuste_precio`.

## Probar en el computador

```
node generar-feeds.js                     # tiendas a las que les toca según su frecuencia
node generar-feeds.js papajohns           # solo una
node generar-feeds.js papajohns --forzar  # ignora la frecuencia
```

Los archivos quedan en `public/<slug>/`.

## Notas

- El cron de GitHub puede retrasarse algunos minutos en horas de alta demanda.
- Para tiendas grandes, programar la descarga en Meta/TikTok/Pinterest/Google **una vez al día** (no cada hora): el feed no cambia más seguido y así no se consume el ancho de banda de GitHub Pages (límite blando de 100 GB/mes y 1 GB por sitio; cada archivo debe pesar menos de 100 MB).
- GitHub desactiva los workflows programados de un repositorio sin commits durante 60 días; envía un correo antes y se reactiva con un clic.
- Si una ejecución falla, GitHub envía un correo al dueño del repositorio.

## Reseñas Merchant Center

Pestaña **Reseñas Merchant Center** de la app: genera el feed XML de calificaciones de productos de Google (esquema 2.4) con las reseñas aprobadas de la app nativa de VTEX `vtex.reviews-and-ratings`, leídas con la misma consulta pública de la página de producto (sin AppKey). Se actualiza cada 6 h.

```
https://<usuario>.github.io/<repositorio>/resenas/<slug>/resenas.xml
https://<usuario>.github.io/<repositorio>/resenas/<slug>/estado.json
```

Para agregar una tienda: en la pestaña de reseñas (modo administrador) pulsa **+ Agregar tienda** y pega la URL. El formulario revisa qué app de reseñas usa la tienda: si es la de VTEX con reseñas aprobadas, la agrega sola; si es un proveedor aprobado por Google (Yotpo, Trustvox, Bazaarvoice…), indica activarlo desde su panel; si es otra app, avisa que hace falta un conector. También se puede editar `resenas.json` a mano:

```json
{ "slug": "mitienda", "nombre": "Mi Tienda", "account": "mitiendaco", "dominio": "https://www.mitienda.com", "publicador": "Mi Tienda", "pais": "CO", "idioma": "es" }
```

Opcionales: `frecuencia_horas`, `favicon`, `activo: false`. Cada reseña lleva GTIN (EAN), marca, MPN (RefId) y el ID del SKU para que Google la asocie al producto. Google borra las reseñas que dejan de venir en el archivo; por eso, si VTEX devuelve menos de la mitad que la vez anterior, se conserva el feed anterior. Las reseñas sin texto no se envían (Google exige el comentario).

En Merchant Center: **Fuentes de datos → Fuentes de reseñas de productos → Añadir → enlace al archivo**, con descarga diaria. Google exige mínimo 50 reseñas en total.
