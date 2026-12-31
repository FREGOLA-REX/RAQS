import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { assertCompatibleStudioSqlite, CURRENT_STUDIO_SQLITE_USER_VERSION, Studio } from "../src/studio.ts";
import { localizeRuntimeNote } from "../web/src/ui/readable.ts";
import { follow } from "../web/src/api.ts";
import { startEngine } from "./support.ts";

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

describe("RAQS rev=12 root fixes closure (W1-DEFECT-01..04 & polish)", () => {
  it("W1-DEFECT-01: Studio SQLite pre-open guard rejects future/negative/corrupt schemas with 0 bytes touched and upgrades legacy v0", async () => {
    const root = mkdtempSync(join(tmpdir(), "raqs-v12-sqlite-"));
    try {
      // 1. Future PRAGMA user_version=999 in 0444/0555 read-only dir -> 0 bytes changed, 0 WAL/SHM.
      const roDir = join(root, "ro-uv999");
      mkdirSync(roDir);
      const roDb = join(roDir, "agent.sqlite");
      {
        const db = new DatabaseSync(roDb);
        db.exec("CREATE TABLE durable_schema(singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL); INSERT INTO durable_schema VALUES(1, 1); PRAGMA user_version = 999;");
        db.close();
      }
      const roHash = sha256(roDb);
      chmodSync(roDb, 0o444);
      chmodSync(roDir, 0o555);
      try {
        assert.throws(() => assertCompatibleStudioSqlite(roDb), /incompatible_sqlite_schema.*999/);
        assert.equal(sha256(roDb), roHash);
        assert.equal(existsSync(`${roDb}-wal`), false);
        assert.equal(existsSync(`${roDb}-shm`), false);
      } finally {
        chmodSync(roDir, 0o755);
        chmodSync(roDb, 0o644);
      }

      // 2. Future durable_schema.version=999 -> Studio.open rejects BEFORE creating WAL/SHM or touching bytes.
      const dsDir = join(root, "ds999");
      mkdirSync(dsDir);
      const dsDb = join(dsDir, "agent.sqlite");
      {
        const db = new DatabaseSync(dsDb);
        db.exec("CREATE TABLE durable_schema(singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL); INSERT INTO durable_schema VALUES(1, 999); PRAGMA user_version = 1;");
        db.close();
      }
      const dsHash = sha256(dsDb);
      await assert.rejects(
        () =>
          Studio.open({
            projectDir: resolve(import.meta.dirname, "../.."),
            root: dsDir,
            python: process.execPath,
            profile: "test",
            credentials: join(dsDir, "creds.json"),
            model: { provider: "test", modelId: "test", thinking: "low" },
          }),
        /incompatible_sqlite_schema.*999/,
      );
      assert.equal(sha256(dsDb), dsHash);
      assert.equal(existsSync(`${dsDb}-wal`), false);
      assert.equal(existsSync(`${dsDb}-shm`), false);

      // 3. Active un-checkpointed WAL carrying durable_schema.version=999 -> 0 bytes modified & 0 residual -shm.
      const walSrcDir = join(root, "wal-src");
      mkdirSync(walSrcDir);
      const walSrcDb = join(walSrcDir, "agent.sqlite");
      const dbA = new DatabaseSync(walSrcDb);
      dbA.exec("PRAGMA journal_mode=WAL; CREATE TABLE durable_schema(singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL); INSERT INTO durable_schema VALUES(1, 1); PRAGMA user_version = 1;");
      const dbB = new DatabaseSync(walSrcDb);
      dbB.exec("BEGIN;");
      dbB.prepare("SELECT * FROM durable_schema").all();
      dbA.exec("UPDATE durable_schema SET version = 999 WHERE singleton = 1;");
      const walOnlyDir = join(root, "wal-only");
      mkdirSync(walOnlyDir);
      const walOnlyDb = join(walOnlyDir, "agent.sqlite");
      writeFileSync(walOnlyDb, readFileSync(walSrcDb));
      writeFileSync(`${walOnlyDb}-wal`, readFileSync(`${walSrcDb}-wal`));
      dbB.exec("ROLLBACK;");
      dbB.close();
      dbA.close();
      const hDb = sha256(walOnlyDb);
      const hWal = sha256(`${walOnlyDb}-wal`);
      assert.throws(() => assertCompatibleStudioSqlite(walOnlyDb), /incompatible_sqlite_schema.*999/);
      assert.equal(sha256(walOnlyDb), hDb);
      assert.equal(sha256(`${walOnlyDb}-wal`), hWal);
      assert.equal(existsSync(`${walOnlyDb}-shm`), false);

      // 4. Negative user_version & evolved missing-column `<unreadable_schema>` -> fail-closed, 0 bytes modified.
      const negDb = join(root, "neg.sqlite");
      {
        const db = new DatabaseSync(negDb);
        db.exec("PRAGMA user_version = -7;");
        db.close();
      }
      const hNeg = sha256(negDb);
      assert.throws(() => assertCompatibleStudioSqlite(negDb), /incompatible_sqlite_schema/);
      assert.equal(sha256(negDb), hNeg);

      const evDb = join(root, "evolved.sqlite");
      {
        const db = new DatabaseSync(evDb);
        db.exec("CREATE TABLE durable_schema(singleton INTEGER PRIMARY KEY, schema_tag TEXT); PRAGMA user_version = 1;");
        db.close();
      }
      const hEv = sha256(evDb);
      assert.throws(() => assertCompatibleStudioSqlite(evDb), /<unreadable_schema>/);
      assert.equal(sha256(evDb), hEv);

      // 5. Legacy user_version=0 DB opens cleanly via Studio.open and stamps user_version=1.
      const eng = await startEngine({ clean: true });
      try {
        const legDir = eng.root;
        const s1 = await Studio.open({
          projectDir: resolve(import.meta.dirname, "../.."),
          root: legDir,
          python: process.execPath,
          profile: "test",
          credentials: join(legDir, "creds.json"),
          model: { provider: "test", modelId: "test", thinking: "low" },
          engine: eng.engine.client,
          resume: false,
        });
        await s1.close();
        // Reset user_version to 0 to simulate pre-v12 legacy Studio DB.
        {
          const db = new DatabaseSync(join(legDir, "agent.sqlite"));
          db.exec("PRAGMA user_version = 0;");
          db.close();
        }
        const s2 = await Studio.open({
          projectDir: resolve(import.meta.dirname, "../.."),
          root: legDir,
          python: process.execPath,
          profile: "test",
          credentials: join(legDir, "creds.json"),
          model: { provider: "test", modelId: "test", thinking: "low" },
          engine: eng.engine.client,
          resume: false,
        });
        await s2.close();
        const compat = assertCompatibleStudioSqlite(join(legDir, "agent.sqlite"));
        assert.equal(compat.userVersion, CURRENT_STUDIO_SQLITE_USER_VERSION);
      } finally {
        await eng.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("W1-DEFECT-03: localizeRuntimeNote translates Engine/Schedule/Decay refusal strings in zh and keeps en verbatim", () => {
    const cases: [string, RegExp][] = [
      ["data_refresh: Simulated data has nothing newer; generate a new example instead", /模拟示例数据没有可拉取的更新/],
      ["The yahoo connector is no longer authorized for this schedule.", /数据连接器授权已失效/],
      ["The previous run was still going; missed occurrences since this due time are coalesced", /上次运行尚未结束/],
      ["动量策略: forward tracking fell below historical range", /动量策略：前瞻跟踪表现已低于历史区间/],
      ["data_source: upstream provider returned unexpected schema payload", /数据源读取失败/],
      ["Unexpected engine failure during background step execution", /运行未能完成/],
    ];
    for (const [raw, expectedZh] of cases) {
      const zh = localizeRuntimeNote(raw, "zh");
      assert.match(zh, expectedZh);
      assert.doesNotMatch(zh, /data_refresh:|Simulated data has nothing newer|forward tracking fell below/i);
      assert.equal(localizeRuntimeNote(raw, "en"), raw);
    }
    assert.equal(localizeRuntimeNote("已完成刷新，新增 5 个交易日", "zh"), "已完成刷新，新增 5 个交易日");
  });

  it("W1-DEFECT-04: follow() detects browser offline immediately and silent SSE blackhole via keepalive watchdog", async () => {
    const origWindow = globalThis.window;
    const origEventSource = globalThis.EventSource;
    const origNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

    const windowListeners = new Map<string, Set<(...args: any[]) => void>>();
    const mockWindow = {
      addEventListener(type: string, fn: (...args: any[]) => void) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: (...args: any[]) => void) {
        windowListeners.get(type)?.delete(fn);
      },
      dispatch(type: string) {
        for (const fn of [...(windowListeners.get(type) ?? [])]) fn();
      },
    };

    const instances: MockES[] = [];
    class MockES {
      url: string;
      closed = false;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      listeners = new Map<string, Set<() => void>>();
      constructor(url: string) {
        this.url = url;
        instances.push(this);
      }
      addEventListener(type: string, fn: () => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      emitKeepalive() {
        for (const fn of this.listeners.get("keepalive") ?? []) fn();
      }
      close() {
        this.closed = true;
      }
    }

    Object.defineProperty(globalThis, "window", { value: mockWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, "EventSource", { value: MockES, configurable: true, writable: true });
    Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });

    let stop: (() => void) | undefined;
    try {
      let errors = 0;
      const delivered: any[][] = [];
      stop = follow(
        "/api/conversations/c1/events",
        (ev) => delivered.push(ev),
        () => {
          errors++;
        },
        "stream",
      );
      assert.equal(instances.length, 1);
      const es1 = instances[0]!;
      es1.onopen?.();
      es1.onmessage?.({ data: JSON.stringify([{ kind: "snapshot" }]) });
      assert.equal(delivered.length, 1);
      assert.equal(errors, 0);

      // Healthy keepalive resets watchdog without calling onEvents/onError.
      es1.emitKeepalive();
      assert.equal(delivered.length, 1);
      assert.equal(errors, 0);

      // Immediate browser offline event triggers onError & closes active stream within <100ms.
      mockWindow.dispatch("offline");
      assert.equal(errors, 1);
      assert.equal(es1.closed, true);

      // Online event immediately reconnects.
      mockWindow.dispatch("online");
      assert.equal(instances.length, 2);
      const es2 = instances[1]!;
      es2.onopen?.();
      es2.onmessage?.({ data: JSON.stringify([{ kind: "snapshot" }]) });
      assert.equal(delivered.length, 2);

      // Silent blackhole: stop sending keepalives for >7.5s -> watchdog closes dead ES and calls onError.
      await new Promise((r) => setTimeout(r, 8100));
      assert.equal(es2.closed, true, "Silent-blackhole watchdog must close dead EventSource");
      assert.ok(errors >= 2, `Expected silent-blackhole onError trigger, got errors=${errors}`);
    } finally {
      stop?.();
      if (origWindow === undefined) delete (globalThis as any).window;
      else Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true, writable: true });
      if (origEventSource === undefined) delete (globalThis as any).EventSource;
      else Object.defineProperty(globalThis, "EventSource", { value: origEventSource, configurable: true, writable: true });
      if (origNavigator) Object.defineProperty(globalThis, "navigator", origNavigator);
    }
  });

  it("W1-DEFECT-02 / OBS-STICKY-ANCHOR / W1-UX-POLISH-01..02: CSS rem typography, sticky anchor, report space, nav-row button geometry, chart label backdrop", () => {
    const webSrc = resolve(import.meta.dirname, "../web/src");
    const walkCss = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkCss(full));
        else if (entry.name.endsWith(".css")) out.push(full);
      }
      return out;
    };
    const cssFiles = walkCss(webSrc);
    assert.ok(cssFiles.length >= 35);
    for (const file of cssFiles) {
      const content = readFileSync(file, "utf8");
      const badFs = [...content.matchAll(/font-size\s*:\s*([^;}\n]+)/g)].filter((m) => m[1]!.includes("px"));
      const badLh = [...content.matchAll(/line-height\s*:\s*([^;}\n]+)/g)].filter((m) => m[1]!.includes("px"));
      assert.deepEqual(badFs.map((m) => m[0]), [], `Hardcoded px font-size left in ${file}`);
      assert.deepEqual(badLh.map((m) => m[0]), [], `Hardcoded px line-height left in ${file}`);
    }

    const styles = readFileSync(join(webSrc, "styles.css"), "utf8");
    assert.match(styles, /\[id\^="report-"\]\s*\{\s*scroll-margin-top:\s*6\.5rem;/);
    assert.match(styles, /\.nav-row\s*>\s*\.nav-row-action\s*\{\s*position:\s*absolute;/);

    const reportI18n = readFileSync(join(webSrc, "i18n/report.ts"), "utf8");
    assert.match(reportI18n, /detailTitle:\s*\(name\)\s*=>\s*`\$\{name\} 详情（搜索期，扣除成本后）`/);

    const periodTsx = readFileSync(join(webSrc, "strategies/Period.tsx"), "utf8");
    assert.match(periodTsx, /backgroundColor:\s*levelLabelBg/);
  });

  it("W1-DEFECT-04 server contract: server.ts emits named SSE `event: keepalive` every 3s", () => {
    const serverSrc = readFileSync(resolve(import.meta.dirname, "../src/http/server.ts"), "utf8");
    assert.match(serverSrc, /event:\s*keepalive\\ndata:\s*\{\}\\n\\n/);
    assert.match(serverSrc, /3_000/);
  });
});
