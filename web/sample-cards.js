import { copyTextSafe } from './report-view.js';

function elTag(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

export function countParsedIntegers(text, range = [1, 355]) {
  const matches = String(text || '').match(/-?\d+/g) || [];
  const [min, max] = Array.isArray(range) && range.length === 2 ? range : [1, 355];
  let valid = 0;
  for (const m of matches) {
    const n = Number(m);
    if (Number.isInteger(n) && n >= min && n <= max) valid++;
  }
  return valid;
}

export function minimumNumbers(expected = 300) {
  return Math.max(80, Math.ceil((Number(expected) || 300) * 0.55));
}

export function isBusySampleState(state) {
  return state === 'pending' || state === 'requesting' || state === 'streaming';
}

function pct(val) {
  if (typeof val !== 'number' || Number.isNaN(val)) return '—';
  const normalized = val <= 1 && val >= 0 ? val * 100 : val;
  return `${normalized.toFixed(1)}%`;
}

function sampleBadgeInfo(sample) {
  const state = sample?.state || 'idle';
  const expected = sample?.expectedCount || 300;
  const min = sample?.minimumNumbers || minimumNumbers(expected);
  const text = String(sample?.text ?? sample?.replyText ?? '');
  const count = typeof sample?.parsedCount === 'number' ? sample.parsedCount : countParsedIntegers(text);

  if (state === 'pending' || state === 'requesting') return { label: '请求中', tone: 'warning', busy: true };
  if (state === 'streaming') return { label: '生成中', tone: 'warning', busy: true };
  if (state === 'capped') return { label: '已截断', tone: 'success', busy: false };
  if (state === 'rejected') return { label: '失败', tone: 'danger', busy: false };
  if (state === 'stopped') return { label: '已停止', tone: 'muted', busy: false };
  if (!text.trim()) return { label: '等待中', tone: 'muted', busy: false };
  return count >= min
    ? { label: '已完成', tone: 'success', busy: false }
    : { label: '样本偏短', tone: 'warning', busy: false };
}

function formatFooterStats(sample, count) {
  const expected = sample?.expectedCount || 300;
  const min = sample?.minimumNumbers || minimumNumbers(expected);
  const text = String(sample?.text ?? sample?.replyText ?? '');
  const busy = isBusySampleState(sample?.state);
  const parts = [`已收集 ${count} 个数字`];
  if (text.trim() && count < min && !busy) {
    parts.push(`需至少 ${min} 个`);
  }
  const elapsed = sample?.elapsedMs ?? sample?.latencyMs;
  if (typeof elapsed === 'number' && elapsed > 0) {
    parts.push(`${(elapsed / 1000).toFixed(1)}s`);
  }
  if (!busy && typeof sample?.ttftMs === 'number' && sample.ttftMs > 0) {
    parts.push(`首字 ${(sample.ttftMs / 1000).toFixed(1)}s`);
  }
  if (!busy && typeof sample?.tokensPerSec === 'number' && sample.tokensPerSec > 0) {
    parts.push(`${Math.round(sample.tokensPerSec)} tok/s`);
  }
  return parts.join(' · ');
}

export function extractRowSamples(row) {
  const rounds = row?.evidence?.rounds;
  if (!Array.isArray(rounds) || !rounds.length) return [];
  return rounds.map((r, i) => ({
    round: r.round ?? (i + 1),
    language: r.language || 'multi',
    expectedCount: r.expectedCount || 300,
    minimumNumbers: r.minimumNumbers || minimumNumbers(r.expectedCount || 300),
    prompt: r.prompt || '',
    text: r.replyText ?? r.text ?? '',
    parsedCount: typeof r.parsedCount === 'number' ? r.parsedCount : countParsedIntegers(r.replyText ?? r.text ?? ''),
    accepted: r.accepted !== false,
    state: r.state || (r.accepted === false && !(r.replyText || r.text) ? 'rejected' : 'done'),
    elapsedMs: r.latencyMs ?? null,
    ttftMs: r.ttftMs ?? null,
    tokensPerSec: r.tokensPerSec ?? null,
    errorText: r.errorText || null,
  }));
}

export function createSampleCard(sample, {
  index = 0,
  mode = 'api',
  editable = false,
  onCollapse = null,
  onInput = null,
  showToast = null,
} = {}) {
  const card = elTag('article', 'sample-card');
  card.dataset.sampleIndex = String(index);

  // Header
  const head = elTag('div', 'sample-card-head');
  const title = elTag('span', 'sample-card-title', `样本 ${sample?.round ?? (index + 1)}`);
  const headRight = elTag('div', 'sample-card-head-right');

  let collapseBtn = null;
  if (typeof onCollapse === 'function') {
    collapseBtn = elTag('button', 'sample-ghost-btn', '收起 ⌃');
    collapseBtn.type = 'button';
    collapseBtn.addEventListener('click', onCollapse);
    headRight.append(collapseBtn);
  }

  const badge = elTag('span', 'sample-state-badge');
  const spinner = elTag('span', 'sample-spinner');
  spinner.setAttribute('aria-hidden', 'true');
  const badgeText = elTag('span', 'sample-state-text');
  badge.append(spinner, badgeText);
  headRight.append(badge);
  head.append(title, headRight);

  // Animated divider line (marches while requesting/streaming)
  const divider = elTag('div', 'sample-divider');
  const march = elTag('span', 'sample-march');
  march.setAttribute('aria-hidden', 'true');
  divider.append(march);

  // Prompt block
  const promptBlock = elTag('div', 'sample-section');
  const promptHead = elTag('div', 'sample-section-head');
  promptHead.append(elTag('span', 'sample-section-label', '提示词'));
  const copyBtn = elTag('button', 'sample-copy-btn', '复制');
  copyBtn.type = 'button';
  let copyTimer = null;
  copyBtn.addEventListener('click', async () => {
    const currentPrompt = card._samplePrompt || '';
    if (!currentPrompt) return;
    try {
      await copyTextSafe(currentPrompt);
      copyBtn.textContent = '已复制 ✓';
      copyBtn.dataset.copied = 'true';
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyBtn.textContent = '复制';
        copyBtn.dataset.copied = 'false';
      }, 1800);
    } catch (err) {
      showToast?.(err?.message || '复制失败', 'error');
    }
  });
  promptHead.append(copyBtn);

  const promptTextEl = elTag('p', 'sample-prompt-text is-clamped');
  const expandBtn = elTag('button', 'sample-expand-btn', '展开 ⌄');
  expandBtn.type = 'button';
  expandBtn.setAttribute('aria-expanded', 'false');
  expandBtn.addEventListener('click', () => {
    const currentlyClamped = promptTextEl.className.includes('is-clamped');
    promptTextEl.className = currentlyClamped ? 'sample-prompt-text' : 'sample-prompt-text is-clamped';
    expandBtn.textContent = currentlyClamped ? '收起 ⌃' : '展开 ⌄';
    expandBtn.setAttribute('aria-expanded', String(currentlyClamped));
  });
  promptBlock.append(promptHead, promptTextEl, expandBtn);

  const midDivider = elTag('div', 'sample-divider');

  // Reply block
  const replyBlock = elTag('div', 'sample-section sample-reply-section');
  const replyHead = elTag('div', 'sample-section-head');
  replyHead.append(elTag('span', 'sample-section-label', '回答'));
  let replyCopyBtn = null;
  let replyCopyTimer = null;
  if (!editable) {
    replyCopyBtn = elTag('button', 'sample-copy-btn sample-reply-copy-btn', '复制');
    replyCopyBtn.type = 'button';
    replyCopyBtn.title = '复制本轮模型回答';
    replyCopyBtn.addEventListener('click', async () => {
      const currentReply = replyArea.value || '';
      if (!currentReply.trim()) return;
      try {
        await copyTextSafe(currentReply);
        replyCopyBtn.textContent = '已复制 ✓';
        replyCopyBtn.dataset.copied = 'true';
        if (replyCopyTimer) clearTimeout(replyCopyTimer);
        replyCopyTimer = setTimeout(() => {
          replyCopyBtn.textContent = '复制';
          replyCopyBtn.dataset.copied = 'false';
        }, 1800);
      } catch (err) {
        showToast?.(err?.message || '复制失败', 'error');
      }
    });
    replyHead.append(replyCopyBtn);
  }
  replyBlock.append(replyHead);

  const waitBox = elTag('div', 'sample-wait-box', '等待采样…');
  const errorBox = elTag('div', 'sample-error-box');
  errorBox.hidden = true;

  const replyArea = document.createElement('textarea');
  replyArea.className = editable ? 'sample-reply-box mono manual-reply-input' : 'sample-reply-box mono';
  replyArea.spellcheck = false;
  replyArea.readOnly = !editable;
  replyArea.placeholder = editable ? '粘贴模型完整回答…' : '正在接收模型回答…';
  replyArea.setAttribute('aria-label', `样本 ${sample?.round ?? (index + 1)} 回答`);
  if (editable) {
    replyArea.addEventListener('input', () => {
      const val = replyArea.value;
      const cnt = countParsedIntegers(val, sample?.range);
      footerStats.textContent = formatFooterStats({ ...card._lastSample, text: val, parsedCount: cnt, state: val.trim() ? 'idle' : 'idle' }, cnt);
      const info = sampleBadgeInfo({ ...card._lastSample, text: val, parsedCount: cnt, state: 'idle' });
      badge.dataset.tone = info.tone;
      spinner.hidden = !info.busy;
      badgeText.textContent = info.label;
      onInput?.(val, cnt);
    });
  }
  replyBlock.append(waitBox, errorBox, replyArea);

  // Footer
  const footer = elTag('div', 'sample-card-footer');
  const footerStats = elTag('span', 'sample-footer-stats mono');
  footer.append(footerStats);

  card.append(head, divider, promptBlock, midDivider, replyBlock, footer);

  card._refs = {
    title,
    badge,
    spinner,
    badgeText,
    march,
    promptBlock,
    promptTextEl,
    expandBtn,
    copyBtn,
    replyCopyBtn,
    waitBox,
    errorBox,
    replyArea,
    footerStats,
    mode,
    editable,
  };

  patchSampleCard(card, sample);
  return card;
}

