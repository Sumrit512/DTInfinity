import { mutation, query } from "./_generated/server";
import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";

function isValidRealEventDoc(doc) {
  return (
    !doc.isSimulated &&
    Boolean(doc.blockNumber) &&
    doc.blockNumber > 0 &&
    Boolean(doc.txHash) &&
    doc.txHash.length === 66 &&
    !doc.txHash.includes("_")
  );
}

function getEventDedupKeys(event) {
  const txHashLower = (event.txHash || "").toLowerCase();
  const fromUserLower = (event.fromUser || "").toLowerCase();
  const key2 = `${txHashLower}|${event.type}|${fromUserLower}|${event.level}|${event.amount}|${event.timestamp}`;
  const key1 =
    event.logIndex !== undefined && event.logIndex !== null
      ? `${txHashLower}|${event.logIndex}`
      : null;
  return { txHashLower, fromUserLower, key1, key2 };
}

export const syncOnChainEvents = mutation({
  args: {
    contractAddress: v.string(),
    user: v.string(),
    fromBlock: v.optional(v.number()),
    events: v.array(
      v.object({
        type: v.string(),
        typeName: v.string(),
        fromUser: v.string(),
        amount: v.number(),
        level: v.string(),
        timestamp: v.number(),
        status: v.string(),
        txHash: v.string(),
        blockNumber: v.number(),
        isSimulated: v.boolean(),
        tierIndex: v.optional(v.number()),
        logIndex: v.optional(v.number()),
        user: v.optional(v.string()),
        dailyRate: v.optional(v.union(v.number(), v.string())),
        streamStartTime: v.optional(v.number()),
        streamEndTime: v.optional(v.number()),
      })
    ),
  },
  handler: async (ctx, args) => {
    const contractLower = args.contractAddress.toLowerCase();
    const userLower = args.user.toLowerCase();

    // Only persist valid, non-simulated on-chain events
    const validIncoming = args.events.filter(isValidRealEventDoc);
    if (validIncoming.length === 0) {
      return { inserted: 0, deduplicated: 0 };
    }

    // Deduplicate against existing DB records using targeted by_txHash lookups
    // (O(incoming txHashes) reads instead of scanning or truncating full user history)
    const uniqueTxHashes = Array.from(
      new Set(validIncoming.map((e) => e.txHash.toLowerCase()))
    );

    const existingKeys = new Set();
    let deduplicated = 0;

    for (const txHashLower of uniqueTxHashes) {
      const existingForTx = await ctx.db
        .query("onChainEvents")
        .withIndex("by_txHash", (q) => q.eq("txHash", txHashLower))
        .take(500);

      for (const doc of existingForTx) {
        const docUserLower = (doc.user || "").toLowerCase();
        const docContractLower = (doc.contractAddress || "").toLowerCase();
        if (docUserLower !== userLower) continue;
        if (docContractLower && docContractLower !== contractLower) continue;

        if (!isValidRealEventDoc(doc)) {
          await ctx.db.delete(doc._id);
          deduplicated++;
          continue;
        }

        const { key1, key2 } = getEventDedupKeys(doc);
        const alreadySeen =
          existingKeys.has(key2) || (key1 !== null && existingKeys.has(key1));

        if (alreadySeen) {
          await ctx.db.delete(doc._id);
          deduplicated++;
        } else {
          existingKeys.add(key2);
          if (key1 !== null) existingKeys.add(key1);
        }
      }
    }

    const missingEvents = [];
    for (const event of validIncoming) {
      const { txHashLower, fromUserLower, key1, key2 } = getEventDedupKeys(event);
      const isDuplicate =
        existingKeys.has(key2) || (key1 !== null && existingKeys.has(key1));

      if (!isDuplicate) {
        existingKeys.add(key2);
        if (key1 !== null) existingKeys.add(key1);
        missingEvents.push({
          ...event,
          contractAddress: contractLower,
          user: userLower,
          txHash: txHashLower,
          fromUser: fromUserLower,
        });
      }
    }

    missingEvents.sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
      if (a.blockNumber !== b.blockNumber) return a.blockNumber - b.blockNumber;
      return (a.logIndex || 0) - (b.logIndex || 0);
    });

    for (const event of missingEvents) {
      await ctx.db.insert("onChainEvents", event);
    }

    return { inserted: missingEvents.length, deduplicated };
  },
});

