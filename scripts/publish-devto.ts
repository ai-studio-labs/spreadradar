/**
 * Publish (or draft) a markdown article on dev.to via the Forem API.
 *
 *   DEVTO_API_KEY=... npx tsx scripts/publish-devto.ts <file.md>            # create as DRAFT
 *   DEVTO_API_KEY=... npx tsx scripts/publish-devto.ts <file.md> --yes      # create PUBLISHED
 *   DEVTO_API_KEY=... npx tsx scripts/publish-devto.ts <file.md> --id N     # update existing
 *
 * <file.md> frontmatter: title, description, tags (comma-separated, ≤4), canonical_url, published.
 * Default is a draft even if frontmatter says published:true — only --yes goes live,
 * and it always confirms the resulting live URL.
 */
import { readFileSync } from 'node:fs'

interface Frontmatter { title: string; description: string; tags: string[]; canonical_url: string; published: boolean }

function parseFrontmatter(raw: string): { fm: Frontmatter; body: string } {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?/)
  if (!m) throw new Error('file must start with --- frontmatter ---')
  const fields: Record<string, string> = {}
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^(\w+):\s*(.*)$/)
    if (kv) fields[kv[1]] = kv[2].trim()
  }
  const tags = (fields.tags ?? '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean)
  if (!fields.title) throw new Error('frontmatter missing title')
  if (tags.length === 0) throw new Error('frontmatter missing tags')
  if (tags.length > 4) throw new Error(`dev.to allows max 4 tags, got ${tags.length}`)
  if (!/^[\w#+]+$/.test(tags.join(''))) throw new Error(`dev.to tags must be alphanumeric: ${tags.join(',')}`)
  return {
    fm: {
      title: fields.title,
      description: fields.description ?? '',
      tags,
      canonical_url: fields.canonical_url ?? '',
      published: fields.published === 'true',
    },
    body: raw.slice(m[0].length),
  }
}

const fileIdx = process.argv.findIndex((a) => a.endsWith('.md'))
const file = fileIdx >= 0 ? process.argv[fileIdx] : undefined
if (!file) throw new Error('usage: npx tsx scripts/publish-devto.ts <file.md> [--yes] [--id N]')
const yes = process.argv.includes('--yes')
const idIdx = process.argv.indexOf('--id')
const id = idIdx >= 0 ? process.argv[idIdx + 1] : undefined

const apiKey = process.env.DEVTO_API_KEY ?? ''
if (!apiKey) throw new Error('set DEVTO_API_KEY (dev.to Settings → Extensions → API key)')

const { fm, body } = parseFrontmatter(readFileSync(file, 'utf8'))
// Guardrail: without --yes the article is ALWAYS a draft, regardless of frontmatter.
const published = yes && fm.published

const payload = {
  article: {
    title: fm.title,
    body_markdown: body,
    description: fm.description,
    tags: fm.tags,
    canonical_url: fm.canonical_url || undefined,
    published,
  },
}

const url = id ? `https://dev.to/api/articles/${id}` : 'https://dev.to/api/articles'
const res = await fetch(url, {
  method: id ? 'PUT' : 'POST',
  headers: { 'api-key': apiKey, 'content-type': 'application/json' },
  body: JSON.stringify(payload),
})
const out = (await res.json()) as { id?: number; url?: string; error?: string }
if (!res.ok || out.error) throw new Error(`dev.to API failed: ${res.status} ${out.error ?? ''}`.trim())
console.log(JSON.stringify({ id: out.id, url: out.url, published }, null, 2))
