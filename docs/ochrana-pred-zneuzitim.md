# Ochrana před zneužitím freepages.dev: co udělat ručně

Návod pro provozovatele. Formulář pro nahlášení a jeho vyřizování v administraci
už jsou hotové v kódu (viz poslední kapitola). Tady jsou kroky, které musíte
udělat sami mimo kód. Seřazené jsou podle důležitosti.

> Tohle je praktický přehled, ne právní rada. Jestli služba poroste nebo na ní
> začnete vydělávat, nechte si podmínky jednou zkontrolovat od právníka
> se zaměřením na IT a DSA.

---

## 1. Weby na subdoménách (pokud ještě nejsou)

Aby šlo v prohlížečích a antivirech blokovat jeden špatný web a ne celou doménu,
musí mít každý web vlastní subdoménu (`jmeno.freepages.dev`), ne cestu
(`freepages.dev/jmeno/`).

1. V DNS (Cloudflare) přidejte záznam `*` (wildcard) typu A/AAAA nebo CNAME,
   který míří na server.
2. Na serveru nastavte proměnnou prostředí `SITE_DOMAIN=freepages.dev`
   a restartujte aplikaci. Staré adresy `freepages.dev/jmeno/` se samy
   přesměrují na subdomény.
3. Ověřte, že `https://nejaky-web.freepages.dev/` funguje s HTTPS. V Cloudflare
   pokrývá Universal SSL první úroveň subdomén zdarma.

## 2. Zápis do Public Suffix List (PSL), nejdůležitější krok

Public Suffix List říká prohlížečům, že `*.freepages.dev` jsou weby různých lidí
(stejně jako `github.io` nebo `netlify.app`). Díky tomu:

- Google Safe Browsing a antiviry blokují jen konkrétní subdoménu,
  ne celé freepages.dev,
- cizí weby si nemůžou navzájem číst ani nastavovat cookies,
- je to výrazně lepší ochrana vaší hlavní domény, administrace a přihlášení.

Postup:

1. Přidejte do DNS TXT záznam:
   ```
   _psl.freepages.dev.  TXT  "https://github.com/publicsuffix/list/pull/ČÍSLO"
   ```
   Číslo pull requestu doplníte po kroku 3. Záznam můžete přidat i dodatečně.
2. Na GitHubu forkněte https://github.com/publicsuffix/list a do souboru
   `public_suffix_list.dat` přidejte do sekce `===BEGIN PRIVATE DOMAINS===`
   (abecedně podle domény) blok:
   ```
   // freepages.dev : https://freepages.dev
   // Submitted by Martin Balcar <martin@freepages.dev>
   freepages.dev
   ```
   Pozor: zapisuje se `freepages.dev`, ne `*.freepages.dev`. Celá doména se tím
   stane „veřejnou příponou“. Aplikace (přihlášení, administrace) na
   `freepages.dev` funguje dál: přihlašovací cookie je vázaná jen na přesnou
   adresu (nemá atribut `Domain`), takže ji prohlížeč přijme. Cookies jen
   nepůjde sdílet mezi `freepages.dev` a subdoménami, a to je přesně to, co
   chcete. Pokud byste aplikaci i weby chtěli mít úplně oddělené, je ještě
   čistší dát weby na jinou doménu (např. `freepages.site`) a do PSL zapsat tu.
3. Otevřete pull request a vyplňte šablonu (proč to potřebujete: „hosting
   statických webů různých uživatelů na subdoménách“). Doménu musíte mít
   zaregistrovanou ještě alespoň 2 roky. Prodlužte ji předem.
4. Schválení trvá týdny až měsíce. Do prohlížečů se změna dostane s jejich
   dalšími verzemi.

## 3. Google Search Console a Safe Browsing

Abyste se o phishingu na svých webech dozvěděl dřív, než Google zablokuje doménu:

1. Jděte na https://search.google.com/search-console a přidejte službu typu
   **Doména** `freepages.dev`. Ověření se dělá TXT záznamem v DNS.
2. V nastavení zapněte e-mailová upozornění. Při nálezu phishingu nebo malwaru
   přijde zpráva **„Bezpečnostní problémy“** se seznamem adres.
3. Když přijde: najděte web v administraci (tlačítko **Soubory** ukáže obsah),
   smažte ho, a pak v Search Console v sekci **Bezpečnostní problémy** klikněte
   na **Požádat o kontrolu**.
4. Konkrétní adresu můžete kdykoli ověřit na
   https://transparencyreport.google.com/safe-browsing/search

Totéž (volitelně) pro Microsoft: https://www.bing.com/webmasters (SmartScreen).

## 4. Pravidelná kontrola nových webů

Admin dostává e-mail o webech, které čekají na kontrolu (`ADMIN_NOTIFY=review`, výchozí; `all` posílá i každý nový web). Weby, které Claude vyhodnotí jako spam, se od `AUTO_HIDE_FROM` samy skryjí před vyhledávači a vlastník dostane odůvodnění; v administraci je pak necháte skryté, nebo označíte „Není to spam“. Smazání a blokace jsou vždy ruční. Doporučená rutina:

