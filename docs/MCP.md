# MI-csatlakozó (MCP)

A tárhely backendje egy közös vizitor MCP-szervert is tartalmaz, amelyet a ChatGPT, a Claude és a
Gemini egyedi csatlakozóként tud használni. Két területe van: a **tárhely** és a **vizitor.hu blog**.

A tárhelyen böngészhetnek, kereshetnek, fájlokat olvashatnak (szöveg, PDF,
Word, képek), mappákat hozhatnak létre, áthelyezhetnek, átnevezhetnek, kukába tehetnek és
visszaállíthatnak, kis fájlokat tölthetnek fel, megosztási és fájlkérő linkeket készíthetnek.

**A fájlokat véglegesen soha nem törölheti.** A kukát csak a webes felületen lehet üríteni.

A blogon cikkeket írhatnak, módosíthatnak, közzétehetnek, időzíthetnek, visszavonhatnak és törölhetnek,
valamint kezelhetik a képeket, kategóriákat és szerzőket. Lásd: [Blog](#blog-vizitorhu).

- Végpont: `https://api.tarhely.vizitor.hu/mcp` (Streamable HTTP, OAuth 2.1)
- Kód: `backend/src/mcp/` (`oauth.ts`, `server.ts`, `tools.ts`, `args.ts`), a blog: `backend/src/blog/`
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

## Blog (vizitor.hu)

A blogeszközök a `cms.vizitor.hu` (Payload CMS) API-ján keresztül dolgoznak, a CMS kódja nem változik.
Bekapcsolásuk:

1. CMS admin → **Felhasználók** → új fiók (pl. „MI-csatlakozó”), szerepkör: **Szerkesztő**. A fiókban
   „Enable API Key” → kulcs másolása → Mentés.
2. A `/opt/file-sharer/backend/.env` fájlba (`chmod 600`):

   ```ini
   BLOG_CMS_URL=https://cms.vizitor.hu
   BLOG_CMS_API_KEY=<a kulcs>
   ```

   Ha a CMS ugyanazon a gépen fut, `http://127.0.0.1:3010` is megadható.
3. `sudo systemctl restart file-sharer` (a `016_blog` migráció ekkor magától lefut).
4. A csatlakozót az MI-alkalmazásban **újra kell csatlakoztatni**. A korábbi kapcsolatok csak a
   tárhelyre kaptak engedélyt, a blogot nem látják.

A két változó nélkül a csatlakozó úgy működik, mint korábban, blog nélkül.

Hogyan dolgozik:

- **A mentés piszkozat.** Az élő cikk addig nem változik, amíg nincs közzétéve (`publish: true` vagy
  `blog_publish_article`). Közzététel után a CMS indítja a weboldal buildjét, ez pár perc
  (`blog_deploy_status`).
- **A szöveg Markdown.** Ami Markdownban nem fejezhető ki (pl. összevont cellás táblázat), az
  `{{blokk:…}}` jelként látszik, és mentéskor változatlanul visszakerül. A nem módosított bekezdések
  eredeti adata megmarad.
- **Törlés:** a CMS véglegesen töröl, ezért a backend előtte másolatot tesz a saját adatbázisába
  (`blog_trash`). A `blog_restore_article` ebből piszkozatot készít. A CMS adminjában törölt cikk
  így nem állítható vissza, ahhoz a CMS mentése kell.
- **Képek, kategóriák, szerzők** törlése végleges, de csak akkor engedett, ha semmi nem használja őket.
- A műveletek a Naplóban is látszanak.
- A kulcs visszavonása: a CMS-fiókban az API-kulcs kikapcsolása vagy a fiók törlése.

## Csatlakozás

Mindhárom alkalmazásban csak a végpont címét kell megadni; a bejelentkezés automatikus
(dinamikus kliensregisztráció + OAuth). A kapcsolódáskor megnyílik a tárhely engedélyező
oldala, ahol:

1. kiválasztod a tárhely jogosultságát: **Olvasás és módosítás** vagy **Csak olvasás**, és külön a
   blogét: **Szerkesztés és közzététel**, **Csak olvasás** vagy **Nincs hozzáférés**;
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

Blog:

| Eszköz | Mit csinál | Írás |
|---|---|---|
| `blog_overview` | Kategóriák, szerzők, cikkek száma, utolsó build | |
| `blog_list_articles`, `blog_get_article` | Cikkek keresése és olvasása (élő vagy legutóbb mentett változat) | |
| `blog_create_article`, `blog_update_article` | Új cikk, módosítás (egyes mezők, szövegcsere vagy teljes szöveg) | ✓ |
| `blog_publish_article`, `blog_unpublish_article` | Közzététel most vagy időzítve, időzítés törlése, visszavonás | ✓ |
| `blog_delete_article`, `blog_list_deleted`, `blog_restore_article` | Törlés, a törölt cikkek listája és visszaállítása | ✓ |
| `blog_list_versions`, `blog_restore_version` | Korábbi változatok | ✓ |
| `blog_list_images`, `blog_view_image`, `blog_upload_image`, `blog_update_image`, `blog_delete_image` | Képek; a tárhelyről is feltölthetők | ✓ |
| `blog_save_category`, `blog_delete_category`, `blog_save_author`, `blog_delete_author` | Kategóriák, szerzők | ✓ |
| `blog_deploy_status`, `blog_rebuild` | A weboldal frissítésének állapota, kézi újraépítés | ✓ |
