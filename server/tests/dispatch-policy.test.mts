import assert from "node:assert/strict";
import test from "node:test";
import { sortByDispatchPolicy } from "../src/productionQuota.js";

test("priority 1 (freeQuotaPercent) beats secondary mechanisms (unusedInRound, rejections, rrOffset)", () => {
  const ranked = sortByDispatchPolicy([
    {
      item: "low-quota-unused",
      freeQuotaPercent: 40,
      nonGmailEmail: true,
      unusedInRound: true,
      rejections: 0,
      rrOffset: 0,
      additionalTokens: 9999,
      latestSpeedMs: 100,
      latestQaScore: 10,
      randomOrder: 0.1,
    },
    {
      item: "high-quota-used",
      freeQuotaPercent: 80,
      nonGmailEmail: false,
      unusedInRound: false,
      rejections: 3,
      rrOffset: 2,
      additionalTokens: 0,
      latestSpeedMs: 5000,
      latestQaScore: 1,
      randomOrder: 0.9,
    },
  ]);
  assert.equal(ranked[0]?.item, "high-quota-used");
});

test("priority 2 (nonGmailEmail) beats secondary mechanisms when freeQuotaPercent is equal", () => {
  const ranked = sortByDispatchPolicy([
    {
      item: "gmail-unused",
      freeQuotaPercent: 75,
      nonGmailEmail: false,
      unusedInRound: true,
      rejections: 0,
      rrOffset: 0,
      additionalTokens: 9999,
      latestSpeedMs: 100,
      latestQaScore: 10,
      randomOrder: 0.1,
    },
    {
      item: "custom-domain-used",
      freeQuotaPercent: 75,
      nonGmailEmail: true,
      unusedInRound: false,
      rejections: 2,
      rrOffset: 1,
      additionalTokens: 0,
      latestSpeedMs: 5000,
      latestQaScore: 1,
      randomOrder: 0.9,
    },
  ]);
  assert.equal(ranked[0]?.item, "custom-domain-used");
});

test("secondary mechanisms apply after priorities 1-2 and before priority 3 (additionalTokens)", () => {
  const ranked = sortByDispatchPolicy([
    {
      item: "used-more-tokens",
      freeQuotaPercent: 75,
      nonGmailEmail: true,
      unusedInRound: false,
      rejections: 0,
      rrOffset: 0,
      additionalTokens: 5000,
      latestSpeedMs: 100,
      latestQaScore: 10,
      randomOrder: 0.1,
    },
    {
      item: "unused-fewer-tokens",
      freeQuotaPercent: 75,
      nonGmailEmail: true,
      unusedInRound: true,
      rejections: 0,
      rrOffset: 1,
      additionalTokens: 100,
      latestSpeedMs: 5000,
      latestQaScore: 1,
      randomOrder: 0.9,
    },
  ]);
  assert.equal(ranked[0]?.item, "unused-fewer-tokens");
});

test("priorities 3-5 (additionalTokens -> latestSpeedMs -> latestQaScore) apply in order", () => {
  const ranked = sortByDispatchPolicy([
    {
      item: "slower",
      freeQuotaPercent: 50,
      nonGmailEmail: true,
      unusedInRound: true,
      rejections: 0,
      rrOffset: 0,
      additionalTokens: 1000,
      latestSpeedMs: 3000,
      latestQaScore: 10,
      randomOrder: 0.1,
    },
    {
      item: "faster",
      freeQuotaPercent: 50,
      nonGmailEmail: true,
      unusedInRound: true,
      rejections: 0,
      rrOffset: 0,
      additionalTokens: 1000,
      latestSpeedMs: 1000,
      latestQaScore: 5,
      randomOrder: 0.9,
    },
  ]);
  assert.equal(ranked[0]?.item, "faster");
});
