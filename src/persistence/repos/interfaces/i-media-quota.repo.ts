export interface MediaReservation {
  key: string;
  id: string;
}

export default interface IMediaQuotaRepo {
  reserve(reservation: MediaReservation, now: Date, leaseUntil: Date, limit: number): Promise<boolean>;

  beginUpload(reservation: MediaReservation, now: Date): Promise<boolean>;

  complete(reservation: MediaReservation): Promise<void>;

  release(reservation: MediaReservation, state: 'reserved' | 'uploading'): Promise<void>;
}
