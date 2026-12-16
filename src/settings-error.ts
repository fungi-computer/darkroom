/** Settings that cannot be used for a Media operation or private image preview. */
export class MediaSettingsError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MediaSettingsError";
  }
}
