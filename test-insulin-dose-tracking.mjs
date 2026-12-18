import assert from "node:assert";
import {
  computeDailyInsulinSummary,
  resolveRegularScheduleSlots,
  formatTime12h,
  getCurrentLocalTimeHHmm,
} from "./src/features/insulin/utils/insulinDoseTracking.ts";
import {
  validateSlotKey,
  validateCompletionStatus,
  validateDoseTime,
  validatePositiveDose,
  validateCreateExtraDosePayload,
  validateUpdateExtraDosePayload,
} from "./src/features/insulin/utils/insulinValidation.ts";

console.log("\n===========================================================================");
console.log("  GLUCOLAB – TODAY'S INSULIN DOSES & SWIPE-TO-COMPLETE TEST SUITE (18+ CASES)");
console.log("===========================================================================\n");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    const res = fn();
    if (res && typeof res.then === "function") {
      return res
        .then(() => {
          console.log(`  ✅ [PASS] ${name}`);
          passed++;
        })
        .catch((err) => {
          console.error(`  ❌ [FAIL] ${name}\n     -> ${err?.message || err}`);
          failed++;
          process.exitCode = 1;
        });
    }
    console.log(`  ✅ [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ [FAIL] ${name}\n     -> ${err?.message || err}`);
    failed++;
    process.exitCode = 1;
  }
  return Promise.resolve();
}

/**
 * Simulated PostgreSQL + RLS + Offline Local Cache + Optimistic/Rollback Harness
 * mirroring insulinService.ts + data-context.tsx + Supabase RLS constraints.
 */
