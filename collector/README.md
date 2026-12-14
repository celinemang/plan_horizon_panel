# Batch collector (`collector-1`)

## Why

Prolific sends nothing to Qualtrics. It only opens the survey link with `PROLIFIC_PID`, `STUDY_ID` and `SESSION_ID`.

The panel hands its data to the Qualtrics question JavaScript, which keeps it with `setJSEmbeddedData`. Qualtrics writes those values to the response only when the participant clicks the **Qualtrics Next** button at the end of the robot page. The whole run (CP1–CP3) is on that one page.

So a participant who closes the tab during the run leaves **no** panel data in Qualtrics, even after CP1 and CP2 were answered.

## What changes

The panel also posts a **batch** to a separate collection server at these moments:

| Trigger | When |
|---|---|
| `ready` | The robot is loaded and the assignment is checked. |
| `next_click` | The participant clicks the Start / Next button at a checkpoint (and confirms). |
| `submit` | The participant clicks "Yes, submit" for a checkpoint answer. |
| `run_complete` | The robot run ends. |
| `unity_error` | The run stops with an error. |
| `pagehide` | The tab is closed or the page left. Best effort, no answer. |

Every batch carries the whole state so far, so the newest batch of a response is all you need. The state is:
- the `unity_ready`, `response_submitted` (cp1..cp3), `run_complete` and `unity_error` messages, byte for byte as Qualtrics gets them;
- a `timeline` of the triggers.

Qualtrics is **not** changed and still gets everything as before. The collector is an extra copy.

### Delivery

1. The batch is saved to `localStorage` first.
2. It is POSTed as `text/plain`, which is a simple request with no CORS preflight.
3. It is removed only when the server answers `{ok:true, batch_id}`.
4. If that fails, the panel retries after 2, 4, 8, 15, then every 30 s.
5. After a reload of the same response, the panel re-sends what is still unsent.

The server ignores a `batch_id` it already has. Rows are in arrival order, so a retried batch can land after a later one; `seq` (within a `page_run_id`) is the real order.

### Turning it off

Set `"collectorUrl": ""` in `config/config.json`. While it is empty, the panel sends nothing and behaves exactly as before. The tutorial and the plant practice never send.

## Setup (Google Sheet + Apps Script, about 10 minutes)

1. Create a new **Google Sheet** in the lab's Google account and keep it private. Name it, for example, `Study1 collector`.
2. In it, open **Extensions → Apps Script**. Replace `Code.gs` with all of [`apps_script.gs`](apps_script.gs) and save.
3. Click **Deploy → New deployment**, choose type **Web app**, and set:
   - **Execute as:** Me
   - **Who has access:** Anyone

   Click **Deploy** and approve the permissions for your own account.
4. Copy the **Web app URL**, which ends in `/exec`. Open it in the browser. It should show:
   ```json
   {"ok":true,"service":"hri-study1-collector","schema":"collector-1"}
   ```
5. Put that URL into `config/config.json` as `"collectorUrl"`. Then deploy the panel (commit + push to GitHub Pages).
6. Run one test response through the real survey link and watch rows appear in the `batches` tab. Then close a second test response at CP2 without finishing, and check that CP1 is there.

**"This app is blocked":** The first line `@OnlyCurrentDoc` asks only for access to this one sheet. Without it, Google asks for all your spreadsheets, and a university Google Workspace (e.g. GMU) often blocks that for unverified scripts. If it is still blocked with `@OnlyCurrentDoc`, the Workspace admin blocks all Apps Script access. Then either ask IT to allow it, or use a Google account the study's IRB permits.

After you edit the script, use **Deploy → Manage deployments → Edit → Version: New version**. That keeps the same URL; "New deployment" would make a new URL.

## Reading the data

In the sheet, use **File → Download → CSV** on the `batches` tab. Then run:

```sh
python3 collector/latest_by_response.py batches.csv --out collector_out
```

It writes three files:

| File | Content |
|---|---|
| `latest.csv` | One row per response. Columns: `response_id`, `pid`, assignment, `last_trigger`, `checkpoint_reached`, `cp1_submitted`..`cp3_submitted`, `run_status`, and `cp1`/`cp2`/`cp3`/`run_log` as JSON. |
| `latest.json` | The full newest snapshot of each response. |
| `page_runs.csv` | Every page load. A reload is a new page run and a new robot run; `missing_seq` shows lost batches. |

Join with the Qualtrics export on `response_id` = `ResponseId`.

### Sheet layout

There is one row per batch. Columns:
- `received_utc`, `batch_id`, `page_run_id`, `seq`, `trigger`, `checkpoint_id`, `client_utc`;
- `response_id`, `pid`, `variant`, `drones`, `scene`, `layout`, `panel_version`;
- `snapshot_parts`, `snapshot_1`..`snapshot_6`.

The snapshot JSON is split over cells of 45,000 characters, because Sheets allows 50,000 per cell. Each part starts with one `~` so that it can never be read as a formula. Strip that `~` and join the parts.

## Limits and privacy

- **The URL is public.** It appears in the panel's config, so anyone could post fake batches. The script accepts only well-formed `collector-1` batches under 300 KB. Judge rows by `response_id` matched to real Qualtrics responses.
- **Never put a password or API key in the panel.** GitHub Pages is public.
- **The sheet holds Prolific IDs (`pid`).** Keep it private. Make sure your IRB protocol and consent text cover storing study data in Google Sheets.
- **Apps Script quotas.** About 30 calls can run at once per script owner; the script lock makes them write one at a time, and a call that waits more than 20 s answers `busy`, so the panel retries. Each participant sends about 9 batches. Check the current quota page before a large launch.
- **Not covered.** A participant who closes the tab while the network is down and never reopens the link loses the unsent batch. Everything acknowledged before that point is safe.

## Tests

```sh
node collector/test/collector.test.cjs
python3 collector/test/mock_servers.py --out /tmp/collector_e2e &
NODE_PATH=<playwright node_modules> node collector/test/e2e_collector.cjs /tmp/collector_e2e
```

The unit tests check:
- send and ack;
- retry with backoff, and that an `ok:false` reply or a wrong ack is not accepted;
- re-sending after a reload, isolated per response;
- the beacon and the outbox cap;
- blocked storage;
- no double post.

The e2e test uses the real Unity build in Chrome:
- **Full run:** two server failures are injected during the run. The test checks one row per trigger with no duplicates, and that the newest snapshot equals exactly what the parent ("Qualtrics") received.
- **Tab closed at CP2:** CP1 must be on the server.
