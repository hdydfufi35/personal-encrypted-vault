# NotyPad — encrypted notes and checklist PWA

This ZIP contains the **maintainable source**, public PWA assets, regression tests, Firebase rules and a ready-to-publish `dist/` build. The interface follows the Diction monochrome Light/Dark palette while retaining NotyPad screens, layout and its existing two-state Light/Dark toggle. Existing cloud vaults (`NOTYPAD_V1`) and encrypted backups (`NOTYPAD_BACKUP_V1`) remain supported.

## Folder and file map

| Path | Purpose | Edit it? |
|---|---|---|
| `src/main.js` | Main app behavior: auth, crypto, IndexedDB, sync/merge, note editor, settings, backup import/export. It is bundled at build time. | **Yes — source of logic** |
| `src/theme.css` | Diction-like palette tokens and visual overrides for the existing Tailwind UI. | **Yes — source of theme** |
| `src/service-worker.js` | Service-worker template. Vite fills in the current build's precache list and build ID. | **Yes — source of offline behavior** |
| `public/` | PWA manifest and icons copied into the published site. | Only when changing app icons/manifest |
| `tests/` | Fast regression checks for formats, theme, source safeguards and generated offline assets. | Add tests when changing behavior |
| `dist/` | Generated, deploy-ready website. Includes compiled app and the generated service worker. | **Do not edit by hand**; regenerate with `npm run build` |
| `index.html` | App shell, markup, meta/CSP and module entry. | Yes, for UI structure |
| `.github/workflows/deploy.yml` | GitHub Actions workflow: installs, tests, builds and deploys `dist/` to GitHub Pages. | Review if changing CI/deployment |
| `.gitignore` | Keeps dependencies, generated build output and local Firestore deployment files out of Git. | Keep local secrets/config excluded |
| `vite.config.js` | Build settings and service-worker precache generation. | Yes, if build behavior changes |

`firestore.rules` and `firebase.json` are intentionally **not included** in this ZIP or the GitHub upload instructions. The app still uses Firebase for auth/sync; this exclusion only avoids publishing the rules/config files.
| `package.json` / `package-lock.json` | Pinned dependencies and reproducible npm scripts. | Update together when changing dependencies |

`dist/` has a deployment purpose: it is ready to publish. It is generated from source and can be recreated. Do not make source fixes only inside `dist/`; make them in `src/`, `index.html` or `public/`, then rebuild.

## App logic map for maintainers / coding agents

`src/main.js` is still a single main module; its numbered section comments mark the main subsystems. Use these entry points when tracing a workflow:

- **Authentication:** Firebase `onAuthStateChanged`, `handleGoogleSignIn`, and `evaluateDeviceUnlockFlow`. The client checks the verified owner email for UI routing; Firestore rules are the actual data-access boundary.
- **Crypto:** `generateNewDEK`, `wrapDEKWithSecret`, `unwrapDEKWithSecret`, `encryptVaultObject`, `decryptVaultObject`, and `toNonExtractable`. A random 256-bit AES-GCM DEK encrypts the vault payload. Master Password and Device PIN each wrap that DEK with PBKDF2-SHA-256 (currently 600,000 iterations); the PIN wrapper is device-local.
- **Local storage:** `idbGet`, `idbSet`, `idbDelete` use IndexedDB. The encrypted record is stored at `encrypted_vault_envelope`; the local PIN wrapper is stored separately at `device_pin_wrap`.
- **Local-first save:** editor/actions call `persistVaultChanges` → queued `saveLocalNow` encrypts a snapshot into IndexedDB and marks it pending. Cloud sync is debounced separately. Local write failures retry, and lock/logout warn rather than silently discarding a known dirty save.
- **Cloud sync:** `syncCloudTask` uses a Firestore transaction, validates/decrypts the current remote envelope, merges, encrypts and writes a higher revision. `adoptCommitted`, `pullRemoteChanges` and `syncOnUnlock` reconcile state across devices.
- **Conflict/deletion logic:** `fingerprintNote(s)`, `mergeConcurrentNotes`, tombstone helpers and `applyTombstones`. Concurrent edits are kept as conflict copies; permanent deletions use tombstones. Test changes to this logic on two devices, not only in one browser.
- **Notes/UI:** `openNoteModal`, `autosaveModalNote`, `saveNoteFromModal`, `renderAllNotes`, note/checklist actions and trash actions. Rich note HTML is sanitized by `sanitizeRichNoteHtml`; strings placed into HTML templates must remain escaped/sanitized.
- **PIN/password/settings:** `submitPinUnlock`, `handleChangePin`, `handleChangeMasterPassword`, `handleRekeyUnlock`, and `lockVault`. Master Password rotation changes the encryption key; it is not merely a change to the text wrapper.
- **Backup compatibility:** `handleExportBackup`, `handleImportFileSelected` and `confirmAndExecuteImport` preserve the `NOTYPAD_BACKUP_V1` JSON format. Do not rename/change envelope fields or KDF parameters without a versioned migration and old-backup tests.
- **Offline PWA:** Firebase is bundled from the pinned npm dependency so it is same-origin. `vite.config.js` builds the app and writes `dist/service-worker.js` with a content-derived cache ID and all build assets precached.

### Stored data shapes (do not casually change)

- Cloud/local envelope: `format`, `version`, `revision`, `updatedAt`, `ciphertext`, `iv`, `mpWrap`, optional `mpWrapUpdatedAt`.
- Encrypted payload: `notes`, `tombstones`, `syncMeta`.
- Backup: `app: "NotyPad"`, `backupFormatVersion: "NOTYPAD_BACKUP_V1"`, encryption metadata/wrapper, IV and encrypted payload.
- The PIN is a device unlock shortcut. The Master Password can recover data that still exists in the cloud or in an exported encrypted backup, provided the Google account and Master Password are available. It cannot recover offline edits that were never durably saved or any copy that has been deleted/lost.

