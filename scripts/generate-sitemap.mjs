/**
 * Build-time SEO artifacts generator. Writes into dist/ after `vite build`:
 *
 * - sitemap.xml: home plus one URL per municipality. The municipality list is
 *   shared with the app (src/data/municipalities.json) and merged with the
 *   names returned by the public COF Cádiz endpoint.
 * - municipio/<id>/index.html: one static page per municipality with its own
 *   title, description, canonical, Open Graph tags, JSON-LD and basic content.
 *   GitHub Pages serves them with HTTP 200, without depending on JavaScript.
 * - 404.html: SPA fallback for unknown paths, marked `noindex` so Google does
 *   not index it.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const distDir = path.join(rootDir, 'dist')

const SITE_BASE_URL = 'https://jlnarvaez.github.io'
const SITE_BASE_PATH = '/farmacias-guardia-cadiz'
const SITE_NAME = 'Farmacias de Guardia Cádiz'

const ENDPOINT = 'https://www.cofcadiz.es/wp-json/vcomm/v1/farmacias/guardia'

/** Same slug rules and aliases as src/domain/municipality.ts. */
const ALIASES = {
  benamahoma: 'benamahoma-grazalema',
  'benamahoma-grazalema': 'benamahoma-grazalema',
}

function moveToArticleFirst(value) {
  const match = /^(.+),\s*(el|la|los|las)$/i.exec(value.trim())
  if (!match) return null
  return `${match[2].toLowerCase()} ${match[1].trim()}`
}

function toMunicipalityId(rawName) {
  let name = rawName.trim()
  const reordered = moveToArticleFirst(name)
  if (reordered) name = reordered
  const folded = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return ALIASES[folded] ?? folded
}

function toDisplayName(rawName) {
  let name = rawName.trim().replace(/\s+/g, ' ')
  const reordered = moveToArticleFirst(name)
  if (reordered) name = reordered.charAt(0).toUpperCase() + reordered.slice(1)
  if (name === name.toUpperCase()) {
    name = name
      .toLowerCase()
      .replace(/(^|[\s-])(\p{L})/gu, (_, prefix, letter) => prefix + letter.toUpperCase())
  }
  return name
}

function madridToday() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date())
  const value = (type) => parts.find((part) => part.type === type)?.value ?? ''
  return `${value('year')}-${value('month')}-${value('day')}`
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function fetchTodayPharmacies(date) {
  const url = new URL(ENDPOINT)
  url.searchParams.set('estilo', 'completo')
  url.searchParams.set('servicios', '')
  url.searchParams.set('tipo', '')
  url.searchParams.set('orden', 'soe DESC,hora_entrada ASC')
  url.searchParams.set('b', '')
  url.searchParams.set('limit', '1000')
  url.searchParams.set('fecha', date)

  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) throw new Error(`status ${response.status}`)
    const payload = await response.json()
    return Array.isArray(payload.informacion) ? payload.informacion : []
  } catch (cause) {
    console.warn(`static pages: COF endpoint unavailable (${cause.message}); using empty pharmacy lists`)
    return []
  }
}

function groupPharmaciesByMunicipality(records, sharedNames, municipalities) {
  const bySlug = new Map()

  for (const record of records) {
    const contacts = Array.isArray(record.contactos_profesionales)
      ? record.contactos_profesionales
      : []
    const contact = contacts.find((c) => c?.direccion) ?? contacts[0] ?? {}
    const rawMunicipality = contact.municipio ?? record.zona_guardia
    if (typeof rawMunicipality !== 'string' || !rawMunicipality.trim()) continue

    const slug = toMunicipalityId(rawMunicipality)
    if (!municipalities.has(slug)) {
      municipalities.set(slug, sharedNames[slug] ?? toDisplayName(rawMunicipality))
    }

    if (!bySlug.has(slug)) bySlug.set(slug, new Map())
    const pharmacies = bySlug.get(slug)
    const soe = String(record.soe ?? '')
    const schedules = Array.isArray(record.horarios)
      ? record.horarios.map((h) => h?.tipo).filter(Boolean)
      : []

    const existing = pharmacies.get(soe)
    if (existing) {
      for (const tipo of schedules) existing.schedules.add(tipo)
    } else {
      pharmacies.set(soe, {
        name: record.nombre || record.nombre_fiscal || 'Farmacia',
        address: contact.direccion ?? '',
        phone: contact.telefono ?? '',
        schedules: new Set(schedules),
      })
    }
  }

  return bySlug
}