export function patchSampleCard(card, sample) {
  if (!card?._refs || !sample) return;
  const r = card._refs;
  card._lastSample = sample;

  const roundNum = sample.round ?? (Number(card.dataset.sampleIndex || 0) + 1);
  r.title.textContent = `样本 ${roundNum}`;

  const info = sampleBadgeInfo(sample);
  r.badge.dataset.tone = info.tone;
  r.spinner.hidden = !info.busy;
  r.badgeText.textContent = info.label;
  r.march.hidden = !info.busy;
  card.dataset.busy = String(info.busy);
  card.dataset.warning = String(sample.accepted === false || sample.state === 'rejected');

  const promptStr = String(sample.prompt || '');
  card._samplePrompt = promptStr;
  r.promptBlock.hidden = !promptStr;
  if (r.promptTextEl.textContent !== promptStr) {
    r.promptTextEl.textContent = promptStr;
  }
  r.expandBtn.hidden = promptStr.length < 110;
  r.copyBtn.hidden = !promptStr;

  const replyStr = String(sample.text ?? sample.replyText ?? '');
  const count = typeof sample.parsedCount === 'number' ? sample.parsedCount : countParsedIntegers(replyStr, sample.range);
  const isEmptyFailure = !r.editable && sample.state === 'rejected' && !replyStr.trim();
  const isWaiting = !r.editable && !info.busy && !replyStr.trim() && sample.state !== 'rejected';

  r.waitBox.hidden = !isWaiting;
  r.errorBox.hidden = !isEmptyFailure;
  if (isEmptyFailure) {
    r.errorBox.textContent = sample.errorText ? `采样失败：${sample.errorText}` : '本轮采样未返回有效内容';
  }

  r.replyArea.hidden = isWaiting || isEmptyFailure;
  if (r.replyCopyBtn) {
    r.replyCopyBtn.hidden = isWaiting || isEmptyFailure || !replyStr.trim();
  }
  if (!r.editable) {
    if (r.replyArea.value !== replyStr) {
      const hasScrollMetrics = typeof r.replyArea.scrollHeight === 'number'
        && typeof r.replyArea.clientHeight === 'number'
        && typeof r.replyArea.scrollTop === 'number';
      const nearBottom = !hasScrollMetrics
        || (r.replyArea.scrollHeight - r.replyArea.scrollTop - r.replyArea.clientHeight < 80);
      r.replyArea.value = replyStr;
      if (nearBottom && (info.busy || sample.state === 'done' || sample.state === 'capped')) {
        r.replyArea.scrollTop = r.replyArea.scrollHeight;
      }
    }
    r.replyArea.dataset.streaming = String(info.busy && !replyStr);
  } else {
    r.replyArea.dataset.round = String(roundNum);
    r.replyArea.dataset.language = sample.language || '';
    r.replyArea.dataset.expectedCount = String(sample.expectedCount || 300);
    r.replyArea.dataset.prompt = promptStr;
  }

  r.footerStats.textContent = formatFooterStats(sample, count);
}

