# Publishing the 2026 class: the runbook

These tools take the 2026 class from the private portal onto the public site in steps the owner
approves: **stage** (private), **preview**, **go live**. They also **withdraw** something staged,
**take down** something live, **verify** what visitors see, and **audit** everything that is
public. Every command is run as `node scripts/public-2026/cli.mjs <command> ...`.

## Ground rules

- **No command talks to the database.** Each one writes SQL to the batch folder. Run that SQL
  exactly as written through the Supabase connector (`execute_sql`) in the session, then pass
  back what it returned. Never edit the generated SQL: plan again instead. Never `supabase db push`.
  The connector adds three comment lines (source, user, date) to the end of every query. The
  snapshot's query hash leaves out those comment lines and nothing else.
- **Every write is proved before it is made.** Its dry run ends in an error,
  `cv-dry-run-ok <nonce>:<count>`. That error is the proof: the whole write ran, changed the
  planned number of rows, and was rolled back. Only then is the real write produced. Its last
  result is a `read_back` value, and the next command checks it against the plan. Staging has a
  dry run for each person, proved just before anything is made for them (decision 24).
- **What the tools can and cannot check.** A proof is accepted only for the plan and the dry run
  on disk when it was given; the journal keeps both hashes, and a plan or dry run changed after
  that is refused. The tools never print a proof or a read-back before the SQL has run. They
  still cannot tell a value that came back from the connector from one typed in by hand: the
  session must pass on only what the connector returned.
- **A write has a run-by time.** A go-live, withdrawal or takedown write refuses to run more than
  30 minutes after its plan was made (`cv-expired`), and changes nothing. Plan it again.
- **One command at a time.** The commands that call the video host or the bucket, or record a
  write (`stage-prepare`, `stage-confirm`, `stage-undo`, `prepare`, `confirm`), hold a lock file,
  `.publish.lock`, at the top of the output folder while they run. A second one is refused. If a
  command was killed, the lock stays: the refusal names the file, and it is removed by hand once
  no command is running.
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
and in a separate local env file that only `preview-access` and `preview-link` read.

## The batch folder

`docs/review-packets/public-2026/<batch>/`:

| File | What it is |
| --- | --- |
| `snapshot-<time>.json` and `.stamp.json` | a snapshot, and the hash that proves it was not changed after it was saved |
| `go-live-brief-<time>.md` | what the go-live question is asked with |
| `audit-<time>.md` | an audit's report |
| `preview-link-<time>.txt` | a preview link for the owner |
| `preview-access-<time>.sql`, `preview-access-off-<time>.sql` | the preview's key, set or removed |
| `publish/<operation>/plan.json` | what one operation does |
| `publish/<operation>/dry-run.sql`, `dry-run-NN.sql` | its dry run (one per person for staging) |
| `publish/<operation>/write.sql`, `write-NN.sql` | its write and read-back (one per person for staging) |
| `publish/<operation>/absence-NN.sql` | the check that a person's staging write did not happen, for an undo |
| `publish/<operation>/journal.jsonl` | every step and outside call as it happened |
| `publish/<operation>/headshots/` | the public copies of the headshots a staging run stores |
| `publish/<operation>/verify-<time>.txt` | each verify's result |

An operation is a staging run (`cv-stage-<date>-<batch>-<nnn>`), a go-live (`go-live-<id>`), a
withdrawal (`withdraw-<id>`) or a takedown (`takedown-<id>`). The lock file, `.publish.lock`, sits
one level up, in `docs/review-packets/public-2026/`, while a command runs.

## 1. A fresh snapshot

    snapshot-sql  --batch <id>
    snapshot-save --batch <id> --from <saved connector result>

`snapshot-sql` writes the query. Run exactly that text through the connector, save what it
returns to a file, and pass the file to `snapshot-save`. Every publishing command reads the
newest snapshot, and refuses one older than 15 minutes, so take a new one right before each plan.

The inputs file, `docs/review-packets/public-2026/inputs.json`, holds what only the owner can
confirm (its form is at the top of `lib/inputs.mjs`), with the owner's words and the time for
each confirmation. Check it before a packet:

    inputs-check [--batch <id>]

It prints `inputs ok` when the file is well formed, then, person by person, what is still missing.
With `--batch` it also reads the newest snapshot and the proposals, names each person and judges
them by the packet's rules. Its output names people: keep it in the terminal.

## 2. Stage (G7)

Staging puts the approved content in the database where only the preview can read it. Visitors
see nothing new.