function upsertMeta(html, attribute, key, value) {
  const pattern = new RegExp(
    `<meta\\s+[^>]*${attribute}="${escapeRegExp(key)}"[^>]*>`,
    'i',
  )
  const tag = `    <meta ${attribute}="${key}" content="${escapeHtml(value)}" />`
  if (pattern.test(html)) return html.replace(pattern, tag)
  return html.replace('</head>', `${tag}\n  </head>`)
}

function buildMunicipalityHtml(template, municipality, pharmacies, todayLabel) {
  const { slug, name } = municipality
  const title = `Farmacias de guardia hoy en ${name} | Abiertas ahora`
  const description =
    `Farmacias de guardia hoy en ${name} (Cádiz): cuál está abierta ` +
    'ahora mismo, horario de cierre, teléfono, dirección en el mapa y la próxima ' +
    'farmacia en abrir. Actualizado en tiempo real.'
  const canonical = `${SITE_BASE_URL}${SITE_BASE_PATH}/municipio/${slug}/`

  let html = template
  html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtml(title)}</title>`)
  html = upsertMeta(html, 'name', 'description', description)
  html = upsertMeta(html, 'property', 'og:title', title)
  html = upsertMeta(html, 'property', 'og:description', description)
  html = upsertMeta(html, 'property', 'og:url', canonical)
  html = upsertMeta(html, 'name', 'twitter:title', title)
  html = upsertMeta(html, 'name', 'twitter:description', description)
  html = html.replace(
    /<link\s+rel="canonical"[^>]*>/i,
    `<link rel="canonical" href="${escapeHtml(canonical)}" />`,
  )

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebPage',
        name: title,
        description,
        url: canonical,
        inLanguage: 'es-ES',
        isPartOf: {
          '@type': 'WebSite',
          name: SITE_NAME,
          url: `${SITE_BASE_URL}${SITE_BASE_PATH}/`,
        },
      },
      ...(pharmacies.length > 0
        ? [
            {
              '@type': 'ItemList',
              name: `Farmacias de guardia en ${name}`,
              numberOfItems: pharmacies.length,
              itemListElement: pharmacies.map((pharmacy, index) => ({
                '@type': 'ListItem',
                position: index + 1,
                name: pharmacy.name,
              })),
            },
          ]
        : []),
    ],
  }
  const jsonLdTag = `<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>`
  html = html.replace('</head>', `    ${jsonLdTag}\n  </head>`)

  const pharmacyItems = pharmacies
    .map((pharmacy) => {
      const parts = []
      if (pharmacy.address) parts.push(`Dirección: ${escapeHtml(pharmacy.address)}`)
      if (pharmacy.phone) {
        parts.push(
          `Teléfono: <a href="tel:${escapeHtml(pharmacy.phone)}">${escapeHtml(pharmacy.phone)}</a>`,
        )
      }
      const schedules = [...pharmacy.schedules]
      if (schedules.length > 0) parts.push(`Turno: ${escapeHtml(schedules.join(', '))}`)
      return `<li><strong>${escapeHtml(pharmacy.name)}</strong>${parts.length ? ` — ${parts.join('. ')}` : ''}</li>`
    })
    .join('\n')

  const content = `<main style="font-family:system-ui,sans-serif;line-height:1.5;max-width:640px;margin:0 auto;padding:24px 16px;color:#222">
