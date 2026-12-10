export class MiniAppError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}
