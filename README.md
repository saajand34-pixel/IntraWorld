# IntraWorld

IntraWorld is a campus social network for students. Students register with their
college ID card, post to a public feed or to their own college community, chat
with classmates, and connect with peers from other colleges.

The app is a static front end in `public/` (served with Firebase Hosting), an
optional Express API in `api/`, and Firebase Cloud Functions in `functions/`.

## Features

- Student registration with ID card scanning (QR code or OCR), email/phone OTP,
  and admin approval before login
- Public campus feed and a separate feed for each college community
- Direct messages with image/document attachments, replies, forwarding, and
  delete-for-me / delete-for-everyone
- Connection requests between students
- Profile settings, including multiple degree records and a profile photo
- Admin pages for approving or rejecting registrations and managing students
- An AI-content score on posts, using Gemini or Sightengine when configured and
  a small local heuristic otherwise

## Tech stack

- Vanilla HTML, CSS and JavaScript (ES modules)
- Firebase Auth, Firestore, Storage, Hosting and Cloud Functions
- Express on Node.js for the OTP and document-analysis endpoints
- Tesseract.js, PDF.js and jsQR in the browser for ID card reading

## Project structure

```
api/            Express server (email/SMS OTP, document analysis)
docs/           Static report previews
functions/      Firebase Cloud Functions (OTP, document verification)
public/         Front end served by Firebase Hosting
  js/           Page scripts
  *.html        Pages
firebase.json   Hosting and Firestore configuration
firestore.rules Firestore security rules
storage.rules   Storage security rules
```

## Getting started

Requirements: Node.js 20 or newer, and a Firebase project (the front end uses
the project `intraworld`).

Install the backend dependencies:

```bash
npm install
```

Run the API locally:

```bash
npm start
```

The API listens on `http://localhost:3000` unless `PORT` is set. It expects the
following environment variables (put them in `.env` or `IntraWorld.env`, never in
the repository):

```
WEB3FORMS_ACCESS_KEY=
TWOFACTOR_API_KEY=
ID_ANALYZER_KEY=
SIGHTENGINE_API_USER=
SIGHTENGINE_API_SECRET=
```

The API also serves the static files in `public/`, so `http://localhost:3000`
serves the whole app and the OTP routes share the same origin while testing.

Email OTP uses Web3Forms (`web3formsAccessKey` in `public/js/app-config.js`).
The access key is public by design and the request runs in the browser, because
the Web3Forms free plan blocks server-side calls. Web3Forms delivers the OTP
mail only to the Gmail account that owns the access key, not to the student's
email address. SMS OTP uses 2Factor (`TWOFACTOR_API_KEY`); keep the 2Factor key
on the server only.

The front end calls the API for SMS OTP and image analysis. Set `apiBaseUrl`
in `public/js/app-config.js` to the deployed API origin (for example
`https://intraworld-api.vercel.app`); leave it empty if the API is served from
the same origin.

Serve the front end with any static server, for example:

```bash
npx firebase-tools serve --only hosting
```

or

```bash
npx serve public
```

Cloud Functions have their own package:

```bash
cd functions
npm install
npm run serve
```

## Deployment

```bash
firebase deploy --only hosting,firestore:rules,storage
firebase deploy --only functions
```

The Express API can be deployed separately (for example on Vercel or any Node
host).

### Deploying from GitHub

The repository already contains GitHub Actions workflows:

- `firebase-hosting-merge.yml` deploys Hosting whenever `main` is updated.
- `firebase-hosting-pull-request.yml` creates a preview channel for pull requests.
- `firebase-rules.yml` deploys `firestore.rules` when the rules change on `main`.

For them to work, add a repository secret named
`FIREBASE_SERVICE_ACCOUNT_INTRAWORLD` with a service account key for the
Firebase project (Firebase console, Project settings, Service accounts,
Generate new private key). The workflows authenticate with that secret.

The web app talks to Firestore directly from the browser through
`public/firebase-config.js`, so hosting and database are connected by that
config. No extra server is needed for the database.

### Account deletion (`deleteStudentAccount`)

Deleting a student from the admin database page, or pressing **Deactivate &
Delete Account** in Settings, calls the Cloud Function
`deleteStudentAccount`. The function removes every record in `registrations`,
`students` and `users`, then deletes the Firebase Auth login, so the student
cannot sign in again. An admin can delete any student; a student can delete
only his own account.

Deploy it with `firebase deploy --only functions`. Until it is deployed, the
browser deletes the Firestore records instead (allowed by the rules for the
record owner and for admins).

## Known limitations

This project is still under active development:

- Login currently stores the student session in `localStorage`, and parts of the
  app still write to Firestore without a guaranteed Firebase Auth session.
  Because of that, the Firestore rules are more permissive than they should be.
- Some third-party API keys are present in the client-side code. They should be
  moved behind the API and rotated before any public deployment.
- The student profile collections currently store credentials in a form that
  should be migrated to Firebase Auth as the single source of truth.
- The registration form saves a small JPEG copy of the uploaded ID card
  (`idCardImage`) inside the profile record, so the admin can open it from the
  Approvals page. Keep ID card photos small: one Firestore document must stay
  below 1 MB.
- Administrator sign-in tries Firebase Auth for `admin@intraworld.com`, then the
  Firestore `users/admin@intraworld.com` profile (which must already exist with a
  `passwordHash`). Sign-in is denied when no admin account is set up, so create
  the admin user in Firebase Auth or add the Firestore profile yourself.
  Legacy password hashes can be supplied locally in
  `public/js/admin-access.local.js` (gitignored) while migrating; never commit
  that file. Rotate any credentials previously stored in the client bundle.

## License

MIT. See `LICENSE`.
