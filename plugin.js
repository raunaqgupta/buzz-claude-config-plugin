// Claude config: one page that lists what Claude Code loads on this computer
// (skills, hooks, agents, commands, MCP servers, plugins, instructions and
// settings) and shows each file. Read-only.

export const inject = ["react", "pages", "host", "conversation"];

const KINDS = [
  { id: "skill", label: "Skills" },
  { id: "hook", label: "Hooks" },
  { id: "agent", label: "Agents" },
  { id: "command", label: "Commands" },
  { id: "mcp", label: "MCP servers" },
  { id: "plugin", label: "Plugins" },
  { id: "instructions", label: "Instructions" },
  { id: "settings", label: "Settings" },
];

const ICON =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
      '<rect width="32" height="32" rx="8" fill="#D97757"/>' +
      '<path d="M16 6.5l1.9 5.6 5.6 1.9-5.6 1.9L16 21.5l-1.9-5.6L8.5 14l5.6-1.9z" fill="#fff"/>' +
      '<path d="M23 19.5l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9z" fill="#fff" opacity=".85"/>' +
      "</svg>",
  );

const decoder = new TextDecoder();

/** Runs `work` over `items`, `limit` at a time. */
async function pool(items, limit, work) {
  const out = new Array(items.length);
  let next = 0;
  async function lane() {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = await work(items[i], i);
      } catch {
        out[i] = undefined;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

/** The simple YAML frontmatter Claude's Markdown files use: `key: value`,
 * quoted values, and `>`/`|` blocks. Returns { data, body }. */
function frontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { data: {}, body: text };
  const data = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[2].trim();
    if (value === "" || value === ">" || value === "|" || value === ">-" || value === "|-") {
      const block = [];
      while (i + 1 < lines.length && /^(\s+|$)/.test(lines[i + 1]) && !/^[A-Za-z0-9_-]+:/.test(lines[i + 1])) {
        block.push(lines[++i].trim());
      }
      value = value.startsWith("|") ? block.join("\n") : block.filter(Boolean).join(" ");
    }
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    data[kv[1]] = value;
  }
  return { data, body: text.slice(m[0].length) };
}

function basename(path) {
  return path.split("/").filter(Boolean).pop() || path;
}
function dirname(path) {
  return path.replace(/\/[^/]*\/?$/, "") || "/";
}

/** File listing that works on every host: Buzz 1.0.12+ has listFiles,
 * listEntries, readLink and stat; older hosts only readFile, so those run
 * through the manifest's `fs` shell command instead. */
function fsHost(host) {
  const sh = async (...parts) => {
    const out = await host.runCommand("fs", parts.join("\x1f") + "\n");
    if (out == null) throw new Error("Listing failed");
    return out.split("\n").filter(Boolean);
  };
  return {
    resolveDirectory: (p, o) => host.resolveDirectory(p, o),
    readFile: (p) => host.readFile(p),
    listFiles: host.listFiles
      ? (dir, o) => host.listFiles(dir, o)
      : async (dir, { suffix }) => (await sh("files", suffix, dir)).map((path) => ({ path })),
    listEntries: host.listEntries ? (dir) => host.listEntries(dir) : async (dir) => (await sh("entries", dir)).sort(),
    readLink: host.readLink ? (p) => host.readLink(p) : async (p) => (await sh("link", p))[0] || null,
    stat: host.stat
      ? (p) => host.stat(p)
      : async (p) => {
          if ((await sh("exists", p))[0] !== "yes") throw new Error("No such file");
          return {};
        },
    native: !!host.listFiles,
  };
}

