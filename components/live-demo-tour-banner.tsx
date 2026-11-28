import { Check, Square, X } from 'lucide-react'

export type TourTone = 'running' | 'pass' | 'fail'
export type TourStatus = { tone: TourTone; text: string }

type LiveDemoTourBannerProps = {
  stageNumber: number
  stageCount: number
  title: string
  description: string
  status: TourStatus
  finished: boolean
  onStop: () => void
}

export function LiveDemoTourBanner({ stageNumber, stageCount, title, description, status, finished, onStop }: LiveDemoTourBannerProps) {
  return (
    <section className="tour-banner" aria-label="Live demo tour" aria-live="polite">
      <div className="tour-banner-copy">
        <div className="tour-banner-meta">
          <span>Stage {stageNumber} of {stageCount}</span>
          <span className="tour-progress" role="progressbar" aria-label="Tour progress" aria-valuemin={1} aria-valuemax={stageCount} aria-valuenow={stageNumber}>
            <span style={{ width: `${(stageNumber / stageCount) * 100}%` }} />
          </span>
        </div>
        <strong className="tour-banner-title">{title}</strong>
        <p className="tour-banner-description">{description}</p>
        {status.text && (
          <span className={`tour-pill tour-pill-${status.tone}`}>
            {status.tone === 'running' ? <span className="tour-pulse" /> : status.tone === 'pass' ? <Check size={11} /> : <X size={11} />}
            {status.text}
          </span>
        )}
      </div>
      <button className="tour-stop" type="button" onClick={onStop} title="Stops upcoming stages; an in-flight paid request may still complete.">
        <Square size={10} fill="currentColor" />
        {finished ? 'Close' : 'Stop Tour'}
      </button>
    </section>
  )
}
