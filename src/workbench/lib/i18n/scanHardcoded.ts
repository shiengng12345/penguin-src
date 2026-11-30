import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

// The guard's scanner (tests only): English a person would read, still hard-coded in a source file.
// A line can opt out with the comment `i18n-ignore` on it or on the line above (code words, wire formats).

// Attributes that hold code, not words.
const CODE_ATTRIBUTES = new Set(['className', 'triggerClassName', 'menuClassName', 'type', 'purpose', 'href', 'id', 'key', 'role', 'name', 'value', 'autoComplete', 'inputMode', 'src', 'target', 'rel', 'method', 'mode', 'variant', 'size', 'tone', 'align', 'paging', 'testId', 'style', 'htmlFor', 'pattern', 'titleId', 'accept', 'lang', 'dir', 'spellCheck', 'autoCorrect', 'autoCapitalize', 'form', 'action', 'd', 'fill', 'stroke', 'viewBox', 'kind', 'side', 'state', 'routeKey', 'download', 'tabIndex', 'language', 'referrerPolicy', 'section', 'aria-selected', 'aria-pressed', 'aria-hidden', 'aria-autocomplete', 'aria-live', 'aria-modal', 'aria-current', 'aria-haspopup', 'aria-orientation', 'aria-atomic', 'aria-invalid', 'aria-busy', 'aria-expanded', 'aria-controls', 'aria-labelledby', 'aria-describedby', 'scope', 'hidden', 'width', 'height', 'x', 'y', 'rx', 'x1', 'x2', 'y1', 'y2', 'offset', 'stopColor', 'focusable', 'decoding', 'sizes', 'srcSet', 'minLength', 'maxLength', 'draggable', 'cx', 'cy', 'r', 'fillRule', 'strokeLinecap', 'strokeLinejoin', 'base', 'pose', 'system', 'textAnchor', 'transform'])
const CODE_CALLS = new Set(['cn', 'clsx', 'fetch', 'test', 'match', 'replace', 'startsWith', 'endsWith', 'includes', 'querySelector', 'querySelectorAll', 'closest', 'getItem', 'setItem', 'removeItem', 'addEventListener', 'removeEventListener', 'dispatchEvent', 'createElement', 't', 'tn', 'tOr', 'english', 'tText', 'tx', 'split', 'join', 'get', 'set', 'has', 'append', 'getElementById', 'setAttribute', 'getAttribute', 'option', 'Error', 'TypeError', 'RangeError', 'matchMedia', 'getContext', 'scrollIntoView', 'Blob', 'error', 'warn', 'log'])
const SENTENCE = /^[A-Z][a-z’'-]*(?:[ ,.:?!…]|$)|[A-Za-z]{2,} [A-Za-z]{2,}/
const WORDS = /[A-Za-z]{2,}[ ,.:?!…—]+[A-Za-z]|^[ ]*[A-Za-z]{2,}[ ,.:?!…]*$/
// Names that stay English in both languages, and a person's words are never in the code.
const KEEP = /^(?:Penguin|Lark|gRPC|HTTP|HTTPS|MCP|Token|OTP|JSON|cURL|URL|ID|API|SDK|Node|npm|TOML|YAML|OAuth|Claude|Cursor|Codex|VS Code|GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|EN|中文|English|Windsurf|Claude Code|Claude Code \(HTTP\)|Claude Desktop|Bearer|Model Context Protocol|RPC|JS|Esc|URL:|ms|Authorization|Service\.method|payments|Content-Type|Idempotency-Key|X-[A-Za-z-]+|Cache-Control)$/

// Tailwind classes and commands kept in constants.
const CODE_TEXT = /\b(?:inline-flex|h-\d+|font-mono)\b|^(?:ref|val|method|environment|session|INSTALLATION|update|activate|health)[:.]|^claude mcp |mcp_servers|Authorization: Bearer|^[~.]?\/?[\w./-]+\.(?:json|toml)$/

// Capability keys (client.call.execute) are data, not words.
const CAPABILITY_KEY = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+$/

// Tailwind classes and CSS values in a constant: every word is a class or a CSS value.
const CSS_WORDS = /^(?:border|flex|grid|block|inline|hidden|truncate|relative|absolute|fixed|sticky|uppercase|underline|grow|shrink|invisible|italic|solid|wavy|transparent)$/
const isCss = (text: string): boolean => /color-mix\(|ui-monospace|var\(--/.test(text) || text.split(' ').every((word) => word.includes('-') || word.includes(':') || CSS_WORDS.test(word))

export interface HardCoded { file: string; line: number; text: string }

function codeAttribute(node: ts.Node): boolean {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isJsxAttribute(at)) {
      const name = at.name.getText()
      return CODE_ATTRIBUTES.has(name) || name.startsWith('data-') && name !== 'data-tip' || name.endsWith('ClassName') || name.startsWith('on')
    }
    if (ts.isJsxExpression(at) && at.parent && !ts.isJsxAttribute(at.parent)) return false
  }
  return false
}

function inJsx(node: ts.Node): boolean {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isJsxExpression(at)) return true
    if (ts.isFunctionLike(at) || ts.isBlock(at)) return false
  }
  return false
}

function inItemName(node: ts.Node): boolean {
  return ts.isArrayLiteralExpression(node.parent) && ts.isJsxExpression(node.parent.parent) && ts.isJsxAttribute(node.parent.parent.parent) && node.parent.parent.parent.name.getText() === 'itemName'
}

