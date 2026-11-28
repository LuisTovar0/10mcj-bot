import type { ThumbnailBackground } from "../../../../domain/simple-user";
import { separatorColors, type ThumbnailStyle } from "../../../../domain/thumbnail-style";
import { menuButton } from "../../bot-menu";

interface ThumbnailReviewDetails {
  title: string;
  date: string;
  background: ThumbnailBackground;
  style?: ThumbnailStyle;
  specialTag: string | null;
  notice?: string;
}

const emptyTag = '(vazia)';

export function backgroundLabel(source: ThumbnailBackground): string {
  switch (source.kind) {
    case 'built-in':
      return 'Imagem incluída (rapaz.jpg)';
    case 'gallery':
      return `Galeria (${ source.id })`;
    case 'telegram':
      return 'Foto enviada no Telegram';
  }
}

export function thumbnailReview(details: ThumbnailReviewDetails, isAi: boolean, requestedPage: number) {
  const { title, date, background, style, specialTag, notice } = details;
  const summary = [ notice, `Título: ${ title }`, `Data: ${ date }`, `Fundo: ${ backgroundLabel(background) }` ]
      .filter(Boolean);
  const rows = [
    [ menuButton('CRIAR IMAGEM', 'thumbnail_create') ],
    [ menuButton('Alterar título', 'thumbnail_title'), menuButton('Alterar data', 'thumbnail_date') ],
  ];
  const backgroundButton = menuButton('Alterar imagem', 'thumbnail_background');
  const cancelButton = menuButton('Cancelar', 'cancel');
  let italicStart: number | undefined;
  if (style) {
    const { layout, template, separatorColor } = style;
    const lineLabel = separatorColor === separatorColors.blue ? 'Azul'
        : separatorColor === separatorColors.yellow ? 'Amarela' : separatorColor;
    const tagLabel = 'Etiqueta de dia especial: ';
    summary.push(`Modelo: ${ layout === 'vertical' ? 'Vertical' : 'Horizontal' }`);
    if (specialTag === null) italicStart = summary.join('\n').length + 1 + tagLabel.length;
    summary.push(`${ tagLabel }${ specialTag ?? emptyTag }`, `Linha separadora: ${ lineLabel }`);

    rows.push([ backgroundButton, menuButton('Cor da linha', 'thumbnail_color') ],
        [ menuButton(layout === 'vertical' ? 'Usar horizontal' : 'Usar vertical', 'thumbnail_layout'),
          menuButton(template === 'regular' ? 'Usar especial' : 'Usar regular', 'thumbnail_template') ]);
    if (template === 'special') rows.push([ menuButton('Alterar etiqueta', 'thumbnail_tag') ]);
    rows.push([ cancelButton ]);
  } else rows.push([ backgroundButton, cancelButton ]);

  const caption = summary.join('\n');
  if (!isAi) return { caption, rows, page: 0 };

  const pages = splitThumbnailCaption(caption, italicStart);
  const page = Math.max(0, Math.min(requestedPage, pages.length - 1));
  if (pages.length > 1) {
    const navigation = [];
    if (page > 0) navigation.push(menuButton(`Anterior (${ page }/${ pages.length })`, 'thumbnail_prev'));
    if (page + 1 < pages.length) navigation.push(menuButton(`Seguinte (${ page + 2 }/${ pages.length })`, 'thumbnail_next'));
    rows.unshift(navigation);
  }

  const pageStart = pages.slice(0, page).reduce((length, part) => length + part.length, 0);
  const pageEnd = pageStart + pages[page].length;
  const pageItalicStart = italicStart !== undefined && italicStart >= pageStart && italicStart + emptyTag.length <= pageEnd
      ? italicStart - pageStart : undefined;
  return { caption: thumbnailCaptionHtml(pages[page], pageItalicStart), rows, page };
}

function splitThumbnailCaption(caption: string, italicStart?: number): string[] {
  const pages: string[] = [];
  const italicEnd = italicStart === undefined ? undefined : italicStart + emptyTag.length;
  let start = 0;
  while (start < caption.length) {
    let end = start + caption.slice(start).match(/^[\s\S]{1,1024}/u)![0].length;
    // Keep the empty tag together so it can be italicized on a single page.
    if (italicStart !== undefined && italicEnd !== undefined && italicStart < end && italicEnd > end) {
      end = italicStart > start ? italicStart : italicEnd;
    }
    pages.push(caption.slice(start, end));
    start = end;
  }
  return pages;
}

function thumbnailCaptionHtml(text: string, italicStart?: number): string {
  const escapeHtml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  if (italicStart === undefined) return escapeHtml(text);

  const italicEnd = italicStart + emptyTag.length;
  const before = escapeHtml(text.slice(0, italicStart));
  const tag = escapeHtml(text.slice(italicStart, italicEnd));
  const after = escapeHtml(text.slice(italicEnd));
  return `${ before }<i>${ tag }</i>${ after }`;
}
