(function () {
  "use strict";

  // --- Constants (matching Android APK v1.3 parity) ---
  const DB_NAME = "chalice_audiobook_pwa_v1";
  const DB_VERSION = 1;
  const PREFS_KEY = "chalice_pwa_prefs_v1";
  const POSITIONS_KEY = "chalice_pwa_positions_v1";
  const TIP_DISMISSED_KEY = "chalice_pwa_ios_tip_dismissed";

  const SPEEDS = [0.85, 0.95, 1.0, 1.1, 1.25, 1.5];
  const SLEEPS = ["off", "15", "30", "eoc"];
  const SLEEP_LABELS = {
    off: "Sleep: Off",
    "15": "Sleep: 15m",
    "30": "Sleep: 30m",
    eoc: "Sleep: End Ch."
  };

  const CHAPTER_GAP_S = 3.0;
  const PART_GAP_S = 4.5;
  const SMART_REWIND_PAUSE_MS = 30000;
  const SMART_REWIND_BACK_S = 2.0;
  const STREAM_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB streaming chunks for low-RAM iPhone ZIP import

  // --- DOM Elements ---
  const zipFileInput = document.getElementById("zipFileInput");
  const libraryView = document.getElementById("libraryView");
  const readerView = document.getElementById("readerView");
  const partsContainer = document.getElementById("partsContainer");
  const storageNote = document.getElementById("storageNote");
  const iosInstallTip = document.getElementById("iosInstallTip");
  const dismissTipBtn = document.getElementById("dismissTipBtn");

  const importBanner = document.getElementById("importBanner");
  const importBannerText = document.getElementById("importBannerText");
  const importProgressWrap = document.getElementById("importProgressWrap");
  const importProgressFill = document.getElementById("importProgressFill");

  const continueCard = document.getElementById("continueCard");
  const continueTitle = document.getElementById("continueTitle");
  const continueSub = document.getElementById("continueSub");
  const continueBtn = document.getElementById("continueBtn");
  const addPartBtn = document.getElementById("addPartBtn");
  const manageBtn = document.getElementById("manageBtn");

  const backBtn = document.getElementById("backBtn");
  const readerHeaderLabel = document.getElementById("readerHeaderLabel");
  const readerArticle = document.getElementById("readerArticle");
  const fontDownBtn = document.getElementById("fontDownBtn");
  const fontUpBtn = document.getElementById("fontUpBtn");
  const followBtn = document.getElementById("followBtn");
  const themeBtn = document.getElementById("themeBtn");
  const metaThemeColor = document.getElementById("metaThemeColor");

  const playerDock = document.getElementById("playerDock");
  const seekBar = document.getElementById("seekBar");
  const elapsedTime = document.getElementById("elapsedTime");
  const remainingTime = document.getElementById("remainingTime");
  const prevChBtn = document.getElementById("prevChBtn");
  const rew15Btn = document.getElementById("rew15Btn");
  const playPauseBtn = document.getElementById("playPauseBtn");
  const fwd15Btn = document.getElementById("fwd15Btn");
  const nextChBtn = document.getElementById("nextChBtn");
  const dockTitle = document.getElementById("dockTitle");
  const speedBtn = document.getElementById("speedBtn");
  const sleepBtn = document.getElementById("sleepBtn");
  const audioEl = document.getElementById("audioPlayer");

  // --- Runtime State ---
  let db = null;
  let opfsAudioDir = null; // FileSystemDirectoryHandle when OPFS createWritable is supported
  let installedParts = []; // sorted array of part manifests
  let prefs = loadLocalJson(PREFS_KEY, {
    theme: "dark",
    fontSize: 19,
    follow: true,
    speed: 1.0,
    lastPartNum: 0,
    lastChapterId: ""
  });
  let positions = loadLocalJson(POSITIONS_KEY, {});

  let manageMode = false;
  let isImporting = false;
  let openPartNum = null;
  let openChapterId = null;
  let readerHistoryPushed = false;
  let beatEls = [];
  let activeBeatIdx = -1;
  let isSeeking = false;

  // Player state
  let currentChapter = null; // { part, partTitle, id, label, title, durationS }
  let currentBlobUrl = null;
  let pendingSeekSec = null;
  let pausedAtMs = 0;
  let sleepMode = "off";
  let sleepDeadlineMs = 0;
  let lastPersistMs = 0;
  let lastMediaPosUpdateMs = 0;
  let wakeLockSentinel = null;

  // Locked-screen gapless silence bridge state
  const silence30Url = createSilentWavBlobUrl(CHAPTER_GAP_S);
  const silence45Url = createSilentWavBlobUrl(PART_GAP_S);
  let inGapBridge = false;
  let gapTargetPreload = null; // { chapter, blobUrl }
  let nextChapterPreload = null; // { chapter, blobUrl }
  let preloadToken = 0;

  // --- Utilities ---
  function loadLocalJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) || fallback : fallback;
    } catch {
      return fallback;
    }
  }

  function savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {}
  }

  function savePositionsMap() {
    try {
      localStorage.setItem(POSITIONS_KEY, JSON.stringify(positions));
    } catch {}
  }

  function fmtTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "0:00";
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
    return `${m}:${String(r).padStart(2, "0")}`;
  }

  function fmtDurLabel(sec) {
    if (!sec) return "";
    const m = Math.max(1, Math.round(sec / 60));
    return `${m} min`;
  }

  function createSilentWavBlobUrl(seconds) {
    const sampleRate = 8000;
    const numSamples = Math.max(1, Math.round(sampleRate * seconds));
    const dataBytes = numSamples * 2;
    const buf = new ArrayBuffer(44 + dataBytes);
    const v = new DataView(buf);
    const writeAscii = (off, str) => {
      for (let i = 0; i < str.length; i++) v.setUint8(off + i, str.charCodeAt(i));
    };
    writeAscii(0, "RIFF");
    v.setUint32(4, 36 + dataBytes, true);
    writeAscii(8, "WAVE");
    writeAscii(12, "fmt ");
    v.setUint32(16, 16, true); // PCM chunk size
    v.setUint16(20, 1, true);  // PCM format
    v.setUint16(22, 1, true);  // Mono
    v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * 2, true);
    v.setUint16(32, 2, true);  // Block align
    v.setUint16(34, 16, true); // 16-bit
    writeAscii(36, "data");
    v.setUint32(40, dataBytes, true);
    return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  }

  function isIosDevice() {
    const ua = navigator.userAgent || "";
    const iOS = /iPad|iPhone|iPod/.test(ua);
    const iPadOS = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
    return iOS || iPadOS;
  }

  function isStandalonePwa() {
    if (window.navigator.standalone === true) return true;
    if (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) return true;
    return false;
  }

  function showToast(msg, isError, progressPct) {
    importBannerText.textContent = msg;
    importBanner.style.display = "block";
    importBanner.style.borderColor = isError ? "#b83b3b" : "#786f63";
    if (typeof progressPct === "number" && progressPct >= 0) {
      importProgressWrap.style.display = "block";
      importProgressFill.style.width = `${Math.max(0, Math.min(100, progressPct))}%`;
    } else {
      importProgressWrap.style.display = "none";
      importProgressFill.style.width = "0%";
    }
  }

  // --- IndexedDB & OPFS On-Device Storage ---
  function openDatabase() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains("parts")) {
          d.createObjectStore("parts", { keyPath: "part" });
        }
        if (!d.objectStoreNames.contains("chapters")) {
          d.createObjectStore("chapters");
        }
        if (!d.objectStoreNames.contains("audio_blobs")) {
          d.createObjectStore("audio_blobs");
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("IndexedDB unavailable"));
    });
  }

  function idbGet(storeName, key) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function idbGetAll(storeName) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  function idbPut(storeName, value, key) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      const req = key !== undefined
        ? tx.objectStore(storeName).put(value, key)
        : tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
    });
  }

  function idbDelete(storeName, key) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function probeOpfsDirectory() {
    if (!navigator.storage || typeof navigator.storage.getDirectory !== "function") {
      return null;
    }
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle("chalice_audio", { create: true });
      const probe = await dir.getFileHandle("_probe_write", { create: true });
      if (typeof probe.createWritable !== "function") {
        try { await dir.removeEntry("_probe_write"); } catch {}
        return null;
      }
      const w = await probe.createWritable();
      await w.write(new Uint8Array([1]));
      await w.close();
      await dir.removeEntry("_probe_write");
      return dir;
    } catch {
      return null;
    }
  }

  function opfsFileName(partNum, chId) {
    return `part${partNum}_${chId}.mp3`;
  }

  async function writeAudioToStorage(partNum, chId, blobOrBytes) {
    const blob = blobOrBytes instanceof Blob ? blobOrBytes : new Blob([blobOrBytes], { type: "audio/mpeg" });
    if (opfsAudioDir) {
      const fname = opfsFileName(partNum, chId);
      const fh = await opfsAudioDir.getFileHandle(fname, { create: true });
      const writable = await fh.createWritable();
      try {
        for (let off = 0; off < blob.size; off += STREAM_CHUNK_BYTES) {
          const slice = blob.slice(off, Math.min(blob.size, off + STREAM_CHUNK_BYTES));
          await writable.write(slice);
        }
        await writable.close();
        return "opfs";
      } catch (err) {
        try { await writable.abort(); } catch {}
        throw err;
      }
    }
    const ab = await blob.arrayBuffer();
    await idbPut("audio_blobs", ab, `${partNum}:${chId}`);
    return "idb";
  }

  async function createChapterAudioBlobUrl(partNum, chId) {
    if (opfsAudioDir) {
      try {
        const fh = await opfsAudioDir.getFileHandle(opfsFileName(partNum, chId));
        const file = await fh.getFile();
        return URL.createObjectURL(new Blob([file], { type: "audio/mpeg" }));
      } catch {
        // Fall through to IndexedDB lookup if stored before OPFS became available
      }
    }
    const raw = await idbGet("audio_blobs", `${partNum}:${chId}`);
    if (!raw) throw new Error(`Missing stored audio for ${chId}`);
    const blob = raw instanceof Blob ? raw : new Blob([raw], { type: "audio/mpeg" });
    return URL.createObjectURL(blob);
  }

  async function deleteStoredChapterAssets(partNum, chId) {
    if (opfsAudioDir) {
      try { await opfsAudioDir.removeEntry(opfsFileName(partNum, chId)); } catch {}
    }
    try { await idbDelete("audio_blobs", `${partNum}:${chId}`); } catch {}
    try { await idbDelete("chapters", `${partNum}:${chId}`); } catch {}
  }

  async function refreshInstalledParts() {
    const all = await idbGetAll("parts");
    all.sort((a, b) => (a.part || 999) - (b.part || 999));
    installedParts = all;
    await updateStorageNote();
  }

  async function updateStorageNote() {
    if (!storageNote) return;
    if (!installedParts.length) {
      storageNote.textContent = "All imported audio and text stay 100% private on this device — nothing is uploaded.";
      return;
    }
    let sizeLabel = "";
    if (navigator.storage && typeof navigator.storage.estimate === "function") {
      try {
        const est = await navigator.storage.estimate();
        if (est && est.usage > 0) {
          const mb = Math.round(est.usage / (1024 * 1024));
          if (mb > 0) sizeLabel = ` · ${mb} MB stored offline`;
        }
      } catch {}
    }
    const pWord = installedParts.length === 1 ? "Part" : "Parts";
    storageNote.textContent = `${installedParts.length} ${pWord} saved on this device${sizeLabel}`;
  }

  // --- Pure-JS RFC 1951 Raw Deflate Fallback + DecompressionStream ---
  const FIXED_LIT_LEN = (() => {
    const lens = new Uint8Array(288);
    for (let i = 0; i <= 143; i++) lens[i] = 8;
    for (let i = 144; i <= 255; i++) lens[i] = 9;
    for (let i = 256; i <= 279; i++) lens[i] = 7;
    for (let i = 280; i <= 287; i++) lens[i] = 8;
    return buildHuffmanTable(lens, 288);
  })();

  const FIXED_DIST = (() => {
    const lens = new Uint8Array(32);
    lens.fill(5);
    return buildHuffmanTable(lens, 32);
  })();

  const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
  const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
  const CL_ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];

  function buildHuffmanTable(lengths, count) {
    let maxBits = 0;
    for (let i = 0; i < count; i++) {
      if (lengths[i] > maxBits) maxBits = lengths[i];
    }
    if (maxBits === 0) return { maxBits: 1, table: new Int32Array(2) };
    const blCount = new Uint16Array(maxBits + 1);
    for (let i = 0; i < count; i++) {
      if (lengths[i] > 0) blCount[lengths[i]]++;
    }
    const nextCode = new Uint16Array(maxBits + 1);
    let code = 0;
    for (let bits = 1; bits <= maxBits; bits++) {
      code = (code + blCount[bits - 1]) << 1;
      nextCode[bits] = code;
    }
    const table = new Int32Array(1 << maxBits);
    table.fill(-1);
    for (let sym = 0; sym < count; sym++) {
      const len = lengths[sym];
      if (len === 0) continue;
      const c = nextCode[len]++;
      // Reverse bit order for LSB-first DEFLATE bitstream lookup
      let rev = 0;
      for (let b = 0; b < len; b++) {
        rev = (rev << 1) | ((c >> b) & 1);
      }
      const step = 1 << len;
      const entry = (sym << 5) | len;
      for (let idx = rev; idx < table.length; idx += step) {
        table[idx] = entry;
      }
    }
    return { maxBits, table };
  }

  function inflateRawFallback(src, expectedSize) {
    let bytePos = 0;
    let bitBuf = 0;
    let bitCnt = 0;

    let out = new Uint8Array(expectedSize > 0 ? expectedSize : Math.max(4096, src.length * 3));
    let outPos = 0;

    function ensureOut(need) {
      if (outPos + need <= out.length) return;
      let nextLen = out.length * 2;
      while (nextLen < outPos + need) nextLen *= 2;
      const grown = new Uint8Array(nextLen);
      grown.set(out.subarray(0, outPos));
      out = grown;
    }

    function readBits(n) {
      while (bitCnt < n) {
        if (bytePos >= src.length) throw new Error("Unexpected EOF in deflate stream");
        bitBuf |= src[bytePos++] << bitCnt;
        bitCnt += 8;
      }
      const val = bitBuf & ((1 << n) - 1);
      bitBuf >>>= n;
      bitCnt -= n;
      return val;
    }

    function readSym(huff) {
      while (bitCnt < huff.maxBits) {
        if (bytePos < src.length) {
          bitBuf |= src[bytePos++] << bitCnt;
          bitCnt += 8;
        } else {
          break;
        }
      }
      const entry = huff.table[bitBuf & ((1 << huff.maxBits) - 1)];
      if (entry < 0) throw new Error("Invalid Huffman code in deflate stream");
      const len = entry & 31;
      if (bitCnt < len) throw new Error("Truncated Huffman code in deflate stream");
      bitBuf >>>= len;
      bitCnt -= len;
      return entry >>> 5;
    }

    let bfinal = 0;
    while (!bfinal) {
      bfinal = readBits(1);
      const btype = readBits(2);
      if (btype === 0) {
        // Uncompressed block
        bitBuf = 0;
        bitCnt = 0;
        if (bytePos + 4 > src.length) throw new Error("Truncated uncompressed deflate block");
        const len = src[bytePos] | (src[bytePos + 1] << 8);
        const nlen = src[bytePos + 2] | (src[bytePos + 3] << 8);
        bytePos += 4;
        if ((len ^ 0xffff) !== nlen) throw new Error("Corrupt uncompressed block length");
        ensureOut(len);
        out.set(src.subarray(bytePos, bytePos + len), outPos);
        bytePos += len;
        outPos += len;
      } else if (btype === 1 || btype === 2) {
        let litLenTable = FIXED_LIT_LEN;
        let distTable = FIXED_DIST;
        if (btype === 2) {
          const hlit = readBits(5) + 257;
          const hdist = readBits(5) + 1;
          const hclen = readBits(4) + 4;
          const clLens = new Uint8Array(19);
          for (let i = 0; i < hclen; i++) clLens[CL_ORDER[i]] = readBits(3);
          const clTable = buildHuffmanTable(clLens, 19);

          const total = hlit + hdist;
          const allLens = new Uint8Array(total);
          let idx = 0;
          while (idx < total) {
            const sym = readSym(clTable);
            if (sym < 16) {
              allLens[idx++] = sym;
            } else if (sym === 16) {
              if (idx === 0) throw new Error("Invalid repeat in dynamic Huffman header");
              const rep = readBits(2) + 3;
              const prev = allLens[idx - 1];
              for (let r = 0; r < rep; r++) allLens[idx++] = prev;
            } else if (sym === 17) {
              idx += readBits(3) + 3;
            } else {
              idx += readBits(7) + 11;
            }
          }
          litLenTable = buildHuffmanTable(allLens.subarray(0, hlit), hlit);
          distTable = buildHuffmanTable(allLens.subarray(hlit), hdist);
        }

        while (true) {
          const sym = readSym(litLenTable);
          if (sym === 256) break;
          if (sym < 256) {
            ensureOut(1);
            out[outPos++] = sym;
          } else {
            const lIdx = sym - 257;
            const length = LEN_BASE[lIdx] + (LEN_EXTRA[lIdx] ? readBits(LEN_EXTRA[lIdx]) : 0);
            const dSym = readSym(distTable);
            const dist = DIST_BASE[dSym] + (DIST_EXTRA[dSym] ? readBits(DIST_EXTRA[dSym]) : 0);
            if (dist > outPos) throw new Error("Invalid back-reference distance in deflate stream");
            ensureOut(length);
            for (let k = 0; k < length; k++) {
              out[outPos] = out[outPos - dist];
              outPos++;
            }
          }
        }
      } else {
        throw new Error("Invalid deflate block type");
      }
    }
    return out.subarray(0, outPos);
  }

  async function decompressDeflateSlice(blobSlice, uncompSize) {
    if (typeof DecompressionStream === "function") {
      try {
        const ds = new DecompressionStream("deflate-raw");
        const stream = blobSlice.stream().pipeThrough(ds);
        const ab = await new Response(stream).arrayBuffer();
        return new Uint8Array(ab);
      } catch {
        // Fall through to pure-JS RFC 1951 decoder
      }
    }
    const raw = new Uint8Array(await blobSlice.arrayBuffer());
    return inflateRawFallback(raw, uncompSize);
  }

  // --- Streaming ZIP Central Directory Reader (zero full-archive RAM copy) ---
  function readUint64LE(view, offset) {
    const lo = view.getUint32(offset, true);
    const hi = view.getUint32(offset + 4, true);
    return hi * 4294967296 + lo;
  }

  async function parseZipDirectory(file) {
    if (!file || file.size < 22) {
      throw new Error("Selected file is not a valid .zip archive");
    }
    const tailLen = Math.min(file.size, 65558 + 20);
    const tailStart = file.size - tailLen;
    const tailBuf = await file.slice(tailStart, file.size).arrayBuffer();
    const tailView = new DataView(tailBuf);

    let eocdPos = -1;
    for (let pos = tailView.byteLength - 22; pos >= 0; pos--) {
      if (tailView.getUint32(pos, true) === 0x06054b50) {
        const commentLen = tailView.getUint16(pos + 20, true);
        if (pos + 22 + commentLen <= tailView.byteLength) {
          eocdPos = pos;
          break;
        }
      }
    }
    if (eocdPos < 0) {
      throw new Error("Could not find ZIP directory (file may be incomplete or not a .zip)");
    }

    let cdSize = tailView.getUint32(eocdPos + 12, true);
    let cdOffset = tailView.getUint32(eocdPos + 16, true);

    // Check ZIP64 EOCD locator immediately preceding EOCD
    if ((cdOffset === 0xffffffff || cdSize === 0xffffffff) && eocdPos >= 20) {
      const locPos = eocdPos - 20;
      if (tailView.getUint32(locPos, true) === 0x07064b50) {
        const z64Offset = readUint64LE(tailView, locPos + 8);
        const z64Buf = await file.slice(z64Offset, z64Offset + 56).arrayBuffer();
        const z64View = new DataView(z64Buf);
        if (z64View.getUint32(0, true) === 0x06064b50) {
          cdSize = readUint64LE(z64View, 40);
          cdOffset = readUint64LE(z64View, 48);
        }
      }
    }

    const cdBuf = await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
    const cdView = new DataView(cdBuf);
    const cdBytes = new Uint8Array(cdBuf);
    const decoder = new TextDecoder("utf-8");
    const entries = new Map();

    let ptr = 0;
    while (ptr + 46 <= cdView.byteLength) {
      if (cdView.getUint32(ptr, true) !== 0x02014b50) break;
      const method = cdView.getUint16(ptr + 10, true);
      let compSize = cdView.getUint32(ptr + 20, true);
      let uncompSize = cdView.getUint32(ptr + 24, true);
      const nameLen = cdView.getUint16(ptr + 28, true);
      const extraLen = cdView.getUint16(ptr + 30, true);
      const commentLen = cdView.getUint16(ptr + 32, true);
      let localOffset = cdView.getUint32(ptr + 42, true);

      const rawName = decoder.decode(cdBytes.subarray(ptr + 46, ptr + 46 + nameLen));
      const normName = rawName.replace(/\\/g, "/");

      // Parse ZIP64 extra field (0x0001) if any field overflowed 32-bit
      if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
        let ePtr = ptr + 46 + nameLen;
        const eEnd = ePtr + extraLen;
        while (ePtr + 4 <= eEnd && ePtr + 4 <= cdView.byteLength) {
          const headerId = cdView.getUint16(ePtr, true);
          const dataSize = cdView.getUint16(ePtr + 2, true);
          ePtr += 4;
          if (headerId === 0x0001) {
            let zPtr = ePtr;
            if (uncompSize === 0xffffffff && zPtr + 8 <= ePtr + dataSize) {
              uncompSize = readUint64LE(cdView, zPtr);
              zPtr += 8;
            }
            if (compSize === 0xffffffff && zPtr + 8 <= ePtr + dataSize) {
              compSize = readUint64LE(cdView, zPtr);
              zPtr += 8;
            }
            if (localOffset === 0xffffffff && zPtr + 8 <= ePtr + dataSize) {
              localOffset = readUint64LE(cdView, zPtr);
            }
            break;
          }
          ePtr += dataSize;
        }
      }

      if (!normName.endsWith("/")) {
        if (normName.startsWith("/") || normName.includes("..") || normName.includes(":")) {
          throw new Error(`Unsafe path in archive: ${normName}`);
        }
        entries.set(normName, {
          name: normName,
          method,
          compSize,
          uncompSize,
          localOffset
        });
      }
      ptr += 46 + nameLen + extraLen + commentLen;
    }

    return entries;
  }

  async function getZipEntryPayloadSlice(file, entry) {
    const hdrBuf = await file.slice(entry.localOffset, entry.localOffset + 30).arrayBuffer();
    if (hdrBuf.byteLength < 30) throw new Error(`Truncated ZIP entry header for ${entry.name}`);
    const hdrView = new DataView(hdrBuf);
    if (hdrView.getUint32(0, true) !== 0x04034b50) {
      throw new Error(`Invalid local ZIP signature for ${entry.name}`);
    }
    const nameLen = hdrView.getUint16(26, true);
    const extraLen = hdrView.getUint16(28, true);
    const dataStart = entry.localOffset + 30 + nameLen + extraLen;
    const dataEnd = dataStart + entry.compSize;
    if (dataEnd > file.size) {
      throw new Error(`Archive entry ${entry.name} extends past end of file`);
    }
    return file.slice(dataStart, dataEnd);
  }

  async function readZipEntryText(file, entry) {
    const slice = await getZipEntryPayloadSlice(file, entry);
    let bytes;
    if (entry.method === 0) {
      bytes = new Uint8Array(await slice.arrayBuffer());
    } else if (entry.method === 8) {
      bytes = await decompressDeflateSlice(slice, entry.uncompSize);
    } else {
      throw new Error(`Unsupported ZIP compression method (${entry.method}) in ${entry.name}`);
    }
    return new TextDecoder("utf-8").decode(bytes);
  }

  async function extractZipEntryAudioSource(file, entry) {
    const slice = await getZipEntryPayloadSlice(file, entry);
    if (entry.method === 0) {
      // Zero-RAM disk-backed Blob slice (standard package_part.py ZIP_STORED layout)
      return new Blob([slice], { type: "audio/mpeg" });
    }
    if (entry.method === 8) {
      const bytes = await decompressDeflateSlice(slice, entry.uncompSize);
      return new Blob([bytes], { type: "audio/mpeg" });
    }
    throw new Error(`Unsupported ZIP compression method (${entry.method}) in ${entry.name}`);
  }

  // --- Import Part .zip Workflow ---
  async function importPartZipFile(file) {
    if (!file || isImporting) return;
    isImporting = true;
    addPartBtn.disabled = true;
    showToast(`Reading ${file.name}...`, false, 2);

    try {
      if (navigator.storage && typeof navigator.storage.persist === "function") {
        try { await navigator.storage.persist(); } catch {}
      }

      const entries = await parseZipDirectory(file);
      const partJsonEntry = entries.get("part.json");
      if (!partJsonEntry) {
        throw new Error("Archive is missing part.json (make sure you selected a Chalice Part .zip)");
      }

      const partManifest = JSON.parse(await readZipEntryText(file, partJsonEntry));
      const partNum = Number(partManifest.part);
      const partTitle = String(partManifest.part_title || `Part ${partNum}`);
      const chapters = Array.isArray(partManifest.chapters) ? partManifest.chapters : [];

      if (!Number.isInteger(partNum) || partNum <= 0 || !chapters.length) {
        throw new Error("Part archive contains no valid chapters");
      }

      // Verify all chapter entries exist before writing anything
      for (const ch of chapters) {
        const aPath = String(ch.audio || "").replace(/\\/g, "/");
        const tPath = String(ch.text || "").replace(/\\/g, "/");
        if (!ch.id || !entries.has(aPath) || !entries.has(tPath)) {
          throw new Error(`Archive is missing audio or text for ${ch.id || "a chapter"}`);
        }
      }

      // Check if replacing an existing version of this Part so stale chapters get cleaned up
      const previousPart = installedParts.find((p) => p.part === partNum);
      const newIds = new Set(chapters.map((c) => c.id));

      const stagedChapters = [];
      let audioBackend = opfsAudioDir ? "opfs" : "idb";

      for (let i = 0; i < chapters.length; i++) {
        const ch = chapters[i];
        const pct = Math.round(((i + 0.2) / chapters.length) * 92) + 4;
        showToast(`Importing ${partTitle} (${i + 1} / ${chapters.length}: ${ch.label})...`, false, pct);

        const textEntry = entries.get(String(ch.text).replace(/\\/g, "/"));
        const chPayload = JSON.parse(await readZipEntryText(file, textEntry));
        stagedChapters.push({ id: ch.id, data: chPayload });

        const audioEntry = entries.get(String(ch.audio).replace(/\\/g, "/"));
        const audioBlob = await extractZipEntryAudioSource(file, audioEntry);
        audioBackend = await writeAudioToStorage(partNum, ch.id, audioBlob);
      }

      for (const item of stagedChapters) {
        await idbPut("chapters", item.data, `${partNum}:${item.id}`);
      }

      await idbPut("parts", {
        part: partNum,
        part_title: partTitle,
        chapters: chapters.map((c) => ({
          id: c.id,
          label: c.label,
          title: c.title,
          duration_s: Number(c.duration_s || 0),
          audio: c.audio,
          text: c.text
        })),
        audioBackend,
        importedAt: Date.now()
      });

      if (previousPart && Array.isArray(previousPart.chapters)) {
        for (const oldCh of previousPart.chapters) {
          if (!newIds.has(oldCh.id)) {
            await deleteStoredChapterAssets(partNum, oldCh.id);
          }
        }
      }

      await refreshInstalledParts();
      invalidateNextPreload();
      if (!currentChapter) {
        await restoreLastPlayedIfIdle();
      } else {
        schedulePreloadNextChapter();
      }

      showToast(`Added ${partTitle} (${chapters.length} chapters). Ready offline.`, false);
      renderLibrary();
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      showToast(`Import failed: ${msg}`, true);
    } finally {
      isImporting = false;
      addPartBtn.disabled = false;
      zipFileInput.value = "";
    }
  }

  async function removePartFromDevice(partNum) {
    const target = installedParts.find((p) => p.part === partNum);
    if (!target) return;

    if (currentChapter && currentChapter.part === partNum) {
      stopAndClearActivePlayer();
    }
    invalidateNextPreload();

    for (const ch of target.chapters || []) {
      await deleteStoredChapterAssets(partNum, ch.id);
    }
    await idbDelete("parts", partNum);
    await refreshInstalledParts();

    if (openPartNum === partNum) {
      showLibraryView(true);
    } else {
      renderLibrary();
    }
    if (!currentChapter && installedParts.length) {
      await restoreLastPlayedIfIdle();
      renderLibrary();
    }
  }

  // --- Ordered Catalog & Resume Logic (matching PartLibrary.java) ---
  function getOrderedChapters() {
    const list = [];
    for (const p of installedParts) {
      for (const ch of p.chapters || []) {
        list.push({
          part: p.part,
          partTitle: p.part_title,
          id: ch.id,
          label: ch.label,
          title: ch.title,
          durationS: Number(ch.duration_s || 0)
        });
      }
    }
    return list;
  }

  function findChapterRef(partNum, chId) {
    const ordered = getOrderedChapters();
    for (const r of ordered) {
      if (r.part === partNum && r.id === chId) return r;
    }
    for (const r of ordered) {
      if (r.id === chId) return r;
    }
    return null;
  }

  function recordPosition(partNum, chId, posMs, durMs) {
    if (!chId) return;
    const safePos = Math.max(0, Math.floor(posMs));
    const safeDur = Math.max(0, Math.floor(durMs));
    const completed = safeDur > 0 && safePos >= safeDur - 2500;
    positions[chId] = {
      pos_ms: safePos,
      dur_ms: safeDur,
      completed,
      updated: Date.now()
    };
    if (partNum > 0) prefs.lastPartNum = partNum;
    prefs.lastChapterId = chId;
    savePositionsMap();
    savePrefs();
  }

  function getResumeState() {
    const ordered = getOrderedChapters();
    if (!ordered.length) return null;

    let matchIdx = -1;
    if (prefs.lastChapterId) {
      matchIdx = ordered.findIndex(
        (r) => r.id === prefs.lastChapterId && (!prefs.lastPartNum || r.part === prefs.lastPartNum)
      );
      if (matchIdx < 0) {
        matchIdx = ordered.findIndex((r) => r.id === prefs.lastChapterId);
      }
    }
    if (matchIdx < 0) {
      let bestUpdated = 0;
      ordered.forEach((r, idx) => {
        const entry = positions[r.id];
        if (entry && (entry.updated || 0) > bestUpdated) {
          bestUpdated = entry.updated;
          matchIdx = idx;
        }
      });
    }
    if (matchIdx < 0) {
      return { chapter: ordered[0], posMs: 0 };
    }

    const cur = ordered[matchIdx];
    const entry = positions[cur.id];
    let durMs = cur.durationS * 1000;
    let posMs = 0;
    let completed = false;
    if (entry) {
      posMs = Math.max(0, Number(entry.pos_ms || 0));
      if (entry.dur_ms > 0) durMs = Number(entry.dur_ms);
      completed = Boolean(entry.completed) || (durMs > 0 && posMs >= durMs - 2500);
    }
    if (completed && matchIdx + 1 < ordered.length) {
      return { chapter: ordered[matchIdx + 1], posMs: 0 };
    }
    if (completed) posMs = 0;
    return { chapter: cur, posMs };
  }

  // --- Audio Engine, Preloader, MediaSession & WakeLock ---
  function revokeBlobUrlSafe(url) {
    if (url && url.startsWith("blob:") && url !== silence30Url && url !== silence45Url) {
      try { URL.revokeObjectURL(url); } catch {}
    }
  }

  function invalidateNextPreload() {
    preloadToken++;
    if (nextChapterPreload && nextChapterPreload.blobUrl) {
      revokeBlobUrlSafe(nextChapterPreload.blobUrl);
    }
    nextChapterPreload = null;
  }

  function cancelGapBridge() {
    if (!inGapBridge) return;
    inGapBridge = false;
    if (gapTargetPreload && gapTargetPreload.blobUrl) {
      revokeBlobUrlSafe(gapTargetPreload.blobUrl);
    }
    gapTargetPreload = null;
  }

  function stopAndClearActivePlayer() {
    cancelGapBridge();
    try { audioEl.pause(); } catch {}
    audioEl.removeAttribute("src");
    try { audioEl.load(); } catch {}
    revokeBlobUrlSafe(currentBlobUrl);
    currentBlobUrl = null;
    currentChapter = null;
    pendingSeekSec = null;
    pausedAtMs = 0;
    playerDock.style.display = "none";
    syncWakeLock();
  }

  function schedulePreloadNextChapter() {
    invalidateNextPreload();
    if (!currentChapter) return;
    const ordered = getOrderedChapters();
    const idx = ordered.findIndex((r) => r.part === currentChapter.part && r.id === currentChapter.id);
    if (idx < 0 || idx + 1 >= ordered.length) return;

    const nxt = ordered[idx + 1];
    const token = preloadToken;
    createChapterAudioBlobUrl(nxt.part, nxt.id)
      .then((blobUrl) => {
        if (token !== preloadToken) {
          revokeBlobUrlSafe(blobUrl);
          return;
        }
        nextChapterPreload = { chapter: nxt, blobUrl };
      })
      .catch(() => {});
  }

  function applySpeedToAudio(rate) {
    const s = Number.isFinite(rate) ? Math.max(0.5, Math.min(2.0, rate)) : 1.0;
    try {
      if ("preservesPitch" in audioEl) audioEl.preservesPitch = true;
      if ("webkitPreservesPitch" in audioEl) audioEl.webkitPreservesPitch = true;
      audioEl.defaultPlaybackRate = s;
      audioEl.playbackRate = s;
    } catch {}
  }

  function currentPositionMs() {
    if (inGapBridge) return 0;
    if (pendingSeekSec !== null && Number.isFinite(pendingSeekSec)) {
      return Math.max(0, Math.floor(pendingSeekSec * 1000));
    }
    const ct = audioEl.currentTime;
    return Number.isFinite(ct) && ct > 0 ? Math.floor(ct * 1000) : 0;
  }

  function currentDurationMs() {
    if (inGapBridge && gapTargetPreload) {
      return gapTargetPreload.chapter.durationS * 1000;
    }
    const d = audioEl.duration;
    if (Number.isFinite(d) && d > 0) return Math.floor(d * 1000);
    return currentChapter ? currentChapter.durationS * 1000 : 0;
  }

  function isActivelyPlaying() {
    if (inGapBridge) return !audioEl.paused;
    return Boolean(currentChapter && !audioEl.paused && !audioEl.ended);
  }

  async function restoreLastPlayedIfIdle() {
    if (currentChapter) return true;
    const rs = getResumeState();
    if (!rs || !rs.chapter) return false;
    await loadChapterIntoPlayer(rs.chapter.part, rs.chapter.id, rs.posMs, false);
    return Boolean(currentChapter);
  }

  async function loadChapterIntoPlayer(partNum, chId, seekMs, autoplay) {
    const target = findChapterRef(partNum, chId);
    if (!target) return;

    const wasGap = inGapBridge;
    cancelGapBridge();

    if (!wasGap && currentChapter && currentChapter.part === target.part && currentChapter.id === target.id && currentBlobUrl) {
      if (seekMs >= 0) seekToMs(seekMs);
      if (autoplay && !isActivelyPlaying()) {
        await resumePlayback();
      } else {
        updatePlayerUi();
      }
      return;
    }

    persistCurrentProgress(true);

    // Prime WebKit gesture activation before async storage lookup if user tapped Play directly
    if (autoplay && !currentBlobUrl) {
      try { audioEl.load(); } catch {}
    }

    let blobUrl;
    if (nextChapterPreload && nextChapterPreload.chapter.part === target.part && nextChapterPreload.chapter.id === target.id) {
      blobUrl = nextChapterPreload.blobUrl;
      nextChapterPreload = null;
      preloadToken++;
    } else {
      blobUrl = await createChapterAudioBlobUrl(target.part, target.id);
    }

    const oldUrl = currentBlobUrl;
    currentChapter = target;
    currentBlobUrl = blobUrl;
    pausedAtMs = 0;

    const estDurMs = target.durationS * 1000;
    const startSec = seekMs > 0 && (!estDurMs || seekMs < estDurMs - 2500) ? seekMs / 1000 : 0;
    pendingSeekSec = startSec > 0 ? startSec : null;

    audioEl.src = blobUrl;
    applySpeedToAudio(prefs.speed || 1.0);
    revokeBlobUrlSafe(oldUrl);

    recordPosition(target.part, target.id, Math.floor(startSec * 1000), estDurMs);
    updateMediaSessionMetadata();
    schedulePreloadNextChapter();

    if (autoplay) {
      await resumePlayback();
    } else {
      try { audioEl.load(); } catch {}
      updateMediaSessionPlaybackState();
      updatePlayerUi();
    }
  }

  async function resumePlayback() {
    if (inGapBridge) {
      try { await audioEl.play(); } catch {}
      updatePlayerUi();
      return;
    }
    if (!currentChapter) {
      const ok = await restoreLastPlayedIfIdle();
      if (!ok) return;
    }
    applySpeedToAudio(prefs.speed || 1.0);
    if (pausedAtMs > 0 && Date.now() - pausedAtMs >= SMART_REWIND_PAUSE_MS) {
      if (pendingSeekSec !== null) {
        if (pendingSeekSec > 3.0) pendingSeekSec = Math.max(0, pendingSeekSec - SMART_REWIND_BACK_S);
      } else if (audioEl.currentTime > 3.0) {
        try { audioEl.currentTime = Math.max(0, audioEl.currentTime - SMART_REWIND_BACK_S); } catch {}
      }
    }
    pausedAtMs = 0;
    try {
      await audioEl.play();
    } catch (err) {
      showToast("Tap Play to start audio playback.", false);
    }
    updateMediaSessionMetadata();
    updateMediaSessionPlaybackState();
    updateMediaSessionPosition(true);
    updatePlayerUi();
    syncWakeLock();
  }

  function pausePlayback() {
    if (inGapBridge) {
      // Finish transition immediately onto the target chapter in paused state
      const pendingTarget = gapTargetPreload;
      inGapBridge = false;
      gapTargetPreload = null;
      if (pendingTarget) {
        const oldUrl = currentBlobUrl;
        currentChapter = pendingTarget.chapter;
        currentBlobUrl = pendingTarget.blobUrl;
        pendingSeekSec = null;
        audioEl.src = currentBlobUrl;
        applySpeedToAudio(prefs.speed || 1.0);
        revokeBlobUrlSafe(oldUrl);
        recordPosition(currentChapter.part, currentChapter.id, 0, currentChapter.durationS * 1000);
        updateMediaSessionMetadata();
        schedulePreloadNextChapter();
      }
    }
    if (!audioEl.paused) {
      try { audioEl.pause(); } catch {}
      pausedAtMs = Date.now();
    }
    persistCurrentProgress(true);
    updateMediaSessionPlaybackState();
    updateMediaSessionPosition(true);
    updatePlayerUi();
    syncWakeLock();
  }

  function togglePlayPause() {
    if (isActivelyPlaying()) {
      pausePlayback();
    } else {
      resumePlayback();
    }
  }

  function seekToMs(posMs) {
    if (!currentChapter) return;
    if (inGapBridge && gapTargetPreload) {
      pausePlayback();
    }
    const durMs = currentDurationMs();
    const clampedMs = Math.max(0, Math.min(durMs > 0 ? durMs : posMs, posMs));
    const targetSec = clampedMs / 1000;
    if (audioEl.readyState >= 1) {
      pendingSeekSec = null;
      try { audioEl.currentTime = targetSec; } catch {}
    } else {
      pendingSeekSec = targetSec;
    }
    pausedAtMs = 0;
    persistCurrentProgress(true);
    updateMediaSessionPosition(true);
    updatePlayerUi();
  }

  async function seekRelativeMs(deltaMs) {
    if (!currentChapter) {
      const ok = await restoreLastPlayedIfIdle();
      if (!ok) return;
    }
    seekToMs(currentPositionMs() + deltaMs);
  }

  async function stepChapter(delta, autoplay) {
    cancelGapBridge();
    const ordered = getOrderedChapters();
    if (!ordered.length) return;
    if (!currentChapter) {
      await restoreLastPlayedIfIdle();
    }
    let curIdx = 0;
    if (currentChapter) {
      const found = ordered.findIndex((r) => r.part === currentChapter.part && r.id === currentChapter.id);
      if (found >= 0) curIdx = found;
    }
    const nextIdx = curIdx + delta;
    if (nextIdx >= 0 && nextIdx < ordered.length) {
      const nxt = ordered[nextIdx];
      await loadChapterIntoPlayer(nxt.part, nxt.id, 0, autoplay);
      await syncReaderIfOpenToCurrentChapter();
      if (libraryView.classList.contains("active")) renderLibrary();
    } else {
      pausePlayback();
    }
  }

  function persistCurrentProgress(force) {
    if (!currentChapter || inGapBridge) return;
    const now = Date.now();
    if (!force && now - lastPersistMs < 3000) return;
    lastPersistMs = now;
    recordPosition(currentChapter.part, currentChapter.id, currentPositionMs(), currentDurationMs());
  }

  function checkSleepTimer() {
    if ((sleepMode === "15" || sleepMode === "30") && sleepDeadlineMs > 0) {
      if (Date.now() >= sleepDeadlineMs) {
        sleepMode = "off";
        sleepDeadlineMs = 0;
        pausePlayback();
      }
    }
  }

  // Synchronous ended handler keeps iOS background AudioSession alive across 3.0s / 4.5s chapter pauses
  audioEl.addEventListener("ended", () => {
    if (inGapBridge && gapTargetPreload) {
      const nxt = gapTargetPreload;
      inGapBridge = false;
      gapTargetPreload = null;

      const oldUrl = currentBlobUrl;
      currentChapter = nxt.chapter;
      currentBlobUrl = nxt.blobUrl;
      pendingSeekSec = null;
      pausedAtMs = 0;

      audioEl.src = currentBlobUrl;
      applySpeedToAudio(prefs.speed || 1.0);
      const playPromise = audioEl.play();
      if (playPromise && typeof playPromise.catch === "function") playPromise.catch(() => {});
      revokeBlobUrlSafe(oldUrl);

      recordPosition(currentChapter.part, currentChapter.id, 0, currentChapter.durationS * 1000);
      updateMediaSessionMetadata();
      updateMediaSessionPlaybackState();
      schedulePreloadNextChapter();
      syncReaderIfOpenToCurrentChapter();
      if (libraryView.classList.contains("active")) renderLibrary();
      updatePlayerUi();
      return;
    }

    // Standard chapter finished
    if (currentChapter) {
      const durMs = currentDurationMs() || currentChapter.durationS * 1000;
      recordPosition(currentChapter.part, currentChapter.id, durMs, durMs);
    }

    if (sleepMode === "eoc") {
      sleepMode = "off";
      sleepDeadlineMs = 0;
      pausePlayback();
      if (libraryView.classList.contains("active")) renderLibrary();
      return;
    }

    if (nextChapterPreload && nextChapterPreload.blobUrl) {
      const nxt = nextChapterPreload;
      nextChapterPreload = null;
      preloadToken++;

      const crossPart = currentChapter && nxt.chapter.part !== currentChapter.part;
      inGapBridge = true;
      gapTargetPreload = nxt;

      audioEl.defaultPlaybackRate = 1.0;
      audioEl.src = crossPart ? silence45Url : silence30Url;
      audioEl.playbackRate = 1.0;
      const playPromise = audioEl.play();
      if (playPromise && typeof playPromise.catch === "function") playPromise.catch(() => {});
      updatePlayerUi();
      return;
    }

    // Async fallback if user scrubbed straight to EOF before background preload finished
    const ordered = getOrderedChapters();
    const curIdx = currentChapter
      ? ordered.findIndex((r) => r.part === currentChapter.part && r.id === currentChapter.id)
      : -1;
    if (curIdx >= 0 && curIdx + 1 < ordered.length) {
      const nxtRef = ordered[curIdx + 1];
      loadChapterIntoPlayer(nxtRef.part, nxtRef.id, 0, true).then(() => {
        syncReaderIfOpenToCurrentChapter();
        if (libraryView.classList.contains("active")) renderLibrary();
      });
    } else {
      pausePlayback();
      if (libraryView.classList.contains("active")) renderLibrary();
    }
  });

  audioEl.addEventListener("loadedmetadata", () => {
    if (!inGapBridge && pendingSeekSec !== null) {
      const target = pendingSeekSec;
      pendingSeekSec = null;
      try {
        const dur = audioEl.duration;
        audioEl.currentTime = Number.isFinite(dur) && dur > 0 ? Math.min(target, Math.max(0, dur - 0.5)) : target;
      } catch {}
    }
    if (!inGapBridge) {
      applySpeedToAudio(prefs.speed || 1.0);
      updateMediaSessionPosition(true);
      updatePlayerUi();
    }
  });

  audioEl.addEventListener("timeupdate", () => {
    checkSleepTimer();
    if (!inGapBridge) {
      persistCurrentProgress(false);
      updateMediaSessionPosition(false);
    }
    updatePlayerUi();
  });

  audioEl.addEventListener("play", () => {
    updateMediaSessionPlaybackState();
    updatePlayerUi();
    syncWakeLock();
  });

  audioEl.addEventListener("pause", () => {
    if (!audioEl.ended && !inGapBridge) {
      persistCurrentProgress(true);
    }
    updateMediaSessionPlaybackState();
    updatePlayerUi();
    syncWakeLock();
  });

  // --- MediaSession API (iOS Lock Screen, Dynamic Island, AirPods & Bluetooth Car Audio) ---
  function initMediaSessionHandlers() {
    if (!("mediaSession" in navigator)) return;
    const actions = [
      ["play", () => resumePlayback()],
      ["pause", () => pausePlayback()],
      ["stop", () => pausePlayback()],
      ["seekbackward", (d) => seekRelativeMs(-Math.round(((d && d.seekOffset) || 15) * 1000))],
      ["seekforward", (d) => seekRelativeMs(Math.round(((d && d.seekOffset) || 15) * 1000))],
      ["seekto", (d) => {
        if (d && Number.isFinite(d.seekTime)) seekToMs(Math.round(d.seekTime * 1000));
      }]
    ];
    for (const [name, fn] of actions) {
      try { navigator.mediaSession.setActionHandler(name, fn); } catch {}
    }
  }

  function updateMediaSessionMetadata() {
    if (!("mediaSession" in navigator) || !currentChapter || typeof MediaMetadata === "undefined") return;
    try {
      const icon192 = new URL("icon-192.png", window.location.href).href;
      const icon512 = new URL("icon-512.png", window.location.href).href;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: `${currentChapter.label} — ${currentChapter.title}`,
        artist: "Michael Hitchcock",
        album: `${currentChapter.partTitle} · The Chalice of My Blood`,
        artwork: [
          { src: icon192, sizes: "192x192", type: "image/png" },
          { src: icon512, sizes: "512x512", type: "image/png" }
        ]
      });
    } catch {}
  }

  function updateMediaSessionPlaybackState() {
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.playbackState = isActivelyPlaying()
        ? "playing"
        : (currentChapter ? "paused" : "none");
    } catch {}
  }

  function updateMediaSessionPosition(force) {
    if (!("mediaSession" in navigator) || !currentChapter || inGapBridge) return;
    if (typeof navigator.mediaSession.setPositionState !== "function") return;
    const now = Date.now();
    if (!force && now - lastMediaPosUpdateMs < 2000) return;
    const durS = currentDurationMs() / 1000;
    if (!Number.isFinite(durS) || durS <= 0) return;
    const posS = Math.max(0, Math.min(durS, currentPositionMs() / 1000));
    const rate = Number(prefs.speed || 1.0);
    try {
      navigator.mediaSession.setPositionState({
        duration: durS,
        playbackRate: rate > 0 ? rate : 1.0,
        position: posS
      });
      lastMediaPosUpdateMs = now;
    } catch {}
  }

  // --- Screen Wake Lock while actively reading along ---
  async function syncWakeLock() {
    if (!("wakeLock" in navigator)) return;
    const shouldHold = Boolean(
      isActivelyPlaying() &&
      prefs.follow &&
      readerView.classList.contains("active") &&
      document.visibilityState === "visible"
    );
    if (shouldHold && !wakeLockSentinel) {
      try {
        wakeLockSentinel = await navigator.wakeLock.request("screen");
        wakeLockSentinel.addEventListener("release", () => {
          wakeLockSentinel = null;
        });
      } catch {}
    } else if (!shouldHold && wakeLockSentinel) {
      try { await wakeLockSentinel.release(); } catch {}
      wakeLockSentinel = null;
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      persistCurrentProgress(true);
    } else {
      syncWakeLock();
      if (libraryView.classList.contains("active")) renderLibrary();
      updatePlayerUi();
    }
  });

  window.addEventListener("pagehide", () => persistCurrentProgress(true));

  // --- UI Rendering (Library, Reader & Dock) ---
  function applyTheme(theme) {
    prefs.theme = theme === "light" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", prefs.theme);
    themeBtn.textContent = prefs.theme === "dark" ? "Light" : "Dark";
    if (metaThemeColor) {
      metaThemeColor.setAttribute("content", prefs.theme === "dark" ? "#100f0e" : "#f4efe6");
    }
    savePrefs();
  }

  function applyFontSize(px) {
    prefs.fontSize = Math.max(15, Math.min(26, px));
    document.documentElement.style.setProperty("--reader-font", prefs.fontSize + "px");
    savePrefs();
  }

  function renderLibrary() {
    const rs = getResumeState();
    if (rs && rs.chapter) {
      const posS = rs.posMs > 1000 ? Math.floor(rs.posMs / 1000) : 0;
      continueTitle.textContent = `${rs.chapter.label} — ${rs.chapter.title}`;
      continueSub.textContent = posS > 0
        ? `${fmtTime(posS)} / ${fmtTime(rs.chapter.durationS)}`
        : fmtDurLabel(rs.chapter.durationS);
      continueCard.style.display = "flex";
      continueBtn.onclick = () => openChapter(rs.chapter.part, rs.chapter.id, true);
    } else {
      continueCard.style.display = "none";
    }

    partsContainer.innerHTML = "";
    if (!installedParts.length) {
      partsContainer.innerHTML =
        '<div class="empty-state">Tap <strong>+ Add Part (.zip)</strong> to load a Part archive from your phone&rsquo;s Files or Downloads folder.</div>';
      return;
    }

    installedParts.forEach((p) => {
      const sec = document.createElement("div");
      sec.className = "part-section";

      const hdr = document.createElement("div");
      hdr.className = "part-header";
      const h2 = document.createElement("h2");
      h2.textContent = p.part_title;
      hdr.appendChild(h2);

      if (manageMode) {
        const rm = document.createElement("button");
        rm.className = "btn-remove";
        rm.type = "button";
        rm.textContent = "Remove";
        rm.onclick = () => {
          if (confirm(`Remove ${p.part_title} from this device?`)) {
            removePartFromDevice(p.part);
          }
        };
        hdr.appendChild(rm);
      }
      sec.appendChild(hdr);

      (p.chapters || []).forEach((ch) => {
        const card = document.createElement("button");
        const activeId = inGapBridge && gapTargetPreload
          ? gapTargetPreload.chapter.id
          : (currentChapter ? currentChapter.id : "");
        card.className = "ch-card" + (activeId === ch.id ? " playing" : "");
        card.type = "button";

        const pos = positions[ch.id];
        const durMs = (pos && pos.dur_ms) || (ch.duration_s ? ch.duration_s * 1000 : 0);
        const completed = pos && (pos.completed || (durMs > 0 && pos.pos_ms >= durMs - 2500));
        const pct = completed ? 100 : (pos && durMs ? Math.min(99, Math.round((pos.pos_ms / durMs) * 100)) : 0);

        const topRow = document.createElement("div");
        topRow.className = "ch-card-top";
        const lblSpan = document.createElement("span");
        lblSpan.textContent = ch.label;
        const durSpan = document.createElement("span");
        durSpan.textContent = fmtDurLabel(ch.duration_s);
        topRow.appendChild(lblSpan);
        topRow.appendChild(durSpan);

        const titleDiv = document.createElement("div");
        titleDiv.className = "ch-card-title";
        titleDiv.textContent = ch.title;

        const trackDiv = document.createElement("div");
        trackDiv.className = "ch-progress-track";
        const fillDiv = document.createElement("div");
        fillDiv.className = "ch-progress-fill";
        fillDiv.style.width = `${pct}%`;
        trackDiv.appendChild(fillDiv);

        card.appendChild(topRow);
        card.appendChild(titleDiv);
        card.appendChild(trackDiv);
        card.onclick = () => openChapter(p.part, ch.id, false);
        sec.appendChild(card);
      });
      partsContainer.appendChild(sec);
    });
  }

  function showLibraryView(fromPopState) {
    if (!fromPopState && readerHistoryPushed) {
      readerHistoryPushed = false;
      try { history.back(); } catch {}
    }
    readerHistoryPushed = false;
    readerView.classList.remove("active");
    libraryView.classList.add("active");
    renderLibrary();
    syncWakeLock();
  }

  async function openChapter(partNum, chId, autoplay) {
    openPartNum = partNum;
    openChapterId = chId;
    prefs.lastPartNum = partNum;
    prefs.lastChapterId = chId;
    savePrefs();

    const chData = (await idbGet("chapters", `${partNum}:${chId}`)) || {};
    renderChapterText(chData);

    const wasInLibrary = libraryView.classList.contains("active");
    libraryView.classList.remove("active");
    readerView.classList.add("active");
    if (wasInLibrary) {
      try {
        history.pushState({ view: "reader" }, "");
        readerHistoryPushed = true;
      } catch {}
    }
    window.scrollTo(0, 0);

    const posInfo = positions[chId];
    const chDurMs = (posInfo && posInfo.dur_ms) || (chData && chData.duration_s ? chData.duration_s * 1000 : 0);
    const completed = posInfo && (posInfo.completed || (chDurMs > 0 && posInfo.pos_ms >= chDurMs - 2500));
    const startMs = posInfo && posInfo.pos_ms && !completed ? posInfo.pos_ms : 0;

    await loadChapterIntoPlayer(partNum, chId, startMs, Boolean(autoplay));
    playerDock.style.display = "block";
    updatePlayerUi();
    syncWakeLock();
  }

  async function syncReaderIfOpenToCurrentChapter() {
    if (!readerView.classList.contains("active") || !currentChapter) return;
    if (openPartNum === currentChapter.part && openChapterId === currentChapter.id) return;
    openPartNum = currentChapter.part;
    openChapterId = currentChapter.id;
    prefs.lastPartNum = openPartNum;
    prefs.lastChapterId = openChapterId;
    savePrefs();
    const chData = (await idbGet("chapters", `${openPartNum}:${openChapterId}`)) || {};
    renderChapterText(chData);
    window.scrollTo(0, 0);
  }

  function renderChapterText(chData) {
    beatEls = [];
    activeBeatIdx = -1;
    readerHeaderLabel.textContent = chData.label ? `${chData.label}` : "";
    readerArticle.innerHTML = "";

    (chData.blocks || []).forEach((blk) => {
      if (blk.type === "scene_break") {
        const d = document.createElement("div");
        d.className = "prose-break";
        d.textContent = "* * *";
        readerArticle.appendChild(d);
        return;
      }
      if (blk.type === "part_heading" || blk.type === "chapter_heading" || blk.type === "dateline") {
        const tag = blk.type === "part_heading" ? "h2" : blk.type === "chapter_heading" ? "h1" : "p";
        const el = document.createElement(tag);
        el.className = blk.type === "part_heading"
          ? "prose-part"
          : blk.type === "chapter_heading"
            ? "prose-chapter"
            : "prose-dateline";
        if (blk.beat_idx !== null && blk.beat_idx !== undefined && blk.start_s !== null && blk.start_s !== undefined) {
          const sp = document.createElement("span");
          sp.className = "beat";
          sp.innerHTML = blk.html;
          sp.onclick = () => seekAndPlayBeat(blk.start_s);
          el.appendChild(sp);
          beatEls.push({ idx: blk.beat_idx, start_s: blk.start_s, end_s: blk.end_s, el: sp });
        } else {
          el.innerHTML = blk.html;
        }
        readerArticle.appendChild(el);
        return;
      }

      const container = document.createElement(blk.type === "blockquote" ? "blockquote" : "p");
      container.className = blk.type === "blockquote" ? "prose-quote" : "prose-p";
      (blk.spans || []).forEach((sp, i) => {
        const span = document.createElement("span");
        span.className = "beat";
        span.textContent = sp.text + (i < blk.spans.length - 1 ? " " : "");
        span.onclick = () => seekAndPlayBeat(sp.start_s);
        container.appendChild(span);
        beatEls.push({ idx: sp.idx, start_s: sp.start_s, end_s: sp.end_s, el: span });
      });
      readerArticle.appendChild(container);
    });
  }

  async function seekAndPlayBeat(startSec) {
    if (!Number.isFinite(startSec) || !openChapterId) return;
    if (!currentChapter || currentChapter.id !== openChapterId) {
      await loadChapterIntoPlayer(openPartNum, openChapterId, Math.floor(startSec * 1000), true);
    } else {
      seekToMs(Math.floor(startSec * 1000));
      if (!isActivelyPlaying()) {
        await resumePlayback();
      }
    }
  }

  function highlightBeatAt(sec) {
    if (!beatEls.length || !currentChapter || currentChapter.id !== openChapterId || inGapBridge) return;
    let found = -1;
    for (let i = 0; i < beatEls.length; i++) {
      const b = beatEls[i];
      if (sec >= b.start_s - 0.05 && sec <= b.end_s + 0.15) {
        found = i;
        break;
      }
      if (sec >= b.start_s) found = i;
    }
    if (found !== activeBeatIdx) {
      if (activeBeatIdx >= 0 && beatEls[activeBeatIdx]) {
        beatEls[activeBeatIdx].el.classList.remove("active");
      }
      activeBeatIdx = found;
      if (activeBeatIdx >= 0 && beatEls[activeBeatIdx]) {
        const el = beatEls[activeBeatIdx].el;
        el.classList.add("active");
        if (prefs.follow && readerView.classList.contains("active")) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      }
    }
  }

  function updatePlayerUi() {
    if (!currentChapter) return;
    playerDock.style.display = "block";
    if (inGapBridge && gapTargetPreload) {
      dockTitle.textContent = `Up next: ${gapTargetPreload.chapter.label} — ${gapTargetPreload.chapter.title}`;
    } else {
      dockTitle.textContent = `${currentChapter.label} — ${currentChapter.title}`;
    }
    playPauseBtn.innerHTML = isActivelyPlaying() ? "&#10074;&#10074;" : "&#9654;";

    const posMs = currentPositionMs();
    const durMs = currentDurationMs();
    const posS = posMs / 1000;
    const durS = durMs / 1000;

    elapsedTime.textContent = fmtTime(posS);
    remainingTime.textContent = "-" + fmtTime(Math.max(0, durS - posS));
    if (!isSeeking && durMs > 0) {
      seekBar.max = String(durMs);
      seekBar.value = String(Math.min(durMs, posMs));
    }

    const spd = Number(prefs.speed || 1.0);
    speedBtn.textContent = spd.toFixed(2).replace(/\.00$/, ".0") + "x";
    sleepBtn.textContent = SLEEP_LABELS[sleepMode] || "Sleep: Off";
    highlightBeatAt(posS);
  }

  // --- Event Bindings ---
  addPartBtn.onclick = () => zipFileInput.click();
  zipFileInput.addEventListener("change", () => {
    const file = zipFileInput.files && zipFileInput.files[0];
    if (file) importPartZipFile(file);
  });

  manageBtn.onclick = () => {
    manageMode = !manageMode;
    manageBtn.classList.toggle("active", manageMode);
    renderLibrary();
  };

  backBtn.onclick = () => showLibraryView(false);
  window.addEventListener("popstate", () => {
    if (readerView.classList.contains("active")) {
      showLibraryView(true);
    }
  });

  fontDownBtn.onclick = () => applyFontSize((prefs.fontSize || 19) - 2);
  fontUpBtn.onclick = () => applyFontSize((prefs.fontSize || 19) + 2);
  followBtn.onclick = () => {
    prefs.follow = !prefs.follow;
    followBtn.classList.toggle("active", prefs.follow);
    savePrefs();
    syncWakeLock();
  };
  themeBtn.onclick = () => applyTheme(prefs.theme === "dark" ? "light" : "dark");

  playPauseBtn.onclick = () => togglePlayPause();
  rew15Btn.onclick = () => seekRelativeMs(-15000);
  fwd15Btn.onclick = () => seekRelativeMs(15000);
  prevChBtn.onclick = () => stepChapter(-1, true);
  nextChBtn.onclick = () => stepChapter(1, true);

  seekBar.addEventListener("input", () => {
    isSeeking = true;
    const previewS = Number(seekBar.value || 0) / 1000;
    const durS = currentDurationMs() / 1000;
    elapsedTime.textContent = fmtTime(previewS);
    remainingTime.textContent = "-" + fmtTime(Math.max(0, durS - previewS));
  });
  seekBar.addEventListener("change", () => {
    isSeeking = false;
    seekToMs(Number(seekBar.value));
  });

  speedBtn.onclick = () => {
    const cur = Number(prefs.speed || 1.0);
    const idx = SPEEDS.findIndex((s) => Math.abs(s - cur) < 0.03);
    const nxt = SPEEDS[(idx + 1) % SPEEDS.length];
    prefs.speed = nxt;
    savePrefs();
    if (!inGapBridge) applySpeedToAudio(nxt);
    updateMediaSessionPosition(true);
    updatePlayerUi();
  };

  sleepBtn.onclick = () => {
    const idx = SLEEPS.indexOf(sleepMode);
    sleepMode = SLEEPS[(idx + 1) % SLEEPS.length];
    if (sleepMode === "15") {
      sleepDeadlineMs = Date.now() + 15 * 60 * 1000;
    } else if (sleepMode === "30") {
      sleepDeadlineMs = Date.now() + 30 * 60 * 1000;
    } else {
      sleepDeadlineMs = 0;
    }
    updatePlayerUi();
  };

  if (dismissTipBtn) {
    dismissTipBtn.onclick = () => {
      iosInstallTip.style.display = "none";
      try { localStorage.setItem(TIP_DISMISSED_KEY, "1"); } catch {}
    };
  }

  // --- Bootstrap ---
  async function init() {
    applyTheme(prefs.theme || "dark");
    applyFontSize(prefs.fontSize || 19);
    followBtn.classList.toggle("active", prefs.follow !== false);
    initMediaSessionHandlers();

    if (isIosDevice() && !isStandalonePwa()) {
      let dismissed = false;
      try { dismissed = localStorage.getItem(TIP_DISMISSED_KEY) === "1"; } catch {}
      if (!dismissed && iosInstallTip) {
        iosInstallTip.style.display = "block";
      }
    }

    if ("serviceWorker" in navigator && window.location.protocol !== "file:") {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }

    try {
      db = await openDatabase();
      opfsAudioDir = await probeOpfsDirectory();
      await refreshInstalledParts();
      renderLibrary();
      await restoreLastPlayedIfIdle();
      renderLibrary();
    } catch (err) {
      showToast("Browser storage unavailable (disable Private Browsing to save Parts offline).", true);
    }
  }

  init();
})();
