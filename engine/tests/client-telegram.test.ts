import { describe, expect, it } from "vitest";
import { availableClientAlerts, callAlertTypes, clientDigest } from "../src/telegram-alerts.js";

describe("Telegram alert rules", () => {
  it("limits advanced alerts to paid higher plans", () => {
    expect(availableClientAlerts("start")).toEqual(["deal_risk","low_score","daily_digest"]);
    expect(availableClientAlerts("growth")).toContain("quality_drop");
    expect(availableClientAlerts("team")).toContain("weekly_digest");
  });
  it("ignores calls without contact or score", () => {
    expect(callAlertTypes({score:10,loss_at:12,kind:"no_contact"})).toEqual([]);
    expect(callAlertTypes({score:null,loss_at:12})).toEqual([]);
    expect(callAlertTypes({score:20,loss_at:12})).toEqual(["deal_risk","low_score"]);
  });
  it("requires sufficient evidence for quality drops", () => {
    const calls=(score:number,n:number)=>Array.from({length:n},(_,id)=>({id,manager_id:null,score,loss_at:null}));
    expect(clientDigest(calls(30,9),calls(80,10)).qualityDrop).toBe(false);
    expect(clientDigest(calls(30,10),calls(80,10)).qualityDrop).toBe(true);
  });
});
