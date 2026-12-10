import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BaseI18n } from '@i18n-micro/core'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const baseUrl = new URL(process.argv[2] ?? 'http://127.0.0.1:3000')
const locales = ['fr', 'en']
const sections = ['core', 'mail', 'workspace', 'admin']

async function readJson(filePath) {
  return JSON.parse(await readFile(path.join(projectRoot, filePath), 'utf8'))
}

function merge(target, source) {
  for (const [key, value] of Object.entries(source)) {
    if (
      value && typeof value === 'object' && !Array.isArray(value)
      && target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])
    ) {
      merge(target[key], value)
    } else {
      target[key] = value
    }
  }
  return target
}

function flatten(value, prefix = '', entries = new Map()) {
  for (const [key, child] of Object.entries(value)) {
    const fullKey = prefix ? `${prefix}.${key}` : key
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      flatten(child, fullKey, entries)
    } else {
      entries.set(fullKey, child)
    }
  }
  return entries
}

function placeholders(value) {
  return new Set([...value.matchAll(/\{([^{}]+)\}/g)].map(match => match[1]))
}

function assertPlaceholdersMatch(french, english) {
  const fr = flatten(french)
  const en = flatten(english)
  assert.deepEqual([...fr.keys()].sort(), [...en.keys()].sort(), 'FR/EN translation keys differ')
  for (const [key, value] of fr) {
    if (typeof value !== 'string' || typeof en.get(key) !== 'string') continue
    assert.deepEqual(
      [...placeholders(value)].sort(),
      [...placeholders(en.get(key))].sort(),
      `FR/EN interpolation arguments differ for ${key}`
    )
  }
  return fr.size
}

const generatedConfig = await readFile(path.join(projectRoot, '.nuxt/i18n.config.mjs'), 'utf8')
const configJson = generatedConfig.match(/const __privateConfig = (\{[^\n]*\})/)?.[1]
assert.ok(configJson, 'Nuxt i18n config is missing; start the Nuxt dev server first')
const config = JSON.parse(configJson)
assert.ok(config.apiBaseUrl, 'Nuxt i18n apiBaseUrl is missing')
assert.equal(config.fallbackLocale, undefined, 'A global fallback locale was added; review this test expectation')
for (const locale of config.locales) {
  assert.equal(locale.fallbackLocale, undefined, `${locale.code} has an unexpected locale fallback`)
}

const pagesDirectory = path.join(projectRoot, '.nuxt/i18n-source/pages')
const pageRoutes = (await readdir(pagesDirectory, { withFileTypes: true }))
  .filter(entry => entry.isDirectory())
  .map(entry => entry.name)
  .sort()
assert.ok(pageRoutes.length > 0, 'No generated page translation buckets were found')
const linkedRoutes = config.routesLocaleLinks ?? {}
const routes = [...new Set([...pageRoutes, ...Object.keys(linkedRoutes)])].sort()

const globalByLocale = new Map()
for (const locale of locales) {
  const dictionary = {}
  for (const section of sections) {
    merge(dictionary, await readJson(`locales/domains/${section}/${locale}.json`))
  }
  merge(dictionary, await readJson(`locales/${locale}.json`))
  globalByLocale.set(locale, dictionary)
}
const keyCount = assertPlaceholdersMatch(globalByLocale.get('fr'), globalByLocale.get('en'))

const pageFiles = new Map()
for (const route of routes) {
  for (const locale of locales) {
    const file = path.join(projectRoot, 'locales/pages', route, `${locale}.json`)
    try {
      pageFiles.set(`${route}:${locale}`, JSON.parse(await readFile(file, 'utf8')))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      pageFiles.set(`${route}:${locale}`, {})
    }
  }
}

let checkedPayloads = 0
for (const locale of locales) {
  for (const route of routes) {
    const response = await fetch(new URL(`/${config.apiBaseUrl}/${route}/${locale}/data.json`, baseUrl))
    assert.equal(response.status, 200, `${route}/${locale} returned HTTP ${response.status}`)
    assert.match(response.headers.get('cache-control') ?? '', /no-store/i, `${route}/${locale} cache policy changed`)

    const linkedRoute = linkedRoutes[route] ?? route
    const expected = merge(
      structuredClone(globalByLocale.get(locale)),
      pageFiles.get(`${linkedRoute}:${locale}`) ?? {}
    )
    assert.deepEqual(await response.json(), expected, `${route}/${locale} payload differs from merged sources`)
    checkedPayloads++
  }
}

for (const [route, linkedRoute] of Object.entries(linkedRoutes)) {
  assert.ok(pageRoutes.includes(linkedRoute), `Linked target ${linkedRoute} is not a generated page`)
}

class FallbackProbe extends BaseI18n {
  getLocale() { return 'fr' }
  getFallbackLocale() { return 'fr' }
  getRoute() { return 'login' }
}
const fallbackProbe = new FallbackProbe({ missingWarn: false })
fallbackProbe.loadTranslationsCore('fr', globalByLocale.get('fr'), false, 'login')
assert.equal(fallbackProbe.t('translation.key.that.does.not.exist'), 'translation.key.that.does.not.exist')
assert.equal(fallbackProbe.has('translation.key.that.does.not.exist'), false)

console.log(`i18n loading check passed: ${checkedPayloads} route/locale payloads match merged sources (${keyCount} shared keys); linked routes and missing-key behavior verified.`)
