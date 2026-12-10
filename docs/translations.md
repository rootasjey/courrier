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
