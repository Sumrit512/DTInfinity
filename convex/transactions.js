import { mutation, action } from "./_generated/server";
import { api } from "./_generated/api";
import { v } from "convex/values";

const MAINNET_RPCS = [
  "https://bsc-dataseed.binance.org",
  "https://bsc-rpc.publicnode.com",
  "https://bsc-dataseed1.defibit.io",
  "https://bsc-dataseed1.ninicoin.io",
];

const TESTNET_RPCS = [
  "https://data-seed-prebsc-1-s1.bnbchain.org:8545",
  "https://data-seed-prebsc-2-s1.bnbchain.org:8545",
  "https://bsc-testnet-rpc.publicnode.com",
];

export const syncDeposits = mutation({
  args: {
    contractAddress: v.string(),
    user: v.string(),
    deposits: v.array(
      v.object({
        amount: v.number(),
        time: v.number(),
        txHash: v.string(),
        actualTxHash: v.optional(v.string()),
      })
    ),
  },
  handler: async (ctx, args) => {
    const contractLower = args.contractAddress.toLowerCase();
    const userLower = args.user.toLowerCase();

    const existingUserDeposits = await ctx.db
      .query("deposits")
      .withIndex("by_contract_address_user", (q) =>
        q.eq("contractAddress", contractLower).eq("user", userLower)
      )
      .take(2000);

    // Clean up any corrupt/malformed deposits for this user
    for (const doc of existingUserDeposits) {
      if (
        doc.amount < 0.01 ||
        doc.time > 2000000000 ||
        doc.time < 1704067200 ||
        doc.time === 0
      ) {
        await ctx.db.delete(doc._id);
      }
    }

    // Re-query clean existing deposits
    const cleanUserDeposits = await ctx.db
      .query("deposits")
      .withIndex("by_contract_address_user", (q) =>
        q.eq("contractAddress", contractLower).eq("user", userLower)
      )
      .take(2000);

    const missingDeposits = [];

    for (let i = 0; i < args.deposits.length; i++) {
      const dep = args.deposits[i];
      if (
        dep.amount < 0.01 ||
        dep.time > 2000000000 ||
        dep.time < 1704067200 ||
        dep.time === 0
      )
        continue;
      const txHashLower = dep.txHash.toLowerCase();
      const actualHashLower = dep.actualTxHash
        ? dep.actualTxHash.toLowerCase()
        : undefined;
      const indexPrefix = `0x_dep_${userLower}_${i}_`;

      const existing = cleanUserDeposits.find(
        (e) =>
          e.txHash.toLowerCase() === txHashLower ||
          e.txHash.toLowerCase().startsWith(indexPrefix) ||
          (actualHashLower &&
            e.actualTxHash &&
            e.actualTxHash.toLowerCase() === actualHashLower) ||
          (Math.abs(e.time - dep.time) < 10 &&
            Math.abs(e.amount - dep.amount) < 0.01)
      );

      if (existing) {
        const patchData = {};
        if (Math.abs(existing.amount - dep.amount) >= 0.01)
          patchData.amount = dep.amount;
        if (existing.time !== dep.time) patchData.time = dep.time;
        if (existing.txHash.toLowerCase() !== txHashLower)
          patchData.txHash = txHashLower;
        if (actualHashLower && existing.actualTxHash !== actualHashLower)
          patchData.actualTxHash = actualHashLower;

        if (Object.keys(patchData).length > 0) {
          await ctx.db.patch(existing._id, patchData);
        }
      } else {
        missingDeposits.push({
          contractAddress: contractLower,
          user: userLower,
          amount: dep.amount,
          time: dep.time,
          txHash: txHashLower,
          actualTxHash: actualHashLower,
        });
      }
    }

    missingDeposits.sort((a, b) => a.time - b.time);

    for (const depDoc of missingDeposits) {
      await ctx.db.insert("deposits", depDoc);
    }

    // Deduplicate existing deposits table for this user by amount + time
    const seenDepositsKey = new Set();
    const finalCleanDeposits = await ctx.db
      .query("deposits")
      .withIndex("by_contract_address_user", (q) =>
        q.eq("contractAddress", contractLower).eq("user", userLower)
      )
      .take(2000);

    // Sort so entries with actualTxHash come first
    finalCleanDeposits.sort(
      (a, b) => (b.actualTxHash ? 1 : 0) - (a.actualTxHash ? 1 : 0)
    );

    for (const doc of finalCleanDeposits) {
      if (
        doc.amount < 0.01 ||
        doc.time > 2000000000 ||
        doc.time < 1704067200 ||
        doc.time === 0
      ) {
        await ctx.db.delete(doc._id);
        continue;
      }
      const dedupKey = `${doc.amount}_${doc.time}`;
      if (seenDepositsKey.has(dedupKey)) {
        await ctx.db.delete(doc._id);
      } else {
        seenDepositsKey.add(dedupKey);
      }
    }
  },
});

