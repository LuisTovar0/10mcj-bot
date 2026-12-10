import { randomUUID } from "node:crypto";
import { Container, Service } from "typedi";
import config from "../../config";
import type {
  default as IMediaQuotaRepo, MediaReservation,
} from "../../persistence/repos/interfaces/i-media-quota.repo";
import { TelegramRejection } from "./telegram-rejection";

type MediaKind = 'image' | 'video';
type ReservationResult = { status: 'reserved'; reservation: MediaReservation }
    | { status: 'denied'; notice: string };

const dailyLimit = 3;
const leaseMs = 30 * 60_000;
const lisbonDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit',
});

@Service({ factory: () => new MediaQuota(Container.get(config.deps.repo.mediaQuota.name)) })
export default class MediaQuota {
  constructor(
      private readonly repo: IMediaQuotaRepo,
      private readonly now: () => Date = () => new Date(),
  ) {}

  async reserve(userId: number, kind: MediaKind): Promise<ReservationResult> {
    const now = this.now();
    const reservation = { key: `${ userId }:${ kind }:${ lisbonDate.format(now) }`, id: randomUUID() };
    try {
      if (await this.repo.reserve(reservation, now, new Date(now.getTime() + leaseMs), dailyLimit)) {
        return { status: 'reserved', reservation };
      }
      const media = kind === 'image' ? 'capas com IA' : 'vídeos';
      return {
        status: 'denied',
        notice: `As ${ dailyLimit } vagas de hoje para ${ media } estão ocupadas. Tenta novamente mais tarde. O limite renova à meia-noite, hora de Lisboa.`,
      };
    } catch {
      console.warn('[media-quota] Could not reserve a slot.');
      return { status: 'denied', notice: 'Não consegui verificar o limite diário. Tenta novamente daqui a pouco.' };
    }
  }

  async release(reservation: MediaReservation, state: 'reserved' | 'uploading' = 'reserved'): Promise<void> {
    await this.repo.release(reservation, state).catch(() => {
      console.warn('[media-quota] Could not release a reservation.');
    });
  }

  async deliver(reservation: MediaReservation, send: () => Promise<void>, signal?: AbortSignal): Promise<void> {
    await this.beginDelivery(reservation, signal);
    try {
      await send();
    } catch (error) {
      if (error instanceof TelegramRejection) {
        await this.release(reservation, 'uploading');
      }
      throw error;
    }
    await this.recordDelivery(reservation);
  }

  // The private file is ready for the authenticated user, regardless of the separate Telegram copy.
  async completeWebResult(reservation: MediaReservation, signal: AbortSignal): Promise<void> {
    await this.beginDelivery(reservation, signal);
    await this.recordDelivery(reservation);
  }

  private async beginDelivery(reservation: MediaReservation, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!await this.repo.beginUpload(reservation, this.now())) throw new Error('Media reservation expired.');
    if (signal?.aborted) {
      await this.release(reservation, 'uploading');
      signal.throwIfAborted();
    }
  }

  private async recordDelivery(reservation: MediaReservation): Promise<void> {
    // The slot stays occupied if the send succeeds but recording the confirmation fails.
    await this.repo.complete(reservation).catch(() => {
      console.warn('[media-quota] Could not record confirmed delivery.');
    });
  }
}