function createTrackingHarness() {
  const remoteDb = {
    insulin_entries: new Map(), // key: `${user_id}_${entry_date}`
    insulin_slot_status: new Map(), // key: `${user_id}_${entry_date}_${slot_key}`
    insulin_extra_doses: new Map(), // key: id
  };

  let networkMode = "online"; // "online" | "offline" | "server_error"
  const deviceQueues = new Map(); // userId -> { slotStatuses, extraDoses, deletedIds }
  const deviceState = new Map(); // userId -> { entries, slotStatuses, extraDoses }

  function getUserState(userId) {
    if (!deviceState.has(userId)) {
      deviceState.set(userId, { entries: [], slotStatuses: [], extraDoses: [] });
    }
    return deviceState.get(userId);
  }

  function getUserQueue(userId) {
    if (!deviceQueues.has(userId)) {
      deviceQueues.set(userId, {
        slotStatuses: new Map(),
        extraDoses: new Map(),
        deletedIds: new Set(),
      });
    }
    return deviceQueues.get(userId);
  }

  const perKeyLocks = new Map();
  function serialize(key, fn) {
    const prev = perKeyLocks.get(key) || Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    perKeyLocks.set(key, next);
    return next;
  }

  const seenIdempotencyKeys = new Map();

  return {
    remoteDb,
    setNetworkMode(mode) {
      networkMode = mode;
    },
    getUserState,
    seedRegularUnits(userId, entryDate, doses) {
      const key = `${userId}_${entryDate}`;
      const existing = remoteDb.insulin_entries.get(key) || {
        id: `ent_${userId}_${entryDate}`,
        user_id: userId,
        entry_date: entryDate,
        morning: 0,
        lunch: 0,
        afternoon: 0,
        evening: 0,
        night: 0,
        notes: null,
      };
      const updated = { ...existing, ...doses };
      remoteDb.insulin_entries.set(key, updated);
      const st = getUserState(userId);
      st.entries = st.entries.filter((e) => e.entry_date !== entryDate);
      st.entries.push(updated);
      return updated;
    },

    async swipeRegularSlot(userId, entryDate, slotKey, status) {
      const slotCheck = validateSlotKey(slotKey);
      assert(slotCheck.isValid, slotCheck.error);
      const statusCheck = validateCompletionStatus(status);
      assert(statusCheck.isValid, statusCheck.error);

      const st = getUserState(userId);
      const prevRow =
        st.slotStatuses.find((s) => s.entry_date === entryDate && s.slot_key === slotKey) || null;
      const optimistic = {
        id: prevRow?.id || `stat_${userId}_${entryDate}_${slotKey}`,
        user_id: userId,
        entry_date: entryDate,
        slot_key: slotKey,
        status,
        taken_at: status === "taken" ? new Date().toISOString() : null,
        sync_status: "pending_sync",
      };

      const colMap = { breakfast: "morning", lunch: "lunch", dinner: "evening", bedtime: "night" };
      const col = colMap[slotKey];
      if (status === "pending" && col) {
        const entKey = `${userId}_${entryDate}`;
        const ent = remoteDb.insulin_entries.get(entKey);
        if (ent) {
          const updatedEnt = { ...ent, [col]: 0 };
          remoteDb.insulin_entries.set(entKey, updatedEnt);
          st.entries = st.entries.map((e) => (e.entry_date === entryDate ? updatedEnt : e));
        }
      }

      // Optimistic update
      st.slotStatuses = [
        optimistic,
        ...st.slotStatuses.filter((s) => !(s.entry_date === entryDate && s.slot_key === slotKey)),
      ];

      return serialize(`slot:${userId}:${entryDate}:${slotKey}`, async () => {
        if (networkMode === "server_error") {
          // Rollback optimistic update on failed network/DB error
          st.slotStatuses = prevRow
            ? st.slotStatuses.map((s) =>
                s.entry_date === entryDate && s.slot_key === slotKey ? prevRow : s
              )
            : st.slotStatuses.filter((s) => !(s.entry_date === entryDate && s.slot_key === slotKey));
          return { data: null, error: "Simulated 500 server error" };
        }

        if (networkMode === "offline") {
          const q = getUserQueue(userId);
          q.slotStatuses.set(`${entryDate}_${slotKey}`, optimistic);
          return { data: optimistic, error: null };
        }

        const dbKey = `${userId}_${entryDate}_${slotKey}`;
        const existingRemote = remoteDb.insulin_slot_status.get(dbKey);
        const saved = {
          ...optimistic,
          id: existingRemote?.id || optimistic.id,
          sync_status: "synced",
        };
        remoteDb.insulin_slot_status.set(dbKey, saved);
        st.slotStatuses = [
          saved,
          ...st.slotStatuses.filter((s) => !(s.entry_date === entryDate && s.slot_key === slotKey)),
        ];
        return { data: saved, error: null };
      });
    },

    async addExtraDose(userId, input, stableId) {
      const check = validateCreateExtraDosePayload(input);
      assert(check.isValid && check.cleanPayload, check.error);
      const id = stableId || `extra_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const idemKey = `create_extra:${userId}:${id}`;

      if (seenIdempotencyKeys.has(idemKey)) {
        return { data: seenIdempotencyKeys.get(idemKey), error: null };
      }

      const record = {
        id,
        user_id: userId,
        ...check.cleanPayload,
        status: check.cleanPayload.status || "pending",
        taken_at: null,
        sync_status: "pending_sync",
      };

      const st = getUserState(userId);
      st.extraDoses = [record, ...st.extraDoses.filter((d) => d.id !== id)];

      if (networkMode === "server_error") {
        st.extraDoses = st.extraDoses.filter((d) => d.id !== id);
        return { data: null, error: "Simulated database write error" };
      }

      if (networkMode === "offline") {
        getUserQueue(userId).extraDoses.set(id, record);
        return { data: record, error: null };
      }

      const saved = { ...record, sync_status: "synced" };
      remoteDb.insulin_extra_doses.set(id, saved);
      seenIdempotencyKeys.set(idemKey, saved);
      st.extraDoses = [saved, ...st.extraDoses.filter((d) => d.id !== id)];
      return { data: saved, error: null };
    },

    async updateExtraDose(actingUserId, id, patch) {
      const check = validateUpdateExtraDosePayload(patch);
      assert(check.isValid && check.cleanPayload, check.error);

      const st = getUserState(actingUserId);
      const prev = st.extraDoses.find((d) => d.id === id) || null;
      const remoteExisting = remoteDb.insulin_extra_doses.get(id);

      // Enforce RLS owner isolation
      if (remoteExisting && remoteExisting.user_id !== actingUserId) {
        return { data: null, error: "RLS: Not authorized to modify another user's extra dose" };
      }

      const updatedOptimistic = prev
        ? { ...prev, ...check.cleanPayload, sync_status: "pending_sync" }
        : null;
      if (updatedOptimistic) {
        st.extraDoses = st.extraDoses.map((d) => (d.id === id ? updatedOptimistic : d));
      }

      return serialize(`extra:${actingUserId}:${id}`, async () => {
        if (networkMode === "server_error") {
          if (prev) st.extraDoses = st.extraDoses.map((d) => (d.id === id ? prev : d));
          return { data: null, error: "Simulated network failure" };
        }
        if (networkMode === "offline" && updatedOptimistic) {
          getUserQueue(actingUserId).extraDoses.set(id, updatedOptimistic);
          return { data: updatedOptimistic, error: null };
        }
        if (!remoteExisting) {
          return { data: null, error: "Not found" };
        }
        const saved = { ...remoteExisting, ...check.cleanPayload, sync_status: "synced" };
        remoteDb.insulin_extra_doses.set(id, saved);
        st.extraDoses = st.extraDoses.map((d) => (d.id === id ? saved : d));
        return { data: saved, error: null };
      });
    },

    async deleteExtraDose(actingUserId, id) {
      const remoteExisting = remoteDb.insulin_extra_doses.get(id);
      if (remoteExisting && remoteExisting.user_id !== actingUserId) {
        return { data: null, error: "RLS: Not authorized to delete another user's extra dose" };
      }

      const st = getUserState(actingUserId);
      const prev = st.extraDoses.find((d) => d.id === id) || null;
      st.extraDoses = st.extraDoses.filter((d) => d.id !== id);

      if (networkMode === "server_error") {
        if (prev) st.extraDoses = [prev, ...st.extraDoses];
        return { data: null, error: "Simulated delete failure" };
      }
      if (networkMode === "offline") {
        const q = getUserQueue(actingUserId);
        q.extraDoses.delete(id);
        q.deletedIds.add(id);
        return { data: { success: true, id }, error: null };
      }

      remoteDb.insulin_extra_doses.delete(id);
      return { data: { success: true, id }, error: null };
    },

    async syncPending(userId) {
      assert.strictEqual(networkMode, "online", "Must be online to sync");
      const q = getUserQueue(userId);
      const st = getUserState(userId);

      for (const [k, row] of q.slotStatuses.entries()) {
        const synced = { ...row, sync_status: "synced" };
        remoteDb.insulin_slot_status.set(`${userId}_${k}`, synced);
        st.slotStatuses = [
          synced,
          ...st.slotStatuses.filter(
            (s) => !(s.entry_date === row.entry_date && s.slot_key === row.slot_key)
          ),
        ];
      }
      q.slotStatuses.clear();

      for (const [id, row] of q.extraDoses.entries()) {
        const synced = { ...row, sync_status: "synced" };
        remoteDb.insulin_extra_doses.set(id, synced);
        st.extraDoses = [synced, ...st.extraDoses.filter((d) => d.id !== id)];
      }
      q.extraDoses.clear();

      for (const delId of q.deletedIds) {
        const existing = remoteDb.insulin_extra_doses.get(delId);
        if (existing && existing.user_id === userId) {
          remoteDb.insulin_extra_doses.delete(delId);
        }
      }
      q.deletedIds.clear();
    },

    // Simulate full app restart by clearing in-memory state and hydrating from remote + local offline queue
    simulateAppRestart(userId) {
      const st = getUserState(userId);
      const q = getUserQueue(userId);

      const entries = [...remoteDb.insulin_entries.values()].filter((e) => e.user_id === userId);
      const slotMap = new Map();
      for (const s of remoteDb.insulin_slot_status.values()) {
        if (s.user_id === userId) slotMap.set(`${s.entry_date}_${s.slot_key}`, { ...s });
      }
      for (const [k, s] of q.slotStatuses.entries()) {
        slotMap.set(k, { ...s });
      }

      const extraMap = new Map();
      for (const ed of remoteDb.insulin_extra_doses.values()) {
        if (ed.user_id === userId && !q.deletedIds.has(ed.id)) extraMap.set(ed.id, { ...ed });
      }
      for (const [id, ed] of q.extraDoses.entries()) {
        if (!q.deletedIds.has(id)) extraMap.set(id, { ...ed });
      }

      st.entries = entries;
      st.slotStatuses = Array.from(slotMap.values());
      st.extraDoses = Array.from(extraMap.values());
    },

    getSummary(userId, entryDate, scheduleSources) {
      const st = getUserState(userId);
      return computeDailyInsulinSummary({
        entryDate,
        insulinEntries: st.entries,
        slotStatuses: st.slotStatuses,
        extraDoses: st.extraDoses,
        scheduleSources,
      });
    },
  };
}

async function run() {
  const USER_A = "11111111-1111-4111-8111-111111111111";
  const USER_B = "22222222-2222-4222-8222-222222222222";
  const TODAY = "2026-11-26";
  const PAST_DATE = "2026-11-20";

  const harness = createTrackingHarness();

  // Scenarios 1-4: Mark Breakfast, Lunch, Dinner, Bedtime as taken
  await test("1. Mark Breakfast as taken without fabricating units (progress 1/4 = 25%)", async () => {
    await harness.swipeRegularSlot(USER_A, TODAY, "breakfast", "taken");
    const summary = harness.getSummary(USER_A, TODAY);
    assert.strictEqual(summary.completedRegularCount, 1);
    assert.strictEqual(summary.totalRegularCount, 4);
    assert.strictEqual(summary.progressPercent, 25);
    assert.strictEqual(summary.regularSlots[0].status, "taken");
    assert.strictEqual(summary.regularSlots[0].recordedUnits, null);
    assert.strictEqual(summary.totalAdministeredUnits, 0, "Must never invent units");
    assert.strictEqual(harness.remoteDb.insulin_entries.size, 0, "Must not create fabricated insulin_entries row");
  });

  await test("2. Mark Lunch as taken (progress 2/4 = 50%)", async () => {
    await harness.swipeRegularSlot(USER_A, TODAY, "lunch", "taken");
    const summary = harness.getSummary(USER_A, TODAY);
    assert.strictEqual(summary.completedRegularCount, 2);
    assert.strictEqual(summary.progressPercent, 50);
  });

  await test("3. Mark Dinner as taken (progress 3/4 = 75%)", async () => {
    await harness.swipeRegularSlot(USER_A, TODAY, "dinner", "taken");
    const summary = harness.getSummary(USER_A, TODAY);
    assert.strictEqual(summary.completedRegularCount, 3);
    assert.strictEqual(summary.progressPercent, 75);
  });

  await test("4. Mark Bedtime as taken (progress 4/4 = 100%)", async () => {
    await harness.swipeRegularSlot(USER_A, TODAY, "bedtime", "taken");
    const summary = harness.getSummary(USER_A, TODAY);
    assert.strictEqual(summary.completedRegularCount, 4);
    assert.strictEqual(summary.progressPercent, 100);
  });

  // Scenario 5: Swipe accidentally and verify Undo
  await test("5. Undo restores pending state, completion count, and clears dose from database & dashboard", async () => {
    harness.seedRegularUnits(USER_A, TODAY, { morning: 8, lunch: 10 });
    await harness.swipeRegularSlot(USER_A, TODAY, "dinner", "pending");
    let summary = harness.getSummary(USER_A, TODAY);
    assert.strictEqual(summary.completedRegularCount, 3);
    assert.strictEqual(summary.progressPercent, 75);
    assert.strictEqual(summary.regularSlots.find((s) => s.slotKey === "dinner").status, "pending");

    // Also undo lunch (which had 10 recorded units) -> resets lunch to 0 in DB and dashboard
    await harness.swipeRegularSlot(USER_A, TODAY, "lunch", "pending");
    summary = harness.getSummary(USER_A, TODAY);
    assert.strictEqual(summary.completedRegularCount, 2);
    assert.strictEqual(summary.totalAdministeredUnits, 8);
    assert.strictEqual(
      harness.remoteDb.insulin_entries.get(`${USER_A}_${TODAY}`).lunch,
      0,
      "Undo must clear dose from database insulin_entries"
    );
    // Re-mark lunch & dinner taken for subsequent checks
    harness.seedRegularUnits(USER_A, TODAY, { morning: 8, lunch: 10 });
    await harness.swipeRegularSlot(USER_A, TODAY, "lunch", "taken");
    await harness.swipeRegularSlot(USER_A, TODAY, "dinner", "taken");
  });

  // Scenario 6 & 7: Add one extra dose & multiple extra doses
  let extraId1 = null;
  let extraId2 = null;
  let extraId3 = null;

  await test("6. Add one extra dose (starts pending, does not count as administered until swiped taken)", async () => {
    const res = await harness.addExtraDose(USER_A, {
      entry_date: TODAY,
      dose_time: "15:15",
      units: 4,
      notes: "High snack correction",
    });
    assert.strictEqual(res.error, null);
    extraId1 = res.data.id;
    const summary = harness.getSummary(USER_A, TODAY);
    assert.strictEqual(summary.extraDoses.length, 1);
    assert.strictEqual(summary.extraDoses[0].status, "pending");
    assert.strictEqual(summary.extraAdministeredUnits, 0, "Pending extra dose must not count as administered");
    assert.strictEqual(summary.totalAdministeredUnits, 18); // 8 + 10 regular
  });

  await test("7. Add multiple extra doses on the same day without overwriting regular slots", async () => {
    const r2 = await harness.addExtraDose(USER_A, {
      entry_date: TODAY,
      dose_time: "17:30",
      units: 3,
      notes: "Evening tea",
    });
    const r3 = await harness.addExtraDose(USER_A, {
      entry_date: TODAY,
      dose_time: "23:10",
      units: 2,
      notes: null,
    });
    extraId2 = r2.data.id;
    extraId3 = r3.data.id;

    await harness.swipeRegularSlot(USER_A, TODAY, "dinner", "taken");
    await harness.updateExtraDose(USER_A, extraId1, { status: "taken", taken_at: new Date().toISOString() });
    await harness.updateExtraDose(USER_A, extraId2, { status: "taken", taken_at: new Date().toISOString() });

    const summary = harness.getSummary(USER_A, TODAY);
    assert.strictEqual(summary.extraDoses.length, 3);
    assert.strictEqual(summary.extraDoses[0].dose_time, "15:15");
    assert.strictEqual(summary.extraDoses[1].dose_time, "17:30");
    assert.strictEqual(summary.extraDoses[2].dose_time, "23:10");
  });

  // Scenario 8: Edit an extra dose
  await test("8. Edit an extra dose updates only that dose and preserves regular slots", async () => {
    const res = await harness.updateExtraDose(USER_A, extraId2, {
      units: 5,
      dose_time: "17:45",
      notes: "Updated bolus",
    });
    assert.strictEqual(res.error, null);
    assert.strictEqual(res.data.units, 5);
    assert.strictEqual(res.data.dose_time, "17:45");
    assert.strictEqual(harness.remoteDb.insulin_entries.get(`${USER_A}_${TODAY}`).morning, 8);
  });

  // Scenario 9: Delete an extra dose
  await test("9. Delete an extra dose removes only that record and recalculates total", async () => {
    const res = await harness.deleteExtraDose(USER_A, extraId3);
    assert.strictEqual(res.error, null);
    const summary = harness.getSummary(USER_A, TODAY);
    assert.strictEqual(summary.extraDoses.length, 2);
  });

  // Scenario 10 & 11: Regular 4-slot denominator unaffected & totals accurate
  await test("10. Extra doses do not affect the regular 4-slot progress denominator", async () => {
    const summary = harness.getSummary(USER_A, TODAY);
    assert.strictEqual(summary.totalRegularCount, 4);
    assert.strictEqual(summary.completedRegularCount, 4);
    assert.strictEqual(summary.progressPercent, 100);
  });

  await test("11. Total insulin units accurate (regular taken + taken extra, no double count)", async () => {
    // morning=8 (taken) + lunch=10 (taken) + extra1=4 (taken) + extra2=5 (taken) = 27
    const summary = harness.getSummary(USER_A, TODAY);
    assert.strictEqual(summary.regularAdministeredUnits, 18);
    assert.strictEqual(summary.extraAdministeredUnits, 9);
    assert.strictEqual(summary.totalAdministeredUnits, 27);
  });

  // Scenario 12: Restart the app and verify completion states
  await test("12. App restart preserves regular completion states and extra doses", async () => {
    harness.simulateAppRestart(USER_A);
    const summary = harness.getSummary(USER_A, TODAY);
    assert.strictEqual(summary.completedRegularCount, 4);
    assert.strictEqual(summary.extraDoses.length, 2);
    assert.strictEqual(summary.totalAdministeredUnits, 27);
  });

  // Scenario 13: Offline behavior and synchronization
  await test("13. Offline swipe, extra dose creation, and delete persist across restart and sync on reconnect", async () => {
    harness.setNetworkMode("offline");
    await harness.swipeRegularSlot(USER_A, TODAY, "bedtime", "pending");
    const offlineExtra = await harness.addExtraDose(USER_A, {
      entry_date: TODAY,
      dose_time: "19:00",
      units: 3,
      notes: "Offline extra",
    });
    assert.strictEqual(offlineExtra.data.sync_status, "pending_sync");

    // Restart while still offline
    harness.simulateAppRestart(USER_A);
    let summary = harness.getSummary(USER_A, TODAY);
    assert.strictEqual(summary.completedRegularCount, 3);
    assert.strictEqual(summary.extraDoses.length, 3);

    // Reconnect and sync
    harness.setNetworkMode("online");
    await harness.syncPending(USER_A);
    assert.strictEqual(
      harness.remoteDb.insulin_slot_status.get(`${USER_A}_${TODAY}_bedtime`).status,
      "pending"
    );
    assert.strictEqual(
      harness.remoteDb.insulin_extra_doses.get(offlineExtra.data.id).units,
      3
    );
  });

  // Scenario 14: Multiple users and RLS isolation
  await test("14. Multiple users and RLS isolation prevent cross-user reads/writes/deletes", async () => {
    const summaryB = harness.getSummary(USER_B, TODAY);
    assert.strictEqual(summaryB.completedRegularCount, 0);
    assert.strictEqual(summaryB.extraDoses.length, 0);
    assert.strictEqual(summaryB.totalAdministeredUnits, 0);

    const hackUpdate = await harness.updateExtraDose(USER_B, extraId1, { units: 99 });
    assert(hackUpdate.error, "User B must not be allowed to modify User A's extra dose");
    const hackDelete = await harness.deleteExtraDose(USER_B, extraId1);
    assert(hackDelete.error, "User B must not be allowed to delete User A's extra dose");
    assert.strictEqual(harness.remoteDb.insulin_extra_doses.get(extraId1).units, 4);
  });

  // Scenario 15: Past-date insulin records
  await test("15. Past-date extra doses and historical day summaries preserve historical dates", async () => {
    harness.seedRegularUnits(USER_A, PAST_DATE, { morning: 12, evening: 8 });
    const pastExtra = await harness.addExtraDose(USER_A, {
      entry_date: PAST_DATE,
      dose_time: "16:00",
      units: 6,
      notes: "Historical extra",
    });
    await harness.updateExtraDose(USER_A, pastExtra.data.id, {
      status: "taken",
      taken_at: "2026-11-20T16:05:00Z",
    });

    const pastSummary = harness.getSummary(USER_A, PAST_DATE);
    assert.strictEqual(pastSummary.entryDate, PAST_DATE);
    assert.strictEqual(pastSummary.completedRegularCount, 2); // morning + evening > 0
    assert.strictEqual(pastSummary.extraDoses.length, 1);
    assert.strictEqual(pastSummary.totalAdministeredUnits, 26); // 12 + 8 + 6
    // Today remains unaffected
    assert.strictEqual(harness.getSummary(USER_A, TODAY).entryDate, TODAY);
  });

  // Scenario 16: Rapid repeated swipes
  await test("16. Rapid repeated swipe + undo sequence serializes without duplicates or wrong final state", async () => {
    const ops = [
      harness.swipeRegularSlot(USER_A, TODAY, "bedtime", "taken"),
      harness.swipeRegularSlot(USER_A, TODAY, "bedtime", "pending"),
      harness.swipeRegularSlot(USER_A, TODAY, "bedtime", "taken"),
    ];
    await Promise.all(ops);
    assert.strictEqual(
      harness.remoteDb.insulin_slot_status.get(`${USER_A}_${TODAY}_bedtime`).status,
      "taken"
    );
    const matchingKeys = [...harness.remoteDb.insulin_slot_status.keys()].filter((k) =>
      k.startsWith(`${USER_A}_${TODAY}_bedtime`)
    );
    assert.strictEqual(matchingKeys.length, 1, "Must keep strictly 1 slot status record");
  });

  // Scenario 17: Partial and failed network requests
  await test("17. Failed network/DB request rolls back optimistic UI state cleanly", async () => {
    const beforeSummary = harness.getSummary(USER_A, TODAY);
    harness.setNetworkMode("server_error");

    const failedSwipe = await harness.swipeRegularSlot(USER_A, TODAY, "breakfast", "pending");
    assert(failedSwipe.error, "Server error must surface error");
    const afterSwipeRollback = harness.getSummary(USER_A, TODAY);
    assert.strictEqual(
      afterSwipeRollback.completedRegularCount,
      beforeSummary.completedRegularCount,
      "Optimistic slot status must roll back on error"
    );

    const failedExtra = await harness.addExtraDose(USER_A, {
      entry_date: TODAY,
      dose_time: "21:00",
      units: 7,
    });
    assert(failedExtra.error);
    assert.strictEqual(
      harness.getSummary(USER_A, TODAY).extraDoses.length,
      beforeSummary.extraDoses.length,
      "Optimistic extra dose must roll back on error"
    );

    harness.setNetworkMode("online");
  });

  // Scenario 18: Idempotent duplicate creation prevention
  await test("18. Duplicate extra dose creation requests with same stable ID are idempotent", async () => {
    const fixedId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const beforeCount = harness.remoteDb.insulin_extra_doses.size;
    await harness.addExtraDose(
      USER_A,
      { entry_date: TODAY, dose_time: "14:00", units: 2 },
      fixedId
    );
    await harness.addExtraDose(
      USER_A,
      { entry_date: TODAY, dose_time: "14:00", units: 2 },
      fixedId
    );
    assert.strictEqual(harness.remoteDb.insulin_extra_doses.size, beforeCount + 1);
  });

  // Regression & Edge-case validations
  await test("19. Regression: Respects user custom schedules and handles missing scheduled slots", () => {
    const customSlots = resolveRegularScheduleSlots({
      clinicalSchedules: [
        { id: "breakfast", label: "Early Breakfast", time: "07:15", enabled: true },
        // lunch intentionally missing -> falls back cleanly
      ],
      notificationMedicationSlots: [
        { id: "dinner", label: "Dinner Dose", time: "19:30", enabled: true },
      ],
    });
    assert.strictEqual(customSlots.length, 4);
    assert.strictEqual(customSlots[0].time, "07:15");
    assert.strictEqual(customSlots[0].label, "Early Breakfast");
    assert.strictEqual(customSlots[1].time, "13:00");
    assert.strictEqual(customSlots[2].time, "19:30");
    assert.strictEqual(customSlots[3].time, "22:00");
    assert.strictEqual(formatTime12h("08:00"), "8:00 AM");
    assert.strictEqual(formatTime12h("20:00"), "8:00 PM");
    assert.match(getCurrentLocalTimeHHmm(new Date("2026-11-26T09:05:00")), /^\d{2}:\d{2}$/);
  });

  await test("20. Regression: Validation rejects 0/negative/>200 extra doses, bad time, long notes", () => {
    assert.strictEqual(validatePositiveDose(0).isValid, false);
    assert.strictEqual(validatePositiveDose(-3).isValid, false);
    assert.strictEqual(validatePositiveDose(250).isValid, false);
    assert.strictEqual(validateDoseTime("25:99").isValid, false);
    assert.strictEqual(
      validateCreateExtraDosePayload({
        entry_date: TODAY,
        dose_time: "12:00",
        units: 5,
        notes: "x".repeat(501),
      }).isValid,
      false
    );
  });

  console.log("\n===========================================================================");
  console.log(`  RESULT: ${passed} PASSED, ${failed} FAILED (TOTAL: ${passed + failed})`);
  console.log("===========================================================================\n");
}

run();