export function renderSampleStrip(container, samples, {
  expandedIndex = null,
  onToggle = null,
  showToast = null,
} = {}) {
  container.replaceChildren();
  if (!Array.isArray(samples) || !samples.length) {
    container.hidden = true;
    return;
  }
  container.hidden = false;

  const strip = elTag('div', 'sample-strip');
  const detailSlot = elTag('div', 'sample-strip-detail');
  let activeIdx = typeof expandedIndex === 'number' ? expandedIndex : null;

  function renderExpanded() {
    for (const btn of strip.querySelectorAll('.sample-strip-btn')) {
      const idx = Number(btn.dataset.index);
      const isOpen = activeIdx === idx;
      btn.dataset.expanded = String(isOpen);
      btn.setAttribute('aria-expanded', String(isOpen));
      const chev = btn.querySelector('.sample-strip-chev');
      if (chev) chev.textContent = isOpen ? '⌃' : '⌄';
    }
    detailSlot.replaceChildren();
    if (activeIdx === null || !samples[activeIdx]) {
      detailSlot.hidden = true;
      return;
    }
    detailSlot.hidden = false;
    const card = createSampleCard(samples[activeIdx], {
      index: activeIdx,
      mode: 'api',
      editable: false,
      showToast,
      onCollapse: () => {
        activeIdx = null;
        onToggle?.(null);
        renderExpanded();
      },
    });
    detailSlot.append(card);
  }

  samples.forEach((sample, idx) => {
    const count = typeof sample.parsedCount === 'number'
      ? sample.parsedCount
      : countParsedIntegers(sample.text ?? sample.replyText ?? '');
    const warn = sample.accepted === false || sample.state === 'rejected';
    const btn = elTag('button', 'sample-strip-btn');
    btn.type = 'button';
    btn.dataset.index = String(idx);
    btn.dataset.warning = String(warn);
    const labelSpan = elTag('span', 'sample-strip-label');
    labelSpan.append(
      elTag('strong', '', `样本 ${sample.round ?? (idx + 1)}`),
      elTag('span', 'muted mono', ` · ${count} 个数字`),
    );
    const rightSpan = elTag('span', 'sample-strip-right');
    if (warn) rightSpan.append(elTag('span', 'sample-warn-dot', '!'));
    rightSpan.append(elTag('span', 'sample-strip-chev', '⌄'));
    btn.append(labelSpan, rightSpan);
    btn.addEventListener('click', () => {
      activeIdx = activeIdx === idx ? null : idx;
      onToggle?.(activeIdx);
      renderExpanded();
    });
    strip.append(btn);
  });

  container.append(strip, detailSlot);
  renderExpanded();
}