- Nový web otevřete v administraci tlačítkem **Soubory** a projděte `index.html`.
  Podezřelé znaky phishingu:
  - formuláře s heslem nebo číslem karty,
  - loga bank, pošty, Microsoftu, Apple, Netflixu, kurýrních služeb,
  - `<form action="https://…">` na cizí server nebo odesílání přes `fetch`
    na Telegram či Discord,
  - silně zamaskovaný (obfuskovaný) JavaScript,
  - soubory `.exe`, `.apk`, `.scr` a `.zip` s nimi.
- Když si nejste jistí, otevřete web v anonymním okně, nic do něj nezadávejte.
- Při phishingu web smažte a účet zablokujte (Uživatelé → ⋯ → Zakázat úpravy).
  Do zprávy majiteli napište důvod; e-mail odejde s odůvodněním, jak chce DSA.

## 5. Když přijde nahlášení

Nahlášení z formuláře `/nahlasit` přijde e-mailem a objeví se v administraci
na záložce **Nahlášení** (s červeným počtem otevřených).

1. Reagujte rychle, ideálně do 24 hodin, u phishingu a dětské pornografie
   hned.
2. Tlačítkem **Soubory** se podívejte na obsah.
3. Rozhodněte:
   - **Nezákonné / v rozporu s podmínkami:** v řádku nahlášení klikněte na
     **Smazat a zobrazit důvod**. Napíšete důvod česky (a volitelně anglicky).
     Web se smaže, na jeho adrese bude stránka „Tento web byl odstraněn /
     This site has been removed“ s důvodem a název už nikdo nepoužije.
     Majitel i oznamovatel dostanou důvod e-mailem a nahlášení se samo vyřídí.
     Kdybyste se spletl, v záložce Weby (Zobrazit smazané) je u webu
     ⋯ → **Uvolnit adresu**.
     Bez stránky o smazání jde web smazat přes ⋯ → **Jen smazat**.
   - **V pořádku:** rovnou **Vyřídit** s textem typu „Obsah podle nás neporušuje
     zákon ani podmínky, proto jsme ho ponechali.“
4. Text z **Vyřídit** odejde oznamovateli e-mailem (pokud zadal e-mail).
   Nahlášení zůstává v historii (zaškrtněte **Zobrazit vyřízená**).

### Zvlášť závažné případy

- **Sexuální zneužívání dětí (CSAM):** obsah si neukládejte ani nestahujte.
  Web okamžitě smažte, účet zablokujte, nic dalšího nemažte z koše
  (data zůstanou 90 dní jako důkaz) a nahlaste to:
  - Policii ČR: https://www.policie.cz → kontakty / oznámení, nebo osobně,
    nebo na tísňové lince 158,
  - linka Stop online: https://www.stoponline.cz
- **Ohrožení života nebo bezpečnosti** (výhrůžky, plánovaný útok): DSA čl. 18
  ukládá informovat policii bez zbytečného odkladu. Volejte 158.
- **Žádost policie nebo soudu o údaje:** v administraci najdete u webu
  i uživatele **Historii** s IP adresami a e-maily. Údaje vydávejte jen
  na písemnou žádost orgánu s uvedeným zákonným důvodem.

## 6. Kontaktní údaje a dokumenty (zkontrolujte, že sedí)

- `ABUSE_EMAIL` (proměnná prostředí): kontaktní e-mail, zobrazuje se v patičce.
  Schránku čtěte pravidelně, je to „jednotné kontaktní místo“ podle DSA.
- Podmínky (`/podminky`) a zásady (`/soukromi`) jsou připravené pro DSA
  i GDPR; formulář nahlášení je v nich popsaný. IČO a adresa v zásadách musí
  odpovídat skutečnosti.
- **Zpráva o transparentnosti (DSA čl. 15):** mikro a malé podniky (pod 50 lidí
  a 10 mil. € obratu) ji zveřejňovat nemusí, pokud nejsou velkou platformou.
  Nic dělat nemusíte, jen si vést přehled nahlášení, který máte v administraci.

## 7. Co je hotové v kódu

- Veřejný formulář **`/nahlasit`** (anglicky `/report`), odkaz v patičce
  („Nahlásit zneužití“) a v podmínkách. Obsahuje vše, co vyžaduje DSA čl. 16:
  adresu, důvod, vysvětlení, jméno a e-mail (u CSAM nepovinné) a prohlášení
  o dobré víře. Chráněný Turnstilem a limitem `REPORTS_PER_HOUR` (výchozí 10
  za hodinu z jedné IP).
- Oznamovatel dostane e-mail s potvrzením přijetí a později s rozhodnutím.
- Admin dostane e-mail o každém nahlášení s odkazem do administrace.
- Administrace: záložka **Nahlášení** (otevřená / vyřízená), tlačítko **Soubory**
  pro prohlížení obsahu webu, **Smazat a zobrazit důvod** (stránka o smazání
  v CZ i EN, název zablokovaný) a **Vyřídit** se zprávou oznamovateli.
- Nahlásit jde jen existující web: formulář adresu ověřuje už při psaní.
- Vyřízená nahlášení se po 3 letech samy smažou (tak to stojí v zásadách).
- Ze stránky webu se dá odkázat přímo na formulář s vyplněnou adresou:
  `https://freepages.dev/nahlasit?site=nazev-webu`.