What is staged is what the approved proposals file lists for each person: their clips, lead quote
and bio, and where it gives them, the quotes for their page (at most 8, each word for word from one
of their proposed clips or alternates) and a role, company or LinkedIn address that stands in for
the confirmed one. The file's form is at the top of `lib/proposals.mjs`. A page shows at most 8
quotes, so someone whose live and staged quotes, with the new ones, would come to more is left
out, with the reason printed, until some come down or are withdrawn. On a page, 2026 quotes come
before older ones, ordered by their place in the list that staged them and then by when they went
live. A later list counts from the top again, so its first quote shows after the first one already
live and before the second.

    stage-plan --batch <id> --staged-by "<name>"

It prints who is staged, what is left out and why, and writes the plan, a dry run for each person
(`dry-run-NN.sql`, numbered in the plan's order), and a public copy of each headshot: re-encoded,
with nothing but the picture left in it, under a new random name. A whole class's writes in one
block would be too long to pass through the connector, so each person's dry run is their own.
Run the first person's `dry-run-NN.sql`, then pass the error it ends with:

    stage-prepare --batch <id> --run <run id> --env-file <portal env file> --proof "<error text>"

For the next person still to stage, this checks the proof against their own dry run (another
person's proof is refused), then checks every video of theirs at the video host (ready, the asset
the snapshot names, its private ID still there, no public ID nothing accounts for), then adds a
public video ID to each clip, stores the headshot, and writes `write-NN.sql`. Run it, then:

    stage-confirm --batch <id> --run <run id> --person <participant id> --read-back <read_back>

It names who is next and which dry run to run for them. Repeat for each person. A staging plan is
good for one hour; whoever is not staged by then goes into the next plan (take a new snapshot and
run `stage-plan` again: people already staged are left out of it, with "nothing new to stage"). A
write already made can still be confirmed after the hour. If `stage-prepare` stopped part way for
someone (a crash, a lost connection) after every call it made had answered, run it again: their
dry run stays proved, and it makes only what is still missing for them, then writes their
`write-NN.sql`.

**If a write fails, or a call never answered:**

    stage-undo --batch <id> --run <run id> --person <participant id> --env-file <portal env file>

It writes `absence-NN.sql`. Run it, then pass its `read_back` with `--absent`. The undo removes
what was made at the video host and in the bucket only once that proves nothing of theirs was
written. If their rows are there, the write went through: confirm it instead.

A call that never answered may still finish a little later. Until 10 minutes after it was made,
finding nothing of it is not taken as proof that nothing was made: the undo removes what it can,
then says when to run it again. Run it again after that time. A call that finishes later still is
found by the audit (`orphan_public_id` or `orphan_file`).

## 3. Preview (decision 37, G8)

Once, with the owner's yes (G8): set `STAGED_PREVIEW_SECRET` on the site, and keep the same value
in a local env file outside the repository. Then put its key in the database:

    preview-access --batch <id> --env-file <file holding STAGED_PREVIEW_SECRET> --set-by "<name>"

It writes `preview-access-<time>.sql`, which holds only the setting's SHA-256. Run it, then run
the same command again with `--read-back <read_back>`. The preview opens only when the setting the
site holds hashes to that key. Deploy the site. Then:

    preview-link --batch <id> --site https://<site> --env-file <file holding STAGED_PREVIEW_SECRET> [--days <1-14>]

The link is saved in the batch folder, never printed. It is for the owner and the second reviewer
(decision 40): whoever holds it sees everything staged. Opening it turns the preview on in that
browser for up to 12 hours (never past the link's own end, 3 days unless `--days` says otherwise).
Each page then shows the staged items over the live site, with a banner saying it is a preview and
a link to leave. Open the link again after each deploy.

A link names who it is for, inside its signature: everyone staged, as above, or one leader (step
3a). A leader's link shows the live site with their own staged items and nothing else staged, on
every page, decided on the server before any page reads the staged items.

To change the setting: change it on the site and in the local file, run `preview-access` again
(set, run, read back), and deploy. Every earlier link stops at once. To end the preview for
everyone: `preview-access --batch <id> --off`, run it, then the same with `--read-back`.

What the owner wants changed is withdrawn (step 5) and staged again, then shown to them again.

## 3a. Review before going live (decision 40)

Someone with nothing live yet from this work goes live only once their review is finished. Each
step is written into `people.<participant id>.review` in the inputs file as it happens:

1. The owner and the second reviewer go through the person's new page on the preview with the
   checklist: the words, quotes, bio, role and company, LinkedIn link, headshot and clips. When
   each has cleared it, record `second` (`by`, `cleared_at`, and in `reference` where their words
   are kept) and `owner` (`confirmed_at`, with the owner's words in `confirmations`). A change
   either asks for is withdrawn (step 5) and staged again; both then look at the page again.
2. Make the leader's own link:

       preview-link --batch <id> --site https://<site> --env-file <file holding STAGED_PREVIEW_SECRET> --person <participant id>

   It is saved as `preview-link-<time>-<their page>.txt`, opens on their page and lasts 7 days
   unless `--days` says otherwise. It reads the latest snapshot, which must be at most 15 minutes
   old, and refuses someone with nothing staged, items under more than one profile row, a profile
   row holding anyone else's staged items, or a page that would not open (not public, and no
   public profile of theirs staged).
3. The email to them, from the owner and copying the second reviewer, carries that link and asks
   for any feedback within 3 days. It is drafted through the voice system, shown to the owner in
   full and sent only on their yes. Record `sent` (`at`, `gmail_message_id`).
4. When they answer, record `reply` (`at`, `reference`, and `asks_for_changes`). A change they ask
   for is made (withdraw, stage again), and the owner clears the page after their answer. A
   request to take something down goes to the owner (decision 39).
5. If the owner says the rest of someone's review is not needed, record `waived`
   (`confirmed_at`, with their words in `confirmations`).

`inputs-check` checks the file. The go-live brief lists where each review stands, and the go-live
keeps back everyone whose review is not finished as of the owner's yes: both reviewers cleared the
page after it was last staged, the email went out, and they answered or 3 days passed since it
went; and if they asked for a change, the owner cleared the page (or waived) after that and by the
yes. A change asked for after the yes always needs a new yes. The owner's waiver given after the
last staging and by the yes stands for all the rest. Someone already live goes through the go-live
alone for anything staged later.

A single leader's link cannot be ended on its own. Changing `STAGED_PREVIEW_SECRET` (step 3) ends
every link at once; then send new links to anyone still reviewing.

## 4. Go live (G12)

    go-live-brief --batch <id>

It writes `go-live-brief-<time>.md`: everything that would go live, by person, with what is worth
knowing about each, anything that would stay staged and why, and where each review stands (step
3a). Ask the owner with it. Their yes
approves everything staged except what they name to hold. Save their words exactly as they gave
them to a file outside the repository.

    go-live-plan --batch <id> --approved-by "<owner>" --approved-at <time of the yes, with its zone> \
      --words-file <file> --run-by "<name>" [--hold <hold>]...

A hold is `person:<participant id>`, `profile:<participant id>`, `headshot:<participant id>`,
`clip:<format id>`, or a staged item id; the brief shows each one. The rules run again on the
fresh snapshot, and anything that changed since staging stays staged, with the reason printed.
Two rules keep a profile whole:

- A profile's lead quote comes from one of the person's clips. It goes live only with that clip,
  or while that clip is live already. Holding the clip, or the clip failing its check, keeps the
  profile staged too, until it is staged again with another quote. For someone already on the
  site, a new lead quote also unlinks their 2025 lead clip, which stays on the profile, so
  withholding that clip later does not hide the 2026 quote. A takedown that takes the quote back
  links the clip again.
- Someone new to the site goes live all at once: their profile, a headshot and at least one clip
  of theirs, or nothing of theirs.

Someone whose review is not finished (step 3a) stays staged whole, with what is missing printed.

The quotes on a page go live each on its own. One is held by its staged item id. Holding the clip
it comes from does not hold it; holding the person does. A quote stays staged, with the reason
printed, when the clip it comes from is not in the snapshot, has a newer version or is listed as
confidential, when its words were taken down at the person's request and the owner has not said
they may come back, when the same words are live on their page already or going live in another
quote of theirs, or when it would put more than 8 quotes on their page.
Then, as for every operation (`prepare` refuses a plan more than 15 minutes old):

1. Run `dry-run.sql`.
2. `prepare --batch <id> --op <go-live id> --proof "<error text>"`
3. Run `write.sql`, within 30 minutes of the plan. One transaction withdraws the holds, records
   the owner's yes with the exact items and fingerprints it covers, and publishes. Everyone
   appears at once or nobody does. It refuses, changing nothing, if a profile row it would write
   was changed after the item was staged (`cv-go-live: the profile row ...`): take a new snapshot
   and plan again.
4. `confirm --batch <id> --op <go-live id> --read-back <read_back> --env-file <portal env file>`
   (removes the held items' public video IDs and files).
5. Redeploy the site, then **verify** (step 7).

The email to the attendees comes after, as its own approval.

## 5. Withdraw something staged

    withdraw-plan --batch <id> --item <staged item id>... --reason "<why>" --by "<who asked>"

Then the dry run, `prepare`, the write, and `confirm --env-file`, which deletes the item's public
video ID or file once the read-back proves the withdrawal. Then verify. A staged quote is withdrawn
the same way, by its staged item id; it has nothing at the video host or in the bucket.

Before go-live, when someone asks for a clip or a headshot of theirs to come down, withdraw it with
`--reason participant_request`. It then stays off staging the way a takedown at their request does
(section 6). A profile cannot be withdrawn that way, because the rules hold no profile back on its
own: to take someone off, take the person down (section 6), which withdraws everything of theirs.

## 6. Take something down (G9)

    takedown-plan --batch <id> (--person <participant id> | --clip <format id> | --headshot <participant id> \
      | --quote <public quote id>) --reason "<why>" --by "<who asked>"

A person's takedown covers their clips, every group clip they are on camera in (including clips
that belong to someone else, which the plan lists for the owner to decide), their headshot, their
quotes, their profile row put back as it was, and anything of theirs still staged. A clip's
takedown also takes back a lead quote that came from it, and never puts back an older quote whose
own clip is down. It leaves the quotes on the page that come from that clip, and the plan says so:
take each down on its own if it should go too. A quote's takedown takes that quote alone. When
someone new to the site in 2026 would have no clip left, their profile goes back to private and
their headshot and quotes come down with it.

With `--reason participant_request` it is recorded as a participant's own request. Give it plain:
the tool adds the person's id on a person's takedown, and refuses the reason with an id typed in.
What the rules then hold back follows what the owner named (decision 39):

- A clip or a headshot: that item alone stays off staging. The rest of theirs carries on, and the
  staging list notes that something of theirs was taken down at a participant's request. A
  headshot hold covers any headshot of theirs, whichever file is chosen. Someone new whose profile
  is not public yet goes public only with a headshot, so the rest of theirs can be staged but
  waits at go-live. A clip or headshot that is only staged comes off with a withdrawal instead
  (section 5).
- A quote: those words of that person stay off staging, whichever clip they come from. The rest
  of theirs carries on.
- A person: everything of theirs, live or only staged, and any group clip they are in, stays off
  staging. This includes anything of theirs that is new since.

Either way the owner's word that it may come back goes in the inputs file as
`people.<participant id>.restage`, with where their words are kept (`reference`) and when they gave
them (`recorded_at`). It covers every request of that person's made before that time, never a later
one. The person is the clip's owner or the headshot's subject, except after a person's takedown,
where it is the person taken down for everything it covered. If the owner asks for something to
come down while it is neither live nor staged, there is nothing to take down and nothing is
recorded: leave it out of every proposals file until the owner says otherwise, and for everything
of someone's, leave the person out.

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
  quote, LinkedIn link), the headshot and each quote; the profile, the clip's topic page and the
  year page show each clip; each public video address and headshot file answers; held items do not
  show. A quote is looked for by its public quote ID, which the page carries on each quote, since
  its words are also in its clip's transcript;
- after a takedown: the reverse, and a profile switched back to private is gone;
- after a withdrawal: the public video address and the file have stopped;
- always: the private version of each clip still plays with a freshly signed link, because the
  portal plays it.

Each line is `ok`, `FAIL`, or `unchecked`. An answer that is not clear (no connection, a server
error, a redirect) is `unchecked`, never a pass. Something that must have stopped counts as
stopped only when it answers 400, 403, 404 or 410; a rate limit (429) or any other answer leaves
it `unchecked`. When the portal now plays a clip from another video, its private check uses that
one and says so; when the snapshot has no private copy to check, the check is `unchecked`. The
result is saved in the operation's folder.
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
| `no_longer_qualifies` | the rules no longer pass a live item (a newer version in the portal, the live version's files, kind or length changed, its owner no longer qualifies, a quote's clip is now confidential or its public row is not what was approved, ...) | a takedown, then stage the new version |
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
- `node tests/public-2026-publish-db.mjs`: staging, the preview's key, go-live (and its refusals
  past the run-by time or after a profile row changed), withdrawal and takedowns against the real
  migration in a throwaway PostgreSQL container (Docker).
- `node tests/public-2026-snapshot-db.mjs`: the snapshot query against the same.
