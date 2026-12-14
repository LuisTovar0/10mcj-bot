export interface PublisherMessage {
  date: string;
  title: string;
  subtitle: string;
  emojis: string;
  youtube: string;
}

export const publisherInfoUrl = 'https://t.me/dezmincomjesus/424';

const graphemes = new Intl.Segmenter('pt', { granularity: 'grapheme' });
// An emoji property alone also matches ASCII digits and other keycap bases.
const emojiSequence = /^(?:\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*)*(?:[\u{E0020}-\u{E007E}]+\u{E007F})?)$/u;

export function emojiSegments(text: string): string[] | undefined {
  const segments = Array.from(graphemes.segment(text), item => item.segment);
  return segments.every(item => emojiSequence.test(item)) ? segments : undefined;
}

export function emojiCount(text: string): number | undefined {
  return emojiSegments(text)?.length;
}

export function youtubeLink(value: string): string | undefined {
  const address = URL.parse(value);
  if (!address || ![ 'https:', 'http:' ].includes(address.protocol) || address.username || address.password ||
      /\s/u.test(value) || ![ 'youtu.be', 'youtube.com', 'www.youtube.com', 'm.youtube.com' ].includes(address.hostname)) return;
  return address.href;
}

function html(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export function publisherTexts(input: PublisherMessage) {
  const date = input.date.slice(2).split('-').reverse().join('-');
  const title = [ input.emojis, input.title ].filter(Boolean).join(' ');
  const subtitle = input.subtitle.trim();
  const youtube = youtubeLink(input.youtube);
  const titleLine = title ? [ `*${ title }*`, subtitle ? `_${ subtitle }_` : '' ].filter(Boolean).join('\n') : '';
  const links = [ youtube ? '▶ YouTube' : '', '🌐 +Info' ].filter(Boolean).join(' ');
  const telegramText = [ date, [ title, subtitle ].filter(Boolean).join('\n'), links ].filter(Boolean).join('\n\n');
  const telegram = [
    date,
    [ `<b>${ html(title) }</b>`, subtitle && `<i>${ html(subtitle) }</i>` ].filter(Boolean).join('\n'),
    [ youtube && `<a href="${ html(youtube) }">▶ YouTube</a>`, `<a href="${ publisherInfoUrl }">🌐 +Info</a>` ].filter(Boolean).join(' '),
  ].filter(Boolean).join('\n\n');
  const whatsapp = [ youtube ? input.youtube : '', titleLine ].filter(Boolean).join('\n\n');
  return { date, title, subtitle, youtube, telegram, telegramText, whatsapp };
}
