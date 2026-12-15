# MI-csatlakozó (MCP)

A tárhely egy MCP-szervert is tartalmaz, amelyet a ChatGPT, a Claude és a Gemini egyedi
csatlakozóként tud használni: böngészhetnek, kereshetnek, fájlokat olvashatnak (szöveg, PDF,
Word, képek), mappákat hozhatnak létre, áthelyezhetnek, átnevezhetnek, kukába tehetnek és
visszaállíthatnak, kis fájlokat tölthetnek fel, megosztási és fájlkérő linkeket készíthetnek.

**Végleges törlésre soha nem képes.** A kukát csak a webes felületen lehet üríteni.

- Végpont: `https://api.tarhely.vizitor.hu/mcp` (Streamable HTTP, OAuth 2.1)
- Kód: `backend/src/mcp/` (`oauth.ts`, `server.ts`, `tools.ts`, `extract.ts`)
- Ugyanez az OAuth-szerver szolgálja ki az asztali feltöltőt is, csak feltöltési joggal: `docs/DESKTOP.md`

## Bekapcsolás a VPS-en

A `/opt/file-sharer/backend/.env` fájlba:

```ini
MCP_ENABLED=true
MCP_PUBLIC_URL=https://api.tarhely.vizitor.hu
```

Majd `sudo systemctl restart file-sharer`. Ellenőrzés:

```bash
curl -s https://api.tarhely.vizitor.hu/.well-known/oauth-protected-resource/mcp
```

Egy `"resource":"https://api.tarhely.vizitor.hu/mcp"` sort tartalmazó JSON-t kell kapni.
Ha 404 vagy 403 jön, az nginx valószínűleg tiltja a `/.well-known/` utat (pl. egy
`location ~ /\.` szabály): ilyenkor a `/.well-known/oauth-` kezdetű utakat is a backendre
kell engedni.

## Csatlakozás

Mindhárom alkalmazásban csak a végpont címét kell megadni; a bejelentkezés automatikus
(dinamikus kliensregisztráció + OAuth). A kapcsolódáskor megnyílik a tárhely engedélyező
oldala, ahol:

1. kiválasztod a jogosultságot: **Olvasás és módosítás** vagy **Csak olvasás**;
2. bepipálod, mely **védett mappákat** (pl. Szerződések) láthatja, mindegyiket a saját jelszavával
   (alapból egyiket sem látja);
3. megadod a **tulajdonosi jelszót**.

- **ChatGPT (Business):** a munkaterület adminja kapcsolja be a fejlesztői módot / egyedi MCP
  csatlakozók létrehozását (Workspace settings → Apps / Permissions), majd *Create* → MCP URL →
  OAuth → *Scan tools* → *Create*.
- **Claude:** Beállítások → Csatlakozók (Connectors) → *Egyéni csatlakozó hozzáadása* → URL.
  Az ingyenes csomagban egy egyéni csatlakozó adható hozzá.
- **Gemini:** a Gemini webes felületén a csatlakoztatott alkalmazások (Connected Apps) között egyéni
  alkalmazásként, az MCP URL megadásával. Gemini CLI-ben a `settings.json` `mcpServers` részébe:
  `"vizitor": { "httpUrl": "https://api.tarhely.vizitor.hu/mcp" }`, majd `/mcp auth vizitor`.

A menük neve gyakran változik; ha valami nem stimmel, az adott alkalmazás súgójában az
„egyéni MCP-csatlakozó” (custom MCP connector) leírását érdemes keresni.

## Biztonság

- Minden kapcsolat egy tulajdonosi munkamenet: a **Napló → bejelentkezett eszközök** listában
  „ChatGPT · MI-csatlakozó” néven látszik, és ott egy kattintással megszüntethető.
- A műveletek a naplóban ugyanúgy megjelennek, mint a böngészőből végzettek.
- Hozzáférési token 1 óráig él, a frissítő token 90 napig, és minden használatkor cserélődik;
  egy régi frissítő token újbóli használata a kapcsolatot azonnal megszünteti.
- A jelszavas próbálkozások a bejelentkezéssel közös korlát alá esnek (alapból 5/perc/IP).
- A `get_download_link` 30 percig érvényes, bejelentkezés nélkül letölthető linket ad; csak annak
  add tovább, akinek szánod.
- Az MI egy fájl szövegét is elolvashatja; amit ott ír, azt az MI-szolgáltató feldolgozza. Bizalmas
  szerződéseknél ezt érdemes mérlegelni, és szükség esetén csak olvasási jogot vagy védett mappa
  nélküli kapcsolatot adni.

## Eszközök

| Eszköz | Mit csinál | Írás |
|---|---|---|
| `list_spaces` | Tárhelyek (meghajtó, védett mappák) és foglaltság | |
| `list_folder` | Egy mappa tartalma | |
| `search` | Keresés név és útvonal szerint, valamint a PDF-, Word- és szöveges fájlok tartalmában (ékezet nélkül is); a tartalmi találatok kiemelt részletet adnak | |
| `recent_files` | Legutóbbi fájlok, fájlkérőn feltöltőkkel | |
| `read_file` | Szöveg, PDF, Word (.docx) szövege; képek előnézete | |
| `get_download_link` | 30 perces letöltési link (fájl vagy mappa ZIP) | |
| `list_trash`, `list_share_links`, `list_file_requests` | Listák | |
| `create_folder` | Mappa (és hiányzó szülők) létrehozása | ✓ |
| `rename`, `move`, `set_star` | Átnevezés, áthelyezés (tárhelyek között is), csillag | ✓ |
| `trash`, `restore` | Kukába helyezés, visszaállítás | ✓ |
| `upload_file` | Fájl mentése (max. 10 MB) | ✓ |
| `create_share_link`, `revoke_share_link` | Nyilvános link (mappánál `allow_upload`: a látogatók fel is tölthetnek) | ✓ |
| `create_file_request`, `revoke_file_request` | Fájlkérő link partnereknek | ✓ |
