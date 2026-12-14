import { createCanvas, loadImage } from 'canvas';
import { imageSize } from 'image-size';
import { describe, it } from 'mocha';
import assert from 'node:assert/strict';
import { emptyFile, uploadLimitBytes, uploadTooLarge } from '../../../src/service/media-limits';
import { normalizePhoto } from '../../../src/service/mini-app-media/photo';

describe('Mini App photos', () => {
  it('converts a transparent PNG to a white-backed JPEG without enlarging it', async () => {
    const png = createCanvas(48, 27).toBuffer('image/png');
    const jpeg = await normalizePhoto(new Blob([ new Uint8Array(png) ]));
    assert.deepEqual(imageSize(jpeg), { type: 'jpg', width: 48, height: 27 });
    const context = createCanvas(48, 27).getContext('2d');
    context.drawImage(await loadImage(jpeg), 0, 0);
    assert.deepEqual([ ...context.getImageData(0, 0, 1, 1).data ], [ 255, 255, 255, 255 ]);
  });

  it('distinguishes excessive resolution from invalid images and file size errors', async () => {
    const png = createCanvas(1, 1).toBuffer('image/png');
    // Exercise the header check without allocating a large decoded image.
    png.writeUInt32BE(8001, 16);
    png.writeUInt32BE(8000, 20);
    await assert.rejects(normalizePhoto(new Blob([ new Uint8Array(png) ])), /64 megapíxeis/);
    await assert.rejects(normalizePhoto(new Blob([ 'bad image' ], { type: 'image/png' })), {
      status: 400, message: 'Escolhe uma imagem JPEG ou PNG válida.',
    });
    await assert.rejects(normalizePhoto(new Blob()), { status: 400, message: emptyFile });
    await assert.rejects(normalizePhoto(new Blob([ new Uint8Array(uploadLimitBytes + 1) ])), {
      status: 413, message: uploadTooLarge,
    });
  });
});
