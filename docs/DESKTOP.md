# Asztali feltöltő (vizitor drop)

A vizitor drop egy kis asztali app macOS-re és Windowsra: egy kapszula a képernyő alján, amire
ráhúzott fájlok felmennek a tárhelyre. A fájlok a **Saját meghajtó gyökerébe** kerülnek, „Új”
jelöléssel, és a webes felületen lehet őket rendszerezni.

- Repó: `alexgabe-dev/vizitor-drop` (Rust, Tauri 2; a felület sima HTML/CSS/JS a `ui/` mappában)
- Backend: `backend/src/mcp/oauth.ts` (`upload` jogosultság), `backend/src/server.ts`
  (`/api/v1/desktop/` végpontok), `backend/src/uploads/sessions.ts` (`markNew`)
- Tesztek: `backend/tests/desktop.test.ts`

## Feltétel a VPS-en

Az app ugyanazt az OAuth-szervert használja, mint az MI-csatlakozó, ezért ennek bekapcsolva
kell lennie a `/opt/file-sharer/backend/.env` fájlban:

```ini
MCP_ENABLED=true
MCP_PUBLIC_URL=https://api.tarhely.vizitor.hu
```

Más nem kell: nincs új környezeti változó, és migráció sem. Az nginx a `/api/`, `/oauth/` és
`/.well-known/` utakat már a backendre engedi (lásd `docs/MCP.md`). Ellenőrzés:

```bash
curl -s https://api.tarhely.vizitor.hu/.well-known/oauth-authorization-server; echo
curl -s -o /dev/null -w '%{http_code}\n' https://api.tarhely.vizitor.hu/api/v1/desktop/info
```

Az első egy JSON, benne `"files:upload"` a `scopes_supported` alatt. A második `401` (token nélkül
ez a helyes válasz). Ha `404`, a backend még a régi verzió.

## Telepítés

1. A `vizitor-drop` repóban: **Actions → build → Run workflow**. Pár perc múlva a futás oldalán
   letölthető a `.dmg` (macOS, Apple Silicon és Intel) és a `.exe` telepítő (Windows).
   `v*` címke (pl. `v1.0.1`) feltöltésekor magától is lefut.
2. A csomag nincs aláírva. macOS-en az első megnyitás: jobb klikk az appon → **Megnyitás**.
   Windowson: „További információ” → **Futtatás mindenképp**.
3. Indítás után megjelenik a kapszula (lakat ikonnal) és a menüsor- vagy tálcaikon.

## Bejelentkezés

Kattints a kapszulára. A böngészőben megnyílik a tárhely jóváhagyó oldala („Asztali feltöltő
engedélyezése”). Itt a tulajdonosi jelszó kell, és ha be van kapcsolva, a második lépés is
(passkey vagy e-mailben kapott kód). Jóváhagyás után a böngésző visszaadja a vezérlést az appnak
(`http://127.0.0.1:<port>/callback`), a lapot be lehet zárni.

Technikailag ez OAuth 2.1 engedélykód PKCE-vel, dinamikus kliensregisztrációval, loopback
visszairányítással. Az app a jelszót soha nem látja.

## Mit tud és mit nem

A kapcsolat `files:upload` jogosultságot kap, ami szűkebb az MI-csatlakozó „Csak olvasás”
jogánál is:

| Tud | Nem tud |
| --- | --- |
| Fájlt feltölteni a Saját meghajtó gyökerébe | Fájlokat vagy mappákat listázni, olvasni, letölteni |
| A feltöltés állapotát lekérdezni, megszakítani | Mappát választani, létrehozni, áthelyezni, törölni |
| | Védett mappákat elérni (a jóváhagyó oldal nem is kínálja fel) |
| | Az MCP-végpontot (`/mcp`) használni |

A backend oldalán:

- A `/api/v1/desktop/` alatti utak **csak** `files:upload` jogú bearer tokent fogadnak el.
  MI-csatlakozó tokenje, a böngésző munkamenet-sütije vagy token nélküli kérés 401-et kap.
  Mivel a böngésző bearer tokent magától sosem küld, ezeken az utakon nincs CSRF-ellenőrzés.
