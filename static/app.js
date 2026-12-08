/**
 * 英语词汇积累本 · 前端主逻辑（原生 JavaScript，无编译依赖）
 */

const state = {
  vocab: [],
  stats: {
    total: 0,
    mastered: 0,
    review: 0,
    consolidate: 0,
    mastery_rate: 0,
    categories: [],
    statuses: ["已掌握", "需重点复习", "待巩固"],
  },
  enVoices: [],
  zhVoices: [],
  promptTemplate: "",
  activeTab: "vocab",
  audioPlayer: null,
  ttsFallbackNotified: false,
  practice: {
    mode: "flashcard", // flashcard | spelling | quiz
    queue: [],
    index: 0,
    flipped: false,
    flashcardRatedStatus: null, // 未翻面直接点击自评后记录所选状态，停留看答案等待切题
    answered: false,
    correctCount: 0,
    wrongCount: 0,
    wrongItems: [],
    currentQuiz: null,
    spellingResult: null,
  },
  audioPollTimer: null,
};

// ---------------- 工具函数 ----------------

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function todayISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function showToast(message, type = "info", duration = 3200) {
  const container = $("toast-container");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.25s ease";
    setTimeout(() => el.remove(), 260);
  }, duration);
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({ ok: false, message: "服务器响应异常" }));
  if (!res.ok || data.ok === false) {
    throw new Error(data.message || `请求失败（${res.status}）`);
  }
  return data;
}

function getCategoryBadgeClass(cat) {
  if (!cat) return "";
  if (cat.includes("第一档")) return "cat-1";
  if (cat.includes("第二档")) return "cat-2";
  if (cat.includes("第三档")) return "cat-3";
  return "";
}

function getStatusSelectClass(status) {
  if (status === "已掌握") return "st-mastered";
  if (status === "需重点复习") return "st-review";
  return "st-consolidate";
}

