# Publishing the 2026 class: the runbook

These tools take the 2026 class from the private portal onto the public site in steps the owner
approves: **stage** (private), **preview**, **go live**. They also **withdraw** something staged,
**take down** something live, **verify** what visitors see, and **audit** everything that is
public. Every command is run as `node scripts/public-2026/cli.mjs <command> ...`.

## Ground rules

- **No command talks to the database.** Each one writes SQL to the batch folder. Run that SQL
  exactly as written through the Supabase connector (`execute_sql`) in the session, then pass
  back what it returned. Never edit the generated SQL: plan again instead. Never `supabase db push`.
- **Every write is proved before it is made.** Its dry run ends in an error,
  `cv-dry-run-ok <nonce>:<count>`. That error is the proof: the whole write ran, changed the
  planned number of rows, and was rolled back. Only then is the real write produced. Its last
  result is a `read_back` value, and the next command checks it against the plan.
- **Outside calls are written down first.** Adding or deleting a public video ID at the video
  host, and storing or removing a file in the public headshot bucket, are each written to the
  operation's journal before the call and again after it, so a call that never answered can be
  found and undone.
- **The owner decides.** The owner says yes to each staging run (G7), to the go-live in their
  own words (G12), and to each takedown (G9). The tools never decide for them.
- **Run the pre-write checklist** before any write to the production database, the video host
  or the bucket.
- **The batch folder names people.** Everything under `docs/review-packets/public-2026/` is
  private. Git ignores it. Never commit it, paste it anywhere or attach it.

## Settings

The portal's env file, passed with `--env-file`. The tools read only the settings a command
needs, and never print a value.

