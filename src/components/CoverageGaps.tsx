import { coverageGaps } from '../domain/advice'

/** Plain-language warnings about cover that may fall short. Shows nothing when there are none. */
export function CoverageGaps({ cover }: { cover: Parameters<typeof coverageGaps>[0] }) {
  const gaps = coverageGaps(cover)
  if (gaps.length === 0) {
    return null
  }
  return (
    <section className="alert alert--info" aria-label="Check your cover">
      <strong>Worth checking</strong>
      <ul>
        {gaps.map((gap) => (
          <li key={gap.id}>
            <strong>{gap.title}.</strong> {gap.explanation}
          </li>
        ))}
      </ul>
    </section>
  )
}
