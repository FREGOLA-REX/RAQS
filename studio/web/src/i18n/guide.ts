// The getting-started guide's words (§236): the five steps and their spotlights (ui/guide.ts), the coach card, Home's
// list and the Settings card (ui/Guide.tsx).

import { words } from "./words.ts";

export const guide = words({
  en: {
    steps: {
      model: {
        title: "Connect a model", hint: "The assistant needs a model account to work.", doneHint: "A signed-in model account is ready.",
        open: { body: "First, open Settings to sign in to a model account.", missing: "First, open the menu and choose Settings to sign in to a model account." },
        provider: { title: "Choose a provider", body: "Sign in with a provider you already use. One account is enough to start.", missing: "Your model accounts are listed on this page once it has loaded." },
      },
      ask: {
        title: "Ask your first question", hint: "Type an idea, or start from an example.", doneHint: "You have started your first conversation.",
        composer: { title: "Ask in your own words", body: "Describe what you want to find out, then press Enter to send." },
        mode: { title: "Choose how it works", body: "Auto acts on its own. Ask first checks the plan with you. Plan drafts it without running." },
        examples: { title: "Or start from an example", body: "An example fills the box. Change it as you like, then send." },
      },
      follow: {
        title: "Follow the work", hint: "Watch each step of a Task as it runs.", doneHint: "You have seen how Tasks track each step.",
        card: { body: "Bigger requests become a Task. Its card shows each step as it runs. Open it to see the whole plan.", missing: "When a request needs several steps, a Task card appears in the conversation and shows each step as it runs." },
        reply: { title: "Steer as it goes", body: "Reply at any time to add a detail or change course. The work follows.", missing: "Open a conversation to reply while the work runs." },
      },
      results: {
        title: "Find your results", hint: "Reports and files are kept in Documents.", doneHint: "You know where reports and files live in Documents.",
        open: { body: "Every report and file the agents deliver is kept in Documents. Open it.", missing: "Open the menu and choose Documents, where every report and file is kept." },
        result: { title: "Open a result", body: "Artifacts lists what was delivered. Open one to read it, check its sources or export it." },
      },
      project: {
        title: "Keep work in a project", hint: "Group related conversations and reports.", doneHint: "You know how projects group related work.",
        open: { body: "Open Projects to group related conversations and reports.", missing: "Open the menu and choose Projects to group related work." },
        start: { title: "Start a project", body: "A project keeps related conversations, reports and notes in one place. Make one here." },
      },
    },
    coach: {
      next: "Next", nextStep: "Next step", done: "Done", back: "Back",
      step: (step: number, of: number) => `Step ${step} of ${of}`,
      part: (part: number, of: number) => `Part ${part} of ${of}`,
      close: "Close the guide", closeHint: "Close the guide (Esc)",
    },
    doneWord: { model: "Connected", ask: "Asked", follow: "Seen", results: "Seen", project: "Seen" },
    list: {
      allSet: "You're all set", allSetHint: "You can show this guide again from Settings.", replay: "Replay the tour",
      title: "Get started",
      count: (done: number, of: number) => `${done} of ${of} done`,
      hide: "Hide the guide", hideHint: "Hide the guide. Settings can show it again.",
      showMe: "Show me", showAgain: "Show again",
      showLabel: (action: string, step: string) => `${action}: ${step}`,
    },
    card: { title: "Getting started", note: "Five short steps that show where things are, on the real pages.", show: "Show the guide on Home" },
  },
  zh: {
    steps: {
      model: {
        title: "连接模型", hint: "助理需要一个模型账号才能工作。", doneHint: "已连接可用模型账号，可以直接开始研究。",
        open: { body: "先打开“设置”，登录一个模型账号。", missing: "先打开菜单，选择“设置”，登录一个模型账号。" },
        provider: { title: "选择服务商", body: "用你已经在用的服务商登录。有一个账号就能开始。", missing: "页面加载后，这里会列出你的模型账号。" },
      },
      ask: {
        title: "问出第一个问题", hint: "输入一个想法，或者从示例开始。", doneHint: "你已发起第一段研究对话。",
        composer: { title: "用你自己的话提问", body: "说说你想弄清楚什么，然后按 Enter 发送。" },
        mode: { title: "选择工作方式", body: "“自动”会自己推进；“先问我”会先和你确认计划；“只做计划”只起草计划，不执行。" },
        examples: { title: "或者从示例开始", body: "选一个示例会填进输入框。按你的需要改一改，再发送。" },
      },
      follow: {
        title: "跟进工作", hint: "任务运行时，看清它的每一步。", doneHint: "已了解如何跟进任务的每一步。",
        card: { body: "较大的请求会变成一个任务。任务卡片会显示正在运行的每一步。打开它可以看到完整的计划。", missing: "请求需要好几步时，对话里会出现一张任务卡片，显示正在运行的每一步。" },
        reply: { title: "随时调整方向", body: "你随时可以回复，补充细节或改变方向，工作会跟着调整。", missing: "打开一个对话，就能在工作进行时回复。" },
      },
      results: {
        title: "找到你的结果", hint: "报告和文件都保存在“文档”里。", doneHint: "已了解在“文档”中查看报告和成果。",
        open: { body: "智能体交付的每份报告和文件都保存在“文档”里。打开看看。", missing: "打开菜单，选择“文档”，所有报告和文件都在那里。" },
        result: { title: "打开一项成果", body: "“成果”列出了已交付的内容。打开一项，就能阅读、核对来源或导出。" },
      },
      project: {
        title: "用项目整理工作", hint: "把相关的对话和报告放在一起。", doneHint: "已了解如何用项目整理相关工作。",
        open: { body: "打开“项目”，把相关的对话和报告归到一起。", missing: "打开菜单，选择“项目”，把相关的工作归到一起。" },
        start: { title: "新建项目", body: "一个项目把相关的对话、报告和笔记放在一处。在这里新建一个。" },
      },
    },
    coach: {
      next: "下一步", nextStep: "下一项", done: "完成", back: "上一步",
      step: (step, of) => `第 ${step} 项，共 ${of} 项`,
      part: (part, of) => `第 ${part} 步，共 ${of} 步`,
      close: "关闭引导", closeHint: "关闭引导（Esc）",
    },
    doneWord: { model: "已连接", ask: "已提问", follow: "已看过", results: "已看过", project: "已看过" },
    list: {
      allSet: "一切就绪", allSetHint: "你可以在“设置”里再次打开这份引导。", replay: "重新看一遍",
      title: "快速上手",
      count: (done, of) => `已完成 ${done}/${of}`,
      hide: "隐藏引导", hideHint: "隐藏引导。可以在“设置”里重新打开。",
      showMe: "带我看看", showAgain: "再看一次",
      showLabel: (action, step) => `${action}：${step}`,
    },
    card: { title: "快速上手", note: "五个简短的步骤，在真实页面上告诉你各项功能在哪里。", show: "在首页显示引导" },
  },
});
