import { ui } from "../i18n/ui.ts";
// The served document pins its own dynamic modules; recovery must never borrow a newer build's code.
export function moduleAddress(name: string): URL {
  const text = document.getElementById("raqs-view-modules")?.textContent;
  const path: unknown = text ? (JSON.parse(text) as Record<string, unknown>)[name] : undefined;
  if (typeof path !== "string") throw new Error(ui.modules.addressUnavailable);
  const url = new URL(path, location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith("/assets/") || !url.pathname.endsWith(".js") || url.search || url.hash) throw new Error(ui.modules.addressInvalid);
  return url;
}

/** One loaded module for its view and other consumers (such as report export), including after recovery. */
export function moduleReader<M extends object>(name: string, load: () => Promise<M>): () => Promise<M> {
  let value: M | undefined, pending: Promise<M> | undefined;
  let failed = false, attempt = 0;
  return () => {
    if (value) return Promise.resolve(value);
    if (pending) return pending;
    pending = Promise.resolve().then(() => {
      if (!failed) return load();
      const url = moduleAddress(name);
      url.searchParams.set("view-retry", String(++attempt));
      return import(/* @vite-ignore */ url.href) as Promise<M>;
    }).then(loaded => {
      value = loaded; pending = undefined; failed = false; return loaded;
    }, error => { failed = true; pending = undefined; throw error; });
    return pending;
  };
}
