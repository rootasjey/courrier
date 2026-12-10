# Translation files

Courrier uses `nuxt-i18n-micro` with French (`fr`) and English (`en`). Keep the
translation keys unchanged and group shared messages by product domain under
`locales/domains/<domain>/<locale>.json`:

- `core`: navigation, shared actions, settings, activity, palette, and MFA
- `mail`: inbox, contacts, drafts, senders, tags, and message actions
- `workspace`: account and workspace management
- `admin`: platform administration

Each domain file keeps its existing top-level namespaces (for example,
`mail`, `contacts`, or `admin`), so component keys such as `mail.search` remain
stable. Add each domain directory to `i18n.additionalTranslationDirs` in
`nuxt.config.ts` when adding a domain. Leave `locales/<locale>.json` for
application-wide additions that do not yet belong to a domain; it is merged
after the domain directories.

Page-specific messages stay in
`locales/pages/<route-name>/<locale>.json`. For the admin route, the global
`admin` namespace and `locales/pages/admin/<locale>.json` intentionally have
overlapping keys. `nuxt-i18n-micro` deep-merges page messages over the global
dictionary, so the page-specific value wins on a conflict. Preserve that file
location and priority when editing admin copy.

The configured `translationPayloads.mode: 'source'`, bounded cache,
build-versioned `apiBaseUrl`, and `/_locales/**` no-store response policy are
part of the Cloudflare Worker loading setup. Keep these settings intact when
changing the translation layout.

## Loading check

To compare the complete JSON served for every generated page and both locales
with the merged source files, first start the local Nuxt server:

```sh
npm run dev -- --host 127.0.0.1 --port 3030
```

Then, in another terminal, run:

```sh
npm run check:i18n -- http://127.0.0.1:3030
```

The check compares each page payload with the global domain files plus its
page-specific file, checks French/English key and interpolation parity,
verifies configured shared-route links and the `no-store` header, and checks
missing-key behavior. Courrier does not configure `fallbackLocale` globally or
per locale; the module therefore returns the missing key itself, and does not
silently substitute another language. The check exercises this fallback rule
through the module's public core API. It validates local development loading;
the Cloudflare preset build remains a separate check, and no production Worker
or remote Cloudflare resource is contacted.