export const syncWithdrawals = mutation({
  args: {
    contractAddress: v.string(),
    user: v.string(),
    withdrawals: v.array(
      v.object({
        amount: v.number(),
        time: v.number(),
        txHash: v.string(),
        actualTxHash: v.optional(v.string()),
      })
    ),
  },
  handler: async (ctx, args) => {
    const contractLower = args.contractAddress.toLowerCase();
    const userLower = args.user.toLowerCase();

    const existingUserWithdrawals = await ctx.db
      .query("withdrawals")
      .withIndex("by_contract_address_user", (q) =>
        q.eq("contractAddress", contractLower).eq("user", userLower)
      )
      .take(2000);

    const missingWithdrawals = [];

    for (const w of args.withdrawals) {
      const txHashLower = w.txHash.toLowerCase();
      const actualHashLower = w.actualTxHash
        ? w.actualTxHash.toLowerCase()
        : undefined;

      const existing = existingUserWithdrawals.find(
        (e) =>
          e.txHash.toLowerCase() === txHashLower ||
          (actualHashLower &&
            e.actualTxHash &&
            e.actualTxHash.toLowerCase() === actualHashLower) ||
          (Math.abs(e.time - w.time) < 10 &&
            Math.abs(e.amount - w.amount) < 0.01)
      );

      if (existing) {
        if (actualHashLower && !existing.actualTxHash) {
          await ctx.db.patch(existing._id, { actualTxHash: actualHashLower });
        }
      } else {
        missingWithdrawals.push({
          contractAddress: contractLower,
          user: userLower,
          amount: w.amount,
          time: w.time,
          txHash: txHashLower,
          actualTxHash: actualHashLower,
        });
      }
    }

    missingWithdrawals.sort((a, b) => a.time - b.time);

    for (const wDoc of missingWithdrawals) {
      await ctx.db.insert("withdrawals", wDoc);
    }
  },
});

