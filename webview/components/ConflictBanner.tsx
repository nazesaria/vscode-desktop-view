import React from 'react'
import { ConflictSide, OperationState } from '../../src/protocol'
import { Icon } from './Common'

interface ConflictBannerProps {
  operation: OperationState
  conflictedCount: number
  onContinue: () => void
  onAbort: () => void
}

const Verbs = { merge: 'merge', rebase: 'rebase', 'cherry-pick': 'cherry-pick', revert: 'revert' } as const

function refName(side: ConflictSide | null): string {
  return side?.ref ?? side?.shortSha ?? 'unknown'
}

function title(op: OperationState): React.ReactNode {
  const yours = <strong>{refName(op.yours)}</strong>
  const incoming = <strong>{refName(op.incoming)}</strong>
  switch (op.kind) {
    case 'merge':
      return <>Merging {incoming} into {yours}</>
    case 'rebase':
      return <>Rebasing {yours} onto {incoming}</>
    case 'cherry-pick':
      return <>Cherry-picking {incoming} into {yours}</>
    case 'revert':
      return <>Reverting {incoming} on {yours}</>
  }
}

function describe(label: string, side: ConflictSide | null): string {
  if (!side) {
    return `${label}: unknown`
  }
  const where = side.stage === 2 ? 'top of each block, VS Code\'s "Current"' : 'bottom of each block, VS Code\'s "Incoming"'
  return `${label}: ${side.ref ?? ''} ${side.shortSha} ${side.summary}\n    (${where})`
}

/** One line above the Changes tab: the operation in progress, its progress, and Continue / Abort. */
export function ConflictBanner(props: ConflictBannerProps) {
  const { operation: op, conflictedCount } = props
  const verb = Verbs[op.kind]
  const tooltip = [describe('Your work', op.yours), describe('Incoming', op.incoming)].join('\n')
  return (
    <div className="conflict-banner" role="status">
      <Icon name="git-merge" />
      <span className="conflict-banner-title ellipsis" title={tooltip}>
        {title(op)}
        {op.progress ? (
          <span className="conflict-banner-muted">
            {' '}
            · commit {op.progress.current} of {op.progress.total}
          </span>
        ) : null}
        <span className="conflict-banner-muted">
          {' · '}
          {conflictedCount > 0
            ? `${conflictedCount} conflicted file${conflictedCount === 1 ? '' : 's'} left`
            : 'no conflicts left'}
        </span>
      </span>
      <button
        className="primary-button"
        disabled={conflictedCount > 0}
        title={conflictedCount > 0 ? 'Resolve every conflict first: remove the markers and save (files deleted on one side or binary need ✓)' : `git ${op.kind} --continue`}
        onClick={props.onContinue}
      >
        Continue {verb}
      </button>
      <button className="secondary-button" onClick={props.onAbort} title={`git ${op.kind} --abort`}>
        Abort {verb}
      </button>
    </div>
  )
}
