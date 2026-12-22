import { describe, expect, it, vi } from "vitest";

describe("Telegram alert rules", () => {
  it("uses existing analysis and ignores calls without contact or score", async () => {
    const dir = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(),"tc-alert-test-"));
    process.env.DATA_DIR=dir;
    vi.resetModules();
    const alerts=await import("../src/telegram-alerts.js");
    const store=await import("../src/store.js");
    expect(alerts.callAlertTypes({score:20,loss_at:12})).toEqual(["deal_risk","low_score"]);
    expect(alerts.callAlertTypes({score:20,loss_at:12,kind:"no_contact"})).toEqual([]);
    expect(alerts.callAlertTypes({score:null,loss_at:null})).toEqual([]);
    expect(alerts.callAlertTypes({score:70,loss_at:null})).toEqual([]);
    expect(alerts.CLIENT_ALERT_PLANS.weekly_digest).toBe("growth");
    expect(alerts.availableClientAlerts("start")).toHaveLength(3);
    expect(alerts.availableClientAlerts("team")).toHaveLength(6);
    const calls=Array.from({length:10},(_,i)=>({id:i,manager_id:1,score:40,loss_at:null,findings:'[{"code":"D1","verdict":"bad"}]'}));
    const digest=alerts.clientDigest(calls,calls.map(c=>({...c,score:70})));
    expect(digest.qualityDrop).toBe(true);
    expect(digest.repeated).toEqual([{code:"D1",failed:10,evaluated:10}]);
    expect(alerts.clientDigest(calls.slice(0,2),calls).qualityDrop).toBe(false);
    expect(alerts.adminAlertSummary().companies).toBe(0);
    store.db.close();
    delete process.env.DATA_DIR;
    (await import("node:fs")).rmSync(dir,{recursive:true,force:true});
  });
});
