# AWM (AI WMS) · ABSS

A warehouse system built around a 3D digital twin: every storage cell is drawn from real rack templates,
X-Ray search fades everything except what you are looking for, and stock moves only through one audited path.

![3D overview](docs/awm-3d-overview.png)

## Run the web app

```bash
docker compose up            # PostgreSQL + app, pilot data loaded on first start
open http://localhost:3000
```

Without Docker (Node 22.18+ and PostgreSQL 16):

```bash
npm install
export DATABASE_URL=postgresql://postgres:postgres@localhost:5432/awm
SEED_DEMO=1 AWM_ADMIN_EMAILS=me@example.com npm run db:migrate   # schema + pilot data + you as admin, safe to re-run
AWM_DEV_EMAIL=me@example.com npm start   # http://localhost:3000, signed in as me@example.com
```

## Deploy to Cloudflare

One Worker serves both the 3D twin (static assets) and the API, on one URL. Postgres stays real Postgres
(Neon), reached through Hyperdrive. Pushing to `main` runs `.github/workflows/deploy.yml`:
tests → `db/migrate.sh` (new migrations only) → `scripts/cloudflare-hyperdrive.ts` → `wrangler deploy`.

| Needs | Where |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` (Workers Scripts: Edit, Hyperdrive: Edit) | GitHub Actions secret |
| `CLOUDFLARE_ACCOUNT_ID` | GitHub Actions secret |
| `DATABASE_URL` (Neon **direct** connection string) | GitHub Actions secret |
| Cloudflare Access on the Worker | Cloudflare dashboard → Workers & Pages → awm → Access |
| `AWM_ADMIN_EMAILS` (comma-separated: who is always a platform admin) | GitHub Actions **secret** (the repo is public; variables show in logs) |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` (Zero Trust team name; Access app → Application Audience (AUD) Tag) | defaults in `deploy.yml`; a GitHub variable of the same name overrides |

Without `AWM_ADMIN_EMAILS`, the deploy is skipped: the live site never runs without login.

Hyperdrive query caching is kept **off** on purpose: the tenant is set with `set_config()`, so two companies
send identical SELECT text, and a cached answer would cross tenants.

Try the Worker locally against your own Postgres: `npm run cf:dev` (uses `localConnectionString` in `wrangler.jsonc`).

What the app does today:

- **One frame on every page** (`public/shell.js`): menu on the left, narrowed to icons with ☰, or sliding in on a phone.
  It shows only what the person may open; anything else on a page that needs a right carries `data-need="<right>"`, and scripts ask `can('<right>')`. A new page = an HTML file, `await openPage('<id>')`, and one line in `NAV`.

- **3D twin** of the published layout: every cell is a frame; its fill height shows how full it is (grey empty, amber partial, blue full, red over).
- **Heatmap** on the 3D twin (buttons at the top left of คลัง 3D; the view is in the address, `?color=picks&days=30`): **% พื้นที่ใช้** (how full each cell is),
  **ความถี่หยิบ** (visits to a cell in the last 7, 30, 90 or 365 days; everything saved together is one visit) and **ของนิ่ง** (days since the product was last picked
  anywhere in the warehouse, or since it came if that was later; goods waiting behind older ones are not idle). Press a colour in the legend to see only those cells.
  The panel sums it up by zone and lists the ten cells that stand out. Picks from cells deleted or split since are counted beside the map, not on it.
