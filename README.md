# Yuva Medha 2027 — quiz web app

A self-hosted web app for the NMO Research Wing statewide quiz on National Youth Day (12 January 2027). It follows the quiz plan: individual entries, one synchronised start, 40 questions drawn from a bank of matched variants, timers held on the server, a four-layer integrity design, a challenge window and e-certificates.

Students use any phone or laptop browser. Nothing has to be installed.

## What it does

| Area | What the app does |
| --- | --- |
| Registration | Name, email, mobile, NMO membership ID, college, category, district, college ID upload, password, data-use consent, optional research consent. Mobile (or email) OTP. One account per mobile, email and NMO ID. Organisers approve each registration after checking the ID. |
| Start | Login opens 30 min before the start. Everyone starts at the set time (default 12 Jan 2027, 7:00 PM IST). Entry closes 10 min later. All attempts close 35 min after the start. All times can be changed. |
| Paper | One question at a time, with no back button. Each student gets one variant per slot, chosen at random, and the options are shuffled for each student. Timers run on the server: 30 s by default, 45 s for image items. A question leaves the server only when it is that student's turn. Images are sent only while their question is on screen. Answer keys never reach the browser until results are published. |
| Prevent | One active device: a new login ends the old session, and this is logged. Full screen is required where the device supports it. Copy, paste, right-click, devtools and print shortcuts are blocked and logged. A second tab is blocked. Each student's registration number and name are watermarked behind the question, so screenshots can be traced. |
| Deter | An integrity pledge must be ticked before starting. The rules shown before the quiz name the video check for top ranks. |
| Detect | Every attempt has a server-side log of screen exits, tab switches, blocked shortcuts, second-device logins, IPs and response times. After the quiz the app raises **red flags**: repeated screen exits, copy or shortcut attempts, a second tab or device, hard items answered correctly in under 3 s, and the same IP *together with* identical wrong answers. Shared or changing IPs on their own appear as **grey notes**, because hostel Wi-Fi and mobile carriers put many students behind one address. Flags start a review; they never decide one. |
| Adjudicate | The panel opens any attempt to see responses, the event log and logins, then records a decision or disqualifies with a reason. Challenge window: students challenge a key with reasons, the panel upholds or rejects, and a key correction or withdrawal re-scores every student at once. |
| Scoring | +1 correct, −0.25 wrong (configurable), 0 skipped or timed out. Rank by score, then lower total time. Exact ties share a position. |
| Results | Hidden → provisional → final. Students see score, rank, section scores and a full review with the key and explanations. A public rank list is shown on the home page. |
| Certificates | Printable A4 landscape e-certificate for every finisher: Merit for 1st and 2nd, Participation for everyone else. Each has an ID that anyone can check on the public verify page. |
| Item analysis | Per item variant: n, p-value, discrimination index (upper and lower 27%), point-biserial, option counts, non-functional distractors and mean time. CSV export. |
| Exports | Registrations, results with flags, all responses, the integrity event log and item analysis, all as Excel-ready CSV. |

## What it cannot do

- No browser app can stop a student from using **a second phone or an AI assistant**. The controls for that are the short timers, image and data items, random variants, ranking by time, and the top-rank video check.
- **iPhones** do not allow web pages to go full screen. On iPhones the app logs that full screen was unavailable and relies on tab-switch and app-switch detection, which still works. You can say this in the publicity material.
- Webcam proctoring is not included, as the plan decided.

## Run it on a computer (for trying it out)