| Setting | Used by | For |
| --- | --- | --- |
| `MUX_TOKEN_ID`, `MUX_TOKEN_SECRET` | stage-prepare, stage-undo, prepare, confirm, audit | the video host's API |
| `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | the same, and verify (address only) | the public headshot bucket |
| `MUX_SIGNING_KEY_ID`, `MUX_SIGNING_PRIVATE_KEY` | verify | signed links to the private videos |

The site's preview setting, `STAGED_PREVIEW_SECRET` (at least 32 characters), lives on the site
and in a separate local env file that only `preview-link` reads.

## The batch folder

`docs/review-packets/public-2026/<batch>/`:

| File | What it is |
| --- | --- |
| `snapshot-<time>.json` and `.stamp.json` | a snapshot, and the hash that proves it was not changed after it was saved |
| `go-live-brief-<time>.md` | what the go-live question is asked with |
| `audit-<time>.md` | an audit's report |
| `preview-link-<time>.txt` | a preview link for the owner |
| `publish/<operation>/plan.json` | what one operation does |
| `publish/<operation>/dry-run.sql` | its dry run |
| `publish/<operation>/write.sql`, `write-NN.sql` | its write and read-back (one per person for staging) |
| `publish/<operation>/absence-NN.sql` | the check that a person's staging write did not happen, for an undo |
| `publish/<operation>/journal.jsonl` | every step and outside call as it happened |
| `publish/<operation>/headshots/` | the public copies of the headshots a staging run stores |
| `publish/<operation>/verify-<time>.txt` | each verify's result |

An operation is a staging run (`cv-stage-<date>-<batch>-<nnn>`), a go-live (`go-live-<id>`), a
withdrawal (`withdraw-<id>`) or a takedown (`takedown-<id>`).

## 1. A fresh snapshot

    snapshot-sql  --batch <id>
    snapshot-save --batch <id> --from <saved connector result>

`snapshot-sql` writes the query. Run exactly that text through the connector, save what it
returns to a file, and pass the file to `snapshot-save`. Every publishing command reads the
newest snapshot, and refuses one older than 15 minutes, so take a new one right before each plan.

## 2. Stage (G7)

Staging puts the approved content in the database where only the preview can read it. Visitors
see nothing new.

    stage-plan --batch <id> --staged-by "<name>"

It prints who is staged, what is left out and why, and writes the plan, the dry run, and a public
copy of each headshot: re-encoded, with nothing but the picture left in it, under a new random
name. Run `dry-run.sql`, then pass the error it ends with:

    stage-prepare --batch <id> --run <run id> --env-file <portal env file> --proof "<error text>"

For the first person still to stage, this checks every video at the video host (ready, the asset
the snapshot names, its private ID still there, no public ID nothing accounts for), then adds a
public video ID to each clip, stores the headshot, and writes `write-NN.sql`. Run it, then:

    stage-confirm --batch <id> --run <run id> --person <participant id> --read-back <read_back>

Repeat `stage-prepare` (no `--proof` needed again) and `stage-confirm` for each person. A staging
plan is good for one hour.

**If a write fails, or a call never answered:**

    stage-undo --batch <id> --run <run id> --person <participant id> --env-file <portal env file>

It writes `absence-NN.sql`. Run it, then pass its `read_back` with `--absent`. The undo removes
what was made at the video host and in the bucket only once that proves nothing of theirs was
written. If their rows are there, the write went through: confirm it instead.

## 3. Preview (decision 37, G8)

Once, with the owner's yes: set `STAGED_PREVIEW_SECRET` on the site, then deploy. Then:

    preview-link --batch <id> --site https://<site> --env-file <file holding STAGED_PREVIEW_SECRET> [--days <1-14>]

The link is saved in the batch folder, never printed. It is for the owner only: whoever holds it
sees what is staged. Opening it turns the preview on in that browser for up to 12 hours (never
past the link's own end, 3 days unless `--days` says otherwise). Each page then shows the staged
items over the live site, with a banner saying it is a preview and a link to leave. Open the link
again after each deploy. Changing the setting ends every link at once.

What the owner wants changed is withdrawn (step 5) and staged again, then shown to them again.

## 4. Go live (G12)

    go-live-brief --batch <id>

It writes `go-live-brief-<time>.md`: everything that would go live, by person, with what is worth
knowing about each, and anything that would stay staged and why. Ask the owner with it. Their yes
approves everything staged except what they name to hold. Save their words exactly as they gave
them to a file outside the repository.

    go-live-plan --batch <id> --approved-by "<owner>" --approved-at <time of the yes, with its zone> \
      --words-file <file> --run-by "<name>" [--hold <hold>]...

A hold is `person:<participant id>`, `profile:<participant id>`, `headshot:<participant id>`,
`clip:<format id>`, or a staged item id; the brief shows each one. The rules run again on the
fresh snapshot, and anything that changed since staging stays staged, with the reason printed.
Then, as for every operation (`prepare` refuses a plan more than 15 minutes old):

1. Run `dry-run.sql`.
2. `prepare --batch <id> --op <go-live id> --proof "<error text>"`
3. Run `write.sql`. One transaction withdraws the holds, records the owner's yes with the exact
   items and fingerprints it covers, and publishes. Everyone appears at once or nobody does.
4. `confirm --batch <id> --op <go-live id> --read-back <read_back> --env-file <portal env file>`
   (removes the held items' public video IDs and files).
5. Redeploy the site, then **verify** (step 7).

The email to the attendees comes after, as its own approval.

## 5. Withdraw something staged

    withdraw-plan --batch <id> --item <staged item id>... --reason "<why>" --by "<who asked>"

Then the dry run, `prepare`, the write, and `confirm --env-file`, which deletes the item's public
video ID or file once the read-back proves the withdrawal. Then verify.

## 6. Take something down (G9)

    takedown-plan --batch <id> (--person <participant id> | --clip <format id> | --headshot <participant id>) \
      --reason "<why>" --by "<who asked>"

A person's takedown covers their clips, every group clip they are on camera in (including clips
that belong to someone else, which the plan lists for the owner to decide), their headshot, their
profile row put back as it was, and anything of theirs still staged. With `--reason
participant_request` it is recorded as their own request, and the rules then keep anything of
theirs from being staged again. A clip's takedown also takes back a lead quote that came from it.

1. Run `dry-run.sql`.
2. `prepare --batch <id> --op <takedown id> --proof "<error text>" --env-file <portal env file>`.
   This deletes the live clips' public video IDs first, so the videos stop everywhere at once.
3. Run `write.sql`.
4. `confirm --batch <id> --op <takedown id> --read-back <read_back> --env-file <portal env file>`
   (deletes the headshot files, and the public video IDs of anything staged that was withdrawn).
5. Redeploy the site, then verify.

## 7. Verify

    verify --batch <id> --op <operation> --site https://<site> --env-file <portal env file>

Run it after every confirmed go-live, withdrawal and takedown, once the site is redeployed. It
asks as a visitor would, signed out, with no cookies:

- after a go-live: the profile page shows each value that went live (name, role, company, lead
  quote) and the headshot; the profile, the clip's topic page and the year page show each clip;
  each public video address and headshot file answers; held items do not show;
- after a takedown: the reverse, and a profile switched back to private is gone;
- after a withdrawal: the public video address and the file have stopped;
- always: the private version of each clip still plays with a freshly signed link, because the
  portal plays it.

Each line is `ok`, `FAIL`, or `unchecked`. An answer that is not clear (no connection, a server
error, a redirect) is `unchecked`, never a pass. The result is saved in the operation's folder.
A failure is most often a cached copy:

| Copy | Lasts | Cleared by |
| --- | --- | --- |
| A page (`/leaders/...`, `/topics/...`, `/2026`) | up to one hour | a redeploy |
| A headshot file at the storage service | up to 5 minutes (set at upload) | time |
| The site's resized copy of a headshot (`/_next/image`) | its own cache | time |
| A video whose public ID was deleted | stops answering at once; a player that already loaded parts of it may finish them | nothing to do |

These are what the settings ask for, not measurements: the drill (B6) measures how long each copy
really lasts. If verify still fails after a redeploy and some minutes, look at the page itself.

## 8. Audit

    audit --batch <id> --env-file <portal env file>

Take a fresh snapshot of everyone first (no `--participants`). Run it after every go-live and
takedown, after anything done by hand, and on a regular schedule. It changes nothing. It runs
the rules again on every live item, asks the video host about every asset these tools know, and
lists the public headshot bucket. Its report is saved in the batch folder. Each finding is the
owner's to decide:

| Finding | What it means | Usually |
| --- | --- | --- |
| `no_longer_qualifies` | the rules no longer pass a live item (a newer version in the portal, its owner no longer qualifies, ...) | a takedown, then stage the new version |
| `not_checked` | live items the snapshot did not cover | a snapshot of everyone |
| `video_missing`, `video_not_ready` | a live or staged clip's video is gone or not ready at the video host | a takedown or withdrawal |
| `public_id_missing` | a live or staged clip's public video ID is gone, so its player plays nothing | a takedown or withdrawal, then stage again |
| `orphan_public_id` | a public video ID with neither a staged nor a live row: anyone with its address can play the video | delete it at the video host |
| `file_missing` | a live or staged headshot's file is gone | a takedown or withdrawal |
| `orphan_file` | a file in the public bucket with neither a staged nor a live row | delete it from the bucket |
| `live_not_shown`, `shown_not_live` | the public rows and the ledger disagree: something was changed by hand | look at the tables before anything else |

## By hand

When a command cannot be used:

- **The database.** The SQL files in the operation's folder are complete. Run them as they are,
  dry run first, through the connector. The database's own guard rails stay on: the ledger
  refuses a live row that no approved go-live lists; a leader row with ledger rows cannot be
  deleted (switch it to private instead); a headshot's path must be cleared from the leader row
  before its ledger row is stamped.
- **The video host's dashboard.** Video, Assets, the asset (its id is in the plan, the journal or
  the audit), Playback IDs. Deleting a **public** ID there stops the video for visitors. Never
  delete the **signed** ID: the portal plays the video with it. Never add a public ID by hand:
  one that no row accounts for is what the audit reports.
- **The storage dashboard.** Storage, the `cincy-voices-public-headshots` bucket, the file,
  delete. If one file must stop at once and deleting fails, switching the bucket to not public
  stops every 2026 headshot until it is switched back.
- **Afterwards**, run the operation's next command if it has one (`confirm` records a video ID or
  file that is already gone as missing), then `audit`.

## Tests

- `npm test`: every command against made-up data, a fake video host, bucket and site.
- `node tests/public-2026-publish-db.mjs`: staging, preview, go-live, withdrawal and takedowns
  against the real migration in a throwaway PostgreSQL container (Docker).
- `node tests/public-2026-snapshot-db.mjs`: the snapshot query against the same.
