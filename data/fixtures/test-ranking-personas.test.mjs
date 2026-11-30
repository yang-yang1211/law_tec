import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { followingNewsItems, rankNewsItems, scoreNewsItem } from "../../services/feed-api/src/ranking.js";

const [newsFixture, userFixture] = await Promise.all([
  readFile(new URL("./news-items.v1.json", import.meta.url), "utf8").then(JSON.parse),
  readFile(new URL("./test-users.v1.json", import.meta.url), "utf8").then(JSON.parse),
]);

const referenceTime = "2026-11-30T12:00:00+08:00";
const verifiedItems = newsFixture.items.filter((item) => item.verificationStatus === "verified");
const users = new Map(userFixture.users.map((user) => [user.id, user]));

function getItem(id) {
  const item = verifiedItems.find((candidate) => candidate.id === id);
  assert.ok(item, `verified fixture item not found: ${id}`);
  return item;
}

test("three fictional personas score verified articles using Feed API ranking code", async (t) => {
  await t.test("renter student gets topic and audience points on a rental article", () => {
    const user = users.get("test-persona-renter-student");
    const item = getItem("law-tw-land-act-art-099-deposit-cap");
    const result = scoreNewsItem(item, user, referenceTime);

    assert.equal(result.score, 70);
    assert.deepEqual(result.reasons, [
      "符合你關注的議題：租屋權益",
      "可能和你的身分有關：租屋族、學生",
    ]);
    assert.ok(followingNewsItems(verifiedItems, user).some((entry) => entry.item.id === item.id));
  });

  await t.test("student worker gets topic and student audience points on labor articles", () => {
    const user = users.get("test-persona-student-worker");
    const item = getItem("law-tw-labor-standards-art-30");
    const result = scoreNewsItem(item, user, referenceTime);

    assert.equal(result.score, 70);
    assert.deepEqual(result.reasons, [
      "符合你關注的議題：學生打工、勞動保障",
      "可能和你的身分有關：學生",
    ]);
  });

  await t.test("general worker gets topic and worker audience points on labor articles", () => {
    const user = users.get("test-persona-general-worker");
    const item = getItem("law-tw-labor-standards-art-30");
    const result = scoreNewsItem(item, user, referenceTime);

    assert.equal(result.score, 70);
    assert.deepEqual(result.reasons, [
      "符合你關注的議題：勞動保障",
      "可能和你的身分有關：勞工",
    ]);
    assert.ok(followingNewsItems(verifiedItems, user).some((entry) => entry.item.id === item.id));
  });

  await t.test("recommended lists rank each persona's matching verified articles first", () => {
    const renter = users.get("test-persona-renter-student");
    const studentWorker = users.get("test-persona-student-worker");
    const worker = users.get("test-persona-general-worker");

    const renterTop = rankNewsItems(verifiedItems, renter, referenceTime)[0];
    const studentWorkerTop = rankNewsItems(verifiedItems, studentWorker, referenceTime)[0];
    const workerTop = rankNewsItems(verifiedItems, worker, referenceTime)[0];

    assert.equal(renterTop.score, 70);
    assert.equal(renterTop.item.topicTags[0], "租屋權益");
    assert.equal(studentWorkerTop.score, 70);
    assert.ok(studentWorkerTop.item.topicTags.includes("學生打工"));
    assert.equal(workerTop.score, 70);
    assert.ok(workerTop.item.topicTags.includes("勞動保障"));
  });

  await t.test("fresh verified important article exercises recency and importance weights", () => {
    // Synthetic scoring-only article; it is not added to the shared NewsItem fixture.
    const item = {
      id: "test-score-only-fresh-rent",
      topicTags: ["租屋權益"],
      audienceTags: ["租屋族"],
      updatedAt: "2026-11-29T12:00:00+08:00",
      publishedAt: null,
      notificationLevel: "important",
      verificationStatus: "verified",
    };

    assert.equal(scoreNewsItem(item, users.get("test-persona-renter-student"), referenceTime).score, 100);
    assert.equal(scoreNewsItem(item, users.get("test-persona-student-worker"), referenceTime).score, 30);
    assert.equal(scoreNewsItem(item, users.get("test-persona-general-worker"), referenceTime).score, 30);
  });
});
