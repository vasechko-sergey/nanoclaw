/** What the host itself says about a batch of clips: two lines to its owner, one message to the trainer. */

/** On the server a minute of film takes up to 12 minutes: the counting gives way to everything else there. */
const MINUTES_PER_FILM_MINUTE = 12;

function plural(n: number, one: string, few: string, many: string): string {
  const d = n % 10;
  const teen = n % 100 >= 11 && n % 100 <= 14;
  if (d === 1 && !teen) return one;
  return d >= 2 && d <= 4 && !teen ? few : many;
}

/** «15 минут», «час», «1,5 часа», «2 часа». Rounded: the time is a guess and must not look like more. */
export function roughly(minutes: number): string {
  if (minutes < 55) return `${Math.ceil(minutes / 5) * 5} минут`;
  const hours = Math.max(1, Math.round(minutes / 30) / 2);
  if (hours === 1) return 'час';
  if (!Number.isInteger(hours)) return `${String(hours).replace('.', ',')} часа`;
  return `${hours} ${plural(hours, 'час', 'часа', 'часов')}`;
}

/** `seconds`: the film of all clips in the queue, those of other batches too. */
export function acceptedLine(clips: number, seconds: number): string {
  const count = `${clips} ${plural(clips, 'ролик', 'ролика', 'роликов')}`;
  return `Принял ${count}. Разбор будет примерно через ${roughly(Math.ceil(seconds / 60) * MINUTES_PER_FILM_MINUTE)}, пришлю сюда.`;
}

export const STUCK_LINE =
  'Ролики у меня, но подсчёт сейчас стоит, поэтому разбор задержится. Как посчитаю, пришлю его сюда.';

/** Payne's skill form-check starts on the first line, word for word. */
export function readyMessage(batch: string, text: string): string {
  const ready = `Ролики готовы: партия ${batch}`;
  return text ? `${ready}\nБоец написал вместе с роликами: «${text}»` : ready;
}