- A feltöltés-token máshova nem jut be: a `/api/v1/spaces/...` és a `/mcp` 401-et ad rá.
- A jóváhagyó oldalon a jogosultság nem választható. Ha valaki kézzel `access=write` mezőt küld,
  az sem bővíti a kapcsolatot (teszt fedi).
- A feltöltés ugyanaz a folytatható protokoll, mint a webes felületen: darabonként SHA-256,
  a tárhely kvótái és a fájlméret-korlát ugyanúgy érvényesek. A `complete` válasz csak
  `{ id, name }`, a fájl többi adatát nem adja vissza.
- A Naplóban a feltöltés a tulajdonos nevén szerepel, a bejelentkezés `desktop` részlettel.
  Saját feltöltésről nem megy e-mail értesítés.

## Végpontok

| Út | Szerep |
| --- | --- |
| `GET /api/v1/desktop/info` | Meghajtó neve, fájlméret-korlát, darabméret, a webes felület címe |
| `POST /api/v1/desktop/uploads/init` | Feltöltés indítása (`{ name, sizeBytes }`) |
| `PUT /api/v1/desktop/uploads/:id/chunks/:index` | Egy darab (`X-Checksum-Sha256` fejléccel) |
| `GET /api/v1/desktop/uploads/:id` | Állapot, megkapott darabok |
| `POST /api/v1/desktop/uploads/:id/complete` | Összefűzés, véglegesítés |
| `DELETE /api/v1/desktop/uploads/:id` | Megszakítás |

A tokeneket a meglévő `/oauth/register`, `/oauth/authorize` és `/oauth/token` adja ki
(`scope=files:upload`). A hozzáférési token 1 óráig él, a frissítő token 90 napig, és minden
frissítéskor cserélődik. Ha egy régi frissítő tokent újra felhasználnak, a backend lezárja
a kapcsolatot.

## Eszközök, kijelentkezés, visszavonás

- A kapcsolat a **Napló** oldalon, a bejelentkezett eszközök között „Asztali feltöltő” néven
  látszik (a böngésző helyén „vizitor drop”). Ott megszüntetve az app a következő kérésnél
  kijelentkezett állapotba kerül, és a kapszula lakatot mutat.
- Az app menüjében a **Kijelentkezés** csak a gépről törli a tokent. A szerveren a kapcsolat
  a Napló oldalon szüntethető meg, vagy 90 nap használatlanság után magától lejár.
- A frissítő token macOS-en a Kulcskarikában, Windowson a Hitelesítőadat-kezelőben van
  (`hu.vizitor.drop`).

## Hibakeresés

| Tünet | Ok, teendő |
| --- | --- |
| A jóváhagyó oldal „Ismeretlen alkalmazás” | Régi vagy lejárt regisztráció: kattints újra a kapszulára. |
| A böngésző hibát ad a jóváhagyás után | Tűzfal vagy proxy tiltja a `127.0.0.1` címet: engedélyezd a helyi címeket. |
| A kapszula újra lakatot mutat | A kapcsolatot megszüntették a Naplóban, vagy lejárt: jelentkezz be újra. |
| „Betelt a tárhely” | A tárhely fájlszám- vagy méretkvótája betelt (`MAX_FILES_PER_SPACE`, `MAX_SPACE_STORAGE_BYTES`). |
| „Túl nagy fájl” | A fájl nagyobb a `MAX_UPLOAD_BYTES` értékénél. |
| „Nincs kapcsolat” | Az app hat próbálkozás után feladta; az „Újra” gombbal folytatható. |
| `/api/v1/desktop/info` 404-et ad | A backend még a régi verzió: frissítsd (`docs/OPERATIONS.md`). |

Egy másik szerverrel (pl. helyi fejlesztés) a `VIZITOR_API` környezeti változóval lehet
indítani: `VIZITOR_API=http://127.0.0.1:3001 cargo tauri dev`.
