/** Error bisnis yang aman ditampilkan ke pengguna (pesan Bahasa Indonesia). */
export class DomainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DomainError";
  }
}

export const fail = (code: string, message: string): never => {
  throw new DomainError(code, message);
};
