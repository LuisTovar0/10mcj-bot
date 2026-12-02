import { model, Schema } from "mongoose";
import { Service } from "typedi";
import type { default as IMediaQuotaRepo, MediaReservation } from "../interfaces/i-media-quota.repo";

type Slot = { id: string; state: 'reserved' | 'uploading' | 'delivered'; leaseUntil?: Date };
type DailyQuota = { _id: string; slots: Slot[]; deleteAfter: Date };

const schema = new Schema<DailyQuota>({
  _id: String,
  slots: [ new Schema<Slot>({
    id: String, state: String, leaseUntil: Date,
  }, { _id: false }) ],
  deleteAfter: Date,
}, { versionKey: false, writeConcern: { w: 'majority' } });
schema.index({ deleteAfter: 1 }, { expireAfterSeconds: 0 });
const dailyQuotas = model<DailyQuota>('TelegramMediaQuota', schema, 'telegram-media-quotas');

@Service()
export default class MediaQuotaMongoRepo implements IMediaQuotaRepo {
  async reserve({ key, id }: MediaReservation, now: Date, leaseUntil: Date, limit: number): Promise<boolean> {
    await dailyQuotas.init();
    const deleteAfter = new Date(now.getTime() + 72 * 60 * 60_000);
    const slot: Slot = { id, state: 'reserved', leaseUntil };
    const reserve = () => dailyQuotas.findOneAndUpdate({ _id: key }, [
      {
        $set: {
          deleteAfter: { $ifNull: [ '$deleteAfter', deleteAfter ] },
          slots: {
            $filter: {
              input: { $ifNull: [ '$slots', [] ] }, as: 'slot',
              cond: { $or: [ { $ne: [ '$$slot.state', 'reserved' ] }, { $gt: [ '$$slot.leaseUntil', now ] } ] },
            },
          },
        },
      },
      {
        $set: {
          slots: {
            $cond: [
              { $and: [ { $lt: [ { $size: '$slots' }, limit ] }, { $not: [ { $in: [ id, '$slots.id' ] } ] } ] },
              { $concatArrays: [ '$slots', [ slot ] ] },
              '$slots',
            ],
          },
        },
      },
    ], { updatePipeline: true, upsert: true, returnDocument: 'after', lean: true }).exec();

    // Two writers can both try to insert the first document for a day.
    const result = await reserve().catch(error => {
      if (error.code !== 11000) throw error;
      return reserve();
    });
    return result?.slots.some(slot => slot.id === id && slot.state === 'reserved') ?? false;
  }

  async beginUpload({ key, id }: MediaReservation, now: Date): Promise<boolean> {
    const update = await dailyQuotas.updateOne(
        { _id: key, slots: { $elemMatch: { id, state: 'reserved', leaseUntil: { $gt: now } } } },
        { $set: { 'slots.$.state': 'uploading' }, $unset: { 'slots.$.leaseUntil': '' } },
    );
    return update.modifiedCount === 1;
  }

  async complete({ key, id }: MediaReservation): Promise<void> {
    await dailyQuotas.updateOne(
        { _id: key, slots: { $elemMatch: { id, state: 'uploading' } } },
        { $set: { 'slots.$.state': 'delivered' } },
    );
  }

  async release({ key, id }: MediaReservation, state: 'reserved' | 'uploading'): Promise<void> {
    await dailyQuotas.updateOne({ _id: key }, { $pull: { slots: { id, state } } });
  }
}
