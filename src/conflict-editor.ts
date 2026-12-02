import * as path from 'path'
import * as vscode from 'vscode'
import { ConflictBlock, findConflicts, KeepChoice, resolveBlock } from './conflict-markers'
import { getFileContent, getOperation } from './git'
import { revisionTextUri } from './panel'
import { ConflictSide, OperationState } from './protocol'
import { RepoRegistry } from './repos'

/** How one side of the conflict blocks in a file is named. */
interface SideLabel {
  /** For buttons: `master`, `your work (replayskip)`. */
  name: string
  /** Shown after the marker line. */
  detail: string
  hover: vscode.MarkdownString
  /** Your work is always green and the other side blue, whichever comes first in the file. */
  tone: 'yours' | 'other'
  /** Index stage with this side's whole file, when an operation is in progress. */
  stage?: 2 | 3
}

const KeepCommand = 'desktopView.conflict.keep'
const CompareCommand = 'desktopView.conflict.compare'
const PromptAnsweredKey = 'desktopView.builtInConflictUiPromptAnswered'
const CacheMs = 3000

function quote(summary: string): string {
  return summary ? ` "${summary.length > 60 ? `${summary.slice(0, 57)}…` : summary}"` : ''
}

function role(op: OperationState, yours: boolean): string {
  if (yours) {
    return op.kind === 'rebase' ? 'your commit being replayed' : 'your work'
  }
  switch (op.kind) {
    case 'merge':
      return 'the branch being merged in'
    case 'rebase':
      return 'the branch you are rebasing onto'
    case 'cherry-pick':
      return 'the commit being cherry-picked'
    case 'revert':
      return 'undoing this commit'
  }
}

function labelFromOperation(op: OperationState, side: ConflictSide | null, yours: boolean, stage: 2 | 3): SideLabel {
  const ref = side?.ref ?? side?.shortSha ?? null
  const name = yours ? `your work${ref ? ` (${ref})` : ''}` : op.kind === 'revert' ? `the revert of ${side?.shortSha ?? 'the commit'}` : ref ?? 'incoming'
  const commit = side ? `${side.ref ? `${side.ref} · ` : ''}${side.shortSha}${quote(side.summary)}` : 'unknown commit'
  const replayed = !yours && side?.replayed ? ` (+ ${side.replayed} of your commit${side.replayed === 1 ? '' : 's'} already replayed)` : ''
  const detail = `${yours ? 'YOUR WORK · ' : ''}${commit} · ${role(op, yours)}${replayed}`

  const hover = new vscode.MarkdownString()
  hover.appendMarkdown(`**${yours ? 'Your work' : 'Not yours'}: ${ref ?? 'unknown'}**`)
  if (side) {
    hover.appendMarkdown(` · \`${side.shortSha}\` ${side.summary.replace(/[\\`*_[\]<>]/g, c => `\\${c}`)}`)
  }
  hover.appendMarkdown(`\n\nThis side is ${role(op, yours)}${replayed}.`)
  hover.appendMarkdown(
    stage === 2
      ? '\n\nGit calls it *ours* and puts it on top, after `<<<<<<<`: VS Code\'s **Current**.'
      : '\n\nGit calls it *theirs* and puts it at the bottom, before `>>>>>>>`: VS Code\'s **Incoming**.'
  )
  if (op.kind === 'rebase') {
    hover.appendMarkdown('\n\nIn a rebase the sides swap: your commits are replayed one by one on top of the other branch, so that branch is on top and your commit at the bottom.')
  }
  return { name, detail, hover, tone: yours ? 'yours' : 'other', stage }
}

/** Without an operation (e.g. after `git stash pop`), the markers' own labels are all there is. */
function labelFromMarker(label: string, position: 'top' | 'bottom'): SideLabel {
  const name = label || (position === 'top' ? 'the top version' : 'the bottom version')
  return {
    name,
    detail: '',
    hover: new vscode.MarkdownString(`**${name}**\n\nNo merge, rebase, cherry-pick or revert is in progress, so only the marker's label is known.`),
    tone: position === 'top' ? 'yours' : 'other',
  }
}

function labelsFor(op: OperationState | null, block: ConflictBlock): { top: SideLabel; bottom: SideLabel } {
  if (!op) {
    return { top: labelFromMarker(block.topLabel, 'top'), bottom: labelFromMarker(block.bottomLabel, 'bottom') }
  }
  // Stage 2 is always the top half of a block, stage 3 the bottom half.
  const yoursOnTop = (op.yours?.stage ?? (op.kind === 'rebase' ? 3 : 2)) === 2
  const topSide = yoursOnTop ? op.yours : op.incoming
  const bottomSide = yoursOnTop ? op.incoming : op.yours
  return { top: labelFromOperation(op, topSide, yoursOnTop, 2), bottom: labelFromOperation(op, bottomSide, !yoursOnTop, 3) }
}

function documentLines(doc: vscode.TextDocument): string[] {
  const lines: string[] = []
  for (let i = 0; i < doc.lineCount; i++) {
    lines.push(doc.lineAt(i).text)
  }
  return lines
}

