import assert from 'node:assert/strict'
import test from 'node:test'
import { references, toLexical, toMarkdown, type LexicalNode } from '../src/blog/lexical'

const text = (value: string, format = 0): LexicalNode => ({ type: 'text', version: 1, text: value, format })
const block = (type: string, children: LexicalNode[], extra: Record<string, unknown> = {}): LexicalNode => ({ type, version: 1, format: '', indent: 0, children, ...extra })
const state = (...children: LexicalNode[]) => ({ root: block('root', children) })

test('Markdown survives the round trip through the CMS format', async () => {
  const markdown = [
    'Bevezető **félkövér**, *dőlt*, ~~áthúzott~~, `kód`, <u>aláhúzott</u> és x<sup>2</sup>.<br>Új sor, snake_case, 5 < 6.',
    '## Fejezet', '### Alfejezet',
    '- egy\n- kettő\n  - beágyazott\n- három', '3. harmadik\n4. negyedik',
    '> Idézet **kiemeléssel**',
    '| Név | Ár |\n| --- | --- |\n| A \\| B | **99 990 Ft** |',
    '![](media:12)', '---', '```html\n<b>\n```',
    '[külső](https://example.com/?a=1&b=2), [belső](/arak/), [cikk](post:7) és [új lap](https://example.com "új lapon")',
  ].join('\n\n')
  const content = await toLexical(markdown)
  assert.equal((await toMarkdown(content)).markdown, markdown)
  assert.deepEqual([...references(content).media], ['12'])
  assert.deepEqual([...references(content).posts], ['7'])
})

test('text that looks like Markdown stays text', async () => {
  for (const value of ['# nem címsor', '1. nem lista', '- nem lista', '*csillag* és _vonás_', '[x](y)', '<b>nem tag</b>', '&nbsp;', 'a\\*b', 'https://vizitor.hu', '~~x~~', '> x']) {
    const original = state(block('paragraph', [text(value)]))
    const { markdown, preserved } = await toMarkdown(original)
    assert.equal(preserved.length, 0, value)
    const back = await toLexical(markdown)
    assert.equal(back.root.children?.length, 1)
    assert.equal(back.root.children?.[0].children?.map((node) => node.text).join(''), value)
  }
})

test('bold that ends before a suffix falls back to tags', async () => {
  const { markdown } = await toMarkdown(state(block('paragraph', [text('(x)', 1), text('ban')])))
  assert.equal(markdown, '<strong>(x)</strong>ban')
})

test('unchanged and inexpressible blocks keep their original JSON', async () => {
  const merged = block('table', [block('tablerow', [block('tablecell', [block('paragraph', [text('Összevont')])], { colSpan: 2, headerState: 1 })])])
  const first = block('paragraph', [text('Első')], { custom: 'kept' })
  const original = state(first, merged, block('paragraph', [text('Utolsó')]))
  const { markdown, preserved } = await toMarkdown(original)
  assert.equal(preserved.length, 1)
  assert.equal(preserved[0].text, 'Összevont')
  const edited = await toLexical(markdown.replace('Utolsó', 'Vége'), original)
  assert.equal(edited.root.children?.[0], first)
  assert.equal(edited.root.children?.[1], merged)
  assert.equal(edited.root.children?.[2].children?.[0].text, 'Vége')
  await assert.rejects(toLexical(markdown), /not in the saved article/)
})

test('what the blog cannot show is refused', async () => {
  const cases: Array<[string, RegExp]> = [
    ['# Cím', /start at/], ['<div>x</div>', /HTML blocks/], ['a <span>b</span>', /HTML is not supported/], ['![kép](https://example.com/a.png)', /Upload/],
    ['szöveg ![](media:1)', /stand alone/], ['- [ ] teendő', /Checklists/], ['[x](javascript:alert(1))', /Not a usable link/], ['```cobol\nx\n```', /Unknown code language/], ['  ', /empty/],
  ]
  for (const [markdown, message] of cases) await assert.rejects(toLexical(markdown), message, markdown)
})
