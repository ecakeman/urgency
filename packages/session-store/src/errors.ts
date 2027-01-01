export type SessionStoreErrorCode =
  | 'invalid_input'
  | 'not_found'
  | 'conflict'
  | 'unsupported_schema_version'
  | 'not_migrated'
  | 'closed';

export class SessionStoreError extends Error {
  constructor(
    readonly code: SessionStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SessionStoreError';
  }
}