/** Gathers every item. `host` is fsHost(ctx.host). */
async function scan(host) {
  const home = await host.resolveDirectory("~", { create: false });
  const claude = home + "/.claude";
  const errors = [];
  const items = [];

  const readText = async (path) => decoder.decode(await host.readFile(path));
  const readJson = async (path) => JSON.parse(await readText(path));
  const tryJson = async (path) => {
    try {
      return await readJson(path);
    } catch {
      return undefined;
    }
  };
  const list = async (dir, suffix) => {
    try {
      return (await host.listFiles(dir, { suffix })).map((f) => f.path);
    } catch {
      return [];
    }
  };
  const exists = async (path) => {
    try {
      await host.stat(path);
      return true;
    } catch {
      return false;
    }
  };

  // ---- Plugin roots: installed (cache) and synced.
  const settings = (await tryJson(claude + "/settings.json")) || {};
  const enabled = settings.enabledPlugins || {};
  const roots = [{ name: "User", source: "User", path: claude, user: true }];
  const installed = (await tryJson(claude + "/plugins/installed_plugins.json")) || {};
  for (const [key, versions] of Object.entries(installed.plugins || {})) {
    const v = Array.isArray(versions) ? versions[versions.length - 1] : versions;
    if (!v || !v.installPath) continue;
    const [name, marketplace] = key.split("@");
    roots.push({
      name,
      source: name,
      key,
      marketplace,
      version: v.version,
      path: v.installPath,
      enabled: enabled[key] === true,
      origin: "Installed",
    });
  }
  try {
    const syncedBase = claude + "/plugins/synced";
    for (const bucket of await host.listEntries(syncedBase)) {
      const bucketDir = syncedBase + "/" + bucket;
      let names = [];
      try {
        names = await host.listEntries(bucketDir);
      } catch {
        continue;
      }
      for (const n of names) {
        if (n.endsWith(".json") || n.startsWith(".")) continue;
        const dir = bucketDir + "/" + n;
        const meta = (await tryJson(dir + ".meta.json")) || {};
        const pj = (await tryJson(dir + "/plugin.json")) || (await tryJson(dir + "/.claude-plugin/plugin.json")) || {};
        const name = pj.name || n.replace(/~g\d+$/, "");
        roots.push({
          name,
          source: name,
          marketplace: meta.marketplace_name,
          version: pj.version,
          path: dir,
          enabled: meta.installation_preference !== "disabled",
          origin: "Synced",
          pj,
        });
      }
    }
  } catch {
    /* no synced plugins */
  }
  await pool(roots.filter((r) => r.origin === "Installed"), 6, async (r) => {
    r.pj = (await tryJson(r.path + "/.claude-plugin/plugin.json")) || (await tryJson(r.path + "/plugin.json")) || {};
  });
  // Name synced plugins apart from installed ones with the same name, and
  // from each other.
  const seen = {};
  for (const r of roots.slice(1)) {
    if (r.pj && r.pj.description) r.description = r.pj.description;
    seen[r.name] = (seen[r.name] || 0) + 1;
    if (r.origin === "Synced") {
      const clash = roots.some((o) => o !== r && o.name === r.name);
      if (clash) r.source = r.name + " (synced" + (seen[r.name] > 2 ? " " + (seen[r.name] - 1) : "") + ")";
    }
  }

  // ---- Skills.
  const skillFiles = []; // { path, root }
  const listedSkills = new Set();
  for (const r of roots) {
    // A plugin's skills live in skills/, plus any paths its plugin.json names.
    const extra = r.pj && r.pj.skills ? [].concat(r.pj.skills) : [];
    const dirs = r.user
      ? [claude + "/skills"]
      : [...new Set(["skills", ...extra].map((d) => r.path + "/" + String(d).replace(/^\.\//, "").replace(/\/$/, "")))];
    for (const d of dirs)
      for (const p of await list(d, "SKILL.md")) {
        if (listedSkills.has(p)) continue;
        listedSkills.add(p);
        skillFiles.push({ path: p, root: r });
      }
  }
  // Linked skill folders in ~/.claude/skills (listFiles skips links; the
  // shell fallback follows them already).
  if (host.native) try {
    for (const n of await host.listEntries(claude + "/skills")) {
      const link = await host.readLink(claude + "/skills/" + n).catch(() => null);
      if (!link) continue;
      const target = link.startsWith("/") ? link : claude + "/skills/" + link;
      for (const p of await list(target, "SKILL.md")) skillFiles.push({ path: p, root: roots[0], linkedFrom: claude + "/skills/" + n });
    }
  } catch {
    /* no skills folder */
  }

  const skillItems = await pool(skillFiles, 8, async ({ path, root, linkedFrom }) => {
    if (path.includes("/.trash/") || path.includes("/node_modules/")) return undefined;
    const text = await readText(path);
    const { data } = frontmatter(text);
    const dir = dirname(path);
    const synced = path.includes("/.claude/skills/synced/");
    return {
      kind: "skill",
      name: data.name || basename(dir),
      description: data.description || "",
      source: root.user ? (synced ? "Synced (claude.ai)" : "User") : root.source,
      path,
      dir,
      linkedFrom,
      meta: data,
      root,
    };
  });
  items.push(...skillItems.filter(Boolean));

  // ---- Agents and commands (user + plugins).
  for (const [kind, folder] of [["agent", "agents"], ["command", "commands"]]) {
    const files = [];
    for (const r of roots) for (const p of await list(r.path + "/" + folder, ".md")) files.push({ path: p, root: r });
    const made = await pool(files, 8, async ({ path, root }) => {
      const { data } = frontmatter(await readText(path));
      const rel = path.slice((root.path + "/" + folder + "/").length).replace(/\.md$/, "");
      return {
        kind,
        name: data.name || (kind === "command" ? "/" + rel.replace(/\//g, ":") : rel),
        description: data.description || "",
        source: root.source,
        path,
        meta: data,
        root,
      };
    });
    items.push(...made.filter(Boolean));
  }

  // ---- Hooks: settings files and plugins' hooks/hooks.json.
  const hookFiles = [
    { path: claude + "/settings.json", source: "User" },
    { path: claude + "/settings.local.json", source: "User (local)" },
  ];
  for (const r of roots.slice(1)) {
    if (await exists(r.path + "/hooks/hooks.json")) hookFiles.push({ path: r.path + "/hooks/hooks.json", source: r.source, root: r });
  }
  for (const f of hookFiles) {
    const json = await tryJson(f.path);
    const hooks = json && json.hooks;
    if (!hooks || typeof hooks !== "object") continue;
    for (const [event, groups] of Object.entries(hooks)) {
      for (const group of Array.isArray(groups) ? groups : []) {
        for (const hook of Array.isArray(group.hooks) ? group.hooks : []) {
          const what = hook.command || hook.prompt || hook.url || hook.type || "";
          items.push({
            kind: "hook",
            name: event + (group.matcher ? " · " + group.matcher : ""),
            description: what,
            source: f.source,
            path: f.path,
            hook: { event, matcher: group.matcher, ...hook },
            root: f.root,
          });
        }
      }
    }
  }

  // ---- MCP servers: ~/.claude.json (user) and plugins' .mcp.json / mcp.json.
  const addMcp = (servers, source, path, root) => {
    for (const [name, cfg] of Object.entries(servers || {})) {
      if (!cfg || typeof cfg !== "object") continue;
      items.push({
        kind: "mcp",
        name,
        description: cfg.url || [cfg.command, ...(cfg.args || [])].filter(Boolean).join(" "),
        source,
        path,
        mcp: redact(cfg),
        root,
      });
    }
  };
  const userJson = await tryJson(home + "/.claude.json");
  if (userJson) addMcp(userJson.mcpServers, "User", home + "/.claude.json");
  for (const r of roots.slice(1)) {
    for (const f of [".mcp.json", "mcp.json"]) {
      const json = await tryJson(r.path + "/" + f);
      if (json) {
        addMcp(json.mcpServers || json, r.source, r.path + "/" + f, r);
        break;
      }
    }
  }

  // ---- Plugins.
  for (const r of roots.slice(1)) {
    const readme = (await exists(r.path + "/README.md")) ? r.path + "/README.md" : undefined;
    items.push({
      kind: "plugin",
      name: r.name,
      description: r.description || [r.origin, r.version && "v" + r.version, r.marketplace].filter(Boolean).join(" · "),
      source: r.origin,
      path: readme || r.path,
      dir: r.path,
      plugin: r,
      root: r,
    });
  }

  // ---- Instructions and settings.
  for (const [kind, path, name, description] of [
    ["instructions", claude + "/CLAUDE.md", "CLAUDE.md", "Your global instructions, loaded in every project."],
    ["settings", claude + "/settings.json", "settings.json", "User settings: permissions, plugins, hooks, env, model."],
    ["settings", claude + "/settings.local.json", "settings.local.json", "Local user settings, not synced."],
    ["settings", claude + "/keybindings.json", "keybindings.json", "Keyboard shortcuts."],
    ["settings", claude + "/plugins/installed_plugins.json", "installed_plugins.json", "Installed plugins and where they live."],
    ["settings", claude + "/plugins/known_marketplaces.json", "known_marketplaces.json", "Plugin marketplaces Claude knows."],
  ]) {
    if (await exists(path)) items.push({ kind, name, description, source: "User", path });
  }
  for (const p of await list(claude + "/output-styles", ".md")) {
    const { data } = frontmatter(await readText(p).catch(() => ""));
    items.push({ kind: "instructions", name: data.name || basename(p), description: data.description || "Output style", source: "User", path: p });
  }
  for (const p of await list(claude + "/rules", ".md")) {
    items.push({ kind: "instructions", name: basename(p), description: "Rule", source: "User", path: p });
  }

  items.forEach((it, i) => (it.id = it.kind + ":" + it.path + ":" + it.name + ":" + i));
  return { home, items, errors };
}

/** MCP config without secret values. */
function redact(cfg) {
  const out = { ...cfg };
  for (const key of ["env", "headers"]) {
    if (out[key] && typeof out[key] === "object") {
      out[key] = Object.fromEntries(Object.keys(out[key]).map((k) => [k, "•••"]));
    }
  }
  return out;
}

function counts(plugin, items) {
  const c = {};
  for (const it of items) if (it.root === plugin && it.kind !== "plugin") c[it.kind] = (c[it.kind] || 0) + 1;
  return c;
}

export function apply(ctx) {
  const React = ctx.react;
  const h = React.createElement;
  const { useState, useEffect, useMemo } = React;
  const host = fsHost(ctx.host);
  const Markdown = ctx.conversation.ui && ctx.conversation.ui.Markdown;

  const tilde = (home, p) => (home && p && p.startsWith(home) ? "~" + p.slice(home.length) : p);

  function Md({ content, document }) {
    if (Markdown) return h(Markdown, { content, scale: document ? "document" : "message" });
    return h("pre", { style: pre }, content);
  }
  const pre = {
    margin: 0,
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    fontFamily: "var(--font-mono, ui-monospace, monospace)",
    fontSize: 12,
    padding: 12,
    borderRadius: 8,
    background: "var(--surface-inset)",
    color: "var(--text-primary)",
  };
  const muted = { color: "var(--text-secondary)", fontSize: 12, margin: 0 };
  const code = (lang, text) => "````" + lang + "\n" + text + "\n````";

  function useFile(path) {
    const [state, setState] = useState({ status: "loading" });
    useEffect(() => {
      let live = true;
      setState({ status: "loading" });
      if (!path) return;
      host
        .readFile(path)
        .then((b) => live && setState({ status: "ready", text: decoder.decode(b), size: b.length }))
        .catch((e) => live && setState({ status: "error", error: String(e && e.message ? e.message : e) }));
      return () => {
        live = false;
      };
    }, [path]);
    return state;
  }

  function FileBody({ path }) {
    const file = useFile(path);
    if (file.status === "loading") return h("p", { style: muted }, "Loading…");
    if (file.status === "error") return h("p", { style: muted }, "Couldn't read this file: " + file.error);
    if (file.size > 400000) return h("pre", { style: pre }, file.text.slice(0, 400000) + "\n…");
    if (/\.(md|markdown)$/i.test(path)) {
      const { data, body } = frontmatter(file.text);
      const keys = Object.keys(data);
      return h(
        "div",
        { style: { display: "grid", gap: 12 } },
        keys.length > 0 && h(Fields, { data }),
        h(Md, { content: body, document: true }),
      );
    }
    if (/\.json$/i.test(path)) {
      let text = file.text;
      try {
        text = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        /* show as is */
      }
      return h(Md, { content: code("json", text) });
    }
    const ext = (/\.([a-z0-9]+)$/i.exec(path) || [])[1] || "";
    const lang = { py: "python", sh: "bash", js: "javascript", ts: "typescript", mjs: "javascript", yml: "yaml" }[ext] || ext;
    return h(Md, { content: code(lang, file.text) });
  }

  function Fields({ data }) {
    return h(
      "dl",
      {
        className: "ui-card",
        style: { margin: 0, padding: 12, display: "grid", gridTemplateColumns: "max-content minmax(0,1fr)", gap: "6px 12px", fontSize: 13 },
      },
      Object.entries(data).flatMap(([k, v]) => [
        h("dt", { key: k + "k", style: { color: "var(--text-secondary)", fontWeight: 600 } }, k),
        h(
          "dd",
          { key: k + "v", style: { margin: 0, minWidth: 0, wordBreak: "break-word", whiteSpace: "pre-wrap", color: "var(--text-primary)" } },
          typeof v === "string" ? v : JSON.stringify(v),
        ),
      ]),
    );
  }

  function FolderFiles({ dir, home, current, onOpen }) {
    const [files, setFiles] = useState(null);
    useEffect(() => {
      let live = true;
      host
        .listFiles(dir, { suffix: "" })
        .then((f) => live && setFiles(f.map((x) => x.path).filter((p) => !p.includes("/node_modules/") && !p.includes("/.git/")).sort()))
        .catch(() => live && setFiles([]));
      return () => {
        live = false;
      };
    }, [dir]);
    if (!files || files.length < 2) return null;
    const shown = files.slice(0, 200);
    return h(
      "div",
      { style: { display: "grid", gap: 4 } },
      h("p", { style: { ...muted, fontWeight: 600 } }, `Files in ${tilde(home, dir)} (${files.length})`),
      h(
        "div",
        { style: { display: "flex", flexWrap: "wrap", gap: 4 } },
        shown.map((p) =>
          h(
            "button",
            {
              key: p,
              type: "button",
              onClick: () => onOpen(p),
              style: chip(p === current),
            },
            p.slice(dir.length + 1),
          ),
        ),
      ),
    );
  }

  const chip = (active) => ({
    padding: "2px 8px",
    borderRadius: 999,
    fontSize: 12,
    cursor: "pointer",
    border: `1px solid ${active ? "var(--affordance-accent-prominent)" : "var(--border-standard)"}`,
    background: active ? "var(--affordance-subtle-hover)" : "transparent",
    color: active ? "var(--text-primary)" : "var(--text-secondary)",
  });

  function Reader({ item, items, home, onBack, onSelect }) {
    const [file, setFile] = useState(item.path);
    useEffect(() => setFile(item.path), [item.id]);
    const kindLabel = (KINDS.find((k) => k.id === item.kind) || {}).label || item.kind;
    const copy = host.writeClipboardText ? () => host.writeClipboardText(file.replace(/#$/, "")) : null;

    let summary = null;
    if (item.kind === "hook") {
      const { event, matcher, ...rest } = item.hook;
      summary = h(Fields, { data: { event, ...(matcher ? { matcher } : {}), ...rest } });
    } else if (item.kind === "mcp") {
      summary = h(
        "div",
        { style: { display: "grid", gap: 6 } },
        h(Md, { content: code("json", JSON.stringify(item.mcp, null, 2)) }),
        h("p", { style: muted }, "Secret values (env, headers) are hidden."),
      );
    } else if (item.kind === "plugin") {
      const c = counts(item.plugin, items);
      const p = item.plugin;
      summary = h(
        "div",
        { style: { display: "grid", gap: 8 } },
        h(Fields, {
          data: {
            ...(p.key ? { id: p.key } : {}),
            ...(p.version ? { version: p.version } : {}),
            ...(p.marketplace ? { marketplace: p.marketplace } : {}),
            origin: p.origin,
            enabled: p.enabled ? "yes" : "no",
            folder: tilde(home, p.path),
          },
        }),
        h(
          "div",
          { style: { display: "flex", flexWrap: "wrap", gap: 6 } },
          KINDS.filter((k) => c[k.id]).map((k) =>
            h(
              "button",
              { key: k.id, type: "button", style: chip(false), onClick: () => onSelect({ kind: k.id, source: p.source }) },
              `${c[k.id]} ${k.label.toLowerCase()}`,
            ),
          ),
        ),
      );
    }

    const showFile = item.kind !== "mcp" && item.kind !== "hook" ? true : file !== item.path;
    return h(
      "div",
      { style: { display: "grid", gap: 12, alignContent: "start", minWidth: 0 } },
      h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
        onBack && h("button", { type: "button", onClick: onBack, style: chip(false) }, "← Back"),
        h("span", { style: { ...chip(false), cursor: "default" } }, kindLabel),
        h("span", { style: { ...chip(false), cursor: "default" } }, item.source),
      ),
      h("h2", { style: { margin: 0, wordBreak: "break-word" } }, item.name),
      item.description && item.kind !== "hook" && h("p", { style: { margin: 0, color: "var(--text-secondary)" } }, item.description),
      h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: 8, minWidth: 0 } },
        h("code", { style: { fontSize: 12, color: "var(--text-secondary)", wordBreak: "break-all", minWidth: 0 } }, tilde(home, file.replace(/#$/, ""))),
        copy && h("button", { type: "button", onClick: copy, style: chip(false), title: "Copy path" }, "Copy path"),
      ),
      item.linkedFrom && h("p", { style: muted }, "Linked from " + tilde(home, item.linkedFrom)),
      summary,
      item.kind === "hook" && file === item.path && h("button", { type: "button", style: { ...chip(false), justifySelf: "start" }, onClick: () => setFile(item.path + "#") }, "Show the whole file"),
      (item.kind === "skill" || item.kind === "plugin") && item.dir && h(FolderFiles, { dir: item.dir, home, current: file, onOpen: setFile }),
      showFile && h("div", { key: file, style: { minWidth: 0 } }, h(FileBody, { path: file.replace(/#$/, "") })),
    );
  }

  // One store shared by the sidebar and the page, so picking a row in the
  // sidebar opens it in the page. It lives for this revision of the plugin.
  let state = { data: { status: "idle" }, query: "", source: "", selected: null, collapsed: {} };
  const listeners = new Set();
  const getState = () => state;
  const subscribe = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  const update = (patch) => {
    state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
    for (const fn of listeners) fn();
  };
  const useStore = () => React.useSyncExternalStore(subscribe, getState);
  let loading = false;
  const load = () => {
    if (loading) return;
    loading = true;
    update((s) => ({ data: { ...s.data, status: s.data.items ? "refreshing" : "loading" } }));
    scan(host)
      .then((r) => update({ data: { status: "ready", ...r } }))
      .catch((e) => update({ data: { status: "error", error: String(e && e.message ? e.message : e) } }))
      .finally(() => {
        loading = false;
      });
  };
  const useLoaded = () => {
    const s = useStore();
    useEffect(() => {
      if (state.data.status === "idle") load();
    }, []);
    return s;
  };

  const userFirst = (a, b) => (a.startsWith("User") ? -1 : b.startsWith("User") ? 1 : a.localeCompare(b));

  /** The items each kind shows, after the search and source filter. */
  function useSections(s) {
    const items = s.data.items || [];
    const q = s.query.trim().toLowerCase();
    return useMemo(() => {
      const shown = items.filter(
        (it) =>
          (!s.source || it.source === s.source) &&
          (!q || (it.name + " " + it.description + " " + it.source + " " + it.path).toLowerCase().includes(q)),
      );
      return KINDS.map((k) => ({
        ...k,
        items: shown
          .filter((it) => it.kind === k.id)
          .sort((a, b) => (a.source === b.source ? a.name.localeCompare(b.name) : userFirst(a.source, b.source))),
      }));
    }, [items, s.source, q]);
  }

  const chevron = (open) =>
    h(
      "svg",
      {
        width: 12,
        height: 12,
        viewBox: "0 0 16 16",
        "aria-hidden": true,
        style: { flex: "none", transition: "transform 120ms", transform: open ? "rotate(90deg)" : "none" },
      },
      h("path", { d: "M6 4l4 4-4 4", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" }),
    );
  const refreshIcon = h(
    "svg",
    { width: 16, height: 16, viewBox: "0 0 16 16", "aria-hidden": true },
    h("path", {
      d: "M13 8a5 5 0 1 1-1.5-3.6M13 2.5v3h-3",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.5,
      strokeLinecap: "round",
      strokeLinejoin: "round",
    }),
  );

  /** A sidebar row in the host's own navigation-item markup, as Messages draws chats. */
  function NavRow({ item, selected }) {
    return h(
      "button",
      {
        type: "button",
        className: "navigation-item",
        "data-buzz-ui": "",
        "data-variant": "row",
        "data-selected": selected || undefined,
        "aria-current": selected ? "page" : undefined,
        title: item.description ? item.name + "\n" + item.description : item.name,
        onClick: () => update({ selected: item.id }),
      },
      h("span", { className: "navigation-item-label" }, item.name),
      item.source !== "User" &&
        h(
          "span",
          {
            className: "navigation-item-trailing",
            style: { maxWidth: "45%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 11 },
          },
          item.kind === "plugin" ? (item.plugin.enabled ? "" : "off") : item.source,
        ),
    );
  }

  const inputStyle = {
    width: "100%",
    boxSizing: "border-box",
    padding: "5px 10px",
    borderRadius: "var(--radius-control, 8px)",
    border: "1px solid var(--border-standard)",
    background: "var(--surface-inset)",
    color: "var(--text-primary)",
    fontSize: 13,
  };

  function Sidebar({ children }) {
    const s = useLoaded();
    const sections = useSections(s);
    const searching = !!s.query.trim();
    const sources = useMemo(() => [...new Set((s.data.items || []).map((it) => it.source))].sort(userFirst), [s.data.items]);
    const busy = s.data.status === "loading" || s.data.status === "refreshing";

    let body;
    if (s.data.status === "loading" || s.data.status === "idle") body = h("p", { style: { ...muted, padding: "8px 12px" } }, "Reading ~/.claude…");
    else if (s.data.status === "error") body = h("p", { style: { ...muted, padding: "8px 12px" } }, "Couldn't read Claude's files: " + s.data.error);
    else {
      const visible = sections.filter((sec) => sec.items.length > 0 || (!searching && !s.source));
      body =
        visible.length === 0
          ? h("p", { style: { ...muted, padding: "8px 12px" } }, "Nothing matches.")
          : visible.map((sec) => {
              const open = searching || !s.collapsed[sec.id];
              return h(
                "section",
                { key: sec.id, className: "navigation-section", "data-buzz-ui": "" },
                h(
                  "div",
                  { className: "navigation-section-heading", "data-disclosure": "" },
                  h(
                    "div",
                    { className: "navigation-section-heading-label" },
                    h(
                      "button",
                      {
                        type: "button",
                        "aria-expanded": open,
                        disabled: searching,
                        onClick: () => update((st) => ({ collapsed: { ...st.collapsed, [sec.id]: !st.collapsed[sec.id] } })),
                        style: {
                          display: "flex",
                          alignItems: "center",
                          gap: 4,
                          flex: 1,
                          minWidth: 0,
                          padding: 0,
                          border: 0,
                          background: "transparent",
                          color: "var(--text-subtle)",
                          font: "inherit",
                          fontSize: 13,
                          cursor: searching ? "default" : "pointer",
                          textAlign: "left",
                        },
                      },
                      h("span", { className: "navigation-section-label", style: { margin: 0, fontWeight: "inherit" } }, sec.label),
                      chevron(open),
                      h("span", { style: { marginInlineStart: "auto", fontSize: 12, color: "var(--text-metadata)" } }, String(sec.items.length)),
                    ),
                  ),
                ),
                open &&
                  h(
                    "div",
                    { className: "navigation-section-rows" },
                    sec.items.length === 0
                      ? h("p", { style: { ...muted, padding: "2px 12px" } }, "None found.")
                      : sec.items.map((it) => h(NavRow, { key: it.id, item: it, selected: it.id === s.selected })),
                  ),
              );
            });
    }

    return h(
      "aside",
      {
        "aria-label": "Claude config sidebar",
        style: {
          // The host's slot wrappers are display: contents, so this is the
          // sidebar track's flex child: fill it, whatever the content's width.
          flex: "1 1 0%",
          width: "100%",
          alignSelf: "stretch",
          height: "100%",
          minWidth: 0,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          paddingInline: "var(--space-1h, 6px)",
          boxSizing: "border-box",
        },
      },
      h(
        "div",
        { className: "buzz-sidebar-navigation" },
        h(
          "div",
          { style: { flex: "none", display: "grid", gap: 8, padding: "var(--space-3, 12px) 0 var(--space-2, 8px)" } },
          children && h("div", null, children),
          h(
            "div",
            { style: { display: "flex", alignItems: "center", gap: 4, padding: "0 4px 0 8px" } },
            h("h2", { style: { margin: 0, flex: 1, fontSize: 15, fontWeight: 600, color: "var(--text-primary)" } }, "Claude config"),
            h(
              "button",
              {
                type: "button",
                "data-icon-variant": "ghost",
                onClick: load,
                disabled: busy,
                "aria-label": busy ? "Refreshing" : "Refresh",
                title: busy ? "Refreshing…" : "Refresh",
                style: {
                  display: "grid",
                  placeItems: "center",
                  width: 28,
                  height: 28,
                  border: 0,
                  borderRadius: "var(--radius-control, 6px)",
                  background: "transparent",
                  color: "var(--text-subtle)",
                  cursor: busy ? "default" : "pointer",
                  opacity: busy ? 0.5 : 1,
                },
              },
              refreshIcon,
            ),
          ),
          h(
            "div",
            { style: { display: "grid", gap: 6, padding: "0 4px" } },
            h("input", {
              type: "search",
              value: s.query,
              placeholder: "Search names, descriptions, paths",
              "aria-label": "Search Claude config",
              onChange: (e) => update({ query: e.target.value }),
              style: inputStyle,
            }),
            sources.length > 1 &&
              h(
                "select",
                {
                  value: s.source,
                  onChange: (e) => update({ source: e.target.value }),
                  "aria-label": "Source",
                  style: { ...inputStyle, padding: "4px 8px", fontSize: 12 },
                },
                h("option", { value: "" }, "All sources"),
                sources.map((src) => h("option", { key: src, value: src }, src)),
              ),
          ),
        ),
        h(
          "div",
          {
            style: {
              flex: 1,
              minHeight: 0,
              overflowY: "auto",
              scrollbarWidth: "thin",
              paddingBlock: "var(--space-2, 8px) var(--space-6, 24px)",
              display: "flex",
              flexDirection: "column",
            },
          },
          body,
        ),
      ),
    );
  }

  function Row({ item, active, onClick }) {
    const [hover, setHover] = useState(false);
    return h(
      "button",
      {
        type: "button",
        onClick,
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: {
          display: "grid",
          gap: 2,
          width: "100%",
          textAlign: "left",
          padding: "6px 8px",
          border: "none",
          borderRadius: 6,
          cursor: "pointer",
          background: active || hover ? "var(--affordance-subtle-hover)" : "transparent",
          color: "var(--text-primary)",
          minWidth: 0,
        },
      },
      h("span", { style: { fontWeight: 600, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, item.name),
      item.description &&
        h(
          "span",
          {
            style: {
              fontSize: 12,
              color: "var(--text-secondary)",
              overflow: "hidden",
              display: "-webkit-box",
              WebkitLineClamp: 2,
              WebkitBoxOrient: "vertical",
              wordBreak: "break-word",
            },
          },
          item.description,
        ),
    );
  }

  /** With nothing picked: what's there, per kind. Also the way in when the
   * window is too narrow for the sidebar. */
  function Overview({ s }) {
    const sections = useSections(s);
    if (s.data.status === "loading" || s.data.status === "idle") return h("p", { style: muted }, "Reading ~/.claude…");
    if (s.data.status === "error") return h("p", { style: muted }, "Couldn't read Claude's files: " + s.data.error);
    return h(
      "div",
      { style: { display: "grid", gap: 16, alignContent: "start" } },
      h("h1", { style: { margin: 0, fontSize: 20 } }, "Claude config"),
      h("p", { style: muted }, "What Claude Code loads on this computer. Pick an item in the sidebar to see its file."),
      sections
        .filter((sec) => sec.items.length > 0)
        .map((sec) =>
          h(
            "section",
            { key: sec.id, style: { display: "grid", gap: 2 } },
            h("h2", { style: { margin: "0 0 4px", fontSize: 14 } }, `${sec.label} (${sec.items.length})`),
            sec.items.map((it) => h(Row, { key: it.id, item: it, onClick: () => update({ selected: it.id }) })),
          ),
        ),
    );
  }

  function Page() {
    const s = useLoaded();
    const items = s.data.items || [];
    const current = s.selected && items.find((it) => it.id === s.selected);
    const onSelect = ({ kind, source }) =>
      update((st) => ({ query: "", source, collapsed: { ...st.collapsed, [kind]: false } }));
    return h(
      "div",
      { style: { height: "100%", overflowY: "auto", minHeight: 0, minWidth: 0, padding: "var(--space-panel-inset, 16px)", boxSizing: "border-box" } },
      current
        ? h(Reader, { item: current, items, home: s.data.home, onBack: () => update({ selected: null }), onSelect })
        : h(Overview, { s }),
    );
  }

  ctx.pages.register({
    id: "main",
    title: "Claude config",
    primary: true,
    placement: "dock",
    icon: ICON,
    component: Page,
    sidebar: Sidebar,
  });
}
