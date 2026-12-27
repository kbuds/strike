# Strike

**Every case. Every night.** Strike is a self-hosted gear tracker for touring bands and crews. Give every piece of gear a QR asset tag, build pack lists, and scan everything onto the truck at pack, load-out and load-in. A run can't be marked complete until every item has been scanned or manually checked with a note.

It's a Progressive Web App (PWA): open it in any phone browser and add it to the home screen. There's nothing to install from an app store, and it keeps working at venues with no signal.

Source: **https://github.com/kbuds/strike** · License: **MIT**

> **Deploying it?** See **[INSTALL.md](INSTALL.md)**. Logos and brand colors are in **[brand/](brand/README.md)**.

---

## Features

- **Gear catalog**: name, category, owner, manufacturer, model, serial number and notes. Each item gets a unique 6-character tag ID (e.g. `XNAF2X`).
- **Bulk add**: paste a list or a spreadsheet, create dozens of tagged items at once, and drop them onto a pack list.
- **Pack lists**: reusable templates such as "Full backline", "Fly dates" or "Festival kit".
- **Runs**: one pass of a pack list for a stage (Pack, Load-out or Load-in), showing what's still missing.
- **QR scanning**: continuous in-app camera scanning with sound feedback. A label scanned with the phone's own camera app opens that item.
- **Manual checks**: for a damaged tag or an item in a sealed case. A note is required, and the item is flagged **MANUAL** in the run.
- **Enforced completion**: the server refuses to complete a run while anything is unchecked.
- **Offline-first**: scans made without signal are saved on the phone and sync automatically.
- **Team accounts**: Admin and User roles. Open sign-ups can be turned off (`ALLOW_SIGNUP=false`) for a private server.
- **Label designer and export**: any label size, color or B&W, and PDF (roll or full sheet) or PNG (203/300/600 dpi) for Zebra, thermal and inkjet printers.
- **Borrowed gear**: scan another team's Strike label to import it, or accept their loan link. Borrowed items live in their own list, apart from your own gear, and can go on pack lists and runs like anything else. They show who owns them and when they're due back, and are never printed as your labels.
- **Lending (loans)**: lend gear for a single show, a short or long run, or as a rental. The other team's Strike reports every scan back to you: **time, scanning team, stage and a map pin**. Serial numbers are shared per item only if you allow it.
- **Return runs**: a run with the *Return to owner* stage hands borrowed gear back when it's completed, and tells the owner. The owner then checks it in.
- **Scan locations**: each scan can be stamped with the phone's location (Android and iPhone). Approximate fixes are labelled as approximate. Can be turned off per team, per phone, or per loan.
- **Name cards and lost & found** (opt-in): anyone who scans your label sees the item name and your band name, and can send a "found it" report with their location. Serials and notes are never shown.
- **Flashlight**: a torch button in the scanner for dark load-ins (Chrome on Android; Safari on iPhone with iOS 17.4 or later). Your choice is remembered on each phone.
- **Hardware scanners**: Bluetooth/USB ring scanners and Zebra/Honeywell handhelds in keyboard mode work on any open run with no setup.

## How it works

1. **Add gear**: *Gear → + Add gear* or *Gear → Bulk add*.
2. **Print labels**: *Gear → Labels*. Stick one on each item or case.
3. **Build a pack list**: *Lists → + New list*, then tick the items.
4. **Start a run**: *Runs → + New run*, then pick the list and the stage.
5. **Scan**: open the run, tap **Scan QR** and walk the gear past the camera. Anything left shows under **Still to load**.
6. **Complete**: the button unlocks once every item is checked.

### Bulk add format

One item per line:

```
name, category, owner, manufacturer, model, serial, notes
```

Only the name is required, and blank columns are fine (`Snare,,, Ludwig, Supraphonic`).

- **From a spreadsheet:** include the header row (e.g. `Name  Make  Model  Serial  Category`) and the columns can be in any order. Tabs work.
- **Quantities:** `Mic stand x6` creates *Mic stand #1* through *#6*, each with its own tag.

**Renaming the band or team:** admins can change the name any time under *Team → Band / team name*. Labels are drawn from the current name, so every label downloaded afterwards shows the new one. Strike then offers to take you straight to a reprint of all labels. Tag IDs and QR codes never change, so labels already on your gear keep scanning either way.

## Borrowing and lending gear

Strike servers can talk to each other, so gear can move between bands that each run their own Strike (or between two teams on one server).

