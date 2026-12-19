
    import { initializeApp } from "firebase/app";
    import {
      getAuth,
      GoogleAuthProvider,
      signInWithPopup,
      signInWithRedirect,
      getRedirectResult,
      signOut,
      onAuthStateChanged
    } from "firebase/auth";
    import {
      getFirestore,
      doc,
      getDoc,
      runTransaction
    } from "firebase/firestore";

    // Never run inside somebody else's frame (stops plaintext leaking to an embedding page).
    let isFramed = false;
    try { isFramed = window.top !== window.self; } catch (_) { isFramed = true; }
    if (isFramed) {
      document.documentElement.style.display = "none";
      throw new Error("NotyPad cannot run inside a frame.");
    }

    // ============================================================================
    // 1. FIREBASE CONFIG, AUTHORIZED GMAIL AND TUNABLE CONSTANTS
    // ============================================================================
    const firebaseConfig = {
      apiKey: "AIzaSyB9oOT8LjjpHJf80kLLgCGSy3S9bAnODjc",
      authDomain: "my-encrypted-vault.firebaseapp.com",
      projectId: "my-encrypted-vault",
      storageBucket: "my-encrypted-vault.firebasestorage.app",
      messagingSenderId: "650933833276",
      appId: "1:650933833276:web:f0879cd29353bb1857fd39"
    };

    const AUTHORIZED_EMAIL = "hdydfufi@gmail.com";
    const VAULT_COLLECTION = "vault";
    const VAULT_DOC_ID = "main";

    const PBKDF2_MP_ITERATIONS = 600000;
    const PBKDF2_PIN_ITERATIONS = 600000;
    const MIN_ACCEPTED_ITERATIONS = 100000;
    const MAX_ACCEPTED_ITERATIONS = 5000000;
    const MIN_NEW_PASSWORD_LENGTH = 12;
    const MAX_ENCRYPTED_CHARS = 900000;          // Firestore rules reject >= 950000, keep a safety margin
    const TOMBSTONE_TTL_MS = 180 * 24 * 60 * 60 * 1000;
    const CLOUD_SYNC_DEBOUNCE_MS = 2500;
    const AUTOSAVE_DEBOUNCE_MS = 180;
    const PULL_INTERVAL_MS = 45000;
    const MAX_SYNC_RETRIES = 8;

    const app = initializeApp(firebaseConfig);
    const auth = getAuth(app);
    const db = getFirestore(app);
    const googleProvider = new GoogleAuthProvider();
    googleProvider.setCustomParameters({ prompt: "select_account", login_hint: AUTHORIZED_EMAIL });

    // ============================================================================
    // 2. SMALL HELPERS (DOM, SAFE STORAGE, TOAST, THEME, PWA INSTALL)
    // ============================================================================
    const $ = (id) => document.getElementById(id);
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    function safeStorageGet(key) {
      try { return localStorage.getItem(key); } catch (_) { return null; }
    }
    function safeStorageSet(key, value) {
      try { localStorage.setItem(key, value); } catch (_) {}
    }

    let toastTimer = null;
    function showToast(message, kind = "info", durationMs = 4500) {
      const el = $("app-toast");
      if (!el) return;
      const tone =
        kind === "error"
          ? "bg-red-600 border-red-500/40 text-white"
          : kind === "warn"
            ? "bg-amber-500 border-amber-400/40 text-slate-950"
            : "bg-white dark:bg-[#22252F] border-slate-200 dark:border-white/10 text-slate-800 dark:text-white";
      el.className = `fixed left-1/2 bottom-24 -translate-x-1/2 z-[70] max-w-[92vw] px-4 py-3 rounded-2xl text-xs font-semibold shadow-2xl border ${tone}`;
      el.textContent = message;
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => el.classList.add("hidden"), durationMs);
    }

    function applyThemeColorMeta() {
      const isDark = document.documentElement.classList.contains("dark");
      const color = isDark ? "#0C0C0E" : "#FFFFFF";
      document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.setAttribute("content", color));
    }
    applyThemeColorMeta();

    window.toggleTheme = function () {
      const isDark = document.documentElement.classList.contains("dark");
      if (isDark) {
        document.documentElement.classList.remove("dark");
        safeStorageSet("notypad_theme", "light");
      } else {
        document.documentElement.classList.add("dark");
        safeStorageSet("notypad_theme", "dark");
      }
      applyThemeColorMeta();
    };

    let deferredInstallPrompt = null;
    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      const installBtn = $("pwa-install-btn");
      if (installBtn) {
        installBtn.classList.remove("hidden");
        installBtn.classList.add("inline-flex");
      }
    });

    window.triggerPwaInstall = async function () {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      const installBtn = $("pwa-install-btn");
      if (installBtn) installBtn.classList.add("hidden");
    };

    // ============================================================================
    // 3. INDEXEDDB STORAGE
    // ============================================================================
    const IDB_NAME = "NotyPadSecureVaultDB";
    const IDB_VERSION = 1;
    const STORE_NAME = "vaultStore";

    function openLocalDB() {
      return new Promise((resolve, reject) => {
        let req;
        try {
          req = indexedDB.open(IDB_NAME, IDB_VERSION);
        } catch (err) {
          reject(err);
          return;
        }
        req.onupgradeneeded = (e) => {
          const idb = e.target.result;
          if (!idb.objectStoreNames.contains(STORE_NAME)) {
            idb.createObjectStore(STORE_NAME);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error("IndexedDB open failed."));
        req.onblocked = () => reject(new Error("IndexedDB is blocked by another tab. Close other NotyPad tabs and retry."));
      });
    }

    async function idbGet(key) {
      const idb = await openLocalDB();
      try {
        return await new Promise((resolve, reject) => {
          const tx = idb.transaction(STORE_NAME, "readonly");
          const req = tx.objectStore(STORE_NAME).get(key);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      } finally {
        idb.close();
      }
    }

    async function idbSet(key, val) {
      const idb = await openLocalDB();
      try {
        return await new Promise((resolve, reject) => {
          const tx = idb.transaction(STORE_NAME, "readwrite");
          tx.objectStore(STORE_NAME).put(val, key);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => reject(tx.error || new Error("IndexedDB write failed."));
          tx.onabort = () => reject(tx.error || new Error("IndexedDB write was aborted."));
        });
      } finally {
        idb.close();
      }
    }

    async function idbDelete(key) {
      const idb = await openLocalDB();
      try {
        return await new Promise((resolve, reject) => {
          const tx = idb.transaction(STORE_NAME, "readwrite");
          tx.objectStore(STORE_NAME).delete(key);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => reject(tx.error || new Error("IndexedDB delete failed."));
          tx.onabort = () => reject(tx.error || new Error("IndexedDB delete was aborted."));
        });
      } finally {
        idb.close();
      }
    }

    // ============================================================================
    // 4. WEB CRYPTO ENGINE (AES-256-GCM + PBKDF2 SHA-256 KEY WRAPPING)
    // ============================================================================
    function bufToBase64(buffer) {
      const bytes = new Uint8Array(buffer);
      let binary = "";
      const chunk = 0x8000;
      for (let i = 0; i < bytes.byteLength; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      return btoa(binary);
    }

    function base64ToBuf(b64) {
      const binary = atob(String(b64));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes.buffer;
    }

    function randomBytes(len) {
      const arr = new Uint8Array(len);
      window.crypto.getRandomValues(arr);
      return arr;
    }

    function assertIterations(iterations) {
      const n = Number(iterations);
      if (!Number.isInteger(n) || n < MIN_ACCEPTED_ITERATIONS || n > MAX_ACCEPTED_ITERATIONS) {
        throw new Error("Invalid key-derivation settings in vault data.");
      }
      return n;
    }

    async function deriveKEK(secretString, saltBuf, iterations) {
      const enc = new TextEncoder();
      const baseKey = await window.crypto.subtle.importKey(
        "raw",
        enc.encode(secretString),
        { name: "PBKDF2" },
        false,
        ["deriveKey"]
      );
      return window.crypto.subtle.deriveKey(
        { name: "PBKDF2", salt: saltBuf, iterations: assertIterations(iterations), hash: "SHA-256" },
        baseKey,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"]
      );
    }

    async function generateNewDEK() {
      return window.crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    }

    async function exportRawDEK(dekCryptoKey) {
      return window.crypto.subtle.exportKey("raw", dekCryptoKey);
    }

    async function importRawDEK(rawBuf, extractable) {
      return window.crypto.subtle.importKey("raw", rawBuf, { name: "AES-GCM", length: 256 }, extractable, ["encrypt", "decrypt"]);
    }

    // Working key kept in memory is NOT extractable, so page scripts cannot read its raw bytes.
    async function toNonExtractable(dekCryptoKey) {
      const raw = await exportRawDEK(dekCryptoKey);
      return importRawDEK(raw, false);
    }

    async function wrapDEKWithSecret(dekCryptoKey, secretString, iterations) {
      const rawDEK = await exportRawDEK(dekCryptoKey);
      const salt = randomBytes(16);
      const iv = randomBytes(12);
      const kek = await deriveKEK(secretString, salt.buffer, iterations);
      const cipherBuf = await window.crypto.subtle.encrypt({ name: "AES-GCM", iv }, kek, rawDEK);
      return {
        wrappedDEK: bufToBase64(cipherBuf),
        salt: bufToBase64(salt.buffer),
        iv: bufToBase64(iv.buffer),
        iterations
      };
    }

    // Returns an EXTRACTABLE key (needed for re-wrapping). Convert with toNonExtractable() before keeping it.
    async function unwrapDEKWithSecret(wrappedBundle, secretString) {
      if (!wrappedBundle || typeof wrappedBundle !== "object") throw new Error("Missing key wrapper.");
      const saltBuf = base64ToBuf(wrappedBundle.salt);
      const ivBuf = base64ToBuf(wrappedBundle.iv);
      const cipherBuf = base64ToBuf(wrappedBundle.wrappedDEK);
      const iterations = wrappedBundle.iterations || 250000;
      const kek = await deriveKEK(secretString, saltBuf, iterations);
      const rawDEK = await window.crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(ivBuf) }, kek, cipherBuf);
      return importRawDEK(rawDEK, true);
    }

    async function encryptVaultObject(dekCryptoKey, vaultObject) {
      const enc = new TextEncoder();
      const iv = randomBytes(12);
      const plaintextBuf = enc.encode(JSON.stringify(vaultObject));
      const cipherBuf = await window.crypto.subtle.encrypt({ name: "AES-GCM", iv }, dekCryptoKey, plaintextBuf);
      return { ciphertext: bufToBase64(cipherBuf), iv: bufToBase64(iv.buffer) };
    }

    async function decryptVaultObject(dekCryptoKey, ciphertextB64, ivB64) {
      const dec = new TextDecoder();
      const cipherBuf = base64ToBuf(ciphertextB64);
      const ivBuf = base64ToBuf(ivB64);
      const plainBuf = await window.crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(ivBuf) }, dekCryptoKey, cipherBuf);
      return JSON.parse(dec.decode(plainBuf));
    }

    const WEAK_PASSWORDS = new Set(["12345678", "123456789", "1234567890", "password", "password1", "qwertyui", "qwerty123", "11111111", "00000000", "abcd1234", "iloveyou"]);
    function validateNewPassword(pw) {
      if (!pw || pw.length < MIN_NEW_PASSWORD_LENGTH) return `Master Password kam se kam ${MIN_NEW_PASSWORD_LENGTH} characters ka hona chahiye.`;
      if (/^(.)\1+$/.test(pw)) return "Master Password me ek hi character baar baar nahi ho sakta.";
      if (WEAK_PASSWORDS.has(pw.toLowerCase())) return "Ye Master Password bahut common hai. Koi aur choose karo.";
      return "";
    }

    // ============================================================================
    // 5. APPLICATION STATE
    // ============================================================================
    let currentUser = null;
    let activeDEK = null;
    let notesList = [];
    let deletedNoteTombstones = [];
    let syncBaseRevision = 0;
    let syncBaseFingerprints = null;     // note fingerprints at this device's last sync (kept only inside the encrypted local payload)
    let currentRemoteEnvelope = null;
    let vaultCreationAllowed = false;    // true only when cloud was reachable and positively has no vault
    let persistQueue = Promise.resolve();
    let editCounter = 0;                 // bumps on every local change
    let cloudSyncTimer = null;
    let cloudSyncRetryCount = 0;
    let cloudSyncRetryTimer = null;
    let localSaveRetryTimer = null;
    let localEditVersion = 0;
    let localSaveDirty = false;
    let localSaveRetryCount = 0;
    let lockInProgress = false;
    let sessionToken = 0;                // bumps on logout / lock so late async work cannot touch a closed session

    let currentSection = "notes";
    let searchQuery = "";

    let editingNoteId = null;
    let modalOriginalNoteSnapshot = null;
    let modalCreatedInSession = false;
    let modalNoteType = "text";
    let modalIsPinned = false;
    let modalChecklistItems = [];
    let modalLastUpdatedTs = Date.now();
    let modalAutosaveTimer = null;
    let modalErrorTimer = null;
    let draggedChecklistIndex = null;

    let pendingDeleteId = null;
    let isEmptyingTrash = false;
    let pendingImportData = null;
    let enteredPin = "";
    let isUnlocking = false;
    let rekeyOpen = false;
    let lastVaultSizeWarning = 0;
    let modalHistoryPushed = false;
    let ignoreNextPop = false;
    let pushAfterPop = false;
    let backToken = 0;

    // ============================================================================
    // 6. STATUS INDICATOR ENGINE
    // ============================================================================
    function updateStatusIndicator(statusText) {
      const mobileBadge = $("status-badge-mobile");
      const mobileDot = $("status-dot-mobile");
      const mobileLabel = $("status-text-mobile");

      const desktopBadge = $("status-badge-desktop");
      const desktopDot = $("status-dot-desktop");
      const desktopLabel = $("status-text-desktop");

      const modalBadge = $("modal-status-badge");
      const modalDot = $("modal-status-dot");
      const modalLabel = $("modal-status-text");

      let badgeClasses = "";
      let dotClasses = "";

      if (statusText === "Saved" || statusText === "Synced" || statusText === "Online") {
        badgeClasses = "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/20";
        dotClasses = "bg-emerald-500";
      } else if (statusText === "Saving" || statusText === "Syncing" || statusText === "Loading" || statusText === "Editing...") {
        badgeClasses = "bg-indigo-500/15 text-indigo-500 dark:text-indigo-400 border-indigo-500/25";
        dotClasses = "bg-indigo-500 animate-ping";
      } else if (statusText === "Offline" || statusText === "Title needed") {
        badgeClasses = "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/25";
        dotClasses = "bg-amber-500";
      } else if (statusText === "Sync Error") {
        badgeClasses = "bg-red-500/15 text-red-500 border-red-500/25";
        dotClasses = "bg-red-500";
      }

      const userFacingStatus = ({
        Saved: "Saved on device",
        Synced: "Cloud synced",
        Saving: "Saving locally",
        Syncing: "Syncing",
        "Sync Error": "Save/sync issue"
      })[statusText] || statusText;

      if (mobileBadge && desktopBadge && mobileLabel && desktopLabel && mobileDot && desktopDot) {
        mobileLabel.textContent = userFacingStatus;
        desktopLabel.textContent = userFacingStatus;
        mobileBadge.className = `inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border whitespace-nowrap ${badgeClasses}`;
        mobileDot.className = `w-1.5 h-1.5 rounded-full ${dotClasses}`;
        desktopBadge.className = `inline-flex items-center gap-2 px-3.5 py-2.5 rounded-2xl text-xs font-semibold border whitespace-nowrap ${badgeClasses}`;
        desktopDot.className = `w-2 h-2 rounded-full ${dotClasses}`;
      }

      if (modalBadge && modalDot && modalLabel) {
        modalLabel.textContent = userFacingStatus;
        modalBadge.className = `inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border whitespace-nowrap ${badgeClasses}`;
        modalDot.className = `w-1.5 h-1.5 rounded-full ${dotClasses}`;
      }
    }

    // ============================================================================
    // 7. TEXT HELPERS (ESCAPING, RICH-TEXT SANITIZER, TIME FORMAT)
    // ============================================================================
    function sanitizeId(rawId) {
      return String(rawId || "").replace(/[^a-zA-Z0-9_-]/g, "");
    }

    function escapeHtml(str) {
      return String(str === undefined || str === null ? "" : str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    const ANY_TAG_RE = /<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/i;
    function looksLikeHtml(str) {
      return ANY_TAG_RE.test(String(str || ""));
    }

    // Notes saved by an older build could contain double-escaped entities (for example "&amp;amp;").
    // Convert them back to clean rich-text HTML once, on load.
    function repairLegacyContent(content) {
      const str = String(content || "");
      if (!str || looksLikeHtml(str)) return str;
      if (!/&amp;(?:amp|lt|gt|nbsp);/.test(str)) return str;
      const decoded = str
        .replace(/&amp;nbsp;/g, " ")
        .replace(/&amp;lt;/g, "<")
        .replace(/&amp;gt;/g, ">")
        .replace(/&amp;amp;/g, "&");
      return "<div>" + escapeHtml(decoded) + "</div>";
    }

    const ALLOWED_RICH_TAGS = new Set(["H1", "H2", "H3", "UL", "LI", "B", "STRONG", "I", "EM", "BR", "DIV", "P"]);
    const DROPPED_RICH_TAGS = new Set(["STYLE", "SCRIPT", "NOSCRIPT", "TEMPLATE", "HEAD", "TITLE", "META", "LINK", "IFRAME", "OBJECT", "EMBED"]);

    // Safe HTML sanitizer for rich-text notes: rebuilds output from an allow-list, never trusts input markup.
    function sanitizeRichNoteHtml(rawContent) {
      if (!rawContent) return "";
      const str = String(rawContent);
      if (!looksLikeHtml(str)) {
        return escapeHtml(str).replace(/\r?\n/g, "<br>");
      }
      const parsed = new DOMParser().parseFromString(str, "text/html");

      function cleanNode(node) {
        if (node.nodeType === Node.TEXT_NODE) {
          const parentTag = node.parentNode && node.parentNode.tagName ? node.parentNode.tagName.toUpperCase() : "";
          if (!node.textContent.trim() && (parentTag === "UL" || parentTag === "OL")) return "";
          return escapeHtml(node.textContent.replace(/\u00a0/g, " ")).replace(/\r?\n/g, "<br>");
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return "";
        const tag = node.tagName.toUpperCase();
        if (DROPPED_RICH_TAGS.has(tag)) return "";
        const childrenHtml = Array.from(node.childNodes).map(cleanNode).join("");
        if (!ALLOWED_RICH_TAGS.has(tag)) return childrenHtml;
        if (tag === "BR") return "<br>";
        const normalizedTag = tag === "H1" || tag === "H3" ? "h2" : tag.toLowerCase();
        return `<${normalizedTag}>${childrenHtml}</${normalizedTag}>`;
      }

      return Array.from(parsed.body.childNodes).map(cleanNode).join("");
    }

    function htmlToPlainText(rawContent) {
      if (!rawContent) return "";
      const str = String(rawContent);
      if (!looksLikeHtml(str)) return str;
      const temp = document.createElement("div");
      temp.innerHTML = sanitizeRichNoteHtml(str);
      temp.querySelectorAll("li").forEach((li) => {
        li.textContent = `\u2022 ${li.textContent}\n`;
      });
      temp.querySelectorAll("h1, h2, h3, p, div, br").forEach((el) => {
        if (el.tagName === "BR") el.replaceWith("\n");
        else el.append("\n");
      });
      return temp.textContent.replace(/\n{3,}/g, "\n\n").trim();
    }

    function formatRelativeTime(ts) {
      if (!ts) return "Edited just now";
      const diffSec = Math.floor((Date.now() - ts) / 1000);
      if (diffSec < 60) return "Edited just now";
      const diffMin = Math.floor(diffSec / 60);
      if (diffMin < 60) return `Edited ${diffMin} min ago`;
      const diffHr = Math.floor(diffMin / 60);
      if (diffHr < 24) return `Edited ${diffHr} hr ago`;
      const diffDays = Math.floor(diffHr / 24);
      if (diffDays < 30) return `Edited ${diffDays}d ago`;
      return "Edited " + new Date(ts).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
    }

    const searchTextCache = new Map();
    function noteSearchText(note) {
      const contentLen = (note.content || "").length;
      const cached = searchTextCache.get(note.id);
      if (cached && cached.u === note.updatedAt && cached.t === note.title && cached.l === contentLen && cached.n === (note.items || []).length) {
        return cached.s;
      }
      const body =
        note.type === "checklist"
          ? (note.items || []).map((i) => i.text).join("\n")
          : htmlToPlainText(note.content || "");
      const text = `${note.title || ""}\n${body}`.toLowerCase();
      searchTextCache.set(note.id, { u: note.updatedAt, t: note.title, l: contentLen, n: (note.items || []).length, s: text });
      return text;
    }

    // ============================================================================
    // 8. VAULT PAYLOAD, TOMBSTONES AND 3-WAY MERGE
    // ============================================================================
    function normalizeTombstones(items) {
      const map = new Map();
      (Array.isArray(items) ? items : []).forEach((item) => {
        if (!item || typeof item.id !== "string" || !item.id) return;
        const cleanId = sanitizeId(item.id);
        if (!cleanId) return;
        const prior = map.get(cleanId);
        if (!prior || (item.deletedAt || 0) > (prior.deletedAt || 0)) {
          map.set(cleanId, { id: cleanId, deletedAt: Number(item.deletedAt) || Date.now() });
        }
      });
      return Array.from(map.values());
    }

    function pruneTombstones(items) {
      const cutoff = Date.now() - TOMBSTONE_TTL_MS;
      return items.filter((t) => (Number(t.deletedAt) || 0) >= cutoff);
    }

    function mergeTombstoneArrays(localItems, remoteItems) {
      return normalizeTombstones([...(remoteItems || []), ...(localItems || [])]);
    }

    function applyTombstones(notes, tombstones) {
      const ids = new Set(normalizeTombstones(tombstones).map((t) => t.id));
      const filtered = (notes || []).filter((note) => {
        const id = String(note.id || "");
        if (ids.has(id)) return false;
        const sep = id.indexOf("__conflict_");
        if (sep > 0 && ids.has(id.slice(0, sep))) return false;
        return true;
      });
      return filtered.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }

    async function fingerprintNote(note) {
      const stable = JSON.stringify({
        title: note.title || "",
        content: note.content || "",
        type: note.type || "text",
        items: (note.items || []).map((it) => ({ id: it.id, text: it.text, checked: !!it.checked })),
        isTrashed: !!note.isTrashed,
        isPinned: !!note.isPinned,
        trashedAt: note.trashedAt || null
      });
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stable));
      return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
    }

    async function fingerprintNotes(notes) {
      const result = {};
      for (const note of (Array.isArray(notes) ? notes : [])) {
        if (note && typeof note.id === "string") {
          const cleanId = sanitizeId(note.id);
          if (cleanId) result[cleanId] = await fingerprintNote(note);
        }
      }
      return result;
    }

    function makeConflictCopy(note, fp) {
      return {
        ...note,
        id: `${note.id}__conflict_${fp.slice(0, 16)}`,
        title: `${note.title || "Untitled"} (Conflict Copy)`,
        isPinned: false
      };
    }

    // 3-way merge. baseFps = fingerprints at last sync of this device (or null when unknown).
    // Rule: nothing is silently thrown away. When both sides changed a note, the other version is kept as a conflict copy.
    async function mergeConcurrentNotes(localNotes, remoteNotes, baseFps, tombstones) {
      const localMap = new Map((localNotes || []).filter((n) => n && n.id).map((n) => [sanitizeId(n.id), { ...n, id: sanitizeId(n.id) }]));
      const remoteMap = new Map((remoteNotes || []).filter((n) => n && n.id).map((n) => [sanitizeId(n.id), { ...n, id: sanitizeId(n.id) }]));
      const ids = new Set([...localMap.keys(), ...remoteMap.keys()]);
      const out = new Map();
      const put = (note) => { if (note && note.id && !out.has(note.id)) out.set(note.id, note); };

      for (const id of ids) {
        if (!id) continue;
        const localNote = localMap.get(id);
        const remoteNote = remoteMap.get(id);
        if (!localNote) { put(remoteNote); continue; }
        if (!remoteNote) { put(localNote); continue; }

        const [localFp, remoteFp] = await Promise.all([fingerprintNote(localNote), fingerprintNote(remoteNote)]);
        const lt = Number(localNote.updatedAt) || 0;
        const rt = Number(remoteNote.updatedAt) || 0;
        if (localFp === remoteFp) {
          put(lt >= rt ? localNote : remoteNote);
          continue;
        }

        const base = baseFps && baseFps[id];
        if (base) {
          const localChanged = localFp !== base;
          const remoteChanged = remoteFp !== base;
          if (localChanged && remoteChanged) {
            put(remoteNote);
            put(makeConflictCopy(localNote, localFp));
          } else if (localChanged) {
            put(localNote);
          } else {
            put(remoteNote);
          }
        } else if (lt > rt) {
          put(localNote);
          put(makeConflictCopy(remoteNote, remoteFp));
        } else {
          put(remoteNote);
          put(makeConflictCopy(localNote, localFp));
        }
      }
      return applyTombstones(Array.from(out.values()), tombstones);
    }

    function getBaseFingerprintsFromMeta(syncMeta) {
      if (!syncMeta || typeof syncMeta !== "object") return null;
      if (syncMeta.baseFingerprints && typeof syncMeta.baseFingerprints === "object") return syncMeta.baseFingerprints;
      if (Array.isArray(syncMeta.history)) {   // payloads written by older NotyPad builds
        const entry = syncMeta.history.find((e) => Number(e && e.revision) === Number(syncMeta.baseRevision));
        if (entry && entry.fingerprints && typeof entry.fingerprints === "object") return entry.fingerprints;
      }
      return null;
    }

    function buildVaultPayload(notes, tombstones, syncMeta) {
      return {
        notes: Array.isArray(notes) ? notes : [],
        tombstones: pruneTombstones(normalizeTombstones(tombstones)),
        syncMeta: syncMeta && typeof syncMeta === "object" ? syncMeta : { baseRevision: syncBaseRevision }
      };
    }

    function validateDecryptedVault(value) {
      if (!value || typeof value !== "object" || !Array.isArray(value.notes)) {
        throw new Error("Vault structure is invalid. Operation was stopped to protect your data.");
      }
      if (value.tombstones !== undefined && !Array.isArray(value.tombstones)) {
        throw new Error("Deletion metadata is invalid. Operation was stopped to protect your data.");
      }
      const normalizedNotes = [];
      const seenNoteIds = new Set();
      for (const note of value.notes) {
        if (!note || typeof note.id !== "string" || !sanitizeId(note.id)) {
          throw new Error("A note in the vault is invalid. Operation was stopped to protect your data.");
        }
        const cleanId = sanitizeId(note.id);
        if (seenNoteIds.has(cleanId)) {
          throw new Error("Duplicate note IDs were found in the vault. Operation stopped to avoid overwriting notes.");
        }
        seenNoteIds.add(cleanId);
        const seenItemIds = new Set();
        const cleanItems = Array.isArray(note.items)
          ? note.items
              .filter((it) => it && typeof it === "object")
              .map((it, idx) => {
                let itemId = sanitizeId(it.id) || `item_${idx}_${Date.now()}`;
                if (seenItemIds.has(itemId)) itemId = `${itemId}_${idx}`;
                seenItemIds.add(itemId);
                return { id: itemId, text: String(it.text || ""), checked: Boolean(it.checked) };
              })
          : [];
        const type = note.type === "checklist" ? "checklist" : "text";
        normalizedNotes.push({
          ...note,
          id: cleanId,
          title: String(note.title || "Untitled Note"),
          type,
          content: type === "text" ? repairLegacyContent(note.content) : String(note.content || ""),
          items: cleanItems,
          isPinned: Boolean(note.isPinned),
          isTrashed: Boolean(note.isTrashed),
          updatedAt: Number(note.updatedAt) || Date.now()
        });
      }
      const syncMeta = value.syncMeta && typeof value.syncMeta === "object" ? value.syncMeta : { baseRevision: 0 };
      return { notes: normalizedNotes, tombstones: normalizeTombstones(value.tombstones || []), syncMeta };
    }

    function makeKeyMismatchError() {
      const err = new Error("Vault key changed on another device.");
      err.code = "KEY_MISMATCH";
      return err;
    }

    function makeTooLargeError() {
      const err = new Error("Vault bahut bada ho gaya (cloud limit). Purane notes ya Trash saaf karo, ya backup export karke kuch notes hatao.");
      err.code = "VAULT_TOO_LARGE";
      return err;
    }

    async function decryptEnvelopeStrict(envelope, dek) {
      if (!envelope || envelope.format !== "NOTYPAD_V1" || !envelope.ciphertext || !envelope.iv || !envelope.mpWrap) {
        throw new Error("Vault envelope is incomplete or unsupported. Operation blocked.");
      }
      let decrypted;
      try {
        decrypted = await decryptVaultObject(dek, envelope.ciphertext, envelope.iv);
      } catch (_) {
        throw makeKeyMismatchError();
      }
      return validateDecryptedVault(decrypted);
    }

    async function loadStateFromPayload(payload, envelope, isPending) {
      notesList = payload.notes;
      deletedNoteTombstones = payload.tombstones;
      syncBaseRevision = Number(payload.syncMeta && payload.syncMeta.baseRevision) || Number(envelope && envelope.revision) || 0;
      if (isPending) {
        syncBaseFingerprints = getBaseFingerprintsFromMeta(payload.syncMeta);
      } else {
        syncBaseFingerprints = await fingerprintNotes(notesList);
      }
    }

    // ============================================================================
    // 9. SYNC ENGINE: LOCAL SAVE (instant) + CLOUD SYNC (debounced, 3-way merge, retries)
    // ============================================================================
    function queueTask(fn) {
      const task = persistQueue.then(fn);
      persistQueue = task.catch(() => {});
      return task;
    }

    async function fetchRemoteVaultDocument() {
      const ref = doc(db, VAULT_COLLECTION, VAULT_DOC_ID);
      const snap = await getDoc(ref);
      if (snap.exists()) {
        const data = snap.data();
        if (!data || data.format !== "NOTYPAD_V1" || !data.ciphertext || !data.iv || !data.mpWrap) {
          throw new Error("A vault document exists but its format is invalid. No data was overwritten.");
        }
        return data;
      }
      return null;
    }

    function maybeWarnVaultSize(ciphertextLength) {
      if (ciphertextLength < MAX_ENCRYPTED_CHARS * 0.85) return;
      if (Date.now() - lastVaultSizeWarning < 10 * 60 * 1000) return;
      lastVaultSizeWarning = Date.now();
      const pct = Math.min(100, Math.round((ciphertextLength / MAX_ENCRYPTED_CHARS) * 100));
      showToast(`Vault ${pct}% full hai. Purane notes ya Trash saaf karo, warna cloud sync band ho jayega.`, "warn", 8000);
    }

    // Writes the encrypted vault to IndexedDB immediately. Works offline. Marks it as "pending cloud sync".
    async function saveLocalNow() {
      if (!activeDEK) return;
      const localEnv = await idbGet("encrypted_vault_envelope");
      const syncMeta = { baseRevision: syncBaseRevision };
      if (syncBaseFingerprints) syncMeta.baseFingerprints = syncBaseFingerprints;
      const snapshot = JSON.parse(JSON.stringify(buildVaultPayload(notesList, deletedNoteTombstones, syncMeta)));
      const encrypted = await encryptVaultObject(activeDEK, snapshot);
      const mpWrap = (localEnv && localEnv.mpWrap) || (currentRemoteEnvelope && currentRemoteEnvelope.mpWrap);
      if (!mpWrap) throw new Error("Master Password key wrapper is missing; local vault was not replaced.");
      maybeWarnVaultSize(encrypted.ciphertext.length);
      const pendingEnvelope = {
        format: "NOTYPAD_V1",
        version: 1,
        revision: (Number(localEnv && localEnv.revision) || 0) + 1,
        updatedAt: Date.now(),
        mpWrapUpdatedAt: Number(localEnv && localEnv.mpWrapUpdatedAt) || Number(currentRemoteEnvelope && currentRemoteEnvelope.mpWrapUpdatedAt) || 0,
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        mpWrap
      };
      await idbSet("encrypted_vault_envelope", { ...pendingEnvelope, hasPendingSync: true });
    }

    // Call after EVERY change to notes. Local save is immediate, cloud sync is debounced.
    function scheduleLocalSaveRetry() {
      if (localSaveRetryTimer || !activeDEK || !localSaveDirty) return;
      const delay = Math.min(30000, 1000 * Math.pow(2, Math.min(localSaveRetryCount++, 5)));
      localSaveRetryTimer = setTimeout(async () => {
        localSaveRetryTimer = null;
        if (!activeDEK || !localSaveDirty) return;
        const version = localEditVersion;
        try {
          await queueTask(saveLocalNow);
          if (version === localEditVersion) {
            localSaveDirty = false;
            localSaveRetryCount = 0;
            updateStatusIndicator("Saved");
            scheduleCloudSync();
          } else {
            scheduleLocalSaveRetry();
          }
        } catch (err) {
          console.error("NotyPad local-save retry failed:", err && err.message);
          updateStatusIndicator("Sync Error");
          scheduleLocalSaveRetry();
        }
      }, delay);
    }

    async function persistVaultChanges() {
      if (!activeDEK) return false;
      editCounter++;
      const version = ++localEditVersion;
      localSaveDirty = true;
      updateStatusIndicator("Saving");
      try {
        await queueTask(saveLocalNow);
        if (version === localEditVersion) {
          localSaveDirty = false;
          localSaveRetryCount = 0;
          if (localSaveRetryTimer) clearTimeout(localSaveRetryTimer);
          localSaveRetryTimer = null;
        }
      } catch (err) {
        console.error("NotyPad local save failed:", err && err.message);
        updateStatusIndicator("Sync Error");
        showToast("Local save fail hua. App retry karega; band karne se pehle 'Saved on this device' status check karein.", "error", 9000);
        scheduleLocalSaveRetry();
        return false;
      }
      scheduleCloudSync();
      return true;
    }

    function scheduleCloudSync(delay = CLOUD_SYNC_DEBOUNCE_MS) {
      if (cloudSyncTimer) clearTimeout(cloudSyncTimer);
      cloudSyncTimer = null;
      if (!activeDEK) return;
      if (!navigator.onLine) {
        updateStatusIndicator("Offline");
        return;
      }
      cloudSyncTimer = setTimeout(() => {
        cloudSyncTimer = null;
        syncCloudNow();
      }, delay);
    }

    function clearSyncTimers() {
      if (cloudSyncTimer) clearTimeout(cloudSyncTimer);
      if (cloudSyncRetryTimer) clearTimeout(cloudSyncRetryTimer);
      cloudSyncTimer = null;
      cloudSyncRetryTimer = null;
    }

    function scheduleSyncRetry() {
      if (cloudSyncRetryTimer || !activeDEK) return;
      if (cloudSyncRetryCount >= MAX_SYNC_RETRIES) return;
      cloudSyncRetryCount++;
      const delay = Math.min(300000, 5000 * Math.pow(3, cloudSyncRetryCount - 1));
      cloudSyncRetryTimer = setTimeout(() => {
        cloudSyncRetryTimer = null;
        if (activeDEK && navigator.onLine) syncCloudNow();
      }, delay);
    }

    let syncErrorToastShown = false;
    function describeSyncError(err) {
      const code = (err && err.code) || "";
      if (code === "permission-denied") return "Cloud ne write reject kiya. Firestore rules aur login check karo.";
      if (code === "unauthenticated") return "Login session expire ho gaya. Logout karke dobara login karo.";
      if (code === "resource-exhausted") return "Firebase quota khatam ho gaya hai. Thodi der baad try hoga.";
      return "Cloud sync fail hua, dobara try hoga.";
    }

    function handleSyncError(err) {
      if (err && err.code === "KEY_MISMATCH") {
        updateStatusIndicator("Sync Error");
        openRekeyModal();
        return false;
      }
      console.error("NotyPad sync stopped safely:", err && (err.message || err.code));
      if (err && err.code === "VAULT_TOO_LARGE") {
        updateStatusIndicator("Sync Error");
        showToast(err.message, "error", 9000);
        return false;
      }
      if (!navigator.onLine) {
        updateStatusIndicator("Offline");
        return false;
      }
      updateStatusIndicator("Sync Error");
      if (!syncErrorToastShown) {
        syncErrorToastShown = true;
        showToast(describeSyncError(err), "warn", 6000);
      }
      scheduleSyncRetry();
      return false;
    }

    // After a successful cloud commit: remember it as the new sync base and refresh local state.
    async function adoptCommitted(committedEnvelope, committedPayload, startCounter) {
      const committedFps = await fingerprintNotes(committedPayload.notes);
      syncBaseRevision = Number(committedEnvelope.revision) || 0;
      syncBaseFingerprints = committedFps;
      currentRemoteEnvelope = committedEnvelope;

      if (editCounter === startCounter) {
        notesList = committedPayload.notes;
        deletedNoteTombstones = committedPayload.tombstones;
        await idbSet("encrypted_vault_envelope", { ...committedEnvelope, hasPendingSync: false });
        renderAllNotes();
        updateStatusIndicator(editCounter === startCounter ? "Synced" : "Saving");
        return;
      }

      // User kept editing while the transaction was running: keep newer local changes (3-way merge in memory).
      deletedNoteTombstones = mergeTombstoneArrays(deletedNoteTombstones, committedPayload.tombstones);
      for (let attempt = 0; attempt < 5; attempt++) {
        const counterBefore = editCounter;
        const merged = await mergeConcurrentNotes(notesList, committedPayload.notes, committedFps, deletedNoteTombstones);
        if (counterBefore === editCounter) {
          notesList = merged;
          break;
        }
      }
      renderAllNotes();
      updateStatusIndicator("Saving");
      scheduleCloudSync();
    }

    async function syncCloudTask() {
      if (!activeDEK || !navigator.onLine) return false;
      const session = sessionToken;
      const dek = activeDEK;
      const startCounter = editCounter;
      const localNotes = JSON.parse(JSON.stringify(notesList));
      const localTombstones = JSON.parse(JSON.stringify(deletedNoteTombstones));
      const baseFps = syncBaseFingerprints;

      updateStatusIndicator("Syncing");
      const localEnv = await idbGet("encrypted_vault_envelope");
      const localMpWrap = (localEnv && localEnv.mpWrap) || (currentRemoteEnvelope && currentRemoteEnvelope.mpWrap);
      const localMpWrapUpdatedAt = Number(localEnv && localEnv.mpWrapUpdatedAt) || 0;
      if (!localMpWrap) throw new Error("Master Password key wrapper is missing; upload blocked.");

      const ref = doc(db, VAULT_COLLECTION, VAULT_DOC_ID);
      let committedEnvelope = null;
      let committedPayload = null;

      await runTransaction(db, async (transaction) => {
        committedEnvelope = null;
        committedPayload = null;
        const snap = await transaction.get(ref);
        let remoteEnvelope = null;
        let remotePayload = { notes: [], tombstones: [], syncMeta: {} };
        if (snap.exists()) {
          remoteEnvelope = snap.data();
          remotePayload = await decryptEnvelopeStrict(remoteEnvelope, dek);
        }
        const tombstones = mergeTombstoneArrays(localTombstones, remotePayload.tombstones);
        const mergedNotes = await mergeConcurrentNotes(localNotes, remotePayload.notes, baseFps, tombstones);
        const nextRevision = (Number(remoteEnvelope && remoteEnvelope.revision) || 0) + 1;
        const payload = buildVaultPayload(mergedNotes, tombstones, { baseRevision: nextRevision });
        const encrypted = await encryptVaultObject(dek, payload);
        if (encrypted.ciphertext.length > MAX_ENCRYPTED_CHARS) throw makeTooLargeError();
        const remoteWrapTs = Number(remoteEnvelope && remoteEnvelope.mpWrapUpdatedAt) || 0;
        const useLocalWrap = localMpWrapUpdatedAt > remoteWrapTs;
        const nextEnvelope = {
          format: "NOTYPAD_V1",
          version: 1,
          revision: nextRevision,
          updatedAt: Date.now(),
          ciphertext: encrypted.ciphertext,
          iv: encrypted.iv,
          mpWrap: useLocalWrap ? localMpWrap : ((remoteEnvelope && remoteEnvelope.mpWrap) || localMpWrap),
          mpWrapUpdatedAt: Math.max(localMpWrapUpdatedAt, remoteWrapTs)
        };
        transaction.set(ref, nextEnvelope);
        committedEnvelope = nextEnvelope;
        committedPayload = payload;
      });

      if (session !== sessionToken || !activeDEK) return false;   // logged out or locked while syncing
      await adoptCommitted(committedEnvelope, committedPayload, startCounter);
      cloudSyncRetryCount = 0;
      syncErrorToastShown = false;
      return true;
    }

    function syncCloudNow() {
      return queueTask(syncCloudTask).catch(handleSyncError);
    }

    function flushCloudSync() {
      if (cloudSyncTimer) {
        clearTimeout(cloudSyncTimer);
        cloudSyncTimer = null;
      }
      return syncCloudNow();
    }

    async function syncIfPending() {
      if (!activeDEK || !navigator.onLine) return;
      try {
        const localEnv = await idbGet("encrypted_vault_envelope");
        if (localEnv && localEnv.hasPendingSync) {
          cloudSyncRetryCount = 0;
          await syncCloudNow();
        } else {
          updateStatusIndicator("Saved");
        }
      } catch (_) {}
    }

    // Pull newer changes made on another device (focus, visibility, timer).
    function isNoteModalOpen() {
      const m = $("note-modal");
      return !!m && !m.classList.contains("hidden");
    }

    function pullRemoteChanges() {
      if (!activeDEK || !navigator.onLine) return Promise.resolve(false);
      return queueTask(async () => {
        if (!activeDEK || isNoteModalOpen()) return false;
        const session = sessionToken;
        const remoteEnv = await fetchRemoteVaultDocument();
        if (!remoteEnv || session !== sessionToken || !activeDEK) return false;
        const knownRevision = Number(currentRemoteEnvelope && currentRemoteEnvelope.revision) || 0;
        if ((Number(remoteEnv.revision) || 0) <= knownRevision) return false;
        const localEnv = await idbGet("encrypted_vault_envelope");
        if ((localEnv && localEnv.hasPendingSync) || cloudSyncTimer) {
          return syncCloudTask();      // there are local changes: merge both sides
        }
        const startCounter = editCounter;
        const payload = await decryptEnvelopeStrict(remoteEnv, activeDEK);
        if (startCounter !== editCounter || session !== sessionToken || !activeDEK) return false;
        notesList = payload.notes;
        deletedNoteTombstones = payload.tombstones;
        syncBaseRevision = Number(remoteEnv.revision) || 0;
        syncBaseFingerprints = await fingerprintNotes(notesList);
        currentRemoteEnvelope = remoteEnv;
        await idbSet("encrypted_vault_envelope", { ...remoteEnv, hasPendingSync: false });
        renderAllNotes();
        updateStatusIndicator("Synced");
        return true;
      }).catch((err) => {
        if (err && err.code === "KEY_MISMATCH") return handleSyncError(err);
        return false;
      });
    }

    // Runs right after the vault is unlocked: reconcile local copy with the cloud copy.
    async function syncOnUnlock(localEnvelope) {
      if (!activeDEK) return;
      if (!navigator.onLine) {
        updateStatusIndicator("Offline");
        return;
      }
      try {
        updateStatusIndicator("Syncing");
        const remoteEnv = await fetchRemoteVaultDocument();
        if (!remoteEnv) {
          await flushCloudSync();     // cloud copy missing: upload ours
          return;
        }
        currentRemoteEnvelope = remoteEnv;
        if (localEnvelope && localEnvelope.hasPendingSync) {
          await flushCloudSync();
          return;
        }
        const localRev = Number(localEnvelope && localEnvelope.revision) || 0;
        const remoteRev = Number(remoteEnv.revision) || 0;
        if (remoteRev > localRev) {
          const session = sessionToken;
          const remotePayload = await decryptEnvelopeStrict(remoteEnv, activeDEK);
          if (session !== sessionToken || !activeDEK) return;
          notesList = remotePayload.notes;
          deletedNoteTombstones = remotePayload.tombstones;
          syncBaseRevision = remoteRev;
          syncBaseFingerprints = await fingerprintNotes(notesList);
          await idbSet("encrypted_vault_envelope", { ...remoteEnv, hasPendingSync: false });
          renderAllNotes();
          updateStatusIndicator("Synced");
        } else if (remoteRev === localRev) {
          updateStatusIndicator("Synced");
        } else {
          await flushCloudSync();
        }
      } catch (err) {
        handleSyncError(err);
      }
    }

    window.addEventListener("online", () => {
      if (!activeDEK) return;
      cloudSyncRetryCount = 0;
      if (localSaveDirty) scheduleLocalSaveRetry();
      syncIfPending();
      pullRemoteChanges();
    });

    window.addEventListener("offline", () => {
      updateStatusIndicator("Offline");
    });

    window.addEventListener("pagehide", () => {
      if (activeDEK && localSaveDirty) {
        // Best effort only: browsers are allowed to terminate the page before async work completes.
        queueTask(saveLocalNow).catch(() => {});
      }
    });

    // ============================================================================
    // 10. SCREEN NAVIGATION & AUTHENTICATION FLOW
    // ============================================================================
    function clearVaultDOM() {
      ["pinned-notes-grid", "other-notes-grid", "trash-notes-grid", "modal-note-editor", "modal-checklist-items"].forEach((id) => {
        const el = $(id);
        if (el) el.innerHTML = "";
      });
      const titleInp = $("modal-note-title");
      if (titleInp) titleInp.value = "";
      const newChecklistInp = $("modal-new-item-input");
      if (newChecklistInp) newChecklistInp.value = "";
      searchTextCache.clear();
    }

    function showOnlyScreen(screenId) {
      ["auth-screen", "setup-screen", "pin-unlock-screen", "vault-app"].forEach((id) => {
        const el = $(id);
        if (el) {
          if (id === screenId) el.classList.remove("hidden");
          else el.classList.add("hidden");
        }
      });
    }

    function closeAllModals() {
      ["note-modal", "settings-modal", "delete-confirm-modal", "rekey-modal"].forEach((id) => {
        const el = $(id);
        if (el) el.classList.add("hidden");
      });
      rekeyOpen = false;
      if (modalAutosaveTimer) clearTimeout(modalAutosaveTimer);
      if (modalErrorTimer) clearTimeout(modalErrorTimer);
      pendingDeleteId = null;
      isEmptyingTrash = false;
      releaseModalState();
    }

    function resetSessionState() {
      sessionToken++;
      stopSessionTimers();
      clearSyncTimers();
      activeDEK = null;
      notesList = [];
      deletedNoteTombstones = [];
      syncBaseRevision = 0;
      syncBaseFingerprints = null;
      editingNoteId = null;
      modalOriginalNoteSnapshot = null;
      modalChecklistItems = [];
      enteredPin = "";
      cloudSyncRetryCount = 0;
      syncErrorToastShown = false;
      if (localSaveRetryTimer) clearTimeout(localSaveRetryTimer);
      localSaveRetryTimer = null;
      localSaveDirty = false;
      localSaveRetryCount = 0;
      clearVaultDOM();
      closeAllModals();
    }

    function showLoginError(message) {
      const box = $("login-error-box");
      if (!box) return;
      box.textContent = message;
      box.classList.remove("hidden");
    }

    function friendlyAuthError(err) {
      const code = (err && err.code) || "";
      if (code === "auth/unauthorized-domain") return "Ye website Firebase ke Authorized domains me add nahi hai.";
      if (code === "auth/network-request-failed") return "Internet connection check karo aur dobara try karo.";
      if (code === "auth/popup-blocked") return "Browser ne login popup block kiya. Popups allow karo.";
      if (code === "auth/too-many-requests") return "Bahut zyada attempts. Thodi der baad try karo.";
      return (err && err.message) || "Google Sign-In fail ho gaya.";
    }

    let authSettled = false;
    function settleAuthUi(showLogin) {
      const authLoading = $("auth-loading");
      const loginContainer = $("google-login-container");
      if (authLoading) authLoading.classList.add("hidden");
      if (loginContainer && showLogin) loginContainer.classList.remove("hidden");
    }
    setTimeout(() => {
      if (!authSettled) settleAuthUi(true);
    }, 6000);

    onAuthStateChanged(auth, async (user) => {
      authSettled = true;
      const deniedBox = $("access-denied-box");

      if (!user) {
        currentUser = null;
        currentRemoteEnvelope = null;
        resetSessionState();
        settleAuthUi(true);
        showOnlyScreen("auth-screen");
        return;
      }

      const emailLower = (user.email || "").toLowerCase().trim();
      const isAuthorizedEmail = emailLower === AUTHORIZED_EMAIL.toLowerCase();
      if (!isAuthorizedEmail || user.emailVerified !== true) {
        try { await signOut(auth); } catch (_) {}
        settleAuthUi(true);
        if (deniedBox) deniedBox.classList.remove("hidden");
        showOnlyScreen("auth-screen");
        return;
      }

      if (currentUser && currentUser.uid === user.uid && activeDEK) return;   // already unlocked, nothing to redo

      currentUser = user;
      if (deniedBox) deniedBox.classList.add("hidden");
      const loginErr = $("login-error-box");
      if (loginErr) loginErr.classList.add("hidden");
      $("setup-user-email").textContent = user.email;
      $("settings-user-email").textContent = user.email;
      settleAuthUi(false);

      try {
        await evaluateDeviceUnlockFlow();
      } catch (err) {
        prepareSetupScreen({ blockedMessage: "Vault load karte waqt error aaya: " + ((err && err.message) || "unknown") });
      }
    });

    getRedirectResult(auth).catch((err) => {
      showLoginError(friendlyAuthError(err));
    });

    window.handleGoogleSignIn = async function () {
      const deniedBox = $("access-denied-box");
      const loginErr = $("login-error-box");
      const btn = $("google-login-btn");
      if (deniedBox) deniedBox.classList.add("hidden");
      if (loginErr) loginErr.classList.add("hidden");
      if (btn) btn.disabled = true;
      try {
        await signInWithPopup(auth, googleProvider);
      } catch (firstErr) {
        let err = firstErr;
        const code = (err && err.code) || "";
        if (code === "auth/popup-blocked" || code === "auth/operation-not-supported-in-this-environment") {
          try {
            await signInWithRedirect(auth, googleProvider);
            return;
          } catch (redirectErr) {
            err = redirectErr;
          }
        }
        const finalCode = (err && err.code) || "";
        if (finalCode === "auth/popup-closed-by-user" || finalCode === "auth/cancelled-popup-request") {
          showLoginError("Sign-in cancel ho gaya. Dobara try karo.");
        } else {
          showLoginError(friendlyAuthError(err));
        }
      } finally {
        if (btn) btn.disabled = false;
      }
    };

    // ============================================================================
    // 11. DEVICE UNLOCK ROUTING + MASTER PASSWORD & PIN SETUP
    // ============================================================================
    function getPinFromGroup(groupName) {
      const inputs = document.querySelectorAll(`input[data-pin-group="${groupName}"]`);
      let pin = "";
      inputs.forEach((inp) => { pin += (inp.value || "").trim(); });
      return pin;
    }

    function clearPinGroupInputs(groupName) {
      document.querySelectorAll(`input[data-pin-group="${groupName}"]`).forEach((inp) => { inp.value = ""; });
    }

    function showSetupError(message) {
      const errBox = $("setup-error-box");
      errBox.textContent = message;
      errBox.classList.remove("hidden");
    }

    function prepareSetupScreen({ isNewVault = false, blockedMessage = "" } = {}) {
      const confirmWrap = $("setup-mp-confirm-wrap");
      const mpLabel = $("setup-mp-label");
      const cardTitle = $("setup-card-title");
      const submitBtn = $("setup-submit-btn");
      const retryBtn = $("setup-retry-btn");
      const errBox = $("setup-error-box");

      clearPinGroupInputs("setup-create");
      clearPinGroupInputs("setup-confirm");
      $("setup-mp-input").value = "";
      $("setup-mp-confirm-input").value = "";
      errBox.classList.add("hidden");
      submitBtn.disabled = false;
      retryBtn.classList.add("hidden");

      if (blockedMessage) {
        cardTitle.textContent = "Vault load nahi hua";
        mpLabel.textContent = "ENTER MASTER PASSWORD";
        confirmWrap.classList.add("hidden");
        submitBtn.disabled = true;
        retryBtn.classList.remove("hidden");
        showSetupError(blockedMessage);
      } else if (isNewVault) {
        cardTitle.textContent = "Create Master Password";
        mpLabel.textContent = `CREATE MASTER PASSWORD (MIN ${MIN_NEW_PASSWORD_LENGTH} CHARS)`;
        confirmWrap.classList.remove("hidden");
      } else {
        cardTitle.textContent = "Master Password Required";
        mpLabel.textContent = "ENTER MASTER PASSWORD";
        confirmWrap.classList.add("hidden");
      }
      showOnlyScreen("setup-screen");
    }

    window.retryVaultLoad = async function () {
      try {
        await evaluateDeviceUnlockFlow();
      } catch (err) {
        prepareSetupScreen({ blockedMessage: "Dobara try fail hua: " + ((err && err.message) || "unknown") });
      }
    };

    async function evaluateDeviceUnlockFlow() {
      updateStatusIndicator("Loading");
      vaultCreationAllowed = false;
      let localPinWrap;
      let localCachedEnvelope;
      try {
        localPinWrap = await idbGet("device_pin_wrap");
        localCachedEnvelope = await idbGet("encrypted_vault_envelope");
      } catch (_) {
        prepareSetupScreen({ blockedMessage: "Browser storage (IndexedDB) kaam nahi kar raha. Private/Incognito mode band karke dobara try karo." });
        return;
      }

      let remoteFetchOk = false;
      let remoteFetchError = null;
      if (navigator.onLine) {
        try {
          const remoteEnv = await fetchRemoteVaultDocument();
          remoteFetchOk = true;
          currentRemoteEnvelope = remoteEnv;
          if (remoteEnv && (!localCachedEnvelope || (!localCachedEnvelope.hasPendingSync && (remoteEnv.revision || 0) >= (localCachedEnvelope.revision || 0)))) {
            try { await idbSet("encrypted_vault_envelope", { ...remoteEnv, hasPendingSync: false }); } catch (_) {}
            localCachedEnvelope = { ...remoteEnv, hasPendingSync: false };
          }
        } catch (err) {
          remoteFetchError = err;
        }
      }

      const activeEnvelope = localCachedEnvelope && localCachedEnvelope.hasPendingSync
        ? localCachedEnvelope
        : (currentRemoteEnvelope || localCachedEnvelope);

      if (localPinWrap && activeEnvelope) {
        enteredPin = "";
        renderPinUnlockSlots();
        $("pin-error-msg").classList.add("hidden");
        showOnlyScreen("pin-unlock-screen");
        return;
      }

      if (!activeEnvelope) {
        // This would be a brand-new vault. Only allowed when the cloud was reachable and positively has no vault.
        if (!navigator.onLine) {
          prepareSetupScreen({ blockedMessage: "Pehli baar setup ke liye internet chahiye. Internet on karke Retry dabao." });
          return;
        }
        if (!remoteFetchOk) {
          const reason = remoteFetchError && remoteFetchError.message ? ` (${remoteFetchError.message})` : "";
          prepareSetupScreen({ blockedMessage: "Cloud se vault load nahi ho paya" + reason + ". Retry karo." });
          return;
        }
        vaultCreationAllowed = true;
        prepareSetupScreen({ isNewVault: true });
        return;
      }

      prepareSetupScreen({ isNewVault: false });
    }

    function buildUnlockCandidates(cachedEnvelope) {
      const list = [];
      if (cachedEnvelope && cachedEnvelope.hasPendingSync) list.push({ env: cachedEnvelope, pending: true });
      if (currentRemoteEnvelope) list.push({ env: currentRemoteEnvelope, pending: false });
      if (cachedEnvelope && !cachedEnvelope.hasPendingSync && !currentRemoteEnvelope) list.push({ env: cachedEnvelope, pending: false });
      return list;
    }

    window.handleMasterPasswordAndPinSetup = async function () {
      if (isUnlocking) return;
      $("setup-error-box").classList.add("hidden");

      const mp = $("setup-mp-input").value;
      const mpConfirm = $("setup-mp-confirm-input").value;
      const pinCreate = getPinFromGroup("setup-create");
      const pinConfirm = getPinFromGroup("setup-confirm");

      let cachedEnvelope;
      try {
        cachedEnvelope = await idbGet("encrypted_vault_envelope");
      } catch (_) {
        showSetupError("Browser storage (IndexedDB) kaam nahi kar raha.");
        return;
      }
      const candidates = buildUnlockCandidates(cachedEnvelope);
      const isNewVault = candidates.length === 0;

      if (isNewVault && !vaultCreationAllowed) {
        showSetupError("Cloud vault ka status confirm nahi hua. Retry dabao.");
        return;
      }
      if (isNewVault) {
        const pwError = validateNewPassword(mp);
        if (pwError) { showSetupError(pwError); return; }
        if (mp !== mpConfirm) { showSetupError("Master Password and confirmation do not match."); return; }
      } else if (!mp) {
        showSetupError("Please enter your Master Password.");
        return;
      }
      if (!/^\d{4}$/.test(pinCreate)) { showSetupError("Please enter a valid 4-digit numeric Device PIN."); return; }
      if (pinCreate !== pinConfirm) { showSetupError("4-digit PIN and confirmation PIN do not match."); return; }

      const submitBtn = $("setup-submit-btn");
      const submitText = $("setup-submit-text");
      isUnlocking = true;
      submitBtn.disabled = true;
      submitText.textContent = "Encrypting & Configuring Vault...";
      let unlockedEnvelope = null;

      try {
        if (isNewVault) {
          const newDEK = await generateNewDEK();
          const mpWrap = await wrapDEKWithSecret(newDEK, mp, PBKDF2_MP_ITERATIONS);
          const pinWrap = await wrapDEKWithSecret(newDEK, pinCreate, PBKDF2_PIN_ITERATIONS);
          const encryptedPayload = await encryptVaultObject(newDEK, buildVaultPayload([], [], { baseRevision: 1 }));
          const now = Date.now();
          const envelope = {
            format: "NOTYPAD_V1",
            version: 1,
            revision: 1,
            updatedAt: now,
            mpWrapUpdatedAt: now,
            ciphertext: encryptedPayload.ciphertext,
            iv: encryptedPayload.iv,
            mpWrap
          };

          const vaultRef = doc(db, VAULT_COLLECTION, VAULT_DOC_ID);
          await runTransaction(db, async (transaction) => {
            const existing = await transaction.get(vaultRef);
            if (existing.exists()) throw new Error("A vault already exists in Firebase. Setup stopped to prevent overwriting it. Please reload and unlock the existing vault.");
            transaction.set(vaultRef, envelope);
          });

          await idbSet("encrypted_vault_envelope", { ...envelope, hasPendingSync: false });
          await idbSet("device_pin_wrap", { ...pinWrap, failedAttempts: 0 });
          activeDEK = await toNonExtractable(newDEK);
          notesList = [];
          deletedNoteTombstones = [];
          syncBaseRevision = 1;
          syncBaseFingerprints = {};
          currentRemoteEnvelope = envelope;
          vaultCreationAllowed = false;
          updateStatusIndicator("Synced");
        } else {
          let unlocked = null;
          for (const cand of candidates) {
            try {
              const dek = await unwrapDEKWithSecret(cand.env.mpWrap, mp);
              unlocked = { cand, dek };
              break;
            } catch (_) {}
          }
          if (!unlocked) throw new Error("Incorrect Master Password. Could not decrypt your vault.");
          if (candidates[0].pending && unlocked.cand !== candidates[0]) {
            throw new Error("Is device par unsynced changes purane Master Password se locked hain. Pehle purana Master Password daalo (changes sync ho jayenge). Purana yaad nahi hai to browser data clear karke naye sire se unlock karo, magar unsynced changes chali jayengi.");
          }

          const env = unlocked.cand.env;
          const decrypted = await decryptVaultObject(unlocked.dek, env.ciphertext, env.iv);
          const validated = validateDecryptedVault(decrypted);
          const pinWrap = await wrapDEKWithSecret(unlocked.dek, pinCreate, PBKDF2_PIN_ITERATIONS);
          await idbSet("device_pin_wrap", { ...pinWrap, failedAttempts: 0 });
          await idbSet("encrypted_vault_envelope", { ...env, hasPendingSync: Boolean(unlocked.cand.pending) });
          activeDEK = await toNonExtractable(unlocked.dek);
          await loadStateFromPayload(validated, env, Boolean(unlocked.cand.pending));
          unlockedEnvelope = { ...env, hasPendingSync: Boolean(unlocked.cand.pending) };
          updateStatusIndicator(navigator.onLine ? "Saved" : "Offline");
        }

        $("setup-mp-input").value = "";
        $("setup-mp-confirm-input").value = "";
        clearPinGroupInputs("setup-create");
        clearPinGroupInputs("setup-confirm");
        openUnlockedVaultUI();
        if (unlockedEnvelope) syncOnUnlock(unlockedEnvelope);
      } catch (err) {
        showSetupError(err.message || "Failed to setup vault.");
      } finally {
        isUnlocking = false;
        submitBtn.disabled = false;
        submitText.textContent = "Decrypt & Setup Device PIN";
      }
    };

    // ============================================================================
    // 12. RETURNING 4-DIGIT PIN UNLOCK & ATTEMPT LIMITING
    // ============================================================================
    function renderPinUnlockSlots() {
      for (let i = 0; i < 4; i++) {
        const slot = $(`pin-slot-${i}`);
        if (!slot) continue;
        if (i < enteredPin.length) {
          slot.className = "w-14 h-16 rounded-2xl bg-slate-100 dark:bg-[#0E1016] border border-brand/50 flex items-center justify-center transition-all";
          slot.innerHTML = `<span class="w-3.5 h-3.5 rounded-full bg-indigo-300 pin-dot-glow"></span>`;
        } else if (i === enteredPin.length) {
          slot.className = "w-14 h-16 rounded-2xl bg-slate-100 dark:bg-[#0E1016] border-2 border-brand flex items-center justify-center transition-all";
          slot.innerHTML = `<span class="w-0.5 h-6 bg-indigo-400 animate-pulse"></span>`;
        } else {
          slot.className = "w-14 h-16 rounded-2xl bg-slate-100 dark:bg-[#0E1016] border border-slate-300 dark:border-white/10 flex items-center justify-center transition-all";
          slot.innerHTML = `<span class="w-2 h-2 rounded-full bg-slate-300 dark:bg-white/10"></span>`;
        }
      }
    }

    function showPinError(message) {
      const errEl = $("pin-error-msg");
      errEl.textContent = message;
      errEl.classList.remove("hidden");
    }

    window.pressPinDigit = function (digit) {
      if (isUnlocking) return;
      if (enteredPin.length < 4) {
        enteredPin += digit;
        renderPinUnlockSlots();
        if (enteredPin.length === 4) {
          setTimeout(() => window.submitPinUnlock(), 120);
        }
      }
    };

    window.backspacePinDigit = function () {
      if (isUnlocking) return;
      if (enteredPin.length > 0) {
        enteredPin = enteredPin.slice(0, -1);
        renderPinUnlockSlots();
      }
    };

    window.clearPinDigits = function () {
      if (isUnlocking) return;
      enteredPin = "";
      renderPinUnlockSlots();
    };

    window.addEventListener("keydown", (e) => {
      const pinScreen = $("pin-unlock-screen");
      if (!pinScreen || pinScreen.classList.contains("hidden")) return;
      if (e.key >= "0" && e.key <= "9" && e.key.length === 1) {
        e.preventDefault();
        window.pressPinDigit(e.key);
      } else if (e.key === "Backspace") {
        e.preventDefault();
        window.backspacePinDigit();
      } else if (e.key === "Enter" && enteredPin.length === 4) {
        e.preventDefault();
        window.submitPinUnlock();
      }
    });

    async function handleWrongPin(localPinWrap) {
      const attempts = (localPinWrap.failedAttempts || 0) + 1;
      enteredPin = "";
      renderPinUnlockSlots();
      if (attempts >= 5) {
        try { await idbDelete("device_pin_wrap"); } catch (_) {}
        await window.switchToMasterPasswordReset("5 wrong PIN attempts. Local PIN was reset on this browser; unlock with your Master Password.");
      } else {
        try { await idbSet("device_pin_wrap", { ...localPinWrap, failedAttempts: attempts }); } catch (_) {}
        showPinError(`Incorrect PIN (${attempts}/5 attempts).`);
      }
    }

    window.submitPinUnlock = async function () {
      if (isUnlocking) return;
      if (enteredPin.length !== 4) {
        showPinError("Please enter your 4-digit PIN.");
        return;
      }
      isUnlocking = true;
      const unlockBtn = $("unlock-vault-btn");
      if (unlockBtn) unlockBtn.disabled = true;
      const pin = enteredPin;

      try {
        let localPinWrap;
        let localEnvelope;
        try {
          localPinWrap = await idbGet("device_pin_wrap");
          localEnvelope = await idbGet("encrypted_vault_envelope");
        } catch (_) {
          showPinError("Browser storage error. Page reload karke dobara try karo.");
          return;
        }
        if (!localPinWrap || !localEnvelope) {
          await window.switchToMasterPasswordReset();
          return;
        }

        let dek;
        try {
          dek = await unwrapDEKWithSecret(localPinWrap, pin);
        } catch (_) {
          await handleWrongPin(localPinWrap);
          return;
        }

        let validated;
        try {
          validated = validateDecryptedVault(await decryptVaultObject(dek, localEnvelope.ciphertext, localEnvelope.iv));
        } catch (_) {
          enteredPin = "";
          renderPinUnlockSlots();
          showPinError("PIN sahi hai lekin vault decrypt nahi hua. 'Forgot PIN' se Master Password use karo.");
          return;
        }

        try {
          const upgraded = (localPinWrap.iterations || 0) < PBKDF2_PIN_ITERATIONS
            ? await wrapDEKWithSecret(dek, pin, PBKDF2_PIN_ITERATIONS)
            : localPinWrap;
          await idbSet("device_pin_wrap", { ...upgraded, failedAttempts: 0 });
        } catch (_) {}

        activeDEK = await toNonExtractable(dek);
        await loadStateFromPayload(validated, localEnvelope, Boolean(localEnvelope.hasPendingSync));
        enteredPin = "";
        $("pin-error-msg").classList.add("hidden");
        openUnlockedVaultUI();
        syncOnUnlock(localEnvelope);
      } finally {
        isUnlocking = false;
        if (unlockBtn) unlockBtn.disabled = false;
      }
    };

    window.switchToMasterPasswordReset = async function (customMessage) {
      try { await idbDelete("device_pin_wrap"); } catch (_) {}
      await evaluateDeviceUnlockFlow();
      if (customMessage) showSetupError(customMessage);
    };

    function openUnlockedVaultUI() {
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      showOnlyScreen("vault-app");
      const select = $("autolock-select");
      if (select) select.value = String(autoLockMinutes);
      renderAllNotes();
      startSessionTimers();
    }

    // ============================================================================
    // 13. MASTER PASSWORD CHANGED ON ANOTHER DEVICE (REKEY), LOCK, LOGOUT, IDLE TIMERS
    // ============================================================================
    function openRekeyModal() {
      if (rekeyOpen || !activeDEK) return;
      rekeyOpen = true;
      $("rekey-error").classList.add("hidden");
      $("rekey-mp-input").value = "";
      clearPinGroupInputs("rekey-create");
      clearPinGroupInputs("rekey-confirm");
      $("rekey-modal").classList.remove("hidden");
      setTimeout(() => { const i = $("rekey-mp-input"); if (i) i.focus(); }, 50);
    }

    window.handleRekeyUnlock = async function () {
      const errBox = $("rekey-error");
      errBox.classList.add("hidden");
      const fail = (msg) => { errBox.textContent = msg; errBox.classList.remove("hidden"); };
      const mp = $("rekey-mp-input").value;
      const pinCreate = getPinFromGroup("rekey-create");
      const pinConfirm = getPinFromGroup("rekey-confirm");
      if (!mp) return fail("Naya Master Password daalo.");
      if (!/^\d{4}$/.test(pinCreate)) return fail("Valid 4-digit PIN daalo.");
      if (pinCreate !== pinConfirm) return fail("PIN aur confirm PIN match nahi hue.");
      if (!navigator.onLine) return fail("Internet chahiye.");
      if (isUnlocking) return;

      isUnlocking = true;
      const btn = $("rekey-submit-btn");
      btn.disabled = true;
      btn.textContent = "Merging...";
      try {
        const remoteEnv = await fetchRemoteVaultDocument();
        if (!remoteEnv) throw new Error("Cloud vault nahi mila.");
        let newDEK;
        try {
          newDEK = await unwrapDEKWithSecret(remoteEnv.mpWrap, mp);
        } catch (_) {
          throw new Error("Incorrect Master Password.");
        }
        const remotePayload = validateDecryptedVault(await decryptVaultObject(newDEK, remoteEnv.ciphertext, remoteEnv.iv));
        const pinWrap = await wrapDEKWithSecret(newDEK, pinCreate, PBKDF2_PIN_ITERATIONS);

        await queueTask(async () => {
          const tombstones = mergeTombstoneArrays(deletedNoteTombstones, remotePayload.tombstones);
          const merged = await mergeConcurrentNotes(notesList, remotePayload.notes, syncBaseFingerprints, tombstones);
          await idbSet("device_pin_wrap", { ...pinWrap, failedAttempts: 0 });
          await idbSet("encrypted_vault_envelope", { ...remoteEnv, hasPendingSync: false });
          activeDEK = await toNonExtractable(newDEK);
          currentRemoteEnvelope = remoteEnv;
          notesList = merged;
          deletedNoteTombstones = tombstones;
          syncBaseRevision = Number(remoteEnv.revision) || 0;
          syncBaseFingerprints = await fingerprintNotes(remotePayload.notes);
          editCounter++;
          await saveLocalNow();
        });

        rekeyOpen = false;
        $("rekey-modal").classList.add("hidden");
        renderAllNotes();
        showToast("Merge ho gaya. Naye Master Password se vault unlock hai.", "info", 5000);
        await flushCloudSync();
      } catch (err) {
        fail((err && err.message) || "Rekey fail hua.");
      } finally {
        isUnlocking = false;
        btn.disabled = false;
        btn.textContent = "Unlock & Merge";
      }
    };

    let autoLockMinutes = (() => {
      const stored = safeStorageGet("notypad_autolock");
      const n = stored === null ? 5 : Number(stored);
      return [0, 1, 5, 15, 60].includes(n) ? n : 5;
    })();
    let lastActivityTs = Date.now();
    let hiddenAtTs = 0;
    let idleIntervalId = null;
    let pullIntervalId = null;

    window.handleAutoLockChange = function (value) {
      const n = Number(value);
      if (![0, 1, 5, 15, 60].includes(n)) return;
      autoLockMinutes = n;
      safeStorageSet("notypad_autolock", String(n));
    };

    function noteUserActivity() {
      lastActivityTs = Date.now();
    }
    ["pointerdown", "keydown", "touchstart", "wheel", "scroll", "input"].forEach((evt) => {
      window.addEventListener(evt, noteUserActivity, { passive: true, capture: true });
    });

    function startSessionTimers() {
      stopSessionTimers();
      lastActivityTs = Date.now();
      idleIntervalId = setInterval(() => {
        if (!activeDEK || !autoLockMinutes) return;
        if (Date.now() - lastActivityTs > autoLockMinutes * 60000) lockVault();
      }, 15000);
      pullIntervalId = setInterval(() => {
        if (!document.hidden) pullRemoteChanges();
      }, PULL_INTERVAL_MS);
    }

    function stopSessionTimers() {
      if (idleIntervalId) clearInterval(idleIntervalId);
      if (pullIntervalId) clearInterval(pullIntervalId);
      idleIntervalId = null;
      pullIntervalId = null;
    }

    document.addEventListener("visibilitychange", () => {
      if (!activeDEK) return;
      if (document.hidden) {
        hiddenAtTs = Date.now();
        if (localSaveDirty) {
          const version = localEditVersion;
          queueTask(saveLocalNow).then(() => {
            if (version === localEditVersion) localSaveDirty = false;
          }).catch(() => scheduleLocalSaveRetry());
        }
        if (cloudSyncTimer) flushCloudSync();
      } else {
        const hiddenFor = hiddenAtTs ? Date.now() - hiddenAtTs : 0;
        hiddenAtTs = 0;
        if (autoLockMinutes && hiddenFor > autoLockMinutes * 60000) {
          lockVault();
        } else {
          lastActivityTs = Date.now();
          pullRemoteChanges();
        }
      }
    });

    async function lockVault() {
      if (!activeDEK || lockInProgress) return;
      lockInProgress = true;
      try {
        if (isNoteModalOpen()) await window.handleModalCrossClose();
      } catch (_) {}
      if (localSaveDirty) {
        const version = localEditVersion;
        try {
          await queueTask(saveLocalNow);
          if (version === localEditVersion) localSaveDirty = false;
        } catch (_) {}
        if (localSaveDirty) {
          showToast("Vault lock roka gaya: kuch changes abhi is device par save nahi hue. Storage space/permission check karke retry karein.", "error", 10000);
          lockInProgress = false;
          return;
        }
      }
      try {
        await Promise.race([flushCloudSync(), sleep(4000)]);
      } catch (_) {}
      try { await queueTask(async () => {}); } catch (_) {}
      resetSessionState();
      try {
        await evaluateDeviceUnlockFlow();
      } catch (err) {
        prepareSetupScreen({ blockedMessage: "Lock ke baad vault load nahi hua: " + ((err && err.message) || "unknown") });
      } finally {
        lockInProgress = false;
      }
    }

    window.lockVaultNow = function () {
      window.closeSettingsModal();
      lockVault();
    };

    window.handleLogout = async function () {
      try {
        window.closeSettingsModal();
        if (isNoteModalOpen()) await window.handleModalCrossClose();
        if (activeDEK && localSaveDirty) {
          const version = localEditVersion;
          try {
            await queueTask(saveLocalNow);
            if (version === localEditVersion) localSaveDirty = false;
          } catch (_) {}
        }
        if (activeDEK && navigator.onLine) await Promise.race([flushCloudSync(), sleep(5000)]);
      } catch (_) {}
      if (localSaveDirty && !window.confirm("Kuchh changes is device par abhi save nahi hue. Logout karne par ye unsaved changes kho sakte hain. Phir bhi logout karein?")) return;
      currentUser = null;
      currentRemoteEnvelope = null;
      resetSessionState();
      $("rekey-modal").classList.add("hidden");
      try { await idbDelete("device_pin_wrap"); } catch (_) {}
      try { await signOut(auth); } catch (_) {}
      settleAuthUi(true);
      showOnlyScreen("auth-screen");
    };
    // ============================================================================
    // 14. RENDERING UNIFORM NOTES, CHECKLISTS & TRASH CARDS
    // ============================================================================
    window.switchSection = function (sec) {
      currentSection = sec;
      const tabAll = document.getElementById("tab-all-notes");
      const tabTrash = document.getElementById("tab-trash-notes");
      const activeView = document.getElementById("active-notes-view");
      const trashView = document.getElementById("trash-notes-view");
      const searchInp = document.getElementById("search-input");

      if (sec === "trash") {
        tabAll.className = "btn-interactive inline-flex items-center gap-2 px-4 py-2 rounded-full text-xs font-bold bg-white dark:bg-[#171921] text-slate-600 dark:text-gray-300 border border-slate-200 dark:border-white/10";
        tabTrash.className = "btn-interactive inline-flex items-center gap-2 px-4 py-2 rounded-full text-xs font-bold bg-brand text-white shadow-sm";
        activeView.classList.add("hidden");
        trashView.classList.remove("hidden");
        searchInp.placeholder = "Search notes in trash...";
      } else {
        tabAll.className = "btn-interactive inline-flex items-center gap-2 px-4 py-2 rounded-full text-xs font-bold bg-brand text-white shadow-sm";
        tabTrash.className = "btn-interactive inline-flex items-center gap-2 px-4 py-2 rounded-full text-xs font-bold bg-white dark:bg-[#171921] text-slate-600 dark:text-gray-300 border border-slate-200 dark:border-white/10";
        trashView.classList.add("hidden");
        activeView.classList.remove("hidden");
        searchInp.placeholder = "Search notes...";
      }

      const fab = document.getElementById("floating-add-btn");
      if (fab) fab.classList.remove("hidden");

      renderAllNotes();
    };

    window.handleSearchInput = function (val) {
      searchQuery = (val || "").trim().toLowerCase();
      const clearBtn = document.getElementById("clear-search-btn");
      if (clearBtn) {
        if (searchQuery.length > 0) clearBtn.classList.remove("hidden");
        else clearBtn.classList.add("hidden");
      }
      renderAllNotes();
    };

    window.clearSearch = function () {
      const inp = document.getElementById("search-input");
      if (inp) inp.value = "";
      window.handleSearchInput("");
    };

    function renderAllNotes() {
      const activeNotes = notesList.filter((n) => !n.isTrashed);
      const trashedNotes = notesList.filter((n) => n.isTrashed);

      document.getElementById("all-notes-count").textContent = activeNotes.length;
      document.getElementById("trash-notes-count").textContent = trashedNotes.length;

      const filteredActive = activeNotes.filter((n) => noteSearchText(n).includes(searchQuery));
      const filteredTrash = trashedNotes.filter((n) => noteSearchText(n).includes(searchQuery));

      const pinnedNotes = filteredActive.filter((n) => n.isPinned);
      const otherNotes = filteredActive.filter((n) => !n.isPinned);

      const pinnedSection = document.getElementById("pinned-section");
      const pinnedGrid = document.getElementById("pinned-notes-grid");
      const otherSection = document.getElementById("other-section");
      const otherGrid = document.getElementById("other-notes-grid");
      const emptyState = document.getElementById("empty-notes-state");

      if (pinnedNotes.length > 0) {
        pinnedSection.classList.remove("hidden");
        document.getElementById("pinned-count-label").textContent = `${pinnedNotes.length} ${pinnedNotes.length === 1 ? "note" : "notes"}`;
        pinnedGrid.innerHTML = pinnedNotes.map((n) => buildNoteCardHTML(n)).join("");
      } else {
        pinnedSection.classList.add("hidden");
        pinnedGrid.innerHTML = "";
      }

      if (otherNotes.length > 0) {
        otherSection.classList.remove("hidden");
        document.getElementById("other-count-label").textContent = `${otherNotes.length} ${otherNotes.length === 1 ? "note" : "notes"}`;
        otherGrid.innerHTML = otherNotes.map((n) => buildNoteCardHTML(n)).join("");
      } else {
        otherSection.classList.toggle("hidden", pinnedNotes.length === 0);
        document.getElementById("other-count-label").textContent = "0 notes";
        otherGrid.innerHTML = "";
      }

      if (filteredActive.length === 0) {
        const emptyTitle = document.getElementById("empty-notes-title");
        const emptyHint = document.getElementById("empty-notes-hint");
        if (emptyTitle && emptyHint) {
          if (searchQuery) {
            emptyTitle.textContent = "No matching notes";
            emptyHint.textContent = "Search me koi note match nahi hua. Doosra word try karo.";
          } else {
            emptyTitle.textContent = "No notes found";
            emptyHint.textContent = "Tap the + button to create your first encrypted note or checklist.";
          }
        }
        emptyState.classList.remove("hidden");
        otherSection.classList.add("hidden");
      } else {
        emptyState.classList.add("hidden");
      }

      const trashGrid = document.getElementById("trash-notes-grid");
      const emptyTrash = document.getElementById("empty-trash-state");
      const emptyTrashBtn = document.getElementById("empty-trash-btn");

      if (emptyTrashBtn) {
        emptyTrashBtn.disabled = trashedNotes.length === 0;
      }

      if (filteredTrash.length > 0) {
        trashGrid.innerHTML = filteredTrash.map((n) => buildTrashCardHTML(n)).join("");
        emptyTrash.classList.add("hidden");
      } else {
        trashGrid.innerHTML = "";
        emptyTrash.classList.remove("hidden");
      }
    }

    // Both Text Note and Checklist Cards use .note-card-uniform (exact 262px height)
    function buildNoteCardHTML(note) {
      const safeNoteId = sanitizeId(note.id);
      const isChecklist = note.type === "checklist";
      const pinnedBarClass = note.isPinned ? "note-card-pinned-bar" : "";
      const pinColorClass = note.isPinned
        ? "text-brand"
        : "text-slate-400 dark:text-gray-500 hover:text-brand";

      if (!isChecklist) {
        return `
          <article class="note-card-uniform ${pinnedBarClass} bg-white dark:bg-[#181B24] border border-slate-200/90 dark:border-white/10 rounded-[22px] p-5 shadow-sm hover:border-brand/40 transition-all">
            <div class="min-h-0 flex-1 overflow-hidden">
              <div class="flex items-center justify-between gap-2 mb-1.5">
                <span class="text-[11px] font-medium text-slate-400 dark:text-gray-500">${formatRelativeTime(note.updatedAt)}</span>
                <button type="button" onclick="window.toggleNotePin('${safeNoteId}')" class="btn-interactive p-1 rounded-lg ${pinColorClass}" title="${note.isPinned ? "Unpin" : "Pin"}" aria-label="${note.isPinned ? "Unpin note" : "Pin note"}">
                  <svg class="w-4 h-4" fill="currentColor" viewBox="0 0 24 24"><path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5v6l1 1 1-1v-6h5v-2l-2-2z"/></svg>
                </button>
              </div>
              <h3 onclick="window.openNoteModal('${safeNoteId}')" class="text-base sm:text-lg font-extrabold text-slate-900 dark:text-white cursor-pointer line-clamp-1 mb-1.5">${escapeHtml(note.title)}</h3>
              <div onclick="window.openNoteModal('${safeNoteId}')" class="note-rich-preview text-xs sm:text-sm text-slate-600 dark:text-gray-400 line-clamp-4 cursor-pointer leading-relaxed break-words">${sanitizeRichNoteHtml(note.content || "")}</div>
            </div>

            <div class="flex items-center justify-between pt-3 border-t border-slate-100 dark:border-white/5 shrink-0">
              <button id="copy-btn-${safeNoteId}" type="button" onclick="window.copyNoteCardContent('${safeNoteId}')" class="btn-interactive inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-[#222634] dark:hover:bg-[#2A2F40] text-xs font-bold text-slate-700 dark:text-gray-200">
                <svg class="w-3.5 h-3.5 text-brand" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"/></svg>
                <span id="copy-label-${safeNoteId}">Copy Content</span>
              </button>

              <div class="flex items-center gap-1.5">
                <button type="button" onclick="window.openNoteModal('${safeNoteId}')" class="btn-interactive p-2 rounded-xl text-slate-400 hover:text-brand" title="Edit Note" aria-label="Edit note">
                  <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z"/></svg>
                </button>
                <button type="button" onclick="window.moveNoteToTrash('${safeNoteId}')" class="btn-interactive p-2 rounded-xl text-slate-400 hover:text-red-500" title="Move to Trash" aria-label="Move to trash">
                  <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
                </button>
              </div>
            </div>
          </article>
        `;
      } else {
        const items = Array.isArray(note.items) ? note.items : [];
        const total = items.length;
        const completed = items.filter((i) => i.checked).length;
        const pct = total > 0 ? Math.round((completed / total) * 100) : 0;

        // Show up to 3 items (or 2 items + "+ X more items..." if > 3) so card height is 100% identical to Text Notes
        const maxVisible = total > 3 ? 2 : 3;
        const visibleItems = items.slice(0, maxVisible);
        const remainingCount = total - visibleItems.length;

        const itemsHTML = visibleItems
          .map((item) => {
            const safeItemId = sanitizeId(item.id);
            return `
              <label class="flex items-center gap-2.5 py-0.5 cursor-pointer select-none group">
                <input type="checkbox" ${item.checked ? "checked" : ""} onchange="window.toggleCardChecklistItem('${safeNoteId}', '${safeItemId}')" class="sr-only" />
                <span class="w-4 h-4 rounded flex items-center justify-center shrink-0 transition-colors ${
                  item.checked
                    ? "bg-brand text-white"
                    : "bg-slate-100 dark:bg-[#11131A] border border-slate-300 dark:border-white/15 group-hover:border-brand"
                }">
                  ${
                    item.checked
                      ? `<svg class="w-3 h-3" fill="none" stroke="currentColor" stroke-width="3" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>`
                      : ""
                  }
                </span>
                <span class="text-xs sm:text-sm leading-snug truncate flex-1 ${
                  item.checked
                    ? "line-through text-slate-400 dark:text-gray-500"
                    : "text-slate-800 dark:text-gray-200"
                }">${escapeHtml(item.text)}</span>
              </label>
            `;
          })
          .join("");

        return `
          <article class="note-card-uniform ${pinnedBarClass} bg-white dark:bg-[#181B24] border border-slate-200/90 dark:border-white/10 rounded-[22px] p-5 shadow-sm hover:border-brand/40 transition-all">
            <div class="min-h-0 flex-1 overflow-hidden">
              <div class="flex items-center justify-between gap-2 mb-1.5">
                <div class="flex items-center gap-2 min-w-0">
                  <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[10px] font-bold bg-emerald-500/15 text-emerald-700 dark:bg-brand/20 dark:text-indigo-300 whitespace-nowrap">
                    <svg class="w-3 h-3" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"/></svg>
                    <span>${completed}/${total} Completed</span>
                  </span>
                  <span class="text-[11px] font-medium text-slate-400 dark:text-gray-500 truncate">${formatRelativeTime(note.updatedAt)}</span>
                </div>
                <button type="button" onclick="window.toggleNotePin('${safeNoteId}')" class="btn-interactive p-1 rounded-lg ${pinColorClass} shrink-0" title="${note.isPinned ? "Unpin" : "Pin"}" aria-label="${note.isPinned ? "Unpin note" : "Pin note"}">
                  <svg class="w-4 h-4" fill="currentColor" viewBox="0 0 24 24"><path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5v6l1 1 1-1v-6h5v-2l-2-2z"/></svg>
                </button>
              </div>

              <h3 onclick="window.openNoteModal('${safeNoteId}')" class="text-base sm:text-lg font-extrabold text-slate-900 dark:text-white cursor-pointer line-clamp-1 mb-2">${escapeHtml(note.title)}</h3>

              <div class="space-y-1">
                ${itemsHTML}
                ${remainingCount > 0 ? `<p onclick="window.openNoteModal('${safeNoteId}')" class="text-[11px] font-semibold text-brand dark:text-indigo-400 cursor-pointer pt-0.5">+ ${remainingCount} more ${remainingCount === 1 ? "item" : "items"}...</p>` : ""}
              </div>
            </div>

            <div class="flex items-center justify-between gap-3 pt-3 border-t border-slate-100 dark:border-white/5 shrink-0">
              <div class="flex-1 max-w-[180px]">
                <div class="flex items-center justify-between text-[10px] font-semibold text-slate-400 dark:text-gray-400 mb-1">
                  <span>Progress</span>
                  <span class="text-brand dark:text-indigo-400">${pct}%</span>
                </div>
                <div class="w-full h-1.5 rounded-full bg-slate-100 dark:bg-[#101218] overflow-hidden">
                  <div class="h-full bg-brand rounded-full transition-all duration-300" style="width: ${pct}%"></div>
                </div>
              </div>

              <div class="flex items-center gap-1.5 shrink-0">
                <button type="button" onclick="window.openNoteModal('${safeNoteId}')" class="btn-interactive p-2 rounded-xl text-slate-400 hover:text-brand" title="Edit Checklist" aria-label="Edit checklist">
                  <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z"/></svg>
                </button>
                <button type="button" onclick="window.moveNoteToTrash('${safeNoteId}')" class="btn-interactive p-2 rounded-xl text-slate-400 hover:text-red-500" title="Move to Trash" aria-label="Move to trash">
                  <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
                </button>
              </div>
            </div>
          </article>
        `;
      }
    }

    function buildTrashCardHTML(note) {
      const safeNoteId = sanitizeId(note.id);
      const isChecklist = note.type === "checklist";
      const deletedAgo = formatRelativeTime(note.trashedAt || note.updatedAt).replace("Edited", "Deleted");

      let bodyPreview = "";
      if (!isChecklist) {
        bodyPreview = `<div class="note-rich-preview text-xs sm:text-sm text-slate-500 dark:text-gray-400 line-clamp-4 break-words">${sanitizeRichNoteHtml(note.content || "")}</div>`;
      } else {
        const items = Array.isArray(note.items) ? note.items.slice(0, 3) : [];
        bodyPreview = `
          <div class="bg-slate-100 dark:bg-[#12141C] rounded-xl p-2.5 space-y-1">
            ${items
              .map(
                (it) => `
              <div class="flex items-center gap-2 text-xs ${it.checked ? "line-through text-slate-400 dark:text-gray-500" : "text-slate-700 dark:text-gray-300"}">
                <span class="w-4 h-4 rounded bg-emerald-500/20 text-emerald-400 flex items-center justify-center text-[10px]">${it.checked ? "✓" : ""}</span>
                <span class="truncate">${escapeHtml(it.text)}</span>
              </div>
            `
              )
              .join("")}
          </div>
        `;
      }

      return `
        <article class="note-card-uniform bg-white dark:bg-[#181B24] border border-slate-200 dark:border-white/10 rounded-[22px] p-5">
          <div class="min-h-0 flex-1 overflow-hidden">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-red-500/10 text-red-400 mb-2">
              <span>🕒 ${deletedAgo}</span>
            </span>
            <h3 class="text-base font-extrabold text-slate-900 dark:text-white line-clamp-1 mb-1.5">${escapeHtml(note.title)}</h3>
            ${bodyPreview}
          </div>

          <div class="flex items-center justify-between gap-2 pt-3 border-t border-slate-100 dark:border-white/5 shrink-0">
            <span class="text-[11px] text-slate-400 dark:text-gray-500">Encrypted in Trash</span>
            <div class="flex items-center gap-2">
              <button type="button" onclick="window.restoreNoteFromTrash('${safeNoteId}')" class="btn-interactive inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-[#222634] dark:hover:bg-[#2B3042] text-xs font-bold text-slate-800 dark:text-white">
                <span>↺ Restore</span>
              </button>
              <button type="button" onclick="window.openDeleteForeverModal('${safeNoteId}')" class="btn-interactive inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-red-500/10 hover:bg-red-500/20 text-xs font-bold text-red-500">
                <span>🗑 Delete</span>
              </button>
            </div>
          </div>
        </article>
      `;
    }

    // ============================================================================
    // 15. NOTE & CHECKLIST INTERACTIVE ACTIONS
    // ============================================================================
    window.copyNoteCardContent = async function (noteId) {
      const note = notesList.find((n) => n.id === noteId);
      if (!note || note.type === "checklist") return;
      try {
        await navigator.clipboard.writeText(htmlToPlainText(note.content || ""));
        const labelEl = document.getElementById(`copy-label-${noteId}`);
        if (labelEl) {
          labelEl.textContent = "Copied!";
          setTimeout(() => {
            if (labelEl) labelEl.textContent = "Copy Content";
          }, 1600);
        }
      } catch (_) {}
    };

    window.toggleCardChecklistItem = async function (noteId, itemId) {
      const note = notesList.find((n) => n.id === noteId);
      if (!note || !Array.isArray(note.items)) return;
      const item = note.items.find((i) => i.id === itemId);
      if (!item) return;
      item.checked = !item.checked;
      note.updatedAt = Date.now();
      renderAllNotes();
      await persistVaultChanges();
    };

    window.toggleNotePin = async function (noteId) {
      const note = notesList.find((n) => n.id === noteId);
      if (!note) return;
      note.isPinned = !note.isPinned;
      note.updatedAt = Date.now();
      renderAllNotes();
      await persistVaultChanges();
    };

    window.moveNoteToTrash = async function (noteId) {
      const note = notesList.find((n) => n.id === noteId);
      if (!note) return;
      note.isTrashed = true;
      note.isPinned = false;
      note.trashedAt = Date.now();
      note.updatedAt = Date.now();
      renderAllNotes();
      await persistVaultChanges();
    };

    window.restoreNoteFromTrash = async function (noteId) {
      const note = notesList.find((n) => n.id === noteId);
      if (!note) return;
      note.isTrashed = false;
      note.trashedAt = null;
      note.updatedAt = Date.now();
      renderAllNotes();
      const fab = document.getElementById("floating-add-btn");
      if (fab) fab.classList.remove("hidden");
      await persistVaultChanges();
    };

    window.openDeleteForeverModal = function (noteId) {
      pendingDeleteId = noteId;
      isEmptyingTrash = false;
      document.getElementById("delete-modal-title").textContent = "Delete Forever?";
      document.getElementById("delete-modal-desc").textContent =
        "This encrypted note will be permanently destroyed. This action cannot be reversed.";
      document.getElementById("delete-confirm-modal").classList.remove("hidden");
      pushModalState();
    };

    window.confirmEmptyTrash = function () {
      const trashedCount = notesList.filter((n) => n.isTrashed).length;
      if (trashedCount === 0) return;
      isEmptyingTrash = true;
      pendingDeleteId = null;
      document.getElementById("delete-modal-title").textContent = "Empty Entire Trash?";
      document.getElementById("delete-modal-desc").textContent =
        `All ${trashedCount} trashed notes will be permanently destroyed. This action cannot be reversed.`;
      document.getElementById("delete-confirm-modal").classList.remove("hidden");
      pushModalState();
    };

    window.closeDeleteConfirmModal = function () {
      pendingDeleteId = null;
      isEmptyingTrash = false;
      document.getElementById("delete-confirm-modal").classList.add("hidden");
      releaseModalState();
    };

    window.executePermanentDelete = async function () {
      const deleteTime = Date.now();
      if (isEmptyingTrash) {
        const deleting = notesList.filter((n) => n.isTrashed);
        deletedNoteTombstones = mergeTombstoneArrays(
          deleting.map((n) => ({ id: n.id, deletedAt: deleteTime })),
          deletedNoteTombstones
        );
        notesList = notesList.filter((n) => !n.isTrashed);
      } else if (pendingDeleteId) {
        deletedNoteTombstones = mergeTombstoneArrays(
          [{ id: pendingDeleteId, deletedAt: deleteTime }],
          deletedNoteTombstones
        );
        notesList = notesList.filter((n) => n.id !== pendingDeleteId);
      }
      window.closeDeleteConfirmModal();
      renderAllNotes();
      await persistVaultChanges();
    };

    // ============================================================================
    // 16. NOTE / CHECKLIST MODAL EDITOR (autosave, drag and drop, back button)
    // ============================================================================
    // ----- Android back button / Escape key / focus trap for all modals -----
    // history.back() is asynchronous. If another modal opens before it finished, the new history entry
    // is added only after the pending back step is done (otherwise the two would cancel each other out).
    function pushModalState() {
      if (modalHistoryPushed) return;
      if (ignoreNextPop) {
        pushAfterPop = true;
        return;
      }
      try {
        history.pushState({ ntpModal: true }, "");
        modalHistoryPushed = true;
      } catch (_) {}
    }

    function finishPendingBack() {
      ignoreNextPop = false;
      if (pushAfterPop) {
        pushAfterPop = false;
        if (topOpenModalEl()) pushModalState();
      }
    }

    function releaseModalState() {
      if (pushAfterPop) {
        pushAfterPop = false;   // the history entry for this modal was never added, nothing to undo
        return;
      }
      if (!modalHistoryPushed) return;
      modalHistoryPushed = false;
      ignoreNextPop = true;
      const token = ++backToken;
      try {
        history.back();
      } catch (_) {
        ignoreNextPop = false;
        return;
      }
      // Safety net: if the browser never reports the back step, stop waiting for it.
      setTimeout(() => {
        if (ignoreNextPop && token === backToken) finishPendingBack();
      }, 400);
    }

    function topOpenModalEl() {
      for (const id of ["rekey-modal", "delete-confirm-modal", "settings-modal", "note-modal"]) {
        const el = $(id);
        if (el && !el.classList.contains("hidden")) return el;
      }
      return null;
    }

    function closeTopModal() {
      const del = $("delete-confirm-modal");
      const settings = $("settings-modal");
      if (del && !del.classList.contains("hidden")) window.closeDeleteConfirmModal();
      else if (settings && !settings.classList.contains("hidden")) window.closeSettingsModal();
      else if (isNoteModalOpen()) window.handleModalCrossClose();
    }

    window.addEventListener("popstate", () => {
      if (ignoreNextPop) {
        finishPendingBack();
        return;
      }
      if (modalHistoryPushed) {
        modalHistoryPushed = false;
        closeTopModal();
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        const rekey = $("rekey-modal");
        if (rekey && !rekey.classList.contains("hidden")) return;
        if (topOpenModalEl()) {
          e.preventDefault();
          closeTopModal();
        }
        return;
      }
      if (e.key !== "Tab") return;
      const modal = topOpenModalEl();
      if (!modal) return;
      const focusables = Array.from(
        modal.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [contenteditable="true"], [tabindex]:not([tabindex="-1"])')
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!modal.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });

    // ----- Editor paste handling (only safe rich text or plain text is inserted) -----
    const editorElGlobal = document.getElementById("modal-note-editor");
    if (editorElGlobal) {
      editorElGlobal.addEventListener("paste", (e) => {
        e.preventDefault();
        const clipboard = e.clipboardData || window.clipboardData;
        if (!clipboard) return;
        const htmlData = clipboard.getData("text/html");
        const plainData = clipboard.getData("text/plain");
        let inserted = false;
        if (htmlData && /<(?:b|strong|i|em|h[1-3]|ul|ol|li|br|p|div)[\s>\/]/i.test(htmlData)) {
          const cleanHtml = sanitizeRichNoteHtml(htmlData);
          if (cleanHtml.trim()) {
            document.execCommand("insertHTML", false, cleanHtml);
            inserted = true;
          }
        }
        if (!inserted && plainData) {
          document.execCommand("insertText", false, plainData);
        }
        window.handleModalEditorChange();
      });
    }

    // Text notes are always stored as clean HTML. Tag-less text is wrapped in <div> so special
    // characters (&, <, >) are escaped exactly once and never double-escaped.
    function getEditorRichContent() {
      const ed = document.getElementById("modal-note-editor");
      if (!ed) return "";
      const text = (ed.innerText || "").replace(/\u00a0/g, " ");
      if (text.trim() === "") return "";
      const html = ed.innerHTML;
      if (!looksLikeHtml(html)) {
        return "<div>" + escapeHtml(text.replace(/\n+$/, "")) + "</div>";
      }
      return sanitizeRichNoteHtml(html);
    }

    function getEditorPlainText() {
      const ed = document.getElementById("modal-note-editor");
      if (!ed) return "";
      return (ed.innerText || "").replace(/\u00a0/g, " ").trim();
    }

    function readModalDraft() {
      const titleEl = document.getElementById("modal-note-title");
      const title = ((titleEl && titleEl.value) || "").trim();
      const plain = modalNoteType === "text" ? getEditorPlainText() : "";
      const hasItems = modalNoteType === "checklist" && modalChecklistItems.length > 0;
      return { title, plain, hasItems, hasContent: Boolean(title || plain || hasItems) };
    }

    function fallbackTitleFor(draft) {
      if (modalNoteType === "text" && draft.plain) {
        return draft.plain.split("\n")[0].trim().slice(0, 40) || "Untitled Note";
      }
      if (modalNoteType === "checklist" && modalChecklistItems.length > 0) {
        return (modalChecklistItems[0].text || "").trim().slice(0, 40) || "Untitled Checklist";
      }
      return "Untitled Note";
    }

    function collectModalFields(title) {
      return {
        title,
        type: modalNoteType,
        content: modalNoteType === "text" ? getEditorRichContent() : "",
        items: modalNoteType === "checklist" ? modalChecklistItems.map((it) => ({ ...it })) : [],
        isPinned: modalIsPinned
      };
    }

    function createNoteFromModal(title, now) {
      return {
        id: "note_" + now + "_" + Math.random().toString(36).slice(2, 7),
        ...collectModalFields(title),
        isTrashed: false,
        createdAt: now,
        updatedAt: now
      };
    }

    function showModalErrorBanner(message) {
      const errEl = document.getElementById("note-modal-error");
      if (!errEl) return;
      errEl.textContent = message;
      errEl.classList.remove("hidden");
      if (modalErrorTimer) clearTimeout(modalErrorTimer);
      modalErrorTimer = setTimeout(() => {
        errEl.classList.add("hidden");
      }, 4000);
    }

    window.openNoteModal = function (noteId = null) {
      const errEl = document.getElementById("note-modal-error");
      if (errEl) errEl.classList.add("hidden");
      const editorEl = document.getElementById("modal-note-editor");
      const newItemInput = document.getElementById("modal-new-item-input");
      if (newItemInput) newItemInput.value = "";
      modalCreatedInSession = false;

      if (noteId) {
        const existing = notesList.find((n) => n.id === noteId);
        if (!existing) return;
        editingNoteId = existing.id;
        modalOriginalNoteSnapshot = JSON.parse(JSON.stringify(existing));
        modalNoteType = existing.type === "checklist" ? "checklist" : "text";
        modalIsPinned = !!existing.isPinned;
        modalLastUpdatedTs = existing.updatedAt || Date.now();
        document.getElementById("modal-note-title").value = existing.title || "";
        if (editorEl) editorEl.innerHTML = sanitizeRichNoteHtml(existing.content || "");
        modalChecklistItems = Array.isArray(existing.items)
          ? existing.items.map((it) => ({ ...it }))
          : [];
      } else {
        editingNoteId = null;
        modalOriginalNoteSnapshot = null;
        modalNoteType = "text";
        modalIsPinned = false;
        modalLastUpdatedTs = Date.now();
        document.getElementById("modal-note-title").value = "";
        if (editorEl) editorEl.innerHTML = "";
        modalChecklistItems = [];
      }

      updateStatusIndicator(navigator.onLine ? "Saved" : "Offline");
      window.setModalNoteType(modalNoteType, true);
      updateModalPinUI();
      renderModalChecklistItems();
      window.updateFormattingActiveStates();
      document.getElementById("note-modal").classList.remove("hidden");
      pushModalState();
      if (!noteId) {
        setTimeout(() => {
          const t = document.getElementById("modal-note-title");
          if (t && isNoteModalOpen()) t.focus();
        }, 60);
      }
    };

    function hideNoteModalDOM() {
      if (modalAutosaveTimer) clearTimeout(modalAutosaveTimer);
      if (modalErrorTimer) clearTimeout(modalErrorTimer);
      modalAutosaveTimer = null;
      modalErrorTimer = null;
      document.getElementById("note-modal").classList.add("hidden");
      editingNoteId = null;
      modalCreatedInSession = false;
      releaseModalState();
      const fab = document.getElementById("floating-add-btn");
      if (fab) fab.classList.remove("hidden");
    }

    // Bottom "Cancel" button: discards changes of this editing session.
    window.cancelNoteModal = async function () {
      if (modalAutosaveTimer) clearTimeout(modalAutosaveTimer);
      modalAutosaveTimer = null;
      const draft = readModalDraft();
      const discardQuestion = "Is note ko discard karna hai? Likha hua text delete ho jayega.";

      if (editingNoteId && modalCreatedInSession) {
        // This note was auto-created while typing: Cancel removes it again.
        if (draft.hasContent && !window.confirm(discardQuestion)) return;
        const removedId = editingNoteId;
        deletedNoteTombstones = mergeTombstoneArrays([{ id: removedId, deletedAt: Date.now() }], deletedNoteTombstones);
        notesList = notesList.filter((n) => n.id !== removedId);
        hideNoteModalDOM();
        renderAllNotes();
        await persistVaultChanges();
        return;
      }

      if (!editingNoteId) {
        if (draft.hasContent && !window.confirm(discardQuestion)) return;
        hideNoteModalDOM();
        return;
      }

      if (modalOriginalNoteSnapshot) {
        const idx = notesList.findIndex((n) => n.id === editingNoteId);
        if (idx !== -1) {
          const snapshot = JSON.parse(JSON.stringify(modalOriginalNoteSnapshot));
          if (JSON.stringify(notesList[idx]) !== JSON.stringify(snapshot)) {
            // Reverting is a real edit, so it gets a fresh timestamp and wins over the autosaved version everywhere.
            notesList[idx] = { ...snapshot, updatedAt: Date.now() };
            hideNoteModalDOM();
            renderAllNotes();
            await persistVaultChanges();
            return;
          }
        }
      }
      hideNoteModalDOM();
    };

    // Top-right cross (X): saves automatically if anything was written.
    window.handleModalCrossClose = async function () {
      if (modalAutosaveTimer) clearTimeout(modalAutosaveTimer);
      modalAutosaveTimer = null;

      const pendingItemInput = document.getElementById("modal-new-item-input");
      if (modalNoteType === "checklist" && pendingItemInput && pendingItemInput.value.trim()) {
        window.addChecklistItemFromInput();
      }

      const draft = readModalDraft();
      if (!editingNoteId && !draft.hasContent) {
        hideNoteModalDOM();
        return;
      }
      await window.saveNoteFromModal(true);
    };

    window.closeNoteModal = window.handleModalCrossClose;

    window.handleModalEditorChange = function () {
      const editorEl = document.getElementById("modal-note-editor");
      if (editorEl && (editorEl.innerText || "").trim() === "" && editorEl.innerHTML !== "") {
        editorEl.innerHTML = "";
      }
      modalLastUpdatedTs = Date.now();
      updateStatusIndicator("Saving");
      window.updateFormattingActiveStates();
      if (modalAutosaveTimer) clearTimeout(modalAutosaveTimer);
      modalAutosaveTimer = setTimeout(autosaveModalNote, AUTOSAVE_DEBOUNCE_MS);
    };

    function recreateMissingNote(title, now) {
      const recreated = createNoteFromModal(title, now);
      notesList.unshift(recreated);
      editingNoteId = recreated.id;
      modalCreatedInSession = true;
      modalOriginalNoteSnapshot = null;
      showToast("Ye note doosre device par delete ho chuka tha, isliye tumhare changes se naya note bana diya.", "warn", 7000);
    }

    async function autosaveModalNote() {
      modalAutosaveTimer = null;
      if (!isNoteModalOpen() || !activeDEK) return;
      const draft = readModalDraft();
      const idleStatus = () => updateStatusIndicator(navigator.onLine ? "Saved" : "Offline");

      if (!editingNoteId) {
        // Brand-new note: it is created in the vault as soon as something is written, so nothing is lost if the tab closes.
        if (!draft.hasContent) {
          idleStatus();
          return;
        }
        const now = Date.now();
        const newNote = createNoteFromModal(draft.title || fallbackTitleFor(draft), now);
        notesList.unshift(newNote);
        editingNoteId = newNote.id;
        modalCreatedInSession = true;
        modalOriginalNoteSnapshot = null;
        renderAllNotes();
        await persistVaultChanges();
        return;
      }

      const autoTitle = draft.title || fallbackTitleFor(draft);
      const idx = notesList.findIndex((n) => n.id === editingNoteId);
      if (idx === -1) {
        recreateMissingNote(autoTitle, Date.now());
      } else {
        notesList[idx] = { ...notesList[idx], ...collectModalFields(autoTitle), updatedAt: modalLastUpdatedTs };
      }
      renderAllNotes();
      await persistVaultChanges();
    }

    window.saveNoteFromModal = async function (isAutoSaveOnCross = false) {
      if (modalAutosaveTimer) clearTimeout(modalAutosaveTimer);
      modalAutosaveTimer = null;
      const errEl = document.getElementById("note-modal-error");
      if (errEl) errEl.classList.add("hidden");

      const pendingItemInput = document.getElementById("modal-new-item-input");
      if (modalNoteType === "checklist" && pendingItemInput && pendingItemInput.value.trim()) {
        window.addChecklistItemFromInput();
      }

      const draft = readModalDraft();
      let title = draft.title;
      if (!title) {
        if (isAutoSaveOnCross) {
          if (draft.plain || draft.hasItems) {
            title = fallbackTitleFor(draft);   // never lose written content because of an accidental close
          } else {
            hideNoteModalDOM();
            return;
          }
        } else {
          showModalErrorBanner("A non-empty Title is required.");
          return;
        }
      }

      const now = Date.now();
      if (editingNoteId) {
        const idx = notesList.findIndex((n) => n.id === editingNoteId);
        if (idx !== -1) {
          notesList[idx] = { ...notesList[idx], ...collectModalFields(title), updatedAt: now };
        } else {
          recreateMissingNote(title, now);
        }
      } else {
        notesList.unshift(createNoteFromModal(title, now));
      }

      modalOriginalNoteSnapshot = null;
      hideNoteModalDOM();
      renderAllNotes();
      await persistVaultChanges();
    };

    window.handleChecklistDraftInput = function () {
      const errEl = document.getElementById("note-modal-error");
      if (errEl && !errEl.classList.contains("hidden")) errEl.classList.add("hidden");
    };

    function isSelectionInsideHeading() {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return false;
      let node = sel.anchorNode;
      const editor = document.getElementById("modal-note-editor");
      while (node && node !== editor) {
        if (node.nodeType === Node.ELEMENT_NODE && /^H[1-3]$/i.test(node.tagName)) {
          return true;
        }
        node = node.parentNode;
      }
      return false;
    }

    window.applyRichFormatting = function (type) {
      const editor = document.getElementById("modal-note-editor");
      if (!editor || modalNoteType !== "text") return;
      editor.focus();

      if (type === "bold") {
        document.execCommand("bold", false, null);
      } else if (type === "italic") {
        document.execCommand("italic", false, null);
      } else if (type === "list") {
        document.execCommand("insertUnorderedList", false, null);
      } else if (type === "heading") {
        if (isSelectionInsideHeading()) {
          document.execCommand("formatBlock", false, "DIV");
        } else {
          document.execCommand("formatBlock", false, "H2");
        }
      }

      window.updateFormattingActiveStates();
      window.handleModalEditorChange();
    };

    window.updateFormattingActiveStates = function () {
      const setBtnActive = (id, isActive) => {
        const btn = document.getElementById(id);
        if (!btn) return;
        if (isActive) {
          btn.classList.add("bg-brand", "text-white");
          btn.classList.remove("text-slate-600", "dark:text-gray-300");
        } else {
          btn.classList.remove("bg-brand", "text-white");
          btn.classList.add("text-slate-600", "dark:text-gray-300");
        }
      };

      try {
        setBtnActive("fmt-btn-heading", isSelectionInsideHeading());
        setBtnActive("fmt-btn-list", document.queryCommandState("insertUnorderedList"));
        setBtnActive("fmt-btn-bold", document.queryCommandState("bold"));
        setBtnActive("fmt-btn-italic", document.queryCommandState("italic"));
      } catch (_) {}
    };

    // Feature 5: Switch Lock between Text Note and Checklist unless current mode & title are completely empty
    window.setModalNoteType = function (type, isInitialOpen = false) {
      if (!isInitialOpen && type !== modalNoteType) {
        const currentTitle = (document.getElementById("modal-note-title")?.value || "").trim();
        if (modalNoteType === "text") {
          const currentText = getEditorPlainText();
          if (currentTitle.length > 0 || currentText.length > 0) {
            showModalErrorBanner("Cannot switch to Checklist while Title or Text Note has content. Clear both Title and Text Note first.");
            return;
          }
        } else if (modalNoteType === "checklist") {
          const draftItem = (document.getElementById("modal-new-item-input")?.value || "").trim();
          if (currentTitle.length > 0 || modalChecklistItems.length > 0 || draftItem.length > 0) {
            showModalErrorBanner("Cannot switch to Text Note while Title or Checklist has items. Clear Title and all Checklist items first.");
            return;
          }
        }
      }

      modalNoteType = type;
      const errEl = document.getElementById("note-modal-error");
      if (errEl) errEl.classList.add("hidden");

      const textBtn = document.getElementById("modal-type-text-btn");
      const checkBtn = document.getElementById("modal-type-checklist-btn");
      const textSec = document.getElementById("modal-text-section");
      const checkSec = document.getElementById("modal-checklist-section");
      const fmtBox = document.getElementById("editor-format-box");

      if (type === "checklist") {
        checkBtn.className = "btn-interactive flex items-center gap-1.5 px-2.5 sm:px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap bg-brand text-white";
        textBtn.className = "btn-interactive flex items-center gap-1.5 px-2.5 sm:px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap text-slate-500 dark:text-gray-400";
        textSec.classList.add("hidden");
        checkSec.classList.remove("hidden");
        if (fmtBox) fmtBox.classList.add("invisible", "pointer-events-none");
      } else {
        textBtn.className = "btn-interactive flex items-center gap-1.5 px-2.5 sm:px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap bg-brand text-white";
        checkBtn.className = "btn-interactive flex items-center gap-1.5 px-2.5 sm:px-3.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap text-slate-500 dark:text-gray-400";
        checkSec.classList.add("hidden");
        textSec.classList.remove("hidden");
        if (fmtBox) fmtBox.classList.remove("invisible", "pointer-events-none");
      }
    };

    window.toggleModalPin = function () {
      modalIsPinned = !modalIsPinned;
      updateModalPinUI();
      window.handleModalEditorChange();
    };

    function updateModalPinUI() {
      const btn = document.getElementById("modal-pin-btn");
      if (modalIsPinned) {
        btn.className = "btn-interactive w-9 h-9 rounded-full bg-brand text-white flex items-center justify-center shrink-0";
      } else {
        btn.className = "btn-interactive w-9 h-9 rounded-full bg-slate-100 dark:bg-[#11131A] border border-slate-200 dark:border-white/10 flex items-center justify-center text-slate-500 dark:text-gray-400 shrink-0";
      }
    }

    function renderModalChecklistItems() {
      const container = document.getElementById("modal-checklist-items");
      const progBadge = document.getElementById("modal-checklist-progress");
      const total = modalChecklistItems.length;
      const done = modalChecklistItems.filter((i) => i.checked).length;
      const pct = total > 0 ? Math.round((done / total) * 100) : 0;

      progBadge.textContent = `${done}/${total} COMPLETED • ${pct}%`;

      if (total === 0) {
        container.innerHTML = "";
        return;
      }

      container.innerHTML = modalChecklistItems
        .map(
          (item, idx) => `
          <div
            data-checklist-idx="${idx}"
            ondragover="window.handleChecklistDragOver(event, ${idx})"
            ondragleave="window.handleChecklistDragLeave(event)"
            ondrop="window.handleChecklistDrop(event, ${idx})"
            class="checklist-item-row flex items-center gap-3 px-3.5 py-3 rounded-xl bg-white dark:bg-[#181B24] border border-slate-200/80 dark:border-white/5 transition-all"
          >
            <!-- Dot Drag Handle (⋮⋮) with Desktop Drag + Mobile Touch Support -->
            <div
              draggable="true"
              ondragstart="window.handleChecklistDragStart(event, ${idx})"
              ondragend="window.handleChecklistDragEnd(event)"
              ontouchstart="window.handleChecklistTouchStart(event, ${idx})"
              ontouchmove="window.handleChecklistTouchMove(event)"
              ontouchend="window.handleChecklistTouchEnd(event)"
              class="touch-drag-handle flex items-center text-slate-400 dark:text-gray-500 hover:text-brand cursor-grab active:cursor-grabbing select-none px-1 py-0.5"
              title="Drag to reorder" aria-label="Drag to reorder"
            >
              <svg class="w-4 h-4 sm:w-4 sm:h-4" fill="currentColor" viewBox="0 0 24 24">
                <circle cx="9" cy="6" r="1.7"/><circle cx="15" cy="6" r="1.7"/>
                <circle cx="9" cy="12" r="1.7"/><circle cx="15" cy="12" r="1.7"/>
                <circle cx="9" cy="18" r="1.7"/><circle cx="15" cy="18" r="1.7"/>
              </svg>
            </div>

            <button type="button" onclick="window.toggleModalChecklistItem(${idx})" aria-label="Toggle item done" class="w-5 h-5 rounded-md flex items-center justify-center shrink-0 transition-colors ${
              item.checked
                ? "bg-emerald-500 text-slate-950"
                : "bg-slate-100 dark:bg-[#101218] border border-slate-300 dark:border-white/15"
            }">
              ${
                item.checked
                  ? `<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="3" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>`
                  : ""
              }
            </button>

            <input type="text" autocomplete="off" spellcheck="false" aria-label="Checklist item" value="${escapeHtml(item.text)}" oninput="window.updateModalChecklistItemText(${idx}, this.value)" class="flex-1 bg-transparent text-sm sm:text-[15px] font-medium focus:outline-none ${
              item.checked
                ? "line-through text-slate-400 dark:text-gray-500"
                : "text-slate-900 dark:text-white"
            }" />

            <button type="button" onclick="window.deleteModalChecklistItem(${idx})" class="text-slate-400 hover:text-red-500 px-1.5 py-0.5 rounded text-sm" title="Delete item" aria-label="Delete item">✕</button>
          </div>
        `
        )
        .join("");
    }

    // Desktop drag and drop: only the dotted handle is draggable, so text inside the inputs stays selectable.
    window.handleChecklistDragStart = function (e, idx) {
      draggedChecklistIndex = idx;
      const row = e.currentTarget.closest(".checklist-item-row");
      if (row) {
        row.classList.add("dragging-item");
        try { e.dataTransfer.setDragImage(row, 20, 20); } catch (_) {}
      }
      e.dataTransfer.effectAllowed = "move";
      try { e.dataTransfer.setData("text/plain", String(idx)); } catch (_) {}
    };

    window.handleChecklistDragOver = function (e, idx) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      e.currentTarget.classList.add("drag-over-item");
    };

    window.handleChecklistDragLeave = function (e) {
      e.currentTarget.classList.remove("drag-over-item");
    };

    window.handleChecklistDrop = function (e, targetIdx) {
      e.preventDefault();
      e.currentTarget.classList.remove("drag-over-item");
      if (draggedChecklistIndex === null || draggedChecklistIndex === targetIdx) return;
      const movedItem = modalChecklistItems.splice(draggedChecklistIndex, 1)[0];
      modalChecklistItems.splice(targetIdx, 0, movedItem);
      draggedChecklistIndex = null;
      renderModalChecklistItems();
      window.handleModalEditorChange();
    };


    window.handleChecklistDragEnd = function () {
      document.querySelectorAll(".checklist-item-row").forEach((r) => {
        r.classList.remove("dragging-item", "drag-over-item");
      });
      draggedChecklistIndex = null;
    };

    // Mobile touch drag and drop (with auto-scroll near the top and bottom edge of the list)
    let touchDragTargetIndex = null;
    window.handleChecklistTouchStart = function (e, idx) {
      draggedChecklistIndex = idx;
      touchDragTargetIndex = idx;
      const row = e.currentTarget.closest(".checklist-item-row");
      if (row) row.classList.add("dragging-item");
    };

    window.handleChecklistTouchMove = function (e) {
      if (draggedChecklistIndex === null) return;
      const touch = e.touches && e.touches[0];
      if (!touch) return;
      e.preventDefault();

      const list = document.getElementById("modal-checklist-items");
      const scroller = list ? (list.closest(".overflow-y-auto") || list) : null;
      if (scroller) {
        const rect = scroller.getBoundingClientRect();
        if (touch.clientY < rect.top + 36) scroller.scrollTop -= 14;
        else if (touch.clientY > rect.bottom - 36) scroller.scrollTop += 14;
      }

      const elUnderFinger = document.elementFromPoint(touch.clientX, touch.clientY);
      const row = elUnderFinger ? elUnderFinger.closest(".checklist-item-row") : null;
      document.querySelectorAll(".checklist-item-row").forEach((r) => r.classList.remove("drag-over-item"));
      if (row && row.hasAttribute("data-checklist-idx")) {
        const targetIdx = parseInt(row.getAttribute("data-checklist-idx"), 10);
        if (!Number.isNaN(targetIdx)) {
          touchDragTargetIndex = targetIdx;
          if (targetIdx !== draggedChecklistIndex) row.classList.add("drag-over-item");
        }
      }
    };

    window.handleChecklistTouchEnd = function () {
      document.querySelectorAll(".checklist-item-row").forEach((r) => {
        r.classList.remove("dragging-item", "drag-over-item");
      });
      if (
        draggedChecklistIndex !== null &&
        touchDragTargetIndex !== null &&
        draggedChecklistIndex !== touchDragTargetIndex
      ) {
        const movedItem = modalChecklistItems.splice(draggedChecklistIndex, 1)[0];
        modalChecklistItems.splice(touchDragTargetIndex, 0, movedItem);
        renderModalChecklistItems();
        window.handleModalEditorChange();
      }
      draggedChecklistIndex = null;
      touchDragTargetIndex = null;
    };

    window.addChecklistItemFromInput = function () {
      const inp = document.getElementById("modal-new-item-input");
      const text = (inp.value || "").trim();
      if (!text) return;
      modalChecklistItems.push({
        id: "item_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
        text,
        checked: false
      });
      inp.value = "";
      renderModalChecklistItems();
      window.handleModalEditorChange();
    };

    window.toggleModalChecklistItem = function (idx) {
      if (!modalChecklistItems[idx]) return;
      modalChecklistItems[idx].checked = !modalChecklistItems[idx].checked;
      renderModalChecklistItems();
      window.handleModalEditorChange();
    };

    window.updateModalChecklistItemText = function (idx, val) {
      if (!modalChecklistItems[idx]) return;
      modalChecklistItems[idx].text = val;
      window.handleModalEditorChange();
    };

    window.deleteModalChecklistItem = function (idx) {
      modalChecklistItems.splice(idx, 1);
      renderModalChecklistItems();
      window.handleModalEditorChange();
    };

    // ============================================================================
    // 17. SETTINGS: CHANGE PIN, CHANGE PASSWORD (TRUE KEY ROTATION), BACKUP, IMPORT
    // ============================================================================
    window.openSettingsModal = function () {
      document.getElementById("settings-feedback").classList.add("hidden");
      document.getElementById("import-confirm-panel").classList.add("hidden");
      clearPinGroupInputs("chg-old");
      clearPinGroupInputs("chg-new");
      clearPinGroupInputs("chg-cfm");
      const autoLockSelect = document.getElementById("autolock-select");
      if (autoLockSelect) autoLockSelect.value = String(autoLockMinutes);
      document.getElementById("settings-modal").classList.remove("hidden");
      pushModalState();
    };

    window.closeSettingsModal = function () {
      document.getElementById("settings-modal").classList.add("hidden");
      releaseModalState();
      const fab = document.getElementById("floating-add-btn");
      if (fab) fab.classList.remove("hidden");
    };

    window.toggleSettingsAccordion = function (panelId) {
      const panel = document.getElementById(panelId);
      if (panel) panel.classList.toggle("hidden");
    };

    function showSettingsMessage(msg, isError = false) {
      const box = document.getElementById("settings-feedback");
      box.textContent = msg;
      box.className = `p-3 rounded-xl text-xs font-semibold ${
        isError
          ? "bg-red-500/10 border border-red-500/30 text-red-400"
          : "bg-emerald-500/15 border border-emerald-500/30 text-emerald-400"
      }`;
      box.classList.remove("hidden");
    }

    window.handleChangePin = async function () {
      const oldPin = getPinFromGroup("chg-old");
      const newPin = getPinFromGroup("chg-new");
      const cfmPin = getPinFromGroup("chg-cfm");

      if (!/^\d{4}$/.test(oldPin) || !/^\d{4}$/.test(newPin)) {
        showSettingsMessage("Please enter valid 4-digit numeric PINs.", true);
        return;
      }
      if (newPin !== cfmPin) {
        showSettingsMessage("New 4-digit PIN and confirmation do not match.", true);
        return;
      }

      const localPinWrap = await idbGet("device_pin_wrap");
      if (!localPinWrap) {
        showSettingsMessage("No local PIN found. Please re-authenticate.", true);
        return;
      }

      try {
        const dek = await unwrapDEKWithSecret(localPinWrap, oldPin);
        const newPinWrap = await wrapDEKWithSecret(dek, newPin, PBKDF2_PIN_ITERATIONS);
        await idbSet("device_pin_wrap", { ...newPinWrap, failedAttempts: 0 });
        clearPinGroupInputs("chg-old");
        clearPinGroupInputs("chg-new");
        clearPinGroupInputs("chg-cfm");
        showSettingsMessage("Device 4-digit PIN updated without altering your encrypted notes.");
      } catch (_) {
        showSettingsMessage("Current 4-digit PIN is incorrect.", true);
      }
    };

    window.handleChangeMasterPassword = async function () {
      const pin = (document.getElementById("chg-pw-pin").value || "").trim();
      const oldMp = document.getElementById("chg-pw-old").value || "";
      const newMp = document.getElementById("chg-pw-new").value || "";
      const cfmMp = document.getElementById("chg-pw-cfm").value || "";

      if (!/^\d{4}$/.test(pin)) {
        showSettingsMessage("Please enter your current 4-digit Device PIN.", true);
        return;
      }
      if (!oldMp) {
        showSettingsMessage("Please enter your current Master Password.", true);
        return;
      }
      const pwError = validateNewPassword(newMp);
      if (pwError) {
        showSettingsMessage(pwError, true);
        return;
      }
      if (newMp !== cfmMp) {
        showSettingsMessage("New Master Password and confirmation do not match.", true);
        return;
      }
      if (newMp === oldMp) {
        showSettingsMessage("New Master Password purane se alag hona chahiye.", true);
        return;
      }
      if (!navigator.onLine) {
        showSettingsMessage("Master Password badalne ke liye internet chahiye, taaki saare devices ek saath update hon.", true);
        return;
      }
      if (isUnlocking || !activeDEK) return;

      isUnlocking = true;
      let rotationCloudCommitted = false;
      try {
        // 1. Everything already written on this device must be in the cloud first.
        const synced = await flushCloudSync();
        if (!synced) throw new Error("Pehle cloud sync poora hona chahiye. Thodi der baad dobara try karo.");

        // 2. Verify PIN (this device) and old Master Password (against the cloud copy, which is the source of truth).
        const localPinWrap = await idbGet("device_pin_wrap");
        if (!localPinWrap) throw new Error("Vault state missing. Please relogin.");
        try {
          await unwrapDEKWithSecret(localPinWrap, pin);
        } catch (_) {
          throw new Error("Incorrect current 4-digit Device PIN.");
        }
        const remoteEnv = await fetchRemoteVaultDocument();
        if (!remoteEnv) throw new Error("Cloud vault nahi mila.");
        let oldDEK;
        try {
          oldDEK = await unwrapDEKWithSecret(remoteEnv.mpWrap, oldMp);
        } catch (_) {
          throw new Error("Incorrect current Master Password.");
        }

        // 3. Brand-new encryption key + new wrappers (nothing is changed on this device yet).
        const rotatedDEK = await generateNewDEK();
        const newMpWrap = await wrapDEKWithSecret(rotatedDEK, newMp, PBKDF2_MP_ITERATIONS);
        const newPinWrap = await wrapDEKWithSecret(rotatedDEK, pin, PBKDF2_PIN_ITERATIONS);

        const session = sessionToken;
        await queueTask(async () => {
          if (!activeDEK || session !== sessionToken) throw new Error("Vault lock ho gaya. Dobara unlock karke try karo.");
          const startCounter = editCounter;
          const localNotes = JSON.parse(JSON.stringify(notesList));
          const localTombstones = JSON.parse(JSON.stringify(deletedNoteTombstones));
          const baseFps = syncBaseFingerprints;
          const ref = doc(db, VAULT_COLLECTION, VAULT_DOC_ID);
          let committedEnvelope = null;
          let committedPayload = null;

          // 4. Cloud commit FIRST. If this fails, nothing on this device has changed.
          await runTransaction(db, async (transaction) => {
            committedEnvelope = null;
            committedPayload = null;
            const snap = await transaction.get(ref);
            if (!snap.exists()) throw new Error("Cloud vault nahi mila.");
            const remote = snap.data();
            const remotePayload = await decryptEnvelopeStrict(remote, oldDEK);
            const tombstones = mergeTombstoneArrays(localTombstones, remotePayload.tombstones);
            const mergedNotes = await mergeConcurrentNotes(localNotes, remotePayload.notes, baseFps, tombstones);
            const nextRevision = (Number(remote.revision) || 0) + 1;
            const payload = buildVaultPayload(mergedNotes, tombstones, { baseRevision: nextRevision });
            const encrypted = await encryptVaultObject(rotatedDEK, payload);
            if (encrypted.ciphertext.length > MAX_ENCRYPTED_CHARS) throw makeTooLargeError();
            const stamp = Date.now();
            const nextEnvelope = {
              format: "NOTYPAD_V1",
              version: 1,
              revision: nextRevision,
              updatedAt: stamp,
              ciphertext: encrypted.ciphertext,
              iv: encrypted.iv,
              mpWrap: newMpWrap,
              mpWrapUpdatedAt: stamp
            };
            transaction.set(ref, nextEnvelope);
            committedEnvelope = nextEnvelope;
            committedPayload = payload;
          });
          rotationCloudCommitted = true;

          // 5. Cloud is updated: now switch this device to the new key and new PIN wrapper.
          await idbSet("device_pin_wrap", { ...newPinWrap, failedAttempts: 0 });
          await idbSet("encrypted_vault_envelope", { ...committedEnvelope, hasPendingSync: false });
          activeDEK = await toNonExtractable(rotatedDEK);
          await adoptCommitted(committedEnvelope, committedPayload, startCounter);
        });

        document.getElementById("chg-pw-pin").value = "";
        document.getElementById("chg-pw-old").value = "";
        document.getElementById("chg-pw-new").value = "";
        document.getElementById("chg-pw-cfm").value = "";
        showSettingsMessage("Master Password updated aur vault naye encryption key se re-encrypt ho gaya. Doosre devices par naya password ek baar daalna padega.");
      } catch (err) {
        if (err && err.code === "KEY_MISMATCH") {
          showSettingsMessage("Doosre device par Master Password pehle hi badal chuka hai. Is device ko naye password se dobara unlock karna padega.", true);
          handleSyncError(err);
        } else if (rotationCloudCommitted) {
          showSettingsMessage("Cloud par Master Password change commit ho gaya, lekin is device ka local update fail hua. Naya Master Password sambhal kar rakhein; page reload karke naya Master Password use karein. Local storage clear na karein.", true);
        } else {
          showSettingsMessage((err && err.message) || "Failed to update Master Password.", true);
        }
      } finally {
        isUnlocking = false;
      }
    };

    window.handleExportBackup = async function () {
      const localEnv = await idbGet("encrypted_vault_envelope");
      if (!localEnv || !localEnv.ciphertext) {
        showSettingsMessage("No encrypted vault data available to export.", true);
        return;
      }

      const backupObject = {
        app: "NotyPad",
        backupFormatVersion: "NOTYPAD_BACKUP_V1",
        exportedAt: new Date().toISOString(),
        encryption: {
          cipher: "AES-256-GCM",
          kdf: "PBKDF2-SHA256",
          mpWrap: localEnv.mpWrap,
          iv: localEnv.iv
        },
        vaultRevision: localEnv.revision || 1,
        encryptedPayload: localEnv.ciphertext
      };

      const blob = new Blob([JSON.stringify(backupObject, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `NotyPad-Encrypted-Backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      showSettingsMessage("Encrypted backup exported. No passwords, PINs, or plaintext notes were included.");
    };

    window.triggerImportBackupFile = function () {
      const inp = document.getElementById("import-backup-file-input");
      inp.value = "";
      inp.click();
    };

 window.handleImportFileSelected = async function (event) {
      const inputEl = event.target;
      const file = inputEl && inputEl.files && inputEl.files[0];
      if (!file) return;
      if (file.size > 25 * 1024 * 1024) {
        showSettingsMessage("Backup file is too large (maximum 25 MB). Import rejected.", true);
        inputEl.value = "";
        return;
      }

      try {
        const text = await file.text();
        const parsed = JSON.parse(text);

        if (
          !parsed ||
          parsed.app !== "NotyPad" ||
          parsed.backupFormatVersion !== "NOTYPAD_BACKUP_V1" ||
          !parsed.encryptedPayload ||
          !parsed.encryption ||
          !parsed.encryption.mpWrap ||
          !parsed.encryption.iv
        ) {
          showSettingsMessage("Invalid or unsupported backup format. Import rejected.", true);
          inputEl.value = "";
          return;
        }

        pendingImportData = parsed;
        document.getElementById("import-file-summary").textContent =
          `File: ${file.name} • Exported: ${parsed.exportedAt || "Unknown"}. Existing notes will be safely merged without deleting any data.`;
        document.getElementById("import-mp-input").value = "";
        document.getElementById("import-confirm-panel").classList.remove("hidden");
        inputEl.value = "";
      } catch (_) {
        inputEl.value = "";
        showSettingsMessage("Corrupted backup JSON file. Could not read backup.", true);
      }
    };

    window.cancelImportBackup = function () {
      pendingImportData = null;
      document.getElementById("import-confirm-panel").classList.add("hidden");
    };

    window.confirmAndExecuteImport = async function () {
      if (!pendingImportData) return;
      const mp = document.getElementById("import-mp-input").value || "";
      if (!mp) {
        showSettingsMessage("Please enter the Master Password for this backup file.", true);
        return;
      }

      try {
        const backupDEK = await unwrapDEKWithSecret(pendingImportData.encryption.mpWrap, mp);
        const rawDecryptedObj = await decryptVaultObject(
          backupDEK,
          pendingImportData.encryptedPayload,
          pendingImportData.encryption.iv
        );
        const validatedBackup = validateDecryptedVault(rawDecryptedObj);
        const importedNotes = validatedBackup.notes;

        const existingMap = new Map();
        notesList.forEach((n) => existingMap.set(sanitizeId(n.id), n));

        const tombstonedIds = new Set(deletedNoteTombstones.map((t) => sanitizeId(t.id)));
        const now = Date.now();

        for (const impNote of importedNotes) {
          const cleanId = sanitizeId(impNote.id);
          const fp = await fingerprintNote(impNote);
          const restoredId = cleanId + "_restored_" + fp.slice(0, 12);

          const existingOrig = existingMap.get(cleanId);
          const existingRestored = existingMap.get(restoredId);

          if (existingOrig) {
            const sameContent =
              existingOrig.title === impNote.title &&
              existingOrig.content === impNote.content &&
              JSON.stringify(existingOrig.items || []) === JSON.stringify(impNote.items || []);

            if (sameContent) {
              if (existingOrig.isTrashed && !impNote.isTrashed) {
                existingMap.set(cleanId, {
                  ...existingOrig,
                  isTrashed: false,
                  trashedAt: null,
                  updatedAt: now
                });
              }
            } else if (!existingRestored && !tombstonedIds.has(restoredId)) {
              existingMap.set(restoredId, {
                ...impNote,
                id: restoredId,
                title: `${impNote.title} (Imported Copy)`,
                isTrashed: false,
                trashedAt: null,
                isPinned: false,
                updatedAt: now
              });
            }
          } else if (!existingRestored) {
            deletedNoteTombstones = deletedNoteTombstones.filter((t) => sanitizeId(t.id) !== restoredId);
            existingMap.set(restoredId, {
              ...impNote,
              id: restoredId,
              isTrashed: Boolean(impNote.isTrashed),
              updatedAt: now
            });
          }
        }

        notesList = applyTombstones(Array.from(existingMap.values()), deletedNoteTombstones);
        searchTextCache.clear();
        pendingImportData = null;
        document.getElementById("import-confirm-panel").classList.add("hidden");
        renderAllNotes();
        await persistVaultChanges();
        showSettingsMessage(`Backup restored and merged safely (${importedNotes.length} items processed).`);
      } catch (_) {
        showSettingsMessage("Could not decrypt backup. Incorrect Master Password or corrupted ciphertext.", true);
      }
    };
    // ============================================================================
    // 18. PIN INPUT BOXES, PASSWORD TOGGLE, SERVICE WORKER, BOOT
    // ============================================================================
    document.querySelectorAll(".pin-box").forEach((box) => {
      box.addEventListener("input", (e) => {
        const val = e.target.value.replace(/\D/g, "");
        e.target.value = val.slice(-1);
        if (e.target.value) {
          const group = e.target.getAttribute("data-pin-group");
          const idx = parseInt(e.target.getAttribute("data-index"), 10);
          const next = document.querySelector(`input[data-pin-group="${group}"][data-index="${idx + 1}"]`);
          if (next) next.focus();
        }
      });

      box.addEventListener("paste", (e) => {
        const digits = (e.clipboardData || window.clipboardData)?.getData("text")?.replace(/\D/g, "") || "";
        if (!digits) return;
        e.preventDefault();
        const group = e.currentTarget.getAttribute("data-pin-group");
        const start = Number(e.currentTarget.getAttribute("data-index")) || 0;
        const fields = Array.from(document.querySelectorAll(`input[data-pin-group="${group}"]`));
        for (let i = start; i < fields.length; i++) fields[i].value = digits[i - start] || "";
        fields[Math.min(fields.length - 1, start + digits.length - 1)]?.focus();
      });

      box.addEventListener("keydown", (e) => {
        if (e.key === "Backspace" && !e.target.value) {
          const group = e.target.getAttribute("data-pin-group");
          const idx = parseInt(e.target.getAttribute("data-index"), 10);
          const prev = document.querySelector(`input[data-pin-group="${group}"][data-index="${idx - 1}"]`);
          if (prev) {
            prev.focus();
            prev.value = "";
          }
        }
      });
    });

    window.togglePasswordVisibility = function (inputId) {
      const inp = document.getElementById(inputId);
      if (!inp) return;
      inp.type = inp.type === "password" ? "text" : "password";
    };

    document.querySelectorAll(".pin-box").forEach((box) => {
      const group = (box.getAttribute("data-pin-group") || "pin").replace(/-/g, " ");
      const position = parseInt(box.getAttribute("data-index"), 10) + 1;
      box.setAttribute("aria-label", `${group} digit ${position}`);
    });

    // ============================================================================
    // 19. SERVICE WORKER REGISTRATION FOR OFFLINE PWA
    // ============================================================================
    if ("serviceWorker" in navigator && window.location.protocol.startsWith("http")) {
      window.addEventListener("load", () => {
        navigator.serviceWorker.register("./service-worker.js", { scope: "./", updateViaCache: "none" }).catch(() => {});
      });
    }

    window.__ntpBooted = true;
    const bootErrorOverlay = document.getElementById("boot-error");
    if (bootErrorOverlay) bootErrorOverlay.remove();
