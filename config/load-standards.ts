// Reads [standards.<name>]: a file of the operator's, and the tools a session is shown it before (infra/standards.ts).
import { isAbsolute } from 'path'
import { STANDARDS_TOOL, namesTool } from '../shared/standards.js'
import type { Table, Readers } from './readers.js'
import type { Standard } from './types.js'

// Not only digits: a JS object lists a whole-number key before the others, whatever the file says, and standards keep the file's order.
const NAME_RE = /^(?!\d+$)[a-z0-9][a-z0-9_-]{0,34}$/

/** The table's keys, each named here only. */
const FILE = 'file', APPLIES_TO = 'applies_to'

export function readStandards(doc: Table, { error, unknownKeys, table, str, strList, expand }: Readers): Standard[] {
  const standards: Standard[] = []
  for (const [name, raw] of Object.entries(table(doc.standards, 'standards') ?? {})) {
    const path = `standards.${name}`
    if (!NAME_RE.test(name)) { error(path, `"${name}" is not a valid name: lowercase letters, digits, "-" and "_", starting with a letter or digit, not only digits, at most 35 characters`); continue }
    const t = table(raw, path)
    if (!t) continue
    unknownKeys(t, [FILE, APPLIES_TO], path)
    const said = str(t, FILE, path)
    const file = said === undefined ? undefined : expand(said)
    if (t[FILE] === undefined) error(`${path}.${FILE}`, 'is required: the path of the file to show')
    else if (file !== undefined && !isAbsolute(file)) error(`${path}.${FILE}`, `"${said}" must be an absolute path or start with ~`)
    const appliesTo = strList(t, APPLIES_TO, path)
    if (t[APPLIES_TO] === undefined || appliesTo?.length === 0) error(`${path}.${APPLIES_TO}`, 'must name at least one tool: the file is shown before its first use of the day')
    for (const [i, tool] of (appliesTo ?? []).entries()) {
      if (!/^[^\s*]+$/.test(tool)) error(`${path}.${APPLIES_TO}[${i}]`, `"${tool}" is not a tool's name: it is matched as written, so it can hold no space and no "*"`)
      else if (namesTool(STANDARDS_TOOL, tool)) error(`${path}.${APPLIES_TO}[${i}]`, `"${tool}" is the tool that serves the standards: none can apply to it`)
    }
    if (file && appliesTo) standards.push({ name, file, appliesTo })
  }
  return standards
}
