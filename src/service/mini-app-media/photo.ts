import { imageSize } from 'image-size';
import sharp from 'sharp';
import { emptyFile, photoLimitMegapixels, uploadLimitBytes, uploadTooLarge } from '../media-limits';
import { MiniAppError } from '../telegram-mini-app/mini-app-error';

const limitInputPixels = photoLimitMegapixels * 1_000_000;

export async function normalizePhoto(file: Blob): Promise<Buffer> {
  if (!file.size) throw new MiniAppError(400, emptyFile);
  if (file.size > uploadLimitBytes) throw new MiniAppError(413, uploadTooLarge);
  const bytes = Buffer.from(await file.arrayBuffer());
  try {
    const { type, width, height } = imageSize(bytes);
    if ((type !== 'jpg' && type !== 'png') || !width || !height) throw new Error('Unsupported image');
    if (width * height > limitInputPixels)
      throw new MiniAppError(400, `A resolução da imagem excede ${ photoLimitMegapixels } megapíxeis. Reduz a resolução e tenta novamente.`);

    // Shrink during decoding instead of allocating a full-resolution canvas for large photos.
    return await sharp(bytes, { limitInputPixels })
        .autoOrient()
        .resize(2000, 2000, { fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#fff' })
        .jpeg({ quality: 90 })
        .toBuffer();
  } catch (error) {
    if (error instanceof MiniAppError) throw error;
    throw new MiniAppError(400, 'Escolhe uma imagem JPEG ou PNG válida.');
  }
}
