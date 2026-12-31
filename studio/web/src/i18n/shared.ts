// Words of the code shared with the server (src/shared): the English tree is the shared code's own words, so the two
// cannot drift; the server keeps them for the records agents read (§239). Use them through ui/sharedText.ts.

import { COST_WORDS } from "../../../src/shared/costs.ts";
import { FORMAT_NAMES } from "../../../src/shared/formats.ts";
import { QUALIFICATION_WORDS } from "../../../src/shared/memory.ts";
import { DATASET_WORDS } from "../../../src/shared/names.ts";
import { UNIT_STATUS_WORDS } from "../../../src/shared/task.ts";
import { words } from "./words.ts";

const INDEXES_ZH = { sz50: "上证50", hs300: "沪深300", zz500: "中证500", zz1000: "中证1000" };

export const shared = words({
  en: {
    unitStatus: UNIT_STATUS_WORDS,
    qualification: QUALIFICATION_WORDS,
    costs: COST_WORDS,
    dataset: DATASET_WORDS,
    formats: FORMAT_NAMES,
  },
  zh: {
    unitStatus: {
      running: "进行中",
      waiting_input: "等你回答",
      paused: "已暂停",
      delivered: "已交付",
      partial: "部分交付",
      pending: "已计划",
      blocked: "受阻",
      stale: "待重做",
      stopped: "已停止",
      discarded: "已撤回",
      timed_out: "已超时",
      failed: "失败",
    },
    qualification: {
      expired: "已过期：历史条目，不是当前的指导",
      notYetValid: "尚未生效",
      validFrom: (date) => `自 ${date} 起有效`,
      validUntil: (date) => `有效至 ${date}（不含当天）`,
      confidence: (value, basis) => `声明的置信度 ${value}：${basis}；未经校准`,
      joiner: " · ",
    },
    costs: {
      indexes: INDEXES_ZH,
      aShareSellTax: "A 股卖出印花税，按成交日期计",
      sellTaxNotSpecified: "未指定卖出税",
      noSellTax: "不收卖出税",
      sellTax: (rate) => `卖出收 ${rate} 个基点的税`,
      bps: (value) => `${value} 个基点`,
      notSpecified: "未指定",
      memberTier: (bps, index) => `${index}成分股 ${bps} 个基点`,
      liquidityTier: (bps, yuan, sessions) => `前 ${sessions} 个交易日日均成交额至少 ¥${yuan} 的股票 ${bps} 个基点`,
      tiers: (parts, otherwise) => `${parts}；其他股票 ${otherwise}`,
      list: "；",
      commission: "单边佣金",
      cashSlippage: "单边现金滑点",
      flatExecutionCharge: "单边综合执行费率",
      sellTaxLabel: "卖出税",
      priceSlippage: "价格滑点",
      minimumCommission: "最低佣金",
      noMinimum: "无最低佣金",
      minimumFee: (fee) => `${fee}（账户币种）`,
      marketImpact: "市场冲击",
      notModeled: "未建模",
      impact: (coefficient) => `${coefficient} × (成交额 / K 线成交额)²`,
      impactSqrtAdv: (coefficient) => `${coefficient} × √(成交额 / 日均成交额)`,
      impactLinear: (coefficient) => `${coefficient} × (成交额 / K 线成交额)`,
      impactCalibration: "冲击校准基准",
      executionDelay: "执行延迟",
      delayBars: (bars) => `延迟 ${bars} 个 K 线周期`,
    },
    dataset: {
      indexes: INDEXES_ZH,
      simulated: "模拟行情",
      aShare: "A 股行情",
      imported: "导入的数据",
      daily: "日线",
      minutes: (compression) => `${compression} 分钟线`,
      name: (what, clock) => `${what} · ${clock}`,
      until: (date) => ` · 截至 ${date}`,
      withFactor: (base, field) => `${base} + 因子 ${field}`,
    },
    formats: { markdown: "Markdown", csv: "CSV", json: "JSON", python: "Python", text: "文本" },
  },
});
