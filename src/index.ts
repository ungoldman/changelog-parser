import { readFile } from 'node:fs/promises'
import removeMarkdown from 'remove-markdown'

/** Options accepted by {@link parseChangelog}. Provide either `filePath` or `text`. */
export interface ChangelogOptions {
  /** Path to a changelog file. */
  filePath?: string
  /** Raw changelog text (alternative to `filePath`). */
  text?: string
  /** Strip markdown from parsed entries. Defaults to `true`. */
  removeMarkdown?: boolean
}

/** A single version entry in the parsed changelog. */
export interface ChangelogVersion {
  /** Semver string if the heading is semver-compliant, otherwise `null`. */
  version: string | null
  /** The raw heading text. */
  title: string | null
  /** Date parsed from the heading if present, otherwise `null`. */
  date: string | null
  /** All content under the heading, as a single string. */
  body: string
  /**
   * List items grouped by subheading. The `_` key holds every list item;
   * each `### Subheading` adds a key with the items beneath it.
   */
  parsed: Record<string, string[]>
}

/** The parsed changelog. */
export interface Changelog {
  /** The document title (first H1), if present. */
  title?: string
  /** Free text between the title and the first version, if any. */
  description?: string
  /** Version entries in document order. */
  versions: ChangelogVersion[]
}

/** Node-style callback invoked with the parsed changelog. */
export type ChangelogCallback = (error: Error | null, changelog?: Changelog) => void

const defaultOptions: Required<Pick<ChangelogOptions, 'removeMarkdown'>> = {
  removeMarkdown: true
}

