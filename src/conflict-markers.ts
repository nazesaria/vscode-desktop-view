// Conflict markers in a file's text. No vscode imports: tested with node:test.

/** One `<<<<<<< … =======  … >>>>>>>` block, by 0-based line numbers. */
export interface ConflictBlock {
  /** The `<<<<<<<` line. What follows is index stage 2 ("ours", VS Code's Current). */
  start: number
  /** The `|||||||` line of the diff3/zdiff3 styles, opening the common ancestor's version. */
  base?: number
  /** The `=======` line. */
  separator: number
  /** The `>>>>>>>` line. What precedes it, after the separator, is stage 3 ("theirs", Incoming). */
  end: number
  /** Text after the markers: `HEAD`, `f7db807 (Add recording skip buttons)`, `Stashed changes`… */
  topLabel: string
  bottomLabel: string
}

export type KeepChoice = 'top' | 'bottom' | 'both'

const Start = /^<{7}(?:[ \t](.*))?$/
const Base = /^\|{7}(?:[ \t].*)?$/
const Separator = /^={7}[ \t]*$/
const End = /^>{7}(?:[ \t](.*))?$/

/** Finds the conflict blocks in a file's lines (without line endings). Unterminated blocks are ignored. */
export function findConflicts(lines: ReadonlyArray<string>): ConflictBlock[] {
  const blocks: ConflictBlock[] = []
  let open: Omit<ConflictBlock, 'separator' | 'end' | 'bottomLabel'> & { separator?: number } | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    let m: RegExpExecArray | null
    if ((m = Start.exec(line))) {
      // A new start before the previous block ended: the previous one was not a real block.
      open = { start: i, topLabel: (m[1] ?? '').trim() }
    } else if (!open) {
      continue
    } else if (open.separator === undefined && open.base === undefined && Base.test(line)) {
      open.base = i
    } else if (open.separator === undefined && Separator.test(line)) {
      open.separator = i
    } else if (open.separator !== undefined && (m = End.exec(line))) {
      blocks.push({ ...open, separator: open.separator, end: i, bottomLabel: (m[1] ?? '').trim() })
      open = null
    }
  }
  return blocks
}

/** The lines of one side of a block. */
export function sideLines(lines: ReadonlyArray<string>, block: ConflictBlock, side: 'top' | 'bottom' | 'base'): string[] {
  switch (side) {
    case 'top':
      return lines.slice(block.start + 1, block.base ?? block.separator)
    case 'base':
      return block.base === undefined ? [] : lines.slice(block.base + 1, block.separator)
    case 'bottom':
      return lines.slice(block.separator + 1, block.end)
  }
}

/** What replaces the whole block, markers included, for each choice. "Both" keeps the file's order. */
export function resolveBlock(lines: ReadonlyArray<string>, block: ConflictBlock, keep: KeepChoice): string[] {
  const top = sideLines(lines, block, 'top')
  const bottom = sideLines(lines, block, 'bottom')
  return keep === 'top' ? top : keep === 'bottom' ? bottom : [...top, ...bottom]
}
