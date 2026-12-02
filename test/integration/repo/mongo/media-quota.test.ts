import { afterEach, before, describe, it } from "mocha";
import mongoose from "mongoose";
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import DbConnector from "../../../../src/persistence/repos/db-connector";
import type { MediaReservation } from "../../../../src/persistence/repos/interfaces/i-media-quota.repo";
import MediaQuotaMongoRepo from "../../../../src/persistence/repos/mongodb/media-quota.mongo.repo";
import MediaQuota from "../../../../src/service/telegram-bot/media-quota";

describe('Telegram media quotas in MongoDB', () => {
  const userId = randomInt(2 ** 40, 2 ** 42);
  const collection = () => mongoose.connection.collection<{ _id: string }>('telegram-media-quotas');

  before(() => DbConnector.getInstance().connect(true));
  afterEach(() => collection().deleteMany({ _id: { $regex: `^${ userId }:` } }));

  async function reserve(quota: MediaQuota, kind: 'image' | 'video'): Promise<MediaReservation> {
    const result = await quota.reserve(userId, kind);
    assert.equal(result.status, 'reserved');
    return result.reservation;
  }

  it('reserves exactly three slots across concurrent callers and persists deliveries across instances', async () => {
    const first = new MediaQuota(new MediaQuotaMongoRepo());
    const second = new MediaQuota(new MediaQuotaMongoRepo());
    const results = await Promise.all(Array.from({ length: 12 }, (_, index) =>
        (index % 2 ? first : second).reserve(userId, 'image')));
    const holds = results.flatMap(result => result.status === 'reserved' ? [ result.reservation ] : []);
    assert.equal(holds.length, 3);
    for (const hold of holds) {
      await first.deliver(hold, async () => {});
      await first.release(hold);
    }

    const fresh = new MediaQuota(new MediaQuotaMongoRepo());
    assert.equal((await fresh.reserve(userId, 'image')).status, 'denied');
    assert.equal((await fresh.reserve(userId, 'video')).status, 'reserved');
    const ttl = (await collection().indexes()).find(index => index.key.deleteAfter === 1);
    assert.equal(ttl?.expireAfterSeconds, 0);
  });

  it('reclaims abandoned reservations and keeps uploads with an unknown outcome occupied', async () => {
    let now = new Date();
    const repo = new MediaQuotaMongoRepo();
    // Keep both simulated times well before midnight on a day whose record has yet to expire.
    now.setUTCDate(now.getUTCDate() + 1);
    now.setUTCHours(12, 0, 0, 0);
    const quota = new MediaQuota(repo, () => now);
    const abandoned = await reserve(quota, 'video');
    const uploading = await reserve(quota, 'video');
    const delivered = await reserve(quota, 'video');
    assert.equal(await repo.beginUpload(uploading, now), true);
    await quota.deliver(delivered, async () => {});

    assert.equal((await quota.reserve(userId, 'video')).status, 'denied');
    now = new Date(now.getTime() + 30 * 60_000);
    assert.equal(await repo.beginUpload(abandoned, now), false);
    await reserve(quota, 'video');
    await quota.release(uploading);
    assert.equal((await quota.reserve(userId, 'video')).status, 'denied');
    await repo.release(uploading, 'uploading');
    await reserve(quota, 'video');
  });

  it('uses the Lisbon midnight boundary in both winter and summer and keeps late deliveries on their start day', async () => {
    const year = new Date().getUTCFullYear() + 1;
    for (const [ month, lastSecond, midnight ] of [
      [ '01', '23:59:59', `${ year }-01-15T00:00:00Z` ],
      [ '07', '22:59:59', `${ year }-07-14T23:00:00Z` ],
    ]) {
      let now = new Date(`${ year }-${ month }-14T${ lastSecond }Z`);
      const quota = new MediaQuota(new MediaQuotaMongoRepo(), () => now);
      const late = await reserve(quota, 'image');
      assert.equal(late.key, `${ userId }:image:${ year }-${ month }-14`);
      await reserve(quota, 'image');
      await reserve(quota, 'image');
      assert.equal((await quota.reserve(userId, 'image')).status, 'denied');
      now = new Date(midnight);
      await quota.deliver(late, async () => {});
      for (let count = 0; count < 3; count++) {
        const hold = await reserve(quota, 'image');
        assert.equal(hold.key, `${ userId }:image:${ year }-${ month }-15`);
      }
      assert.equal((await quota.reserve(userId, 'image')).status, 'denied');
    }
  });
});
