import type { RunOutcome, ScoringGap } from './outcome';

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function GapList({ gaps, nameOf }: { gaps: ScoringGap[]; nameOf: (model: string) => string }) {
  return <ul>{gaps.map((gap, index) => <li key={`${gap.model}/${gap.scenario}/${index}`}>
    <div><b>{nameOf(gap.model)}</b>{gap.scenario && <span>{gap.scenario}</span>}</div>
    <p>{gap.reason}</p>
  </li>)}</ul>;
}

/** What went wrong in a run: model/scenario pairs left unscored, and scores with a problem noted. */
export default function OutcomeNotes({ outcome, total, nameOf, className = '' }: {
  outcome: RunOutcome;
  total: number;
  nameOf: (model: string) => string;
  className?: string;
}) {
  if (!outcome.gaps.length && !outcome.notes.length) return null;
  const unscored = outcome.unscored.length;
  const partly = outcome.partlyScored.length;
  const gapTitle = unscored
    ? `${unscored} of ${plural(total, 'model')} not scored`
    : partly ? `${plural(partly, 'model')} missing a scenario score`
      : `${plural(outcome.gaps.length, 'model/scenario pair')} not scored`;
  const smallerPanels = outcome.notes.every(note => note.judgeMiss);
  return <section className={`outcome-notes ${className}`.trim()} aria-label="Scoring problems">
    {outcome.gaps.length > 0 && <div className="outcome-group gaps">
      <h2>{gapTitle}</h2>
      <p className="outcome-hint">Each line is a model and scenario that got no score, and why.</p>
      <GapList gaps={outcome.gaps} nameOf={nameOf}/>
    </div>}
    {outcome.notes.length > 0 && <div className="outcome-group panels">
      <h2>{smallerPanels ? 'Scored by a smaller panel' : 'Scored, with problems noted'}</h2>
      <p className="outcome-hint">{smallerPanels
        ? 'A judge could not score these, so their scores come from the remaining judges.'
        : 'These have a score, but part of the scoring failed. Each line says what.'}</p>
      <GapList gaps={outcome.notes} nameOf={nameOf}/>
    </div>}
  </section>;
}
