import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { hasMailWriteAccess } from '../app/utils/mail-write-access.ts'

const source = (path: string) => readFile(new URL(path, import.meta.url), 'utf8')

test('workspace roles expose mail composition only to roles with mail.write', () => {
  assert.equal(hasMailWriteAccess('owner'), true)
  assert.equal(hasMailWriteAccess('admin'), true)
  assert.equal(hasMailWriteAccess('member'), true)
  assert.equal(hasMailWriteAccess('viewer'), false)
  assert.equal(hasMailWriteAccess(null), false)
  assert.equal(hasMailWriteAccess('unknown'), false)
})

test('compose, reply, forward, and contact affordances follow the shared write access state', async () => {
  const [mailView, dock, palette, senderProfile, drafts] = await Promise.all([
    source('../app/components/MailView.vue'),
    source('../app/components/MailThreadActionDock.vue'),
    source('../app/components/CommandPalette.vue'),
    source('../app/components/SenderProfile.vue'),
    source('../app/components/DraftsView.vue'),
  ])

  assert.match(mailView, /v-if="canWriteMail && activeFolder !== 'Set Aside'"/u)
  assert.match(mailView, /v-if="canWriteMail && replyComposerOpen"/u)
  assert.match(mailView, /if \(key === 'r'\) \{\s*if \(!canWriteMail\.value\) return false/u)
  assert.match(dock, /state\.canWriteMail && !state\.replyComposerOpen/u)
  assert.match(dock, /state\.canWriteMail && state\.folder !== 'Trash'/u)
  assert.match(palette, /canWriteMail\.value \? \{/u)
  assert.match(palette, /if \(!canWriteMail\.value\) return/u)
  assert.match(senderProfile, /v-if="canWriteMail" class="sender-history-write"/u)
  assert.match(drafts, /v-if="canWriteMail" class="drafts-primary"/u)
  assert.match(drafts, /v-if="canWriteMail && composeOpen"/u)
  assert.match(drafts, /v-if="canWriteMail" :content="\$t\('drafts\.delete'\)"/u)
  assert.match(drafts, /if \(!canWriteMail\.value\) \{\s*try \{/u)
  assert.match(drafts, /<NDialog\s+:open="Boolean\(readOnlyDraft\)"/u)
  assert.match(drafts, /<NDialogClose as-child>/u)
  assert.match(drafts, /<DraftReadOnlyContent :nodes="readOnlyContent" \/>/u)
})
