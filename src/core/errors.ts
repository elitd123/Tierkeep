export class TierkeepError extends Error {
  constructor(
    message: string,
    public exitCode = 1,
  ) {
    super(message);
    this.name = "TierkeepError";
  }
}

export class NotFoundError extends TierkeepError {}
