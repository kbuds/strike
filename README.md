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
