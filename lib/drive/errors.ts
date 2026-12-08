import { ApiError } from '@/lib/api/client'

const MESSAGES: Record<string, string> = {
  FILE_NOT_FOUND: 'A fájl már nem létezik.',
  FOLDER_NOT_FOUND: 'A mappa már nem létezik.',
  FOLDER_EXISTS: 'Ilyen nevű mappa már van itt.',
  FILE_EXISTS: 'Ilyen nevű fájl már van itt.',
  INVALID_FOLDER: 'Érvénytelen mappanév.',
  INVALID_FILENAME: 'Érvénytelen fájlnév.',
  INVALID_MOVE: 'Mappa nem helyezhető saját magába.',
  FILE_TOO_LARGE: 'A fájl túl nagy.',
  QUOTA_FILES: 'Elérted a fájlok maximális számát.',
  QUOTA_STORAGE: 'Megtelt a tárhely.',
  INSUFFICIENT_SERVER_STORAGE: 'Megtelt a szerver tárhelye.',
  RATE_LIMITED: 'Túl sok kérés. Várj egy kicsit.',
  UNAUTHORIZED: 'Lejárt a munkamenet. Jelentkezz be újra.',
  CSRF_MISMATCH: 'Lejárt a munkamenet. Töltsd újra az oldalt.',
  SPACE_LOCKED: 'A mappa le van zárva.',
  FORBIDDEN: 'Ehhez nincs jogosultságod.',
  SESSION_NOT_FOUND: 'Ez az eszköz már ki van jelentkeztetve.',
  SHARE_NOT_FOUND: 'A link már nem létezik.',
  REQUEST_NOT_FOUND: 'A link lejárt vagy nem létezik.',
  IMAGES_ONLY: 'Ide csak képek és videók tölthetők fel.',
  INVALID_FILE_TYPE: 'Ez a fájltípus nem tölthető fel.',
  VAULT_NOT_EMPTY: 'Csak üres védett mappa törölhető. Előbb ürítsd ki, a kukát is.',
  INVALID_NAME: 'A név 1–80 karakter lehet.',
  INVALID_PASSWORD_FORMAT: 'A jelszó legalább 6 karakter legyen.',
  INVALID_PASSWORD: 'Hibás jelszó.',
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code && MESSAGES[error.code]) return MESSAGES[error.code]
    if (error.status === 0) return 'Nincs kapcsolat a szerverrel.'
  }
  return 'Valami hiba történt.'
}
