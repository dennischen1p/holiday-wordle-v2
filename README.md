# Holiday Wordle on Render

A Holiday Wordle game with Google sign-in, one game per person, a shared leaderboard,
an organizer results table, CSV export, and a solve celebration.

## Required environment variables

- GOOGLE_CLIENT_ID: OAuth web client ID from Google Cloud.
- WORDLE_ANSWER: The five-letter answer, for example CAROL.
- ADMIN_EMAILS: Comma-separated organizer emails who can see all results.
- ALLOWED_EMAIL_DOMAINS: Comma-separated company domains. Default: agilebits.com.
- PUZZLE_ID: Change this for a new puzzle, for example day-1.
- DATABASE_URL and SESSION_SECRET are created by render.yaml.

## Deploy

1. Push these files to a private GitHub repository.
2. In Render, choose New, then Blueprint, and select the repository.
3. Enter GOOGLE_CLIENT_ID, WORDLE_ANSWER, and ADMIN_EMAILS when prompted.
4. Add the Render URL as an Authorized JavaScript origin in the Google OAuth client.
