# Price relay for 401 Games and Face to Face Games

The app reads 401 Games and Face to Face prices through this small Cloudflare Worker, because browsers block one website from reading another store's data directly. It's free on Cloudflare's free plan (100,000 requests a day; one deck check uses about 2 requests per unique card).

## Set it up (about 5 minutes)

1. Sign in or create a free account at https://dash.cloudflare.com.
2. Go to **Workers & Pages → Create → Create Worker**.
3. Name it `card-price-relay` and click **Deploy** (it deploys a "Hello World" first).
4. Click **Edit code**, delete everything in the editor, paste in the whole of `worker.js` from this folder, then click **Deploy**.
5. Copy the worker's address, e.g. `https://card-price-relay.yourname.workers.dev`.
6. Check it works: open `https://card-price-relay.yourname.workers.dev/health` in a browser. You should see `{"ok":true,...}`.
7. In the app, go to **Decks → Settings**, paste the address and tap **Save and test**.

## Notes

- Only `https://leylinetech.github.io` (and localhost, for testing) may use the relay. If you host the app somewhere else, add that address to `ALLOWED_ORIGINS` at the top of `worker.js`.
- It only talks to the two stores' public search and product pages, and caches each answer for an hour.
- If a store changes its website, prices from that store may stop showing until the relay is updated.
