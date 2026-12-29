import { createHash, randomBytes } from 'node:crypto'
import type { Token, Tokens } from 'marked' with { 'resolution-mode': 'import' }
import { ToolError } from '../mcp/args'

/**
 * Articles are stored as Lexical JSON in the CMS; the connector reads and writes them as Markdown.
 *
 * Nothing may get lost on the way: every block is converted back while reading, and one that would not
 * survive (a table with merged cells, a block this file does not know) is shown as a {{blokk:…}} marker,
 * which puts the original back when saving. Blocks that did not change keep their original JSON too.
 */

export type LexicalNode = { type: string; version?: number; children?: LexicalNode[]; [key: string]: unknown }
export type LexicalState = { root: LexicalNode }

const BOLD = 1, ITALIC = 2, STRIKE = 4, UNDERLINE = 8, CODE = 16, SUB = 32, SUP = 64, MARK = 128
const TAG_FORMATS: Record<string, number> = { b: BOLD, strong: BOLD, i: ITALIC, em: ITALIC, s: STRIKE, del: STRIKE, u: UNDERLINE, sub: SUB, sup: SUP, mark: MARK }
/** The new-tab setting of a link, written as its Markdown title. */
const NEW_TAB = 'új lapon'
const SEPARATOR = '<!-- -->'
const MARKER = /^\{\{blokk:([0-9a-f]{10})\}\}$/

