'use client';
import { displayDate,today } from './date-field.jsx';

export const currentTerm = entry => today()<entry.term2_starts_on?'1':'2';

export function MinimumWarning({ t,entry,pupils }) {
  const count = pupils.filter(person=>person.term_grade_count<entry.grade_minimum).length;
  if (!count) return null;
  const deadline = currentTerm(entry)==='1' ? new Date(Date.parse(entry.term2_starts_on)-86400000).toISOString().slice(0,10) : entry.ends_on;
  return <p className="minimum-warning">
    <span className="badge warn">{t('Недовољно оцена')} · {count}</span>{' '}
    <small>{t('Најмање')} {entry.grade_minimum} · {t('Рок')} {displayDate(deadline)}</small>
    {entry.verify_minimum && <small>{t(' · Проверите правило за средњу школу.')}</small>}
  </p>;
}
