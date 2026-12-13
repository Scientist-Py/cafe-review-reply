# Chapter One – AI Review Manager

A production-oriented React + TypeScript and Express + SQLite application for Chapter One Cafe, Baghpat. The app is designed to work in a clearly labeled local fixture mode until Google Business Profile API access and Groq credentials are configured.

## Requirements

- Node.js 20+
- A Google Cloud project with OAuth 2.0 credentials and the Business Profile Reviews API enabled for live Google operations.
- A Groq API key for live AI reply generation.

## Windows quick start

```powershell
Copy-Item .env.example .env
npm install
npm --prefix server install
npm --prefix client install
npm run dev
```

Open `http://localhost:5173`. In development, the first login accepts any non-empty password unless `ADMIN_PASSWORD` is set. Fixture records are marked `TEST FIXTURE` throughout the UI and are never sent to Google.

## Vercel deployment

This repository deploys as one Vercel project. The Vite output is `client/dist`; the Express app is exported through the root `api/index.ts` function and is reached through `/api/*`. The local SQL.js database is used only for local development. On Vercel, review/settings data is hydrated from and written back to Google Sheets.

1. Import the repository into Vercel with the repository root as the project root.
2. Add the variables from `.env.example` to Vercel Project Settings → Environment Variables for Preview and Production as appropriate.
3. Deploy. Vercel Cron calls `/api/cron/sync` every 30 minutes; set `CRON_SECRET` so the route rejects non-cron callers.
4. Set `GOOGLE_REDIRECT_URI` to `https://YOUR_DOMAIN/api/google/callback` after the domain is known.

Vercel cannot safely persist an OAuth refresh token between serverless invocations, and secrets must not be written to Google Sheets. For this single-cafe deployment, complete Google OAuth once in a controlled setup environment and add the resulting offline token as the encrypted Vercel environment variable `GOOGLE_REFRESH_TOKEN`. The app then refreshes access tokens server-side.

## Google Sheets via Apps Script

The backend uses a Google Apps Script Web App as the Sheets bridge. No service account is required.

1. Open the target Google Sheet and create an Apps Script project from Extensions → Apps Script.
2. Copy `google-apps-script/Code.gs` into the Apps Script editor.
3. In Apps Script Project Settings → Script Properties, add `CHAPTER_ONE_APPS_SCRIPT_SECRET` with a long random value.
4. Deploy → New deployment → Web app, execute as yourself, and allow access to anyone with the link.
5. Put the deployed Web App URL in Vercel as `GOOGLE_APPS_SCRIPT_URL`.
6. Put the same secret in Vercel as `GOOGLE_APPS_SCRIPT_SECRET`.

The script creates and maintains four tabs: `Reviews`, `Reply History`, `Settings`, and `Sync Logs`. Review rows are upserted by `review_id`; history and logs are append-only. OAuth refresh tokens and Groq keys are never written to Sheets.

## Live Google setup

1. Create a Google OAuth web client and add `http://localhost:4000/api/google/callback` as an authorized redirect URI.
2. Enable the Business Profile Reviews API and request/obtain the required Business Profile API approval.
3. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URI` in `.env`.
4. Start the app, open Settings → Google integration, connect Google, and select a verified location.

The backend uses the official `businessprofilereviews.googleapis.com/v1alpha` review endpoints. It fetches a page size of 50, follows `nextPageToken`, and verifies a reply by fetching the review again so a request attempt is not treated as published automatically.

## Production notes

- Set a strong `SESSION_SECRET` and `ADMIN_PASSWORD`.
- Put the server behind HTTPS and a trusted reverse proxy.
- Keep `.env` and `.data/` out of source control.
- Google review content is treated as temporary operational data. The application keeps only the minimum fields needed for review management and auditability; configure retention according to Google's current Business Profile API terms and your legal requirements.
- Negative and sensitive reviews require approval by default. Automation must be explicitly enabled and will not publish merely because a review was synchronized or an AI draft was generated.

## Scripts

- `npm run dev` – run Vite and the Express API together.
- `npm run build` – compile both workspaces.
- `npm start` – run the compiled server (it serves the compiled client when `client/dist` exists).
