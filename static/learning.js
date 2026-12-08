"use strict";

let reviewHistory = [];
let audioPreset = null;
const resultColors = {remembered: "#2A5B4C", fuzzy: "#B38A42", forgot: "#A24C4C"};
const audioPreferenceIds = ["audio-en-voice", "audio-zh-voice", "audio-speed", "tpl-en-repeat", "tpl-pause-en", "tpl-pause-zh",
  "tpl-pause-example", "tpl-include-zh", "tpl-include-example"];

function localPreference(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
  catch { return fallback; }
}

function savePreference(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch { showToast("浏览器未能保存本地偏好。", "error"); }
}

function relativeDate(days) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0")].join("-");
}

function learningWordKey(word) {
  return word.trim().toLowerCase().replace(/\s+/g, " ");
}

function updateReviewHistory(review) {
  const index = reviewHistory.findIndex(item => item.attempt_id === review.attempt_id);
  if (index < 0) reviewHistory.push(review);
  else reviewHistory[index] = review;
}

function wordFailures() {
  const failures = new Map();
  for (const event of reviewHistory) {
    if (event.result !== "forgot") continue;
    const key = learningWordKey(event.word);
    failures.set(key, (failures.get(key) || 0) + 1);
  }
  return state.vocab.map(word => ({word, count: failures.get(word._key) || 0}))
    .filter(row => row.count > 0).sort((a, b) => b.count - a.count);
}

function percent(correct, total) {
  return total ? Math.round(correct * 100 / total) + "%" : "—";
}

function svgChart(target, label, content) {
  $(target).innerHTML = `<svg viewBox="0 0 680 220" role="img" aria-label="${label}">${content}</svg>`;
}

function retentionChart() {
  const labels = ["当天", "1天", "2–3天", "4–7天", "8–15天", "15天+"];
  const limits = [0, 1, 3, 7, 15, Infinity];
  const buckets = labels.map(() => ({n: 0, correct: 0}));
  // The first observation has no preceding practice and cannot measure retention.
  const seen = new Set();
  for (const event of reviewHistory) {
    const key = learningWordKey(event.word);
    const first = !seen.has(key);
    seen.add(key);
    if (first && event.interval_days === 0 && !event.has_previous_review) continue;
    const bucket = buckets[limits.findIndex(limit => event.interval_days <= limit)];
    bucket.n++;
    bucket.correct += Number(event.result === "remembered");
  }
  const x = i => 55 + i * 116;
  const y = ratio => 170 - ratio * 140;
  const reference = [1, .34, .28, .25, .21, .17];
  let markup = [0, .25, .5, .75, 1].map(value =>
    `<path d="M50 ${y(value)}H650" stroke="#DCE3D9"/><text x="4" y="${y(value) + 4}" font-size="12" fill="#566860">${value * 100}%</text>`).join("");
  markup += `<polyline fill="none" stroke="#9EAE9D" stroke-width="2" stroke-dasharray="6 5" points="${reference.map((value, i) => `${x(i)},${y(value)}`).join(" ")}"/>`;
  const points = buckets.flatMap((bucket, i) => bucket.n ? [[x(i), y(bucket.correct / bucket.n)]] : []);
  markup += `<polyline fill="none" stroke="#2A5B4C" stroke-width="2.2" points="${points.map(point => point.join(",")).join(" ")}"/>`;
  buckets.forEach((bucket, i) => {
    const rate = percent(bucket.correct, bucket.n);
    if (bucket.n) markup += `<circle cx="${x(i)}" cy="${y(bucket.correct / bucket.n)}" r="5" fill="#2A5B4C"><title>${labels[i]}：${rate}，${bucket.n} 次</title></circle>`;
    markup += `<text x="${x(i)}" y="190" text-anchor="middle" font-size="12" fill="#485852">${labels[i]}</text>
      <text x="${x(i)}" y="207" text-anchor="middle" font-size="11" fill="#76857F">${rate} · n=${bucket.n}</text>`;
  });
  svgChart("retention-chart", "按复习间隔计算的个人记住率", markup);
  $("curve-note").textContent = "黛绿实线为个人记录，灰绿虚线为艾宾浩斯遗忘曲线的示意参考。15天+ 指超过 15 天。" +
    (buckets.reduce((sum, bucket) => sum + bucket.n, 0) < 10 ? " 复习样本还少，积累几天后再看变化。" : "");
}