function codePosition(node: ts.Node): boolean {
  const parent = node.parent
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) || ts.isExternalModuleReference(parent)) return true
  if (ts.isLiteralTypeNode(parent) || ts.isCaseClause(parent) || ts.isElementAccessExpression(parent)) return true
  if (ts.isPropertyAssignment(parent) && (parent.name === node || parent.name.getText() === 'value' || parent.name.getText() === 'key')) return true
  if (ts.isBinaryExpression(parent) && /[=!]==?/.test(parent.operatorToken.getText())) return true
  for (let at: ts.Node = node; at.parent; at = at.parent) {
    const up = at.parent
    if ((ts.isCallExpression(up) || ts.isNewExpression(up)) && up.arguments?.includes(at as ts.Expression)) {
      const callee = up.expression
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText()
      if (CODE_CALLS.has(name)) return true
    }
    if (ts.isFunctionLike(up) || ts.isBlock(up)) break
  }
  return false
}

export function scanSource(file: string, source: string): HardCoded[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const lines = source.split('\n')
  const found: HardCoded[] = []
  const add = (node: ts.Node, text: string): void => {
    const clean = text.replace(/\s+/g, ' ').trim()
    if (clean === '' || !/\p{L}{2}/u.test(clean) || KEEP.test(clean) || CODE_TEXT.test(clean) || CAPABILITY_KEY.test(clean) || isCss(clean)) return
    const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line
    if (lines[line]?.includes('i18n-ignore') || lines[line - 1]?.includes('i18n-ignore')) return
    found.push({ file, line: line + 1, text: clean })
  }
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) add(node, node.text)
    else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (ts.isJsxAttribute(node.parent)) { if (!codeAttribute(node)) add(node, node.text) }
      else if (inItemName(node)) add(node, node.text)
      else if (!codePosition(node) && !codeAttribute(node) && (inJsx(node) ? /[A-Za-z]/.test(node.text) && !/^[a-z-]+$|^[A-Z_]+$/.test(node.text) : SENTENCE.test(node.text))) add(node, node.text)
    } else if (ts.isTemplateExpression(node)) {
      const parts = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(' ').trim()
      if (!codePosition(node) && !codeAttribute(node) && !/^[/#?&]|[/=]\s*$/.test(parts) && WORDS.test(parts)) add(node, parts)
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return found
}

/** Everything hard-coded under a source file or folder (tests excluded). */
export function scanPath(path: string): HardCoded[] {
  if (statSync(path).isFile()) return scanSource(path, readFileSync(path, 'utf8'))
  return readdirSync(path).flatMap((name) => {
    const at = join(path, name)
    if (statSync(at).isDirectory()) return scanPath(at)
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? scanPath(at) : []
  })
}

/** `t()` at module level runs once, in the language of the first load: it would never switch. */
export function moduleLevelCalls(file: string, source: string): HardCoded[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const found: HardCoded[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return
    // A words object reads the language when it is read: at module level, that is once.
    if (ts.isPropertyAccessExpression(node) && /^([A-Z_]*_)?WORDS$/.test(node.getText().split('.')[0]!)) found.push({ file, line: parsed.getLineAndCharacterOfPosition(node.getStart()).line + 1, text: node.getText() })
    if (ts.isCallExpression(node) && /^(t|tn|tOr)$/.test(node.expression.getText())) found.push({ file, line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1, text: node.getText() })
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return found
}

/**
 * Logic that would break when a word is translated: comparing or searching translated
 * text, a selector on an attribute that holds words, a translated map key or data
 * field, and a constant's name rewritten inside a literal ('NAME()').
 */
export function textDependentLogic(file: string, source: string): HardCoded[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const found: HardCoded[] = []
  const add = (node: ts.Node): void => { found.push({ file, line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1, text: node.getText(parsed).replace(/\s+/g, ' ').slice(0, 120) }) }
  const translated = (node: ts.Node): boolean => ts.isCallExpression(node) && /^(t|tn|tOr|tText)$/.test(node.expression.getText(parsed))
  const shownField = (node: ts.Node): boolean => ts.isPropertyAccessExpression(node) && /^(label|title|header|words|does|hint|meaning|placeholder)$/.test(node.name.text)
  const literal = (node: ts.Node): boolean => (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text !== ''
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && /^[=!]==?$/.test(node.operatorToken.getText(parsed))) {
      const { left, right } = node
      const typeofCheck = ts.isTypeOfExpression(left) || ts.isTypeOfExpression(right)
      if (translated(left) || translated(right) || (!typeofCheck && ((shownField(left) && literal(right)) || (shownField(right) && literal(left))))) add(node)
    }
    if (ts.isCaseClause(node) && translated(node.expression)) add(node)
    if (ts.isElementAccessExpression(node) && translated(node.argumentExpression)) add(node)
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(includes|startsWith|endsWith|indexOf)$/.test(node.expression.name.text)
      && (translated(node.expression.expression) || node.arguments.some(translated) || shownField(node.expression.expression))) add(node)
    if (ts.isPropertyAssignment(node) && translated(node.initializer) && /^(value|code|id|key|state|status|operation|route|href|path|sort)$/.test(node.name.getText(parsed))) add(node)
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      && (/\[(?:aria-label|title|placeholder|alt)[\^$*~|]?=/.test(node.text) || /^[A-Z][A-Z0-9_]*\(\)$/.test(node.text) || /\bt\('/.test(node.text))) add(node)
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return found
}
