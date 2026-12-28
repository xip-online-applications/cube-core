export class CubejsHandlerError extends Error {
  public constructor(
    public readonly status: number,
    public readonly type: string,
    message: string,
    public readonly originalError?: Error,
    /** Tells the client apart what `message` says to a person */
    public readonly code?: string
  ) {
    super(message || type);
  }
}