## Build, test and preview

Requirements: Node.js 20+ and npm.

```sh
npm ci
npm run build
npm test
npm run preview
```

The build creates `dist/`. `npm test` runs source regression checks and verifies the generated service-worker precache entries in `dist/`; build before running tests. The included tests are not a substitute for Firebase Emulator, multi-device or real-browser testing.

## Put the code on GitHub and publish the site

The ZIP includes `.github/workflows/deploy.yml`; once it is pushed to a GitHub repository and Pages is enabled for **GitHub Actions**, each push to `main` runs install → tests → production build → Pages deployment. The workflow publishes only generated `dist/`; the repository retains the maintainable source. The workflow uses the Vite relative base, so it supports a project Pages URL.

1. Create a **private** GitHub repository (recommended for this personal app) and extract this ZIP on your computer.
2. Install GitHub Desktop, sign in, choose **File → Add Local Repository → Choose…**, and select the extracted `notypad-fixed` folder. If Desktop says it is not a repository, choose **Create a repository here**; keep the existing files (do not initialize a README/license that overwrites this README).
3. Check the changed-files list. It should include `.github/workflows/deploy.yml`, `.gitignore`, `README.md`, `index.html`, `package.json`, `package-lock.json`, `vite.config.js`, `src/`, `public/`, and `tests/`. Do **not** add `node_modules/`, `dist/`, `firestore.rules`, or `firebase.json`. `.gitignore` excludes those automatically; `dist/` is rebuilt by Actions.
4. In GitHub Desktop, enter a commit message such as `Initial NotyPad source and Pages workflow`, click **Commit to main**, then **Publish repository** (or **Push origin** if already published). If asked, keep the repository **Private**.
5. On GitHub, open **Settings → Pages**. Under **Build and deployment**, set **Source: GitHub Actions**. Do not select “Deploy from a branch.”
6. Open the **Actions** tab. Wait for the workflow named **Deploy NotyPad to GitHub Pages** to finish successfully. The deployment job will show the site URL. First deployment may take a few minutes.
7. Open the deployed HTTPS URL and test Google sign-in, note creation, lock/unlock, backup export/import, and Light/Dark toggle. Confirm a clean private/incognito browser can load the site shell. Check the Actions tab after each later push; a successful commit alone does not prove deployment succeeded.

For future updates: edit source files (normally `src/main.js`, `src/theme.css`, or `index.html`), run `npm ci`, `npm test`, and `npm run build` locally, then commit and push through GitHub Desktop. The included workflow repeats tests/build/deploy on GitHub. Do not hand-edit `dist/`.

### Git command-line alternative

From the extracted project folder, after creating an empty GitHub repository in the browser (do not add a second README/license):

```sh
git init -b main
git add .
git status --short
git commit -m "Initial NotyPad source and Pages workflow"
git remote add origin https://github.com/YOUR-USERNAME/YOUR-REPOSITORY.git
git push -u origin main
```

Replace the remote URL with the one GitHub shows for your repository. Before committing, review `git status --short`; `.gitignore` should keep `node_modules/`, `dist/`, `firestore.rules`, and `firebase.json` out. If any of these appear in the staged list, stop and unstage them rather than pushing.

### Firebase/Firestore note

This ZIP intentionally omits `firestore.rules` and `firebase.json` per request. GitHub Pages deployment does not require either file. The app still needs the existing Firebase project's valid client configuration and deployed server-side Firestore rules for authentication/data access; this ZIP does **not** deploy or change those rules. Do not paste private credentials or rules into a public repository. If rules ever need separate deployment, handle them through the Firebase project owner’s private/approved workflow and test with the Emulator first.

## Safe change checklist for future maintainers / LLMs

1. Read this README first; it is the single project and logic guide included in the ZIP.
2. Before changing crypto, stored shapes, sync, conflict or import behavior, add migration and regression tests first. Preserve old backup import.
3. Never store plaintext notes, Master Password, PIN or raw DEK in localStorage, URLs, logs or cloud fields. Cloud payloads stay encrypted.
4. Keep user text escaped and rich HTML passed through the sanitizer before rendering.
5. After a source change run `npm run build` and `npm test`; inspect the generated worker and test a clean offline launch.
6. For sync/auth changes, use Firebase Emulator and two independent browser profiles/devices. Do not treat client-side email checks as security rules.
7. Keep independent encrypted backups. A browser cannot guarantee survival through storage clearing/eviction, device loss, storage failure or process termination during an asynchronous write.

## Security limits and outstanding verification

- The four-digit PIN remains a local convenience unlock, as intended. A local attempt counter cannot stop an attacker who can copy/alter the browser profile.
- Browser storage can be cleared, evicted or lost with the device; no web app can promise zero data loss. Fast local autosave, retries, persistent-storage requests and lock/logout safeguards reduce risk but do not replace backups.
- Master Password rotation spans separate Firestore and IndexedDB transactions; a full crash-proof rotation journal is not implemented. If a cloud commit succeeds but the device update fails, the UI gives recovery guidance; preserve the new Master Password and re-unlock rather than clearing browser data.
- The legacy UI still uses inline event handlers (`unsafe-inline` remains in CSP) and `document.execCommand` for rich text. CSP hardening/editor replacement requires a broader refactor.
- No live Firebase login/read/write, Firebase Emulator run, real Android/iOS install, offline device run, or two-device merge test was performed in this workspace. The automated regression suite has passed, but production rollout still needs those checks.