// patterns
const semver = /\[?v?([\w\d.-]+\.[\w\d.-]+[a-zA-Z0-9])\]?/
// a numeric date preceded by a space: `2024-03-15`, `15.03.2024`, `(2024-03-15)`
const numericDate = /.*[ ]\(?(\d\d?\d?\d?[-/.]\d\d?[-/.]\d\d?\d?\d?)\)?.*/
// textual dates, English month names: `20 January 2021` or `January 20, 2021`
const dayMonthYear = /(\d{1,2}) ([A-Za-z]+) (\d{4})/
const monthDayYear = /([A-Za-z]+) (\d{1,2}),? (\d{4})/
const months: Record<string, string> = {
  jan: '01',
  feb: '02',
  mar: '03',
  apr: '04',
  may: '05',
  jun: '06',
  jul: '07',
  aug: '08',
  sep: '09',
  oct: '10',
  nov: '11',
  dec: '12'
}
const subhead = /^###/
const listitem = /^[*-]/
const lineSplit = /\r\n?|\n/
// a heading at any level (1-6 `#`) whose text starts with a version-like token
// (optional `[`/`v`, then `N.N`). depth is irrelevant: tools vary (`##` keepachangelog,
// `###` standard-version patch, `####` auto-changelog), so any version-like heading is
// a version rather than a `### Section`.
const versionHeading = /^#{1,6} ?\[?v?\d+\.\d/
const htmlComment = /<!--[\s\S]*?-->/g
// a code fence opener: 3+ backticks (no backtick in the info string) or 3+ tildes
const fenceOpen = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/
const fenceClose = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
// a `[token]` not immediately followed by `(` or `[`, i.e. not an inline or full reference link
const standaloneBracket = /\[([^\][]*)\](?![([])/g
// a link reference definition line: `[label]: url`
const linkDefinition = /^\[([^[\]]*)\] *?:/
const bracketOpen = String.fromCharCode(0)
const bracketClose = String.fromCharCode(1)

interface ParseState {
  log: Changelog
  current: ChangelogVersion | null
  activeSubhead: string | null
}

/**
 * Parse a changelog from a file path or text string.
 *
 * Accepts a file path string, or an options object with `filePath` or `text`,
 * plus an optional `removeMarkdown` flag (default `true`). Returns a Promise;
 * if a callback is supplied it is invoked with `(error, changelog)` as well.
 */
function parseChangelog(
  options: string | ChangelogOptions,
  callback?: ChangelogCallback
): Promise<Changelog> {
  if (typeof options === 'undefined') throw new Error('missing options argument')
  if (typeof options === 'string') options = { filePath: options }
  if (typeof options === 'object') {
    const hasFilePath = typeof options.filePath !== 'undefined'
    const hasText = typeof options.text !== 'undefined'
    const invalidFilePath = typeof options.filePath !== 'string'
    const invalidText = typeof options.text !== 'string'

    if (!hasFilePath && !hasText) {
      throw new Error('must provide filePath or text')
    }

    if (hasFilePath && invalidFilePath) {
      throw new Error('invalid filePath, expected string')
    }

    if (hasText && invalidText) {
      throw new Error('invalid text, expected string')
    }
  }

  const opts = { ...defaultOptions, ...(options as ChangelogOptions) }
  const changelog = parse(opts)

  if (typeof callback === 'function') {
    changelog.then((log) => callback(null, log)).catch((err) => callback(err))
  }

  return changelog
}

/** Internal parsing logic. Reads the source, splits it into lines, and folds them into a changelog. */
async function parse(options: ChangelogOptions): Promise<Changelog> {
  const text =
    typeof options.text === 'string'
      ? options.text
      : await readFile(options.filePath as string, 'utf8')

  const lines = splitLines(text)

  // link reference definitions can appear anywhere, so collect them before parsing
  const definedLabels = new Set<string>()
  for (const { text: line, code } of lines) {
    const def = code ? null : linkDefinition.exec(line)
    if (def?.[1]) definedLabels.add(normalizeLabel(def[1]))
  }

  const state: ParseState = {
    log: { versions: [] },
    current: null,
    activeSubhead: null
  }

  for (const { text: line, code } of lines) {
    handleLine(state, options, line, code, definedLabels)
  }

  // flush the final version
  if (state.current) pushCurrent(state)

  const description = clean(state.log.description)
  if (description === '') {
    delete state.log.description
  } else {
    state.log.description = description
  }

  return state.log
}

/**
 * Splits text into lines, flagging fenced code. HTML comments are stripped outside
 * fences, and a fence marker inside a comment opens no fence.
 */
function splitLines(text: string): { text: string; code: boolean }[] {
  const out: { text: string; code: boolean }[] = []
  let prose: string[] = []
  let fence = ''

  const flushProse = () => {
    if (prose.length === 0) return
    for (const line of prose.join('\n').replace(htmlComment, '').split('\n')) {
      out.push({ text: line, code: false })
    }
    prose = []
  }

  const lines = text.split(lineSplit)
  // a `<!--` with no `-->` after it is never stripped, so it is plain text
  let lastClose = -1
  for (const [i, line] of lines.entries()) {
    if (line.includes('-->')) lastClose = i
  }

  for (const [i, line] of lines.entries()) {
    if (fence) {
      out.push({ text: line, code: true })
      const close = fenceClose.exec(line)
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = ''
      continue
    }

    const open = fenceOpen.exec(line)
    if (open && !(i <= lastClose && inComment(prose))) {
      flushProse()
      fence = open[1]
      out.push({ text: line, code: true })
      continue
    }

    prose.push(line)
  }

  flushProse()
  return out
}

// whether the lines end inside an unclosed `<!--`, matching how `htmlComment` pairs them
function inComment(lines: string[]): boolean {
  const joined = lines.join('\n')
  const open = joined.lastIndexOf('<!--')
  return open !== -1 && !joined.includes('-->', open + 4)
}

/** Handles a single line, mutating the parse state as needed. */
function handleLine(
  state: ParseState,
  options: ChangelogOptions,
  line: string,
  code: boolean,
  definedLabels: Set<string>
): void {
  // fenced code is body text, never a heading, item, or definition
  if (code) {
    appendLine(state, line)
    return
  }

  // skip link reference definition lines
  if (linkDefinition.test(line)) return

  // title: the first H1 that is not itself a version heading
  if (!state.log.title && /^# ?[^#]/.test(line) && !versionHeading.test(line)) {
    state.log.title = line.substring(1).trim()
    return
  }

  // new version: an H1 or H2, or a version-like H3
  if (/^##? ?[^#]/.test(line) || versionHeading.test(line)) {
    // finalize the previous entry, including empty-title ones
    if (state.current) pushCurrent(state)

    state.current = versionFactory()
    state.activeSubhead = null

    const semverMatch = semver.exec(line)
    if (semverMatch) state.current.version = semverMatch[1]

    const title = line.replace(/^#+\s*/, '').trim()
    const { version } = state.current
    state.current.title = title
    // drop the version first: `numericDate` also matches a dotted version, as in `## Version 1.0.0`
    state.current.date = parseDate(version ? title.replace(version, '') : title)

    return
  }

  // deal with body or description content
  appendLine(state, line)
  if (!state.current) return

  // a blockquote directly under the heading may carry the date (e.g. auto-changelog)
  if (state.current.date === null && state.current.parsed._.length === 0 && line.startsWith('>')) {
    state.current.date = parseDate(line)
  }

  // a subhead opens a new group in `parsed`
  if (subhead.test(line)) {
    const key = line.replace('###', '').trim()

    if (!state.current.parsed[key]) {
      state.current.parsed[key] = []
    }
    if (key !== '_' && Object.hasOwn(state.current.parsed, key)) {
      state.activeSubhead = key
    }
  }

  // a list item goes into the catch-all group, and the active subhead if there is one
  if (listitem.test(line)) {
    const log = options.removeMarkdown ? stripMarkdown(line, definedLabels) : line
    state.current.parsed._.push(log)
    if (state.activeSubhead) {
      state.current.parsed[state.activeSubhead].push(log)
    }
  }
}

function appendLine(state: ParseState, line: string): void {
  if (state.current) {
    state.current.body += `${line}\n`
  } else {
    state.log.description = `${state.log.description || ''}${line}\n`
  }
}

function versionFactory(): ChangelogVersion {
  return {
    version: null,
    title: null,
    date: null,
    body: '',
    parsed: {
      _: []
    }
  }
}

function pushCurrent(state: ParseState): void {
  const current = state.current as ChangelogVersion
  current.body = clean(current.body)
  state.log.versions.push(current)
}

// markdown reference labels are case-insensitive and collapse internal whitespace
function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * Strip markdown from a list item, but keep a standalone `[token]` as literal text
 * unless `token` is a defined link reference, in which case the brackets are dropped
 * and it renders as the inner text.
 */
function stripMarkdown(line: string, definedLabels: Set<string>): string {
  // fast path: with no brackets there is nothing to protect or resolve
  if (!line.includes('[')) return removeMarkdown(line)
  const protectedLine = line.replace(standaloneBracket, (_match, inner) => {
    if (definedLabels.has(normalizeLabel(inner))) return inner
    return `${bracketOpen}${inner}${bracketClose}`
  })
  return removeMarkdown(protectedLine).replaceAll(bracketOpen, '[').replaceAll(bracketClose, ']')
}

// extract a date from a heading or a blockquote line, numeric or textual; null if none
function parseDate(text: string): string | null {
  const numeric = numericDate.exec(text)
  if (numeric) return numeric[1]

  const dmy = dayMonthYear.exec(text)
  if (dmy) return buildDate(dmy[3], dmy[2], dmy[1])

  const mdy = monthDayYear.exec(text)
  if (mdy) return buildDate(mdy[3], mdy[1], mdy[2])

  return null
}

// assemble `YYYY-MM-DD` from parts; null when the month name is unknown
function buildDate(year: string, monthName: string, day: string): string | null {
  const month = months[monthName.slice(0, 3).toLowerCase()]
  return month ? `${year}-${month}-${day.padStart(2, '0')}` : null
}

function clean(str: string | undefined): string {
  return str ? str.trim() : ''
}

export default parseChangelog
export { parseChangelog }