**Lending (owner):**
1. *Gear → Lent out → + Lend gear*. Name the loan, pick the type and dates, tick the gear, and choose per item whether the serial number is shared.
2. Send the one-time link (or show its QR) to the other team. It works once and expires after 7 days. The link is never stored, but you can make a new one until it's claimed.
3. Their scans show up on the loan with the time, their team name, the stage, and a map pin. *Gear → your item* shows where it was last scanned, whoever scanned it.
4. You can extend the due date, add gear, or change serial sharing at any time. Their Strike picks up the change within about 10 minutes.
5. When gear comes back, tick it and press *Check in selected* (or *Everything's back*). *Revoke* cuts the other team off if a link went to the wrong place.

**Borrowing:**
- *Gear → Borrowed → Add loan link*: paste or scan the owner's link. Everything on the loan is imported, and due dates stay in sync.
- *Scan to import*: scan any Strike label from another team. If the owner turned on name cards, the name and team fill in by themselves. Otherwise you type them in. Only admins can import.
- Borrowed gear can go on pack lists and runs. Its scans are matched on **server + tag**, so a borrowed tag can never be confused with one of yours.
- To give gear back, run a **Return to owner** run and complete it, or use *Hand back* on an item. On a live loan, the owner is told it's on its way back, then confirms it.
- If the owner's server is unreachable, reports wait in a queue and retry automatically. *Sync now* on the loan retries immediately.

What's shared on a loan: item name, category, make/model, the due date and notes, and the serial only where the owner allowed it. Coming back: scan time, your team name, the stage, and the location, if you record locations and haven't switched sharing off on that loan.

**Security:** loan links are single-use and stored hashed. Each loan gets its own private key between the two servers, which the browser never sees. Calls to other servers are https only, refuse private network addresses (checked at connect time), don't follow redirects, and are size and time limited. Public endpoints are rate limited.

## Scan locations (Android and iPhone)

- The first time someone taps **Scan QR**, Strike asks whether to record locations on that phone, then the phone asks for permission. Nothing is asked on page load.
- GPS starts when the scanner opens, so scans don't wait for it. The badge at the top of the scanner shows the current accuracy (green = precise, yellow = approximate).
- A scan made offline keeps the location from the moment it was scanned.
- **iPhone:** pick *Allow While Using App* and keep *Precise Location* on. If you said no: *Settings → Privacy & Security → Location Services → Safari Websites → While Using*, then *Settings → Apps → Safari → Location → Ask*. Home-screen web apps on iPhone may ask again each time they're opened. That's iOS behaviour.
- **Android:** pick *While using the app* and *Precise*. If you said no: tap the icon left of the address bar → *Permissions → Location* (installed app: long-press the icon → *App info → Permissions*). Location itself must be on in Quick Settings.
- *Team → This phone* shows the status, with a test button and fix-it steps for that phone. Admins can switch scan locations off for the whole team.
- Location needs HTTPS (a Cloudflare Tunnel or Caddy setup already has it).

## Roles

| | Admin | User |
|---|:-:|:-:|
| Scan gear / manual check (with note) | ✓ | ✓ |
| Complete a run | ✓ | ✓ |
| View gear, lists, runs; download labels | ✓ | ✓ |
| Add / edit / delete gear, bulk add | ✓ | |
| Create / edit pack lists, start / delete runs | ✓ | |
| Undo a scan, reopen a completed run | ✓ | |
| Add / remove members, change roles, reset passwords | ✓ | |
| Rename the band / team | ✓ | |
| See borrowed and lent-out gear, last scan locations | ✓ | ✓ |
| Import borrowed gear, accept loan links, hand gear back | ✓ | |
| Lend gear, share serials, check in, revoke | ✓ | |
| Team settings: scan locations, name cards, lost-and-found contact | ✓ | |

The person who creates a team becomes its first admin, and a team always keeps at least one admin. Undone scans stay in the run history, crossed out.

## Labels

Find them under *Gear → Labels*, or *Download label* on any item.

| Setting | Options |
|---|---|
| Size | Presets (2×1, 2.25×1.25, 3×1, 3×2, 4×2, 4×3, 4×6, 1×1, 1.5×1.5, 2×2) or any custom size in inches or mm |
| Style | Color (yellow accent) or B&W. Use B&W for thermal printers |
| PDF: one label per page | Each page is exactly the label size. For Zebra and other roll printers |
| PDF: full sheet | Letter or A4 with adjustable margin, gap and optional cut lines. For inkjet/laser sticker paper |
| PNG | 203, 300 or 600 dpi at exact pixel size, with DPI metadata. Multiple labels download as a ZIP |

The layout adapts to the shape: wide labels put the QR on the left, square and tall labels put it on top. QR codes are vector in PDFs and pixel-aligned in PNGs, with a full quiet zone.

**Always print at 100% / "Actual size"**, never "Fit to page". On a Zebra printer, set the driver's label size to match.

Each QR code encodes `PUBLIC_URL/t/<TAG>`. The in-app scanner reads only the tag ID, so labels keep working even if you later move Strike to a new domain.

## Tech

- **Server:** Node.js 22 + Express, using the built-in SQLite (`node:sqlite`). The single database file lives in a Docker volume.
- **Front end:** vanilla JS PWA with no build step, and a service worker for offline use.
- **Bundled libraries** (installed from npm at build time, served locally, no external CDNs): [jsQR](https://github.com/cozmo/jsQR) (Apache-2.0), [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT), [jsPDF](https://github.com/parallax/jsPDF) (MIT), [fflate](https://github.com/101arrowz/fflate) (MIT) and [Express](https://expressjs.com) (MIT).
- **Security:** passwords are hashed with scrypt; sessions use HttpOnly SameSite cookies; every API request is scoped to the user's team.
- **Platforms:** runs on x86_64 and ARM64 (e.g. Raspberry Pi 4/5, Oracle Ampere, Apple Silicon).

## Project layout

```
strike/
├── INSTALL.md            deployment guide
├── README.md             this file
├── LICENSE               MIT
├── .env.example          configuration template → copy to .env
├── docker-compose.yml
├── Dockerfile
├── package.json / package-lock.json
├── server.js             API + static file server
├── brand/                logos, icon and wordmark (SVG + transparent PNG), brand guide
└── public/
    ├── index.html        app shell
    ├── app.js            app (views, scanner, offline queue)
    ├── labels.js         label layout + PDF/PNG rendering
    ├── styles.css
    ├── sw.js             service worker (offline)
    ├── manifest.webmanifest
    └── icons/
```

## License

Strike is released under the [MIT License](LICENSE). Copyright (c) 2026 kbuds.

Contributions are welcome: open an issue or a pull request at https://github.com/kbuds/strike.