function barChart(target, label, rows, forecast = false) {
  const maximum = Math.max(1, ...rows.map(row => Object.values(row.counts).reduce((sum, n) => sum + n, 0)));
  const step = 615 / rows.length;
  const width = Math.min(step * .75, 64);
  const ticks = [...new Set([0, Math.round(maximum / 2), maximum])];
  let markup = ticks.map(value => {
    const y = 174 - value * 145 / maximum;
    return `<path d="M40 ${y}H655" stroke="#DCE3D9"/><text x="34" y="${y + 4}" text-anchor="end" font-size="11" fill="#566860">${value}</text>`;
  }).join("");
  rows.forEach(({date, counts}, index) => {
    const x = 40 + step * index + (step - width) / 2;
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    const details = forecast ? `${date} 到期 ${total} 词`
      : `${date} 记住 ${counts.remembered}，模糊 ${counts.fuzzy}，忘了 ${counts.forgot}，记住率 ${percent(counts.remembered, total)}`;
    markup += `<g tabindex="0" aria-label="${details}"><title>${details}</title>
      <rect x="${x}" y="25" width="${width}" height="150" fill="transparent"/>`;
    let bottom = 174;
    for (const [result, count] of Object.entries(counts)) {
      const height = count * 145 / maximum;
      bottom -= height;
      markup += `<rect x="${x}" y="${bottom}" width="${width}" height="${height}" rx="3" fill="${resultColors[result] || "#2A5B4C"}"/>`;
    }
    if (rows.length <= 14 || index % 3 === 0) markup += `<text x="${x + width / 2}" y="194" text-anchor="middle" font-size="11" fill="#566860">${date.slice(5)}</text>`;
    markup += "</g>";
  });
  svgChart(target, label, markup);
}

function renderLearning() {
  const today = relativeDate(0);
  const dates = new Set(reviewHistory.map(event => event.timestamp.slice(0, 10)));
  const daily = new Set(reviewHistory.filter(event => event.timestamp.startsWith(today))
    .map(event => learningWordKey(event.word)));
  let offset = dates.has(today) ? 0 : -1;
  let consecutive = 0;
  while (dates.has(relativeDate(offset--))) consecutive++;
  const goal = localPreference("learn-english-daily-goal", 20);
  const remembered = reviewHistory.filter(event => event.result === "remembered").length;
  $("goal-summary").textContent = `今日目标 ${daily.size} / ${goal} 词`;
  if (state.activeTab !== "learning") return;
  const values = [["累计学习天数", dates.size], ["当前连续打卡", consecutive],
    ["今日已复习 / 每日目标", `${daily.size} / ${goal}`], ["总体记住率", percent(remembered, reviewHistory.length)]];
  $("learning-overview").innerHTML = values.map(([label, value]) => `<div>${label}<strong>${value}</strong></div>`).join("");
  $("goal-progress").max = goal;
  $("goal-progress").value = daily.size;
  retentionChart();

  const range = Number($("trend-range").value);
  const trend = Array.from({length: range}, (_, i) => ({
    date: relativeDate(i - range + 1), counts: {remembered: 0, fuzzy: 0, forgot: 0},
  }));
  const byDate = new Map(trend.map(row => [row.date, row.counts]));
  const dailyWords = new Map();
  for (const event of reviewHistory) {
    const day = event.timestamp.slice(0, 10);
    if (byDate.has(day)) dailyWords.set(JSON.stringify([day, learningWordKey(event.word)]), event);
  }
  for (const event of dailyWords.values()) byDate.get(event.timestamp.slice(0, 10))[event.result]++;
  barChart("trend-chart", "每日学习趋势，每词每天以最后一次答题为准", trend);
  const forecast = Array.from({length: 7}, (_, i) => ({date: relativeDate(i + 1), counts: {due: 0}}));
  const forecastDates = new Map(forecast.map(row => [row.date, row.counts]));
  for (const word of state.vocab) {
    const row = forecastDates.get(word.progress?.next_review_date);
    if (row) row.due++;
  }
  barChart("forecast-chart", "从明天起七天每天到期词数", forecast, true);
  const top = wordFailures().slice(0, 10);
  $("stubborn-words").innerHTML = top.map(({word, count}) =>
    `<li>${escapeHtml(word["单词/短语"])} · 忘了 ${count} 次</li>`).join("") || "<li>开始复习后，这里会显示容易忘记的词。</li>";
  $("retrain-stubborn").disabled = $("export-stubborn").disabled = !top.length;
}

