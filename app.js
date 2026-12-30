(() => {
  "use strict";

  const API_BASE = "https://api.alquran.cloud/v1";

  const RECITERS = [
    { id: "ar.alafasy", name: "مشاري العفاسي" },
    { id: "ar.abdulbasitmurattal", name: "عبد الباسط عبد الصمد" },
    { id: "ar.husary", name: "محمود خليل الحصري" },
    { id: "ar.husarymujawwad", name: "الحصري (المجود)" },
    { id: "ar.minshawi", name: "محمد صديق المنشاوي" },
    { id: "ar.mahermuaiqly", name: "ماهر المعيقلي" },
    { id: "ar.abdurrahmaansudais", name: "عبد الرحمن السديس" },
    { id: "ar.saoodshuraym", name: "سعود الشريم" },
    { id: "ar.muhammadayyoub", name: "محمد أيوب" },
    { id: "ar.shaatree", name: "أبو بكر الشاطري" },
  ];

  const SPEEDS = [0.75, 1, 1.25, 1.5];

  // Matches the exact Uthmani Bismillah prefix across all 112 surahs (handles shadda on ب in S95/S97 etc.)
  const BISMILLAH_PREFIX_RE =
    /^\ufeff?\s*ب[\u064b-\u065f\u0670]*س[\u064b-\u065f\u0670]*م[\u064b-\u065f\u0670]*\s+[\u0671ا]ل[\u064b-\u065f\u0670]*ل[\u064b-\u065f\u0670]*ه[\u064b-\u065f\u0670]*\s+[\u0671ا]لر[\u064b-\u065f\u0670]*ح[\u064b-\u065f\u0670]*م[\u064b-\u065f\u0670]*ن[\u064b-\u065f\u0670]*\s+[\u0671ا]لر[\u064b-\u065f\u0670]*ح[\u064b-\u065f\u0670]*ي[\u064b-\u065f\u0670]*م[\u064b-\u065f\u0670]*\s+/;

  const STORAGE_KEYS = {
    theme: "quran_theme",
    fontSize: "quran_font_size",
    reciter: "quran_reciter",
    viewMode: "quran_view_mode",
    lastRead: "quran_last_read",
    bookmark: "quran_bookmark",
    surahList: "quran_surah_list_v1",
  };

  // Safe storage helpers (WebView / sandboxed iframe friendly)
  function readStore(key, fallback = null) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  function writeStore(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* ignore quota / sandbox restrictions */
    }
  }

  function toArabicDigits(num) {
    return String(num).replace(/\d/g, (d) => "٠١٢٣٤٥٦٧٨٩"[Number(d)]);
  }

  function normalizeArabic(text) {
    return String(text || "")
      .replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\uFEFF]/g, "")
      .replace(/[أإآٱ]/g, "ا")
      .replace(/ة/g, "ه")
      .replace(/ى/g, "ي")
      .replace(/^سوره\s+/, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function stripBismillahForDisplay(surahNumber, ayahNumberInSurah, rawText) {
    const clean = rawText.replace(/^\ufeff/, "").trim();
    if (surahNumber !== 1 && surahNumber !== 9 && ayahNumberInSurah === 1) {
      return clean.replace(BISMILLAH_PREFIX_RE, "").trim();
    }
    return clean;
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "٠:٠٠";
    const total = Math.floor(seconds);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${toArabicDigits(m)}:${toArabicDigits(String(s).padStart(2, "0"))}`;
  }

  function getReciterName(id) {
    return RECITERS.find((r) => r.id === id)?.name || RECITERS[0].name;
  }

  function shortSurahName(fullName) {
    return String(fullName || "").replace(/^سُورَةُ\s+/, "").trim();
  }

  // App State
  const state = {
    surahs: [],
    filter: "all",
    searchQuery: "",
    currentSurahNum: readStore(STORAGE_KEYS.lastRead, { surah: 1 }).surah || 1,
    currentSurahData: null, // { meta, ayahs: [{ number, numberInSurah, text, juz, page, sajda }] }
    audioCache: new Map(), // `${surahNum}:${reciterId}` -> array of { audio, audioSecondary }
    textCache: new Map(), // surahNum -> surah text payload
    reciterId: RECITERS.some((r) => r.id === readStore(STORAGE_KEYS.reciter))
      ? readStore(STORAGE_KEYS.reciter)
      : RECITERS[0].id,
    theme: readStore(STORAGE_KEYS.theme, "light"),
    fontSize: Math.min(44, Math.max(22, Number(readStore(STORAGE_KEYS.fontSize, 31)) || 31)),
    viewMode: readStore(STORAGE_KEYS.viewMode, "mushaf") === "ayah" ? "ayah" : "mushaf",
    bookmark: readStore(STORAGE_KEYS.bookmark, null), // { surah, ayah, surahName }
    selectedAyah: null, // numberInSurah for popover
    // Audio playback state
    playingSurahNum: null,
    playingAyahIndex: null, // 0-based index in playingSurahAudio
    playingSurahAyahs: null, // text + metadata of playing surah
    playingAudioList: null, // audio urls of playing surah
    isPlaying: false,
    repeatMode: "none", // "none" | "ayah" | "surah"
    speedIdx: 1, // 1x
    usedSecondaryForCurrent: false,
    preloadAudio: new Audio(),
  };

  // DOM References
  const el = {
    html: document.documentElement,
    body: document.body,
    metaThemeColor: document.getElementById("metaThemeColor"),
    openDrawerBtn: document.getElementById("openDrawerBtn"),
    closeDrawerBtn: document.getElementById("closeDrawerBtn"),
    drawerBackdrop: document.getElementById("drawerBackdrop"),
    brandHome: document.getElementById("brandHome"),
    headerMeta: document.getElementById("headerMeta"),
    bookmarkJumpBtn: document.getElementById("bookmarkJumpBtn"),
    bookmarkJumpLabel: document.getElementById("bookmarkJumpLabel"),
    viewMushafBtn: document.getElementById("viewMushafBtn"),
    viewAyahBtn: document.getElementById("viewAyahBtn"),
    mobileViewToggleBtn: document.getElementById("mobileViewToggleBtn"),
    mobileViewLabel: document.getElementById("mobileViewLabel"),
    fontDecBtn: document.getElementById("fontDecBtn"),
    fontIncBtn: document.getElementById("fontIncBtn"),
    themeToggleBtn: document.getElementById("themeToggleBtn"),
    surahSearchInput: document.getElementById("surahSearchInput"),
    surahCountLabel: document.getElementById("surahCountLabel"),
    surahList: document.getElementById("surahList"),
    filterPills: document.querySelectorAll(".filter-pill"),
    surahTitle: document.getElementById("surahTitle"),
    surahTypeChip: document.getElementById("surahTypeChip"),
    surahAyahCountChip: document.getElementById("surahAyahCountChip"),
    surahJuzChip: document.getElementById("surahJuzChip"),
    surahPageChip: document.getElementById("surahPageChip"),
    playSurahBtn: document.getElementById("playSurahBtn"),
    playSurahLabel: document.getElementById("playSurahLabel"),
    surahReciterQuickBtn: document.getElementById("surahReciterQuickBtn"),
    quickReciterLabel: document.getElementById("quickReciterLabel"),
    bismillahBlock: document.getElementById("bismillahBlock"),
    quranContent: document.getElementById("quranContent"),
    prevSurahBtn: document.getElementById("prevSurahBtn"),
    nextSurahBtn: document.getElementById("nextSurahBtn"),
    prevSurahName: document.getElementById("prevSurahName"),
    nextSurahName: document.getElementById("nextSurahName"),
    ayahPopover: document.getElementById("ayahPopover"),
    popoverTitle: document.getElementById("popoverTitle"),
    popPlayBtn: document.getElementById("popPlayBtn"),
    popBookmarkBtn: document.getElementById("popBookmarkBtn"),
    popBookmarkText: document.getElementById("popBookmarkText"),
    popCopyBtn: document.getElementById("popCopyBtn"),
    audioPlayer: document.getElementById("audioPlayer"),
    currentTimeLabel: document.getElementById("currentTimeLabel"),
    durationLabel: document.getElementById("durationLabel"),
    seekSlider: document.getElementById("seekSlider"),
    npTitle: document.getElementById("npTitle"),
    npSub: document.getElementById("npSub"),
    prevAyahBtn: document.getElementById("prevAyahBtn"),
    playPauseBtn: document.getElementById("playPauseBtn"),
    nextAyahBtn: document.getElementById("nextAyahBtn"),
    reciterSelect: document.getElementById("reciterSelect"),
    repeatBtn: document.getElementById("repeatBtn"),
    repeatBadge: document.getElementById("repeatBadge"),
    speedBtn: document.getElementById("speedBtn"),
    toast: document.getElementById("toast"),
    audio: document.getElementById("quranAudio"),
  };

  let toastTimer = null;
  function showToast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove("show"), 2400);
  }

  // Theme / Font / View mode
  function applyTheme(theme) {
    state.theme = theme === "dark" ? "dark" : "light";
    el.html.setAttribute("data-theme", state.theme);
    el.metaThemeColor.setAttribute("content", state.theme === "dark" ? "#0f1412" : "#f5ecd7");
    writeStore(STORAGE_KEYS.theme, state.theme);
  }

  function applyFontSize(size) {
    state.fontSize = Math.min(44, Math.max(22, size));
    document.documentElement.style.setProperty("--quran-font-size", `${state.fontSize}px`);
    writeStore(STORAGE_KEYS.fontSize, state.fontSize);
  }

  function applyViewMode(mode) {
    state.viewMode = mode === "ayah" ? "ayah" : "mushaf";
    el.viewMushafBtn.classList.toggle("active", state.viewMode === "mushaf");
    el.viewAyahBtn.classList.toggle("active", state.viewMode === "ayah");
    if (el.mobileViewLabel) {
      el.mobileViewLabel.textContent = state.viewMode === "mushaf" ? "عرض آيات" : "عرض مصحف";
    }
    el.quranContent.classList.toggle("view-mushaf", state.viewMode === "mushaf");
    el.quranContent.classList.toggle("view-ayah", state.viewMode === "ayah");
    hidePopover();
    writeStore(STORAGE_KEYS.viewMode, state.viewMode);
    if (state.currentSurahData) renderAyahs();
  }

  function updateBookmarkUI() {
    if (state.bookmark && state.bookmark.surah && state.bookmark.ayah) {
      el.bookmarkJumpBtn.classList.remove("hidden");
      const label = `${shortSurahName(state.bookmark.surahName)} · ${toArabicDigits(state.bookmark.ayah)}`;
      el.bookmarkJumpLabel.textContent = label;
    } else {
      el.bookmarkJumpBtn.classList.add("hidden");
    }
  }

  function populateReciters() {
    el.reciterSelect.innerHTML = RECITERS.map(
      (r) => `<option value="${r.id}">${r.name}</option>`
    ).join("");
    el.reciterSelect.value = state.reciterId;
    el.quickReciterLabel.textContent = getReciterName(state.reciterId);
    if (!state.playingSurahNum) {
      el.npSub.textContent = getReciterName(state.reciterId);
    }
  }

  // Drawer helpers
  function isMobileViewport() {
    return window.innerWidth <= 980;
  }

  function openSidebar() {
    if (isMobileViewport()) {
      el.body.classList.add("drawer-open");
      el.openDrawerBtn.setAttribute("aria-expanded", "true");
    } else {
      const collapsed = el.body.classList.toggle("sidebar-collapsed");
      el.openDrawerBtn.setAttribute("aria-expanded", String(!collapsed));
    }
  }

  function closeSidebarMobile() {
    el.body.classList.remove("drawer-open");
    el.openDrawerBtn.setAttribute("aria-expanded", "false");
  }

  // API Fetching
  async function fetchJSON(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    if (payload.code !== 200 || !payload.data) {
      throw new Error("استجابة غير صالحة من الخادم");
    }
    return payload.data;
  }

  async function loadSurahList() {
    const cached = readStore(STORAGE_KEYS.surahList);
    if (Array.isArray(cached) && cached.length === 114) {
      state.surahs = cached;
      renderSurahList();
      updatePrevNextButtons();
      return;
    }

    try {
      const list = await fetchJSON(`${API_BASE}/surah`);
      state.surahs = list.map((s) => ({
        number: s.number,
        name: s.name,
        englishName: s.englishName,
        revelationType: s.revelationType,
        numberOfAyahs: s.numberOfAyahs,
      }));
      writeStore(STORAGE_KEYS.surahList, state.surahs);
      renderSurahList();
      updatePrevNextButtons();
    } catch {
      el.surahList.innerHTML = `
        <div class="error-state">
          <p>تعذر تحميل فهرس السور. تأكد من الاتصال بالإنترنت.</p>
          <button type="button" class="retry-btn" id="retrySurahListBtn">إعادة المحاولة</button>
        </div>
      `;
      document.getElementById("retrySurahListBtn")?.addEventListener("click", loadSurahList);
    }
  }

  async function fetchSurahText(surahNum) {
    if (state.textCache.has(surahNum)) return state.textCache.get(surahNum);
    const data = await fetchJSON(`${API_BASE}/surah/${surahNum}/quran-uthmani`);
    const formatted = {
      number: data.number,
      name: data.name,
      revelationType: data.revelationType,
      numberOfAyahs: data.numberOfAyahs,
      ayahs: data.ayahs.map((a) => ({
        number: a.number,
        numberInSurah: a.numberInSurah,
        text: stripBismillahForDisplay(data.number, a.numberInSurah, a.text),
        juz: a.juz,
        page: a.page,
        sajda: Boolean(a.sajda),
      })),
    };
    state.textCache.set(surahNum, formatted);
    return formatted;
  }

  async function fetchSurahAudio(surahNum, reciterId) {
    const key = `${surahNum}:${reciterId}`;
    if (state.audioCache.has(key)) return state.audioCache.get(key);
    const data = await fetchJSON(`${API_BASE}/surah/${surahNum}/${reciterId}`);
    const list = data.ayahs.map((a) => ({
      audio: a.audio,
      audioSecondary: Array.isArray(a.audioSecondary) ? a.audioSecondary : [],
    }));
    state.audioCache.set(key, list);
    return list;
  }

  // Rendering Surah Index
  function renderSurahList() {
    const q = normalizeArabic(state.searchQuery);
    const qNum = state.searchQuery.trim().replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));

    const filtered = state.surahs.filter((s) => {
      if (state.filter !== "all" && s.revelationType !== state.filter) return false;
      if (!q && !qNum) return true;
      if (/^\d+$/.test(qNum) && String(s.number) === qNum) return true;
      return (
        normalizeArabic(s.name).includes(q) ||
        s.englishName.toLowerCase().includes(state.searchQuery.trim().toLowerCase())
      );
    });

    el.surahCountLabel.textContent = `${toArabicDigits(filtered.length)} سورة`;

    if (filtered.length === 0) {
      el.surahList.innerHTML = `<div class="sidebar-loading">لا توجد نتائج مطابقة</div>`;
      return;
    }

    el.surahList.innerHTML = filtered
      .map((s) => {
        const isCurrent = s.number === state.currentSurahNum;
        const isPlayingThis = state.isPlaying && state.playingSurahNum === s.number;
        const typeLabel = s.revelationType === "Meccan" ? "مكية" : "مدنية";
        return `
          <button
            type="button"
            class="surah-item${isCurrent ? " active" : ""}"
            data-surah="${s.number}"
            role="listitem"
          >
            <div class="surah-num-badge"><span>${toArabicDigits(s.number)}</span></div>
            <div class="surah-item-info">
              <div class="surah-item-name">${s.name}</div>
              <div class="surah-item-meta">
                <span>${typeLabel}</span>
                <span>•</span>
                <span>${toArabicDigits(s.numberOfAyahs)} آيات</span>
              </div>
            </div>
            ${
              isPlayingThis
                ? `<svg class="surah-item-playing" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9 9 9 0 0 0-9-9Zm-1.5 12.5v-7l5.5 3.5-5.5 3.5Z"/></svg>`
                : ""
            }
          </button>
        `;
      })
      .join("");
  }

  function updatePrevNextButtons() {
    const prev = state.surahs.find((s) => s.number === state.currentSurahNum - 1);
    const next = state.surahs.find((s) => s.number === state.currentSurahNum + 1);

    el.prevSurahBtn.disabled = !prev;
    el.prevSurahName.textContent = prev ? prev.name : "بداية المصحف";

    el.nextSurahBtn.disabled = !next;
    el.nextSurahName.textContent = next ? next.name : "خاتمة المصحف";
  }

  function updateHeaderMetadata(juz, page) {
    const text = `الجزء ${toArabicDigits(juz)} · ص ${toArabicDigits(page)}`;
    el.headerMeta.textContent = text;
    el.surahJuzChip.textContent = `الجزء ${toArabicDigits(juz)}`;
    el.surahPageChip.textContent = `ص ${toArabicDigits(page)}`;
  }

  function updatePlaySurahBtnUI() {
    const playingThisSurah =
      state.isPlaying && state.playingSurahNum === state.currentSurahNum;
    el.playSurahBtn.classList.toggle("is-playing", playingThisSurah);
    el.playSurahLabel.textContent = playingThisSurah ? "إيقاف التلاوة" : "استماع للسورة";
  }

  // Load & Render Surah
  async function loadSurah(surahNum, options = {}) {
    const { scrollToAyah = null, autoPlay = false, autoPlayIndex = 0 } = options;
    const clamped = Math.min(114, Math.max(1, surahNum));
    state.currentSurahNum = clamped;
    hidePopover();
    closeSidebarMobile();
    writeStore(STORAGE_KEYS.lastRead, { surah: clamped, ayah: scrollToAyah || 1 });

    // Optimistic title from surah list
    const listMeta = state.surahs.find((s) => s.number === clamped);
    if (listMeta) {
      el.surahTitle.textContent = listMeta.name;
      el.surahTypeChip.textContent = listMeta.revelationType === "Meccan" ? "مكية" : "مدنية";
      el.surahAyahCountChip.textContent = `${toArabicDigits(listMeta.numberOfAyahs)} آيات`;
    }

    el.bismillahBlock.classList.toggle("hidden", clamped === 1 || clamped === 9);
    el.quranContent.innerHTML = `
      <div class="skeleton-wrap">
        <div class="skeleton-line w90"></div>
        <div class="skeleton-line w100"></div>
        <div class="skeleton-line w85"></div>
        <div class="skeleton-line w95"></div>
        <div class="skeleton-line w70"></div>
      </div>
    `;

    updatePrevNextButtons();
    renderSurahList();
    updatePlaySurahBtnUI();

    if (!scrollToAyah) {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }

    try {
      const data = await fetchSurahText(clamped);
      if (state.currentSurahNum !== clamped) return; // stale request guard

      state.currentSurahData = data;
      el.surahTitle.textContent = data.name;
      el.surahTypeChip.textContent = data.revelationType === "Meccan" ? "مكية" : "مدنية";
      el.surahAyahCountChip.textContent = `${toArabicDigits(data.numberOfAyahs)} آيات`;
      if (data.ayahs[0]) {
        updateHeaderMetadata(data.ayahs[0].juz, data.ayahs[0].page);
      }
      renderAyahs();

      if (scrollToAyah) {
        requestAnimationFrame(() => highlightAndScrollToAyah(scrollToAyah, true));
      }

      if (autoPlay) {
        await playAyah(clamped, autoPlayIndex);
      }
    } catch {
      if (state.currentSurahNum !== clamped) return;
      el.quranContent.innerHTML = `
        <div class="error-state">
          <p>تعذر تحميل نص السورة. تأكد من الاتصال بالإنترنت ثم حاول مجدداً.</p>
          <button type="button" class="retry-btn" id="retrySurahBtn">إعادة المحاولة</button>
        </div>
      `;
      document.getElementById("retrySurahBtn")?.addEventListener("click", () => loadSurah(clamped, options));
    }
  }

  function renderAyahs() {
    const data = state.currentSurahData;
    if (!data) return;

    const bookmark = state.bookmark;
    const isPlayingSurah = state.playingSurahNum === data.number;

    if (state.viewMode === "mushaf") {
      el.quranContent.innerHTML = data.ayahs
        .map((a, idx) => {
          const isBookmarked =
            bookmark && bookmark.surah === data.number && bookmark.ayah === a.numberInSurah;
          const isPlaying = isPlayingSurah && state.playingAyahIndex === idx;
          const classes = [
            "ayah-inline",
            isBookmarked ? "is-bookmarked" : "",
            isPlaying ? "is-playing" : "",
          ]
            .filter(Boolean)
            .join(" ");
          const sajda = a.sajda ? `<span class="sajda-mark" title="آية سجدة">۩</span>` : "";
          return `<span class="${classes}" data-ayah="${a.numberInSurah}" data-idx="${idx}">${a.text}${sajda}<span class="ayah-marker" aria-label="الآية ${a.numberInSurah}">${toArabicDigits(a.numberInSurah)}</span></span>`;
        })
        .join(" ");
    } else {
      el.quranContent.innerHTML = data.ayahs
        .map((a, idx) => {
          const isBookmarked =
            bookmark && bookmark.surah === data.number && bookmark.ayah === a.numberInSurah;
          const isPlaying = isPlayingSurah && state.playingAyahIndex === idx;
          const sajda = a.sajda ? `<span class="sajda-mark" title="آية سجدة">۩</span>` : "";
          return `
            <article class="ayah-card${isPlaying ? " is-playing" : ""}" data-ayah="${a.numberInSurah}" data-idx="${idx}">
              <div class="ayah-card-head">
                <div class="ayah-card-num">
                  <span class="pill">الآية ${toArabicDigits(a.numberInSurah)}</span>
                  <span class="ayah-card-meta">الجزء ${toArabicDigits(a.juz)} · ص ${toArabicDigits(a.page)}</span>
                </div>
                <div class="ayah-card-actions">
                  <button type="button" class="mini-action-btn" data-action="play" data-idx="${idx}" title="تلاوة هذه الآية" aria-label="تلاوة الآية ${a.numberInSurah}">
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l10.5-6.5L8 5.5Z"/></svg>
                  </button>
                  <button type="button" class="mini-action-btn${isBookmarked ? " active" : ""}" data-action="bookmark" data-ayah="${a.numberInSurah}" title="حفظ علامة مرجعية" aria-label="حفظ علامة عند الآية ${a.numberInSurah}">
                    <svg viewBox="0 0 24 24" fill="${isBookmarked ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.8"><path d="M6 3a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v19l-6-3.8L6 22V3Z"/></svg>
                  </button>
                  <button type="button" class="mini-action-btn" data-action="copy" data-ayah="${a.numberInSurah}" title="نسخ الآية" aria-label="نسخ الآية ${a.numberInSurah}">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                  </button>
                </div>
              </div>
              <div class="ayah-card-text" data-action="play" data-idx="${idx}">${a.text}${sajda}</div>
            </article>
          `;
        })
        .join("");
    }
  }

  function highlightActiveAyahInDOM() {
    el.quranContent
      .querySelectorAll(".is-playing")
      .forEach((node) => node.classList.remove("is-playing"));

    if (
      state.playingSurahNum === state.currentSurahNum &&
      state.playingAyahIndex !== null
    ) {
      const target = el.quranContent.querySelector(`[data-idx="${state.playingAyahIndex}"]`);
      if (target) {
        target.classList.add("is-playing");
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        const ayahObj = state.currentSurahData?.ayahs[state.playingAyahIndex];
        if (ayahObj) updateHeaderMetadata(ayahObj.juz, ayahObj.page);
      }
    }
  }

  function highlightAndScrollToAyah(ayahNum, flash = false) {
    const target = el.quranContent.querySelector(`[data-ayah="${ayahNum}"]`);
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    if (flash) {
      target.classList.add("is-selected");
      setTimeout(() => target.classList.remove("is-selected"), 1800);
    }
  }

  // Popover Actions (Mushaf View)
  function showPopoverForAyah(ayahEl) {
    const ayahNum = Number(ayahEl.dataset.ayah);
    state.selectedAyah = ayahNum;

    el.quranContent
      .querySelectorAll(".is-selected")
      .forEach((n) => n.classList.remove("is-selected"));
    ayahEl.classList.add("is-selected");

    const isBookmarked =
      state.bookmark &&
      state.bookmark.surah === state.currentSurahNum &&
      state.bookmark.ayah === ayahNum;

    el.popoverTitle.textContent = `الآية ${toArabicDigits(ayahNum)}`;
    el.popBookmarkText.textContent = isBookmarked ? "إزالة" : "علامة";
    el.ayahPopover.classList.remove("hidden");

    const rect = ayahEl.getBoundingClientRect();
    const popRect = el.ayahPopover.getBoundingClientRect();

    let top = rect.top - popRect.height - 10;
    if (top < 74) top = rect.bottom + 10;
    top = Math.min(top, window.innerHeight - 150);

    let left = rect.left + rect.width / 2 - popRect.width / 2;
    left = Math.max(12, Math.min(left, window.innerWidth - popRect.width - 12));

    el.ayahPopover.style.top = `${top}px`;
    el.ayahPopover.style.left = `${left}px`;
  }

  function hidePopover() {
    el.ayahPopover.classList.add("hidden");
    el.quranContent
      .querySelectorAll(".is-selected")
      .forEach((n) => n.classList.remove("is-selected"));
    state.selectedAyah = null;
  }

  function toggleBookmark(ayahNum) {
    if (!state.currentSurahData) return;
    const isSame =
      state.bookmark &&
      state.bookmark.surah === state.currentSurahNum &&
      state.bookmark.ayah === ayahNum;

    if (isSame) {
      state.bookmark = null;
      writeStore(STORAGE_KEYS.bookmark, null);
      showToast("تمت إزالة العلامة المرجعية");
    } else {
      state.bookmark = {
        surah: state.currentSurahNum,
        ayah: ayahNum,
        surahName: state.currentSurahData.name,
      };
      writeStore(STORAGE_KEYS.bookmark, state.bookmark);
      showToast(`تم حفظ العلامة عند الآية ${toArabicDigits(ayahNum)}`);
    }
    updateBookmarkUI();
    renderAyahs();
  }

  async function copyAyah(ayahNum) {
    const ayahObj = state.currentSurahData?.ayahs.find((a) => a.numberInSurah === ayahNum);
    if (!ayahObj) return;
    const text = `﴿${ayahObj.text}﴾ [${shortSurahName(state.currentSurahData.name)}: ${toArabicDigits(ayahNum)}]`;
    try {
      await navigator.clipboard.writeText(text);
      showToast("تم نسخ الآية الكريمة");
    } catch {
      // Fallback textarea copy
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        showToast("تم نسخ الآية الكريمة");
      } catch {
        showToast("تعذر نسخ النص تلقائياً");
      }
      ta.remove();
    }
  }

  // Audio Playback Engine
  function setLoadingState(isLoading) {
    el.audioPlayer.classList.toggle("is-loading", isLoading);
  }

  function updateMediaSession() {
    if (!("mediaSession" in navigator) || !state.playingSurahAyahs) return;
    const surahMeta = state.surahs.find((s) => s.number === state.playingSurahNum);
    const title = surahMeta
      ? `${surahMeta.name} — الآية ${toArabicDigits((state.playingAyahIndex || 0) + 1)}`
      : `الآية ${toArabicDigits((state.playingAyahIndex || 0) + 1)}`;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title,
        artist: getReciterName(state.reciterId),
        album: "المصحف الشريف",
      });
    } catch {
      /* ignore unsupported browsers */
    }
  }

  function preloadNextAyah() {
    if (!state.playingAudioList || state.playingAyahIndex === null) return;
    const nextEntry = state.playingAudioList[state.playingAyahIndex + 1];
    if (nextEntry?.audio) {
      state.preloadAudio.src = nextEntry.audio;
      state.preloadAudio.preload = "auto";
    }
  }

  let playRequestToken = 0;

  async function playAyah(surahNum, ayahIndex) {
    const token = ++playRequestToken;
    setLoadingState(true);
    state.usedSecondaryForCurrent = false;
    el.seekSlider.value = "0";
    el.currentTimeLabel.textContent = "٠:٠٠";
    el.durationLabel.textContent = "٠:٠٠";

    try {
      const [textData, audioList] = await Promise.all([
        fetchSurahText(surahNum),
        fetchSurahAudio(surahNum, state.reciterId),
      ]);

      if (token !== playRequestToken) return;

      if (ayahIndex < 0 || ayahIndex >= audioList.length) {
        setLoadingState(false);
        return;
      }

      state.playingSurahNum = surahNum;
      state.playingAyahIndex = ayahIndex;
      state.playingSurahAyahs = textData.ayahs;
      state.playingAudioList = audioList;

      const entry = audioList[ayahIndex];
      el.audio.src = entry.audio;
      el.audio.playbackRate = SPEEDS[state.speedIdx];

      el.npTitle.textContent = `${textData.name} · الآية ${toArabicDigits(ayahIndex + 1)}`;
      el.npSub.textContent = getReciterName(state.reciterId);

      highlightActiveAyahInDOM();
      renderSurahList();
      updatePlaySurahBtnUI();
      updateMediaSession();

      await el.audio.play();
      if (token !== playRequestToken) return;
      state.isPlaying = true;
      el.audioPlayer.classList.add("is-playing");
      setLoadingState(false);
      updatePlaySurahBtnUI();
      renderSurahList();
      writeStore(STORAGE_KEYS.lastRead, { surah: surahNum, ayah: ayahIndex + 1 });
      preloadNextAyah();
    } catch (err) {
      if (token !== playRequestToken) return;
      setLoadingState(false);
      // Try secondary MP3 if playback failed due to media source error
      const entry = state.playingAudioList?.[ayahIndex];
      if (!state.usedSecondaryForCurrent && entry?.audioSecondary?.[0]) {
        state.usedSecondaryForCurrent = true;
        el.audio.src = entry.audioSecondary[0];
        el.audio.play().catch(() => showToast("تعذر تشغيل التلاوة الصوتية"));
      } else if (err?.name !== "AbortError") {
        showToast("تعذر تشغيل التلاوة، تأكد من الاتصال بالإنترنت");
      }
    }
  }

  function togglePlayPause() {
    if (!state.playingSurahNum || !el.audio.src) {
      playAyah(state.currentSurahNum, 0);
      return;
    }

    if (el.audio.paused) {
      el.audio.play().catch(() => showToast("تعذر استئناف التلاوة"));
    } else {
      el.audio.pause();
    }
  }

  async function playNextAyah() {
    if (!state.playingSurahNum || !state.playingAudioList) {
      await playAyah(state.currentSurahNum, 0);
      return;
    }
    const nextIdx = state.playingAyahIndex + 1;
    if (nextIdx < state.playingAudioList.length) {
      await playAyah(state.playingSurahNum, nextIdx);
    } else if (state.repeatMode === "surah") {
      await playAyah(state.playingSurahNum, 0);
    } else if (state.playingSurahNum < 114) {
      const nextSurah = state.playingSurahNum + 1;
      await loadSurah(nextSurah, { autoPlay: true, autoPlayIndex: 0 });
    } else {
      state.isPlaying = false;
      el.audioPlayer.classList.remove("is-playing");
      updatePlaySurahBtnUI();
      showToast("تمت تلاوة القرآن الكريم كاملاً");
    }
  }

  async function playPrevAyah() {
    if (!state.playingSurahNum || !state.playingAudioList) return;
    if (el.audio.currentTime > 3) {
      el.audio.currentTime = 0;
      return;
    }
    const prevIdx = state.playingAyahIndex - 1;
    if (prevIdx >= 0) {
      await playAyah(state.playingSurahNum, prevIdx);
    } else if (state.playingSurahNum > 1) {
      const prevSurah = state.playingSurahNum - 1;
      const prevText = await fetchSurahText(prevSurah);
      await loadSurah(prevSurah, {
        autoPlay: true,
        autoPlayIndex: prevText.ayahs.length - 1,
      });
    }
  }

  // Event Wiring
  function bindEvents() {
    el.openDrawerBtn.addEventListener("click", openSidebar);
    el.closeDrawerBtn.addEventListener("click", closeSidebarMobile);
    el.drawerBackdrop.addEventListener("click", closeSidebarMobile);

    el.brandHome.addEventListener("click", () => {
      window.scrollTo({ top: 0, behavior: "smooth" });
    });

    el.themeToggleBtn.addEventListener("click", () => {
      applyTheme(state.theme === "dark" ? "light" : "dark");
    });

    el.fontIncBtn.addEventListener("click", () => {
      applyFontSize(state.fontSize + 2);
      showToast(`حجم الخط: ${toArabicDigits(state.fontSize)}`);
    });

    el.fontDecBtn.addEventListener("click", () => {
      applyFontSize(state.fontSize - 2);
      showToast(`حجم الخط: ${toArabicDigits(state.fontSize)}`);
    });

    el.viewMushafBtn.addEventListener("click", () => applyViewMode("mushaf"));
    el.viewAyahBtn.addEventListener("click", () => applyViewMode("ayah"));
    el.mobileViewToggleBtn?.addEventListener("click", () => {
      applyViewMode(state.viewMode === "mushaf" ? "ayah" : "mushaf");
    });

    el.bookmarkJumpBtn.addEventListener("click", () => {
      if (!state.bookmark) return;
      if (state.bookmark.surah === state.currentSurahNum) {
        highlightAndScrollToAyah(state.bookmark.ayah, true);
      } else {
        loadSurah(state.bookmark.surah, { scrollToAyah: state.bookmark.ayah });
      }
    });

    el.surahSearchInput.addEventListener("input", (e) => {
      state.searchQuery = e.target.value;
      renderSurahList();
    });

    el.filterPills.forEach((pill) => {
      pill.addEventListener("click", () => {
        el.filterPills.forEach((p) => p.classList.remove("active"));
        pill.classList.add("active");
        state.filter = pill.dataset.filter;
        renderSurahList();
      });
    });

    el.surahList.addEventListener("click", (e) => {
      const btn = e.target.closest(".surah-item");
      if (!btn) return;
      const num = Number(btn.dataset.surah);
      loadSurah(num);
    });

    el.prevSurahBtn.addEventListener("click", () => {
      if (state.currentSurahNum > 1) loadSurah(state.currentSurahNum - 1);
    });

    el.nextSurahBtn.addEventListener("click", () => {
      if (state.currentSurahNum < 114) loadSurah(state.currentSurahNum + 1);
    });

    el.playSurahBtn.addEventListener("click", () => {
      if (state.playingSurahNum === state.currentSurahNum) {
        togglePlayPause();
      } else {
        playAyah(state.currentSurahNum, 0);
      }
    });

    el.surahReciterQuickBtn.addEventListener("click", () => {
      el.reciterSelect.focus();
      if (typeof el.reciterSelect.showPicker === "function") {
        try {
          el.reciterSelect.showPicker();
        } catch {
          el.reciterSelect.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      }
    });

    // Interactions inside reading content
    el.quranContent.addEventListener("click", (e) => {
      const actionBtn = e.target.closest("[data-action]");
      if (actionBtn) {
        const action = actionBtn.dataset.action;
        if (action === "play") {
          playAyah(state.currentSurahNum, Number(actionBtn.dataset.idx));
        } else if (action === "bookmark") {
          toggleBookmark(Number(actionBtn.dataset.ayah));
        } else if (action === "copy") {
          copyAyah(Number(actionBtn.dataset.ayah));
        }
        return;
      }

      const inlineAyah = e.target.closest(".ayah-inline");
      if (inlineAyah) {
        e.stopPropagation();
        if (state.selectedAyah === Number(inlineAyah.dataset.ayah)) {
          hidePopover();
        } else {
          showPopoverForAyah(inlineAyah);
        }
      }
    });

    // Popover actions
    el.popPlayBtn.addEventListener("click", () => {
      if (state.selectedAyah !== null) {
        const idx = state.selectedAyah - 1;
        hidePopover();
        playAyah(state.currentSurahNum, idx);
      }
    });

    el.popBookmarkBtn.addEventListener("click", () => {
      if (state.selectedAyah !== null) {
        const num = state.selectedAyah;
        hidePopover();
        toggleBookmark(num);
      }
    });

    el.popCopyBtn.addEventListener("click", () => {
      if (state.selectedAyah !== null) {
        const num = state.selectedAyah;
        hidePopover();
        copyAyah(num);
      }
    });

    document.addEventListener("click", (e) => {
      if (!el.ayahPopover.classList.contains("hidden") && !el.ayahPopover.contains(e.target)) {
        hidePopover();
      }
    });

    // Audio player controls
    el.playPauseBtn.addEventListener("click", togglePlayPause);
    el.nextAyahBtn.addEventListener("click", playNextAyah);
    el.prevAyahBtn.addEventListener("click", playPrevAyah);

    el.reciterSelect.addEventListener("change", async (e) => {
      state.reciterId = e.target.value;
      writeStore(STORAGE_KEYS.reciter, state.reciterId);
      const name = getReciterName(state.reciterId);
      el.quickReciterLabel.textContent = name;
      el.npSub.textContent = name;
      showToast(`القارئ: ${name}`);

      if (state.playingSurahNum !== null) {
        const wasPlaying = !el.audio.paused;
        const surah = state.playingSurahNum;
        const idx = state.playingAyahIndex || 0;
        if (wasPlaying) {
          await playAyah(surah, idx);
        } else {
          // Pre-update cache & src lazily
          try {
            const list = await fetchSurahAudio(surah, state.reciterId);
            state.playingAudioList = list;
            if (list[idx]?.audio) el.audio.src = list[idx].audio;
            updateMediaSession();
          } catch {
            /* ignore until user hits play */
          }
        }
      }
    });

    el.repeatBtn.addEventListener("click", () => {
      const order = ["none", "ayah", "surah"];
      state.repeatMode = order[(order.indexOf(state.repeatMode) + 1) % order.length];
      el.repeatBtn.classList.toggle("active", state.repeatMode !== "none");
      if (state.repeatMode === "ayah") {
        el.repeatBadge.textContent = "١";
        el.repeatBtn.title = "وضع التكرار: تكرار الآية";
        showToast("تكرار الآية الحالية");
      } else if (state.repeatMode === "surah") {
        el.repeatBadge.textContent = "س";
        el.repeatBtn.title = "وضع التكرار: تكرار السورة";
        showToast("تكرار السورة كاملة");
      } else {
        el.repeatBadge.textContent = "";
        el.repeatBtn.title = "وضع التكرار: إيقاف";
        showToast("تم إيقاف التكرار");
      }
    });

    el.speedBtn.addEventListener("click", () => {
      state.speedIdx = (state.speedIdx + 1) % SPEEDS.length;
      const rate = SPEEDS[state.speedIdx];
      el.audio.playbackRate = rate;
      el.speedBtn.textContent = `${rate}×`;
      showToast(`سرعة التلاوة: ${rate}×`);
    });

    el.seekSlider.addEventListener("input", () => {
      if (Number.isFinite(el.audio.duration) && el.audio.duration > 0) {
        el.audio.currentTime = (Number(el.seekSlider.value) / 100) * el.audio.duration;
      }
    });

    // Native audio events
    el.audio.addEventListener("play", () => {
      state.isPlaying = true;
      el.audioPlayer.classList.add("is-playing");
      updatePlaySurahBtnUI();
      renderSurahList();
    });

    el.audio.addEventListener("pause", () => {
      state.isPlaying = false;
      el.audioPlayer.classList.remove("is-playing");
      updatePlaySurahBtnUI();
      renderSurahList();
    });

    el.audio.addEventListener("timeupdate", () => {
      const { currentTime, duration } = el.audio;
      el.currentTimeLabel.textContent = formatTime(currentTime);
      if (Number.isFinite(duration) && duration > 0) {
        el.durationLabel.textContent = formatTime(duration);
        el.seekSlider.value = String((currentTime / duration) * 100);
      }
    });

    el.audio.addEventListener("waiting", () => setLoadingState(true));
    el.audio.addEventListener("canplay", () => setLoadingState(false));

    el.audio.addEventListener("ended", () => {
      if (state.repeatMode === "ayah") {
        el.audio.currentTime = 0;
        el.audio.play().catch(() => {});
      } else {
        playNextAyah();
      }
    });

    el.audio.addEventListener("error", () => {
      setLoadingState(false);
      const entry = state.playingAudioList?.[state.playingAyahIndex];
      if (!state.usedSecondaryForCurrent && entry?.audioSecondary?.[0]) {
        state.usedSecondaryForCurrent = true;
        el.audio.src = entry.audioSecondary[0];
        el.audio.play().catch(() => {});
      } else if (state.playingSurahNum !== null) {
        showToast("تعذر تحميل المقطع الصوتي لهذه الآية");
      }
    });

    // Media Session controls (lock screen / notifications)
    if ("mediaSession" in navigator) {
      try {
        navigator.mediaSession.setActionHandler("play", togglePlayPause);
        navigator.mediaSession.setActionHandler("pause", togglePlayPause);
        navigator.mediaSession.setActionHandler("nexttrack", playNextAyah);
        navigator.mediaSession.setActionHandler("previoustrack", playPrevAyah);
      } catch {
        /* ignore */
      }
    }

    // Keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.code === "Space") {
        e.preventDefault();
        togglePlayPause();
      } else if (e.key === "ArrowLeft") {
        playNextAyah();
      } else if (e.key === "ArrowRight") {
        playPrevAyah();
      } else if (e.key === "Escape") {
        hidePopover();
        closeSidebarMobile();
      }
    });

    window.addEventListener("resize", () => {
      if (!isMobileViewport()) closeSidebarMobile();
      hidePopover();
    });
  }

  // Initialize
  function init() {
    applyTheme(state.theme);
    applyFontSize(state.fontSize);
    populateReciters();
    updateBookmarkUI();
    applyViewMode(state.viewMode);
    bindEvents();
    loadSurahList();
    loadSurah(state.currentSurahNum);
  }

  init();
})();