function splitMeaningSenses(meaning) {
  const raw = (meaning || "").trim();
  if (!raw) return [];
  return raw
    .split(/[；;]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function renderMeaningChipsHtml(meaning, compact = false) {
  const senses = splitMeaningSenses(meaning);
  if (senses.length === 0) {
    return compact
      ? '<span class="muted-tip">未填写</span>'
      : '<div class="fc-meaning">（暂无常见释义）</div>';
  }
  if (compact) {
    if (senses.length === 1) {
      return `<span>${escapeHtml(senses[0])}</span>`;
    }
    return `<div class="meaning-tags-inline">${senses
      .map((s) => `<span class="meaning-tag-sm">${escapeHtml(s)}</span>`)
      .join("")}</div>`;
  }
  return `
    <div class="fc-meaning-section">
      <div class="fc-meaning-heading">常见释义</div>
      <div class="fc-meaning-chips">
        ${senses.map((s) => `<span class="fc-meaning-chip">${escapeHtml(s)}</span>`).join("")}
      </div>
    </div>
  `;
}

function splitFormsItems(formsText) {
  const raw = (formsText || "").trim();
  if (!raw) return [];
  return raw
    .split(/[；;]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function renderFormsChipsHtml(formsText, compact = false) {
  const parts = splitFormsItems(formsText);
  if (parts.length === 0) return "";
  const chipClass = compact ? "form-chip-sm" : "form-chip";
  return parts
    .map((part) => {
      const m = part.match(/^([^:：]{1,10})[:：]\s*(.+)$/);
      if (m) {
        return `<span class="${chipClass}"><span class="form-chip-key">${escapeHtml(m[1].trim())}</span><span class="form-chip-val">${escapeHtml(m[2].trim())}</span></span>`;
      }
      return `<span class="${chipClass}"><span class="form-chip-val">${escapeHtml(part)}</span></span>`;
    })
    .join("");
}

function extractEnglishSentence(example) {
  const raw = (example || "").trim();
  if (!raw) return "";
  const prefix = raw.split(/[（(\u4e00-\u9fff]/)[0].trim();
  const words = prefix.match(/[A-Za-z][A-Za-z'\-]*/g) || [];
  if (words.length >= 2) return prefix;
  if (!/[\u4e00-\u9fff]/.test(raw) && words.length >= 1) return raw;
  return "";
}

// ---------------- 即时点读发音（edge-tts 缓存 + 浏览器语音回退） ----------------

function speakWithBrowserFallback(text, lang = "en") {
  if (!("speechSynthesis" in window)) {
    showToast("当前浏览器不支持本地语音朗读，且微软语音服务暂时不可用。", "error", 4500);
    return;
  }
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text.replace(/\s*\/\s*/g, ", "));
    utter.lang = lang === "zh" ? "zh-CN" : "en-US";
    utter.rate = 0.95;
    window.speechSynthesis.speak(utter);
  } catch (e) {
    showToast("浏览器朗读失败：" + e.message, "error");
  }
}

let speakRequestSeq = 0;
let speakAbortController = null;

function stopCurrentSpeech() {
  speakRequestSeq += 1;
  if (speakAbortController) {
    speakAbortController.abort();
    speakAbortController = null;
  }
  if (state.audioPlayer) {
    state.audioPlayer.pause();
    state.audioPlayer = null;
  }
  if ("speechSynthesis" in window) {
    try {
      window.speechSynthesis.cancel();
    } catch (_) {}
  }
  document.querySelectorAll(".speak-btn.speaking").forEach((b) => b.classList.remove("speaking"));
}

async function speakText(text, lang = "en", btnEl = null) {
  const cleaned = (text || "").trim();
  if (!cleaned) return;

  stopCurrentSpeech();
  const reqSeq = speakRequestSeq;
  const controller = new AbortController();
  speakAbortController = controller;
  if (btnEl) btnEl.classList.add("speaking");

  const voice =
    lang === "en"
      ? ($("audio-en-voice")?.value || "en-US-JennyNeural")
      : ($("audio-zh-voice")?.value || "zh-CN-XiaoxiaoNeural");
  const url = `/api/tts/speak?text=${encodeURIComponent(cleaned)}&lang=${encodeURIComponent(lang)}&voice=${encodeURIComponent(voice)}`;

  try {
    const res = await fetch(url, { signal: controller.signal });
    if (reqSeq !== speakRequestSeq) return;
    if (!res.ok) {
      let errMsg = "微软语音服务暂时无法连接";
      try {
        const errData = await res.json();
        if (errData.message) errMsg = errData.message;
      } catch (_) {}
      if (!state.ttsFallbackNotified) {
        showToast(`${errMsg} 已自动切换为浏览器自带发音。`, "warn", 5200);
        state.ttsFallbackNotified = true;
      }
      speakWithBrowserFallback(cleaned, lang);
      if (btnEl) setTimeout(() => btnEl.classList.remove("speaking"), 800);
      return;
    }

    const blob = await res.blob();
    if (reqSeq !== speakRequestSeq) return;
    const objectUrl = URL.createObjectURL(blob);
    const audio = new Audio(objectUrl);
    state.audioPlayer = audio;
    const cleanup = () => {
      if (btnEl) btnEl.classList.remove("speaking");
      URL.revokeObjectURL(objectUrl);
    };
    audio.onended = cleanup;
    audio.onerror = () => {
      cleanup();
      if (reqSeq === speakRequestSeq) speakWithBrowserFallback(cleaned, lang);
    };
    await audio.play();
  } catch (err) {
    if (err && err.name === "AbortError") return;
    if (reqSeq !== speakRequestSeq) return;
    if (!state.ttsFallbackNotified) {
      showToast("微软语音服务暂时无法连接，已自动切换为浏览器自带发音。", "warn", 4800);
      state.ttsFallbackNotified = true;
    }
    speakWithBrowserFallback(cleaned, lang);
    if (btnEl) setTimeout(() => btnEl.classList.remove("speaking"), 800);
  }
}

// ---------------- 数据加载与同步 ----------------

async function copyTextToClipboard(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      // 回退到传统复制方案
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.top = "-9999px";
  ta.style.left = "-9999px";
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch (_) {
    ok = false;
  }
  ta.remove();
  return ok;
}

async function copyAiPrompt(customTemplate = null) {
  let tpl = customTemplate !== null ? customTemplate : state.promptTemplate;
  if (!tpl) {
    try {
      const res = await apiJson("/api/prompt-template");
      tpl = res.template || "";
      state.promptTemplate = tpl;
    } catch (err) {
      showToast("获取提示词模板失败：" + err.message, "error");
      return;
    }
  }
  const today = todayISO();
  const finalPrompt = tpl.replace(/\{\{TODAY\}\}/g, today);
  const ok = await copyTextToClipboard(finalPrompt);
  if (ok) {
    showToast(`已复制（已自动填入今日日期 ${today}）`, "success", 3600);
  } else {
    showToast("自动复制受限，已为你打开弹窗，请按 Ctrl+C 手动复制。", "warn", 4500);
    openPromptModal();
  }
}

async function openPromptModal() {
  $("prompt-today-preview").textContent = todayISO();
  try {
    const res = await apiJson("/api/prompt-template");
    state.promptTemplate = res.template || "";
  } catch (_) {}
  $("prompt-template-textarea").value = state.promptTemplate;
  $("modal-prompt").classList.remove("hidden");
}

async function handleSavePromptTemplate() {
  const content = $("prompt-template-textarea").value;
  try {
    const res = await apiJson("/api/prompt-template", {
      method: "POST",
      body: JSON.stringify({ template: content }),
    });
    state.promptTemplate = res.template;
    showToast(res.message || "提示词模板已保存。", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function handleResetPromptTemplate() {
  if (!confirm("确定要将 AI 录词提示词恢复为初始默认模板吗？")) return;
  try {
    const res = await apiJson("/api/prompt-template/reset", { method: "POST" });
    state.promptTemplate = res.template;
    $("prompt-template-textarea").value = res.template;
    showToast(res.message || "已恢复默认模板。", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function loadMetaAndVocab() {
  const [metaRes, vocabRes] = await Promise.all([apiJson("/api/meta"), apiJson("/api/vocab")]);
  state.enVoices = metaRes.en_voices || [];
  state.zhVoices = metaRes.zh_voices || [];
  state.promptTemplate = metaRes.prompt_template || "";
  state.vocab = vocabRes.items || [];
  state.stats = vocabRes.stats || metaRes.stats;

  populateVoiceSelects();
  renderAll();
  refreshTtsCacheStatus();
}

async function refreshVocabOnly() {
  const vocabRes = await apiJson("/api/vocab");
  state.vocab = vocabRes.items || [];
  state.stats = vocabRes.stats;
  renderAll();
  refreshTtsCacheStatus();
}

function populateVoiceSelects() {
  const enSel = $("audio-en-voice");
  const zhSel = $("audio-zh-voice");
  if (enSel.options.length === 0) {
    enSel.innerHTML = state.enVoices
      .map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.label)}</option>`)
      .join("");
  }
  if (zhSel.options.length === 0) {
    zhSel.innerHTML = state.zhVoices
      .map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.label)}</option>`)
      .join("");
  }
  if (typeof applyAudioPreferences === "function") {
    applyAudioPreferences();
  }
}

function syncCategorySelects() {
  const cats = state.stats.categories || [];
  const targets = ["vocab-filter-category", "practice-category", "audio-category-filter"];
  targets.forEach((id) => {
    const sel = $(id);
    if (!sel) return;
    const prev = sel.value || "all";
    const firstLabel = id === "vocab-filter-category" ? "全部分类分级" : "全部分类";
    sel.innerHTML =
      `<option value="all">${firstLabel}</option>` +
      cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
    sel.value = cats.includes(prev) ? prev : "all";
  });

  // 弹窗里的分类下拉
  const modalSel = $("f-category-select");
  if (modalSel) {
    const prev = modalSel.value;
    modalSel.innerHTML =
      cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("") +
      `<option value="__custom__">＋ 自定义新分类...</option>`;
    if (prev && (cats.includes(prev) || prev === "__custom__")) {
      modalSel.value = prev;
    }
  }
}

function getTodayReviewWords() {
  const today = todayISO();
  const priority = word => word["掌握状态"] === "需重点复习" ? 0
    : (word.progress?.next_review_date || word.progress?.last_reviewed) ? 1 : 2;
  const due = word => word.progress?.next_review_date || word.progress?.last_reviewed?.slice(0, 10) || "";
  return state.vocab.filter(word => priority(word) === 0 || !word.progress?.next_review_date || due(word) <= today)
    .sort((a, b) => priority(a) - priority(b) || due(a).localeCompare(due(b)));
}

function renderTodayReviewCount() {
  $("today-review-count").textContent = getTodayReviewWords().length;
}

function renderStats() {
  renderTodayReviewCount();
  renderLearning();
  const s = state.stats;
  $("stat-total").textContent = s.total;
  $("stat-mastered").textContent = s.mastered;
  $("stat-review").textContent = s.review;
  $("stat-consolidate").textContent = s.consolidate;
  $("stat-rate").textContent = `${s.mastery_rate}%`;
  $("stat-rate-bar").style.width = `${Math.min(100, s.mastery_rate)}%`;

  const badge = $("nav-mistake-badge");
  if (s.review > 0) {
    badge.textContent = s.review;
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }
}

function renderAll() {
  renderStats();
  syncCategorySelects();
  renderVocabTable();
  renderMistakes();
  updatePracticeScopeCount();
  updateAudioScopePreview();
  updateTemplatePreviewText();
}

// ---------------- 页面切换 ----------------

function switchTab(tabName) {
  state.activeTab = tabName;
  if (tabName === "learning") renderLearning();
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tabName);
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `panel-${tabName}`);
  });

  if (tabName === "practice") {
    if (state.practice.queue.length === 0) startPracticeRound();
    else playBlindWord();
  }
  if (tabName === "audio") {
    loadAudioFileList();
  }
}

// ---------------- 1. 词库管理页 ----------------

function getFilteredVocab() {
  const kw = ($("vocab-search").value || "").trim().toLowerCase();
  const cat = $("vocab-filter-category").value;
  const st = $("vocab-filter-status").value;

  return state.vocab.filter((item) => {
    if (cat !== "all" && item["分类分级"] !== cat) return false;
    if (st !== "all" && item["掌握状态"] !== st) return false;
    if (kw) {
      const hay = [
        item["单词/短语"],
        item["分类分级"],
        item["音标与拆音"],
        item["界面意思"],
        item["生活延伸与超短例句"],
        item["易错点与备注"],
        item["词形变化与常见搭配"],
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });
}

function renderVocabTable() {
  const list = getFilteredVocab();
  const tbody = $("vocab-tbody");
  const emptyEl = $("vocab-empty");
  $("vocab-count-label").textContent = `当前显示 ${list.length} 条（词库共 ${state.vocab.length} 条）`;

  if (list.length === 0) {
    tbody.innerHTML = "";
    emptyEl.classList.remove("hidden");
    return;
  }
  emptyEl.classList.add("hidden");

  tbody.innerHTML = list
    .map((item) => {
      const key = escapeHtml(item._key);
      const word = escapeHtml(item["单词/短语"]);
      const cat = escapeHtml(item["分类分级"]);
      const phonetic = escapeHtml(item["音标与拆音"]);
      const meaning = escapeHtml(item["界面意思"]);
      const example = escapeHtml(item["生活延伸与超短例句"]);
      const note = escapeHtml(item["易错点与备注"]);
      const formsItems = splitFormsItems(item["词形变化与常见搭配"]);
      const formsHtml =
        formsItems.length > 0
          ? `<details class="forms-details">
               <summary>🔤 词形与搭配（${formsItems.length} 项）</summary>
               <div class="forms-tags-sm">${renderFormsChipsHtml(item["词形变化与常见搭配"], true)}</div>
             </details>`
          : "";
      const status = item["掌握状态"];
      const dateStr = escapeHtml(item["记录日期"]);
      const prog = item.progress || { correct_count: 0, wrong_count: 0 };
      const progText =
        prog.correct_count + prog.wrong_count > 0
          ? `<span>刷题：对 ${prog.correct_count} / 错 ${prog.wrong_count}</span>`
          : "";

      return `
        <tr>
          <td>
            <div class="word-cell-head">
              <span class="word-main">${word}</span>
              <button class="speak-btn" data-speak="${word}" data-lang="en" title="点击朗读发音">🔊</button>
            </div>
            ${phonetic ? `<div class="phonetic-text">${phonetic}</div>` : ""}
            <div class="word-sub-meta">
              <span>${dateStr}</span>
              ${progText}
            </div>
          </td>
          <td><span class="cat-badge ${getCategoryBadgeClass(item["分类分级"])}">${cat}</span></td>
          <td class="meaning-text">${renderMeaningChipsHtml(item["界面意思"], true)}</td>
          <td>
            ${example ? `<div class="example-text">${example}</div>` : ""}
            ${note ? `<div class="note-pill">💡 ${note}</div>` : ""}
            ${formsHtml}
          </td>
          <td>
            <select class="status-select ${getStatusSelectClass(status)}" data-status-key="${key}">
              <option value="已掌握" ${status === "已掌握" ? "selected" : ""}>已掌握</option>
              <option value="需重点复习" ${status === "需重点复习" ? "selected" : ""}>需重点复习</option>
              <option value="待巩固" ${status === "待巩固" ? "selected" : ""}>待巩固</option>
            </select>
          </td>
          <td>
            <div class="row-actions">
              <button class="btn btn-secondary btn-sm" data-edit-key="${key}">编辑</button>
              <button class="btn btn-ghost btn-sm" data-delete-key="${key}" title="删除该词">删除</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join("");
}

// ---------------- 新增 / 编辑弹窗 ----------------

function openWordModal(item = null) {
  syncCategorySelects();
  const isEdit = Boolean(item);
  $("modal-word-title").textContent = isEdit ? "编辑单词" : "新增单词";
  $("word-original-key").value = isEdit ? item._key : "";
  $("f-word").value = isEdit ? item["单词/短语"] : "";
  $("f-date").value = isEdit ? item["记录日期"] : todayISO();
  $("f-phonetic").value = isEdit ? item["音标与拆音"] : "";
  $("f-meaning").value = isEdit ? item["界面意思"] : "";
  $("f-example").value = isEdit ? item["生活延伸与超短例句"] : "";
  $("f-note").value = isEdit ? item["易错点与备注"] : "";
  $("f-forms").value = isEdit ? item["词形变化与常见搭配"] || "" : "";
  $("f-status").value = isEdit ? item["掌握状态"] : "待巩固";

  const catSel = $("f-category-select");
  const customInput = $("f-category-custom");
  const targetCat = isEdit ? item["分类分级"] : state.stats.categories[0] || "第一档：日常高频";
  if ([...catSel.options].some((o) => o.value === targetCat)) {
    catSel.value = targetCat;
    customInput.classList.add("hidden");
    customInput.value = "";
  } else {
    catSel.value = "__custom__";
    customInput.classList.remove("hidden");
    customInput.value = targetCat;
  }

  $("modal-word").classList.remove("hidden");
  $("f-word").focus();
}

async function handleSaveWord(e) {
  e.preventDefault();
  const originalKey = $("word-original-key").value;
  let category = $("f-category-select").value;
  if (category === "__custom__") {
    category = ($("f-category-custom").value || "").trim();
    if (!category) {
      showToast("请输入自定义分类名称，或选择已有分类。", "warn");
      $("f-category-custom").focus();
      return;
    }
  }

  const payload = {
    记录日期: $("f-date").value || todayISO(),
    "单词/短语": $("f-word").value.trim(),
    分类分级: category,
    音标与拆音: $("f-phonetic").value.trim(),
    界面意思: $("f-meaning").value.trim(),
    生活延伸与超短例句: $("f-example").value.trim(),
    掌握状态: $("f-status").value,
    易错点与备注: $("f-note").value.trim(),
    词形变化与常见搭配: $("f-forms").value.trim(),
  };

  try {
    if (originalKey) {
      await apiJson("/api/vocab/update", {
        method: "POST",
        body: JSON.stringify({ original_key: originalKey, data: payload }),
      });
      showToast("已保存修改。", "success");
    } else {
      await apiJson("/api/vocab", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      showToast("已添加新词汇。", "success");
    }
    $("modal-word").classList.add("hidden");
    await refreshVocabOnly();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function handleDeleteWord(wordKey) {
  const item = state.vocab.find((v) => v._key === wordKey);
  if (!item) return;
  if (!confirm(`确定要从词库中删除“${item["单词/短语"]}”吗？此操作无法撤销。`)) return;
  try {
    await apiJson("/api/vocab/delete", {
      method: "POST",
      body: JSON.stringify({ word_key: wordKey }),
    });
    showToast(`已删除“${item["单词/短语"]}”。`, "success");
    await refreshVocabOnly();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function handleQuickStatusChange(wordKey, newStatus) {
  try {
    const res = await apiJson("/api/vocab/status", {
      method: "POST",
      body: JSON.stringify({ word_key: wordKey, status: newStatus }),
    });
    const item = state.vocab.find((v) => v._key === wordKey);
    if (item) item["掌握状态"] = newStatus;
    state.stats = res.stats;
    renderAll();
    showToast(`已切换为「${newStatus}」`, "success", 1800);
  } catch (err) {
    showToast(err.message, "error");
    await refreshVocabOnly();
  }
}

// ---------------- 导入与导出 CSV ----------------

let activeImportTab = "paste";

function openImportModal() {
  $("import-result").classList.add("hidden");
  $("import-paste-text").value = "";
  $("import-file-input").value = "";
  $("import-file-name").textContent = "点击选择 .csv 文件";
  $("modal-import").classList.remove("hidden");
}

async function handleSubmitImport() {
  const submit = $("btn-submit-import");
  const dialog = $("import-preview");
  const confirm = $("confirm-import");
  const mode = document.querySelector('input[name="dup-mode"]:checked')?.value || "skip";
  const file = activeImportTab === "file" ? $("import-file-input").files[0] : null;
  if (activeImportTab === "file" && !file) {
    showToast("请先选择一个 CSV 文件。", "error");
    return;
  }
  const text = $("import-paste-text").value;
  async function send(preview, token) {
    if (!file) return apiJson("/api/vocab/import", {
      method: "POST", body: JSON.stringify({text, duplicate_mode: mode, preview, token}),
    });
    const body = new FormData();
    body.append("file", file);
    body.append("duplicate_mode", mode);
    body.append("preview", preview ? "1" : "0");
    if (token) body.append("token", token);
    const response = await fetch("/api/vocab/import", {method: "POST", body});
    const data = await response.json();
    if (!response.ok) throw new Error(data.message);
    return data;
  }
  submit.disabled = true;
  confirm.disabled = true;
  $("preview-updates").textContent = "";
  try {
    const data = await send(true);
    $("preview-rows").textContent = data.rows.map((row, i) =>
      [`第 ${i + 1} 条`, ...Object.entries(row).map(([k, v]) => `${k}：${v}`)].join("\n")
    ).join("\n\n");
    $("preview-updates").textContent = data.updates.length
      ? `将覆盖：${data.updates.join("、")}` : "没有已有词条会被覆盖。";
    confirm.disabled = false;
    confirm.onclick = async () => {
      confirm.disabled = true;
      try {
        const result = await send(false, data.token);
        dialog.close();
        $("modal-import").classList.add("hidden");
        showToast(result.message, "success");
        await refreshVocabOnly();
      } catch (error) {
        $("preview-updates").textContent = error.message;
      }
    };
  } catch (error) {
    $("preview-rows").textContent = error.message;
  } finally {
    submit.disabled = false;
    dialog.showModal();
  }
}

// ---------------- 2. 三种轻量刷题模式 ----------------

function getScopedPracticeWords() {
  const st = $("practice-status").value;
  const cat = $("practice-category").value;
  return state.vocab.filter((item) => {
    if (st === "review_and_consolidate") {
      if (item["掌握状态"] !== "需重点复习" && item["掌握状态"] !== "待巩固") return false;
    } else if (st !== "all" && item["掌握状态"] !== st) {
      return false;
    }
    if (cat !== "all" && item["分类分级"] !== cat) return false;
    return true;
  });
}

function updatePracticeScopeCount() {
  const count = getScopedPracticeWords().length;
  $("practice-scope-count").textContent = `当前范围：${count} 词`;
}

function shuffleArray(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function updateRoundRetry(item, retry) {
  const p = state.practice;
  if (p.index >= p.initialQueueLength) return;
  const index = p.queue.findIndex((word, i) => i >= p.initialQueueLength && word._key === item._key);
  if (retry && index < 0) p.queue.push(item);
  if (!retry && index >= 0) p.queue.splice(index, 1);
}

function startPracticeRound(customItems = null, ordered = false) {
  if (state.practice.ratingPending) return;
  stopCurrentSpeech();
  state.practice.attemptId = null;
  let list = customItems ? [...customItems] : getScopedPracticeWords();
  if (!ordered && $("practice-order").value === "shuffle") {
    list = shuffleArray(list);
  }
  state.practice.queue = list;
  state.practice.initialQueueLength = list.length;
  state.practice.blindPlayedIndex = null;
  state.practice.index = 0;
  state.practice.flipped = false;
  state.practice.flashcardRatedStatus = null;
  state.practice.answered = false;
  state.practice.correctCount = 0;
  state.practice.wrongCount = 0;
  state.practice.wrongItems = [];
  state.practice.currentQuiz = null;
  state.practice.spellingResult = null;
  renderPracticeStage();
}

function renderPracticeStage() {
  const practice = state.practice;
  const hideToggles = practice.mode === "quiz";
  if ($("practice-toggles")) $("practice-toggles").hidden = hideToggles;
  $("blind-control").hidden = hideToggles;
  playBlindWord();
  const stage = $("practice-stage");
  const p = state.practice;

  if (p.queue.length === 0) {
    stage.innerHTML = `
      <div class="empty-state">
        <h3>当前筛选范围内没有词汇</h3>
        <p>请调整上方“出题状态范围”或“分类范围”，然后点击“重新开始本轮”。</p>
      </div>
    `;
    return;
  }

  if (p.index >= p.queue.length) {
    const total = p.queue.length;
    const acc = total > 0 ? Math.round((p.correctCount / total) * 100) : 0;
    const hasWrongs = p.wrongItems.length > 0;
    stage.innerHTML = `
      <div class="round-complete">
        <h3>🎉 本轮刷题已完成！</h3>
        <p class="muted-tip">
          共练习 <strong>${total}</strong> 词 · 记住/答对 <strong class="score-ok">${p.correctCount}</strong> 词 ·
          模糊/答错 <strong class="score-bad">${p.wrongCount}</strong> 词 · 正确率 <strong>${acc}%</strong>
        </p>
        <div class="round-complete-actions">
          <button class="btn btn-primary" id="btn-round-again">🔄 再刷一轮</button>
          ${
            hasWrongs
              ? `<button class="btn btn-danger" id="btn-round-wrongs">🔥 只刷本轮没记住/答错的 ${p.wrongItems.length} 词</button>`
              : ""
          }
          <button class="btn btn-secondary" id="btn-round-to-mistakes">🔖 去错题本查看</button>
        </div>
      </div>
    `;
    $("btn-round-again").onclick = () => startPracticeRound();
    if (hasWrongs) {
      $("btn-round-wrongs").onclick = () => startPracticeRound(p.wrongItems);
    }
    $("btn-round-to-mistakes").onclick = () => switchTab("mistakes");
    return;
  }

  if (p.mode === "flashcard") {
    renderFlashcardMode();
  } else if (p.mode === "spelling") {
    renderSpellingMode();
  } else {
    renderQuizMode();
  }
}

function buildStageHeaderHtml() {
  const p = state.practice;
  return `
    <div class="stage-header">
      <div class="stage-progress">第 ${p.index + 1} / ${p.queue.length} 词</div>
      <div class="stage-score">
        <span class="score-ok">✓ 记住/答对：${p.correctCount}</span>
        <span class="score-bad">✗ 需巩固/错：${p.wrongCount}</span>
      </div>
    </div>
  `;
}

// --- 模式 1：翻卡速记 ---

function advanceFlashcard() {
  const p = state.practice;
  if (p.ratingPending) return;
  stopCurrentSpeech();
  p.attemptId = null;
  p.index += 1;
  p.flipped = false;
  p.flashcardRatedStatus = null;
  renderPracticeStage();
}

function renderFlashcardMode() {
  const p = state.practice;
  const item = p.queue[p.index];
  const word = escapeHtml(item["单词/短语"]);
  const phonetic = escapeHtml(item["音标与拆音"]);
  const example = escapeHtml(item["生活延伸与超短例句"]);
  const note = escapeHtml(item["易错点与备注"]);
  const formsRaw = (item["词形变化与常见搭配"] || "").trim();
  const cat = escapeHtml(item["分类分级"]);
  const enExample = extractEnglishSentence(item["生活延伸与超短例句"]);
  const rated = p.flashcardRatedStatus; // null | "已掌握" | "待巩固" | "需重点复习"

  const rateBtnClass = (targetStatus, baseClass) => {
    if (!rated) return `btn ${baseClass}`;
    return rated === targetStatus
      ? `btn ${baseClass} rate-selected`
      : `btn ${baseClass} rate-dimmed`;
  };

  const ratedBannerHtml = rated
    ? `<div class="fc-rated-banner ${getStatusSelectClass(rated)}">
         ${
           rated === "已掌握"
             ? "已记录为【已掌握】— 请核对上方释义，若其实记错了可直接改点「模糊」或「忘了」修正"
             : `已记录为【${escapeHtml(rated)}】— 看完释义与例句后，按空格 / 回车或点击下方按钮进入下一词`
         }
       </div>`
    : "";

  $("practice-stage").innerHTML = `
    ${buildStageHeaderHtml()}
    <div class="flashcard-wrap">
      <div class="flashcard" id="flashcard-card">
        <span class="cat-badge ${getCategoryBadgeClass(item["分类分级"])}">${cat} · 当前：${escapeHtml(item["掌握状态"])}</span>
        <div class="flashcard-word">${blindEnabled() && !p.flipped ? "听发音回忆词义" : word}</div>
        ${blindEnabled() && !p.flipped ? "" : `<div class="flashcard-phonetic">${phonetic || "（暂无音标）"}</div>`}
        <button class="btn btn-secondary btn-sm" id="fc-speak-word" type="button">🔊 听单词发音 (R)</button>

        ${
          !p.flipped
            ? `<div class="flashcard-flip-tip">点击卡片或按 <strong>空格键</strong> 翻面查看常见释义；也可直接点击下方选项（将自动翻面核对答案）</div>`
            : `
          <div class="flashcard-back">
            ${renderMeaningChipsHtml(item["界面意思"], false)}
            ${
              example
                ? `
              <div class="fc-detail-box">
                <div class="fc-detail-label">
                  <span>生活延伸与超短例句</span>
                  ${
                    enExample
                      ? `<button class="btn btn-ghost btn-sm" id="fc-speak-example" type="button">🔊 读例句</button>`
                      : ""
                  }
                </div>
                <div>${example}</div>
              </div>
            `
                : ""
            }
            ${
              formsRaw
                ? `
              <div class="fc-forms-box">
                <div class="fc-detail-label">
                  <span>🔤 词形变化与常见搭配</span>
                </div>
                <div class="fc-forms-list">${renderFormsChipsHtml(formsRaw, false)}</div>
              </div>
            `
                : ""
            }
            ${note ? `<div class="fc-note-box">💡 易错点与备注：${note}</div>` : ""}
          </div>
        `
        }
      </div>

      ${ratedBannerHtml}

      <div class="flashcard-actions">
        <button class="${rateBtnClass("已掌握", "btn-success")}" id="fc-rate-known">
          ${rated === "已掌握" ? "✓ 已选：已记住" : "✅ 已记住（已掌握）"}
        </button>
        <button class="${rateBtnClass("待巩固", "btn-amber")}" id="fc-rate-fuzzy">
          ${rated === "待巩固" ? "✓ 已选：模糊" : "🤔 模糊（待巩固）"}
        </button>
        <button class="${rateBtnClass("需重点复习", "btn-danger")}" id="fc-rate-forgot">
          ${rated === "需重点复习" ? "✓ 已选：忘了" : "❌ 忘了（需重点复习）"}
        </button>
      </div>

      ${
        rated
          ? `
        <div class="flashcard-next-wrap">
          <button class="btn btn-primary btn-next-card" id="fc-next-btn" type="button">
            下一词（空格 / 回车） →
          </button>
        </div>
      `
          : ""
      }

      <div class="shortcut-hint">
        ${
          rated
            ? "快捷键：空格 / 回车 进入下一词 · 1/2/3 可立即修正状态 · R 朗读"
            : p.flipped
            ? "已翻面：按 1 已记住 · 2 模糊 · 3 忘了 将直接保存并切下一词 · R 朗读"
            : "快捷键：空格翻面 · 1 已记住 · 2 模糊 · 3 忘了（未翻面点选会自动翻面看答案）· R 朗读"
        }
      </div>
    </div>
  `;

  $("fc-speak-word").onclick = (e) => {
    e.stopPropagation();
    speakText(item["单词/短语"], "en", e.currentTarget);
  };
  const exBtn = $("fc-speak-example");
  if (exBtn) {
    exBtn.onclick = (e) => {
      e.stopPropagation();
      speakText(enExample, "en", e.currentTarget);
    };
  }
  $("flashcard-card").onclick = () => {
    // 已点击自评正在核对答案时，点击卡片不收起背面
    if (p.flashcardRatedStatus !== null) return;
    p.flipped = !p.flipped;
    renderFlashcardMode();
  };

  $("fc-rate-known").onclick = () => submitFlashcardRate(item, "已掌握", true);
  $("fc-rate-fuzzy").onclick = () => submitFlashcardRate(item, "待巩固", false);
  $("fc-rate-forgot").onclick = () => submitFlashcardRate(item, "需重点复习", false);

  const nextBtn = $("fc-next-btn");
  if (nextBtn) {
    nextBtn.onclick = () => advanceFlashcard();
  }
  if (document.activeElement && document.activeElement.tagName === "BUTTON") {
    document.activeElement.blur();
  }
}

async function submitFlashcardRate(item, newStatus, isKnown) {
  const p = state.practice;
  const previous = p.flashcardRatedStatus;
  if (p.ratingPending || previous === newStatus) return;
  const wasFlipped = p.flipped;
  p.attemptId ||= crypto.randomUUID();
  p.ratingPending = true;
  const buttons = ["known", "fuzzy", "forgot"].map(name => $(`fc-rate-${name}`)).filter(Boolean);
  for (const button of buttons) button.disabled = true;
  let result;
  try {
    result = await apiJson("/api/practice/record", {
      method: "POST",
      body: JSON.stringify({word_key: item._key, is_correct: isKnown, mode: "flashcard",
        new_status: newStatus, attempt_id: p.attemptId}),
    });
  } catch (error) {
    showToast(error.message, "error");
    return;
  } finally {
    p.ratingPending = false;
    for (const button of buttons) button.disabled = false;
  }
  if (previous === "已掌握") p.correctCount--;
  else if (previous !== null) p.wrongCount--;
  if (isKnown) p.correctCount++;
  else p.wrongCount++;
  p.wrongItems = p.wrongItems.filter(word => word._key !== item._key);
  if (!isKnown) p.wrongItems.push(item);
  updateRoundRetry(item, newStatus === "需重点复习");
  item["掌握状态"] = newStatus;
  const found = state.vocab.find(word => word._key === item._key);
  if (found) Object.assign(found, {"掌握状态": newStatus, progress: result.detail.progress});
  state.stats = result.stats;
  updateReviewHistory(result.detail.review);
  renderStats();
  renderVocabTable();
  renderMistakes();
  if (wasFlipped && previous === null) advanceFlashcard();
  else {
    p.flipped = true;
    p.flashcardRatedStatus = newStatus;
    renderFlashcardMode();
  }
}

// --- 模式 2：拼写纠错（带逐字母编辑距离对齐高亮） ---

function normalizeSpelling(str) {
  return String(str || "")
    .trim()
    .replace(/\s+/g, " ");
}

function getAcceptableVariants(rawWord) {
  const full = normalizeSpelling(rawWord);
  const parts = full
    .split("/")
    .map((s) => normalizeSpelling(s))
    .filter(Boolean);
  const set = new Set(parts);
  if (full) set.add(full);
  return [...set];
}

function computeEditDistance(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1].toLowerCase() === b[j - 1].toLowerCase() ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return { dist: dp[m][n], dp };
}

function buildCharDiffHtml(userRaw, targetRaw) {
  const a = normalizeSpelling(userRaw);
  const b = normalizeSpelling(targetRaw);
  const { dp } = computeEditDistance(a, b);

  let i = a.length;
  let j = b.length;
  const ops = [];
  while (i > 0 || j > 0) {
    if (
      i > 0 &&
      j > 0 &&
      a[i - 1].toLowerCase() === b[j - 1].toLowerCase() &&
      dp[i][j] === dp[i - 1][j - 1]
    ) {
      ops.push({ type: "same", ua: a[i - 1], tb: b[j - 1] });
      i--;
      j--;
    } else if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + 1) {
      ops.push({ type: "sub", ua: a[i - 1], tb: b[j - 1] });
      i--;
      j--;
    } else if (j > 0 && dp[i][j] === dp[i][j - 1] + 1) {
      ops.push({ type: "missing", ua: "", tb: b[j - 1] });
      j--;
    } else {
      ops.push({ type: "extra", ua: a[i - 1], tb: "" });
      i--;
    }
  }
  ops.reverse();

  let userHtml = "";
  let targetHtml = "";
  let missingCount = 0;
  let extraCount = 0;
  let subCount = 0;

  const fmtChar = (ch) => (ch === " " ? "&nbsp;" : escapeHtml(ch));

  for (const op of ops) {
    if (op.type === "same") {
      userHtml += `<span class="ch-same">${fmtChar(op.ua)}</span>`;
      targetHtml += `<span class="ch-same">${fmtChar(op.tb)}</span>`;
    } else if (op.type === "sub") {
      subCount++;
      userHtml += `<span class="ch-wrong" title="写错的字母">${fmtChar(op.ua)}</span>`;
      targetHtml += `<span class="ch-missing" title="正确字母">${fmtChar(op.tb)}</span>`;
    } else if (op.type === "missing") {
      missingCount++;
      userHtml += `<span class="ch-gap" title="此处漏写">_</span>`;
      targetHtml += `<span class="ch-missing" title="漏写的字母">${fmtChar(op.tb)}</span>`;
    } else if (op.type === "extra") {
      extraCount++;
      userHtml += `<span class="ch-wrong" title="多写的字母">${fmtChar(op.ua)}</span>`;
    }
  }

  const tips = [];
  if (missingCount > 0) tips.push(`少写 ${missingCount} 处`);
  if (extraCount > 0) tips.push(`多写 ${extraCount} 处`);
  if (subCount > 0) tips.push(`拼错 ${subCount} 处`);

  return {
    userHtml: userHtml || '<span class="muted-tip">（未输入）</span>',
    targetHtml,
    summary: tips.join("、") || "拼写不一致",
  };
}

function renderSpellingMode() {
  const p = state.practice;
  const item = p.queue[p.index];
  const variants = getAcceptableVariants(item["单词/短语"]);
  const multiHint = variants.length > 1 ? "提示：该词条含多种写法，输入其中任意一种即可（不区分大小写）" : "";
  const result = p.spellingResult;

  $("practice-stage").innerHTML = `
    ${buildStageHeaderHtml()}
    <div class="spelling-wrap">
      <div class="spelling-prompt">
        <span class="cat-badge ${getCategoryBadgeClass(item["分类分级"])}">${escapeHtml(item["分类分级"])}</span>
        <div class="spelling-meaning">${blindEnabled() && !result ? "听发音回忆词义并拼写" : escapeHtml(item["界面意思"] || "请听发音拼写")}</div>
        <div class="spelling-hint-row">
          ${blindEnabled() && !result ? "" : `<span>音标提示：<strong>${escapeHtml(item["音标与拆音"] || "无")}</strong></span>`}
          <button class="btn btn-secondary btn-sm" id="sp-speak-btn" type="button">🔊 听发音</button>
        </div>
        ${multiHint ? `<div class="muted-tip mt-6">${multiHint}</div>` : ""}
      </div>

      <form id="sp-form" class="spelling-input-row">
        <input
          type="text"
          id="sp-input"
          class="spelling-input"
          placeholder="输入拼写，回车提交 · 盲听时 Alt+R 重听"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          value="${escapeHtml(result ? result.userInput : "")}"
          ${result ? "readonly" : ""}
        />
        ${
          !result
            ? `<button type="submit" class="btn btn-primary btn-lg">提交检查</button>`
            : `<button type="button" class="btn btn-primary btn-lg" id="sp-next-btn">下一题 →</button>`
        }
      </form>

      ${
        result
          ? `
        <div class="spelling-feedback ${result.isCorrect ? "ok" : "bad"}">
          <strong>${
            result.isCorrect
              ? "✅ 拼写完全正确！"
              : `❌ 拼写有误（${result.diff.summary}）— 已自动标记为【需重点复习】`
          }</strong>

          ${
            !result.isCorrect
              ? `
            <div class="diff-block">
              <div class="diff-row">
                <span class="diff-label">你的拼写：</span>
                <div class="diff-chars">${result.diff.userHtml}</div>
              </div>
              <div class="diff-row">
                <span class="diff-label">标准拼写：</span>
                <div class="diff-chars">${result.diff.targetHtml}</div>
              </div>
              <div class="muted-tip mt-6">
                完整词条：<strong>${escapeHtml(item["单词/短语"])}</strong>
                （红色删除线 = 多写/写错，黄色高亮 = 漏写/应为该字母）
              </div>
            </div>
          `
              : `<div class="muted-tip mt-6">标准词条：<strong>${escapeHtml(item["单词/短语"])}</strong></div>`
          }

          ${
            item["生活延伸与超短例句"]
              ? `<div class="mt-6"><strong>例句：</strong>${escapeHtml(item["生活延伸与超短例句"])}</div>`
              : ""
          }
          ${renderFormsChipsHtml(item["词形变化与常见搭配"], false)}
          ${
            item["易错点与备注"]
              ? `<div class="fc-note-box mt-6">💡 易错点与备注：${escapeHtml(item["易错点与备注"])}</div>`
              : ""
          }
          ${
            !result.isCorrect
              ? `<div class="mt-6"><button type="button" class="btn btn-secondary btn-sm" id="sp-retry-btn">✍️ 再拼一次巩固记忆</button></div>`
              : ""
          }
        </div>
      `
          : ""
      }
    </div>
  `;

  $("sp-speak-btn").onclick = (e) => speakText(item["单词/短语"], "en", e.currentTarget);

  if (!result) {
    const input = $("sp-input");
    input.focus();
    $("sp-form").onsubmit = async (e) => {
      e.preventDefault();
      await submitSpellingAnswer(item, input.value);
    };
  } else {
    const nextBtn = $("sp-next-btn");
    nextBtn.focus();
    nextBtn.onclick = () => {
      stopCurrentSpeech();
      p.index += 1;
      p.spellingResult = null;
      renderPracticeStage();
    };
    const retryBtn = $("sp-retry-btn");
    if (retryBtn) {
      retryBtn.onclick = () => {
        p.spellingResult = null;
        renderSpellingMode();
      };
    }
  }
}

async function submitSpellingAnswer(item, rawUserInput) {
  const p = state.practice;
  const userNorm = normalizeSpelling(rawUserInput);
  const variants = getAcceptableVariants(item["单词/短语"]);

  const isCorrect = variants.some((v) => v.toLowerCase() === userNorm.toLowerCase());

  // 找编辑距离最接近的标准写法做高亮对比
  let bestTarget = variants[0] || item["单词/短语"];
  let bestDist = Infinity;
  for (const v of variants) {
    const { dist } = computeEditDistance(userNorm, v);
    if (dist < bestDist) {
      bestDist = dist;
      bestTarget = v;
    }
  }

  const diff = buildCharDiffHtml(userNorm, bestTarget);
  p.spellingResult = {
    isCorrect,
    userInput: rawUserInput,
    diff,
  };

  if (isCorrect) {
    p.correctCount += 1;
  } else {
    p.wrongCount += 1;
    if (!p.wrongItems.some((w) => w._key === item._key)) {
      p.wrongItems.push(item);
    }
  }

  // 答错自动标为“需重点复习”
  const newStatus = isCorrect ? null : "需重点复习";
  try {
    const res = await apiJson("/api/practice/record", {
      method: "POST",
      body: JSON.stringify({
        word_key: item._key,
        is_correct: isCorrect,
        mode: "spelling",
        attempt_id: crypto.randomUUID(),
        new_status: newStatus,
      }),
    });
    item["掌握状态"] = res.detail.status;
    updateRoundRetry(item, !isCorrect);
    const found = state.vocab.find((v) => v._key === item._key);
    if (found) {
      found["掌握状态"] = res.detail.status;
      found.progress = res.detail.progress;
    }
    state.stats = res.stats;
    if (res.detail?.review) updateReviewHistory(res.detail.review);
    renderStats();
    renderVocabTable();
    renderMistakes();
  } catch (err) {
    showToast(err.message, "error");
  }

  speakText(item["单词/短语"], "en");
  renderSpellingMode();
}

// --- 模式 3：四选一小测（英选中 / 中选英混合） ---

function buildQuizQuestion(item) {
  const direction = Math.random() < 0.5 ? "en2zh" : "zh2en";
  const labels = new Set();
  const senses = new Set();
  const distractors = [];
  const meaning = word => (word["界面意思"] || "").normalize("NFKC").toLowerCase()
    .split(/[；;、，,／/]/).map(part => part.trim()).filter(Boolean);
  const label = word => (direction === "en2zh" ? word["界面意思"] || word["单词/短语"]
    : word["单词/短语"]).normalize("NFKC").toLowerCase().trim();
  for (const word of [item, ...shuffleArray(state.practice.queue.filter(v => v._key !== item._key))]) {
    const parts = meaning(word);
    if (labels.has(label(word)) || parts.some(part => senses.has(part))) continue;
    labels.add(label(word));
    parts.forEach(part => senses.add(part));
    if (word !== item) distractors.push(word);
    if (distractors.length === 3) break;
  }
  const optionItems = shuffleArray([item, ...distractors]);

  const options = optionItems.map((opt) => ({
    key: opt._key,
    label: direction === "en2zh" ? opt["界面意思"] || opt["单词/短语"] : opt["单词/短语"],
    isCorrect: opt._key === item._key,
  }));

  return {
    direction,
    item,
    options,
    chosenKey: null,
    isCorrect: null,
  };
}

function renderQuizMode() {
  const p = state.practice;
  const item = p.queue[p.index];
  if (!p.currentQuiz || p.currentQuiz.item._key !== item._key) {
    p.currentQuiz = buildQuizQuestion(item);
  }
  const q = p.currentQuiz;
  const answered = q.chosenKey !== null;
  const letters = ["A", "B", "C", "D"];

  $("practice-stage").innerHTML = `
    ${buildStageHeaderHtml()}
    <div class="quiz-wrap">
      <div class="quiz-question-box">
        <div class="quiz-dir-tag">${q.direction === "en2zh" ? "英选中 · 请选择对应的常见释义" : "中选英 · 请选择对应的英文单词/短语"}</div>
        <div class="quiz-prompt-main">
          ${escapeHtml(q.direction === "en2zh" ? item["单词/短语"] : item["界面意思"] || item["单词/短语"])}
        </div>
        ${
          q.direction === "en2zh"
            ? `<div class="muted-tip">${escapeHtml(item["音标与拆音"] || "")}
                 <button class="btn btn-secondary btn-sm" id="qz-speak-btn" type="button" style="margin-left:8px">🔊 听发音</button>
               </div>`
            : `<div class="muted-tip">分类：${escapeHtml(item["分类分级"])}</div>`
        }
      </div>

      <div class="quiz-options">
        ${q.options
          .map((opt, idx) => {
            let cls = "quiz-option";
            if (answered) {
              if (opt.isCorrect) cls += " correct";
              else if (opt.key === q.chosenKey) cls += " wrong";
            }
            return `
              <button
                class="${cls}"
                data-opt-key="${escapeHtml(opt.key)}"
                data-opt-idx="${idx}"
                ${answered ? "disabled" : ""}
              >
                <span class="opt-key">${letters[idx] || idx + 1}</span>
                <span>${escapeHtml(opt.label)}</span>
              </button>
            `;
          })
          .join("")}
      </div>

      ${
        answered
          ? `
        <div class="quiz-explain">
          <div class="row-between">
            <strong>${
              q.isCorrect
                ? "✅ 回答正确！"
                : "❌ 答错了 — 已自动将该词标记为【需重点复习】"
            }</strong>
            <button class="btn btn-primary" id="qz-next-btn">下一题 →</button>
          </div>
          <div class="mt-6">
            <strong>${escapeHtml(item["单词/短语"])}</strong>
            <span class="muted-tip">${escapeHtml(item["音标与拆音"] || "")}</span>
            — ${escapeHtml(item["界面意思"])}
          </div>
          ${
            item["生活延伸与超短例句"]
              ? `<div class="mt-6 muted-tip">例句：${escapeHtml(item["生活延伸与超短例句"])}</div>`
              : ""
          }
          ${
            item["易错点与备注"]
              ? `<div class="fc-note-box mt-6">💡 ${escapeHtml(item["易错点与备注"])}</div>`
              : ""
          }
        </div>
      `
          : `<div class="shortcut-hint">提示：可直接按数字键 1 ~ 4 快速作答</div>`
      }
    </div>
  `;

  const spBtn = $("qz-speak-btn");
  if (spBtn) {
    spBtn.onclick = (e) => speakText(item["单词/短语"], "en", e.currentTarget);
  }

  document.querySelectorAll(".quiz-option").forEach((btn) => {
    btn.onclick = () => submitQuizChoice(btn.dataset.optKey);
  });

  const nextBtn = $("qz-next-btn");
  if (nextBtn) {
    nextBtn.focus();
    nextBtn.onclick = () => {
      p.index += 1;
      p.currentQuiz = null;
      renderPracticeStage();
    };
  }
}

async function submitQuizChoice(chosenKey) {
  const p = state.practice;
  const q = p.currentQuiz;
  if (!q || q.chosenKey !== null) return;

  const chosenOpt = q.options.find((o) => o.key === chosenKey);
  const isCorrect = Boolean(chosenOpt && chosenOpt.isCorrect);
  q.chosenKey = chosenKey;
  q.isCorrect = isCorrect;

  const item = q.item;
  if (isCorrect) {
    p.correctCount += 1;
  } else {
    p.wrongCount += 1;
    p.wrongItems.push(item);
  }

  const newStatus = isCorrect ? null : "需重点复习";
  try {
    const res = await apiJson("/api/practice/record", {
      method: "POST",
      body: JSON.stringify({
        word_key: item._key,
        is_correct: isCorrect,
        mode: "quiz",
        attempt_id: crypto.randomUUID(),
        new_status: newStatus,
      }),
    });
    item["掌握状态"] = res.detail.status;
    updateRoundRetry(item, !isCorrect);
    const found = state.vocab.find((v) => v._key === item._key);
    if (found) {
      found["掌握状态"] = res.detail.status;
      found.progress = res.detail.progress;
    }
    state.stats = res.stats;
    if (res.detail?.review) updateReviewHistory(res.detail.review);
    renderStats();
    renderVocabTable();
    renderMistakes();
  } catch (err) {
    showToast(err.message, "error");
  }

  speakText(item["单词/短语"], "en");
  renderQuizMode();
}

// ---------------- 3. 错题本专区 ----------------

function renderMistakes() {
  const mistakes = state.vocab.filter((v) => v["掌握状态"] === "需重点复习");
  const grid = $("mistake-grid");
  const emptyEl = $("mistake-empty");
  $("mistake-summary-text").textContent =
    mistakes.length > 0
      ? `当前共有 ${mistakes.length} 个“需重点复习”的词，建议先集中刷一遍，再导出错题听力包磨耳朵。`
      : "所有高频错题已攻克，继续保持！";

  if (mistakes.length === 0) {
    grid.innerHTML = "";
    emptyEl.classList.remove("hidden");
    return;
  }
  emptyEl.classList.add("hidden");

  grid.innerHTML = mistakes
    .map((item) => {
      const key = escapeHtml(item._key);
      const word = escapeHtml(item["单词/短语"]);
      const prog = item.progress || { correct_count: 0, wrong_count: 0 };
      return `
        <article class="mistake-card">
          <div class="mistake-card-head">
            <div>
              <div class="word-cell-head">
                <span class="word-main">${word}</span>
                <button class="speak-btn" data-speak="${word}" data-lang="en" title="朗读发音">🔊</button>
              </div>
              <div class="phonetic-text">${escapeHtml(item["音标与拆音"] || "")}</div>
            </div>
            <span class="cat-badge ${getCategoryBadgeClass(item["分类分级"])}">${escapeHtml(item["分类分级"])}</span>
          </div>

          <div class="meaning-text">常见释义：${escapeHtml(item["界面意思"] || "未填写")}</div>
          ${
            item["生活延伸与超短例句"]
              ? `<div class="example-text">${escapeHtml(item["生活延伸与超短例句"])}</div>`
              : ""
          }
          ${
            (item["词形变化与常见搭配"] || "").trim()
              ? `<div class="forms-tags-sm">${renderFormsChipsHtml(item["词形变化与常见搭配"], true)}</div>`
              : ""
          }
          <div class="mistake-note-box">
            ⚠️ 易错点与备注：${escapeHtml(item["易错点与备注"] || "（暂无备注，点击下方“编辑”可补充记忆技巧）")}
          </div>

          <div class="mistake-card-footer">
            <span class="muted-tip">累计：对 ${prog.correct_count} 次 / 错 ${prog.wrong_count} 次</span>
            <div class="row-actions">
              <button class="btn btn-secondary btn-sm" data-edit-key="${key}">编辑备注</button>
              <button class="btn btn-secondary btn-sm" data-mark-status="待巩固" data-mark-key="${key}">改为待巩固</button>
              <button class="btn btn-success btn-sm" data-mark-status="已掌握" data-mark-key="${key}">✓ 已掌握</button>
            </div>
          </div>
        </article>
      `;
    })
    .join("");
}

function launchMistakePractice(mode) {
  $("practice-status").value = "需重点复习";
  $("practice-category").value = "all";
  state.practice.mode = mode;
  document.querySelectorAll(".mode-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === mode);
  });
  switchTab("practice");
  updatePracticeScopeCount();
  startPracticeRound();
}

// ---------------- 4. 听力磨耳朵 MP3 导出 ----------------

function getScopedAudioWords() {
  if (audioPreset) return presetWords(audioPreset);
  const st = $("audio-status-filter").value;
  const cat = $("audio-category-filter").value;
  return state.vocab.filter((item) => {
    if (st === "review_and_consolidate") {
      if (item["掌握状态"] !== "需重点复习" && item["掌握状态"] !== "待巩固") return false;
    } else if (st !== "all" && item["掌握状态"] !== st) {
      return false;
    }
    if (cat !== "all" && item["分类分级"] !== cat) return false;
    return true;
  });
}

function updateAudioScopePreview() {
  const words = getScopedAudioWords();
  const sample = words
    .slice(0, 5)
    .map((w) => w["单词/短语"])
    .join("、");
  const suffix = words.length > 5 ? ` 等 ${words.length} 词` : "";
  $("audio-scope-preview").innerHTML =
    words.length > 0
      ? `当前范围共匹配 <strong>${words.length}</strong> 个词汇：${escapeHtml(sample)}${suffix}`
      : `当前筛选范围内 <strong>0</strong> 个词汇，请切换上方范围。`;
}

function updateTemplatePreviewText() {
  const enRep = $("tpl-en-repeat").value;
  const pEn = $("tpl-pause-en").value;
  const incZh = $("tpl-include-zh").checked;
  const pZh = $("tpl-pause-zh").value;
  const incEx = $("tpl-include-example").checked;
  const pEx = $("tpl-pause-example").value;

  const steps = [`英文读 ${enRep} 遍`, `停顿 ${pEn} 秒`];
  if (incZh) {
    steps.push("中文释义读 1 遍", `停顿 ${pZh} 秒`);
  }
  if (incEx) {
    steps.push("英文例句/延伸读 1 遍");
  }
  steps.push(`停顿 ${pEx} 秒`);
  $("template-preview-text").textContent = steps.join(" → ");
}

async function handleGenerateAudio() {
  const words = getScopedAudioWords();
  if (words.length === 0) {
    showToast("当前筛选范围内没有词汇，无法生成音频。", "warn");
    return;
  }

  const btn = $("btn-generate-audio");
  const progBox = $("audio-progress-box");
  const errBox = $("audio-error-box");

  btn.disabled = true;
  errBox.classList.add("hidden");
  progBox.classList.remove("hidden");
  $("audio-progress-text").textContent = "正在提交语音合成任务...";
  $("audio-progress-pct").textContent = "5%";
  $("audio-progress-bar").style.width = "5%";

  const payload = {
    ...(audioPreset ? {word_keys: words.map(word => word._key)} : {}),
    status_filter: $("audio-status-filter").value,
    category_filter: $("audio-category-filter").value,
    en_voice: $("audio-en-voice").value,
    zh_voice: $("audio-zh-voice").value,
    speed: $("audio-speed").value,
    en_repeat: Number($("tpl-en-repeat").value),
    pause_after_en: Number($("tpl-pause-en").value),
    include_zh: $("tpl-include-zh").checked,
    pause_after_zh: Number($("tpl-pause-zh").value),
    include_example: $("tpl-include-example").checked,
    pause_after_example: Number($("tpl-pause-example").value),
  };

  try {
    const startRes = await apiJson("/api/audio/export", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    pollAudioJob(startRes.job_id);
  } catch (err) {
    btn.disabled = false;
    progBox.classList.add("hidden");
    errBox.textContent = `❌ ${err.message}`;
    errBox.classList.remove("hidden");
  }
}

function pollAudioJob(jobId) {
  if (state.audioPollTimer) clearInterval(state.audioPollTimer);
  const btn = $("btn-generate-audio");
  const progBox = $("audio-progress-box");
  const errBox = $("audio-error-box");

  state.audioPollTimer = setInterval(async () => {
    try {
      const res = await apiJson(`/api/audio/status/${encodeURIComponent(jobId)}`);
      const job = res.job;
      $("audio-progress-text").textContent = job.message || "合成中...";
      $("audio-progress-pct").textContent = `${job.progress_pct}%`;
      $("audio-progress-bar").style.width = `${job.progress_pct}%`;

      if (job.status === "done") {
        clearInterval(state.audioPollTimer);
        state.audioPollTimer = null;
        btn.disabled = false;
        showToast(job.message || "MP3 听力包合成成功！", "success", 4500);
        await loadAudioFileList();
      } else if (job.status === "error") {
        clearInterval(state.audioPollTimer);
        state.audioPollTimer = null;
        btn.disabled = false;
        progBox.classList.add("hidden");
        errBox.textContent = `❌ ${job.error || "音频合成失败，请检查网络或代理设置后重试。"}`;
        errBox.classList.remove("hidden");
      }
    } catch (err) {
      clearInterval(state.audioPollTimer);
      state.audioPollTimer = null;
      btn.disabled = false;
      progBox.classList.add("hidden");
      errBox.textContent = `❌ 查询任务进度失败：${err.message}`;
      errBox.classList.remove("hidden");
    }
  }, 600);
}

async function loadAudioFileList() {
  try {
    const res = await apiJson("/api/audio/files");
    const files = res.files || [];
    const listEl = $("audio-file-list");
    const emptyEl = $("audio-file-empty");

    if (files.length === 0) {
      listEl.innerHTML = "";
      emptyEl.classList.remove("hidden");
      return;
    }
    emptyEl.classList.add("hidden");

    listEl.innerHTML = files
      .map((f) => {
        const enc = encodeURIComponent(f.filename);
        const nameEsc = escapeHtml(f.filename);
        const sizeLabel = f.size_mb >= 0.1 ? `${f.size_mb} MB` : `${Math.max(1, Math.round(f.size_bytes / 1024))} KB`;
        return `
          <div class="audio-file-item">
            <div class="audio-file-top">
              <div>
                <div class="audio-file-name">🎵 ${nameEsc}</div>
                <div class="audio-file-meta">生成时间：${escapeHtml(f.created_at)} · 文件大小：${sizeLabel}</div>
              </div>
              <div class="row-actions">
                <a class="btn btn-primary btn-sm" href="/api/audio/files/${enc}?download=1" download="${nameEsc}">⬇️ 下载 MP3</a>
                <button class="btn btn-ghost btn-sm" data-del-audio="${nameEsc}">删除</button>
              </div>
            </div>
            <audio controls preload="none" src="/api/audio/files/${enc}"></audio>
          </div>
        `;
      })
      .join("");
  } catch (err) {
    showToast("加载音频列表失败：" + err.message, "error");
  }
}

async function handleOpenAudioFolder() {
  try {
    const res = await apiJson("/api/audio/open-folder", { method: "POST" });
    showToast(res.message, "success");
  } catch (err) {
    showToast(err.message, "error", 5000);
  }
}

// ---------------- 全局事件绑定 ----------------

function bindEvents() {
  $("today-review").onclick = () => {
    if (state.practice.ratingPending) return;
    const words = getTodayReviewWords();
    if (!words.length) {
      showToast("今天的复习已完成。", "success");
      return;
    }
    switchTab("practice");
    startPracticeRound(words, true);
  };
  window.addEventListener("focus", renderTodayReviewCount);
  setInterval(renderTodayReviewCount, 60000);
  const restore = $("restore-file");
  $("restore-backup").onclick = () => restore.click();
  restore.onchange = async () => {
    const file = restore.files[0];
    restore.value = "";
    if (!file || !window.confirm("恢复会替换当前词库、学习进度与提示词。确认恢复？")) return;
    const body = new FormData();
    body.append("file", file);
    try {
      const response = await fetch("/api/backup/restore", {method: "POST", body});
      const data = await response.json();
      if (!response.ok) throw new Error(data.message);
      location.reload();
    } catch (error) {
      showToast(error.message, "error", 6000);
    }
  };
  // 主导航切换
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.tab);
  });

  // AI 录词提示词快捷入口与弹窗
  $("btn-topbar-copy-prompt").onclick = () => copyAiPrompt();
  $("btn-topbar-edit-prompt").onclick = () => openPromptModal();
  $("btn-import-copy-prompt").onclick = () => copyAiPrompt();
  $("btn-import-edit-prompt").onclick = () => openPromptModal();
  $("btn-prompt-save").onclick = handleSavePromptTemplate;
  $("btn-prompt-reset").onclick = handleResetPromptTemplate;
  $("btn-prompt-copy").onclick = () => copyAiPrompt($("prompt-template-textarea").value);

  // 顶部统计卡片点击快速筛选
  document.querySelectorAll(".stat-card[data-stat-filter]").forEach((card) => {
    card.onclick = () => {
      const st = card.dataset.statFilter;
      if (st === "需重点复习") {
        switchTab("mistakes");
        return;
      }
      switchTab("vocab");
      $("vocab-filter-status").value = st;
      renderVocabTable();
    };
  });

  // 词库筛选与搜索
  $("vocab-search").oninput = renderVocabTable;
  $("vocab-filter-category").onchange = renderVocabTable;
  $("vocab-filter-status").onchange = renderVocabTable;

  // 词库按钮
  $("btn-open-add").onclick = () => openWordModal(null);
  $("btn-open-import").onclick = openImportModal;
  $("btn-export-csv").onclick = () => {
    window.location.href = "/api/vocab/export";
    showToast("正在下载 UTF-8-SIG 编码的 CSV 词库备份...", "success");
  };

  // 词库表格事件委托（发音、编辑、删除、状态切换）
  $("vocab-tbody").onclick = (e) => {
    const speakBtn = e.target.closest("[data-speak]");
    if (speakBtn) {
      speakText(speakBtn.dataset.speak, speakBtn.dataset.lang || "en", speakBtn);
      return;
    }
    const editBtn = e.target.closest("[data-edit-key]");
    if (editBtn) {
      const item = state.vocab.find((v) => v._key === editBtn.dataset.editKey);
      if (item) openWordModal(item);
      return;
    }
    const delBtn = e.target.closest("[data-delete-key]");
    if (delBtn) {
      handleDeleteWord(delBtn.dataset.deleteKey);
    }
  };

  $("vocab-tbody").onchange = (e) => {
    const sel = e.target.closest("[data-status-key]");
    if (sel) {
      handleQuickStatusChange(sel.dataset.statusKey, sel.value);
    }
  };

  // 错题本事件委托
  $("mistake-grid").onclick = (e) => {
    const speakBtn = e.target.closest("[data-speak]");
    if (speakBtn) {
      speakText(speakBtn.dataset.speak, speakBtn.dataset.lang || "en", speakBtn);
      return;
    }
    const editBtn = e.target.closest("[data-edit-key]");
    if (editBtn) {
      const item = state.vocab.find((v) => v._key === editBtn.dataset.editKey);
      if (item) openWordModal(item);
      return;
    }
    const markBtn = e.target.closest("[data-mark-key]");
    if (markBtn) {
      handleQuickStatusChange(markBtn.dataset.markKey, markBtn.dataset.markStatus);
    }
  };

  $("btn-mistake-flashcard").onclick = () => launchMistakePractice("flashcard");
  $("btn-mistake-spelling").onclick = () => launchMistakePractice("spelling");
  $("btn-mistake-quiz").onclick = () => launchMistakePractice("quiz");
  $("btn-mistake-audio").onclick = () => {
    selectAudioPreset(null);
    $("audio-status-filter").value = "需重点复习";
    $("audio-category-filter").value = "all";
    updateAudioScopePreview();
    switchTab("audio");
  };

  // 离线语音批量预缓存
  $("btn-precache-tts").onclick = handleStartPrecache;
  $("btn-cancel-precache").onclick = handleCancelPrecache;
  $("btn-close-precache").onclick = () => $("precache-panel").classList.add("hidden");
  $("audio-en-voice").addEventListener("change", () => refreshTtsCacheStatus());

  // 刷题设置与模式切换
  $("practice-status").onchange = () => {
    updatePracticeScopeCount();
    startPracticeRound();
  };
  $("practice-category").onchange = () => {
    updatePracticeScopeCount();
    startPracticeRound();
  };
  $("practice-order").onchange = () => startPracticeRound();
  $("btn-practice-restart").onclick = () => startPracticeRound();

  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.onclick = () => {
      state.practice.mode = btn.dataset.mode;
      document.querySelectorAll(".mode-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      startPracticeRound();
    };
  });

  // 弹窗关闭与表单提交
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.onclick = () => $(btn.dataset.closeModal).classList.add("hidden");
  });
  document.querySelectorAll(".modal-backdrop").forEach((bg) => {
    bg.onclick = (e) => {
      if (e.target === bg) bg.classList.add("hidden");
    };
  });

  $("f-category-select").onchange = () => {
    const isCustom = $("f-category-select").value === "__custom__";
    $("f-category-custom").classList.toggle("hidden", !isCustom);
    if (isCustom) $("f-category-custom").focus();
  };
  $("form-word").onsubmit = handleSaveWord;

  // 导入弹窗切换
  document.querySelectorAll(".import-tab").forEach((tab) => {
    tab.onclick = () => {
      activeImportTab = tab.dataset.importTab;
      document.querySelectorAll(".import-tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      $("import-pane-paste").classList.toggle("active", activeImportTab === "paste");
      $("import-pane-file").classList.toggle("active", activeImportTab === "file");
    };
  });
  $("import-file-input").onchange = (e) => {
    const f = e.target.files?.[0];
    $("import-file-name").textContent = f ? `已选择：${f.name}` : "点击选择 .csv 文件";
  };
  $("btn-submit-import").onclick = handleSubmitImport;

  // 听力导出页事件
  $("audio-status-filter").onchange = () => selectAudioPreset(null);
  $("audio-category-filter").onchange = () => selectAudioPreset(null);
  [
    "tpl-en-repeat",
    "tpl-pause-en",
    "tpl-include-zh",
    "tpl-pause-zh",
    "tpl-include-example",
    "tpl-pause-example",
  ].forEach((id) => {
    $(id).onchange = updateTemplatePreviewText;
    $(id).oninput = updateTemplatePreviewText;
  });

  $("btn-generate-audio").onclick = handleGenerateAudio;
  $("btn-open-audio-folder").onclick = handleOpenAudioFolder;
  $("btn-refresh-audio-list").onclick = loadAudioFileList;

  $("audio-file-list").onclick = async (e) => {
    const delBtn = e.target.closest("[data-del-audio]");
    if (!delBtn) return;
    const filename = delBtn.dataset.delAudio;
    if (!confirm(`确定要删除音频文件“${filename}”吗？`)) return;
    try {
      await apiJson(`/api/audio/files/${encodeURIComponent(filename)}`, { method: "DELETE" });
      showToast("已删除音频文件。", "success");
      await loadAudioFileList();
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  // 刷题页快捷键（仅在不处于输入框内时生效）
  document.addEventListener("keydown", (e) => {
    if (state.activeTab !== "practice") return;
    const tag = (e.target?.tagName || "").toUpperCase();
    if (e.code === "Space" && e.target?.closest?.("button, a, [role=button], [contenteditable]")) return;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      if (e.target.id === "sp-input" && e.altKey && e.key.toLowerCase() === "r" && blindEnabled()) {
        e.preventDefault();
        playCurrentPracticeWord();
      }
      return;
    }
    if (!$("modal-word").classList.contains("hidden")) return;
    if (!$("modal-import").classList.contains("hidden")) return;
    if (!$("modal-prompt").classList.contains("hidden")) return;

    const p = state.practice;
    if (p.index >= p.queue.length) return;
    const item = p.queue[p.index];

    if (p.mode === "spelling" && e.key.toLowerCase() === "r") playCurrentPracticeWord();
    if (p.mode === "flashcard") {
      if (p.ratingPending) return;
      if (e.code === "Space") {
        e.preventDefault();
        if (p.flashcardRatedStatus !== null) {
          advanceFlashcard();
        } else {
          p.flipped = !p.flipped;
          renderFlashcardMode();
        }
      } else if (e.key === "Enter" && p.flashcardRatedStatus !== null) {
        e.preventDefault();
        advanceFlashcard();
      } else if (e.key === "1") {
        submitFlashcardRate(item, "已掌握", true);
      } else if (e.key === "2") {
        submitFlashcardRate(item, "待巩固", false);
      } else if (e.key === "3") {
        submitFlashcardRate(item, "需重点复习", false);
      } else if (e.key.toLowerCase() === "r") {
        speakText(item["单词/短语"], "en");
      }
    } else if (p.mode === "quiz") {
      const q = p.currentQuiz;
      if (!q) return;
      if (q.chosenKey === null && ["1", "2", "3", "4"].includes(e.key)) {
        const opt = q.options[Number(e.key) - 1];
        if (opt) submitQuizChoice(opt.key);
      } else if (q.chosenKey !== null && e.key === "Enter") {
        e.preventDefault();
        p.index += 1;
        p.currentQuiz = null;
        renderPracticeStage();
      }
    }
  });
}

// ---------------- 离线发音批量预缓存 ----------------

let precachePollTimer = null;

function getActiveEnVoice() {
  return $("audio-en-voice")?.value || "en-US-JennyNeural";
}

function updateTtsCacheBadge(coverage) {
  const badge = $("tts-cache-badge");
  if (!badge || !coverage) return;
  const cachedWords = Number(coverage.cached_words || 0);
  const totalWords = Number(coverage.total_words || 0);
  const cachedItems = Number(coverage.cached_items || 0);
  const totalItems = Number(coverage.total_items || 0);
  const isFull = totalItems > 0 && cachedItems >= totalItems;
  badge.textContent = `离线语音：${cachedWords}/${totalWords} 词`;
  badge.title = `当前主播 ${coverage.voice}：已缓存 ${cachedItems} / ${totalItems} 条发音（含单词与英文例句）`;
  badge.classList.toggle("is-full", isFull);
}

function renderPrecachePanel(job, showPanel = false) {
  const panel = $("precache-panel");
  const btnStart = $("btn-precache-tts");
  const btnCancel = $("btn-cancel-precache");
  const btnClose = $("btn-close-precache");
  const textEl = $("precache-status-text");
  const pctEl = $("precache-pct");
  const barEl = $("precache-progress-bar");
  const failedBox = $("precache-failed-box");
  if (!panel || !job) return;

  const isRunning = job.status === "running";
  if (btnStart) {
    btnStart.disabled = isRunning;
    btnStart.textContent = isRunning ? "⏳ 正在缓存发音..." : "⚡ 一键缓存全部发音";
  }

  if (showPanel || isRunning) {
    panel.classList.remove("hidden");
  }

  const pct = Number(job.progress_pct || 0);
  pctEl.textContent = `${pct}%`;
  barEl.style.width = `${pct}%`;

  if (isRunning) {
    const cur = job.current_label ? ` · 当前：${job.current_label}` : "";
    textEl.textContent = `正在缓存 ${job.processed} / ${job.total}（已跳过 ${job.skipped}，失败 ${job.failed}）${cur}`;
    btnCancel.classList.remove("hidden");
    btnCancel.disabled = Boolean(job.cancel_requested);
    btnClose.classList.add("hidden");
  } else {
    textEl.textContent =
      job.message ||
      `已处理 ${job.processed} / ${job.total}（新下载 ${job.downloaded}，已跳过 ${job.skipped}，失败 ${job.failed}）`;
    btnCancel.classList.add("hidden");
    btnClose.classList.remove("hidden");
  }

  const failedItems = job.failed_items || [];
  if (failedItems.length > 0) {
    const names = failedItems.map((it) => it.label).join("、");
    failedBox.textContent = `以下 ${failedItems.length} 条发音缓存失败（可稍后重试）：${names}`;
    failedBox.classList.remove("hidden");
  } else {
    failedBox.classList.add("hidden");
    failedBox.textContent = "";
  }
}

function stopPrecachePolling() {
  if (precachePollTimer) {
    clearTimeout(precachePollTimer);
    precachePollTimer = null;
  }
}

async function pollPrecacheOnce() {
  try {
    const voice = getActiveEnVoice();
    const res = await apiJson(`/api/tts/precache/status?voice=${encodeURIComponent(voice)}`);
    updateTtsCacheBadge(res.coverage);
    const job = res.job;
    renderPrecachePanel(job, true);

    if (job && job.status === "running") {
      precachePollTimer = setTimeout(pollPrecacheOnce, 600);
      return;
    }

    stopPrecachePolling();
    if (job) {
      if (job.status === "done") {
        const failedCount = Number(job.failed || 0);
        if (failedCount > 0) {
          showToast(
            `预缓存完成：新下载 ${job.downloaded} 条，跳过 ${job.skipped} 条，失败 ${failedCount} 条。`,
            "warn",
            5500
          );
        } else {
          showToast(
            `离线语音缓存完成：新下载 ${job.downloaded} 条，跳过 ${job.skipped} 条。`,
            "success",
            4500
          );
        }
      } else if (job.status === "cancelled") {
        showToast(job.message || "已取消发音预缓存。", "warn", 4000);
      } else if (job.status === "error") {
        showToast(job.message || "发音预缓存失败。", "error", 5000);
      }
    }
  } catch (err) {
    stopPrecachePolling();
    const btnStart = $("btn-precache-tts");
    if (btnStart) {
      btnStart.disabled = false;
      btnStart.textContent = "⚡ 一键缓存全部发音";
    }
    showToast("查询预缓存进度失败：" + err.message, "error");
  }
}

async function refreshTtsCacheStatus() {
  try {
    const voice = getActiveEnVoice();
    const res = await apiJson(`/api/tts/precache/status?voice=${encodeURIComponent(voice)}`);
    updateTtsCacheBadge(res.coverage);
    if (res.job && res.job.status === "running") {
      renderPrecachePanel(res.job, true);
      stopPrecachePolling();
      precachePollTimer = setTimeout(pollPrecacheOnce, 600);
    }
  } catch (_) {}
}

async function handleStartPrecache() {
  const btnStart = $("btn-precache-tts");
  if (!btnStart || btnStart.disabled) return;
  btnStart.disabled = true;
  btnStart.textContent = "⏳ 正在准备...";

  try {
    const voice = getActiveEnVoice();
    const res = await apiJson("/api/tts/precache", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice, speed: "1.0" }),
    });
    updateTtsCacheBadge(res.coverage);
    renderPrecachePanel(res.job, true);
    if (res.job && res.job.status === "running") {
      stopPrecachePolling();
      precachePollTimer = setTimeout(pollPrecacheOnce, 500);
    } else if (res.job && res.job.status === "done") {
      showToast(res.job.message || "全部发音均已在本地缓存。", "success", 3800);
    }
  } catch (err) {
    btnStart.disabled = false;
    btnStart.textContent = "⚡ 一键缓存全部发音";
    showToast(err.message || "启动预缓存失败。", "error", 4500);
    refreshTtsCacheStatus();
  }
}

async function handleCancelPrecache() {
  const btnCancel = $("btn-cancel-precache");
  if (btnCancel) btnCancel.disabled = true;
  try {
    const res = await apiJson("/api/tts/precache/cancel", { method: "POST" });
    if (res.job) renderPrecachePanel(res.job, true);
  } catch (err) {
    showToast("取消失败：" + err.message, "error");
  }
}

// ---------------- 初始化 ----------------

async function initApp() {
  bindEvents();
  bindLearning();
  try {
    await loadMetaAndVocab();
    const history = await apiJson("/api/review-history");
    reviewHistory = history.records;
    renderLearning();
  } catch (err) {
    $("progress-error").textContent = err.message;
    $("progress-error").hidden = false;
    showToast("初始化加载失败：" + err.message, "error", 6000);
  }
}

document.addEventListener("DOMContentLoaded", initApp);