function presetWords(preset) {
  if (preset === "today") return getTodayReviewWords();
  if (preset === "new") return state.vocab.filter(word => word["记录日期"] >= relativeDate(-6) && word["记录日期"] <= relativeDate(0));
  if (preset === "stubborn" || preset === "top") {
    const ranked = wordFailures();
    return (preset === "top" ? ranked.slice(0, 10) : ranked).map(row => row.word);
  }
  return state.vocab.filter(word => word["掌握状态"] === "待巩固");
}

function selectAudioPreset(preset) {
  audioPreset = preset;
  for (const button of document.querySelectorAll("[data-audio-preset]")) {
    button.setAttribute("aria-pressed", String(button.dataset.audioPreset === preset));
  }
  $("audio-status-filter").disabled = $("audio-category-filter").disabled = false;
  if (preset) {
    $("audio-status-filter").value = "all";
    $("audio-category-filter").value = "all";
  }
  updateAudioScopePreview();
}

function blindEnabled() {
  return $("blind-mode").checked && state.practice.mode !== "quiz";
}

function autoSpeakEnabled() {
  if (state.practice.mode === "quiz") return false;
  return blindEnabled() || Boolean($("auto-speak-mode")?.checked);
}

function playCurrentPracticeWord() {
  const practice = state.practice;
  const word = practice.queue[practice.index];
  if (word) speakText(word["单词/短语"], "en");
}

function playBlindWord() {
  const practice = state.practice;
  const word = practice.queue[practice.index];
  if (state.activeTab !== "practice" || !autoSpeakEnabled() || !word
      || practice.blindPlayedIndex === practice.index || practice.flipped || practice.spellingResult) return;
  practice.blindPlayedIndex = practice.index;
  speakText(word["单词/短语"], "en");
}

function applyAudioPreferences() {
  const preferences = localPreference("learn-english-audio", {});
  for (const id of audioPreferenceIds) {
    const control = $(id);
    if (!control || !Object.hasOwn(preferences, id)) continue;
    const property = control.type === "checkbox" ? "checked" : "value";
    if (control.tagName === "SELECT" && ![...control.options].some(opt => opt.value === preferences[id])) continue;
    control[property] = preferences[id];
  }
}

function bindLearning() {
  $("goal-summary").onclick = () => { switchTab("learning"); $("daily-goal").focus(); };
  $("daily-goal").value = localPreference("learn-english-daily-goal", 20);
  $("goal-form").onsubmit = event => {
    event.preventDefault();
    savePreference("learn-english-daily-goal", Number($("daily-goal").value));
    renderLearning();
  };
  $("trend-range").onchange = renderLearning;
  window.addEventListener("focus", renderLearning);
  $("retrain-stubborn").onclick = () => {
    const words = presetWords("top");
    if (!words.length || state.practice.ratingPending) return;
    switchTab("practice");
    startPracticeRound(words, true);
  };
  $("export-stubborn").onclick = () => {
    switchTab("audio");
    selectAudioPreset("top");
    if (!$("btn-generate-audio").disabled) handleGenerateAudio();
  };
  for (const button of document.querySelectorAll("[data-audio-preset]")) {
    button.setAttribute("aria-pressed", "false");
    button.onclick = () => selectAudioPreset(audioPreset === button.dataset.audioPreset ? null : button.dataset.audioPreset);
  }
  const preferences = localPreference("learn-english-audio", {});
  applyAudioPreferences();
  for (const id of audioPreferenceIds) {
    const control = $(id);
    const property = control.type === "checkbox" ? "checked" : "value";
    control.addEventListener("input", () => {
      preferences[id] = control[property];
      savePreference("learn-english-audio", preferences);
    });
  }
  updateTemplatePreviewText();
  const autoSpeakBox = $("auto-speak-mode");
  if (autoSpeakBox) {
    autoSpeakBox.checked = Boolean(localPreference("learn-english-auto-speak", true));
    autoSpeakBox.onchange = () => {
      savePreference("learn-english-auto-speak", autoSpeakBox.checked);
      if (autoSpeakBox.checked) {
        state.practice.blindPlayedIndex = null;
        playBlindWord();
      }
    };
  }
  $("blind-mode").onchange = () => {
    state.practice.blindPlayedIndex = null;
    renderPracticeStage();
  };
}