function mayHaveConflicts(doc: vscode.TextDocument): boolean {
  return doc.uri.scheme === 'file' && doc.getText().includes('<<<<<<<')
}

/**
 * Names the two sides of each conflict block in the editor after where they come from
 * (`master`, `your work (replayskip)`), instead of VS Code's Current / Incoming, which
 * swap meaning in a rebase. Adds Keep buttons and a "what each side changed" diff.
 */
export class ConflictLabels implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = []
  private readonly operations = new Map<string, { time: number; value: Promise<OperationState | null> }>()
  private readonly onDidChangeCodeLensesEmitter = new vscode.EventEmitter<void>()
  readonly onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event
  private refreshTimer: NodeJS.Timeout | undefined
  private prompted = false

  private readonly types = {
    yoursHeader: this.headerType('yours'),
    otherHeader: this.headerType('other'),
    yoursContent: this.contentType('yours'),
    otherContent: this.contentType('other'),
    base: vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor('desktopView.conflict.baseBackground'),
    }),
  }

  constructor(
    private readonly repos: RepoRegistry,
    private readonly context: vscode.ExtensionContext
  ) {
    this.disposables.push(
      this.onDidChangeCodeLensesEmitter,
      ...Object.values(this.types),
      vscode.languages.registerCodeLensProvider({ scheme: 'file' }, this),
      vscode.commands.registerCommand(KeepCommand, (uri: vscode.Uri, start: number, keep: KeepChoice) => this.keep(uri, start, keep)),
      vscode.commands.registerCommand(CompareCommand, (uri: vscode.Uri, stage: 2 | 3, name: string) => this.compare(uri, stage, name)),
      vscode.window.onDidChangeVisibleTextEditors(() => this.scheduleRefresh()),
      vscode.workspace.onDidChangeTextDocument(e => {
        if (vscode.window.visibleTextEditors.some(ed => ed.document === e.document)) {
          this.scheduleRefresh()
        }
      }),
      // The git extension notices a merge or rebase starting, stepping or ending.
      repos.onDidChangeRepoState(root => {
        this.operations.delete(root)
        this.scheduleRefresh()
        this.onDidChangeCodeLensesEmitter.fire()
      }),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('desktopView.conflictLabels')) {
          this.scheduleRefresh()
          this.onDidChangeCodeLensesEmitter.fire()
        }
      })
    )
    this.scheduleRefresh()
  }

  private headerType(tone: 'yours' | 'other') {
    return vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor(`desktopView.conflict.${tone}HeaderBackground`),
      overviewRulerColor: new vscode.ThemeColor(`desktopView.conflict.${tone}HeaderBackground`),
      overviewRulerLane: vscode.OverviewRulerLane.Full,
      after: {
        color: new vscode.ThemeColor('editorCodeLens.foreground'),
        fontStyle: 'italic',
        margin: '0 0 0 2em',
      },
    })
  }

  private contentType(tone: 'yours' | 'other') {
    return vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor(`desktopView.conflict.${tone}ContentBackground`),
    })
  }

  private get enabled(): boolean {
    return vscode.workspace.getConfiguration('desktopView').get<boolean>('conflictLabels', true)
  }

  private operation(root: string): Promise<OperationState | null> {
    const cached = this.operations.get(root)
    if (cached && Date.now() - cached.time < CacheMs) {
      return cached.value
    }
    const value = getOperation(root).catch(() => null)
    this.operations.set(root, { time: Date.now(), value })
    return value
  }

  private async blocksOf(doc: vscode.TextDocument) {
    const blocks = findConflicts(documentLines(doc))
    const root = this.repos.rootOf(doc.uri)
    const op = blocks.length > 0 && root ? await this.operation(root) : null
    return { blocks, root, op }
  }

  async provideCodeLenses(doc: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    if (!this.enabled || !mayHaveConflicts(doc)) {
      return []
    }
    const { blocks, root, op } = await this.blocksOf(doc)
    if (blocks.length > 0) {
      void this.offerToHideBuiltIn()
    }
    const lenses: vscode.CodeLens[] = []
    for (const block of blocks) {
      const range = new vscode.Range(block.start, 0, block.start, 0)
      const { top, bottom } = labelsFor(op, block)
      const lens = (title: string, tooltip: string, command: string, ...args: unknown[]) =>
        lenses.push(new vscode.CodeLens(range, { title, tooltip, command, arguments: args }))
      lens(`Keep ${top.name}`, `Keep only ${top.name}'s version of this block`, KeepCommand, doc.uri, block.start, 'top')
      lens(`Keep ${bottom.name}`, `Keep only ${bottom.name}'s version of this block`, KeepCommand, doc.uri, block.start, 'bottom')
      lens('Keep both', `${top.name} first, then ${bottom.name}`, KeepCommand, doc.uri, block.start, 'both')
      if (root && op) {
        for (const side of [top, bottom]) {
          const what = side.tone === 'yours' ? 'What you changed' : `What ${side.name} changed`
          lens(what, `The whole file: common ancestor ↔ ${side.name}`, CompareCommand, doc.uri, side.stage, side.name)
        }
      }
    }
    return lenses
  }

  private scheduleRefresh() {
    clearTimeout(this.refreshTimer)
    this.refreshTimer = setTimeout(() => {
      for (const editor of vscode.window.visibleTextEditors) {
        void this.decorate(editor)
      }
    }, 150)
  }

  private async decorate(editor: vscode.TextEditor) {
    const doc = editor.document
    const ranges: Record<keyof typeof this.types, vscode.DecorationOptions[]> = {
      yoursHeader: [],
      otherHeader: [],
      yoursContent: [],
      otherContent: [],
      base: [],
    }
    if (this.enabled && mayHaveConflicts(doc)) {
      const version = doc.version
      const { blocks, op } = await this.blocksOf(doc)
      if (doc.version !== version) {
        return // A newer refresh is on its way.
      }
      const lines = (from: number, to: number) => (from <= to ? [new vscode.Range(from, 0, to, 0)] : [])
      for (const block of blocks) {
        const { top, bottom } = labelsFor(op, block)
        const header = (line: number, side: SideLabel) => ({
          // `after` text is drawn at the range's end: the end of the marker line.
          range: new vscode.Range(line, 0, line, doc.lineAt(line).text.length),
          hoverMessage: side.hover,
          renderOptions: side.detail ? { after: { contentText: `◀ ${side.detail}` } } : undefined,
        })
        ranges[`${top.tone}Header`].push(header(block.start, top))
        ranges[`${bottom.tone}Header`].push(header(block.end, bottom))
        ranges[`${top.tone}Content`].push(...lines(block.start + 1, (block.base ?? block.separator) - 1).map(range => ({ range })))
        ranges[`${bottom.tone}Content`].push(...lines(block.separator + 1, block.end - 1).map(range => ({ range })))
        if (block.base !== undefined) {
          ranges.base.push(...lines(block.base, block.separator - 1).map(range => ({ range })))
        }
      }
    }
    for (const key of Object.keys(this.types) as (keyof typeof this.types)[]) {
      editor.setDecorations(this.types[key], ranges[key])
    }
  }

  private async keep(uri: vscode.Uri, start: number, choice: KeepChoice) {
    const doc = await vscode.workspace.openTextDocument(uri)
    const lines = documentLines(doc)
    const block = findConflicts(lines).find(b => b.start === start)
    if (!block) {
      return
    }
    const kept = resolveBlock(lines, block, choice)
    const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'
    const atEnd = block.end === doc.lineCount - 1
    const range = atEnd
      ? new vscode.Range(block.start, 0, block.end, doc.lineAt(block.end).text.length)
      : new vscode.Range(block.start, 0, block.end + 1, 0)
    const text = atEnd ? kept.join(eol) : kept.map(l => l + eol).join('')
    const edit = new vscode.WorkspaceEdit()
    edit.replace(uri, range, text)
    await vscode.workspace.applyEdit(edit)
  }

  /** Diffs the common ancestor (stage 1) against one side's whole file. */
  private async compare(uri: vscode.Uri, stage: 2 | 3, name: string) {
    const root = this.repos.rootOf(uri)
    if (!root) {
      return
    }
    const filePath = path.relative(root, uri.fsPath).split(path.sep).join('/')
    const read = (ref: string) => getFileContent(root, ref, filePath).catch(() => '')
    const [base, side] = await Promise.all([read(':1'), read(`:${stage}`)])
    if (base === null || side === null) {
      void vscode.window.showWarningMessage(`${filePath} is binary or too large to compare.`)
      return
    }
    // An empty ancestor means the file did not exist there (added on both sides).
    const left = revisionTextUri('common ancestor', filePath, base)
    const right = revisionTextUri(name.replace(/[/\\]/g, '-'), filePath, side)
    await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(filePath)}: what ${name} changed`, {
      preview: true,
    })
  }

  /** VS Code's own Current / Incoming buttons and colors would show next to these: offer to turn them off once. */
  private async offerToHideBuiltIn() {
    if (this.prompted || this.context.globalState.get(PromptAnsweredKey)) {
      return
    }
    this.prompted = true
    const config = vscode.workspace.getConfiguration('merge-conflict')
    if (!config.get('codeLens.enabled', true) && !config.get('decorators.enabled', true)) {
      return
    }
    const choice = await vscode.window.showInformationMessage(
      "Desktop View names each side of a conflict (the branch, the commit, and which one is your work) and adds its own Keep buttons. Turn off VS Code's Accept Current / Incoming buttons and colors so they don't show twice?",
      'Turn Off',
      'Keep Them'
    )
    if (choice === 'Turn Off') {
      await config.update('codeLens.enabled', false, vscode.ConfigurationTarget.Global)
      await config.update('decorators.enabled', false, vscode.ConfigurationTarget.Global)
    }
    if (choice) {
      await this.context.globalState.update(PromptAnsweredKey, true)
    }
  }

  dispose() {
    clearTimeout(this.refreshTimer)
    this.disposables.forEach(d => d.dispose())
  }
}
