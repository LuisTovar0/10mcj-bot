import type { Meditation } from './meditation';

export function normalizeTitle(title: string): string {
  return title.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

export function titleIncludesMeditation(title: string, record: Meditation) {
  const meditation = normalizeTitle(record.title);
  return !!meditation && normalizeTitle(title).includes(meditation);
}

export function datesInTitle(title: string, yearLength: 2 | 4): string[] {
  const date = yearLength === 2 ? /(?<!\d)(\d{2})-(\d{2})-(\d{2})(?!\d)/g : /(?<!\d)(\d{1,2})-(\d{1,2})-(\d{4})(?!\d)/g;
  return Array.from(title.normalize('NFC').matchAll(date), ([ , day, month, year ]) =>
      year + '-' + month.padStart(2, '0') + '-' + day.padStart(2, '0'));
}