export const getLedger = query({
  args: {
    contractAddress: v.string(),
    address: v.string(),
    currentOneDayVal: v.optional(v.number()),
    currentPerfOneDayVal: v.optional(v.number()),
    levelIncomeEarned: v.optional(v.number()),
    levelROIEarned: v.optional(v.number()),
    performanceBonusEarned: v.optional(v.number()),
    totalWithdrawn: v.optional(v.number()),
    activeBonuses: v.optional(
      v.array(
        v.object({
          tierIndex: v.number(),
          dailyRate: v.number(),
          startTime: v.number(),
          endTime: v.number(),
          lastClaimTime: v.optional(v.number()),
        })
      )
    ),
  },
  handler: async (ctx, args) => {
    const contractLower = args.contractAddress.toLowerCase();
    const addr = args.address.toLowerCase();

    // 1. Fetch newest on-chain events stored in DB for this user & contract (bounded safely below 32k)
    const dbEvents = await ctx.db
      .query("onChainEvents")
      .withIndex("by_contract_address_user_time", (q) =>
        q.eq("contractAddress", contractLower).eq("user", addr)
      )
      .order("desc")
      .take(3000);

    const realDbEvents = dbEvents.filter(isValidRealEventDoc);

    // 2. Fetch deposits stored in DB for this user & contract
    const dbDeposits = await ctx.db
      .query("deposits")
      .withIndex("by_contract_address_user", (q) =>
        q.eq("contractAddress", contractLower).eq("user", addr)
      )
      .take(1000);

    // 3. Fetch withdrawals stored in DB for this user & contract
    const dbWithdrawals = await ctx.db
      .query("withdrawals")
      .withIndex("by_contract_address_user", (q) =>
        q.eq("contractAddress", contractLower).eq("user", addr)
      )
      .take(1000);

    const formattedEvents = realDbEvents.map((e) => ({
      type: e.type,
      typeName: e.typeName,
      fromUser: e.fromUser,
      amount: e.amount,
      level: e.level,
      timestamp: e.timestamp,
      status: e.status,
      txHash: e.txHash,
      blockNumber: e.blockNumber,
      isSimulated: e.isSimulated || false,
      tierIndex: e.tierIndex,
      logIndex: e.logIndex,
    }));

    const formattedDeposits = dbDeposits.map((d) => ({
      type: "deposit",
      typeName: "Deposit",
      fromUser: d.user,
      amount: d.amount,
      level: "-",
      timestamp: d.time,
      status: "Completed",
      txHash: d.actualTxHash || d.txHash,
      blockNumber: 0,
      isSimulated: false,
    }));

    const formattedWithdrawals = dbWithdrawals.map((w) => ({
      type: "withdraw",
      typeName: "Withdrawal",
      fromUser: w.user,
      amount: w.amount,
      level: "-",
      timestamp: w.time,
      status: "Completed",
      txHash: w.actualTxHash || w.txHash,
      blockNumber: 0,
      isSimulated: false,
    }));

    const combined = [
      ...formattedEvents,
      ...formattedDeposits,
      ...formattedWithdrawals,
    ];

    // Deduplicate: use logIndex for real on-chain events, composite key for deposits/withdrawals
    const seenKeys = new Set();
    const uniqueList = [];
    for (const item of combined) {
      let key;
      if (item.logIndex !== undefined && item.logIndex !== null) {
        key = `${item.txHash.toLowerCase()}|${item.logIndex}`;
      } else if (item.txHash) {
        key = `${item.txHash.toLowerCase()}|${item.type}|${(item.fromUser || "").toLowerCase()}|${item.level}|${item.amount}`;
      } else {
        key = `${item.type}_${item.timestamp}_${item.amount}_${(item.fromUser || "").toLowerCase()}`;
      }
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        uniqueList.push(item);
      }
    }

    const priorityMap = {
      perf_daily: 4,
      perf_instant: 4,
      perf_claim: 4,
      roi: 3,
      booster_roi: 3,
      level_income: 2,
      level_roi: 2,
      withdraw: 1,
      deposit: 0,
    };
    uniqueList.sort((a, b) => {
      if (a.timestamp !== b.timestamp) return b.timestamp - a.timestamp;
      const prioA = priorityMap[a.type] !== undefined ? priorityMap[a.type] : 2;
      const prioB = priorityMap[b.type] !== undefined ? priorityMap[b.type] : 2;
      return prioB - prioA;
    });

    return uniqueList;
  },
});