export function renderResultHero(container, row, {
  verdictInfo = null,
  onCopyResult = null,
  onRerun = null,
  canRerun = false,
} = {}) {
  container.replaceChildren();
  if (!row) return;

  const ev = row.evidence || {};
  const db = ev.dubias || {};
  const ens = ev.ensemble || {};
  const status = verdictInfo?.status || row.displayStatus || row.status || 'review';
  const statusText = verdictInfo?.label || status;

  const topList = Array.isArray(db.top5) ? db.top5 : [];
  const top = topList[0] || null;
  const topName = top?.displayName || db.predictionName || ens.topModelLabel || ens.topModel || db.prediction || '无法确定模型';
  const topFamily = top?.familyName || db.familyPredictionName || db.familyPrediction || '';
  const topProb = typeof top?.probability === 'number'
    ? top.probability
    : (typeof db.probability === 'number' ? db.probability : null);

  // Main Hero Summary Card (matches Dubias ResultPanel)
  const hero = elTag('div', 'result-hero-card');
  const heroLeft = elTag('div', 'result-hero-left');
  const heroEyebrow = elTag('div', 'result-hero-eyebrow');
  heroEyebrow.append(elTag('span', 'muted', '最可能的模型'));
  const pill = elTag('span', 'pill', statusText);
  pill.dataset.status = status;
  heroEyebrow.append(pill);

  const heroModel = elTag('div', 'result-hero-model', topName);
  heroLeft.append(heroEyebrow, heroModel);
  if (topFamily) {
    heroLeft.append(elTag('div', 'result-hero-family muted', topFamily));
  }
  const summaryLine = row.summaryZh || ens.summaryZh || '';
  if (summaryLine && summaryLine !== statusText) {
    heroLeft.append(elTag('p', 'result-hero-summary', summaryLine));
  }
  if (row.modelNameMismatch && row.responseModel) {
    const warn = elTag('span', 'warn-inline-tag mono', `接口声明模型 ${row.responseModel} 与请求不一致`);
    heroLeft.append(warn);
  }

  const heroRight = elTag('div', 'result-hero-right');
  if (topProb !== null) {
    heroRight.append(
      elTag('div', 'result-hero-percent mono', pct(topProb)),
      elTag('div', 'muted result-hero-conf-label', '置信度'),
    );
  }
  const heroOps = elTag('div', 'result-hero-ops');
  if (typeof onCopyResult === 'function') {
    const cp = elTag('button', 'compact-btn', '复制结果');
    cp.type = 'button';
    cp.addEventListener('click', () => onCopyResult(row));
    heroOps.append(cp);
  }
  if (canRerun && typeof onRerun === 'function') {
    const rr = elTag('button', 'compact-btn accent', '重测');
    rr.type = 'button';
    rr.addEventListener('click', () => onRerun(row));
    heroOps.append(rr);
  }
  if (heroOps.children.length) heroRight.append(heroOps);

  hero.append(heroLeft, heroRight);
  container.append(hero);

  // Clean Ranked Candidates List (Dubias style)
  if (topList.length) {
    const listCard = elTag('div', 'result-rank-card');
    const ol = elTag('ol', 'result-rank-list');
    const maxScore = Math.max(1, ...topList.map(c => Number(c.probability ?? c.score ?? 0)));
    topList.forEach((c, i) => {
      const li = elTag('li', 'result-rank-row');
      li.append(elTag('span', 'result-rank-num muted mono', String(c.rank ?? (i + 1))));
      li.append(elTag('span', 'result-rank-name', c.displayName || c.label || c.model || '未知'));
      li.append(elTag('span', 'result-rank-family muted', c.familyName || ''));

      const bar = document.createElement('progress');
      bar.className = 'result-rank-progress';
      const isProb = typeof c.probability === 'number';
      const frac = isProb
        ? Math.max(0, Math.min(1, c.probability))
        : Math.max(0, Math.min(1, Number(c.score ?? 0) / maxScore));
      bar.max = 1;
      bar.value = frac;
      bar.setAttribute('aria-label', `${c.displayName || c.label || c.model || '模型'} 置信度`);
      li.append(bar);

      const pctText = isProb
        ? pct(c.probability)
        : (typeof c.score === 'number' ? c.score.toFixed(2) : '—');
      li.append(elTag('span', 'result-rank-pct mono', pctText));
      ol.append(li);
    });
    listCard.append(ol);
    container.append(listCard);
  }
}