const LANGUAGES = ['plaintext', 'bash', 'html', 'css', 'javascript', 'typescript', 'json', 'php', 'python', 'sql', 'yaml', 'nginx', 'markdown']
const LANGUAGE_ALIASES: Record<string, string> = { '': 'plaintext', text: 'plaintext', txt: 'plaintext', sh: 'bash', shell: 'bash', js: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript', yml: 'yaml', py: 'python', md: 'markdown' }

const objectId = () => randomBytes(12).toString('hex')
const kids = (node: LexicalNode) => node.children ?? []
const idOf = (value: unknown) => (value && typeof value === 'object' ? (value as { id: unknown }).id : value)

// ---- Meaning of a node: what the blog renders, without ids, versions and editor state -----------

type Meaning = unknown[]

function inlineMeaning(nodes: LexicalNode[]): Meaning {
  const out: Meaning = []
  const text = (value: string, format: number) => {
    const last = out[out.length - 1] as unknown[] | undefined
    if (last && last[0] === 't' && last[1] === format) last[2] = `${last[2]}${value}`
    else if (value) out.push(['t', format, value])
  }
  for (const node of nodes) {
    if (node.type === 'text') {
      String(node.text ?? '').split('\n').forEach((part, index) => { if (index > 0) out.push(['br']); text(part, Number(node.format || 0)) })
    } else if (node.type === 'linebreak') out.push(['br'])
    else if (node.type === 'link' || node.type === 'autolink') out.push(['a', linkTarget(node), Boolean((node.fields as { newTab?: boolean } | undefined)?.newTab), inlineMeaning(kids(node))])
    else out.push(['?', node])
  }
  return out
}

function linkTarget(node: LexicalNode): string {
  const fields = (node.fields ?? {}) as { url?: string; linkType?: string; doc?: { relationTo?: string; value?: unknown } }
  return fields.linkType === 'internal' ? `post:${String(idOf(fields.doc?.value))}` : String(fields.url ?? '')
}

function meaning(node: LexicalNode): Meaning {
  const align = typeof node.format === 'string' ? node.format : ''
  switch (node.type) {
    case 'paragraph': return ['p', align, Number(node.indent || 0), inlineMeaning(kids(node))]
    case 'heading': return [node.tag, align, inlineMeaning(kids(node))]
    case 'quote': return ['quote', align, inlineMeaning(kids(node))]
    case 'horizontalrule': return ['hr']
    case 'list': return [node.listType, node.listType === 'number' ? Number(node.start || 1) : 1, kids(node).map((item) => (kids(item).some((child) => child.type === 'list') ? ['li', kids(item).map(meaning)] : ['li', inlineMeaning(kids(item))]))]
    case 'upload': return ['img', node.relationTo, String(idOf(node.value))]
    case 'block': {
      const fields = (node.fields ?? {}) as { blockType?: string; code?: string; language?: string }
      return fields.blockType === 'code' ? ['code', fields.language || 'plaintext', fields.code ?? ''] : ['?', node]
    }
    case 'table': return ['table', kids(node).map((row) => kids(row).map((cell) => [Number(cell.headerState || 0), Number(cell.colSpan || 1), Number(cell.rowSpan || 1), kids(cell).map(meaning)]))]
    default: return ['?', node]
  }
}
const keyOf = (node: LexicalNode) => JSON.stringify(meaning(node))
const markerOf = (node: LexicalNode) => `{{blokk:${createHash('sha256').update(keyOf(node)).digest('hex').slice(0, 10)}}}`
/** The blog renders an empty paragraph as nothing. */
const isEmpty = (node: LexicalNode) => node.type === 'paragraph' && inlineMeaning(kids(node)).every((part) => (part as unknown[])[0] === 't' && String((part as unknown[])[2]).trim() === '')

export function plainText(node: LexicalNode | undefined): string {
  if (!node) return ''
  if (node.type === 'text') return String(node.text ?? '')
  if (node.type === 'linebreak') return '\n'
  if (node.type === 'block') return String((node.fields as { code?: string } | undefined)?.code ?? '')
  const inline = ['paragraph', 'heading', 'quote', 'listitem', 'link', 'autolink'].includes(node.type)
  return kids(node).map(plainText).join(inline ? '' : node.type === 'tablerow' ? ' | ' : '\n')
}

/** Every image (media id) and article (post id) the content refers to. */
export function references(state: LexicalState | null | undefined) {
  const media = new Set<string>()
  const posts = new Set<string>()
  const walk = (node: LexicalNode) => {
    if (node.type === 'upload') media.add(String(idOf(node.value)))
    if (node.type === 'link') { const target = linkTarget(node); if (target.startsWith('post:')) posts.add(target.slice(5)) }
    kids(node).forEach(walk)
  }
  if (state?.root) walk(state.root)
  return { media, posts }
}

// ---- Lexical → Markdown ----------------------------------------------------------------------------

const escapeText = (text: string) => text
  .replace(/[\\`*[\]~]/g, '\\$&')
  .replace(/<(?=[a-z/!?])/gi, '\\<')
  .replace(/&(?=#?\w+;)/g, '&amp;')
  .replace(/_/g, (char, at: number) => (/[\p{L}\p{N}]/u.test(text[at - 1] ?? '') && /[\p{L}\p{N}]/u.test(text[at + 1] ?? '') ? char : '\\_'))
const escapeLineStart = (line: string) => line.replace(/^(#{1,6}(?=\s|$)|[-+](?=\s|$)|---|>)/, '\\$1').replace(/^(\d+)([.)])(?=\s|$)/, '$1\\$2')

function codeSpan(text: string) {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(longest + 1)
  const pad = /^`|`$|^ .* $/.test(text) ? ' ' : ''
  return `${fence}${pad}${text}${pad}${fence}`
}

/** With `tags`, bold and italic are HTML tags: Markdown's ** does not close before a suffix („**(x)**ban”). */
function inlineMarkdown(nodes: LexicalNode[], tags: boolean): string {
  return nodes.map((node) => {
    if (node.type === 'linebreak') return '<br>'
    if (node.type === 'link' || node.type === 'autolink') {
      const target = linkTarget(node)
      const url = /[\s()<>]/.test(target) ? `<${target}>` : target
      const newTab = (node.fields as { newTab?: boolean } | undefined)?.newTab ? ` "${NEW_TAB}"` : ''
      return `[${inlineMarkdown(kids(node), tags)}](${url.replace(/&(?=#?\w+;)/g, '&amp;')}${newTab})`
    }
    if (node.type !== 'text') return ''
    const format = Number(node.format || 0)
    const [, before, body, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(String(node.text ?? '')) as RegExpExecArray
    if (!format) return escapeText(`${before}${body}${after}`).replace(/\n/g, '<br>')
    if (!body && !(format & CODE)) return before
    let out = format & CODE ? codeSpan(body) : escapeText(body).replace(/\n/g, '<br>')
    if (format & SUB) out = `<sub>${out}</sub>`
    if (format & SUP) out = `<sup>${out}</sup>`
    if (format & MARK) out = `<mark>${out}</mark>`
    if (format & UNDERLINE) out = `<u>${out}</u>`
    if (format & STRIKE) out = tags ? `<s>${out}</s>` : `~~${out}~~`
    if (format & ITALIC) out = tags ? `<em>${out}</em>` : `*${out}*`
    if (format & BOLD) out = tags ? `<strong>${out}</strong>` : `**${out}**`
    return `${before}${out}${after}`
  }).join('')
}

function listMarkdown(list: LexicalNode, tags: boolean): string {
  const ordered = list.listType === 'number'
  const lines: string[] = []
  let number = Number(list.start || 1)
  let width = 2
  for (const item of kids(list)) {
    const nested = kids(item).filter((child) => child.type === 'list')
    if (nested.length > 0) {
      for (const child of nested) lines.push(...listMarkdown(child, tags).split('\n').map((line) => `${' '.repeat(width)}${line}`))
      continue
    }
    const bullet = ordered ? `${number++}. ` : '- '
    width = bullet.length
    lines.push(`${bullet}${escapeLineStart(inlineMarkdown(kids(item), tags))}`)
  }
  return lines.join('\n')
}

function blockMarkdown(node: LexicalNode, tags: boolean): string {
  switch (node.type) {
    case 'paragraph': return escapeLineStart(inlineMarkdown(kids(node), tags))
    case 'heading': return `${'#'.repeat(Number(String(node.tag).slice(1)))} ${inlineMarkdown(kids(node), tags)}`
    case 'quote': return `> ${escapeLineStart(inlineMarkdown(kids(node), tags))}`
    case 'horizontalrule': return '---'
    case 'list': return listMarkdown(node, tags)
    case 'upload': return `![](media:${String(idOf(node.value))})`
    case 'block': {
      const { code = '', language } = (node.fields ?? {}) as { code?: string; language?: string }
      const fence = '`'.repeat(Math.max(3, ...(code.match(/`+/g) ?? []).map((run) => run.length + 1)))
      return `${fence}${language && language !== 'plaintext' ? language : ''}\n${code}\n${fence}`
    }
    case 'table': {
      const rows = kids(node).map((row) => `| ${kids(row).map((cell) => kids(cell).map((part) => inlineMarkdown(kids(part), tags)).join('<br>').replace(/\|/g, '\\|')).join(' | ')} |`)
      return [rows[0], `|${' --- |'.repeat(kids(kids(node)[0] ?? { type: '' }).length)}`, ...rows.slice(1)].join('\n')
    }
    default: return ''
  }
}

export async function toMarkdown(state: LexicalState | null | undefined): Promise<{ markdown: string; preserved: Array<{ marker: string; type: string; text: string }> }> {
  const blocks = state?.root ? kids(state.root).filter((node) => !isEmpty(node)) : []
  const preserved: Array<{ marker: string; type: string; text: string }> = []
  const parts: string[] = []
  for (const node of blocks) {
    const key = keyOf(node)
    let text: string | null = null
    for (const tags of [false, true]) {
      const candidate = blockMarkdown(node, tags)
      const back = candidate ? await parse(candidate).catch(() => []) : []
      if (back.length === 1 && keyOf(back[0]) === key) { text = candidate; break }
    }
    if (text === null) {
      text = markerOf(node)
      preserved.push({ marker: text, type: node.type, text: plainText(node).slice(0, 2000) })
    }
    parts.push(text)
  }
  // Two lists of the same kind in a row would read as one.
  const joined = parts.reduce((all, part, index) => (index === 0 ? part : `${all}\n\n${blocks[index].type === 'list' && blocks[index].listType === blocks[index - 1].listType ? `${SEPARATOR}\n\n` : ''}${part}`), '')
  const whole = await parse(joined, blocks).catch(() => [])
  const same = whole.length === blocks.length && whole.every((node, index) => keyOf(node) === keyOf(blocks[index]))
  return { markdown: same ? joined : parts.join(`\n\n${SEPARATOR}\n\n`), preserved }
}

// ---- Markdown → Lexical ----------------------------------------------------------------------------

const textNode = (text: string, format: number): LexicalNode => ({ type: 'text', version: 1, text, format, mode: 'normal', style: '', detail: 0 })
const element = (type: string, children: LexicalNode[], extra: Record<string, unknown> = {}): LexicalNode => ({ type, version: 1, format: '', indent: 0, direction: null, children, ...extra })
const paragraph = (children: LexicalNode[]) => element('paragraph', children, { textFormat: 0, textStyle: '' })
const ENTITIES: Record<string, string> = { nbsp: '\u00a0', amp: '&', lt: '<', gt: '>', quot: '"' }
const decode = (text: string) => text.replace(/&(nbsp|amp|lt|gt|quot);/g, (_all, name: string) => ENTITIES[name]).replace(/&#39;/g, "'")

function linkNode(href: string, title: string | null | undefined, children: LexicalNode[]): LexicalNode {
  const url = decode(href)
  const post = /^post:(\d+)$/.exec(url)
  if (!post && !/^(https?:\/\/\S|mailto:\S|tel:\S|#|\/(?!\/))/i.test(url)) throw new ToolError(`Not a usable link: "${url}". Use a full https:// address, a site path ("/arak/"), mailto:, tel:, or post:<id> for another article.`)
  return {
    type: 'link', version: 3, id: objectId(), format: '', indent: 0, direction: null, children,
    fields: post ? { linkType: 'internal', newTab: title === NEW_TAB, doc: { relationTo: 'posts', value: Number(post[1]) } } : { linkType: 'custom', newTab: title === NEW_TAB, url },
  }
}

function inlineNodes(tokens: Token[], format = 0): LexicalNode[] {
  const out: LexicalNode[] = []
  let tagged = 0
  for (const token of tokens as Array<Tokens.Generic>) {
    const current = format | tagged
    switch (token.type) {
      case 'text': case 'escape': {
        const text = decode(String(token.type === 'escape' ? token.text : token.raw)).replace(/ *\n */g, ' ')
        if (text) out.push(textNode(text, current))
        break
      }
      case 'strong': out.push(...inlineNodes(token.tokens ?? [], current | BOLD)); break
      case 'em': out.push(...inlineNodes(token.tokens ?? [], current | ITALIC)); break
      case 'del': out.push(...inlineNodes(token.tokens ?? [], current | STRIKE)); break
      case 'codespan': out.push(textNode(String(token.text), current | CODE)); break
      case 'br': out.push({ type: 'linebreak', version: 1 }); break
      case 'link': out.push(linkNode(String(token.href), token.title as string | null, inlineNodes(token.tokens ?? [], current))); break
      case 'image': throw new ToolError('An image must stand alone in its own paragraph: ![](media:<id>).')
      case 'html': {
        const raw = String(token.raw).trim()
        if (/^<br\s*\/?>$/i.test(raw)) { out.push({ type: 'linebreak', version: 1 }); break }
        if (/^<!--[\s\S]*-->$/.test(raw)) break
        const tag = /^<(\/?)([a-z]+)>$/i.exec(raw)
        const bit = tag ? TAG_FORMATS[tag[2].toLowerCase()] : undefined
        if (!tag || !bit) throw new ToolError(`HTML is not supported in articles: ${raw.slice(0, 80)}. Allowed tags: <br>, <u>, <mark>, <sub>, <sup>, <strong>, <em>, <s>. To show a tag as text, put it in \`code\`.`)
        tagged = tag[1] ? tagged & ~bit : tagged | bit
        break
      }
      default: throw new ToolError(`Not supported in article text: ${token.type} ("${String(token.raw).slice(0, 60)}").`)
    }
  }
  return out
}

function listNode(token: Tokens.List, depth = 0): LexicalNode {
  const items: LexicalNode[] = []
  let value = Number(token.start || 1)
  const start = value
  for (const item of token.items) {
    if (item.task) throw new ToolError('Checklists ("- [ ]") are not supported in articles; use a plain list.')
    let own: LexicalNode[] = []
    const nested: LexicalNode[] = []
    for (const part of item.tokens as Array<Tokens.Generic>) {
      if (part.type === 'space') continue
      if (part.type === 'list') { nested.push(listNode(part as Tokens.List, depth + 1)); continue }
      if ((part.type !== 'text' && part.type !== 'paragraph') || nested.length > 0) throw new ToolError(`A list item can only hold text and nested lists: "${item.raw.trim().slice(0, 80)}".`)
      const inline = inlineNodes(part.tokens ?? [])
      own = own.length > 0 ? [...own, { type: 'linebreak', version: 1 }, { type: 'linebreak', version: 1 }, ...inline] : inline
    }
    if (own.length > 0 || nested.length === 0) items.push(element('listitem', own, { value: value++, indent: depth }))
    for (const child of nested) items.push(element('listitem', [child], { value, indent: depth }))
  }
  return element('list', items, { listType: token.ordered ? 'number' : 'bullet', tag: token.ordered ? 'ol' : 'ul', start })
}

function quoteNode(token: Tokens.Blockquote): LexicalNode {
  const children: LexicalNode[] = []
  for (const part of token.tokens as Array<Tokens.Generic>) {
    if (part.type === 'space') continue
    if (part.type !== 'paragraph' && part.type !== 'text') throw new ToolError('A quote can only hold text.')
    if (children.length > 0) children.push({ type: 'linebreak', version: 1 }, { type: 'linebreak', version: 1 })
    children.push(...inlineNodes(part.tokens ?? []))
  }
  return element('quote', children)
}

function blockNodes(token: Tokens.Generic, byMarker: Map<string, LexicalNode>): LexicalNode[] {
  switch (token.type) {
    case 'space': case 'def': return []
    case 'hr': return [{ type: 'horizontalrule', version: 1 }]
    case 'heading': {
      const depth = Number(token.depth)
      if (depth === 1) throw new ToolError('The article title is a separate field; headings in the content start at "## ".')
      if (depth > 4) throw new ToolError('Headings can be "## ", "### " or "#### ".')
      return [element('heading', inlineNodes(token.tokens ?? []), { tag: `h${depth}` })]
    }
    case 'paragraph': case 'text': {
      const marker = MARKER.exec(String(token.raw).trim())
      if (marker) {
        const original = byMarker.get(marker[0])
        if (!original) throw new ToolError(`${marker[0]} is not in the saved article. These markers only work in the article they were read from; read it again with blog_get_article.`)
        return [original]
      }
      const parts = (token.tokens ?? []) as Array<Tokens.Generic>
      if (parts.some((part) => part.type === 'image') && parts.every((part) => part.type === 'image' || (part.type === 'text' && part.raw.trim() === ''))) {
        return parts.filter((part) => part.type === 'image').map((part) => {
          const id = /^media:(\d+)$/.exec(String(part.href))
          if (!id) throw new ToolError(`Images are referred to by their id: ![](media:<id>). Upload "${String(part.href).slice(0, 100)}" first with blog_upload_image, or look it up with blog_list_images.`)
          return { type: 'upload', version: 3, id: objectId(), format: '', relationTo: 'media', value: Number(id[1]), fields: null }
        })
      }
      return [paragraph(inlineNodes(parts))]
    }
    case 'list': return [listNode(token as Tokens.List)]
    case 'blockquote': return [quoteNode(token as Tokens.Blockquote)]
    case 'code': {
      const given = String(token.lang ?? '').trim().split(/\s+/)[0].toLowerCase()
      const language = LANGUAGE_ALIASES[given] ?? given
      if (!LANGUAGES.includes(language)) throw new ToolError(`Unknown code language "${given}". Available: ${LANGUAGES.join(', ')}.`)
      return [{ type: 'block', version: 2, format: '', fields: { id: objectId(), blockType: 'code', blockName: '', code: String(token.text), language } }]
    }
    case 'table': {
      const table = token as Tokens.Table
      const row = (cells: Tokens.TableCell[], headerState: number) => element('tablerow', cells.map((cell) => element('tablecell', [paragraph(inlineNodes(cell.tokens))], { colSpan: 1, rowSpan: 1, headerState, backgroundColor: null })))
      return [element('table', [row(table.header, 1), ...table.rows.map((cells) => row(cells, 0))])]
    }
    case 'html':
      if (/^(\s*<!--[\s\S]*?-->\s*)+$/.test(String(token.raw))) return []
      throw new ToolError(`HTML blocks are not supported in articles: ${String(token.raw).trim().slice(0, 80)}. Use Markdown; HTML code goes into a \`\`\`html block.`)
    default: throw new ToolError(`Not supported in articles: ${token.type}.`)
  }
}

async function parse(markdown: string, previous: LexicalNode[] = []): Promise<LexicalNode[]> {
  const { Marked } = await import('marked')
  // Bare addresses stay text, as in the editor: a link is written [text](url) or <url>.
  const marked = new Marked({ gfm: true, tokenizer: { url: () => undefined } })
  const byMarker = new Map(previous.map((node) => [markerOf(node), node]))
  return (marked.lexer(markdown) as Array<Tokens.Generic>).flatMap((token) => blockNodes(token, byMarker))
}

/** Markdown to the CMS's format. Blocks that did not change since `previous` are taken from there as they were. */
export async function toLexical(markdown: string, previous?: LexicalState | null): Promise<LexicalState> {
  const old = previous?.root ? kids(previous.root) : []
  const nodes = await parse(markdown, old)
  if (nodes.length === 0) throw new ToolError('The content is empty.')
  const unused = new Map<string, LexicalNode[]>()
  for (const node of old) unused.set(keyOf(node), [...(unused.get(keyOf(node)) ?? []), node])
  return { root: element('root', nodes.map((node) => unused.get(keyOf(node))?.shift() ?? node)) }
}
