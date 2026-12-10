import { createCanvas, loadImage } from 'canvas';
import { imageSize } from 'image-size';
import { MiniAppError } from '../telegram-mini-app/mini-app-error';

export async function normalizePhoto(file: Blob): Promise<Buffer> {
  if (!file.size || file.size > 20 * 1024 * 1024)
    throw new MiniAppError(400, 'Escolhe uma imagem com até 20 MB.');
  const bytes = Buffer.from(await file.arrayBuffer());
  try {
    const { type, width, height } = imageSize(bytes);
    if ((type !== 'jpg' && type !== 'png') || !width || !height || width * height > 20_000_000)
      throw new Error('Unsupported image');
    const decoded = await loadImage(bytes);
    const scale = Math.min(1, 2000 / Math.max(decoded.width, decoded.height));
    const canvas = createCanvas(Math.max(1, Math.round(decoded.width * scale)), Math.max(1, Math.round(decoded.height * scale)));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(decoded, 0, 0, canvas.width, canvas.height);
    return canvas.toBuffer('image/jpeg', { quality: 0.9 });
  } catch {
    throw new MiniAppError(400, 'Escolhe uma imagem JPEG ou PNG válida, até 20 megapíxeis.');
  }
}
