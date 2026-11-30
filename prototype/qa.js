const INSUFFICIENT = "資料庫中查無足夠的已核對資料，無法回答這個問題。";

const SUBJECTS = [
  { question: /押金|押租金|擔保金/, terms: ["押金", "擔保之金額", "擔保金"] },
  { question: /修繕|維修|修理/, terms: ["租賃物之修繕", "修繕費用"] },
  { question: /(?:房客|承租人|租客).*(?:退租|解約|終止)|提前退租/, terms: ["承租人得提前終止", "房客依法提前終止"] },
  { question: /(?:房東|出租人).*(?:收回|解約|終止)|房東提前收屋/, terms: ["出租人得提前終止", "房東依法提前終止"] },
  { question: /加班費|延長工作時間.*工資/, terms: ["加班費", "延長工作時間之工資"] },
  { question: /正常工時|正常工作時間|每日.*工時|每[周週].*(?:上班|工時)|一天.*(?:工作|上班)/, terms: ["正常工作時間", "正常工時"] },
  { question: /例假|休息日|每[周週].*(?:休息|放假|休幾天)|一例一休/, terms: ["例假", "休息日"] },
];

const EFFECT_LABELS = {
  not_promulgated: "尚未公布", promulgated_effective_date_pending: "已公布、施行日待確認",
  effective: "已施行", repealed_or_expired: "已廢止或失效", unknown: "待核對", not_applicable: "不適用",
};
const STAGE_LABELS = {
  proposed: "已提案", first_reading: "一讀或交付審查", committee_review: "委員會審查", party_negotiation: "黨團協商",
  second_reading: "二讀", third_reading_passed: "三讀通過", executive_reconsideration: "覆議程序",
  legislative_reconsideration: "復議程序", rejected: "未通過或不予審議", withdrawn: "已撤回", unknown: "待核對",
};