// Cursor-paginated query for users whose onChainEvents exceed the single-query bound
export const getUserEventsPage = query({
  args: {
    contractAddress: v.string(),
    address: v.string(),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    const contractLower = args.contractAddress.toLowerCase();
    const addr = args.address.toLowerCase();
    const page = await ctx.db
      .query("onChainEvents")
      .withIndex("by_contract_address_user_time", (q) =>
        q.eq("contractAddress", contractLower).eq("user", addr)
      )
      .order("desc")
      .paginate(args.paginationOpts);

    return {
      ...page,
      page: page.page.filter(isValidRealEventDoc).map((e) => ({
        type: e.type,
        typeName: e.typeName,
        fromUser: e.fromUser,
        amount: e.amount,
        level: e.level,
        timestamp: e.timestamp,
        status: e.status,
        txHash: e.txHash,
        blockNumber: e.blockNumber,
        isSimulated: false,
        tierIndex: e.tierIndex,
        logIndex: e.logIndex,
      })),
    };
  },
});

// Indexed performance-bonus sum helper for syncMissedTx action
export const getUserPerfEarnedSum = query({
  args: {
    contractAddress: v.string(),
    user: v.string(),
    excludeTxHash: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const contractLower = args.contractAddress.toLowerCase();
    const userLower = args.user.toLowerCase();
    const excludeLower = args.excludeTxHash ? args.excludeTxHash.toLowerCase() : "";

    const events = await ctx.db
      .query("onChainEvents")
      .withIndex("by_contract_address_user_time", (q) =>
        q.eq("contractAddress", contractLower).eq("user", userLower)
      )
      .order("desc")
      .take(2000);

    return events
      .filter(
        (e) =>
          isValidRealEventDoc(e) &&
          (e.type === "perf_instant" ||
            e.type === "perf_claim" ||
            e.type === "perf_daily") &&
          (!excludeLower || e.txHash.toLowerCase() !== excludeLower)
      )
      .reduce((sum, e) => sum + (e.amount || 0), 0);
  },
});

export const patchEventAmount = mutation({
  args: {
    txHash: v.string(),
    amount: v.number(),
  },
  handler: async (ctx, args) => {
    const txHashLower = args.txHash.toLowerCase();
    const matchingEvents = await ctx.db
      .query("onChainEvents")
      .withIndex("by_txHash", (q) => q.eq("txHash", txHashLower))
      .take(500);

    let updatedCount = 0;
    for (const doc of matchingEvents) {
      await ctx.db.patch(doc._id, { amount: args.amount });
      updatedCount++;
    }
    return updatedCount;
  },
});

export const correctPerfInstantAmount = mutation({
  args: {
    txHash: v.string(),
    amount: v.number(),
  },
  handler: async (ctx, args) => {
    const txHashLower = args.txHash.toLowerCase();
    const matchingEvents = await ctx.db
      .query("onChainEvents")
      .withIndex("by_txHash", (q) => q.eq("txHash", txHashLower))
      .take(500);

    for (const doc of matchingEvents) {
      if (doc.type === "perf_instant") {
        await ctx.db.patch(doc._id, { amount: args.amount });
      }
    }
  },
});
