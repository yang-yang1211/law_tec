const DAY_MS = 24 * 60 * 60 * 1000;

function matched(itemTags, profileTags) {
  const profile = new Set(profileTags || []);
  return (itemTags || []).filter((tag) => profile.has(tag));
}

export function effectiveTime(item) {
  const value = item.updatedAt || item.publishedAt;
  if (!value) return null;
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
}

function compareByTime(left, right) {
  const leftTime = effectiveTime(left);
  const rightTime = effectiveTime(right);
  if (leftTime !== rightTime) {
    if (leftTime === null) return 1;
    if (rightTime === null) return -1;
    return rightTime - leftTime;
  }
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

export function scoreNewsItem(item, profile, now) {
  let score = 0;
  const reasons = [];
  const topics = matched(item.topicTags, profile.topicTags);
  const audiences = matched(item.audienceTags, profile.audienceTags);

  if (topics.length) {
    score += 40;
    reasons.push(`符合你關注的議題：${topics.join("、")}`);
  }
  if (audiences.length) {
    score += 30;
    reasons.push(`可能和你的身分有關：${audiences.join("、")}`);
  }

  const time = effectiveTime(item);
  if (time !== null) {
    const days = Math.max(0, Math.floor((new Date(now).getTime() - time) / DAY_MS));
    if (days <= 7) {
      score += 20;
      reasons.push("7 日內有更新");
    } else if (days <= 30) {
      score += 10;
      reasons.push("30 日內有更新");
    }
  }

  if (item.notificationLevel === "important" && item.verificationStatus === "verified") {
    score += 10;
    reasons.push("已核對的重要進度");
  }

  return { score, reasons };
}

function mainTopic(entry) {
  return entry.item.topicTags?.[0] ?? null;
}

function diversifyTopFive(sorted) {
  const result = [];
  const remaining = sorted.slice();

  while (remaining.length) {
    let pickIndex = 0;
    const position = result.length;
    if (position >= 2 && position < 5) {
      const topic = mainTopic(remaining[0]);
      const previousOne = mainTopic(result[position - 1]);
      const previousTwo = mainTopic(result[position - 2]);
      if (topic !== null && previousOne === topic && previousTwo === topic) {
        const alternative = remaining.findIndex((entry) => mainTopic(entry) !== topic);
        if (alternative !== -1 && remaining[0].score - remaining[alternative].score <= 10) {
          pickIndex = alternative;
        }
      }
    }
    result.push(remaining.splice(pickIndex, 1)[0]);
  }
  return result;
}

export function rankNewsItems(items, profile, now) {
  const scored = items.map((item) => ({ item, ...scoreNewsItem(item, profile, now) }));
  scored.sort((a, b) => b.score - a.score || compareByTime(a.item, b.item));
  return diversifyTopFive(scored);
}

export function followingNewsItems(items, profile) {
  return items
    .filter((item) => matched(item.topicTags, profile.topicTags).length || matched(item.audienceTags, profile.audienceTags).length)
    .sort(compareByTime)
    .map((item) => ({ item, reasons: tagReasons(item, profile) }));
}

export function latestNewsItems(items) {
  return items.slice().sort(compareByTime).map((item) => ({ item, reasons: [] }));
}

export function tagReasons(item, profile) {
  const tags = matched(item.topicTags, profile.topicTags).concat(matched(item.audienceTags, profile.audienceTags));
  return tags.length ? [`符合你追蹤的：${tags.join("、")}`] : [];
}

export function matchesQuery(item, query) {
  const normalized = String(query || "").trim().toLowerCase();
  if (!normalized) return true;
  const fields = [item.title, item.feedTitle, item.summary, ...(item.topicTags || []), ...(item.audienceTags || [])];
  return fields.join(" ").toLowerCase().includes(normalized);
}
