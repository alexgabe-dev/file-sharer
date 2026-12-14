export type ApiErrorCode =
  | 'SPACE_NOT_FOUND'
  | 'SESSION_NOT_FOUND'
  | 'FILE_NOT_FOUND'
  | 'THUMBNAIL_NOT_FOUND'
  | 'FOLDER_NOT_FOUND'
  | 'FOLDER_EXISTS'
  | 'FILE_EXISTS'
  | 'INVALID_FOLDER'
  | 'INVALID_FILENAME'
  | 'INVALID_FILE_TYPE'
  | 'INVALID_REQUEST'
  | 'INVALID_QUERY'
  | 'FILE_REQUIRED'
  | 'FILE_EMPTY'
  | 'FILE_TOO_LARGE'
  | 'TOO_MANY_FILES'
  | 'QUOTA_FILES'
  | 'QUOTA_STORAGE'
  | 'NOT_IN_TRASH'
  | 'STORAGE_ERROR'
  | 'RATE_LIMITED'
  | 'TOO_MANY_CONCURRENT'
  | 'UPLOAD_NOT_FOUND'
  | 'UPLOAD_EXPIRED'
  | 'UPLOAD_INVALID_STATE'
  | 'UPLOAD_INCOMPLETE'
  | 'INVALID_CHUNK'
  | 'CHECKSUM_MISMATCH'
  | 'INSUFFICIENT_SERVER_STORAGE'
  | 'UNAUTHORIZED'
  | 'INVALID_PASSWORD'
  | 'CSRF_MISMATCH'
  | 'INTERNAL_ERROR'
  | 'SPACE_LOCKED'
  | 'FORBIDDEN'
  | 'INVALID_MOVE'
  | 'SHARE_NOT_FOUND'
  | 'SHARE_PASSWORD_REQUIRED'
  | 'DOWNLOAD_DISABLED'
  | 'UPLOAD_DISABLED'
  | 'UPLOAD_NEEDS_FOLDER'
  | 'TOO_MANY_UPLOADS'
  | 'FOLDER_GONE'
  | 'VAULT_NOT_EMPTY'
  | 'SECOND_FACTOR_EXPIRED'
  | 'EMAIL_UNAVAILABLE'
  | 'EMAIL_FAILED'
  | 'CODE_EXPIRED'
  | 'INVALID_CODE'
  | 'NO_PASSKEY'
  | 'PASSKEY_FAILED'
  | 'PASSKEY_EXPIRED'
  | 'PASSKEY_NOT_FOUND'
  | 'LAST_FACTOR'
  | 'INVALID_NAME'
  | 'INVALID_PASSWORD_FORMAT'
  | 'REQUEST_NOT_FOUND'
  | 'REQUEST_PASSWORD_REQUIRED'
  | 'IMAGES_ONLY'

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ApiErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export function errorBody(code: ApiErrorCode, message: string) {
  return { error: { code, message } }
}
