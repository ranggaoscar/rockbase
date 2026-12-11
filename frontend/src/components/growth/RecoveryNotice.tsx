import { Link } from 'react-router-dom'
import { Notice } from '@/components/growth/grammar'
import { explainFailure } from '@/lib/plainErrors'

/** Error copy with a recovery action. Technical text stays available, not as the headline. */
export default function RecoveryNotice({ raw, tone = 'error' }: { raw: string; tone?: 'error' | 'warn' | 'info' }) {
  const recovery = explainFailure(raw)
  const showTechnical = recovery.technical && recovery.technical !== recovery.detail && recovery.technical !== recovery.title
  return (
    <Notice tone={tone}>
      <p className="font-medium">{recovery.title}</p>
      <p className="mt-1">{recovery.detail}</p>
      {recovery.action && <Link className="mt-2 inline-block text-sm underline underline-offset-2" to={recovery.action.to}>{recovery.action.label}</Link>}
      {showTechnical && (
        <details className="mt-2 text-xs">
          <summary className="cursor-pointer">Technical detail</summary>
          <p className="mt-1 break-words">{recovery.technical}</p>
        </details>
      )}
    </Notice>
  )
}