function normalize(value) {
  return String(value ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

function articleNumber(value) {
  if (/^\d+$/.test(value)) return Number(value);
  const units = { 十: 10, 百: 100, 千: 1000 };
  let total = 0;
  let digit = 0;
  for (const part of value) {
    if (units[part]) {
      total += (digit || 1) * units[part];
      digit = 0;
    } else digit = "零一二三四五六七八九".indexOf(part);
  }
  return total + digit;
}

export function planQuestion(question) {
  const text = normalize(question).replace(/[？?。！!，、]/g, "");
  const status = /生效|施行|已公布|三讀|提案|審議|目前進度/.test(text);
  const asksStage = /三讀|提案|審議/.test(text) && !/生效|施行/.test(text);
  const asksEffectiveDate = /(?:何時|哪天|哪一[天日]|幾月|日期|時間).*(?:生效|施行)|(?:生效|施行).*(?:何時|哪天|哪一[天日]|幾月|日期|時間)/.test(text);
  const personalized = /我(?:的房東|的雇主|被|能告|可以告|能提告|能求償|能解約|可以解約|該怎麼告)|(?:告房東|告老闆|告雇主|勝訴|賠我|收我|適用我|我這個案)/.test(text);
  const outsideScope = /(?:外籍|未成年|童工|懷孕|育嬰|勞保|病假|國定假日|最低工資|補貼|稅|刑事|離婚|違約金|返還期限|試用期|輪班|變形工時|之[一二三四五六七八九十]|[-－]1條)/.test(text);
  const namedArticle = text.match(/(租賃住宅市場發展及管理條例|租賃住宅條例|勞動基準法|勞基法|土地法|民法)第?([\d零一二三四五六七八九十百千]{1,8})條/);
  const article = namedArticle ? { law: { 勞基法: "勞動基準法", 租賃住宅條例: "租賃住宅市場發展及管理條例" }[namedArticle[1]] || namedArticle[1], number: articleNumber(namedArticle[2]) } : null;
  const groups = article ? [] : SUBJECTS.filter(({ question: pattern }) => pattern.test(text));
  const terms = article ? [article.law] : [...new Set(groups.flatMap((group) => group.terms))];
  return { text, status, asksStage, asksEffectiveDate, article, groups, terms, blocked: !text || personalized || outsideScope };
}

function referenceFor(item) {
  const source = item.source || {};
  try {
    const url = new URL(source.url);
    if (url.protocol !== "https:" || url.username || url.password) return null;
  } catch { return null; }
  const excerpt = typeof item.sourceExcerpt === "string" ? item.sourceExcerpt.trim() : "";
  const title = String(source.documentTitle || item.title || "").trim();
  const citationLocator = String(source.citationLocator || "").trim();
  if (!item.id || !title || !excerpt || !citationLocator) return null;
  const publishedAt = source.publishedDate ?? source.publishedAt ?? item.publishedAt ?? null;
  const effectiveDate = typeof source.effectiveDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(source.effectiveDate) ? source.effectiveDate : null;
  const updatedAt = item.updatedAt ?? null;
  return {
    newsItemId: item.id, title, sourceUrl: source.url, citationLocator, excerpt,
    publishedAt, updatedAt, effectiveDate, checkedAt: source.accessedAt ?? null,
    billStage: item.billStage ?? null, legalEffect: item.legalEffect ?? null, similarity: item.similarity ?? null,
    billStageLabel: STAGE_LABELS[item.billStage] ?? null, legalEffectLabel: EFFECT_LABELS[item.legalEffect] ?? null,
  };
}

export function refuseQuestion(reason = "insufficient_evidence") {
  const messages = {
    outside_scope: "目前只整理可回查的官方法訊，無法判斷這個問題或個案。",
    conflicting_sources: "已找到的官方資料對同一事項的狀態不一致，暫時無法確認。",
    unknown_status: "已找到官方資料，但目前的法案階段或施行資訊尚不足以確認。",
  };
  const references = [];
  return { status: "insufficient_evidence", reason, noData: true, answer: messages[reason] ?? INSUFFICIENT,
    references, sources: references, billStage: null, legalEffect: null };
}

export function answerQuestion(question, items) {
  const plan = planQuestion(question);
  if (plan.blocked) return refuseQuestion("outside_scope");
  const eligible = items.flatMap((item) => {
    if (item.verificationStatus !== "verified") return [];
    const reference = referenceFor(item);
    if (!reference) return [];
    const text = normalize([item.title, item.summary, reference.excerpt, reference.citationLocator].join(" "));
    return [{ item, reference, text }];
  });

  let selected;
  if (plan.article) {
    const { law, number } = plan.article;
    const locator = new RegExp(`第${number}條(?!之|[-－])`);
    selected = eligible.filter(({ reference }) => {
      const title = normalize(reference.title);
      const matchesDocument = title === law || (title.startsWith(law) && locator.test(title.slice(law.length)));
      return matchesDocument && locator.test(normalize(reference.citationLocator));
    });
  } else if (plan.groups.length) {
    const matches = plan.groups.map(({ terms }) => eligible.filter(({ text }) => terms.some((term) => text.includes(term))));
    if (matches.some((group) => group.length === 0)) return refuseQuestion();
    selected = [...new Set(matches.flat())];
  } else {
    selected = eligible.filter(({ item, reference }) => [item.title, reference.title].some((title) => {
      const name = normalize(title);
      if (name.length < 5 || !plan.text.includes(name)) return false;
      const remainder = plan.text.replace(name, "").replace(/請問|這個|這項|目前|已經|已|了|嗎|是否|還是|是|資料來源|來源|官方|哪裡|摘要|內容|重點|生效|施行|時[間候]|何時|日期|公布|三讀|進度|審議/g, "");
      return remainder === "";
    }));
  }
  if (!selected.length) return refuseQuestion();

  const statuses = new Map();
  for (const { item, reference } of selected) {
    const key = `${normalize(reference.title)}:${normalize(reference.citationLocator)}`;
    const status = JSON.stringify([item.billStage ?? null, item.legalEffect ?? null, reference.effectiveDate]);
    if (statuses.has(key) && statuses.get(key) !== status) return refuseQuestion("conflicting_sources");
    statuses.set(key, status);
  }
  if (plan.status && selected.some(({ item, reference }) => {
    if (plan.asksEffectiveDate) return !reference.effectiveDate;
    return !item.legalEffect || item.legalEffect === "unknown" || ((plan.asksStage || item.recordType === "bill") && !STAGE_LABELS[item.billStage]) || item.billStage === "unknown";
  })) return refuseQuestion("unknown_status");

  const unique = [...new Map(selected.map((entry) => [entry.reference.newsItemId, entry])).values()].slice(0, 6);
  const references = unique.map(({ reference }) => reference);
  const answer = unique.map(({ item, reference }, index) => {
    const detail = plan.asksEffectiveDate ? `施行日期 ${reference.effectiveDate}`
      : plan.status ? [reference.billStageLabel, reference.legalEffectLabel].filter(Boolean).join("，")
        : String(item.summary || "").trim() || reference.excerpt;
    return `${detail} [${index + 1}]`;
  }).join("\n");
  const common = (field) => new Set(references.map((reference) => reference[field])).size === 1 ? references[0][field] : null;
  return { status: "answered", noData: false, answer, references, sources: references,
    billStage: common("billStage"), legalEffect: common("legalEffect") };
}