Requires **Node.js 22.13 or newer** (https://nodejs.org). SQLite is built into Node, so there is no database to install.

```bash
npm install
ADMIN_PASSWORD=choose-a-strong-one npm start
```

Open http://localhost:3000 for the student site and http://localhost:3000/admin for the admin console. With the default `OTP_CHANNEL=console`, OTP codes are printed in the terminal.

To try a full run with the demo bank:

1. Admin → **Question bank** → upload `sample/demo_2x2_table.png`, then import `sample/demo_question_bank.csv`. These 16 items are marked [DEMO] and are for testing only.
2. Register a student from the home page and approve them in **Registrations**.
3. Admin → **Settings** → set the start time to a minute from now, save, and take the quiz.

## Deploy for quiz day

The app is **one server process with an SQLite file in `data/`**. Run a single instance, and do not put several copies behind a load balancer.

**Tested capacity:** on a 2-CPU machine, 1,000 students started at the same instant and finished with no errors. Answer requests took 1 ms at the median and 14 ms at p95. The start burst queued for up to about 1.3 s, but each student's timer starts only after their request is processed, so no question time is lost. Rerun the load test on your own server at the dry run.

### Option A — a small cloud VM (recommended)

Use any provider with a Mumbai region (AWS Lightsail, DigitalOcean, Hostinger VPS and so on), with 2 vCPU, 2–4 GB RAM and Ubuntu 24.04.

```bash
# on the server
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs
sudo npm i -g pm2
# copy this folder to /opt/yuva-medha, then:
cd /opt/yuva-medha && npm ci --omit=dev
cp .env.example .env   # edit it
pm2 start npm --name yuva-medha -- start && pm2 save && pm2 startup
```

Put HTTPS in front with Caddy (`sudo apt install caddy`). In `/etc/caddy/Caddyfile`:

```
quiz.yourdomain.in {
    reverse_proxy localhost:3000
}
```

Then set `TRUST_PROXY=1` and `COOKIE_SECURE=1` in `.env` and restart with `pm2 restart yuva-medha --update-env`. pm2 does not read `.env` by itself. Either export the variables in the shell before `pm2 start`, or use an ecosystem file; see the pm2 docs on environment variables.

### Option B — Docker

```bash
docker build -t yuva-medha .
docker run -d --name yuva-medha -p 3000:3000 --env-file .env -v yuva-data:/app/data --restart unless-stopped yuva-medha
```

### Option C — Render, Railway or a similar platform

Choose a plan with a **persistent disk** mounted at `/app/data`, or set `DATA_DIR` to the disk path. Without one, all data is lost on every restart. Free tiers that sleep when idle are not suitable for quiz day.

## Settings (`.env`)

| Variable | Purpose |
| --- | --- |
| `ADMIN_PASSWORD` | Admin console password. **Required.** If missing, a temporary one is printed at start-up. |
| `PORT` | Default 3000. |
| `DATA_DIR` | Where the database, ID uploads and images are kept. Default `./data`. |
| `TRUST_PROXY=1` | Set when running behind Caddy, Nginx or a platform proxy, so real student IPs are logged. |
| `COOKIE_SECURE=1` | Set once the site is on HTTPS. |
| `OTP_CHANNEL` | `console` (testing), `sms`, `email`, or `off`. |
| `OTP_SMS_URL` | For `sms`: your gateway's HTTP GET URL with `{mobile}`, `{otp}` and optionally `{message}` placeholders. In India, SMS OTP needs a DLT-registered sender ID and template, so arrange this with the gateway (MSG91, Fast2SMS, Textlocal and others) before 20 December. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `SMTP_SECURE` | For `email` OTP. A Google Workspace or Gmail account with an app password works for modest volumes; check the provider's daily sending limit against your expected registrations. |

Everything else is set in Admin → **Settings**: title, organisation line, start time, login and entry windows, negative marking, grace seconds, question shuffling, full-screen rule, registration and approval switches, categories, help contact, results status, challenge window, flag thresholds and certificate signatories.

## Question bank format (CSV)

Use `sample/question_bank_template.csv`. Write it in Excel and save as **CSV UTF-8**.

| Column | Meaning |
| --- | --- |
| `slot` | Position in the paper (1–40). Every student gets exactly one item per slot. |
| `variant` | a, b, c … Matched-difficulty versions of the same slot. |
| `section` | A–E (shown to students, used for section scores). |
| `difficulty` | easy / moderate / hard. "hard" feeds the fast-correct flag. |
| `time_limit` | Seconds. Leave blank for 30, or 45 when `image` is filled. |
| `stem`, `option_a` … `option_e` | Question and 2–5 options. |
| `answer` | A–E. |
| `explanation` | Shown to students after results. |
| `image` | File name of an image uploaded in the Question bank tab. Upload images **before** importing. |

The import checks every row and lists any problems. Importing replaces the whole bank, and it is blocked once attempts exist, which protects the live quiz.

## Quiz-day runbook (dates from the plan)

| When | Do this |
| --- | --- |
| By 15 Dec | Server and domain ready; OTP gateway and DLT template arranged; set `ADMIN_PASSWORD`. |
| By 20 Dec | Settings final (title, organisation line, categories, help contact, signatories). Test registration end to end on a phone. Open registration. |
| Daily to 8 Jan | Registrations tab: filter **Pending**, open each ID card, approve or reject with a reason. The "same name + college" tag points to possible duplicates. |
| By 4 Jan | Upload images, import the vetted 120-item bank (40 slots × 3 variants), and check the Question bank tab. |
| 5 Jan, dry run | Run the load test on the live server (below), take a real quiz with volunteers on Android, iPhone and laptop, then **Exports & reset → Clear all attempts**. If registrations were test-only, use "Clear everything". |
| 8 Jan | Close registration in Settings. Send the rules, pledge text and start time to approved students. |
| 12 Jan, 5:00 PM | Confirm the start time, results set to "hidden", full screen on. Keep the Live dashboard open. |
| 12 Jan, 7:35 PM | All attempts close automatically. Download all five exports and copy the `data/` folder. |
| 13 Jan | Results & integrity: tick "Flagged only", review each flagged attempt, and record decisions. Set results to **provisional** and open the challenge window. |
| 14 Jan | Challenges tab: decide each challenge, then apply key changes in the Question bank tab; everyone is re-scored. Close the challenge window. Run the video check with the top ranks. |
| 15 Jan | Set results to **final**. Students can now download certificates, and the rank list on the home page shows as final. |

## Testing tools

```bash
# server for testing (separate data folder; OTP off; distinct simulated IPs)
DATA_DIR=/tmp/ymtest OTP_CHANNEL=off TRUST_PROXY=1 ADMIN_PASSWORD=test123 PORT=3100 npm start

# 48 functional checks: entry window, timers, late answers, second device, scoring, key corrections, flags, certificates, exports
BASE=http://localhost:3100 ADMIN_PASSWORD=test123 node tests/functional.js

# load test: N simulated students register, get approved and take the quiz at the same instant
BASE=http://localhost:3100 ADMIN_PASSWORD=test123 N=1000 npm run loadtest
```

The functional test **wipes the database** it runs against, and the load test changes the start time and adds students. Run both only on a test copy, or on the live server before real registration opens, and reset afterwards.

## Data and privacy

The app collects only what the quiz needs, and the registration form carries a consent notice. ID uploads and the database stay on your server. After the final results, export what you need for the report, then delete or anonymise `data/`: use Exports & reset → Clear everything, or remove the folder.

## Files

```
src/server.js     routes: public, student, quiz engine, results, admin
src/scoring.js    scoring, ranking, integrity flags, item analysis
src/db.js         SQLite schema and default settings
src/otp.js        OTP by console / SMS gateway / email
public/           student pages, quiz runner, certificate, admin console
sample/           CSV template, demo bank and demo image
scripts/loadtest.js, tests/functional.js
```