- **X-Ray search** by SKU, product name, Lot or Location code: matches glow green, the rest turn see-through. `?q=F1-02-03` in the URL works too.
- **Cell detail**: stock by Lot and expiry, recent movements, block / unblock, and who changed the cell itself and how.
- **Receive / pick / transfer** in any unit the product has (1 PALLET = 100 CAN), refused when stock or the cell does not allow it.
- **Receiving with suggested cells**: scan a barcode (a hand scanner that types and presses Enter; a pack's barcode also sets the unit) or pick
  the product, give quantity, Lot and expiry, and leave Location empty. The system fills up a cell that already holds the same Lot and expiry,
  then empty cells in the zones that store this product, then other empty cells, using as few cells as it can and keeping packs whole.
  Capacity and, where both are known, the weight limit are respected. Another Lot is never put on top. The cells are numbered on the 3D floor and
  drawn as full as they will be; **ข้าม** asks for another cell; confirming posts exactly that plan. Naming a Location still works.
- **Capacity from product size** (`packages/location-core/src/capacity.ts`, `src/capacity.ts`): in the cell editor and in **เพิ่มแบบช่อง**, choose a
  product and what it stands on (a 1.2 × 1.2, 1.2 × 1.0 or 1.1 × 1.1 m pallet, 150 mm high, or the floor itself), and the capacity is worked out and
  explained: 5 × 5 a layer × 4 layers = 100 CAN. Straight rows, upright, all turned one way; the height, the cell's and the product's stacking limits
  and the weight limit all count. It only fills in the form: no saved capacity changes until someone saves it.
  Receiving uses sizes too: goods that lack the cells' unit are offered cells by size (marked คิดจากขนาดสินค้า), and a set capacity is suggested only as far
  as the goods can fit. A receipt or transfer to a named cell is refused above its capacity or weight limit, or, where nobody set a capacity
  in the product's unit, above what could fit wall to wall.
- **FIFO picking**: a pick without a Location lets the system choose the cells, oldest received day first (then the earliest expiry),
  shows them in order and lights them on the 3D floor, and takes exactly that plan on confirmation. Expired goods and closed cells are
  skipped and named. Naming a Location still picks from that cell. Goods keep their received date when they move.
- **Purchase orders** (`/purchases.html`; หัวหน้าคลัง writes, พนักงานคลัง receives): what a supplier should bring, received in as many deliveries as it takes.
  Each row of a delivery has its Lot, expiry and condition (**ใช้ได้**, **รอตรวจ** or **ชำรุด**); **ดูช่องวาง** plans the cells of the whole delivery and
  **ยืนยันรับเข้าตามนี้** saves exactly that, or nothing. More than what is still to come is refused until the order is edited. Damaged goods count as arrived. The
  order closes itself when everything has come; **ปิดยอดค้าง** gives up the rest. An order marked **ต้องตรวจ QC** takes nothing in as good.
- **QC** (`/quality.html`, หัวหน้าคลัง decides): goods that wait for inspection or are damaged are in the warehouse and take up room, but FIFO, pick orders and
  transfers never touch them. A decision covers all or part of a balance, may move it to another cell, and is kept with who, when and a note; received
  and expiry dates stay. A zone of type รอตรวจ in the Layout Editor gets such goods first, and is never offered to good ones. **กักของ** in
  the 3D cell detail takes good stock out of picking the same way. Damaged goods leave through an adjustment, reason คืนผู้ขาย or ทิ้งแล้ว.
- **Pick orders** (`/orders.html`, พนักงานคลัง and up): several products on one order (up to 200 lines), typed or scanned; scanning the same thing again
  counts one more. **หยิบ** opens it on the 3D floor: FIFO chooses the goods of every line, and the cells are numbered in walking order, one zone
  after the other. The Lot box suggests the product's Lots in FIFO order with received and expiry dates; left empty,
  FIFO decides, and a Lot out of turn is pointed out. What to take is green on top of what stays; a stack shows single cans (how many, not which ones). Ticking a stop is a note on
  that device; **ยืนยันเบิกทั้งใบ** takes the whole order out of stock at once, or nothing. An order reserves nothing: with too little stock it
  says what is missing and cannot be confirmed until it is edited or goods come in. Closed orders show which cells their goods came from.
- **Pick rounds** (`src/rounds.ts`): tick several orders on `/orders.html` and **รวมเป็นรอบหยิบ** shows how many cells the round comes to, per zone, before
  anything changes. Starting it chooses the goods of all orders at once and **reserves** them. Each zone is one walk, on the 3D page or the phone, so
  several people pick at the same time; every cell is visited once and says how much belongs to which order. A zone leaves stock when it is confirmed, and an
  order closes when its last zone is. **ของไม่ครบ** at a stop: what is not there goes on hold for the manager (QC page) and FIFO finds the goods in another cell.
  What is nowhere waits as a new order that names the first one. Cancelling a round lets go of what was not picked yet. **รับโซนนี้** tells the others who walks
  a zone; it is not a lock. Orders in a round cannot be edited.
- **Packing and shipping** (`/shipping.html`, `src/shipping.ts`; พนักงานคลัง and up): a picked order waits here until its goods are in packages (box, pallet or
  loose). Each scan puts one unit, or the pack its barcode names, into the current package; something that was not picked, or too much of it, is refused.
  **แบ่งชิ้นละ** divides a pile over boxes or pallets of the same size. **แพ็กเสร็จ** is accepted only when the packages hold exactly what the ledger says was picked.
  Every package has a label (`/shipping-print.html`: 100 × 150 mm, or four on an A4) with the recipient, "2/3" and a QR of `<warehouse>/PICK-<no>/<package>`.
  **ส่งขึ้นรถ** hands one or more packed orders to a carrier: scanning the labels ticks what goes onto the truck and names a package that belongs elsewhere; what
  was not ticked is said, not blocked. Each order gets a delivery note with its Lots and room for three signatures. The tracking number can be added later and
  opens the carrier's page when the carrier has a tracking link. A manager can cancel a shipment; its orders stay packed. **ไม่ต้องส่ง** takes an order that
  nobody ships off the list. None of this changes stock. No carrier is connected by API: the carrier list (**ขนส่ง**, หัวหน้าคลัง) holds names, phones and links.
- **What to move first** (`src/in-front.ts`): pick orders, FIFO picks and the cell detail name the floor stacks standing in front of the wanted one, in the order
  to move them and with how much is on them; they are violet on the 3D floor. The way in is worked out from the plan: an aisle drawn within 60 cm of
  a block is the side people come from; without one, every side of the block with 60 cm of open floor is, and the way with the least to move is taken.
  A cell the same order empties is visited first, so its goods are not moved for nothing. Other products or Lots in the same stack are named too, as "at most
  this much", because the system does not know the layers. Racks are always reachable: each cell is taken from its front.
- **Transfer between cells**: start from the cell (**โอนจากช่องนี้**) or type its code; the form lists the products and Lots in it, and a tap
  fills them in. Received and expiry dates travel with the goods. More than the destination can hold is refused where its capacity can be measured.
- **Phone page** (`/phone.html`): find, receive and pick without the 3D floor, with one scan button for everything. The camera reads EAN / UPC,
  Code 128, Code 39, ITF, QR and Data Matrix; several in view, the one nearest the middle counts. The decoder (`zxing-wasm`) is served from our own
  site and is the same on iPhone and Android. A product shows where it is; a cell shows what is in it. Receiving suggests cells and picking follows
  FIFO, as on the 3D page; scanning a cell then says whether it is the right one. A pick order is walked one stop at a time, and a scan of the wrong
  cell or product names the right one. Scans check, they never block: **หยิบแล้ว** also works without labels. Without camera permission a photo
  of the barcode is read instead. The camera needs https (or localhost).
- **Location labels** (`/labels.html`, พนักงานคลัง and up): choose zones and rows, or type codes, and print on A4 with cutting lines or on a label
  printer, one label a page. 100 × 50 mm unless another size is chosen (40–200 mm wide); the code as QR or Code 128, holding the Location code
  and nothing else. The sheets on the screen are what is printed, in true size; bars are whole dots of a 203 dpi printer, and a label too narrow
  for its barcode is refused. **พิมพ์ป้าย** in the cell detail prints one cell, for a torn label or a cell that was just split.
- **Changing a cell on site** (หัวหน้าคลัง and up; `public/cell-editor.js`, the same form on the phone after scanning the label and in the 3D cell detail):
  size and capacity, splitting into 2–26 parts of any size along the width or the depth, merging with a neighbour, and undoing both. A new size gets
  a capacity in proportion to its volume, or from a product's size when one is chosen, shown before saving and open to correction. A cell never gets a capacity
  below what is in it, nor grows into a neighbour or out of its rack; splitting and merging need empty cells that are not on an open count sheet.
  Scanning the old label of a cell that was split or merged leads to the cells that stand there now.
- **Template editing that applies at once**: placed racks regenerate in the same transaction; a change that would remove a cell holding stock is refused with the cells named.

- **2D Layout Editor** (`/layout.html`, หัวหน้าคลัง and up): drag racks onto a grid, turn them 0/90/180/270°, tape zones and
  draw aisles, machines, rooms and walls (a rack on one gets a warning), and the RFID antennas with the height they hang at (positions only: which cells a reader's
  antenna sees is set on the RFID page; several over one point show as one mark with their number, and a second click goes to the next). A rack's form shows its bays and levels from the front: a click on one hangs an antenna over that level. **เพิ่มแบบช่อง** makes a new template in the customer's own sizes, ready to place. Edits save themselves to a draft; publishing shows what will be created, moved and retired first, and is
  refused if racks collide or a cell holding stock would disappear. Zone tape and aisles then show on the 3D floor.

- **Changing a published layout**: open the editor and edit; the published plan becomes the draft. Click a rack twice (or use the
  cell buttons on the right) to pick single cells, then **ลบ** them, bring them back (**คืน**), or take them out and place them
  elsewhere (**แยกไปวางที่อื่น**): a cell placed elsewhere keeps its code, id and stock. If a cell to delete still holds goods,
  **ย้ายสินค้าออก** transfers them to cells you choose, through the ledger. "ย้ายหรือลบช่องนี้ในผัง" on the 3D page opens the editor at that cell.
- **Floor blocks of several rows**: a กองพื้น template has a number of rows and the walkway between them; each row takes the next row
  number (F1-04, F1-05, …). Changing it on the template page is refused if placed blocks would collide.

- **Warehouses** (`/warehouses.html`): **+ เพิ่มคลัง** (หัวหน้าคลัง and up) asks for a code, a name and the floor size in metres, then
  opens the empty warehouse in the Layout Editor. Switch between warehouses in the top bar; `?warehouse=` in the URL is the
  one shown, and the last one used is remembered. The floor cannot shrink under racks in the published layout.

- **Sites: several warehouses of one customer at one place** (`src/sites.ts`): every warehouse keeps its own floor plan, cells, orders and counts, and may belong to a site,
  chosen in its form or when its plan is imported (**+ ไซต์ใหม่** makes one). The warehouse page and the switcher group by site. A search on the 3D page, or a product on the
  phone, says which other warehouses of the site have it and leads there. **โอนย้าย** has **ไปคลัง**: goods go straight to a cell in another warehouse of the same site, in one
  step and one ledger row, with their Lot and dates; the box lists cells with room. Between sites, or without one, it is refused: goods on the road would be in no warehouse.

- **A warehouse from a floor plan** (**นำเข้าผังจากไฟล์** on the same page, หัวหน้าคลัง and up; `src/plan-file.ts`): one JSON file with the floor, zones, templates and
  rack positions becomes a warehouse with a draft, opened in the Layout Editor to be checked and published there. Until something is published, a corrected
  file with the same warehouse code replaces the draft. A template the company already has must match the file. Customers' files stay out of this repo.

- **Products** (`/products.html`; everyone looks, หัวหน้าคลัง and up edit): SKU, name, size, weight, base unit, pack units and barcodes, with
  stock across all warehouses. **นำเข้าจาก Excel** reads .xlsx or .csv in the browser, finds columns by their Thai or English
  heading (sizes in มม., ซม. or ม.), and shows what each row will do before saving. A known SKU is updated and its empty cells keep
  the old value; up to 5,000 rows at a time. Thai unit names become codes (ลัง → CASE). A product with stock history cannot be deleted
  or change its base unit. "คุม Lot" and "คุมวันหมดอายุ" make the Lot and the expiry date required when receiving.

- **Opening stock** (`/opening.html`, พนักงานคลัง and up): **นำเข้าจาก Excel** (หัวหน้าคลัง) takes Location, SKU, quantity, unit, Lot, expiry
  and received date (for FIFO); the file to start from already lists every empty cell. The rows become a count sheet, not stock. People then count cell by
  cell, also on a phone: **ตรงตามไฟล์** or the real number, and **+ พบของนอกไฟล์** for goods the file does not know. When every line is
  counted, a manager confirms and the **counted** quantities are posted to the ledger as `count`, reference `OPENING-<no>`. Until then the
  cells on the sheet take no goods, and the whole sheet can be thrown away. Cells that already hold stock are refused, so a warehouse can go live zone by zone.

- **Cycle counts** (`/counts.html`; หัวหน้าคลัง opens and closes, พนักงานคลัง counts): a few cells at a time while the warehouse keeps receiving and picking.
  The system proposes the cells that are due: the products behind the first 80% of picks of the last 90 days are A (every 30 days), up to 95% B (90), the rest
  and empty cells C (180); equally urgent cells come in random order, and cells can be typed too. The counter opens a cell by its label, sees which goods to
  look for but not how many the system has, and is told only whether it agrees. **+ พบของอื่นในช่องนี้** adds goods the system does not know there. The manager
  sees the differences, gives each a reason and closes the count: only then does stock change, as `adjust` with reference `COUNT-<no>`. Goods that moved after their cell was
  counted make a difference void: that cell is counted again. A shortage names the open pick orders that may explain it. Cells nobody counted stay due.
- **Adjusting with a reason** (หัวหน้าคลัง): **ปรับยอด** beside the goods of a cell, on the 3D and phone pages, sets one balance right. The reason shows in the cell's history.

- **RFID with fixed readers** (`/rfid.html`, หัวหน้าคลัง and up; `src/rfid.ts`, `apps/rfid-bridge`): Zebra readers with IoT Connector (FX9600, FX7500, ATR7000) publish to an MQTT broker on site. The **bridge**, a small Node program beside the
  broker, tells every reader over MQTT to read for a minute each hour, adds the reads up to one line per tag and antenna, and sends them as one round to `POST /api/v1/warehouses/<code>/rfid/rounds` with a key that has the right `rfid`. One call a round
  lets the database sleep in between. A round is on the bridge's disk until AWM has it, so a lost connection loses none, and one that arrives late is compared with the stock as it was then.
  People say which zones or cells each antenna looks at and what each tag is on. Antennas that share a cell make one **area**: a tag counts where it is read best, and each area is compared by product and Lot, in pieces (shelves: a tag on every can) or
  in pallets (floor: one tag a pallet, one pallet a cell). A reader that did not answer or an antenna that came loose makes its areas "อ่านไม่ครบ", not short. **Nothing here changes stock**: **เปิดใบนับบริเวณที่ไม่ตรง** makes a cycle count of the cells that differ.
  Without a reader: `node apps/rfid-bridge/src/simulate.ts config.json` stands in for all of them, and `main.ts config.json --once` (or `--print`) reads one round now. The messages follow Zebra's documentation; **no real reader has been tried yet**.

- **When the system is down** (`/backup.html`, everyone): every page keeps a copy of the open warehouse's stock on the device, at most 30 minutes old while
  the page is in use, together with the backup page itself. When the network, the server or the database fails, `public/sw.js` still opens that page
  from the copy, and an unreachable page leads to it. It finds goods, downloads the stock as Excel, and prints what is needed to work on paper: the steps, the stock by
  product in FIFO order with room to write, the empty cells, the open pick orders and a form for every movement. The Excel file has the headings
  สต็อกตั้งต้น reads, so it can bring the stock back. The page shows who last downloaded it and says so when nobody did today. Movements on paper are
  typed in afterwards on รับ / เบิก / โอน. Signing out removes the copies from the device. Needs https (or localhost).

- **Dashboard** (`/kpi.html`, first in the menu, หัวหน้าคลัง and up by default): the KPIs, for one warehouse and any span up to a year, next to the same number of days before it. **ใบเบิกถูกต้อง**: picked orders that were
  complete and that nobody reported wrong (**แจ้งหยิบผิด** on the ใบเบิก page: at the packing table, or when the customer calls). **ความเร็วหยิบ**: picks an hour, timed on the picker's
  device from opening a walk to confirming it (again from zero while nothing is ticked); walks under 5 seconds or over 30 minutes a pick are left out, and said to be. **พื้นที่ใช้งาน**: cells with goods in them,
  worked back day by day through the ledger. **สต็อกตรงกับของจริง**: cells of closed counts without a difference. Days, weeks or months by the length of the span. **ดาวน์โหลด Excel** gives
  four sheets; **บันทึกเป็น PDF** prints the page on A4, where the browser offers "Save as PDF".
- **History** (`/history.html`, หัวหน้าคลัง and up by default): who did what, when, and what it was before, for the whole company in one list: goods in and out, documents, counts,
  layouts, products and, for admins only, who was given or lost which role. What one press of a button wrote is one entry (a receipt into eight cells, an import of 500 products).
  Filter by words, subject, warehouse, person and days (Thai time); the filters are in the URL; **ดาวน์โหลด Excel** takes up to about 10,000 rows. Nobody can edit or delete history through the
  app: `awm_app` has no right to. Not in it: each save of a layout draft (its start and its publishing are), half-finished packing, corrected numbers on an open count sheet, looking, and logging in.

- **Rights per person** (`/people.html`, **ปรับสิทธิ์**): a role is a set of defaults, and an admin ticks or unticks single rights for one person. Only the differences from the role are
  stored, so **กลับไปใช้ค่าเริ่มต้น** clears them, and a new role starts from its own defaults. The rights are one list, `public/roles.js`: the check boxes, the menu, the buttons and the API
  (`reply(c, '<right>', …)` in `routes.ts`) all follow it. Managing people cannot be ticked: it takes the admin role, in the database too. Every change is in the history.

- **Outside systems** (`/connect.html`, admins; `/api/v1`, `src/public-api.ts`): an ERP, an accounting program or an online shop signs in with a key instead of an email. A key belongs to one
  company, has its own ticks (look, products, pick orders, purchase orders), is shown once and kept only as a SHA-256, and stops at once when it is revoked. History names the system (`API · <name>`). The API
  speaks in warehouse codes, SKUs and the other system's document numbers; sending the same document again returns the one that is there, so a caller without an answer repeats itself safely.
  `available` in the stock is what can still be sold: less what is held, reserved, or on an open order. `/movements` is the ledger as a feed with a cursor, two minutes behind, so that nothing is skipped.
  The recipient sent with an order is there when it is packed. The page says whether Cloudflare Access lets outside systems through yet:
  that takes an Access application for `<host>/api/v1` and `<host>/api/v1/*` with a Bypass policy. 120 calls a minute per address (`ratelimits` in `wrangler.jsonc`).

- **API Doc** (`/api-doc.html`, whoever may see the files or manage people): everything someone connecting another system has to read, with a table of contents: how to call the API and every route
  (from `/api/v1/openapi.json`), letting outside systems through Cloudflare Access, the file formats (an admin changes them here) and installing the sender. The working pages only link to it (`#api`, `#access`, `#files`, `#install`).

- **Files from a shared folder** (`/files.html`, หัวหน้าคลัง and up; `src/files.ts`, `src/file-format.ts`): for an ERP that writes files instead of calling an API, SAP above all. The Worker cannot reach a
  customer's network, so a small PowerShell program there (`public/awm-files.ps1`, a scheduled task, nothing to install) looks in the folder every minute and sends each file to `POST /api/v1/files` with a key. It
  calls nothing while the folder is empty. A file is products, purchase orders or pick orders by how its name starts. Its extension, separator, encoding, headings and every row must be as set on the API Doc page
  (an admin changes that; it starts from SAP's field names), or **all of it is refused**, with the row and reason of each problem. Taken in, it makes documents or brings open ones up to date; notes, QC and whatever else
  people added stay. The same file twice does nothing. Material numbers lose SAP's padding zeros, plants (`WERKS`) are matched to warehouses, and SAP's item numbers are allowed but not kept.
  At most 2 MB, 5,000 rows and 200 documents a file. The file itself is not stored: it ends up in `AWM-done` or `AWM-error` in its own folder.
- **SAP files by hand** ("นำเข้าจาก SAP" on สินค้า, ใบสั่งซื้อ and ใบเบิก; `public/sap-import.js`, `public/sap-columns.js`, `importByHand` in `src/files.ts`): for people who export a list from SAP GUI or Fiori themselves; no key, program or
  setting needed, only the right for that kind. The browser reads .xlsx, .csv, .txt and the text SAP GUI names .xls, guesses the columns from ECC and S/4HANA headings (the person corrects them, and the choice is remembered in that
  browser), and asks which warehouse each plant is. The server then says what every product or document would do, by doing it and rolling back. What is wrong stays out and the rest can go in; an update that would take goods off a
  document has to be ticked. Totals, items deleted in SAP and zero quantities are skipped and counted. The headings are from general knowledge, not yet checked against a customer's file.
- **Stock alerts** (`/alerts.html`, `src/alerts.ts`; หัวหน้าคลัง and up by default): goods below their **สต็อกขั้นต่ำ** (set per product, in the form or the Excel file, for all warehouses together; only what
  can be picked counts: good, in an open cell, not expired), Lots that expire within 30 days (one number for the company, changed on the page) or already have, and cells that carry more than their weight limit.
  Nothing is stored and no job runs: each question is answered from the stock as it is, so an alert is gone when its cause is. The page lists all of them, seen or not, leads to the product or the cells, and says what
  it cannot watch because a minimum or a weight is missing.
- **The bell** (`public/bell.js`, `src/bell.ts`, top right on every page): refused files and stock alerts this person has not looked at, with the number in red. Opening one takes it off for them, not for others; one whose
  cause is gone leaves by itself, and rings again if it comes back or gets worse (low → out, expiring → expired). It asks every 2 minutes, only while someone is using the page, so that an open screen does not keep the database awake.

- **Login with company roles**: Cloudflare Access signs people in; the API verifies the Access JWT on every
  request, finds the email's company and role, and runs the request as that company (RLS). Roles:
  ผู้ดู `viewer` (look, search) < พนักงานคลัง `operator` (+ receive / pick / transfer) < หัวหน้าคลัง `manager`
  (+ edit cells, templates and the layout) < ผู้ดูแลระบบ `admin` (+ the **ผู้ใช้และสิทธิ์** page: add people by email, change roles and rights).
  Someone who belongs to several companies switches at the top of the menu. Platform admins (`AWM_ADMIN_EMAILS`)
  can also create companies with their first admin. An email that passes Access but was never added sees
  "ยังไม่มีสิทธิ์ใช้งาน", and nothing else.

## Login, in one paragraph

Cloudflare Access proves the email (`apps/server/src/access.ts` checks the `Cf-Access-Jwt-Assertion` RS256
signature against the team's keys, plus issuer, audience and expiry). `awm.login(email)` (migration 005) returns
the person's companies and roles; `apps/server/src/db.ts` sets `app.user_id` and `app.tenant_id` in the request's
transaction. Company admin actions go through SECURITY DEFINER functions that check, in the database, that
`app.user_id` is an admin of `app.tenant_id`, and a company always keeps at least one admin. On your own machine
there is no Access: set `AWM_DEV_EMAIL` (Docker sets `admin@demo.local`) and send `x-dev-email` to act as someone else.

## What is here

| Path | What it does |
| --- | --- |
| `db/migrations/001_schema.sql` | Tables: tenants, warehouses, zones, location_profiles, rack_templates, layouts, racks, locations, products, product_uoms, handling_units, inventory, stock_movements, audit_log |
| `db/migrations/002_rls.sql` | Multi-company isolation with Row-Level Security (role `awm_app`, setting `app.tenant_id`) |
| `db/migrations/003_stock.sql` | `post_stock_movement()`: the only writer of inventory; view `v_location_occupancy` |
| `packages/location-core` | Location codes, generating cells from templates, regeneration plans, split / merge, 3D coordinates |
| `scripts/seed-demo.ts` | Pilot site: zone F1 (5.8 × 4.8 m, 9 cells × 100 cans) and one selective rack in zone A |
| `db/tests/stock_and_rls.sql`, `db/tests/users_roles.sql` | Integration checks: stock posting, unit conversion, blocked cells, tenant isolation; login, roles, company admin |
| `apps/server` | Hono API (`src/routes.ts`), run by Node (`src/main.ts`) or Cloudflare Workers (`src/worker.ts`), and the Three.js twin (`public/`) |
| `db/migrate.sh`, `db/migrations/004_app_role_membership.sql` | Apply new migrations once each; let a non-superuser owner (Neon) switch to `awm_app` |
| `db/migrations/005_users_roles.sql`, `db/bootstrap-admins.sql` | People, company memberships and roles; login and admin functions; platform admins from `AWM_ADMIN_EMAILS` |
| `apps/server/src/access.ts`, `identity.ts` | Verify the Cloudflare Access JWT (WebCrypto, no dependencies); dev login without Access |
| `db/migrations/006_layout_editor.sql`, `apps/server/src/layouts.ts`, `public/layout.*` | 2D Layout Editor: floor markings, one draft per warehouse, check and publish |
| `db/migrations/008_rows_and_cells.sql`, `packages/location-core/src/cells.ts`, `apps/server/src/stock.ts` | Rows of a floor template, which cells a placed rack has, emptying cells before they are deleted |
| `db/migrations/007_product_barcodes.sql`, `apps/server/src/products.ts`, `public/products.*`, `public/product-import.js` | Product register and Excel import; one barcode names one product and unit per company |
| `db/migrations/010_fifo.sql`, `apps/server/src/pick.ts` | Received dates that follow the goods, and FIFO picking |
| `db/migrations/011_pick_orders.sql`, `apps/server/src/orders.ts`, `public/orders.*`, `public/lot-picker.js`, `public/order-panel.js` | Pick orders: writing them, and the walk on the 3D page |
| `db/migrations/017_pick_rounds.sql`, `apps/server/src/rounds.ts`, `public/rounds.js` | Pick rounds: reserving, zones, missing goods, and what the 3D and phone walks share about them |
| `public/phone.*`, `public/scanner.js`, `public/walk.js` | The phone page; reading codes with the camera; what the phone and 3D walks share |
| `public/labels.*`, `public/label.js` | Printing location labels: the page, and drawing one label and its sheet in millimetres |
| `packages/location-core/src/reach.ts`, `apps/server/src/in-front.ts`, `public/in-front.js` | What stands in front of a floor stack and has to be moved first |
| `packages/location-core/src/site.ts`, `apps/server/src/site-edits.ts`, `public/cell-editor.js` | Resizing, splitting and merging cells on site, with their history |
| `packages/location-core/src/capacity.ts`, `apps/server/src/capacity.ts`, `public/capacity.js`, `db/migrations/012_stack_layers.sql` | How many of a product fit in a cell, by size, stacking limit and weight; what a cell still takes |
| `apps/server/src/transfer.ts` | Transfers between two cells, also into another warehouse of the site: which Lot |
| `db/migrations/015_sites.sql`, `apps/server/src/sites.ts` | Sites: grouping warehouses, searching across them |
| `apps/server/src/putaway.ts`, `goods.ts` | Which cells received goods go to; reading product, quantity and unit for picks and receipts |
| `apps/server/src/backup.ts`, `public/backup.*`, `public/backup-sheets.js`, `public/offline-copy.js`, `public/sw.js` | Working while the system is down: the copy on the device, the day's file, the paper. A new file the backup page imports goes in `FILES` (a test checks) |
| `db/migrations/009_opening_counts.sql`, `apps/server/src/opening.ts`, `public/opening.*`, `public/opening-import.js` | Opening stock: import, count, confirm |
| `db/migrations/016_purchases_quality.sql`, `apps/server/src/purchases.ts`, `quality.ts`, `public/purchases.*`, `public/quality.*`, `public/quality-dialog.js` | Purchase orders and their deliveries; goods waiting for QC and what was decided |
| `db/migrations/013_cycle_counts.sql`, `apps/server/src/cycle-count.ts`, `adjust.ts`, `public/counts.*`, `public/adjust-dialog.js` | Cycle counts: which cells are due, counting, closing; adjustments and their reasons |
| `db/migrations/026_rfid.sql`, `apps/server/src/rfid.ts`, `public/rfid.*` | RFID: readers and their antennas, tags, and rounds of reading compared with the ledger |
| `apps/rfid-bridge` | MQTT to AWM: Zebra's messages (`zebra.ts`), a round (`bridge.ts`, `round.ts`), waiting to be sent (`outbox.ts`), a reader that is not there (`simulator.ts`); Docker files for the site |
| `apps/server/src/heat.ts`, `public/heat.js`, `heat-scale.js` | The heatmap: picks and idle days per cell from the ledger (nothing is stored); the buttons, legend and summary; the bands and colours. |
| `db/migrations/024_kpi.sql`, `apps/server/src/kpi.ts`, `public/kpi*.{js,css,html}` | The Dashboard: counts per day, week or month; the figures and the Excel sheets (`kpi-text.js`); the charts (`kpi-chart.js`) |
| `db/migrations/019_history.sql`, `apps/server/src/history.ts`, `public/history.*`, `public/history-text.js` | The ledger and `audit_log` as one timeline; its wording. A new `audit()` action needs a name in `EVENT_TH` (a test checks) |
| `public/roles.js`, `db/tests/roles.test.ts` | Every right, its default role and the API routes it opens; the test asks every route by role, with each right alone, and without it. A new route goes in it |
| `db/migrations/020_member_rights.sql` | What one person has more or less than their role (`memberships.allow`, `deny`) |
| `db/migrations/021_api_keys.sql`, `apps/server/src/keys.ts`, `public-api.ts`, `openapi.ts`, `public/connect.*` | Outside systems: their keys, `/api/v1`, its description and its page. A new route goes in `openapi.ts` (a test checks) |
| `db/migrations/022_files.sql`, `apps/server/src/files.ts`, `file-format.ts`, `public/files.*`, `public/bell.js`, `public/awm-files.ps1` | Files from a shared folder, the bell, and the program at the customer's side. The `.ps1` keeps its BOM: Windows PowerShell 5.1 needs it to read Thai (a test checks) |
| `public/api-doc.*`, `public/file-formats.js` | The API Doc page: the API guide, and the file formats with their samples and settings |
| `apps/server/src/fields.ts`, `public/import-dialog.js`, `public/spreadsheet.js` | Shared by every import: reading typed fields, the file dialog, reading and writing .xlsx |
| `wrangler.jsonc`, `scripts/build-web.sh`, `scripts/cloudflare-hyperdrive.ts`, `.github/workflows/deploy.yml` | Cloudflare deploy |
| `Dockerfile`, `docker-compose.yml`, `scripts/start.sh` | Runs `db/migrate.sh` on start, loads pilot data into an empty database when `SEED_DEMO=1` |

## Develop

Needs Node 22.18 or newer (runs TypeScript directly, no build) and PostgreSQL 16.

```bash
npm install                      # only TypeScript for type checking
npm test                         # unit tests
npm run typecheck

export DATABASE_URL=postgresql:///awm_dev
npm run db:reset                 # drop + rebuild schema awm
npm run db:seed                  # pilot data
npm run db:test                  # database checks + Layout Editor API, rolled back afterwards
```

## Rules the code enforces

- **Location codes** `ZONE-ROW-BAY-LEVEL` (A-01-02-01). Floor stacks use `ZONE-ROW-BAY` (F1-02-03); stack layers are stock data.
  `-POS` is added when a cell holds several positions (selective 1 or 2 pallets, drive-in depth). A split adds `-A`, `-B`.
  Zones are 1–2 characters without I or O. Levels count from the floor; `{LEVEL:alpha}` prints A, B, C instead.
- **ROW is a rack row**, not an aisle. Racks in the same row continue bay numbers with `bay_start`.
- **Sizes have three layers**: profile (reusable cell size and capacity) → template (bay widths, level heights,
  per-cell overrides) → site edit on one location (`is_customized`). The narrower layer wins.
- **Template edits apply at once.** `planRegeneration()` matches by code, keeps location ids, and returns a
  conflict instead of removing a location that holds stock.
- **Layouts are versioned**: edit a draft, publish it; one draft and one published layout per warehouse. A save carries the
  revision it started from, so two people cannot overwrite each other. Cells are matched by code, so a moved rack keeps its stock.
- **Split / merge** only on empty, active cells. A part (-A) is not split again and joins only parts of the same cell; the last two
  parts together are the whole cell again, under its own code. A merged-away cell is marked `merged`, so regeneration does not bring it back.
- **Mixed SKUs** may share a cell. Occupancy sums them in the cell's capacity unit through `product_uoms`.
- **Inventory changes only through `post_stock_movement()`**, which writes the ledger row in the same transaction.
- **A cell on an open opening count takes no goods** (trigger on `stock_movements`), so nothing is counted twice.
- **Reserved goods** (`inventory.qty_reserved`) belong to an open pick round: every other pick, transfer, count and adjustment leaves them alone.
- **An adjustment has a reason** (`stock_adjustments`, append-only) and applies to the balance the person saw or counted (`row_version`), or not at all.
- **Pallet / LPN tracking** is a per-warehouse switch (`track_handling_units`); moving a handling unit moves what is on it.
- **Tenants** are isolated by RLS plus composite foreign keys, so even code that bypasses RLS cannot link rows across companies.

## Using it from the API

```ts
import { generateLocations, planRegeneration } from '@awm/location-core';

const desired = racks.flatMap((rack) => generateLocations({ template, rack, zoneCode, profiles }));
const plan = planRegeneration(existingLiveLocations, desired);
if (!plan.ok) throw new Conflict(plan.conflicts); // stock would lose its location: move it first
// in one transaction: insert plan.create, update plan.update, set status = 'retired' on plan.retire, write audit_log
```

Each API request runs `SELECT set_config('app.tenant_id', $1, true)` at the start of its transaction.

## API

| Method | Path | Does |
| --- | --- | --- |
| GET · POST | `/api/warehouses` | Warehouses of the tenant; add one |
| POST | `/api/warehouses/import` | `{ format: 'awm-plan-1', warehouse, zones, templates, areas, racks }`: a warehouse and its draft from one file, all or nothing |
| PUT | `/api/warehouses/:id` | Change its code, name, floor size or site (`siteId`, or `newSiteName`; also on POST) |
| GET · PUT · DELETE | `/api/sites` · `/api/sites/:id` | Sites; name and address; delete one without warehouses |
| GET | `/api/warehouses/:id/elsewhere?q=` or `?sku=` | How much the other warehouses of the site have |
| GET | `/api/warehouses/:id/scene` | Racks and live cells with fill level and 3D centre |
| GET | `/api/warehouses/:id/search?q=` | X-Ray search |
| GET | `/api/locations/:id` | One cell: stock, history, profile, what to move first (`inFront`) |
| PATCH | `/api/locations/:id` | Capacity / size on site, block / unblock; `preview: true` (also on split) answers what the sizes would hold |
| POST | `/api/capacity` | `{ sku, on, uom, maxStackLayers, cells: [{ widthMm, depthMm, heightMm, maxWeightKg }] }`: what cells of these sizes hold; saves nothing |
| POST | `/api/locations/:id/split` · `/api/locations/merge` | `{ axis, count }` or `{ axis, parts: [{ sizeMm, capacityQty }] }`; `{ a, b }`: split or merge empty cells |
| POST | `/api/locations/:id/restore` | Put a split cell back together, or take a merged one apart |
| GET | `/api/locations/:id/edit` | What this cell can merge with, what undoing brings back, which cells stand beside it |
| GET | `/api/warehouses/:id/moved?code=` | The cells that stand where a split or merged code used to be |
| GET · POST | `/api/products` | The product register with stock on hand; add one |
| PUT · DELETE | `/api/products/:id` | Replace a product; delete one that never moved |
| POST | `/api/products/import` | `{ rows, save }`: what each row would do, or save them all or nothing |
| POST | `/api/movements` | Receive, pick, transfer (`toWarehouseId`: into another warehouse of the site) |
| POST | `/api/warehouses/:id/putaway` | `{ sku, qty, uom, lotNo, expiryDate, avoid, save, plan }`: which cells to put goods in, or put them there |
| POST | `/api/warehouses/:id/pick` | `{ sku, qty, uom, save, plan }`: which cells FIFO takes from, or take them |
| GET | `/api/warehouses/:id/lots?sku=` | The Lots of a product that can be picked, in FIFO order |
| GET · POST | `/api/warehouses/:id/orders` | Open and recently closed pick orders with the free stock; write one: `{ refDoc, note, lines: [{ sku, qty, uom, lotNo }] }` |
| GET · PUT · DELETE | `/api/warehouses/:id/orders/:orderId` | One order and where its goods came from; replace it (`revision`); cancel it |
| POST | `/api/warehouses/:id/orders/:orderId/pick` | `{ save, plan }`: the walk for the whole order, or take it |
| GET · POST · DELETE | `/api/warehouses/:id/rounds` · `/rounds/:roundId` | Open pick rounds; `{ orderIds, note, save, plan }`: what a round comes to, or start it; cancel it |
| GET | `/api/warehouses/:id/rounds/:roundId/zones/:zone` | What is left of one zone, as a walk; `POST …/take` says who walks it, `…/pick` (`{ plan }`) takes it, `…/missing` (`{ plan, balanceId, found }`) reports goods that are not there |
| GET | `/api/warehouses/:id/shipping` | Orders to pack, packed ones, the latest shipments, earlier recipients and the carriers |
| GET · PUT | `/api/warehouses/:id/packings/:orderId` | What was picked and how it is packed; replace the packing: `{ revision, recipient, address, phone, carrierId, packages: [{ kind, weightKg, lines: [{ sku, qty }] }], done }` in base units |
| POST | `/api/warehouses/:id/packings/:orderId/reopen` · `/skip` | `{ revision }`: back to the packing table; `{ revision, skip }`: not to be shipped, or after all |
| POST | `/api/warehouses/:id/shipments` | `{ orders: [{ id, revision }], carrierId, plate, driver, trackingNo, note, checked }`: a carrier takes these orders |
| GET · PUT · DELETE | `/api/warehouses/:id/shipments/:shipmentId` | One shipment with its orders; change the truck's details (`revision`); cancel it |
| GET · POST · PUT | `/api/carriers` · `/api/carriers/:id` | The company's carriers: `{ name, phone, trackingUrl, active }` |
| GET · POST | `/api/warehouses/:id/purchases` | Open and recently closed purchase orders with what has arrived; write one: `{ code, supplier, expectedDate, inspect, note, lines: [{ sku, qty, uom }] }` |
| GET · PUT · DELETE | `/api/warehouses/:id/purchases/:orderId` | One order and its deliveries; replace it (`revision`); cancel it while nothing has come |
| POST | `/api/warehouses/:id/purchases/:orderId/receive` | `{ rows: [{ lineId, qty, uom, lotNo, expiryDate, condition, toCode }], refDoc, avoid, save, plan }`: the cells for a delivery, or put it there |
| POST | `/api/warehouses/:id/purchases/:orderId/close` | `{ revision }`: the rest will not come |
| GET · POST | `/api/warehouses/:id/quality` | Goods that may not be picked and the latest decisions; decide: `{ balanceId, version, qty, condition, toCode, note }` |
| GET | `/api/warehouses/:id/backup` | All stock, products, empty cells and open orders at this moment, and the last download |
| POST | `/api/warehouses/:id/backup/exported` | `{ takenAt }`: note who downloaded the day's file |
| GET · DELETE | `/api/warehouses/:id/opening` | The open count sheet and the confirmed ones; throw the open one away |
| POST | `/api/warehouses/:id/opening/import` | `{ rows, save }`: what each row would do, or put them all on the count sheet |
| PUT · POST · DELETE | `/api/warehouses/:id/opening/counts` · `/lines` · `/lines/:lineId` | Save counts; add goods that were found; take a line off |
| POST | `/api/warehouses/:id/opening/confirm` | `{ revision }`: post the counted quantities as stock |
| GET · POST | `/api/warehouses/:id/counts` | Open and closed cycle counts and how many cells are due; open one: `{ codes, note }` |
| GET | `/api/warehouses/:id/counts/suggest?n=&zone=&abc=` | The most urgent cells |
| GET · DELETE | `/api/warehouses/:id/counts/:countId` | One count (with quantities for a manager); cancel it |
| GET · PUT | `/api/warehouses/:id/counts/:countId/cells/:cellId` | What to look for; `{ seen, goods: [{ balanceId, qty }], found: [{ sku, lotNo, expiryDate, qty }] }` in base units |
| POST | `/api/warehouses/:id/counts/:countId/cells/:cellId/recount` · `/counts/:countId/close` | Send a cell back; `{ revision, reasons: [{ id, reason, note }] }`: post the differences |
| POST | `/api/warehouses/:id/adjust` | `{ balanceId, version, qty, reason, note }`: set one balance right |
| POST · DELETE | `/api/templates` · `/api/templates/:id` | Make a template with its own size and capacity; delete one no layout has used |
| GET · PUT | `/api/templates` · `/api/templates/:id` | Templates; PUT regenerates placed racks at once |
| GET | `/api/warehouses/:id/layout` | The draft (or the published layout to start from), zones, templates |
| PUT · DELETE | `/api/warehouses/:id/layout/draft` | Save the whole draft and get it checked; throw it away |
| POST | `/api/warehouses/:id/layout/publish` | Publish the reviewed revision, regenerating cells in one transaction |
| POST | `/api/warehouses/:id/zones` | Add a zone |
| GET · POST · DELETE | `/api/keys` · `/api/keys/:id` | Keys of outside systems (admin): `{ name, rights }`, answers the key once; revoke one |
| GET · POST | `/api/files` · `/api/files/:id` | Files that came in, one with its problems; send one by hand (`?name=`, the file as body) |
| GET · POST | `/api/notifications` · `/api/notifications/seen` | Refused files this person has not looked at; `{ ids }`: now they have |
| GET · PUT | `/api/file-settings` | What files must look like (admin changes it): `{ formats, plants, warehouse }` |

`/api/v1` is for outside systems and is described in `src/openapi.ts`. The routes above belong to the pages and change with them.

## Not built yet

Telling outside systems by webhook when something happens (they ask), files back to an ERP (its item numbers are not kept), noticing that the file sender at a customer has stopped, ready-made connectors for a named ERP or shop, carrier APIs, noting that a shipment was delivered, sizes of packs (a case is counted by the size of its base unit), working out many existing cells at once, purchase orders from Excel, undoing a delivery, part-picked orders, lanes several pallets deep (drive-in) in what to move first, pathfinding, and slotting by how often a product is picked.
