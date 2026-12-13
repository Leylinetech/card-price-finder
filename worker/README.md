# ManaLedger relay: store prices + deck database

One small Cloudflare Worker does three jobs for ManaLedger:

1. **Store prices:** reads 401 Games and Face to Face prices (browsers block one site from reading another store's data directly).
2. **Deck database:** saves your decks and binder in a Cloudflare D1 database, so your phone and computer show the same decks.
3. **Meta decks:** fetches recent tournament archetypes and decklists from TopDeck.gg's free API, cached for 6 hours per format.

Both are free on Cloudflare's free plan (100,000 Worker requests a day, 5 GB of D1 storage). One deck price check uses about 2 requests per unique card; a sync is 1 request.

## 1. Create the Worker (about 5 minutes)

1. Sign in or create a free account at https://dash.cloudflare.com.
2. Go to **Workers & Pages → Create → Create Worker**.
3. Name it `manaledger-relay` and click **Deploy** (it deploys a "Hello World" first).
4. Click **Edit code**, delete everything in the editor, paste in the whole of `worker.js` from this folder, then click **Deploy**.
5. Copy the worker's address, e.g. `https://manaledger-relay.yourname.workers.dev`.
6. Open `https://manaledger-relay.yourname.workers.dev/health` in a browser. You should see `{"ok":true,...}`.

## 2. Add the database (about 3 minutes)

1. In the dashboard, go to **Storage & Databases → D1 SQL Database → Create**. Name it `manaledger-decks` and create it.
2. Open your `manaledger-relay` Worker → **Settings → Bindings → Add → D1 database**. Set the variable name to exactly `DB` and pick `manaledger-decks`. Save.
3. Still in the Worker's **Settings → Variables and Secrets → Add**: type **Secret**, name `SYNC_KEY`, value a long random password you make up (e.g. from your password manager). Save and deploy.
4. Open `/health` again. It should now say `"db":true`.

The Worker creates its table by itself on the first sync. There is nothing to run in the D1 console.

## 3. Add meta decks (about 2 minutes)

1. Sign in at https://topdeck.gg and open https://topdeck.gg/developers. Create an API key (free).
2. In Cloudflare, open your `manaledger-relay` Worker → **Settings → Variables and Secrets → Add**: type **Secret**, name `TOPDECK_KEY`, value your TopDeck key. Save and deploy.
3. Open `/health` again. It should now say `"meta":true`.

TopDeck.gg asks every app using its data to credit it with a link; ManaLedger shows "Tournament data provided by TopDeck.gg" on the Meta decks screen.

## 4. Connect the app

On each device, in the app go to **Decks → Settings**:

1. Paste the Worker address and tap **Save and test**.
2. Enter the same `SYNC_KEY` value under **Sync decks between devices** and tap **Save and sync**.

Do this on your phone first, so the decks you already have there upload. Then do it on your other devices.

## How sync works

- Every deck has a "last changed" time. When two devices disagree, the newest change to that deck wins.
- The app syncs when it opens, when you come back to it, and a second after any change. Offline changes stay on the device and sync next time.
- Deleting a deck on one device deletes it on the others.
- Only requests with your sync key can read or change decks, and only `https://leylinetech.github.io` (and localhost, for testing) may call the relay from a browser. If you host the app elsewhere, add that address to `ALLOWED_ORIGINS` at the top of `worker.js`.

## The table

```sql
CREATE TABLE decks (
  id      TEXT PRIMARY KEY,   -- deck id from the app
  data    TEXT,               -- the deck as JSON (name, game, status, cards); NULL once deleted
  updated INTEGER NOT NULL,   -- last change, in milliseconds since 1970
  deleted INTEGER NOT NULL DEFAULT 0
);
```

You can browse it any time in the dashboard under **D1 → manaledger-decks → Console**, for example `SELECT id, json_extract(data, '$.name') AS name, updated FROM decks WHERE deleted = 0;`


> **Updating the relay:** whenever `worker.js` changes, open the Worker → **Edit code**, paste the new file over the old code and **Deploy**. Your database, secrets and bindings stay as they are.
>
> Already set up a Worker under an older name (like `card-price-relay`)? It works the same; just paste the new `worker.js` over the old code and deploy.


## Automatic updates from GitHub

`wrangler.toml` in this folder lets Cloudflare redeploy the relay whenever `worker.js` changes on GitHub, so nothing has to be pasted by hand.

One-time setup: in Cloudflare open **Workers & Pages → manaledger-relay → Settings → Builds → Connect**, choose the `Leylinetech/manaledger` repository, branch `main`, and set the **root directory** to `worker`. Leave the deploy command as `npx wrangler deploy`.

The database binding is declared in `wrangler.toml`. The `SYNC_KEY` and `TOPDECK_KEY` secrets stay in the Cloudflare dashboard and are not in this repository.