<h1>Farmacias de guardia hoy en ${escapeHtml(name)}</h1>
<p>${escapeHtml(todayLabel)}</p>
<p>${escapeHtml(description)}</p>
<h2>Farmacias de guardia en ${escapeHtml(name)}</h2>
${
  pharmacies.length > 0
    ? `<ul>${pharmacyItems}</ul>`
    : '<p>No hay farmacias de guardia listadas en este momento. Vuelve a consultar en unos minutos.</p>'
}
<p><a href="${SITE_BASE_PATH}/">Ver todos los municipios de Cádiz</a></p>
<p style="font-size:12px;color:#666">Datos procedentes de cofcadiz.es. Esta web no es una fuente oficial.</p>
</main>`

  if (!html.includes('<div id="root"></div>')) {
    throw new Error('dist/index.html does not contain <div id="root"></div>')
  }
  return html.replace('<div id="root"></div>', `<div id="root">${content}</div>`)
}

async function main() {
  const sharedNames = JSON.parse(
    await readFile(path.join(rootDir, 'src', 'data', 'municipalities.json'), 'utf8'),
  )
  const municipalities = new Map(Object.entries(sharedNames))

  const today = madridToday()
  const records = await fetchTodayPharmacies(today)
  const pharmaciesByMunicipality = groupPharmaciesByMunicipality(
    records,
    sharedNames,
    municipalities,
  )

  const sorted = [...municipalities.entries()]
    .map(([slug, name]) => ({ slug, name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'es'))

  // Fix relative favicon in the template so nested pages load it too.
  let homeHtml = await readFile(path.join(distDir, 'index.html'), 'utf8')
  homeHtml = homeHtml.replace(
    /<link\s+rel="icon"[^>]*>/i,
    `<link rel="icon" type="image/svg+xml" href="${SITE_BASE_PATH}/favicon.svg" />`,
  )
  await writeFile(path.join(distDir, 'index.html'), homeHtml, 'utf8')

  const todayLabel = new Intl.DateTimeFormat('es-ES', {
    timeZone: 'Europe/Madrid',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date())

  for (const municipality of sorted) {
    const pharmacyMap = pharmaciesByMunicipality.get(municipality.slug)
    const pharmacies = pharmacyMap ? [...pharmacyMap.values()] : []
    const html = buildMunicipalityHtml(homeHtml, municipality, pharmacies, todayLabel)
    const dir = path.join(distDir, 'municipio', municipality.slug)
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'index.html'), html, 'utf8')
  }

  const base = `${SITE_BASE_URL}${SITE_BASE_PATH}`
  const lastmod = new Date().toISOString().slice(0, 10)
  const urls = [
    { loc: `${base}/`, changefreq: 'hourly', priority: '1.0' },
    ...sorted.map(({ slug }) => ({
      loc: `${base}/municipio/${slug}/`,
      changefreq: 'hourly',
      priority: '0.8',
    })),
  ]

  const sitemap = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((url) =>
      [
        '  <url>',
        `    <loc>${url.loc}</loc>`,
        `    <lastmod>${lastmod}</lastmod>`,
        `    <changefreq>${url.changefreq}</changefreq>`,
        `    <priority>${url.priority}</priority>`,
        '  </url>',
      ].join('\n'),
    ),
    '</urlset>',
    '',
  ].join('\n')

  await writeFile(path.join(distDir, 'sitemap.xml'), sitemap, 'utf8')

  const notFoundHtml = homeHtml.replace(
    /<meta\s+name="robots"\s+content="[^"]*"\s*\/?>/i,
    '<meta name="robots" content="noindex, follow" />',
  )
  await writeFile(path.join(distDir, '404.html'), notFoundHtml, 'utf8')

  console.log(
    `static pages: wrote ${sorted.length} municipality pages, sitemap (${urls.length} URLs) and noindex 404.html`,
  )
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