export const syncMissedTx = action({
  args: {
    txHash: v.string(),
    dtInfinityAddress: v.string(),
    rpcUrl: v.optional(v.string()),
    chainId: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const txHash = args.txHash.toLowerCase();
    const dtInfinityAddress = args.dtInfinityAddress.toLowerCase();
    const { ethers } = require("ethers");

    const rpcCandidates = args.rpcUrl
      ? [args.rpcUrl]
      : args.chainId === 97
      ? TESTNET_RPCS
      : MAINNET_RPCS;

    let provider = null;
    let receipt = null;

    for (const rpc of rpcCandidates) {
      try {
        const p = new ethers.JsonRpcProvider(rpc);
        const r = await p.getTransactionReceipt(txHash);
        if (r) {
          provider = p;
          receipt = r;
          break;
        }
      } catch (e) {
        // try next RPC
      }
    }

    try {
      if (!receipt || !provider) {
        throw new Error("Transaction receipt not found on RPC provider.");
      }

      if (!receipt.to || receipt.to.toLowerCase() !== dtInfinityAddress) {
        throw new Error("Transaction recipient was not the DTInfinity contract.");
      }

      const iface = new ethers.Interface([
        "event Deposited(address indexed user, uint256 amount, uint256 time)",
        "event Withdrawn(address indexed user, uint256 amount, uint256 time)",
        "event LevelIncomePaid(address indexed upline, address indexed downline, uint256 level, uint256 amount, uint256 time)",
        "event LevelROIPaid(address indexed upline, address indexed downline, uint256 level, uint256 amount, uint256 time)",
        "event PerformanceBonusClaimed(address indexed user, uint256 tierIndex, bool chooseInstant, uint256 processedTime, uint256 streamStartTime, uint256 streamEndTime, uint256 dailyRate)",
        "event ROIAccumulated(address indexed user, uint256 amount, uint256 time)",
        "event BoosterROIAccumulated(address indexed user, uint256 amount, uint256 time)",
        "event PerformanceDailyPaid(address indexed user, uint256 amount, uint256 time)",
      ]);

      let type = null;
      let user = null;
      let amount = 0;
      let time = Math.floor(Date.now() / 1000);
      let tierIndex = undefined;
      let chooseInstant = false;
      const parsedEvents = [];

      for (let i = 0; i < receipt.logs.length; i++) {
        const log = receipt.logs[i];
        if (log.address && log.address.toLowerCase() !== dtInfinityAddress)
          continue;
        const logIndex = log.index !== undefined ? log.index : i;
        try {
          const parsed = iface.parseLog(log);
          if (!parsed) continue;

          if (parsed.name === "Deposited") {
            type = "deposit";
            user = parsed.args.user.toLowerCase();
            amount = parseFloat(ethers.formatUnits(parsed.args.amount, 18));
            time = Number(parsed.args.time || Math.floor(Date.now() / 1000));
          } else if (parsed.name === "Withdrawn") {
            type = "withdraw";
            user = parsed.args.user.toLowerCase();
            amount = parseFloat(ethers.formatUnits(parsed.args.amount, 18));
            time = Number(parsed.args.time);
          } else if (parsed.name === "PerformanceBonusClaimed") {
            type = "perf_claim";
            user = parsed.args.user.toLowerCase();
            tierIndex = Number(parsed.args.tierIndex);
            chooseInstant = parsed.args.chooseInstant;
            time = Number(parsed.args.processedTime);
            parsedEvents.push({
              name: "PerformanceBonusClaimed",
              user,
              tierIndex,
              chooseInstant,
              time,
              streamStartTime: Number(parsed.args.streamStartTime || 0),
              streamEndTime: Number(parsed.args.streamEndTime || 0),
              dailyRate: Number(parsed.args.dailyRate || 0),
              logIndex,
            });
          } else if (parsed.name === "LevelIncomePaid") {
            parsedEvents.push({
              name: "LevelIncomePaid",
              user: parsed.args.upline.toLowerCase(),
              fromUser: parsed.args.downline.toLowerCase(),
              level: parsed.args.level.toString(),
              amount: parseFloat(ethers.formatUnits(parsed.args.amount, 18)),
              time: Number(parsed.args.time),
              logIndex,
            });
          } else if (parsed.name === "LevelROIPaid") {
            parsedEvents.push({
              name: "LevelROIPaid",
              user: parsed.args.upline.toLowerCase(),
              fromUser: parsed.args.downline.toLowerCase(),
              level: parsed.args.level.toString(),
              amount: parseFloat(ethers.formatUnits(parsed.args.amount, 18)),
              time: Number(parsed.args.time),
              logIndex,
            });
          } else if (parsed.name === "ROIAccumulated") {
            const evUser = parsed.args.user.toLowerCase();
            if (!user) user = evUser;
            if (!type) type = "roi";
            parsedEvents.push({
              name: "ROIAccumulated",
              user: evUser,
              amount: parseFloat(ethers.formatUnits(parsed.args.amount, 18)),
              time: Number(parsed.args.time),
              logIndex,
            });
          } else if (parsed.name === "BoosterROIAccumulated") {
            const evUser = parsed.args.user.toLowerCase();
            if (!user) user = evUser;
            parsedEvents.push({
              name: "BoosterROIAccumulated",
              user: evUser,
              amount: parseFloat(ethers.formatUnits(parsed.args.amount, 18)),
              time: Number(parsed.args.time),
              logIndex,
            });
          } else if (parsed.name === "PerformanceDailyPaid") {
            const evUser = parsed.args.user.toLowerCase();
            if (!user) user = evUser;
            parsedEvents.push({
              name: "PerformanceDailyPaid",
              user: evUser,
              amount: parseFloat(ethers.formatUnits(parsed.args.amount, 18)),
              time: Number(parsed.args.time),
              logIndex,
            });
          }
        } catch (e) {
          // Skip unmatching logs
        }
      }

      if (!type || !user) {
        throw new Error(
          "Could not parse supported DTInfinity events from receipt logs."
        );
      }

      const dtContractInstance = new ethers.Contract(
        dtInfinityAddress,
        [
          "function getUserBasicInfo(address user) external view returns (address sponsor, uint256 totalDeposits, uint256 registrationTime, uint256 lastUpdateROI, uint256 claimableBalance, uint256 totalWithdrawn)",
          "function getUserIncomeInfo(address user) external view returns (uint256 dailyROIEarned, uint256 roiBoosterEarned, uint256 levelIncomeEarned, uint256 levelROIEarned, uint256 performanceBonusEarned)",
          "function getUserNetworkInfo(address user) external view returns (uint256 directCount, uint256 qualifiedDirectsCount, uint256 totalTeamCount, uint256 totalTeamVolume, address strongestLegAddress, uint256 strongestLegVolume)",
          "function getBoosterRate(address userAddr) external view returns (uint256)",
          "function getUserDeposits(address userAddr) external view returns (tuple(uint256 amount, uint256 time, uint256 lastUpdateROI, uint256 dailyROIEarned, uint256 roiBoosterEarned, uint256 packageStartIncome, uint256 packageEndIncome, bool hasBooster, uint256 boosterRate, bool active)[])",
          "function getUserWithdrawals(address userAddr) external view returns (tuple(uint256 amount, uint256 time)[])",
        ],
        provider
      );

      if (type === "deposit") {
        const userDeposits = await dtContractInstance.getUserDeposits(user);
        let matchIdx = -1;
        for (let i = 0; i < userDeposits.length; i++) {
          const depAmt = parseFloat(
            ethers.formatUnits(userDeposits[i].amount, 18)
          );
          const depTime = Number(userDeposits[i].time);
          if (Math.abs(depAmt - amount) < 0.01 && Math.abs(depTime - time) < 10) {
            matchIdx = i;
            break;
          }
        }

        if (matchIdx === -1) {
          throw new Error(
            "Could not locate matching deposit record in contract state."
          );
        }

        const uniqueTxHash = `0x_dep_${user}_${matchIdx}_${time}`;
        await ctx.runMutation(api.transactions.syncDeposits, {
          contractAddress: dtInfinityAddress,
          user,
          deposits: [
            {
              amount,
              time,
              txHash: uniqueTxHash,
              actualTxHash: txHash,
            },
          ],
        });
      } else if (type === "withdraw") {
        const userWithdrawals = await dtContractInstance.getUserWithdrawals(
          user
        );
        let matchIdx = -1;
        for (let i = 0; i < userWithdrawals.length; i++) {
          const withAmt = parseFloat(
            ethers.formatUnits(userWithdrawals[i].amount, 18)
          );
          const withTime = Number(userWithdrawals[i].time);
          if (
            Math.abs(withAmt - amount) < 0.01 &&
            Math.abs(withTime - time) < 10
          ) {
            matchIdx = i;
            break;
          }
        }

        if (matchIdx === -1) {
          throw new Error(
            "Could not locate matching withdrawal record in contract state."
          );
        }

        const uniqueTxHash = `0x_with_${user}_${matchIdx}_${time}`;
        await ctx.runMutation(api.transactions.syncWithdrawals, {
          contractAddress: dtInfinityAddress,
          user,
          withdrawals: [
            {
              amount,
              time,
              txHash: uniqueTxHash,
              actualTxHash: txHash,
            },
          ],
        });
      }

      // Sync all income events from the receipt (grouped per recipient user)
      if (parsedEvents.length > 0) {
        const eventsByUser = {};
        const addEv = (targetUser, ev) => {
          if (!eventsByUser[targetUser]) eventsByUser[targetUser] = [];
          eventsByUser[targetUser].push(ev);
        };

        for (const pe of parsedEvents) {
          if (pe.name === "PerformanceBonusClaimed") {
            const PERFORMANCE_TIERS = [75, 150, 375, 750, 2250, 7500];
            let finalAmount = pe.chooseInstant
              ? PERFORMANCE_TIERS[pe.tierIndex] || 0
              : 0;
            if (pe.chooseInstant) {
              try {
                const incInfo = await dtContractInstance.getUserIncomeInfo(
                  pe.user
                );
                const perfEarnedOnChain = parseFloat(
                  ethers.formatUnits(incInfo.performanceBonusEarned, 18)
                );
                if (perfEarnedOnChain > 0) {
                  const priorPerfInDB = await ctx.runQuery(
                    api.events.getUserPerfEarnedSum,
                    {
                      contractAddress: dtInfinityAddress,
                      user: pe.user,
                      excludeTxHash: txHash,
                    }
                  );
                  const diff = perfEarnedOnChain - (priorPerfInDB || 0);
                  if (diff > 0) {
                    finalAmount = Math.round(diff * 1e8) / 1e8;
                  }
                }
              } catch (e) {
                console.warn(
                  "Could not calculate on-chain capped instant bonus",
                  e
                );
              }
            }
            addEv(pe.user, {
              type: pe.chooseInstant ? "perf_instant" : "perf_claim",
              typeName: pe.chooseInstant
                ? "Performance Bonus (Instant)"
                : "Performance Bonus Claimed",
              fromUser: "contract",
              amount: finalAmount,
              level: "-",
              timestamp: pe.time,
              status: "Completed",
              txHash,
              blockNumber: receipt.blockNumber,
              isSimulated: false,
              tierIndex: pe.tierIndex,
              logIndex: pe.logIndex,
              streamStartTime: pe.streamStartTime || undefined,
              streamEndTime: pe.streamEndTime || undefined,
              dailyRate: pe.dailyRate || undefined,
            });
          } else if (pe.name === "LevelIncomePaid") {
            addEv(pe.user, {
              type: "level_income",
              typeName: "Level Income",
              fromUser: pe.fromUser,
              amount: pe.amount,
              level: pe.level,
              timestamp: pe.time,
              status: "Completed",
              txHash,
              blockNumber: receipt.blockNumber,
              isSimulated: false,
              logIndex: pe.logIndex,
            });
          } else if (pe.name === "LevelROIPaid") {
            addEv(pe.user, {
              type: "level_roi",
              typeName: "Level ROI Matching",
              fromUser: pe.fromUser,
              amount: pe.amount,
              level: pe.level,
              timestamp: pe.time,
              status: "Completed",
              txHash,
              blockNumber: receipt.blockNumber,
              isSimulated: false,
              logIndex: pe.logIndex,
            });
          } else if (pe.name === "ROIAccumulated") {
            addEv(pe.user, {
              type: "roi",
              typeName: "Daily ROI Payout",
              fromUser: "contract",
              amount: pe.amount,
              level: "-",
              timestamp: pe.time,
              status: "Completed",
              txHash,
              blockNumber: receipt.blockNumber,
              isSimulated: false,
              logIndex: pe.logIndex,
            });
          } else if (pe.name === "BoosterROIAccumulated") {
            addEv(pe.user, {
              type: "booster_roi",
              typeName: "Booster ROI Payout",
              fromUser: "contract",
              amount: pe.amount,
              level: "-",
              timestamp: pe.time,
              status: "Completed",
              txHash,
              blockNumber: receipt.blockNumber,
              isSimulated: false,
              logIndex: pe.logIndex,
            });
          } else if (pe.name === "PerformanceDailyPaid") {
            addEv(pe.user, {
              type: "perf_daily",
              typeName: "Performance Daily Salary",
              fromUser: "contract",
              amount: pe.amount,
              level: "-",
              timestamp: pe.time,
              status: "Completed",
              txHash,
              blockNumber: receipt.blockNumber,
              isSimulated: false,
              logIndex: pe.logIndex,
            });
          }
        }

        for (const targetUser of Object.keys(eventsByUser)) {
          await ctx.runMutation(api.events.syncOnChainEvents, {
            contractAddress: dtInfinityAddress,
            user: targetUser,
            events: eventsByUser[targetUser],
          });
        }
      }

      // Sync user profile state
      const [basicInfo, incomeInfo, networkInfo, boosterRate] = await Promise.all([
        dtContractInstance.getUserBasicInfo(user),
        dtContractInstance.getUserIncomeInfo(user),
        dtContractInstance.getUserNetworkInfo(user),
        dtContractInstance.getBoosterRate(user),
      ]);

      await ctx.runMutation(api.users.upsertUser, {
        contractAddress: dtInfinityAddress,
        address: user,
        sponsor: basicInfo.sponsor.toLowerCase(),
        totalDeposits: parseFloat(
          ethers.formatUnits(basicInfo.totalDeposits, 18)
        ),
        registrationTime: Number(basicInfo.registrationTime),
        lastUpdateROI: Number(basicInfo.lastUpdateROI),
        claimableBalance: parseFloat(
          ethers.formatUnits(basicInfo.claimableBalance, 18)
        ),
        totalWithdrawn: parseFloat(
          ethers.formatUnits(basicInfo.totalWithdrawn, 18)
        ),
        directCount: Number(networkInfo.directCount),
        qualifiedDirectsCount: Number(networkInfo.qualifiedDirectsCount),
        totalTeamCount: Number(networkInfo.totalTeamCount),
        totalTeamVolume: parseFloat(
          ethers.formatUnits(networkInfo.totalTeamVolume, 18)
        ),
        strongestLegAddress: networkInfo.strongestLegAddress.toLowerCase(),
        strongestLegVolume: parseFloat(
          ethers.formatUnits(networkInfo.strongestLegVolume, 18)
        ),
        boosterRate: Number(boosterRate) / 100,
        dailyROIEarned: parseFloat(
          ethers.formatUnits(incomeInfo.dailyROIEarned, 18)
        ),
        roiBoosterEarned: parseFloat(
          ethers.formatUnits(incomeInfo.roiBoosterEarned, 18)
        ),
        levelIncomeEarned: parseFloat(
          ethers.formatUnits(incomeInfo.levelIncomeEarned, 18)
        ),
        levelROIEarned: parseFloat(
          ethers.formatUnits(incomeInfo.levelROIEarned, 18)
        ),
        performanceBonusEarned: parseFloat(
          ethers.formatUnits(incomeInfo.performanceBonusEarned, 18)
        ),
      });

      return { success: true, type, user, amount, timestamp: time };
    } catch (err) {
      console.error("Missed transaction sync action failed", err);
      return { success: false, error: err.message };
    }
  },
});
